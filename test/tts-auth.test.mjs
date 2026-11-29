import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const handler = require('../api/tts.js');
const { resetSharedAuthCache } = require('../api/_shared-auth.js');

const originalFetch = global.fetch;
process.env.AZURE_SPEECH_KEY = 'test-key';
process.env.AZURE_SPEECH_REGION = 'uksouth';

// Stands in for Google's token lookup, the Firestore grant read and Azure.
function mockUpstream({ validToken = true, grant = true } = {}) {
  const calls = { azure: 0 };
  global.fetch = async (url, options) => {
    if (url.includes('accounts:lookup')) {
      if (!validToken) return Response.json({ error: { message: 'INVALID_ID_TOKEN' } }, { status: 400 });
      return Response.json({ users: [{ localId: 'uid-1', email: 'kid@example.com', emailVerified: true }] });
    }
    if (url.includes('firestore.googleapis.com')) {
      return grant ? Response.json({ fields: { spelling: { booleanValue: true } } }) : new Response('{}', { status: 404 });
    }
    if (url.includes('tts.speech.microsoft.com')) {
      calls.azure++;
      assert.equal(options.headers['Ocp-Apim-Subscription-Key'], 'test-key');
      return new Response(new Uint8Array([0xff, 0xfb, 0x90]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return calls;
}

function mockRes() {
  return {
    statusCode: 0, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
  };
}

async function call({ token = 'good-token', text = 'cry', method = 'GET', body } = {}) {
  const headers = { host: 'localhost' };
  if (token) headers.authorization = `Bearer ${token}`;
  const req = { method, headers, url: `/api/tts?${new URLSearchParams({ text, provider: 'azure' })}` };
  if (body !== undefined) req.body = body;
  const res = mockRes();
  await handler(req, res);
  return res;
}

function fresh() { resetSharedAuthCache(); handler.resetTtsLimits(); }
test.afterEach(() => { global.fetch = originalFetch; fresh(); });

test('no token -> 401 and Azure is never called', async () => {
  fresh(); const calls = mockUpstream();
  const res = await call({ token: null });
  assert.equal(res.statusCode, 401);
  assert.equal(calls.azure, 0);
});

test('invalid token -> 401', async () => {
  fresh(); const calls = mockUpstream({ validToken: false });
  assert.equal((await call()).statusCode, 401);
  assert.equal(calls.azure, 0);
});

test('signed in without the spelling grant -> 403', async () => {
  fresh(); const calls = mockUpstream({ grant: false });
  assert.equal((await call()).statusCode, 403);
  assert.equal((await call({ method: 'POST', body: { text: 'cry' } })).statusCode, 403);
  assert.equal(calls.azure, 0);
});

test('granted -> 200 audio from (mocked) Azure, GET and POST', async () => {
  fresh(); const calls = mockUpstream();
  const res = await call();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'audio/mpeg');
  assert.match(res.headers['cache-control'], /private/);
  assert.ok(Buffer.isBuffer(res.body) && res.body.length === 3);
  const post = await call({ method: 'POST', body: { text: 'cry', provider: 'azure' } });
  assert.equal(post.statusCode, 200);
  assert.equal(calls.azure, 2);
});

test('oversized text -> 400 without reaching Azure', async () => {
  fresh(); const calls = mockUpstream();
  const long = 'a'.repeat(handler.MAX_TEXT_CHARS + 1);
  assert.equal((await call({ text: long })).statusCode, 400);
  assert.equal((await call({ method: 'POST', body: { text: long } })).statusCode, 400);
  assert.equal((await call({ text: 'a'.repeat(handler.MAX_TEXT_CHARS) })).statusCode, 200);
  assert.equal(calls.azure, 1);
});

test('per-user rate limit -> 429 with Retry-After', async () => {
  fresh(); const calls = mockUpstream();
  for (let i = 0; i < handler.RATE_LIMIT; i++) assert.equal((await call({ text: `w${i}` })).statusCode, 200);
  const res = await call({ text: 'one more' });
  assert.equal(res.statusCode, 429);
  assert.ok(Number(res.headers['retry-after']) > 0);
  assert.equal(calls.azure, handler.RATE_LIMIT);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import telegramWebhook, { config } from '../api/webhooks/telegram.mjs';

// The runtime is memoized per process, so the environment is fixed before the
// first call: without the feature flag the webhook must stay disabled.
delete process.env.TELEGRAM_WEBHOOK_ENABLED;

async function invoke(method) {
  const captured = { resumed: false };
  const response = {
    writeHead(status, headers) { captured.status = status; captured.headers = headers; },
    end(body) { captured.body = body; },
  };
  await telegramWebhook({ method, resume() { captured.resumed = true; } }, response);
  return { ...captured, json: JSON.parse(captured.body) };
}

test('Vercel webhook function answers the read-only keep-alive probe and rejects unsupported methods', async () => {
  // GET/HEAD is the keep-alive probe: it initializes the runtime but never
  // registers, deletes or drains anything, so it needs no secret.
  const probe = await invoke('GET');
  assert.equal(probe.resumed, true, 'the request body must be drained');
  assert.equal(probe.status, 503);
  assert.deepEqual(probe.json, {
    ok: false,
    error: 'WEBHOOK_NOT_CONFIGURED',
    webhook: { enabled: false },
  });
  assert.equal(probe.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(probe.headers['x-content-type-options'], 'nosniff');

  // Telegram's own POST gets the same explicit answer while the flag is off.
  const post = await invoke('POST');
  assert.equal(post.status, 503);
  assert.deepEqual(post.json, { error: 'WEBHOOK_NOT_CONFIGURED' });

  const put = await invoke('PUT');
  assert.equal(put.status, 405);
  assert.equal(put.headers.allow, 'GET, HEAD, POST');
  assert.deepEqual(put.json, { error: 'METHOD_NOT_ALLOWED' });

  assert.equal(config.api.bodyParser, false);
});

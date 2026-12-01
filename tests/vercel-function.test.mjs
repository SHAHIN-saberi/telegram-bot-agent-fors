import test from 'node:test';
import assert from 'node:assert/strict';
import telegramWebhook, { config } from '../api/webhooks/telegram.mjs';

test('Vercel webhook function streams request body and rejects non-POST before runtime initialization', async () => {
  let resumed = false;
  let captured;
  const response = {
    writeHead(status, headers) { captured = { status, headers }; },
    end(body) { captured.body = body; },
  };
  await telegramWebhook({ method: 'GET', resume() { resumed = true; } }, response);
  assert.equal(resumed, true);
  assert.equal(captured.status, 405);
  assert.equal(captured.headers.allow, 'POST');
  assert.deepEqual(JSON.parse(captured.body), { error: 'METHOD_NOT_ALLOWED' });
  assert.equal(config.api.bodyParser, false);
});

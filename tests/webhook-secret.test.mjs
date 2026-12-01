import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTelegramWebhookSecret,
  isValidTelegramWebhookSecret,
  verifyTelegramWebhookSecret,
} from '../src/security/webhook-secret.mjs';

test('generated webhook secrets match Telegram allowed syntax and verify', () => {
  const secret = createTelegramWebhookSecret();
  assert.equal(isValidTelegramWebhookSecret(secret), true);
  assert.equal(verifyTelegramWebhookSecret(secret, secret), true);
});

test('wrong, empty, oversized and malformed webhook secrets fail closed', () => {
  assert.equal(verifyTelegramWebhookSecret('wrong_secret', 'right_secret'), false);
  assert.equal(verifyTelegramWebhookSecret('', 'right_secret'), false);
  assert.equal(verifyTelegramWebhookSecret('right_secret', ''), false);
  assert.equal(verifyTelegramWebhookSecret('bad secret', 'bad secret'), false);
  assert.equal(verifyTelegramWebhookSecret('x'.repeat(257), 'x'.repeat(257)), false);
  assert.equal(verifyTelegramWebhookSecret('short', 'longer'), false);
});

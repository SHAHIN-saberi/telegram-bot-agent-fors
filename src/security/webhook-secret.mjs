import { randomBytes, timingSafeEqual } from 'node:crypto';

const MAX_SECRET_LENGTH = 256;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export function createTelegramWebhookSecret() {
  return randomBytes(32).toString('base64url');
}

export function isValidTelegramWebhookSecret(value) {
  return typeof value === 'string' && value.length <= MAX_SECRET_LENGTH && SECRET_PATTERN.test(value);
}

/** Compare Telegram's secret header without exposing the expected value or timing by content. */
export function verifyTelegramWebhookSecret(received, expected) {
  if (!isValidTelegramWebhookSecret(received) || !isValidTelegramWebhookSecret(expected)) return false;
  const receivedBytes = Buffer.from(received, 'ascii');
  const expectedBytes = Buffer.from(expected, 'ascii');
  const receivedFixed = Buffer.alloc(MAX_SECRET_LENGTH);
  const expectedFixed = Buffer.alloc(MAX_SECRET_LENGTH);
  receivedBytes.copy(receivedFixed);
  expectedBytes.copy(expectedFixed);
  const equalContent = timingSafeEqual(receivedFixed, expectedFixed);
  return equalContent && receivedBytes.length === expectedBytes.length;
}

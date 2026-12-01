import { ApplicationError } from '../domain/errors.mjs';
import { ingestTelegramUpdate } from '../services/telegram-update-ingestion.mjs';
import { isValidTelegramWebhookSecret, verifyTelegramWebhookSecret } from '../security/webhook-secret.mjs';

const MAX_UPDATE_BYTES = 1_000_000;
const MAX_CONTENT_LENGTH_HEADER = 20;
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;

function applicationFailure(code, status) {
  throw new ApplicationError(code, status);
}

function contentLengthOf(request) {
  const value = request.headers?.['content-length'];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > MAX_CONTENT_LENGTH_HEADER || !/^(0|[1-9]\d*)$/.test(value)) {
    applicationFailure('INVALID_CONTENT_LENGTH', 400);
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length)) applicationFailure('INVALID_CONTENT_LENGTH', 400);
  if (length > MAX_UPDATE_BYTES) applicationFailure('TELEGRAM_UPDATE_TOO_LARGE', 413);
  return length;
}

async function readBoundedBody(request) {
  const contentLength = contentLengthOf(request);
  const chunks = [];
  let totalBytes = 0;
  let oversized = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_UPDATE_BYTES) {
      oversized = true;
      chunks.length = 0;
      continue;
    }
    if (!oversized) chunks.push(buffer);
  }
  if (oversized) applicationFailure('TELEGRAM_UPDATE_TOO_LARGE', 413);
  if (contentLength !== null && contentLength !== totalBytes) {
    applicationFailure('INVALID_REQUEST_BODY', 400);
  }
  return Buffer.concat(chunks, totalBytes);
}

function parseTelegramUpdate(body) {
  let update;
  try {
    update = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    applicationFailure('INVALID_TELEGRAM_UPDATE', 400);
  }
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    applicationFailure('INVALID_TELEGRAM_UPDATE', 400);
  }
  return update;
}

function singleHeader(request, name) {
  const value = request.headers?.[name];
  return typeof value === 'string' ? value : null;
}

function drainRequest(request) {
  if (typeof request.resume === 'function') request.resume();
}

/**
 * A bounded, fail-closed Telegram webhook endpoint. It returns only generic errors,
 * never logs request data, and delegates persistence to the tested ingestion service.
 * When a `router` and `afterIngest` relay are supplied, interactive flow updates are
 * routed through it and ready outbox jobs are drained inline for low latency.
 */
export function createTelegramWebhookHandler({
  expectedSecret,
  repository,
  now,
  router = null,
  routerConfig = {},
  afterIngest = null,
} = {}) {
  if (!isValidTelegramWebhookSecret(expectedSecret)) {
    throw new ApplicationError('WEBHOOK_CONFIGURATION_INVALID', 500);
  }
  if (!repository || typeof repository.transaction !== 'function') {
    throw new ApplicationError('UPDATE_STORAGE_UNAVAILABLE', 503);
  }
  if (now !== undefined && typeof now !== 'function') throw new TypeError('now must be a function');
  if (router !== null && typeof router !== 'function') throw new TypeError('router must be a function');
  if (afterIngest !== null && typeof afterIngest !== 'function') {
    throw new TypeError('afterIngest must be a function');
  }

  return async function handleTelegramWebhook(request) {
    if (request.method !== 'POST') {
      drainRequest(request);
      return Object.freeze({ status: 405, body: Object.freeze({ error: 'METHOD_NOT_ALLOWED' }), headers: { allow: 'POST' } });
    }

    const receivedSecret = singleHeader(request, 'x-telegram-bot-api-secret-token');
    if (!verifyTelegramWebhookSecret(receivedSecret, expectedSecret)) {
      drainRequest(request);
      return Object.freeze({ status: 401, body: Object.freeze({ error: 'WEBHOOK_UNAUTHORIZED' }) });
    }

    try {
      const contentType = singleHeader(request, 'content-type');
      if (!contentType || !JSON_CONTENT_TYPE.test(contentType)) {
        applicationFailure('UNSUPPORTED_MEDIA_TYPE', 415);
      }
      const body = await readBoundedBody(request);
      const update = parseTelegramUpdate(body);
      const result = router
        ? await router({
          receivedSecret,
          expectedSecret,
          update,
          repository,
          config: routerConfig,
          ...(now ? { now } : {}),
        })
        : await ingestTelegramUpdate({
          receivedSecret,
          expectedSecret,
          update,
          repository,
          ...(now ? { now } : {}),
        });
      if (afterIngest) {
        try {
          await afterIngest(result);
        } catch {
          // Side effects stay in the durable outbox; a failed inline relay must not
          // turn a committed update into a Telegram retry loop.
        }
      }
      return Object.freeze({
        status: 200,
        body: Object.freeze({ ok: true, duplicate: result.duplicate }),
      });
    } catch (error) {
      drainRequest(request);
      if (error instanceof ApplicationError) {
        return Object.freeze({ status: error.status, body: Object.freeze({ error: error.code }) });
      }
      return Object.freeze({ status: 500, body: Object.freeze({ error: 'INTERNAL_ERROR' }) });
    }
  };
}

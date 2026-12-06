/**
 * Vercel Cron: full outbox drain (menus/cards/intake + publish/delete).
 *
 * Vercel-only mode: there is no long-lived worker, so the daily cron owns
 * publish too. The MTProto publisher is attached only when Owner credentials
 * and a connected session exist; otherwise publish jobs defer with
 * PUBLISH_BLOCKED_OWNER_SESSION instead of failing. Concurrency is safe:
 * claimOutboxJob uses FOR UPDATE SKIP LOCKED.
 */
import { randomUUID } from 'node:crypto';
import process from 'node:process';

import { createOutboxDispatcher } from '../../src/services/outbox-dispatcher.mjs';
import { TelegramBotApi } from '../../src/integrations/telegram-bot-api.mjs';
import { createPublisherFromEnv } from '../../src/integrations/mtproto-publisher.mjs';
import {
  createPostgresPoolFromEnvironment,
  PostgresRepository,
} from '../../src/repositories/postgres-repository.mjs';
import { ApplicationError } from '../../src/domain/errors.mjs';

if (typeof process.loadEnvFile === 'function' && process.env.NODE_ENV !== 'production') {
  try {
    process.loadEnvFile();
  } catch {
    // No local .env — Vercel injects environment variables.
  }
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  if (typeof secret !== 'string' || secret.length < 16) return false;
  const header = req.headers?.authorization ?? '';
  const received = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (received.length < 1) return false;
  const expectedBuffer = Buffer.from(secret, 'utf8');
  const receivedBuffer = Buffer.from(received, 'utf8');
  if (expectedBuffer.length !== receivedBuffer.length) return false;
  let mismatch = 0;
  for (let index = 0; index < expectedBuffer.length; index += 1) {
    mismatch |= expectedBuffer[index] ^ receivedBuffer[index];
  }
  return mismatch === 0;
}

export default async function cronDrainHandler(req, res) {
  const requestId = randomUUID();
  if (!authorized(req)) {
    send(res, 401, { ok: false, requestId, error: 'CRON_UNAUTHORIZED' });
    return;
  }
  let pool;
  let repository;
  try {
    pool = await createPostgresPoolFromEnvironment(process.env);
    repository = new PostgresRepository({ pool });
    // The dispatcher resolves the active token and hands it to this factory.
    const telegramFactory = (token) => {
      if (!token) throw new ApplicationError('BOT_NOT_CONFIGURED', 400);
      return new TelegramBotApi({ token });
    };
    const dispatcher = createOutboxDispatcher({
      repository,
      telegramFactory,
      mtproto: createPublisherFromEnv({ repository, env: process.env }),
      env: process.env,
      config: {},
    });
    const summary = await dispatcher.drain({
      limit: 25,
      maxMs: 45_000,
      leaseMs: 30_000,
    });
    send(res, 200, { ok: true, requestId, ...summary });
  } catch (error) {
    send(res, 500, {
      ok: false,
      requestId,
      error: error instanceof ApplicationError ? error.code : 'CRON_DRAIN_FAILED',
    });
  } finally {
    try {
      await repository?.close();
    } catch {
      // Pool teardown must not mask the response already sent.
    }
  }
}

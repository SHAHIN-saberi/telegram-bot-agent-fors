#!/usr/bin/env node
/**
 * Optional single-writer outbox worker (VPS/container mode).
 *
 * Vercel-only deployments do not need this file: the webhook inline drain,
 * the daily Vercel Cron and the panel "drain queue" button cover the outbox
 * on serverless. This worker remains for operators who want a persistent
 * process; it holds a session-level Postgres advisory lock so exactly one
 * worker drains the outbox across restarts and scaled instances, and it runs
 * the same dispatcher (Bot API + MTProto publish/delete) as the serverless
 * paths.
 *
 * Owner MTProto login always happens through the panel (serverless steps);
 * this process only consumes the session stored in Vault.
 *
 * Secrets are read from the environment only. Nothing secret is ever logged.
 */
import process from 'node:process';

import { createOutboxDispatcher } from './src/services/outbox-dispatcher.mjs';
import { TelegramBotApi } from './src/integrations/telegram-bot-api.mjs';
import { createPublisherFromEnv } from './src/integrations/mtproto-publisher.mjs';
import {
  createPostgresPoolFromEnvironment,
  PostgresRepository,
} from './src/repositories/postgres-repository.mjs';
import { ApplicationError } from './src/domain/errors.mjs';

// Local .env for container/dev runs; Vercel/serverless injects env directly.
if (typeof process.loadEnvFile === 'function' && process.env.NODE_ENV !== 'production') {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file — environment must already be provided.
  }
}

const WORKER_LOCK_ID = 1_862_441_013n;
const IDLE_SLEEP_MS = 1_500;
const ERROR_SLEEP_MS = 5_000;
const LOCK_RETRY_MS = 15_000;

function logEvent(event, fields = {}) {
  try {
    console.log(JSON.stringify({ event, at: new Date().toISOString(), ...fields }));
  } catch {
    // Logging must never take the worker down.
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function acquireLock(lockClient) {
  const result = await lockClient.query('select pg_try_advisory_lock($1::bigint) as locked', [
    WORKER_LOCK_ID.toString(),
  ]);
  return result.rows[0]?.locked === true;
}

async function releaseLock(lockClient) {
  await lockClient.query('select pg_advisory_unlock($1::bigint) as unlocked', [
    WORKER_LOCK_ID.toString(),
  ]);
}

async function main() {
  const pool = await createPostgresPoolFromEnvironment(process.env);
  const repository = new PostgresRepository({ pool });
  const lockClient = await pool.connect();

  // ---- single-writer lock -------------------------------------------------
  let hasLock = false;
  while (!hasLock) {
    try {
      hasLock = await acquireLock(lockClient);
    } catch (error) {
      logEvent('worker_lock_error', { code: error?.code ?? 'DB_ERROR' });
    }
    if (!hasLock) {
      logEvent('worker_lock_wait', { retryInMs: LOCK_RETRY_MS });
      await sleep(LOCK_RETRY_MS);
    }
  }
  logEvent('worker_lock_acquired');

  // ---- publish executor (optional MTProto) --------------------------------
  const mtproto = createPublisherFromEnv({ repository, env: process.env });
  if (!mtproto) {
    logEvent('worker_mtproto_disabled', { reason: 'TELEGRAM_API_ID/HASH not configured' });
  }

  // ---- bot + dispatcher ---------------------------------------------------
  // The dispatcher resolves the active token and hands it to this factory.
  const telegramFactory = (token) => {
    if (!token) throw new ApplicationError('BOT_NOT_CONFIGURED', 400);
    return new TelegramBotApi({ token });
  };
  const dispatcher = createOutboxDispatcher({
    repository,
    telegramFactory,
    mtproto,
    env: process.env,
    config: {},
  });

  // ---- drain loop ---------------------------------------------------------
  let idleTicks = 0;
  logEvent('worker_started', { mtproto: Boolean(mtproto) });

  while (running) {
    try {
      const summary = await dispatcher.drain({ limit: 10, maxMs: 8_000 });
      if (summary.claimed > 0) {
        idleTicks = 0;
        logEvent('worker_drain', summary);
      } else {
        idleTicks += 1;
        if (idleTicks % 40 === 0) logEvent('worker_idle', { ticks: idleTicks });
        await sleep(IDLE_SLEEP_MS);
      }
    } catch (error) {
      logEvent('worker_drain_error', {
        code: error instanceof ApplicationError ? error.code : 'DRAIN_FAILED',
      });
      await sleep(ERROR_SLEEP_MS);
    }
  }

  // ---- graceful shutdown --------------------------------------------------
  try {
    await releaseLock(lockClient);
  } catch {
    // The session closes anyway; Postgres releases its advisory locks on drop.
  }
  lockClient.release?.();
  await repository.close();
  logEvent('worker_stopped');
}

let running = true;

function installSignals() {
  const stop = (signal) => {
    logEvent('worker_signal', { signal });
    running = false;
    // If a drain hangs, Postgres still releases the advisory lock on socket close.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

installSignals();
main().catch((error) => {
  logEvent('worker_fatal', {
    code: error instanceof ApplicationError ? error.code : 'WORKER_FATAL',
  });
  process.exit(1);
});

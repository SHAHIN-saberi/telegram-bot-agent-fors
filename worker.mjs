#!/usr/bin/env node
/**
 * Single-writer outbox worker.
 *
 * - Holds a session-level Postgres advisory lock so exactly one worker drains
 *   the outbox across restarts and across horizontally scaled instances.
 * - Executes Bot API work (menus/cards/intake) and — when configured — MTProto
 *   publish/delete with the Owner session loaded from Vault.
 * - Optionally serves the internal control API the panel uses to relay the
 *   Owner MTProto login (guarded by WORKER_CONTROL_SECRET).
 *
 * Secrets are read from the environment only. Nothing secret is ever logged.
 */
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import process from 'node:process';

import { createOutboxDispatcher } from './src/services/outbox-dispatcher.mjs';
import { TelegramBotApi } from './src/integrations/telegram-bot-api.mjs';
import {
  createGramJsClient,
  createOwnerLoginFlow,
} from './src/integrations/mtproto-session.mjs';
import { createMtprotoPublisher } from './src/integrations/mtproto-publisher.mjs';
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
const CONTROL_BODY_LIMIT = 4_096;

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

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

function secretMatches(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string'
      || received.length < 1 || expected.length < 1) return false;
  return timingSafeEqual(sha256(received), sha256(expected));
}

function readJson(req, limit = CONTROL_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ApplicationError('REQUEST_BODY_TOO_LARGE', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ApplicationError('REQUEST_BODY_INVALID', 400));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function parseApiId(raw) {
  if (!raw) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 && value < 2_000_000_000 ? value : null;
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
  const controlSecret = process.env.WORKER_CONTROL_SECRET ?? '';
  const controlPort = Number.parseInt(process.env.WORKER_CONTROL_PORT ?? '8787', 10);
  const controlHost = process.env.WORKER_CONTROL_HOST ?? '127.0.0.1';
  const apiId = parseApiId(process.env.TELEGRAM_API_ID);
  const apiHash = (process.env.TELEGRAM_API_HASH ?? '').toLowerCase();
  const hasMtprotoCredentials = apiId !== null && /^[0-9a-f]{32}$/.test(apiHash);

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
  const mtproto = hasMtprotoCredentials ? createMtprotoPublisher({
    apiId,
    apiHash,
    sessionLoader: () => repository.transaction((tx) => tx.getOwnerVaultSecret()),
    clientFactory: ({ sessionString }) => createGramJsClient({ apiId, apiHash, sessionString }),
  }) : null;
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
    config: {},
  });

  // ---- owner login control API (optional) ---------------------------------
  const loginFlow = hasMtprotoCredentials ? createOwnerLoginFlow({
    apiId,
    apiHash,
    clientFactory: ({ sessionString }) => createGramJsClient({ apiId, apiHash, sessionString }),
  }) : null;

  let controlServer = null;
  if (controlSecret) {
    controlServer = createServer((req, res) => {
      void handleControlRequest(req, res).catch((error) => {
        const status = error instanceof ApplicationError ? error.status : 500;
        const code = error instanceof ApplicationError ? error.code : 'INTERNAL_ERROR';
        if (!res.headersSent) sendJson(res, status, { ok: false, error: code });
        else res.end();
      });
    });
    await new Promise((resolve, reject) => {
      controlServer.once('error', reject);
      controlServer.listen(controlPort, controlHost, resolve);
    });
    logEvent('worker_control_listening', { host: controlHost, port: controlPort });
  }

  async function handleControlRequest(req, res) {
    const receivedSecret = req.headers['x-worker-control-secret'];
    if (!secretMatches(receivedSecret, controlSecret)) {
      sendJson(res, 401, { ok: false, error: 'CONTROL_UNAUTHORIZED' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://worker.invalid');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/health') {
      sendJson(res, 200, {
        ok: true,
        role: 'outbox-worker',
        mtproto: Boolean(mtproto),
        loginFlow: loginFlow ? loginFlow.status().status : 'unconfigured',
      });
      return;
    }
    if (method === 'GET' && path === '/owner-login/status') {
      sendJson(res, 200, {
        ok: true,
        result: loginFlow ? loginFlow.status() : { status: 'unconfigured' },
      });
      return;
    }
    if (method === 'POST' && path.startsWith('/owner-login/')) {
      if (!loginFlow) {
        sendJson(res, 503, { ok: false, error: 'MTProto_NOT_CONFIGURED' });
        return;
      }
      const step = path.slice('/owner-login/'.length);
      const body = await readJson(req);
      try {
        let result;
        if (step === 'start') {
          result = await loginFlow.start({ phone: body.phone });
        } else if (step === 'code') {
          result = await loginFlow.submitCode({ code: body.code });
        } else if (step === 'password') {
          result = await loginFlow.submitPassword({ password: body.password });
        } else if (step === 'cancel') {
          result = { status: 'idle', cancelled: await loginFlow.cancel() !== null };
        } else if (step === 'status') {
          result = loginFlow.status();
        } else {
          sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
          return;
        }
        if (result?.status === 'connected') {
          // Persist ciphertext directly into Vault through the DB functions.
          await repository.transaction((tx) => tx.connectOwnerSession({
            ownerUserId: result.ownerUserId,
            sessionString: result.sessionString,
            actorTelegramUserId: null,
            now: new Date().toISOString(),
          }));
          logEvent('owner_session_connected', { ownerUserId: result.ownerUserId });
          sendJson(res, 200, {
            ok: true,
            result: { status: 'connected', ownerUserId: result.ownerUserId },
          });
          return;
        }
        sendJson(res, 200, { ok: true, result });
      } catch (error) {
        const status = error instanceof ApplicationError ? error.status : 500;
        const code = error instanceof ApplicationError ? error.code : 'OWNER_LOGIN_FAILED';
        sendJson(res, status, { ok: false, error: code, status });
      }
      return;
    }
    if (method === 'POST' && path === '/owner-logout') {
      if (!mtproto) {
        sendJson(res, 503, { ok: false, error: 'MTProto_NOT_CONFIGURED' });
        return;
      }
      const revoked = await mtproto.logout();
      sendJson(res, 200, { ok: true, result: { revoked } });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  // ---- drain loop ---------------------------------------------------------
  let idleTicks = 0;
  logEvent('worker_started', {
    mtproto: Boolean(mtproto),
    control: Boolean(controlServer),
  });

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
  if (controlServer) {
    await new Promise((resolve) => controlServer.close(resolve));
  }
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

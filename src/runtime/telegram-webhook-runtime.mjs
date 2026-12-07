import { ApplicationError } from '../domain/errors.mjs';
import { isTelegramWebhookEnabled } from '../domain/feature-flags.mjs';
import { missingDiscoveryUpdates } from '../domain/telegram-updates.mjs';
import { createTelegramWebhookHandler } from '../http/telegram-webhook.mjs';
import { TelegramBotApi } from '../integrations/telegram-bot-api.mjs';
import { createPublisherFromEnv } from '../integrations/mtproto-publisher.mjs';
import { PostgresRepository, createPostgresPoolFromEnvironment } from '../repositories/postgres-repository.mjs';
import { isValidTelegramWebhookSecret } from '../security/webhook-secret.mjs';
import { processTelegramUpdate } from '../services/update-router.mjs';
import { createOutboxDispatcher } from '../services/outbox-dispatcher.mjs';
import { resolveGroupAdminAssertion } from '../services/decision-actor.mjs';

const INLINE_DRAIN_LIMIT = 8;
const INLINE_DRAIN_MAX_MS = 4_000;
const INLINE_FOLLOW_UP_MAX_MS = 3_000;
const INLINE_DELAY_MARGIN_MS = 250;
const INLINE_MAX_DELAY_MS = 5_000;
const HEALTH_CACHE_MS = 30_000;

function loadRateLimitSecret(env) {
  const secret = env.AUTH_RATE_LIMIT_SECRET;
  if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256) {
    throw new ApplicationError('UPDATE_ROUTER_CONFIGURATION_INVALID', 503);
  }
  return secret;
}

/**
 * How long the inline relay should wait before a second drain. Album collectors are the
 * only jobs scheduled into the future (a short quiet window so every item of an album
 * arrives first); without this wait they would sit in the queue until the daily cron.
 */
export function delayedDrainWaitMs(jobs, nowMs = Date.now()) {
  let waitMs = 0;
  for (const job of jobs ?? []) {
    if (typeof job?.availableAt !== 'string') continue;
    const availableAt = Date.parse(job.availableAt);
    if (!Number.isFinite(availableAt)) continue;
    const delta = availableAt - nowMs;
    if (delta > 0) waitMs = Math.max(waitMs, delta);
  }
  if (waitMs === 0) return 0;
  return Math.min(waitMs + INLINE_DELAY_MARGIN_MS, INLINE_MAX_DELAY_MS);
}

/**
 * Read-only operational snapshot used by the keep-alive probe: it reads the bot
 * token (a database round trip that also proves the pool works) and asks Telegram
 * whether the webhook is still registered. It never registers, deletes or drains
 * anything, and it carries no error text or token. Only `enabled` and `liveState`
 * leave the server without admin auth (see toPublicWebhookHealth).
 */
export async function readWebhookHealth({
  repository,
  telegramFactory = (token) => new TelegramBotApi({ token }),
}) {
  let liveState = 'ok';
  let registered = false;
  let pendingUpdateCount = null;
  let discoveryOk = null;
  try {
    const token = await repository.getActiveBotToken();
    if (!token) {
      liveState = 'bot_missing';
    } else {
      const info = await telegramFactory(token).getWebhookInfo();
      registered = typeof info.url === 'string' && info.url.length > 0;
      pendingUpdateCount = Number.isInteger(info.pendingUpdateCount) ? info.pendingUpdateCount : 0;
      // A registration that filters out my_chat_member / channel_post is alive but
      // blind: no group or channel can ever reach the panel's known-chat list.
      discoveryOk = missingDiscoveryUpdates(info.allowedUpdates).length === 0;
    }
  } catch {
    liveState = 'unavailable';
  }

  return Object.freeze({ enabled: true, registered, pendingUpdateCount, discoveryOk, liveState });
}

/**
 * The keep-alive probe is unauthenticated, so its response carries liveness only. Whether the
 * webhook is registered and how many updates Telegram is holding stay behind admin auth
 * (GET /api/admin/webhook), where the panel reads them. A registration that cannot receive
 * chat-discovery events is reported as the degraded state it is (`discovery_blocked`); which
 * types are missing stays behind admin auth.
 */
export function toPublicWebhookHealth(health) {
  const liveState = typeof health?.liveState === 'string' ? health.liveState : 'unknown';
  return Object.freeze({
    enabled: health?.enabled === true,
    liveState: liveState === 'ok' && health?.discoveryOk === false ? 'discovery_blocked' : liveState,
  });
}

/** Disabled by default. It requires an explicit operator feature flag and secret injection. */
export async function createTelegramWebhookRuntime(env = process.env) {
  if (!isTelegramWebhookEnabled(env)) {
    return Object.freeze({
      handler: null,
      enabled: false,
      async health() {
        return Object.freeze({ enabled: false, registered: false, pendingUpdateCount: null, liveState: 'disabled' });
      },
      async close() {},
    });
  }

  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!isValidTelegramWebhookSecret(expectedSecret)) {
    throw new ApplicationError('WEBHOOK_CONFIGURATION_INVALID', 500);
  }
  const rateLimitSecret = loadRateLimitSecret(env);

  const pool = await createPostgresPoolFromEnvironment(env);
  const repository = new PostgresRepository({ pool });
  const telegramFactory = (token) => new TelegramBotApi({ token });
  const dispatcher = createOutboxDispatcher({
    repository,
    config: { rateLimitSecret },
    env,
    telegramFactory,
    // Publishing runs through the Bot API (bot as channel admin) and needs no Owner
    // session. The executor is attached for one case only: a forward destination the
    // Owner picked in the panel is delivered by the logged-in account, and that has to
    // happen right after the approval — not at the daily cron. The session string is
    // read from Vault for that single forward and never leaves the process.
    mtproto: createPublisherFromEnv({ repository, env }),
  });
  let handler;
  try {
    handler = createTelegramWebhookHandler({
      expectedSecret,
      repository,
      // The router itself never calls Telegram. The one exception is made here, before
      // the transaction: a fresh proof that the presser administers the review group.
      router: async (args) => processTelegramUpdate({
        ...args,
        config: {
          ...args.config,
          ...(await resolveGroupAdminAssertion({
            update: args.update,
            repository,
            telegramFactory,
          })),
        },
      }),
      routerConfig: { rateLimitSecret, env },
      afterIngest: async (result) => {
        // A duplicate update still drains: a previous attempt may have committed its jobs
        // and then failed to answer Telegram. Draining is idempotent (leased, single writer).
        const startedAt = Date.now();
        await dispatcher.drain({ limit: INLINE_DRAIN_LIMIT, maxMs: INLINE_DRAIN_MAX_MS });
        const waitMs = delayedDrainWaitMs(result?.jobs);
        if (waitMs > 0) {
          await new Promise((resolve) => { setTimeout(resolve, waitMs); });
          await dispatcher.drain({ limit: INLINE_DRAIN_LIMIT, maxMs: INLINE_DRAIN_MAX_MS });
          return;
        }
        // An Owner-account forward is one long job: it runs past the inline budget and
        // leaves its own follow-ups (card verdict, sender notice) behind. A short second
        // pass flushes them in the same request instead of waiting for the daily cron.
        if (Date.now() - startedAt > INLINE_DRAIN_MAX_MS) {
          await dispatcher.drain({ limit: INLINE_DRAIN_LIMIT, maxMs: INLINE_FOLLOW_UP_MAX_MS });
        }
      },
    });
  } catch (error) {
    await repository.close().catch(() => {});
    throw error;
  }

  // A keep-alive probe can arrive every minute (or faster). Cache the snapshot
  // briefly so repeated probes cannot turn into a Telegram/DB call amplifier.
  let healthCache = null;
  async function health() {
    const nowMs = Date.now();
    if (healthCache && nowMs - healthCache.at < HEALTH_CACHE_MS) return healthCache.value;
    const value = await readWebhookHealth({ repository, telegramFactory });
    healthCache = { at: nowMs, value };
    return value;
  }

  return Object.freeze({
    handler,
    enabled: true,
    dispatcher,
    health,
    close: () => repository.close(),
  });
}

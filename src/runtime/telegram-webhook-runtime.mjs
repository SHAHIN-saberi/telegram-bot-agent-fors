import { ApplicationError } from '../domain/errors.mjs';
import { isTelegramWebhookEnabled } from '../domain/feature-flags.mjs';
import { createTelegramWebhookHandler } from '../http/telegram-webhook.mjs';
import { TelegramBotApi } from '../integrations/telegram-bot-api.mjs';
import { PostgresRepository, createPostgresPoolFromEnvironment } from '../repositories/postgres-repository.mjs';
import { isValidTelegramWebhookSecret } from '../security/webhook-secret.mjs';
import { processTelegramUpdate } from '../services/update-router.mjs';
import { createOutboxDispatcher } from '../services/outbox-dispatcher.mjs';

const INLINE_DRAIN_LIMIT = 8;
const INLINE_DRAIN_MAX_MS = 4_000;
const HEALTH_CACHE_MS = 30_000;

function loadRateLimitSecret(env) {
  const secret = env.AUTH_RATE_LIMIT_SECRET;
  if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256) {
    throw new ApplicationError('UPDATE_ROUTER_CONFIGURATION_INVALID', 503);
  }
  return secret;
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
  try {
    const token = await repository.getActiveBotToken();
    if (!token) {
      liveState = 'bot_missing';
    } else {
      const info = await telegramFactory(token).getWebhookInfo();
      registered = typeof info.url === 'string' && info.url.length > 0;
      pendingUpdateCount = Number.isInteger(info.pendingUpdateCount) ? info.pendingUpdateCount : 0;
    }
  } catch {
    liveState = 'unavailable';
  }

  return Object.freeze({ enabled: true, registered, pendingUpdateCount, liveState });
}

/**
 * The keep-alive probe is unauthenticated, so its response carries liveness only. Whether the
 * webhook is registered and how many updates Telegram is holding stay behind admin auth
 * (GET /api/admin/webhook), where the panel reads them.
 */
export function toPublicWebhookHealth(health) {
  return Object.freeze({
    enabled: health?.enabled === true,
    liveState: typeof health?.liveState === 'string' ? health.liveState : 'unknown',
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
    telegramFactory,
    // Publish jobs need the persistent MTProto worker; the inline relay never owns
    // an Owner session and must not claim them.
    mtproto: null,
  });
  let handler;
  try {
    handler = createTelegramWebhookHandler({
      expectedSecret,
      repository,
      router: processTelegramUpdate,
      routerConfig: { rateLimitSecret },
      afterIngest: async (result) => {
        if (result?.duplicate) return;
        await dispatcher.drain({
          limit: INLINE_DRAIN_LIMIT,
          maxMs: INLINE_DRAIN_MAX_MS,
          // Publish runs in the daily cron / panel drain (Vercel-only mode);
          // the inline path must stay strictly under the webhook time budget.
          excludeJobTypes: ['publish'],
        });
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

import { ApplicationError } from '../domain/errors.mjs';
import { createTelegramWebhookHandler } from '../http/telegram-webhook.mjs';
import { TelegramBotApi } from '../integrations/telegram-bot-api.mjs';
import { PostgresRepository, createPostgresPoolFromEnvironment } from '../repositories/postgres-repository.mjs';
import { isValidTelegramWebhookSecret } from '../security/webhook-secret.mjs';
import { processTelegramUpdate } from '../services/update-router.mjs';
import { createOutboxDispatcher } from '../services/outbox-dispatcher.mjs';

const INLINE_DRAIN_LIMIT = 8;
const INLINE_DRAIN_MAX_MS = 4_000;

function loadRateLimitSecret(env) {
  const secret = env.AUTH_RATE_LIMIT_SECRET;
  if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256) {
    throw new ApplicationError('UPDATE_ROUTER_CONFIGURATION_INVALID', 503);
  }
  return secret;
}

/** Disabled by default. It requires an explicit operator feature flag and secret injection. */
export async function createTelegramWebhookRuntime(env = process.env) {
  if (env.TELEGRAM_WEBHOOK_ENABLED !== 'true') {
    return Object.freeze({
      handler: null,
      enabled: false,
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
  const dispatcher = createOutboxDispatcher({
    repository,
    config: { rateLimitSecret },
    telegramFactory: (token) => new TelegramBotApi({ token }),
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

  return Object.freeze({
    handler,
    enabled: true,
    dispatcher,
    close: () => repository.close(),
  });
}

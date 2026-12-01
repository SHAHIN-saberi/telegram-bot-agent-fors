import { ApplicationError } from '../domain/errors.mjs';
import { createTelegramWebhookHandler } from '../http/telegram-webhook.mjs';
import { PostgresRepository, createPostgresPoolFromEnvironment } from '../repositories/postgres-repository.mjs';
import { isValidTelegramWebhookSecret } from '../security/webhook-secret.mjs';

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

  const pool = await createPostgresPoolFromEnvironment(env);
  const repository = new PostgresRepository({ pool });
  let handler;
  try {
    handler = createTelegramWebhookHandler({ expectedSecret, repository });
  } catch (error) {
    await repository.close().catch(() => {});
    throw error;
  }

  return Object.freeze({
    handler,
    enabled: true,
    close: () => repository.close(),
  });
}

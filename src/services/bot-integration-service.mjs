import { ApplicationError } from '../domain/errors.mjs';
import { TelegramBotApi, TelegramBotApiError } from '../integrations/telegram-bot-api.mjs';

function adminActionAllowed(actor) {
  return actor && actor.active === true && actor.role === 'superadmin' && actor.authLevel === 'full'
    && typeof actor.adminId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actor.adminId);
}

function safeTelegramError(error) {
  if (error instanceof ApplicationError) return error;
  if (error instanceof TelegramBotApiError) {
    if (error.code === 'TELEGRAM_REQUEST_REJECTED' && [401, 403].includes(error.status)) {
      return new ApplicationError('BOT_TOKEN_REJECTED', 400);
    }
    if (error.status === 429) return new ApplicationError('BOT_API_RATE_LIMITED', 429);
    return new ApplicationError('BOT_API_UNAVAILABLE', 503);
  }
  return new ApplicationError('BOT_API_UNAVAILABLE', 503);
}

function publicIntegration(integration) {
  if (!integration) return Object.freeze({
    configured: false,
    status: 'not_configured',
    username: null,
  });
  return Object.freeze({
    configured: integration.status === 'active' && typeof integration.vaultSecretId === 'string',
    status: integration.status,
    username: integration.status === 'active' ? integration.botUsername : null,
  });
}

export function createBotIntegrationService({
  repository,
  telegramFactory = (token) => new TelegramBotApi({ token }),
} = {}) {
  if (!repository || typeof repository.transaction !== 'function'
      || typeof repository.getBotIntegration !== 'function'
      || typeof repository.createVaultSecret !== 'function'
      || typeof repository.deleteVaultSecret !== 'function') {
    throw new TypeError('A Vault-enabled repository is required');
  }
  if (typeof telegramFactory !== 'function') throw new TypeError('telegramFactory must be a function');

  return Object.freeze({
    async getStatus() {
      return publicIntegration(await repository.getBotIntegration());
    },

    async saveToken({ actor, token }) {
      if (!adminActionAllowed(actor)) throw new ApplicationError('AUTHORIZATION_REQUIRED', 403);
      if (typeof token !== 'string' || token.length > 300) throw new ApplicationError('BOT_TOKEN_INVALID', 400);

      let bot;
      try {
        bot = telegramFactory(token);
        const identity = await bot.getMe();
        if (!identity || identity.isBot !== true || typeof identity.id !== 'string') {
          throw new ApplicationError('BOT_IDENTITY_INVALID', 502);
        }

        const newSecretId = await repository.createVaultSecret({
          secret: token,
          name: 'telegram_bot_token',
          description: 'Server-only Telegram Bot API token for the operations panel',
        });
        let previous;
        try {
          await repository.transaction(async (transaction) => {
            await transaction.acquireBotIntegrationLock();
            previous = await transaction.getBotIntegration();
            await transaction.setBotIntegration({
              botUserId: identity.id,
              botUsername: identity.username,
              vaultSecretId: newSecretId,
              updatedBy: actor.adminId,
            });
            await transaction.appendAudit({
              actorAdminId: actor.adminId,
              action: 'bot_token.configure',
              resourceType: 'bot_integration',
              resourceId: identity.id,
              metadata: {
                botUserId: identity.id,
                username: identity.username,
                replaced: previous?.status === 'active',
              },
            });
          });
        } catch (error) {
          await repository.deleteVaultSecret(newSecretId).catch(() => {});
          throw error;
        }

        if (previous?.vaultSecretId && previous.vaultSecretId !== newSecretId) {
          await repository.deleteVaultSecret(previous.vaultSecretId).catch(() => {});
        }
        return Object.freeze({
          configured: true,
          status: 'active',
          username: identity.username,
        });
      } catch (error) {
        throw safeTelegramError(error);
      }
    },

    async disconnect({ actor }) {
      if (!adminActionAllowed(actor)) throw new ApplicationError('AUTHORIZATION_REQUIRED', 403);
      let previous;
      await repository.transaction(async (transaction) => {
        await transaction.acquireBotIntegrationLock();
        previous = await transaction.getBotIntegration();
        await transaction.disableBotIntegration({ updatedBy: actor.adminId });
        await transaction.appendAudit({
          actorAdminId: actor.adminId,
          action: 'bot_token.disconnect',
          resourceType: 'bot_integration',
          resourceId: previous?.botUserId ?? null,
          metadata: { wasConfigured: previous?.status === 'active' },
        });
      });
      if (previous?.vaultSecretId) {
        await repository.deleteVaultSecret(previous.vaultSecretId).catch(() => {});
      }
      return Object.freeze({ configured: false, status: 'disabled', username: null });
    },
  });
}

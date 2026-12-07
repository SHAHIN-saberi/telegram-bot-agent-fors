import { ApplicationError } from '../domain/errors.mjs';
import { missingDiscoveryUpdates, normalizeTelegramId } from '../domain/telegram-updates.mjs';
import { assertRecentDestinationStepUp, validateDestinationSelection } from '../domain/destination-policy.mjs';

/**
 * Verifies and atomically stores a destination. `actor` must be produced by the
 * authenticated server session layer, and repository.transaction must be ACID.
 */
export async function configureDestination({
  actor,
  environment,
  purpose,
  chatId,
  expectedBotUserId,
  telegram,
  repository,
  now = () => new Date(),
}) {
  if (!telegram || typeof telegram.getChat !== 'function' || typeof telegram.getChatMember !== 'function') {
    throw new ApplicationError('TELEGRAM_CLIENT_UNAVAILABLE', 503);
  }
  if (!repository || typeof repository.getKnownChat !== 'function' || typeof repository.transaction !== 'function') {
    throw new ApplicationError('DESTINATION_STORAGE_UNAVAILABLE', 503);
  }

  // The authenticated session uses adminId; never accept a caller-supplied
  // legacy `id` in its place. The domain policy uses an actor with an `id`.
  if (actor?.authLevel !== 'full' || typeof actor.adminId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actor.adminId)) {
    throw new ApplicationError('ADMIN_FORBIDDEN', 403);
  }
  const policyActor = { ...actor, id: actor.adminId };
  const requestStartedAt = now();
  assertRecentDestinationStepUp(policyActor, requestStartedAt);

  const normalizedId = normalizeTelegramId(chatId);
  const initialRecord = await repository.getKnownChat(normalizedId);
  if (!initialRecord || initialRecord.active !== true) {
    // The bot has never seen this chat. If Telegram's live registration filters out the
    // events that would have revealed it, removing and re-adding the bot cannot help:
    // the registration itself has to be renewed first. Say so instead of "unknown chat".
    if (typeof telegram.getWebhookInfo === 'function') {
      let info = null;
      try {
        info = await telegram.getWebhookInfo();
      } catch {
        info = null;
      }
      if (info && missingDiscoveryUpdates(info.allowedUpdates).length > 0) {
        throw new ApplicationError('CHAT_DISCOVERY_DISABLED', 409);
      }
    }
    throw new ApplicationError('CHAT_NOT_KNOWN', 404);
  }

  const botId = normalizeTelegramId(expectedBotUserId, { allowNegative: false });
  const [verifiedChat, botMember] = await Promise.all([
    telegram.getChat(normalizedId),
    telegram.getChatMember(normalizedId, botId),
  ]);
  const verifiedAt = now();
  const selection = validateDestinationSelection({
    actor: policyActor,
    environment,
    purpose,
    chatId: normalizedId,
    knownChat: initialRecord,
    verifiedChat,
    botMember,
    expectedBotUserId: botId,
    verifiedAt,
    now: verifiedAt,
  });

  return repository.transaction(async (transaction) => {
    const currentRecord = await transaction.getKnownChat(normalizedId);
    if (!currentRecord || currentRecord.active !== true
        || String(currentRecord.chatId) !== normalizedId
        || currentRecord.chatType !== initialRecord.chatType) {
      throw new ApplicationError('CHAT_NOT_KNOWN', 409);
    }

    await transaction.upsertDestination(selection);
    await transaction.appendAudit({
      actorAdminId: actor.adminId,
      action: 'destination.configure',
      resourceType: 'destination',
      resourceId: `${environment}:${purpose}`,
      metadata: { chatId: normalizedId, chatType: selection.chatType },
    });
    return selection;
  });
}

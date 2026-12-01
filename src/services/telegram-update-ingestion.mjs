import { createHash } from 'node:crypto';
import { ApplicationError } from '../domain/errors.mjs';
import { extractKnownChatFromUpdate, normalizeTelegramId } from '../domain/telegram-updates.mjs';
import { verifyTelegramWebhookSecret } from '../security/webhook-secret.mjs';

const MAX_UPDATE_BYTES = 1_000_000;

function updateTypeOf(update) {
  const fields = Object.keys(update).filter((key) => key !== 'update_id');
  if (fields.length !== 1 || fields[0].length > 64) {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }
  return fields[0];
}

/**
 * Accepts one already-parsed Telegram update. The repository must implement a
 * transaction with a unique update_id insert; no raw update/message content is persisted.
 */
export async function ingestTelegramUpdate({
  receivedSecret,
  expectedSecret,
  update,
  repository,
  now = () => new Date(),
}) {
  if (!verifyTelegramWebhookSecret(receivedSecret, expectedSecret)) {
    throw new ApplicationError('WEBHOOK_UNAUTHORIZED', 401);
  }
  if (!repository || typeof repository.transaction !== 'function') {
    throw new ApplicationError('UPDATE_STORAGE_UNAVAILABLE', 503);
  }
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }

  const updateId = normalizeTelegramId(update.update_id, { allowNegative: false });
  const updateType = updateTypeOf(update);
  let serialized;
  try {
    serialized = JSON.stringify(update);
  } catch {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_UPDATE_BYTES) {
    throw new ApplicationError('TELEGRAM_UPDATE_TOO_LARGE', 413);
  }
  const payloadSha256 = createHash('sha256').update(serialized, 'utf8').digest();
  const chat = extractKnownChatFromUpdate(update);
  const receivedAt = now();
  if (!(receivedAt instanceof Date) || !Number.isFinite(receivedAt.getTime())) {
    throw new ApplicationError('INVALID_CLOCK', 500);
  }

  return repository.transaction(async (transaction) => {
    const inserted = await transaction.insertUpdateOnce({
      updateId,
      updateType,
      payloadSha256,
      receivedAt: receivedAt.toISOString(),
    });
    if (!inserted) return Object.freeze({ accepted: true, duplicate: true, knownChat: false });

    if (chat) {
      await transaction.upsertKnownChat({
        chatId: chat.chatId,
        chatType: chat.chatType,
        title: chat.title,
        username: chat.username,
        evidenceUpdateTypes: [chat.evidence],
        botStatus: chat.botMembership?.status ?? null,
        canPostMessages: chat.botMembership?.canPostMessages ?? false,
        lastSeenUpdateId: updateId,
        lastSeenAt: receivedAt.toISOString(),
        active: chat.botMembership ? chat.botMembership.isMember : true,
      });
    }
    await transaction.markUpdateProcessed(updateId, receivedAt.toISOString());
    return Object.freeze({ accepted: true, duplicate: false, knownChat: Boolean(chat) });
  });
}

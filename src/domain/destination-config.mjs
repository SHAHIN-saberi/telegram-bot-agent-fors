import { normalizeTelegramChatId } from './telegram-updates.mjs';

const ENV_KEYS = Object.freeze({
  moderation: 'TELEGRAM_MODERATION_CHAT_ID',
  publish: 'TELEGRAM_PUBLISH_CHAT_ID',
});

/**
 * Destination configured through the environment instead of the panel. It exists so a
 * serverless deployment can be wired with two chat ids (review group, publish channel)
 * without a passkey step-up. The panel binding always wins when it is active.
 */
export function destinationFromEnv(env, { environment, purpose }) {
  const key = ENV_KEYS[purpose];
  if (!key) return null;
  const raw = env?.[key];
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  let chatId;
  try {
    chatId = normalizeTelegramChatId(raw.trim());
  } catch {
    return null;
  }
  // Groups and channels always carry a negative id; a positive id is a user chat.
  if (!chatId.startsWith('-')) return null;
  return Object.freeze({
    environment,
    purpose,
    chatId,
    chatType: purpose === 'publish' ? 'channel' : 'supergroup',
    title: null,
    username: null,
    active: true,
    mtprotoPeerId: null,
    sendAsVerifiedAt: null,
    verifiedAt: null,
    source: 'env',
  });
}

export async function resolveDestination(tx, env, { environment, purpose }) {
  const binding = await tx.getDestinationBinding({ environment, purpose });
  if (binding && binding.active === true) return binding;
  return destinationFromEnv(env, { environment, purpose });
}

export async function resolveModerationDestination(tx, env) {
  return resolveDestination(tx, env, { environment: 'staging', purpose: 'moderation' });
}

export async function resolvePublishDestination(tx, env) {
  return await resolveDestination(tx, env, { environment: 'production', purpose: 'publish' })
    ?? await resolveDestination(tx, env, { environment: 'staging', purpose: 'publish' });
}

import { ApplicationError } from './errors.mjs';
import { normalizePositiveTelegramId, normalizeTelegramChatId } from './telegram-updates.mjs';

const ENVIRONMENTS = new Set(['staging', 'production']);
const PURPOSES = new Set(['publish', 'moderation']);
const ADMIN_STATUSES = new Set(['creator', 'administrator']);
const CHAT_EVIDENCE = new Set(['channel_post', 'my_chat_member', 'chat_member']);
const STEP_UP_WINDOW_MS = 5 * 60 * 1000;
const VERIFICATION_WINDOW_MS = 60 * 1000;
const FUTURE_CLOCK_SKEW_MS = 30 * 1000;

function deny(code, status = 400) {
  throw new ApplicationError(code, status);
}

function asTimestamp(value) {
  const timestamp = value instanceof Date ? value.getTime() : value;
  return Number.isFinite(timestamp) ? timestamp : NaN;
}

export function assertRecentDestinationStepUp(actor, now = Date.now()) {
  const nowMs = asTimestamp(now);
  if (!Number.isFinite(nowMs)) deny('INVALID_CLOCK', 500);
  if (!actor || actor.active !== true || actor.role !== 'superadmin'
      || typeof actor.id !== 'string' || actor.id.length < 1) {
    deny('ADMIN_FORBIDDEN', 403);
  }
  const verifiedAt = Date.parse(actor.stepUpVerifiedAt ?? '');
  if (!Number.isFinite(verifiedAt) || verifiedAt > nowMs + FUTURE_CLOCK_SKEW_MS
      || nowMs - verifiedAt > STEP_UP_WINDOW_MS) {
    deny('STEP_UP_REQUIRED', 403);
  }
}

function requireFreshVerification(verifiedAt, nowMs) {
  const timestamp = Date.parse(verifiedAt ?? '');
  if (!Number.isFinite(timestamp) || timestamp > nowMs + FUTURE_CLOCK_SKEW_MS
      || nowMs - timestamp > VERIFICATION_WINDOW_MS) {
    deny('CHAT_VERIFICATION_STALE', 409);
  }
}

function memberStatus(member) {
  return member && typeof member.status === 'string' ? member.status : '';
}

/**
 * Validates a server-side destination selection. `actor` must come from verified
 * session middleware; all chat records and Telegram checks must be server-derived.
 */
export function validateDestinationSelection({
  actor,
  environment,
  purpose,
  chatId,
  knownChat,
  verifiedChat,
  botMember,
  expectedBotUserId,
  verifiedAt,
  now = Date.now(),
}) {
  const nowMs = asTimestamp(now);
  if (!Number.isFinite(nowMs)) deny('INVALID_CLOCK', 500);
  assertRecentDestinationStepUp(actor, nowMs);

  if (!ENVIRONMENTS.has(environment) || !PURPOSES.has(purpose)) deny('INVALID_DESTINATION_SCOPE', 400);
  const normalizedId = normalizeTelegramChatId(chatId);
  let knownChatId;
  try {
    knownChatId = normalizeTelegramChatId(knownChat?.chatId);
  } catch {
    deny('CHAT_NOT_KNOWN', 404);
  }
  const evidenceTypes = Array.isArray(knownChat?.evidenceUpdateTypes)
    ? knownChat.evidenceUpdateTypes
    : [knownChat?.evidence];
  if (!knownChat || knownChatId !== normalizedId || knownChat.active !== true
      || !evidenceTypes.some((type) => CHAT_EVIDENCE.has(type))) {
    deny('CHAT_NOT_KNOWN', 404);
  }

  let verifiedId;
  let botId;
  let expectedBotId;
  try {
    verifiedId = normalizeTelegramChatId(verifiedChat?.id);
    botId = normalizePositiveTelegramId(botMember?.userId);
    expectedBotId = normalizePositiveTelegramId(expectedBotUserId);
  } catch {
    deny('CHAT_VERIFICATION_FAILED', 403);
  }
  requireFreshVerification(verifiedAt, nowMs);

  if (verifiedId !== normalizedId || verifiedChat.type !== knownChat.chatType || botId !== expectedBotId) {
    deny('CHAT_VERIFICATION_FAILED', 403);
  }

  const status = memberStatus(botMember);
  if (!ADMIN_STATUSES.has(status)) deny('BOT_ADMIN_REQUIRED', 403);

  if (purpose === 'publish') {
    if (knownChat.chatType !== 'channel' || verifiedChat.type !== 'channel') {
      deny('CHANNEL_REQUIRED', 400);
    }
    if (status !== 'creator' && botMember.canPostMessages !== true && botMember.can_post_messages !== true) {
      deny('BOT_CANNOT_POST', 403);
    }
  } else if (!['group', 'supergroup'].includes(knownChat.chatType)) {
    deny('MODERATION_GROUP_REQUIRED', 400);
  }

  return Object.freeze({
    environment,
    purpose,
    chatId: normalizedId,
    chatType: knownChat.chatType,
    verifiedAt: new Date(nowMs).toISOString(),
    changedBy: actor.id,
  });
}

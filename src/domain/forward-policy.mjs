import { ApplicationError } from './errors.mjs';
import { normalizePositiveTelegramId, normalizeTelegramChatId } from './telegram-updates.mjs';

const MAX_INT64 = 9_223_372_036_854_775_807n;
const PEER_KEY_PATTERN = /^(self|user|chat|channel):([1-9]\d{0,18})$/;
const CHAT_TYPES = new Set(['self', 'private', 'group', 'supergroup', 'channel']);
const TITLE_MAX_LENGTH = 256;
const USERNAME_MAX_LENGTH = 64;

/** Raised when the transport result of a forward cannot be proven either way. */
export const FORWARD_UNCERTAIN = 'FORWARD_UNCERTAIN';

function refuse(code, status = 409) {
  throw new ApplicationError(code, status);
}

function decimalId(value) {
  if (value === null || value === undefined) return null;
  let text;
  try {
    text = String(value);
  } catch {
    return null;
  }
  if (!/^[1-9]\d{0,18}$/.test(text) || BigInt(text) > MAX_INT64) return null;
  return text;
}

/** `channel:123` / `chat:45` / `user:777` / `self:777`, or null when the shape is wrong. */
export function normalizePeerKey(value) {
  if (typeof value !== 'string') return null;
  const match = PEER_KEY_PATTERN.exec(value.trim());
  if (!match) return null;
  const id = decimalId(match[2]);
  return id === null ? null : `${match[1]}:${id}`;
}

/**
 * The Owner-account peer behind a Bot API chat id. Supergroups and channels are
 * exposed by the Bot API as "-100" + channel id, basic groups as "-" + chat id and
 * private chats as the bare user id.
 */
export function peerKeyFromChatId(chatId) {
  let normalized;
  try {
    normalized = normalizeTelegramChatId(chatId);
  } catch {
    return null;
  }
  const channel = /^-100([1-9]\d{0,18})$/.exec(normalized);
  if (channel) return `channel:${channel[1]}`;
  const chat = /^-([1-9]\d{0,18})$/.exec(normalized);
  if (chat) return `chat:${chat[1]}`;
  return /^[1-9]\d{0,18}$/.test(normalized) ? `user:${normalized}` : null;
}

/** The Bot API chat id a peer key stands for; used for display and for delete links. */
export function chatIdFromPeerKey(peerKey) {
  const normalized = normalizePeerKey(peerKey);
  if (normalized === null) return null;
  const [kind, id] = normalized.split(':');
  if (kind === 'channel') return `-100${id}`;
  if (kind === 'chat') return `-${id}`;
  return id;
}

function boundedText(value, maximumLength) {
  if (typeof value !== 'string') return null;
  const text = Array.from(value.normalize('NFC')).slice(0, maximumLength).join('').trim();
  return text.length > 0 ? text : null;
}

function rights(value) {
  return value && typeof value === 'object' ? value : null;
}

/**
 * Whether the logged-in account may send into this dialog, judged from the rights
 * Telegram reports for the current user. It is a hint for the list, never a proof:
 * the forward itself is the authority and a refusal stays a refusal.
 */
function canSendTo(entity, kind, chatType) {
  if (kind === 'self') return true;
  if (kind === 'user') return entity.deleted !== true;
  const banned = rights(entity.bannedRights);
  if (banned?.sendMessages === true) return false;
  if (kind === 'chat') {
    // A basic group: the current user's own restriction was checked above; a default
    // ban is treated as "no", because admin rights are not part of the dialog entity.
    return rights(entity.defaultBannedRights)?.sendMessages !== true;
  }
  const admin = rights(entity.adminRights);
  if (chatType === 'channel') {
    // A broadcast channel only accepts posts from admins who may post.
    return admin?.postMessages === true;
  }
  // A supergroup: members may write unless the group bans it for everyone, in which
  // case only admins can.
  if (rights(entity.defaultBannedRights)?.sendMessages === true) return admin !== null;
  return true;
}

/**
 * One GramJS dialog as panel-safe facts. The entity class is read from `className`
 * instead of `instanceof Api.*`, so this policy never imports GramJS and can be
 * tested with plain objects. Forbidden/empty peers are dropped: nothing can be sent.
 */
export function normalizeOwnerDialog(dialog) {
  const entity = dialog?.entity;
  if (!entity || typeof entity !== 'object') return null;
  const className = typeof entity.className === 'string' ? entity.className : '';
  const id = decimalId(entity.id);
  if (id === null) return null;

  let kind;
  let chatType;
  if (className === 'User') {
    kind = entity.isSelf === true ? 'self' : 'user';
    chatType = kind === 'self' ? 'self' : 'private';
  } else if (className === 'Chat') {
    kind = 'chat';
    chatType = 'group';
  } else if (className === 'Channel') {
    kind = 'channel';
    chatType = entity.megagroup === true ? 'supergroup' : 'channel';
  } else {
    return null;
  }

  const peerKey = `${kind}:${id}`;
  return Object.freeze({
    peerKey,
    chatId: chatIdFromPeerKey(peerKey),
    chatType,
    title: boundedText(dialog.title ?? entity.title, TITLE_MAX_LENGTH),
    username: boundedText(entity.username, USERNAME_MAX_LENGTH),
    canSend: canSendTo(entity, kind, chatType),
  });
}

function normalizeMessageIds(ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) refuse('INVALID_SOURCE_MESSAGES', 400);
  let normalized;
  try {
    normalized = ids.map((id) => normalizePositiveTelegramId(id));
  } catch {
    refuse('INVALID_SOURCE_MESSAGES', 400);
  }
  if (new Set(normalized).size !== normalized.length) refuse('INVALID_SOURCE_MESSAGES', 400);
  return normalized;
}

/**
 * Builds an immutable forward command only when every precondition is explicit.
 *
 * The forward is made by the logged-in Owner account, so unlike `buildPublishCommand`
 * there is no send-as channel and no channel-only destination: any dialog of that
 * account may be the target. What stays fail-closed is the source (the anonymous
 * review-group copy, never the bot's private chat), the approved state, the Owner
 * session identity, and the rule that the target may not be the review group itself.
 */
export function buildForwardCommand({
  submission,
  destination,
  ownerSession,
  expectedOwnerUserId,
  now = Date.now(),
}) {
  const nowMs = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(nowMs)) refuse('INVALID_CLOCK', 500);
  // `publishing` is the approved state once the single-writer has claimed it.
  if (!submission || !['approved', 'publishing'].includes(submission.state)) {
    refuse('SUBMISSION_NOT_APPROVED');
  }
  if (typeof submission.id !== 'string' || submission.id.length < 1 || submission.id.length > 128) {
    refuse('SUBMISSION_ID_INVALID', 400);
  }
  if (!destination || destination.active !== true) refuse('FORWARD_DESTINATION_INACTIVE');
  const destinationPeerKey = normalizePeerKey(destination.peerKey);
  if (destinationPeerKey === null || !CHAT_TYPES.has(destination.chatType)) {
    refuse('FORWARD_DESTINATION_INVALID', 400);
  }
  if (!ownerSession || ownerSession.status !== 'connected' || ownerSession.revoked === true
      || ownerSession.hasSession === false) {
    refuse('OWNER_SESSION_NOT_READY', 503);
  }

  let ownerUserId;
  let expectedId;
  try {
    ownerUserId = normalizePositiveTelegramId(ownerSession.ownerUserId);
    expectedId = normalizePositiveTelegramId(expectedOwnerUserId);
  } catch {
    refuse('OWNER_ID_MISMATCH', 403);
  }
  if (ownerUserId !== expectedId) refuse('OWNER_ID_MISMATCH', 403);

  let sourceChatId;
  try {
    sourceChatId = normalizeTelegramChatId(submission.stagingChatId);
  } catch {
    refuse('INVALID_FORWARD_SOURCE', 400);
  }
  const sourcePeerKey = peerKeyFromChatId(sourceChatId);
  if (sourcePeerKey === null) refuse('INVALID_FORWARD_SOURCE', 400);
  if (sourcePeerKey === destinationPeerKey) refuse('FORWARD_DESTINATION_IS_SOURCE');

  const sourceMessageIds = normalizeMessageIds(submission.stagingMessageIds);
  return Object.freeze({
    submissionId: submission.id,
    sourceChatId,
    sourcePeerKey,
    sourceMessageIds: Object.freeze(sourceMessageIds),
    destinationPeerKey,
    destinationChatId: chatIdFromPeerKey(destinationPeerKey),
    ownerUserId,
  });
}

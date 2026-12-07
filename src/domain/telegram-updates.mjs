import { ApplicationError } from './errors.mjs';

const MAX_INT64 = 9_223_372_036_854_775_807n;
const MIN_INT64 = -9_223_372_036_854_775_808n;
const DESTINATION_CHAT_TYPES = new Set(['channel', 'group', 'supergroup']);
const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member', 'restricted', 'left', 'kicked']);

function invalidUpdate() {
  return new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
}

export function normalizeTelegramId(value, { allowNegative = true } = {}) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw invalidUpdate();
    text = String(value);
  } else if (typeof value === 'string' && /^-?(?:0|[1-9]\d{0,18})$/.test(value)) {
    text = value;
  } else {
    throw invalidUpdate();
  }

  if (text === '-0') throw invalidUpdate();
  let parsed;
  try {
    parsed = BigInt(text);
  } catch {
    throw invalidUpdate();
  }
  if (parsed < MIN_INT64 || parsed > MAX_INT64 || (!allowNegative && parsed < 0n)) {
    throw invalidUpdate();
  }
  return parsed.toString();
}

export function normalizeTelegramChatId(value) {
  const chatId = normalizeTelegramId(value);
  if (chatId === '0') throw invalidUpdate();
  return chatId;
}

export function normalizePositiveTelegramId(value) {
  const id = normalizeTelegramId(value, { allowNegative: false });
  if (id === '0') throw invalidUpdate();
  return id;
}

function boundedText(value, maximumLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalidUpdate();
  return Array.from(value.normalize('NFC')).slice(0, maximumLength).join('');
}

function identifyEvent(update) {
  if (update.channel_post?.chat) {
    return { chat: update.channel_post.chat, source: 'channel_post', botMember: null };
  }
  if (update.my_chat_member?.chat) {
    const member = update.my_chat_member.new_chat_member;
    return { chat: update.my_chat_member.chat, source: 'my_chat_member', botMember: member ?? null };
  }
  if (update.chat_member?.chat) {
    // chat_member is about the member in the event, which is not necessarily this bot.
    return { chat: update.chat_member.chat, source: 'chat_member', botMember: null };
  }
  return null;
}

function normalizeBotMembership(member) {
  if (!member || typeof member !== 'object') return null;
  const status = member.status;
  if (!MEMBER_STATUSES.has(status)) throw invalidUpdate();
  const isMember = status === 'creator' || status === 'administrator' || status === 'member'
    || (status === 'restricted' && member.is_member === true);
  return Object.freeze({
    status,
    isMember,
    canPostMessages: member.can_post_messages === true,
    canSendMessages: member.can_send_messages === true,
  });
}

/**
 * Extracts only group/channel records evidenced by an actual supported Bot API update.
 * It deliberately does not infer permissions from the presence of a chat object.
 */
export function extractKnownChatFromUpdate(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) throw invalidUpdate();
  const event = identifyEvent(update);
  if (!event) return null;

  const { chat } = event;
  if (!chat || typeof chat !== 'object' || !DESTINATION_CHAT_TYPES.has(chat.type)) return null;
  const chatId = normalizeTelegramChatId(chat.id);
  const updateId = update.update_id === undefined ? null : normalizeTelegramId(update.update_id, { allowNegative: false });

  return Object.freeze({
    chatId,
    chatType: chat.type,
    title: boundedText(chat.title, 256),
    username: boundedText(chat.username, 64),
    evidence: event.source,
    botMembership: normalizeBotMembership(event.botMember),
    updateId,
  });
}

export const REQUIRED_CHAT_DISCOVERY_UPDATES = Object.freeze([
  'channel_post',
  'my_chat_member',
  'chat_member',
]);

// The two types without which no group or channel can ever become a known chat: the
// bot learns about a chat from its own membership change (my_chat_member) or from a
// post in a channel it administers (channel_post). `chat_member` is extra evidence
// about a chat the bot is already in, not a prerequisite.
const ESSENTIAL_CHAT_DISCOVERY_UPDATES = Object.freeze(['channel_post', 'my_chat_member']);

/**
 * Which essential discovery update types a live Telegram registration will not deliver.
 * `null`, `undefined` and `[]` all mean Telegram's own default (every type except
 * chat_member, message_reaction and message_reaction_count), which delivers both
 * essential types; any explicit list is compared entry by entry.
 */
export function missingDiscoveryUpdates(registeredUpdates) {
  if (registeredUpdates === null || registeredUpdates === undefined) return Object.freeze([]);
  if (!Array.isArray(registeredUpdates) || registeredUpdates.some((item) => typeof item !== 'string')) {
    throw new ApplicationError('INVALID_ALLOWED_UPDATES', 400);
  }
  if (registeredUpdates.length === 0) return Object.freeze([]);
  const registered = new Set(registeredUpdates);
  return Object.freeze(ESSENTIAL_CHAT_DISCOVERY_UPDATES.filter((type) => !registered.has(type)));
}

export function withRequiredDiscoveryUpdates(configuredUpdates = []) {
  if (!Array.isArray(configuredUpdates) || configuredUpdates.some((item) => typeof item !== 'string')) {
    throw new ApplicationError('INVALID_ALLOWED_UPDATES', 400);
  }
  return [...new Set([...configuredUpdates, ...REQUIRED_CHAT_DISCOVERY_UPDATES])];
}

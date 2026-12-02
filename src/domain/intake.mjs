import { ApplicationError } from './errors.mjs';
import { normalizeTelegramChatId, normalizePositiveTelegramId } from './telegram-updates.mjs';

const CONTENT_KINDS = new Set([
  'text', 'photo', 'video', 'audio', 'voice', 'video_note', 'document',
  'animation', 'sticker', 'poll', 'album', 'contact', 'location', 'venue', 'dice',
]);

const UNSUPPORTED_KINDS = new Set([
  'service', 'paid_media', 'giveaway', 'giveaway_winners', 'invoice', 'web_app',
  'game', 'story',
]);

/**
 * Classify a private/group message into a storable content kind.
 * Text is never persisted by the caller; only the kind and message references are.
 */
export function classifyMessageContent(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new ApplicationError('MESSAGE_INVALID', 400);
  }
  if (message.media_group_id !== undefined && message.media_group_id !== null) {
    if (typeof message.media_group_id !== 'string'
        || message.media_group_id.length < 1 || message.media_group_id.length > 64) {
      throw new ApplicationError('MESSAGE_INVALID', 400);
    }
  }
  if (message.service_message === true || message.new_chat_members !== undefined) {
    return Object.freeze({ kind: 'service', supported: false, mediaGroupId: null });
  }
  if (message.photo) return withAlbum('photo', message);
  if (message.video) return withAlbum('video', message);
  if (message.animation) return withAlbum('animation', message);
  if (message.voice) return withAlbum('voice', message);
  if (message.video_note) return withAlbum('video_note', message);
  if (message.audio) return withAlbum('audio', message);
  if (message.sticker) return withAlbum('sticker', message);
  if (message.document) return withAlbum('document', message);
  if (message.poll) return withAlbum('poll', message);
  if (message.venue) return withAlbum('venue', message);
  if (message.location) return withAlbum('location', message);
  if (message.contact) return withAlbum('contact', message);
  if (message.dice) return withAlbum('dice', message);
  if (message.game || message.invoice || message.web_app_data) {
    return Object.freeze({ kind: 'unsupported', supported: false, mediaGroupId: null });
  }
  if (typeof message.text === 'string' && message.text.length > 0) {
    if (message.text.length > 4_096) {
      throw new ApplicationError('MESSAGE_TEXT_INVALID', 400);
    }
    return withAlbum('text', message);
  }
  if (message.caption !== undefined || message.entities !== undefined || message.caption_entities !== undefined) {
    return Object.freeze({ kind: 'unsupported', supported: false, mediaGroupId: null });
  }
  return Object.freeze({ kind: 'unsupported', supported: false, mediaGroupId: null });
}

function withAlbum(kind, message) {
  const mediaGroupId = message.media_group_id ?? null;
  if (mediaGroupId !== null && (typeof mediaGroupId !== 'string'
      || mediaGroupId.length < 1 || mediaGroupId.length > 64)) {
    throw new ApplicationError('MESSAGE_INVALID', 400);
  }
  const supported = !UNSUPPORTED_KINDS.has(kind) && CONTENT_KINDS.has(kind);
  return Object.freeze({ kind, supported, mediaGroupId });
}

export function assertSupportedContent(classification) {
  if (!classification?.supported) {
    throw new ApplicationError('MESSAGE_CONTENT_UNSUPPORTED', 415);
  }
  return classification;
}

/**
 * Strictly parse a Telegram message link. Never fetches the URL; the caller must match
 * the resolved target against its configured destination before acting.
 */
export function parseMessageLink(raw) {
  if (typeof raw !== 'string') throw new ApplicationError('MESSAGE_LINK_INVALID', 400);
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 512) throw new ApplicationError('MESSAGE_LINK_INVALID', 400);
  if (/\s/.test(trimmed)) throw new ApplicationError('MESSAGE_LINK_INVALID', 400);
  let parsed;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    throw new ApplicationError('MESSAGE_LINK_INVALID', 400);
  }
  if (!['https:', 'http:'].includes(parsed.protocol)
      || !['t.me', 'www.t.me'].includes(parsed.hostname.toLowerCase())
      || parsed.username || parsed.password || parsed.port) {
    throw new ApplicationError('MESSAGE_LINK_TARGET_INVALID', 400);
  }
  const path = parsed.pathname;
  const publicMatch = /^\/([A-Za-z][A-Za-z0-9_]{3,31})\/(\d{1,10})\/?$/.exec(path);
  const privateMatch = /^\/c\/(\d{5,20})\/(\d{1,10})\/?$/.exec(path);
  if (privateMatch) {
    return Object.freeze({
      scope: 'private',
      username: null,
      internalId: privateMatch[1],
      messageId: privateMatch[2],
    });
  }
  if (publicMatch) {
    return Object.freeze({
      scope: 'public',
      username: publicMatch[1],
      internalId: null,
      messageId: publicMatch[2],
    });
  }
  throw new ApplicationError('MESSAGE_LINK_INVALID', 400);
}

/**
 * Match a parsed link against the configured publish destination.
 * Private links encode the channel internal id as -100<id>; public links must match username.
 */
export function matchLinkToDestination(link, destination) {
  if (!destination || typeof destination !== 'object') {
    throw new ApplicationError('MESSAGE_LINK_TARGET_INVALID', 400);
  }
  const chatId = normalizeTelegramChatId(destination.chatId);
  if (link.scope === 'private') {
    // t.me/c/<id>/ links carry the absolute channel id without the leading minus.
    const expected = chatId.startsWith('-100') ? chatId.slice(1) : null;
    if (!expected || expected !== link.internalId) {
      throw new ApplicationError('MESSAGE_LINK_TARGET_MISMATCH', 403);
    }
    return Object.freeze({ chatId, messageId: link.messageId });
  }
  const username = destination.username ? String(destination.username).replace(/^@/, '') : null;
  if (!username || username.toLowerCase() !== link.username.toLowerCase()) {
    throw new ApplicationError('MESSAGE_LINK_TARGET_MISMATCH', 403);
  }
  return Object.freeze({ chatId, messageId: link.messageId });
}

export function normalizeAdminUserId(value) {
  return normalizePositiveTelegramId(value);
}

export function deleteRequestFromText(text) {
  if (typeof text !== 'string') throw new ApplicationError('MESSAGE_INVALID', 400);
  const match = /^\/delete(?:@[A-Za-z0-9_]{5,32})?\s+(\S+)\s*$/.exec(text.trim());
  if (!match) throw new ApplicationError('DELETE_COMMAND_INVALID', 400);
  return match[1];
}

export function publishRequestFromText(text) {
  if (typeof text !== 'string') throw new ApplicationError('MESSAGE_INVALID', 400);
  const trimmed = text.trim();
  if (/^\/publish(?:@[A-Za-z0-9_]{5,32})?(?:\s+[\s\S]*)?$/.test(trimmed)) return true;
  return false;
}

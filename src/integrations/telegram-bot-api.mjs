import { ApplicationError } from '../domain/errors.mjs';
import { normalizePositiveTelegramId, normalizeTelegramChatId } from '../domain/telegram-updates.mjs';

const API_ORIGIN = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1_000_000;

/**
 * Map Telegram's free-text error description onto a tiny allowlisted enum so control
 * flow can react without ever storing or exposing raw response text (which the
 * existing test contract forbids because descriptions may echo unexpected content).
 */
function classifyTelegramReason(description) {
  if (typeof description !== 'string' || description.length > 512) return null;
  if (description.includes('message is not modified')) return 'message_not_modified';
  if (description.includes("message can't be edited") || description.includes('message to edit not found')) {
    return 'message_uneditable';
  }
  if (description.includes("message can't be deleted") || description.includes('message to delete not found')) {
    return 'message_delete_invalid';
  }
  if (description.includes('query is too old') || description.includes('query ID is invalid')) {
    return 'query_expired';
  }
  if (description.includes('bot was blocked by the user') || description.includes('user is deactivated')) {
    return 'recipient_unreachable';
  }
  if (description.includes('chat not found') || description.includes('bot is not a member')
      || description.includes('CHAT_NOT_FOUND')) {
    return 'chat_not_found';
  }
  if (description.includes('message to copy not found') || description.includes('message to forward not found')
      || description.includes('message not found') || description.includes('MESSAGE_ID_INVALID')) {
    return 'message_not_found';
  }
  if (description.includes('not enough rights') || description.includes('have no rights')
      || description.includes('CHAT_ADMIN_REQUIRED')) {
    return 'insufficient_rights';
  }
  if (description.includes("can't be copied") || description.includes("can't be forwarded")
      || description.includes('FORWARDS_RESTRICTED') || description.includes('protected content')) {
    return 'content_protected';
  }
  return null;
}

export class TelegramBotApiError extends Error {
  constructor(code, { status = 503, retryAfterSeconds = null, description = null } = {}) {
    super(code);
    this.name = 'TelegramBotApiError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    // Allowlisted classification only; raw Telegram description text is never kept.
    this.reason = classifyTelegramReason(description);
  }
}

function validateToken(token) {
  if (typeof token !== 'string' || token.length > 300
      || !/^\d{1,20}:[A-Za-z0-9_-]{8,256}$/.test(token)) {
    throw new ApplicationError('BOT_TOKEN_INVALID', 400);
  }
  return token;
}

function toChatId(value) {
  try {
    return normalizeTelegramChatId(value);
  } catch {
    throw new ApplicationError('CHAT_ID_INVALID', 400);
  }
}

function toUserId(value) {
  try {
    const id = normalizePositiveTelegramId(value);
    const number = Number(id);
    if (!Number.isSafeInteger(number)) throw new Error('not safe');
    return number;
  } catch {
    throw new ApplicationError('USER_ID_INVALID', 400);
  }
}

function menuText(text) {
  if (typeof text !== 'string' || text.length < 1 || text.length > 4096) {
    throw new ApplicationError('MESSAGE_TEXT_INVALID', 400);
  }
  return text;
}

function menuKeyboard(rows) {
  if (!Array.isArray(rows) || rows.length > 10) throw new ApplicationError('KEYBOARD_INVALID', 400);
  return { inline_keyboard: rows.map((row) => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 8) throw new ApplicationError('KEYBOARD_INVALID', 400);
    return row.map((button) => {
      if (!button || typeof button.text !== 'string' || button.text.length < 1 || button.text.length > 64) {
        throw new ApplicationError('KEYBOARD_INVALID', 400);
      }
      // Only two kinds of link are ever rendered: a tg:// mention of the sender and a
      // public t.me profile. Any other URL is rejected before it reaches Telegram.
      if (typeof button.url === 'string' && button.callbackData === undefined
          && (/^tg:\/\/user\?id=[1-9][0-9]{0,19}$/.test(button.url)
            || /^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}$/.test(button.url))) {
        return { text: button.text, url: button.url };
      }
      if (typeof button.callbackData !== 'string' || Buffer.byteLength(button.callbackData, 'utf8') < 1
          || Buffer.byteLength(button.callbackData, 'utf8') > 64 || button.url !== undefined) {
        throw new ApplicationError('KEYBOARD_INVALID', 400);
      }
      return { text: button.text, callback_data: button.callbackData };
    });
  }) };
}

function messageId(value) {
  try {
    const id = Number(normalizePositiveTelegramId(value));
    if (!Number.isSafeInteger(id)) throw new Error();
    return id;
  } catch {
    throw new ApplicationError('MESSAGE_ID_INVALID', 400);
  }
}

function sentMessage(result, chatId) {
  try {
    if (toChatId(result?.chat?.id) !== chatId) throw new Error();
    return Object.freeze({ chatId, messageId: String(messageId(result?.message_id)) });
  } catch {
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }
}

function safeRetryAfter(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 86_400 ? value : null;
}

function boundedText(value, maximumLength) {
  return typeof value === 'string'
    ? Array.from(value.normalize('NFC')).slice(0, maximumLength).join('')
    : null;
}

async function readJsonBounded(response) {
  const contentLength = Number(response.headers?.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_TOO_LARGE', { status: 502 });
  }

  const reader = response.body?.getReader();
  if (!reader) throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_TOO_LARGE', { status: 502 });
    }
    chunks.push(Buffer.from(value));
  }

  let json;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, totalBytes)));
  } catch {
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }
  return json;
}

function mapChat(result) {
  if (!result || typeof result !== 'object' || !['private', 'group', 'supergroup', 'channel'].includes(result.type)) {
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }
  let id;
  try {
    id = normalizeTelegramChatId(result.id);
  } catch {
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }
  return Object.freeze({
    id,
    type: result.type,
    title: boundedText(result.title, 256),
    username: boundedText(result.username, 64),
  });
}

function mapChatMember(result) {
  if (!result || typeof result !== 'object' || typeof result.status !== 'string'
      || !result.user || !Number.isSafeInteger(result.user.id) || result.user.id < 1) {
    throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }
  return Object.freeze({
    userId: String(result.user.id),
    status: result.status,
    isMember: result.status === 'creator' || result.status === 'administrator' || result.status === 'member'
      || (result.status === 'restricted' && result.is_member === true),
    canPostMessages: result.can_post_messages === true,
    canSendMessages: result.can_send_messages === true,
  });
}

/** Server-only Bot API client. Never log or return its request URL: Telegram tokens are in the path. */
export class TelegramBotApi {
  #token;
  #fetch;
  #timeoutMs;

  constructor({ token, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.#token = validateToken(token);
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError('timeoutMs is outside the allowed range');
    }
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
  }

  async getMe() {
    const result = await this.#request('getMe', {});
    if (!result || !Number.isSafeInteger(result.id) || result.id < 1 || result.is_bot !== true) {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
    return Object.freeze({
      id: String(result.id),
      username: boundedText(result.username, 64),
      isBot: true,
    });
  }

  async getChat(chatId) {
    return mapChat(await this.#request('getChat', { chat_id: toChatId(chatId) }));
  }

  async getChatMember(chatId, userId) {
    return mapChatMember(await this.#request('getChatMember', {
      chat_id: toChatId(chatId),
      user_id: toUserId(userId),
    }));
  }

  // Callers must persist intent before dispatch and handle ambiguous timeouts;
  // these operations are not automatically retried or wired to the webhook.
  async sendMenu({ chatId, text, buttons = [], replyToMessageId = null }) {
    const chat = toChatId(chatId);
    const payload = {
      chat_id: chat, text: menuText(text), reply_markup: menuKeyboard(buttons),
    };
    if (replyToMessageId !== null && replyToMessageId !== undefined) {
      payload.reply_to_message_id = messageId(replyToMessageId);
    }
    const result = await this.#request('sendMessage', payload);
    return sentMessage(result, chat);
  }

  async editMenu({ chatId, messageId: id, text, buttons = [] }) {
    const chat = toChatId(chatId);
    const msg = messageId(id);
    const result = await this.#request('editMessageText', {
      chat_id: chat, message_id: msg, text: menuText(text), reply_markup: menuKeyboard(buttons),
    });
    const response = sentMessage(result, chat);
    if (response.messageId !== String(msg)) throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    return response;
  }

  async answerCallback(callbackId) {
    if (typeof callbackId !== 'string' || callbackId.length < 1 || callbackId.length > 256) {
      throw new ApplicationError('CALLBACK_ID_INVALID', 400);
    }
    const result = await this.#request('answerCallbackQuery', { callback_query_id: callbackId });
    if (result !== true) throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
  }

  /** Copy one message server-side; no media bytes pass through this process. */
  async copyMessage({
    chatId,
    fromChatId,
    messageId: id,
    caption = null,
    disableNotification = false,
    buttons = null,
  }) {
    const payload = {
      chat_id: toChatId(chatId),
      from_chat_id: toChatId(fromChatId),
      message_id: messageId(id),
    };
    if (caption !== null && caption !== undefined) payload.caption = menuText(caption);
    if (disableNotification === true) payload.disable_notification = true;
    if (buttons !== null && buttons !== undefined) payload.reply_markup = menuKeyboard(buttons);
    const result = await this.#request('copyMessage', payload);
    try {
      return Object.freeze({ chatId: toChatId(chatId), messageId: String(messageId(result?.message_id)) });
    } catch {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
  }

  /**
   * Copy an album. Telegram may omit uncopiable items from the returned id list,
   * so callers must compare counts instead of assuming success from a 200.
   */
  async copyMessages({ chatId, fromChatId, messageIds, disableNotification = false }) {
    const ids = Array.isArray(messageIds) ? messageIds : [];
    if (ids.length < 1 || ids.length > 100) throw new ApplicationError('MESSAGE_ID_LIST_INVALID', 400);
    const payload = {
      chat_id: toChatId(chatId),
      from_chat_id: toChatId(fromChatId),
      message_ids: ids.map((id) => messageId(id)),
    };
    if (disableNotification === true) payload.disable_notification = true;
    const result = await this.#request('copyMessages', payload);
    if (!Array.isArray(result) || !Number.isSafeInteger(result.length)) {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
    try {
      return Object.freeze(result.map((item) => String(messageId(item?.message_id))));
    } catch {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
  }

  async deleteMessage({ chatId, messageId: id }) {
    const result = await this.#request('deleteMessage', {
      chat_id: toChatId(chatId),
      message_id: messageId(id),
    });
    if (result !== true) throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    return true;
  }

  async editMessageReplyMarkup({ chatId, messageId: id, buttons = [] }) {
    const result = await this.#request('editMessageReplyMarkup', {
      chat_id: toChatId(chatId),
      message_id: messageId(id),
      reply_markup: menuKeyboard(buttons),
    });
    const response = sentMessage(result, toChatId(chatId));
    if (response.messageId !== String(messageId(id))) {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
    return response;
  }

  async setWebhook({ url, secretToken, allowedUpdates = [], dropPendingUpdates = false }) {
    if (typeof url !== 'string' || !url.startsWith('https://') || url.length > 512) {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
    if (typeof secretToken !== 'string' || !/^[A-Za-z0-9_-]{6,256}$/.test(secretToken)) {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
    const payload = {
      url,
      secret_token: secretToken,
      drop_pending_updates: dropPendingUpdates === true,
      allowed_updates: Array.isArray(allowedUpdates) && allowedUpdates.length > 0
        ? allowedUpdates.slice(0, 20)
        : undefined,
    };
    const result = await this.#request('setWebhook', payload);
    if (result !== true) throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    return true;
  }

  async deleteWebhook({ dropPendingUpdates = false } = {}) {
    const result = await this.#request('deleteWebhook', {
      drop_pending_updates: dropPendingUpdates === true,
    });
    if (result !== true) throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    return true;
  }

  async getWebhookInfo() {
    const result = await this.#request('getWebhookInfo', {});
    if (!result || typeof result.url !== 'string') {
      throw new TelegramBotApiError('TELEGRAM_RESPONSE_INVALID', { status: 502 });
    }
    // Absent means Telegram's default set (everything except chat_member and the
    // reaction types); an explicit list is what the last setWebhook call stored.
    const allowedUpdates = Array.isArray(result.allowed_updates)
      ? Object.freeze(result.allowed_updates
        .filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 64)
        .slice(0, 100))
      : null;
    return Object.freeze({
      url: boundedText(result.url, 512),
      pendingUpdateCount: Number.isSafeInteger(result.pending_update_count)
        ? result.pending_update_count : 0,
      lastErrorMessage: typeof result.last_error_message === 'string' ? 'present' : null,
      allowedUpdates,
    });
  }

  async #request(method, payload) {
    const url = new URL(`/bot${this.#token}/${method}`, API_ORIGIN);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

    try {
      const response = await this.#fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const body = await readJsonBounded(response);

      if (!response.ok || body.ok !== true) {
        const retryAfterSeconds = safeRetryAfter(body.parameters?.retry_after);
        const status = response.status === 429 ? 429
          : (response.status >= 400 && response.status < 500 ? response.status : 502);
        throw new TelegramBotApiError(status === 429 ? 'TELEGRAM_RATE_LIMITED' : 'TELEGRAM_REQUEST_REJECTED', {
          status,
          retryAfterSeconds,
          description: typeof body.description === 'string' ? body.description : null,
        });
      }
      return body.result;
    } catch (error) {
      if (error instanceof TelegramBotApiError) throw error;
      if (controller.signal.aborted) throw new TelegramBotApiError('TELEGRAM_TIMEOUT', { status: 504 });
      throw new TelegramBotApiError('TELEGRAM_UNAVAILABLE', { status: 503 });
    } finally {
      clearTimeout(timer);
    }
  }
}

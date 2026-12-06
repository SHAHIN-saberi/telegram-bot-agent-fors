import { normalizePositiveTelegramId, normalizeTelegramChatId } from '../domain/telegram-updates.mjs';

const ADMIN_STATUSES = new Set(['creator', 'administrator']);
const DECISION_CALLBACK = /^d:(?:approve|reject):/;

/**
 * Ask Telegram whether the person pressing a decision button is an administrator of the
 * review group. The review group is private and its admins are the operators, so this is
 * the second authorization source next to the panel allowlist (`telegram_admins`).
 *
 * It runs before the routing transaction, never inside it: the router itself performs no
 * Telegram call. Every failure returns `{}` so the decision stays fail-closed and only
 * the panel allowlist can still authorize it.
 */
export async function resolveGroupAdminAssertion({ update, repository, telegramFactory }) {
  try {
    const callbackQuery = update?.callback_query;
    if (!callbackQuery || typeof callbackQuery !== 'object' || Array.isArray(callbackQuery)) return {};
    if (typeof callbackQuery.data !== 'string' || !DECISION_CALLBACK.test(callbackQuery.data)) return {};
    const chat = callbackQuery.message?.chat;
    if (!chat || typeof chat !== 'object' || !['group', 'supergroup'].includes(chat.type)) return {};
    const from = callbackQuery.from;
    if (!from || typeof from !== 'object' || from.is_bot === true) return {};
    if (!repository || typeof repository.getActiveBotToken !== 'function'
        || typeof telegramFactory !== 'function') {
      return {};
    }
    const chatId = normalizeTelegramChatId(chat.id);
    const userId = normalizePositiveTelegramId(from.id);
    const token = await repository.getActiveBotToken();
    if (!token) return {};
    const member = await telegramFactory(token).getChatMember(chatId, userId);
    if (!member || !ADMIN_STATUSES.has(member.status)) return {};
    return Object.freeze({
      groupAdmin: Object.freeze({ chatId, userId, status: member.status }),
    });
  } catch {
    return {};
  }
}

/**
 * Turn a fresh assertion into the same `{ label }` shape the panel allowlist returns.
 * The assertion is only accepted for the exact chat and user it was fetched for.
 */
export function groupAdminFromAssertion(assertion, { chatId, userId, from }) {
  if (!assertion || assertion.chatId !== chatId || assertion.userId !== userId) return null;
  if (!ADMIN_STATUSES.has(assertion.status)) return null;
  const parts = [from?.first_name, from?.last_name]
    .filter((part) => typeof part === 'string' && part.length > 0);
  const label = parts.join(' ').trim().slice(0, 64);
  return Object.freeze({ label: label.length > 0 ? label : 'مدیر گروه' });
}

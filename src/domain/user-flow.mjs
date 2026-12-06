import { ApplicationError } from './errors.mjs';
import { normalizePositiveTelegramId } from './telegram-updates.mjs';

const MAX_CALLBACK_BYTES = 64;
// Storage still spells the idle state `awaiting_consent`: the rules/consent step is gone,
// but the column constraint keeps its historic value, so it now means "sending is off".
const FLOW_STATES = new Set(['awaiting_consent', 'active', 'blocked']);
// Callback scopes of the removed consent/menu flow. They are recognised only so old
// buttons in existing chats receive an expiry answer instead of an error.
const LEGACY_CALLBACK_SCOPES = new Set(['c', 'm']);

export const IDLE_FLOW_STATE = 'awaiting_consent';
export const ACTIVE_FLOW_STATE = 'active';

// Every failure the sender can see uses this one neutral sentence. A sender must
// never learn that a review group or an approving admin exists behind the bot.
const PROBLEM_TEXT = 'مشکلی هست. مجدداً بعد از کمی وقت دوباره تست کنید.';

/** Every user-facing sentence of the private-chat flow lives here. */
export const FLOW_TEXTS = Object.freeze({
  active: 'در حال ارسال پیام به crush\n\nبرای لغو ارسال /start',
  cancelled: 'ارسال لغو شد. برای ارسال دوباره /start را بزنید.',
  startRequired: 'برای ارسال پیام ابتدا /start را بزنید.',
  unsupported: 'این نوع پیام پشتیبانی نمی‌شود. متن، عکس، ویدیو، صدا، سند، استیکر، نظرسنجی یا آلبوم بفرستید.',
  // The destination is missing, the copy was refused, or the outcome is unknown:
  // all three are "something went wrong, try again later" for the sender.
  intakeClosed: PROBLEM_TEXT,
  sent: 'پیام ارسال شد',
  sendFailed: PROBLEM_TEXT,
  received: PROBLEM_TEXT,
  approved: 'پیام شما تأیید شد و در کانال منتشر می‌شود.',
  rejected: 'پیام شما رد شد.',
  published: 'پیام شما در کانال منتشر شد ✅',
  expiredButton: 'این دکمه دیگر فعال نیست؛ برای شروع /start را بزنید.',
});

export const USER_RATE_LIMITS = Object.freeze({
  messageWindowSeconds: 600,
  messageLimit: 24,
  callbackWindowSeconds: 600,
  callbackLimit: 96,
  menuWindowSeconds: 60,
  menuLimit: 12,
});

export const INTAKE_QUIET_WINDOW_MS = 1_500;

export function invalidFlow(code = 'INVALID_USER_FLOW', status = 400) {
  return new ApplicationError(code, status);
}

/** Callback payloads are tiny, explicit and never carry authorization. */
export function encodeCallback(data) {
  if (typeof data !== 'string' || data.length < 3 || Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_BYTES
      || !/^[A-Za-z0-9_:.-]+$/.test(data)) {
    throw invalidFlow('CALLBACK_DATA_INVALID');
  }
  return data;
}

export function decodeCallback(data) {
  const encoded = encodeCallback(data);
  const parts = encoded.split(':');
  const [scope, action, reference] = parts;
  if (parts.length > 3 || !scope || !action) throw invalidFlow('CALLBACK_DATA_INVALID');
  if (LEGACY_CALLBACK_SCOPES.has(scope) && parts.length === 2) {
    return Object.freeze({ kind: 'expired' });
  }
  if (scope === 'd' && ['approve', 'reject'].includes(action) && parts.length === 3
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reference ?? '')) {
    return Object.freeze({ kind: 'decision', action, submissionId: reference.toLowerCase() });
  }
  throw invalidFlow('CALLBACK_DATA_INVALID');
}

export function normalizeFlowState(value) {
  if (!FLOW_STATES.has(value)) throw invalidFlow('INVALID_USER_FLOW', 500);
  return value;
}

export function isActiveFlowState(value) {
  return value === ACTIVE_FLOW_STATE;
}

/** Validate a user record shape coming from storage before any side effect. */
export function assertStoredUser(user) {
  if (!user || typeof user !== 'object') throw invalidFlow('USER_NOT_FOUND', 404);
  const userId = normalizePositiveTelegramId(user.userId);
  normalizeFlowState(user.flowState);
  if (user.publicNumber !== null && user.publicNumber !== undefined) {
    const number = Number(user.publicNumber);
    if (!Number.isSafeInteger(number) || number < 1) throw invalidFlow('INVALID_USER_FLOW', 500);
  }
  return Object.freeze({ ...user, userId, publicNumber: user.publicNumber ?? null });
}

export function submissionCounts(rows) {
  const counts = { pending: 0, approved: 0, published: 0, rejected: 0, publish_uncertain: 0 };
  for (const row of rows ?? []) {
    if (Object.hasOwn(counts, row.state)) counts[row.state] = Number(row.count ?? 0);
  }
  return counts;
}

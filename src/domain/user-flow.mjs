import { ApplicationError } from './errors.mjs';
import { normalizePositiveTelegramId } from './telegram-updates.mjs';

const MAX_CALLBACK_BYTES = 64;
const FLOW_STATES = new Set(['awaiting_consent', 'active', 'blocked']);
const MENU_PAGES = new Set(['main', 'help', 'status']);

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
  if (scope === 'c' && ['accept', 'decline'].includes(action) && parts.length === 2) {
    return Object.freeze({ kind: 'consent', action });
  }
  if (scope === 'm' && ['main', 'help', 'status'].includes(action) && parts.length === 2) {
    return Object.freeze({ kind: 'menu', page: action });
  }
  if (scope === 'd' && ['approve', 'reject'].includes(action) && parts.length === 3
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reference ?? '')) {
    return Object.freeze({ kind: 'decision', action, submissionId: reference.toLowerCase() });
  }
  throw invalidFlow('CALLBACK_DATA_INVALID');
}

// Old menu callbacks are decoded above only to give existing buttons an expiry response.
export function menuTextFor() {
  return 'در حال ارسال پیام به crush\n\nبرای لغو ارسال /start';
}

export function menuButtonsFor() {
  return [];
}

export function normalizeFlowState(value) {
  if (!FLOW_STATES.has(value)) throw invalidFlow('INVALID_USER_FLOW', 500);
  return value;
}

export function normalizeMenuPage(value) {
  if (!MENU_PAGES.has(value)) return 'main';
  return value;
}

/** Validate a user record shape coming from storage before any side effect. */
export function assertStoredUser(user) {
  if (!user || typeof user !== 'object') throw invalidFlow('USER_NOT_FOUND', 404);
  const userId = normalizePositiveTelegramId(user.userId);
  normalizeFlowState(user.flowState);
  normalizeMenuPage(user.menuPage);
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

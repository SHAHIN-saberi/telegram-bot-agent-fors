const TRUTHY_VALUES = new Set(['true', '1', 'yes', 'on']);

/**
 * Single source of truth for the Telegram webhook feature flag.
 *
 * The flag is typed by hand in different UIs: the Vercel dashboard stores `1`,
 * local `.env` files usually store `true`. The inbound runtime and the panel
 * status route must agree on what "enabled" means — a mismatch made the panel
 * report an active webhook while every Telegram update was answered with 503.
 * Anything other than an explicit truthy value keeps the webhook disabled.
 */
export function isTelegramWebhookEnabled(env = process.env) {
  const raw = env?.TELEGRAM_WEBHOOK_ENABLED;
  if (typeof raw !== 'string') return false;
  return TRUTHY_VALUES.has(raw.trim().toLowerCase());
}

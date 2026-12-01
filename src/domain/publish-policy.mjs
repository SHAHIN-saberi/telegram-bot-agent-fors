import { ApplicationError } from './errors.mjs';
import { normalizePositiveTelegramId, normalizeTelegramChatId } from './telegram-updates.mjs';

const ENVIRONMENTS = new Set(['staging', 'production']);
const SEND_AS_MAX_AGE_MS = 60 * 1000;
const FUTURE_CLOCK_SKEW_MS = 30 * 1000;

/** Raised when the transport result of a publish cannot be proven either way. */
export const PUBLISH_UNCERTAIN = 'PUBLISH_UNCERTAIN';

function refuse(code, status = 409) {
  throw new ApplicationError(code, status);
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

function requireFreshSendAsVerification(sendAs, nowMs) {
  const verifiedAt = Date.parse(sendAs?.verifiedAt ?? '');
  if (sendAs?.verified !== true || !Number.isFinite(verifiedAt)
      || verifiedAt > nowMs + FUTURE_CLOCK_SKEW_MS || nowMs - verifiedAt > SEND_AS_MAX_AGE_MS) {
    refuse('SEND_AS_CHANNEL_REQUIRED', 403);
  }
}

/**
 * Builds an immutable publish command only when every safety precondition is explicit.
 * There is intentionally no path that falls back to the Owner's personal profile.
 */
export function buildPublishCommand({
  submission,
  destination,
  ownerSession,
  expectedOwnerUserId,
  sendAs,
  now = Date.now(),
}) {
  const nowMs = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(nowMs)) refuse('INVALID_CLOCK', 500);
  // `publishing` is the approved state once the single-writer has claimed it.
  if (!submission || !['approved', 'publishing'].includes(submission.state)) {
    refuse('SUBMISSION_NOT_APPROVED');
  }
  if (!destination || destination.purpose !== 'publish' || destination.chatType !== 'channel'
      || !ENVIRONMENTS.has(destination.environment)) {
    refuse('CHANNEL_DESTINATION_REQUIRED');
  }
  if (typeof submission.id !== 'string' || submission.id.length < 1 || submission.id.length > 128) {
    refuse('SUBMISSION_ID_INVALID', 400);
  }
  if (!ownerSession || ownerSession.status !== 'connected' || ownerSession.revoked === true) {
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

  requireFreshSendAsVerification(sendAs, nowMs);
  if (sendAs.mode !== 'channel' || typeof destination.mtprotoPeerId !== 'string'
      || destination.mtprotoPeerId.length < 1 || destination.mtprotoPeerId.length > 256
      || /\s/.test(destination.mtprotoPeerId) || sendAs.peerId !== destination.mtprotoPeerId) {
    refuse('SEND_AS_CHANNEL_REQUIRED', 403);
  }

  let sourceChatId;
  let destinationChatId;
  try {
    sourceChatId = normalizeTelegramChatId(submission.sourceChatId);
    destinationChatId = normalizeTelegramChatId(destination.chatId);
  } catch {
    refuse('INVALID_PUBLISH_TARGET', 400);
  }
  const sourceMessageIds = normalizeMessageIds(submission.sourceMessageIds);
  return Object.freeze({
    submissionId: submission.id,
    sourceChatId,
    sourceMessageIds: Object.freeze(sourceMessageIds),
    destinationChatId,
    sendAsMode: 'channel',
    sendAsPeerId: sendAs.peerId,
    environment: destination.environment,
  });
}

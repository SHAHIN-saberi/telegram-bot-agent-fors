import { ApplicationError } from '../domain/errors.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STEP_UP_MS = 5 * 60 * 1000;

/**
 * Authenticated panel decision. The caller supplies a server-verified session, not
 * Telegram callback data. Decision, audit and publish intent commit atomically.
 * A publish intent is not permission to send: a worker must independently validate
 * destination, owner session and fresh send-as evidence before any external effect.
 */
export async function decideSubmissionForPanel({ actor, submissionId, decision, expectedVersion, repository, now = () => new Date() }) {
  const instant = now();
  if (!(instant instanceof Date) || !Number.isFinite(instant.getTime())) throw new ApplicationError('INVALID_CLOCK', 500);
  if (!actor || actor.active !== true || actor.authLevel !== 'full'
      || !['superadmin', 'admin', 'moderator'].includes(actor.role)
      || typeof actor.adminId !== 'string' || !UUID.test(actor.adminId)) {
    throw new ApplicationError('ADMIN_FORBIDDEN', 403);
  }
  const stepUp = Date.parse(actor.stepUpVerifiedAt ?? '');
  if (!Number.isFinite(stepUp) || stepUp > instant.getTime() + 30_000 || instant.getTime() - stepUp > STEP_UP_MS) {
    throw new ApplicationError('STEP_UP_REQUIRED', 403);
  }
  if (typeof submissionId !== 'string' || !UUID.test(submissionId)
      || !['approve', 'reject'].includes(decision)
      || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= 2147483647) {
    throw new ApplicationError('INVALID_SUBMISSION_DECISION', 400);
  }
  if (!repository || typeof repository.transaction !== 'function') throw new ApplicationError('STORAGE_UNAVAILABLE', 503);
  return repository.transaction((tx) => tx.decideSubmissionAndQueue({
    submissionId, actorAdminId: actor.adminId, decision, expectedVersion, decidedAt: instant,
  }));
}

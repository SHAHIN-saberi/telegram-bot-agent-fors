import { ApplicationError } from './errors.mjs';

const DECISIONS = new Set(['approve', 'reject']);
const MODERATOR_ROLES = new Set(['moderator', 'admin', 'superadmin']);

/** Pure transition. Persistence must use an atomic UPDATE guarded by prior state + version. */
export function decideSubmission(submission, { decision, actor, now = new Date() } = {}) {
  if (!submission || typeof submission !== 'object' || submission.state !== 'pending_review') {
    throw new ApplicationError('SUBMISSION_NOT_PENDING', 409);
  }
  if (!DECISIONS.has(decision)) throw new ApplicationError('INVALID_MODERATION_DECISION', 400);
  if (!actor || actor.active !== true || !MODERATOR_ROLES.has(actor.role) || typeof actor.id !== 'string') {
    throw new ApplicationError('MODERATOR_FORBIDDEN', 403);
  }

  const instant = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(instant.getTime())) throw new ApplicationError('INVALID_CLOCK', 500);
  const version = submission.version === undefined ? 0 : submission.version;
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new ApplicationError('SUBMISSION_VERSION_INVALID', 500);
  }

  return Object.freeze({
    ...submission,
    state: decision === 'approve' ? 'approved' : 'rejected',
    decision,
    decidedBy: actor.id,
    decidedAt: instant.toISOString(),
    version: version + 1,
  });
}

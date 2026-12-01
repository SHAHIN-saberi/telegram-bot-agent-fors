import test from 'node:test';
import assert from 'node:assert/strict';
import { decideSubmissionForPanel } from '../src/services/submission-decision-service.mjs';

const now = new Date('2026-12-01T10:00:00.000Z');
const actor = { adminId: '123e4567-e89b-42d3-a456-426614174000', active: true, role: 'superadmin', authLevel: 'full', stepUpVerifiedAt: now.toISOString() };
const submissionId = '123e4567-e89b-42d3-a456-426614174001';

test('decision requires a verified full session, recent step-up and valid request before transaction', async () => {
  let calls = 0;
  const repository = { async transaction(fn) { calls++; return fn({ decideSubmissionAndQueue: async x => x }); } };
  const args = { actor, submissionId, decision: 'approve', expectedVersion: 0, repository, now: () => now };
  for (const bad of [ { ...actor, authLevel: 'enrollment' }, { ...actor, active: false }, { ...actor, adminId: undefined }, { ...actor, role: 'user' } ]) {
    await assert.rejects(decideSubmissionForPanel({ ...args, actor: bad }), { code: 'ADMIN_FORBIDDEN' });
  }
  await assert.rejects(decideSubmissionForPanel({ ...args, actor: { ...actor, stepUpVerifiedAt: '2026-12-01T09:54:00Z' } }), { code: 'STEP_UP_REQUIRED' });
  await assert.rejects(decideSubmissionForPanel({ ...args, expectedVersion: -1 }), { code: 'INVALID_SUBMISSION_DECISION' });
  await assert.rejects(decideSubmissionForPanel({ ...args, decision: 'publish' }), { code: 'INVALID_SUBMISSION_DECISION' });
  assert.equal(calls, 0);
  const result = await decideSubmissionForPanel(args);
  assert.equal(result.actorAdminId, actor.adminId);
  assert.equal(result.submissionId, submissionId);
  assert.equal(calls, 1);
});

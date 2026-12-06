import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveGroupAdminAssertion, groupAdminFromAssertion } from '../src/services/decision-actor.mjs';
import { delayedDrainWaitMs } from '../src/runtime/telegram-webhook-runtime.mjs';
import { destinationFromEnv } from '../src/domain/destination-config.mjs';
import { decodeCallback, FLOW_TEXTS } from '../src/domain/user-flow.mjs';

function decisionUpdate(overrides = {}) {
  return {
    update_id: 1,
    callback_query: {
      id: 'cb-1',
      from: { id: 55, is_bot: false, first_name: 'Sara' },
      data: 'd:approve:11111111-1111-4111-8111-111111111111',
      message: { message_id: 9, chat: { id: -1001, type: 'supergroup' } },
      ...overrides,
    },
  };
}

function repositoryWithToken(token = 'token') {
  return { async getActiveBotToken() { return token; } };
}

test('review-group admin proof is fetched only for decision buttons and only for real admins', async () => {
  const seen = [];
  const telegramFactory = (token) => ({
    async getChatMember(chatId, userId) {
      seen.push([token, chatId, userId]);
      return { userId, status: 'administrator', isMember: true };
    },
  });
  assert.deepEqual(
    await resolveGroupAdminAssertion({
      update: decisionUpdate(), repository: repositoryWithToken(), telegramFactory,
    }),
    { groupAdmin: { chatId: '-1001', userId: '55', status: 'administrator' } },
  );
  assert.deepEqual(seen, [['token', '-1001', '55']]);

  const memberFactory = () => ({ async getChatMember(chatId, userId) { return { userId, status: 'member' }; } });
  assert.deepEqual(
    await resolveGroupAdminAssertion({
      update: decisionUpdate(), repository: repositoryWithToken(), telegramFactory: memberFactory,
    }),
    {},
  );

  const failingFactory = () => ({ async getChatMember() { throw new Error('telegram down'); } });
  assert.deepEqual(
    await resolveGroupAdminAssertion({
      update: decisionUpdate(), repository: repositoryWithToken(), telegramFactory: failingFactory,
    }),
    {},
  );
  assert.deepEqual(
    await resolveGroupAdminAssertion({
      update: decisionUpdate(), repository: repositoryWithToken(null), telegramFactory,
    }),
    {},
  );

  // Legacy consent/menu buttons, channel cards and non-callback updates never reach Telegram.
  seen.length = 0;
  for (const update of [
    decisionUpdate({ data: 'c:accept' }),
    decisionUpdate({ message: { message_id: 9, chat: { id: -1001, type: 'channel' } } }),
    { update_id: 2, message: { message_id: 1, chat: { id: 55, type: 'private' } } },
  ]) {
    assert.deepEqual(
      await resolveGroupAdminAssertion({ update, repository: repositoryWithToken(), telegramFactory }),
      {},
    );
  }
  assert.deepEqual(seen, []);
});

test('an admin proof only authorizes the exact chat and user it was fetched for', () => {
  const assertion = { chatId: '-1001', userId: '55', status: 'creator' };
  assert.deepEqual(
    groupAdminFromAssertion(assertion, { chatId: '-1001', userId: '55', from: { first_name: 'Sara', last_name: 'R' } }),
    { label: 'Sara R' },
  );
  assert.deepEqual(
    groupAdminFromAssertion(assertion, { chatId: '-1001', userId: '55', from: {} }),
    { label: 'مدیر گروه' },
  );
  for (const context of [
    { chatId: '-1002', userId: '55' },
    { chatId: '-1001', userId: '66' },
  ]) {
    assert.equal(groupAdminFromAssertion(assertion, context), null);
  }
  assert.equal(
    groupAdminFromAssertion({ ...assertion, status: 'member' }, { chatId: '-1001', userId: '55' }),
    null,
  );
  assert.equal(groupAdminFromAssertion(undefined, { chatId: '-1001', userId: '55' }), null);
});

test('the inline relay waits only for jobs that are scheduled into the future', () => {
  const nowMs = Date.parse('2026-12-02T10:00:00.000Z');
  assert.equal(delayedDrainWaitMs([], nowMs), 0);
  assert.equal(delayedDrainWaitMs([{ availableAt: '2026-12-02T10:00:00.000Z' }], nowMs), 0);
  assert.equal(delayedDrainWaitMs([{ availableAt: '2026-12-02T09:59:59.000Z' }], nowMs), 0);
  assert.equal(delayedDrainWaitMs([{ availableAt: 'not-a-date' }], nowMs), 0);
  assert.equal(delayedDrainWaitMs([{ availableAt: '2026-12-02T10:00:01.500Z' }], nowMs), 1_750);
  assert.equal(delayedDrainWaitMs([
    { availableAt: '2026-12-02T10:00:01.000Z' },
    { availableAt: '2026-12-02T10:00:01.500Z' },
  ], nowMs), 1_750);
  assert.equal(delayedDrainWaitMs([{ availableAt: '2026-12-02T10:05:00.000Z' }], nowMs), 5_000);
});

test('environment destinations are validated and never accept a user chat', () => {
  assert.deepEqual(
    destinationFromEnv({ TELEGRAM_MODERATION_CHAT_ID: ' -1001112223334 ' }, {
      environment: 'staging', purpose: 'moderation',
    }),
    {
      environment: 'staging',
      purpose: 'moderation',
      chatId: '-1001112223334',
      chatType: 'supergroup',
      title: null,
      username: null,
      active: true,
      mtprotoPeerId: null,
      sendAsVerifiedAt: null,
      verifiedAt: null,
      source: 'env',
    },
  );
  assert.equal(
    destinationFromEnv({ TELEGRAM_PUBLISH_CHAT_ID: '-1009998887776' }, {
      environment: 'production', purpose: 'publish',
    }).chatType,
    'channel',
  );
  for (const env of [
    {},
    { TELEGRAM_MODERATION_CHAT_ID: '' },
    { TELEGRAM_MODERATION_CHAT_ID: 'not-a-chat' },
    { TELEGRAM_MODERATION_CHAT_ID: '123456' },
    { TELEGRAM_MODERATION_CHAT_ID: '-0' },
  ]) {
    assert.equal(destinationFromEnv(env, { environment: 'staging', purpose: 'moderation' }), null);
  }
  // A publish id never answers a moderation lookup and the other way round.
  assert.equal(
    destinationFromEnv({ TELEGRAM_PUBLISH_CHAT_ID: '-1009998887776' }, {
      environment: 'staging', purpose: 'moderation',
    }),
    null,
  );
});

test('the consent and menu callbacks are gone; only decision callbacks decode', () => {
  for (const legacy of ['c:accept', 'c:decline', 'm:main', 'm:help', 'm:status']) {
    assert.deepEqual(decodeCallback(legacy), { kind: 'expired' });
  }
  assert.deepEqual(decodeCallback('d:reject:11111111-1111-4111-8111-111111111111'), {
    kind: 'decision',
    action: 'reject',
    submissionId: '11111111-1111-4111-8111-111111111111',
  });
  for (const invalid of ['c:accept:extra', 'd:approve:not-a-uuid', 'x:y', 'd:approve']) {
    assert.throws(() => decodeCallback(invalid), { code: 'CALLBACK_DATA_INVALID' });
  }
  assert.equal(FLOW_TEXTS.active, 'در حال ارسال پیام به crush\n\nبرای لغو ارسال /start');
  assert.equal(FLOW_TEXTS.sent, 'پیام ارسال شد');
});

test('every failure the sender can see is one neutral sentence without group or admin wording', () => {
  const problem = 'مشکلی هست. مجدداً بعد از کمی وقت دوباره تست کنید.';
  for (const key of ['intakeClosed', 'sendFailed', 'received']) {
    assert.equal(FLOW_TEXTS[key], problem, key);
  }
  // Everything except the after-the-fact verdict notices must stay silent about how
  // the message is handled behind the bot.
  for (const key of ['active', 'cancelled', 'startRequired', 'unsupported', 'intakeClosed', 'sent',
    'sendFailed', 'received', 'expiredButton']) {
    assert.equal(/گروه|بررسی|مدیر|تأیید|تایید|ادمین/.test(FLOW_TEXTS[key]), false, key);
  }
});

import { randomBytes, randomUUID } from 'node:crypto';
import { ApplicationError } from '../domain/errors.mjs';
import { TelegramBotApiError } from '../integrations/telegram-bot-api.mjs';
import { normalizePositiveTelegramId, normalizeTelegramChatId } from '../domain/telegram-updates.mjs';
import { resolveModerationDestination, resolvePublishDestination } from '../domain/destination-config.mjs';
import { FORWARD_UNCERTAIN } from '../domain/forward-policy.mjs';
import { FLOW_TEXTS } from '../domain/user-flow.mjs';

const MAX_ATTEMPTS = 8;
const BLOCKED_PUBLISH_DELAY_MS = 5 * 60 * 1000;
const BOT_NOT_CONFIGURED_DELAY_MS = 60 * 1000;
const PUBLIC_USERNAME = /^[A-Za-z0-9_]{5,32}$/;

function profileRow(userId, username = null) {
  const row = [{ text: '👤 پروفایل فرستنده', url: `tg://user?id=${normalizePositiveTelegramId(userId)}` }];
  // A tg:// mention stops working when the sender forbids links to their account, so a
  // public profile link is offered as well whenever the sender has a username.
  if (typeof username === 'string' && PUBLIC_USERNAME.test(username)) {
    row.push({ text: '🔗 لینک عمومی', url: `https://t.me/${username}` });
  }
  return row;
}

function decisionButtons(submissionId, userId, username = null) {
  return [
    [
      { text: '✓ تأیید و ارسال به کانال', callbackData: `d:approve:${submissionId}` },
      { text: '✗ رد', callbackData: `d:reject:${submissionId}` },
    ],
    profileRow(userId, username),
  ];
}

/** After a decision the same row shows the verdict; pressing it answers "already decided". */
function verdictButtons(submissionId, userId, username, decision, published) {
  const text = published ? '✅ منتشر شد' : decision === 'approve' ? '✅ تأیید شد' : '❌ رد شد';
  return [
    [{ text, callbackData: `d:${decision === 'approve' ? 'approve' : 'reject'}:${submissionId}` }],
    profileRow(userId, username),
  ];
}

function buildCaseCard(submission) {
  const kind = submission.mediaGroupId ? 'آلبوم چندرسانه‌ای' : (submission.contentKind ?? 'محتوا');
  return `📋 پرونده #${submission.publicCaseNumber}\nنوع: ${kind}`;
}

/**
 * The decision keyboard of a single message sits on the copied message itself, so the
 * card id equals the first staging message id. Albums and `/publish` replies get a
 * separate card message instead.
 */
function isAttachedCard(submission) {
  const first = submission.stagingMessageIds?.[0];
  return first !== undefined && first !== null
    && String(submission.stagingCardMessageId) === String(first);
}

function validatePayload(payload, requiredKeys) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ApplicationError('JOB_PAYLOAD_INVALID', 400);
  }
  for (const key of requiredKeys) {
    if (payload[key] === undefined || payload[key] === null) {
      throw new ApplicationError('JOB_PAYLOAD_INVALID', 400);
    }
  }
}

function outcome(kind, extra = {}) {
  return Object.freeze({ kind, ...extra });
}

function backoffSeconds(attempts) {
  return Math.min(2 ** Math.max(attempts, 1) * 5, 900);
}

function isNotModified(error) {
  return error instanceof TelegramBotApiError && error.reason === 'message_not_modified';
}

function isUneditableMessage(error) {
  return error instanceof TelegramBotApiError
    && ['message_uneditable', 'message_delete_invalid'].includes(error.reason);
}

function isAmbiguousTransport(error) {
  return error instanceof TelegramBotApiError
    && (['TELEGRAM_TIMEOUT', 'TELEGRAM_UNAVAILABLE'].includes(error.code) || error.status >= 500);
}

function sortMessageIds(ids) {
  return ids.map((id) => normalizePositiveTelegramId(id))
    .sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
}

/**
 * Single-writer outbox executor. Claims leased jobs, runs one handler per job and
 * records complete/defer/fail/uncertain outcomes. External effects are never retried
 * blindly: transport ambiguity becomes `uncertain` for human reconciliation.
 */
export function createOutboxDispatcher({
  repository,
  config = {},
  env = {},
  now = () => new Date(),
  telegramFactory = null,
  mtproto = null,
} = {}) {
  if (!repository || typeof repository.transaction !== 'function') {
    throw new TypeError('A repository with transaction support is required');
  }
  if (telegramFactory !== null && typeof telegramFactory !== 'function') {
    throw new TypeError('telegramFactory must be a function or null');
  }
  if (mtproto !== null && typeof mtproto.publish !== 'function') {
    throw new TypeError('mtproto must implement publish() or be null');
  }

  // Publishing copies the anonymous review-group message to the channel with the bot
  // token, which works on serverless without an Owner session. Set
  // TELEGRAM_PUBLISH_MODE=mtproto (or config.publishMode) to require the Owner publisher.
  const publishMode = typeof config.publishMode === 'string'
    ? config.publishMode.trim().toLowerCase()
    : (typeof env?.TELEGRAM_PUBLISH_MODE === 'string' ? env.TELEGRAM_PUBLISH_MODE.trim().toLowerCase() : 'bot-api');
  const useBotApiPublish = publishMode !== 'mtproto';

  async function enqueue(job) {
    return repository.transaction((tx) => tx.enqueueJob({
      ...job,
      availableAt: job.availableAt ?? now().toISOString(),
    }));
  }

  async function enqueueUserNotice(userId, suffix, text) {
    await enqueue({
      dedupeKey: `notify:${userId}:${suffix}`,
      jobType: 'notify',
      payload: { chatId: userId, text },
      priority: 30,
    }).catch(() => {});
  }

  async function notifyReviewGroup(submission, suffix, text) {
    await enqueue({
      dedupeKey: `notify:${submission.stagingChatId}:${suffix}:${submission.id}`,
      jobType: 'notify',
      payload: { chatId: submission.stagingChatId, text },
      priority: 30,
    }).catch(() => {});
  }

  async function requireTelegram() {
    if (typeof repository.getActiveBotToken !== 'function') {
      throw new ApplicationError('BOT_NOT_CONFIGURED', 503);
    }
    const token = await repository.getActiveBotToken();
    if (!token) throw new ApplicationError('BOT_NOT_CONFIGURED', 503);
    const factory = telegramFactory ?? ((value) => {
      throw new ApplicationError('BOT_API_CLIENT_UNAVAILABLE', 503);
    });
    return factory(token);
  }

  /**
   * menu_send/menu_edit can only come from the removed consent/menu flow. Such a job is
   * answered with the plain start hint; no menu message is created or edited any more.
   */
  async function handleLegacyMenu(job) {
    validatePayload(job.payload, ['userId']);
    const userId = normalizePositiveTelegramId(job.payload.userId);
    await enqueueUserNotice(userId, 'legacy-menu', FLOW_TEXTS.startRequired);
    return outcome('complete', { result: { skipped: 'legacy_menu' } });
  }

  async function handleCallbackAnswer(job) {
    validatePayload(job.payload, ['callbackId']);
    const telegram = await requireTelegram();
    try {
      await telegram.answerCallback(String(job.payload.callbackId));
      return outcome('complete', { result: { answered: true } });
    } catch (error) {
      if (error instanceof TelegramBotApiError && (error.status === 400 || error.reason === 'query_expired')) {
        // Expired or already-answered queries are terminal and safe to drop.
        return outcome('complete', { result: { answered: false, reason: 'expired' } });
      }
      throw error;
    }
  }

  async function handleNotify(job) {
    validatePayload(job.payload, ['chatId', 'text']);
    const chatId = normalizeTelegramChatId(job.payload.chatId);
    const text = String(job.payload.text);
    if (text.length < 1 || text.length > 4096) {
      return outcome('fail', { lastError: 'NOTIFY_TEXT_INVALID', giveUp: true });
    }
    const telegram = await requireTelegram();
    try {
      const sent = await telegram.sendMenu({ chatId, text, buttons: [] });
      return outcome('complete', { result: { messageId: sent.messageId } });
    } catch (error) {
      if (error instanceof TelegramBotApiError && error.status === 403) {
        // The user blocked the bot or never started it: nothing to deliver.
        return outcome('complete', { result: { skipped: 'unreachable' } });
      }
      throw error;
    }
  }

  /**
   * Copy private content into the review group. A single message carries its decision
   * keyboard and sender profile link directly; an album gets a separate card that
   * replies to its first item. The sender is told "sent" only after this copy succeeds.
   */
  async function handleIntakeCopy(job) {
    validatePayload(job.payload, ['intakeKey', 'userId', 'chatId', 'messageIds']);
    const intakeKey = String(job.payload.intakeKey);
    const userId = normalizePositiveTelegramId(job.payload.userId);
    const sourceChatId = normalizeTelegramChatId(job.payload.chatId);
    if (!Array.isArray(job.payload.messageIds) || job.payload.messageIds.length < 1
        || job.payload.messageIds.length > 100) {
      return outcome('fail', { lastError: 'JOB_PAYLOAD_INVALID', giveUp: true });
    }
    const messageIds = sortMessageIds(job.payload.messageIds);
    const kind = typeof job.payload.kind === 'string' ? job.payload.kind.slice(0, 32) : null;
    const mediaGroupId = typeof job.payload.mediaGroupId === 'string'
      ? job.payload.mediaGroupId.slice(0, 64)
      : null;

    const context = await repository.transaction(async (tx) => ({
      staging: await resolveModerationDestination(tx, env),
      existing: await tx.getSubmissionByIntakeKey(intakeKey),
      user: await tx.getTelegramUser(userId),
    }));
    const { staging, existing, user } = context;
    if (!staging || staging.active !== true) {
      await enqueueUserNotice(userId, `no-destination:${intakeKey}`, FLOW_TEXTS.intakeClosed);
      return outcome('complete', { result: { skipped: 'no_destination' } });
    }
    if (existing?.stagingCardMessageId) {
      return outcome('complete', { result: { submissionId: existing.id, duplicate: true } });
    }
    if (existing) {
      await enqueue({
        dedupeKey: `card:${existing.id}`,
        jobType: 'moderation_card',
        payload: { submissionId: existing.id },
        priority: 35,
      }).catch(() => {});
      return outcome('complete', { result: { submissionId: existing.id, cardPending: true } });
    }

    const telegram = await requireTelegram();
    const username = user?.username ?? null;
    const single = messageIds.length === 1;
    // The id is minted here because the decision buttons must already carry it when the
    // message is copied.
    const submissionId = randomUUID();
    let stagingMessageIds;
    try {
      if (single) {
        const copied = await telegram.copyMessage({
          chatId: staging.chatId,
          fromChatId: sourceChatId,
          messageId: messageIds[0],
          buttons: decisionButtons(submissionId, userId, username),
        });
        stagingMessageIds = [copied.messageId];
      } else {
        const copied = await telegram.copyMessages({
          chatId: staging.chatId,
          fromChatId: sourceChatId,
          messageIds,
        });
        if (copied.length !== messageIds.length) {
          await enqueueUserNotice(userId, `received:${intakeKey}`, FLOW_TEXTS.received);
          return outcome('uncertain', { lastError: 'COPY_PARTIAL' });
        }
        stagingMessageIds = copied;
      }
    } catch (error) {
      if (error instanceof TelegramBotApiError && error.status >= 400 && error.status < 500
          && error.status !== 429) {
        // Telegram rejected the copy (wrong chat, missing rights, uncopiable content):
        // nothing reached the group, so the sender is told plainly.
        await enqueueUserNotice(userId, `send-failed:${intakeKey}`, FLOW_TEXTS.sendFailed);
        return outcome('fail', { lastError: error.code, giveUp: true });
      }
      if (isAmbiguousTransport(error)) {
        await enqueueUserNotice(userId, `received:${intakeKey}`, FLOW_TEXTS.received);
        return outcome('uncertain', { lastError: error.code });
      }
      throw error;
    }

    const submission = await repository.transaction((tx) => tx.insertSubmissionForIntake({
      id: submissionId,
      intakeKey,
      sourceUserId: userId,
      sourceChatId,
      sourceMessageIds: messageIds,
      stagingChatId: staging.chatId,
      stagingMessageIds,
      contentKind: kind,
      mediaGroupId,
    }));
    if (submission.created) {
      if (single) {
        // Remember the copied message as the card: a decision edits its keyboard.
        await repository.transaction((tx) => tx.setSubmissionStagingCard({
          submissionId: submission.id,
          cardMessageId: stagingMessageIds[0],
          now: now(),
        }));
      } else {
        await enqueue({
          dedupeKey: `card:${submission.id}`,
          jobType: 'moderation_card',
          payload: { submissionId: submission.id },
          priority: 35,
        });
      }
    }
    await enqueueUserNotice(userId, `sent:${intakeKey}`, FLOW_TEXTS.sent);
    return outcome('complete', {
      result: { submissionId: submission.id, stagingMessageIds },
    });
  }

  async function handleModerationCard(job) {
    validatePayload(job.payload, ['submissionId']);
    const submissionId = String(job.payload.submissionId);
    const submission = await repository.transaction((tx) => tx.getSubmission(submissionId));
    if (!submission) return outcome('fail', { lastError: 'SUBMISSION_NOT_FOUND', giveUp: true });
    if (submission.stagingCardMessageId) {
      return outcome('complete', { result: { duplicate: true, cardMessageId: submission.stagingCardMessageId } });
    }
    if (submission.state !== 'pending_review') {
      return outcome('complete', { result: { skipped: submission.state } });
    }
    const telegram = await requireTelegram();
    const user = await repository.transaction(
      (tx) => tx.getTelegramUser(submission.sourceUserId),
    );
    const sent = await telegram.sendMenu({
      chatId: submission.stagingChatId,
      text: buildCaseCard(submission),
      buttons: decisionButtons(submission.id, submission.sourceUserId, user?.username ?? null),
      replyToMessageId: submission.stagingMessageIds?.[0] ?? null,
    });
    await repository.transaction((tx) => tx.setSubmissionStagingCard({
      submissionId,
      cardMessageId: sent.messageId,
      now: now(),
    }));
    return outcome('complete', { result: { cardMessageId: sent.messageId } });
  }

  async function handleCardUpdate(job) {
    validatePayload(job.payload, ['submissionId', 'decision']);
    const submissionId = String(job.payload.submissionId);
    const decision = job.payload.decision === 'approve' ? 'approve' : 'reject';
    const published = job.payload.published === true;
    const byLabel = typeof job.payload.byLabel === 'string' ? job.payload.byLabel.slice(0, 64) : 'مدیر';
    const submission = await repository.transaction((tx) => tx.getSubmission(submissionId));
    if (!submission) return outcome('fail', { lastError: 'SUBMISSION_NOT_FOUND', giveUp: true });
    if (!submission.stagingCardMessageId) {
      return outcome('complete', { result: { skipped: 'no_card' } });
    }
    const telegram = await requireTelegram();
    const user = await repository.transaction(
      (tx) => tx.getTelegramUser(submission.sourceUserId),
    );
    const username = user?.username ?? null;
    try {
      if (isAttachedCard(submission)) {
        // The card is the copied content itself: only its keyboard may change.
        await telegram.editMessageReplyMarkup({
          chatId: submission.stagingChatId,
          messageId: submission.stagingCardMessageId,
          buttons: verdictButtons(submission.id, submission.sourceUserId, username, decision, published),
        });
      } else {
        const verdict = published
          ? '✅ منتشر شد.'
          : decision === 'approve'
            ? `✅ تأیید شد توسط ${byLabel}.`
            : `❌ رد شد توسط ${byLabel}.`;
        await telegram.editMenu({
          chatId: submission.stagingChatId,
          messageId: submission.stagingCardMessageId,
          text: `${buildCaseCard(submission)}\n\n${verdict}`,
          buttons: [],
        });
      }
    } catch (error) {
      if (isNotModified(error)) return outcome('complete', { result: { unchanged: true } });
      if (isUneditableMessage(error)) {
        // Buttons on an uneditable card stay, but the decision gate re-checks state.
        return outcome('complete', { result: { skipped: 'uneditable' } });
      }
      throw error;
    }
    return outcome('complete', { result: { updated: true } });
  }

  /**
   * Publish through the Bot API: copy the anonymous review-group message into the
   * channel. The post is made by the channel itself (the bot is its admin), the sender
   * is never referenced, and no Owner session or long-lived worker is needed.
   */
  async function publishWithBotApi({ submission, destination }) {
    if (destination.chatType !== 'channel') {
      return outcome('defer', {
        availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
        lastError: 'PUBLISH_BLOCKED_DESTINATION',
        blocked: true,
      });
    }
    const sourceMessageIds = Array.isArray(submission.stagingMessageIds)
      ? sortMessageIds(submission.stagingMessageIds)
      : [];
    if (sourceMessageIds.length < 1) {
      return outcome('fail', { lastError: 'PUBLISH_SOURCE_MISSING', giveUp: true });
    }
    const telegram = await requireTelegram();
    let publishedIds;
    try {
      if (sourceMessageIds.length === 1) {
        const copied = await telegram.copyMessage({
          chatId: destination.chatId,
          fromChatId: submission.stagingChatId,
          messageId: sourceMessageIds[0],
        });
        publishedIds = [copied.messageId];
      } else {
        publishedIds = await telegram.copyMessages({
          chatId: destination.chatId,
          fromChatId: submission.stagingChatId,
          messageIds: sourceMessageIds,
        });
        if (publishedIds.length !== sourceMessageIds.length) {
          await repository.transaction((tx) => tx.markSubmissionPublishUncertain({
            submissionId: submission.id, now: now(),
          }));
          return outcome('uncertain', { lastError: 'COPY_PARTIAL' });
        }
      }
    } catch (error) {
      if (isAmbiguousTransport(error)) {
        // The request may have reached Telegram: never retry a publish blindly.
        await repository.transaction((tx) => tx.markSubmissionPublishUncertain({
          submissionId: submission.id, now: now(),
        }));
        return outcome('uncertain', { lastError: error.code });
      }
      if (error instanceof TelegramBotApiError && error.status === 429) {
        return outcome('defer', {
          availableAt: new Date(now().getTime() + (error.retryAfterSeconds ?? 30) * 1000),
          lastError: 'TELEGRAM_RATE_LIMITED',
          blocked: true,
        });
      }
      if (error instanceof TelegramBotApiError
          && ['chat_not_found', 'insufficient_rights'].includes(error.reason)) {
        // A configuration problem the owner can fix: stay retryable and say so once.
        await notifyReviewGroup(submission, 'publish-blocked',
          '⚠️ انتشار انجام نشد: بات در کانال مقصد ادمین نیست یا اجازهٔ ارسال ندارد. پس از اصلاح دسترسی، انتشار دوباره خودکار تلاش می‌شود.');
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
          lastError: 'PUBLISH_BLOCKED_BOT_RIGHTS',
          blocked: true,
        });
      }
      if (error instanceof TelegramBotApiError && error.status >= 400 && error.status < 500) {
        // Telegram rejected the request, so nothing was posted: this one is final.
        await notifyReviewGroup(submission, 'publish-rejected',
          '⚠️ انتشار انجام نشد: پیام در گروه بررسی پیدا نشد یا قابل کپی نیست.');
        return outcome('fail', {
          lastError: `PUBLISH_REJECTED_${error.reason ?? 'TELEGRAM'}`.slice(0, 200),
          giveUp: true,
        });
      }
      throw error;
    }

    try {
      await repository.transaction((tx) => tx.markSubmissionPublished({
        submissionId: submission.id,
        messageIds: publishedIds,
        sendAsPeer: 'bot-api',
        now: now(),
      }));
    } catch (error) {
      // The post is already in the channel. If the result cannot be recorded, freeze the
      // submission for manual review instead of letting a retry post it a second time.
      await repository.transaction((tx) => tx.markSubmissionPublishUncertain({
        submissionId: submission.id, now: now(),
      })).catch(() => {});
      throw error;
    }
    await enqueue({
      dedupeKey: `card:${submission.id}:published`,
      jobType: 'card_update',
      payload: {
        submissionId: submission.id,
        decision: 'approve',
        byLabel: 'ناشر خودکار',
        published: true,
      },
      priority: 35,
    }).catch(() => {});
    await enqueueUserNotice(submission.sourceUserId, `published:${submission.id}`, FLOW_TEXTS.published);
    return outcome('complete', { result: { messageIds: publishedIds, via: 'bot-api' } });
  }

  /** Shared tail of a successful delivery: the submission becomes `published`. */
  async function recordPublished(submission, { messageIds, sendAsPeer, result }) {
    await repository.transaction((tx) => tx.markSubmissionPublished({
      submissionId: submission.id,
      messageIds,
      sendAsPeer,
      now: now(),
    }));
    await enqueue({
      dedupeKey: `card:${submission.id}:published`,
      jobType: 'card_update',
      payload: {
        submissionId: submission.id,
        decision: 'approve',
        byLabel: 'ناشر خودکار',
        published: true,
      },
      priority: 35,
    }).catch(() => {});
    await enqueueUserNotice(submission.sourceUserId, `published:${submission.id}`, FLOW_TEXTS.published);
    return outcome('complete', { result });
  }

  function floodWaitOutcome(error) {
    const seconds = Number.parseInt(error.code.split('_').pop() ?? '', 10);
    const waitSeconds = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60;
    return outcome('defer', {
      availableAt: new Date(now().getTime() + waitSeconds * 1000),
      lastError: error.code.slice(0, 200),
      blocked: true,
    });
  }

  /**
   * Deliver the approved anonymous copy through the logged-in Owner account into the
   * chosen chat. The forward is anonymous in the only sense that matters: Telegram is
   * told to drop the attribution, so neither the sender nor the review group appears.
   * An ambiguous result is never retried blindly — it becomes `uncertain` for a human.
   */
  async function forwardWithOwner({ submission, destination, owner }) {
    try {
      const forwarded = await mtproto.forward({
        submission,
        destination,
        ownerSession: owner,
        expectedOwnerUserId: owner.ownerUserId,
        now: now(),
      });
      return await recordPublished(submission, {
        messageIds: forwarded.messageIds,
        sendAsPeer: forwarded.peerKey,
        result: {
          messageIds: forwarded.messageIds,
          peerKey: forwarded.peerKey,
          destinationChatId: forwarded.destinationChatId,
          ownerUserId: forwarded.ownerUserId,
          via: 'owner-forward',
        },
      });
    } catch (error) {
      if (error instanceof ApplicationError && error.code === FORWARD_UNCERTAIN) {
        await repository.transaction(
          (tx) => tx.markSubmissionPublishUncertain({ submissionId: submission.id, now: now() }),
        );
        return outcome('uncertain', { lastError: FORWARD_UNCERTAIN });
      }
      if (error instanceof ApplicationError && error.code.startsWith('FLOOD_WAIT')) {
        return floodWaitOutcome(error);
      }
      if (error instanceof ApplicationError && error.status >= 400 && error.status < 500) {
        // A configuration problem the Owner can fix (no write right in the target, the
        // review group forbids forwarding, the target is gone): stay retryable and say
        // so in the review group once.
        await notifyReviewGroup(submission, 'forward-blocked',
          '⚠️ فوروارد انجام نشد: اکانت Owner در چت مقصد اجازهٔ ارسال ندارد، یا گروه بازبینی اجازهٔ فوروارد پیام‌هایش را نمی‌دهد. پس از اصلاح، فوروارد دوباره خودکار تلاش می‌شود.');
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
          lastError: error.code.slice(0, 200),
          blocked: true,
        });
      }
      throw error;
    }
  }

  async function handlePublish(job) {
    validatePayload(job.payload, ['submissionId']);
    const submissionId = String(job.payload.submissionId);
    const state = await repository.transaction(async (tx) => {
      const submission = await tx.getSubmission(submissionId);
      // A chosen Owner-account destination replaces the channel for every approved
      // message; without one the existing publish destination is used unchanged.
      const forwardDestination = typeof tx.getOwnerForwardDestination === 'function'
        ? await tx.getOwnerForwardDestination()
        : null;
      const destination = await resolvePublishDestination(tx, env);
      const owner = await tx.getOwnerSession();
      return { submission, destination, forwardDestination, owner };
    });
    const { submission, destination, forwardDestination, owner } = state;
    if (!submission) return outcome('fail', { lastError: 'SUBMISSION_NOT_FOUND', giveUp: true });
    if (submission.state === 'published') {
      return outcome('complete', { result: { duplicate: true } });
    }
    if (submission.state === 'publish_uncertain') {
      return outcome('fail', { lastError: 'PUBLISH_MANUAL_REVIEW', giveUp: true });
    }
    if (!['approved', 'publishing'].includes(submission.state)) {
      return outcome('fail', { lastError: `INVALID_STATE_${String(submission.state).toUpperCase()}`, giveUp: true });
    }
    const useOwnerForward = Boolean(forwardDestination);
    if (useOwnerForward) {
      if (!owner || owner.status !== 'connected' || owner.hasSession !== true) {
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
          lastError: 'FORWARD_BLOCKED_OWNER_SESSION',
        });
      }
      if (!mtproto || typeof mtproto.forward !== 'function') {
        // No Owner executor is attached to this drain (unusable MTProto credentials);
        // the cron, the worker or the panel's drain button picks the job up.
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
          lastError: 'FORWARD_BLOCKED_EXECUTOR',
        });
      }
    } else {
      if (!destination || destination.active !== true) {
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
          lastError: 'PUBLISH_BLOCKED_DESTINATION',
        });
      }
      if (!useBotApiPublish) {
        if (!owner || owner.status !== 'connected' || owner.hasSession !== true) {
          return outcome('defer', {
            availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
            lastError: 'PUBLISH_BLOCKED_OWNER_SESSION',
          });
        }
        if (!mtproto) {
          return outcome('defer', {
            availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
            lastError: 'PUBLISH_BLOCKED_PUBLISHER',
          });
        }
      }
    }

    if (submission.state === 'approved') {
      await repository.transaction((tx) => tx.markSubmissionPublishing({ submissionId, now: now() }));
    }

    if (useOwnerForward) {
      return forwardWithOwner({ submission, destination: forwardDestination, owner });
    }

    if (useBotApiPublish) {
      try {
        return await publishWithBotApi({ submission, destination });
      } catch (error) {
        if (error instanceof ApplicationError && error.code === 'BOT_NOT_CONFIGURED') {
          return outcome('defer', {
            availableAt: new Date(now().getTime() + BOT_NOT_CONFIGURED_DELAY_MS),
            lastError: 'BOT_NOT_CONFIGURED',
            blocked: true,
          });
        }
        throw error;
      }
    }

    try {
      const published = await mtproto.publish({
        submission,
        destination,
        ownerSession: owner,
        expectedOwnerUserId: owner.ownerUserId,
        now: now(),
      });
      return await recordPublished(submission, {
        messageIds: published.messageIds,
        sendAsPeer: published.peerId,
        result: published,
      });
    } catch (error) {
      if (error instanceof ApplicationError && error.code === 'PUBLISH_UNCERTAIN') {
        await repository.transaction((tx) => tx.markSubmissionPublishUncertain({ submissionId, now: now() }));
        return outcome('uncertain', { lastError: 'PUBLISH_UNCERTAIN' });
      }
      if (error instanceof ApplicationError && error.code.startsWith('FLOOD_WAIT')) {
        return floodWaitOutcome(error);
      }
      if (error instanceof ApplicationError && error.status >= 400 && error.status < 500) {
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
          lastError: error.code.slice(0, 200),
          blocked: true,
        });
      }
      throw error;
    }
  }

  async function handleDelete(job) {
    validatePayload(job.payload, ['chatId', 'messageId', 'requestChatId']);
    const chatId = normalizeTelegramChatId(job.payload.chatId);
    const messageId = normalizePositiveTelegramId(job.payload.messageId);
    const requestChatId = normalizeTelegramChatId(job.payload.requestChatId);
    const binding = await repository.transaction(
      (tx) => resolvePublishDestination(tx, env),
    );
    if (!binding || String(binding.chatId) !== chatId) {
      return outcome('fail', { lastError: 'DELETE_TARGET_INVALID', giveUp: true });
    }
    const telegram = await requireTelegram();
    try {
      await telegram.deleteMessage({ chatId, messageId });
    } catch (error) {
      if (error instanceof TelegramBotApiError && error.status === 400) {
        await enqueue({
          dedupeKey: `notify:${requestChatId}:delete-failed`,
          jobType: 'notify',
          payload: {
            chatId: requestChatId,
            text: 'حذف انجام نشد؛ پیام قدیمی‌تر از ۴۸ ساعت است، قبلاً حذف شده یا مجوز کافی نیست.',
          },
          priority: 30,
        }).catch(() => {});
        return outcome('fail', { lastError: 'DELETE_FAILED', giveUp: true });
      }
      throw error;
    }
    await enqueue({
      dedupeKey: `notify:${requestChatId}:delete-ok`,
      jobType: 'notify',
      payload: { chatId: requestChatId, text: 'پیام موردنظر حذف شد.' },
      priority: 30,
    }).catch(() => {});
    return outcome('complete', { result: { deleted: true } });
  }

  const handlers = Object.freeze({
    menu_send: handleLegacyMenu,
    menu_edit: handleLegacyMenu,
    callback_answer: handleCallbackAnswer,
    notify: handleNotify,
    intake_copy: handleIntakeCopy,
    moderation_card: handleModerationCard,
    card_update: handleCardUpdate,
    publish: handlePublish,
    delete: handleDelete,
    reconcile: async () => outcome('complete', { result: { manualReview: true } }),
  });

  function classifyError(error, job) {
    if (error instanceof TelegramBotApiError) {
      if (['TELEGRAM_TIMEOUT', 'TELEGRAM_UNAVAILABLE'].includes(error.code)) {
        return outcome('uncertain', { lastError: error.code });
      }
      if (error.code === 'TELEGRAM_RATE_LIMITED') {
        const waitSeconds = error.retryAfterSeconds ?? 30;
        return outcome('defer', {
          availableAt: new Date(now().getTime() + waitSeconds * 1000),
          lastError: 'TELEGRAM_RATE_LIMITED',
          blocked: true,
        });
      }
      if (error.status === 429) {
        const waitSeconds = error.retryAfterSeconds ?? 30;
        return outcome('defer', {
          availableAt: new Date(now().getTime() + waitSeconds * 1000),
          lastError: 'TELEGRAM_RATE_LIMITED',
          blocked: true,
        });
      }
      if (error.status >= 500) {
        return outcome('uncertain', { lastError: error.code });
      }
      return outcome('fail', { lastError: error.code, giveUp: true });
    }
    if (error instanceof ApplicationError) {
      if (error.code === 'BOT_NOT_CONFIGURED') {
        return outcome('defer', {
          availableAt: new Date(now().getTime() + BOT_NOT_CONFIGURED_DELAY_MS),
          lastError: 'BOT_NOT_CONFIGURED',
          blocked: true,
        });
      }
      if (error.status >= 500) {
        if (job.attempts >= MAX_ATTEMPTS) {
          return outcome('fail', { lastError: error.code, giveUp: true });
        }
        return outcome('defer', {
          availableAt: new Date(now().getTime() + backoffSeconds(job.attempts) * 1000),
          lastError: error.code,
        });
      }
      return outcome('fail', { lastError: error.code, giveUp: true });
    }
    if (job.attempts >= MAX_ATTEMPTS) {
      return outcome('fail', { lastError: 'INTERNAL_ERROR', giveUp: true });
    }
    return outcome('defer', {
      availableAt: new Date(now().getTime() + backoffSeconds(job.attempts) * 1000),
      lastError: 'INTERNAL_ERROR',
    });
  }

  async function runJob(job) {
    const handler = handlers[job.jobType];
    if (!handler) {
      return outcome('fail', { lastError: 'UNHANDLED_JOB_TYPE', giveUp: true });
    }
    try {
      const result = await handler(job);
      return result;
    } catch (error) {
      return classifyError(error, job);
    }
  }

  async function applyOutcome(job, result) {
    await repository.transaction(async (tx) => {
      if (result.kind === 'complete') {
        await tx.completeOutboxJob({ jobId: job.id, result: result.result ?? null, now: now() });
      } else if (result.kind === 'defer') {
        await tx.deferOutboxJob({
          jobId: job.id,
          availableAt: result.availableAt ?? new Date(now().getTime() + 30_000),
          lastError: result.lastError ?? null,
          now: now(),
        });
      } else if (result.kind === 'uncertain') {
        await tx.markOutboxUncertain({ jobId: job.id, lastError: result.lastError ?? null, now: now() });
      } else {
        await tx.failOutboxJob({
          jobId: job.id,
          lastError: result.lastError ?? null,
          giveUp: result.giveUp === true,
          now: now(),
        });
      }
    });
  }

  return Object.freeze({
    /**
     * Drain ready jobs until the limit or deadline is reached. Returns a small summary;
     * individual payloads and tokens never appear in it.
     */
    async drain({ limit = 5, maxMs = 4_000, leaseMs = 30_000, excludeJobTypes = [] } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('limit is outside the allowed range');
      }
      if (!Number.isSafeInteger(maxMs) || maxMs < 100 || maxMs > 60_000) {
        throw new RangeError('maxMs is outside the allowed range');
      }
      const leaseOwner = `drain-${randomBytes(6).toString('hex')}`;
      const deadline = now().getTime() + maxMs;
      const summary = { claimed: 0, completed: 0, deferred: 0, failed: 0, uncertain: 0 };

      while (summary.claimed < limit && now().getTime() < deadline) {
        const job = await repository.transaction((tx) => tx.claimOutboxJob({
          leaseOwner,
          now: now(),
          leaseMs,
          excludeJobTypes,
        }));
        if (!job) break;
        summary.claimed += 1;
        const result = await runJob(job);
        if (result.kind === 'complete') summary.completed += 1;
        else if (result.kind === 'defer') summary.deferred += 1;
        else if (result.kind === 'uncertain') summary.uncertain += 1;
        else summary.failed += 1;
        try {
          await applyOutcome(job, result);
        } catch {
          // The lease expires and another drain retries the job safely.
          break;
        }
      }
      return summary;
    },
  });
}

export const OUTBOX_LIMITS = Object.freeze({
  maxAttempts: MAX_ATTEMPTS,
  blockedPublishDelayMs: BLOCKED_PUBLISH_DELAY_MS,
  botNotConfiguredDelayMs: BOT_NOT_CONFIGURED_DELAY_MS,
});

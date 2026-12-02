import { randomBytes } from 'node:crypto';
import { ApplicationError } from '../domain/errors.mjs';
import { TelegramBotApiError } from '../integrations/telegram-bot-api.mjs';
import { normalizePositiveTelegramId, normalizeTelegramChatId } from '../domain/telegram-updates.mjs';

const MAX_ATTEMPTS = 8;
const BLOCKED_PUBLISH_DELAY_MS = 5 * 60 * 1000;
const BOT_NOT_CONFIGURED_DELAY_MS = 60 * 1000;

function decisionButtons(submissionId, userId) {
  return [
    [
      { text: '✓ تأیید و انتشار', callbackData: `d:approve:${submissionId}` },
      { text: '✗ رد', callbackData: `d:reject:${submissionId}` },
    ],
    [{ text: 'پروفایل فرستنده', url: `tg://user?id=${normalizePositiveTelegramId(userId)}` }],
  ];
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

/**
 * Single-writer outbox executor. Claims leased jobs, runs one handler per job and
 * records complete/defer/fail/uncertain outcomes. External effects are never retried
 * blindly: transport ambiguity becomes `uncertain` for human reconciliation.
 */
export function createOutboxDispatcher({
  repository,
  config = {},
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

  async function enqueue(job) {
    return repository.transaction((tx) => tx.enqueueJob({
      ...job,
      availableAt: job.availableAt ?? now().toISOString(),
    }));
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

  async function handleMenu(job) {
    validatePayload(job.payload, ['userId', 'page']);
    const userId = normalizePositiveTelegramId(job.payload.userId);
    const telegram = await requireTelegram();
    const state = await repository.transaction(async (tx) => {
      const user = await tx.getTelegramUser(userId);
      if (!user) return null;
      // Jobs created before the flow change must never show the old consent prompt.
      const effectivePage = 'main';
      const text = user.flowState === 'active'
        ? 'در حال ارسال پیام به crush\n\nبرای لغو ارسال /start'
        : 'برای ارسال پیام ابتدا /start را بزنید.';
      const buttons = [];

      if (user.menuMessageId && user.menuChatId) {
        try {
          await telegram.editMenu({
            chatId: user.menuChatId,
            messageId: user.menuMessageId,
            text,
            buttons,
          });
          if (user.flowState === 'active' && ['main', 'help', 'status'].includes(effectivePage)) {
            await tx.updateTelegramMenu({ userId, page: effectivePage, now: now() });
          }
          return { action: 'edited', page: effectivePage };
        } catch (error) {
          if (isNotModified(error)) {
            if (user.flowState === 'active' && ['main', 'help', 'status'].includes(effectivePage)) {
              await tx.updateTelegramMenu({ userId, page: effectivePage, now: now() });
            }
            return { action: 'unchanged', page: effectivePage };
          }
          if (!(error instanceof TelegramBotApiError) || error.status !== 400) throw error;
          // Fall through: the stored menu message is gone, send a fresh one.
        }
      }

      const sent = await telegram.sendMenu({
        chatId: user.menuChatId ?? userId,
        text,
        buttons,
      });
      await tx.updateTelegramMenu({
        userId,
        chatId: sent.chatId,
        messageId: sent.messageId,
        page: user.flowState === 'active' && ['main', 'help', 'status'].includes(effectivePage)
          ? effectivePage
          : undefined,
        now: now(),
      });
      return { action: 'sent', page: effectivePage, messageId: sent.messageId };
    });
    if (!state) return outcome('fail', { lastError: 'USER_NOT_FOUND', giveUp: true });
    return outcome('complete', { result: state });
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

  async function handleIntakeCopy(job) {
    validatePayload(job.payload, ['intakeKey', 'userId', 'chatId', 'messageIds']);
    const intakeKey = String(job.payload.intakeKey);
    const userId = normalizePositiveTelegramId(job.payload.userId);
    const sourceChatId = normalizeTelegramChatId(job.payload.chatId);
    if (!Array.isArray(job.payload.messageIds) || job.payload.messageIds.length < 1
        || job.payload.messageIds.length > 100) {
      return outcome('fail', { lastError: 'JOB_PAYLOAD_INVALID', giveUp: true });
    }
    const messageIds = job.payload.messageIds.map((id) => normalizePositiveTelegramId(id))
      .sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
    const kind = typeof job.payload.kind === 'string' ? job.payload.kind.slice(0, 32) : null;
    const mediaGroupId = typeof job.payload.mediaGroupId === 'string'
      ? job.payload.mediaGroupId.slice(0, 64)
      : null;

    const staging = await repository.transaction(
      (tx) => tx.getDestinationBinding({ environment: 'staging', purpose: 'moderation' }),
    );
    if (!staging || staging.active !== true) {
      await enqueue({
        dedupeKey: `notify:${userId}:no-destination`,
        jobType: 'notify',
        payload: { chatId: userId, text: 'پذیرش محتوا فعلاً بسته است؛ مقصد بررسی در پنل تنظیم نشده است.' },
        priority: 30,
      }).catch(() => {});
      return outcome('complete', { result: { skipped: 'no_destination' } });
    }

    const existing = await repository.transaction((tx) => tx.getSubmissionByIntakeKey(intakeKey));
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
    let stagingMessageIds;
    if (messageIds.length === 1) {
      const copied = await telegram.copyMessage({
        chatId: staging.chatId,
        fromChatId: sourceChatId,
        messageId: messageIds[0],
      });
      stagingMessageIds = [copied.messageId];
    } else {
      const copied = await telegram.copyMessages({
        chatId: staging.chatId,
        fromChatId: sourceChatId,
        messageIds,
      });
      if (copied.length !== messageIds.length) {
        return outcome('uncertain', { lastError: 'COPY_PARTIAL' });
      }
      stagingMessageIds = copied;
    }

    const submission = await repository.transaction((tx) => tx.insertSubmissionForIntake({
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
      await enqueue({
        dedupeKey: `card:${submission.id}`,
        jobType: 'moderation_card',
        payload: { submissionId: submission.id },
        priority: 35,
      });
    }
    return outcome('complete', {
      result: { submissionId: submission.id, stagingMessageIds },
    });
  }

  async function buildCaseCard(submission) {
    const user = await repository.transaction(
      (tx) => tx.getTelegramUser(submission.sourceUserId),
    );
    const kindLabel = submission.contentKind ?? 'محتوا';
    const senderLine = user?.username
      ? `@${user.username}`
      : String(submission.sourceUserId);
    const numberLine = user?.publicNumber
      ? `\nشمارهٔ داخلی: ${user.publicNumber}`
      : '';
    const albumLine = submission.mediaGroupId ? '\nنوع: آلبوم چندرسانه‌ای' : `\nنوع: ${kindLabel}`;
    return `📋 پرونده #${submission.publicCaseNumber}${albumLine}\n`
      + `فرستنده: ${senderLine} (شناسه: ${submission.sourceUserId})${numberLine}\n`
      + `پروفایل: tg://user?id=${normalizePositiveTelegramId(submission.sourceUserId)}\n`
      + `زمان: ${submission.createdAt}`;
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
    const text = await buildCaseCard(submission);
    const sent = await telegram.sendMenu({
      chatId: submission.stagingChatId,
      text,
      buttons: decisionButtons(submission.id, submission.sourceUserId),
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
    const byLabel = typeof job.payload.byLabel === 'string' ? job.payload.byLabel.slice(0, 64) : 'مدیر';
    const submission = await repository.transaction((tx) => tx.getSubmission(submissionId));
    if (!submission) return outcome('fail', { lastError: 'SUBMISSION_NOT_FOUND', giveUp: true });
    if (!submission.stagingCardMessageId) {
      return outcome('complete', { result: { skipped: 'no_card' } });
    }
    const header = await buildCaseCard(submission);
    const verdict = decision === 'approve'
      ? `✅ تأیید شد توسط ${byLabel} — در صف انتشار قرار گرفت.`
      : `❌ رد شد توسط ${byLabel}.`;
    const telegram = await requireTelegram();
    try {
      await telegram.editMenu({
        chatId: submission.stagingChatId,
        messageId: submission.stagingCardMessageId,
        text: `${header}\n\n${verdict}`,
        buttons: [],
      });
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

  async function handlePublish(job) {
    validatePayload(job.payload, ['submissionId']);
    const submissionId = String(job.payload.submissionId);
    const state = await repository.transaction(async (tx) => {
      const submission = await tx.getSubmission(submissionId);
      const destination = await tx.getDestinationBinding({ environment: 'production', purpose: 'publish' })
        ?? await tx.getDestinationBinding({ environment: 'staging', purpose: 'publish' });
      const owner = await tx.getOwnerSession();
      return { submission, destination, owner };
    });
    const { submission, destination, owner } = state;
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
    if (!destination || destination.active !== true) {
      return outcome('defer', {
        availableAt: new Date(now().getTime() + BLOCKED_PUBLISH_DELAY_MS),
        lastError: 'PUBLISH_BLOCKED_DESTINATION',
      });
    }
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

    if (submission.state === 'approved') {
      await repository.transaction((tx) => tx.markSubmissionPublishing({ submissionId, now: now() }));
    }

    try {
      const published = await mtproto.publish({
        submission,
        destination,
        ownerSession: owner,
        expectedOwnerUserId: owner.ownerUserId,
        now: now(),
      });
      await repository.transaction((tx) => tx.markSubmissionPublished({
        submissionId,
        messageIds: published.messageIds,
        sendAsPeer: published.peerId,
        now: now(),
      }));
      await enqueue({
        dedupeKey: `card:${submissionId}:published`,
        jobType: 'card_update',
        payload: {
          submissionId,
          decision: 'approve',
          byLabel: 'ناشر خودکار',
          published: true,
        },
        priority: 35,
      }).catch(() => {});
      await enqueue({
        dedupeKey: `notify:${submission.sourceUserId}:published`,
        jobType: 'notify',
        payload: {
          chatId: submission.sourceUserId,
          text: `پرونده #${submission.publicCaseNumber} شما با موفقیت منتشر شد.`,
        },
        priority: 30,
      }).catch(() => {});
      return outcome('complete', { result: published });
    } catch (error) {
      if (error instanceof ApplicationError && error.code === 'PUBLISH_UNCERTAIN') {
        await repository.transaction((tx) => tx.markSubmissionPublishUncertain({ submissionId, now: now() }));
        return outcome('uncertain', { lastError: 'PUBLISH_UNCERTAIN' });
      }
      if (error instanceof ApplicationError && error.code.startsWith('FLOOD_WAIT')) {
        const seconds = Number.parseInt(error.code.split('_').pop() ?? '', 10);
        const waitSeconds = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60;
        return outcome('defer', {
          availableAt: new Date(now().getTime() + waitSeconds * 1000),
          lastError: error.code.slice(0, 200),
          blocked: true,
        });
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
    const binding = await repository.transaction(async (tx) => (
      await tx.getDestinationBinding({ environment: 'production', purpose: 'publish' })
      ?? await tx.getDestinationBinding({ environment: 'staging', purpose: 'publish' })
    ));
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
    menu_send: handleMenu,
    menu_edit: handleMenu,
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

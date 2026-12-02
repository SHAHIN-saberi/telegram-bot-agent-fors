import { createHash } from 'node:crypto';
import { ApplicationError } from '../domain/errors.mjs';
import {
  classifyMessageContent,
  deleteRequestFromText,
  matchLinkToDestination,
  parseMessageLink,
  publishRequestFromText,
} from '../domain/intake.mjs';
import {
  FLOW_TEXTS,
  INTAKE_QUIET_WINDOW_MS,
  USER_RATE_LIMITS,
  decodeCallback,
  isActiveFlowState,
} from '../domain/user-flow.mjs';
import { resolveModerationDestination, resolvePublishDestination } from '../domain/destination-config.mjs';
import { extractKnownChatFromUpdate, normalizePositiveTelegramId, normalizeTelegramChatId, normalizeTelegramId } from '../domain/telegram-updates.mjs';
import { groupAdminFromAssertion } from './decision-actor.mjs';
import { hashAuthRateLimitBucket } from '../security/admin-auth.mjs';
import { verifyTelegramWebhookSecret } from '../security/webhook-secret.mjs';

const MAX_UPDATE_BYTES = 1_000_000;
const KNOWN_CHAT_TYPES = new Set(['channel_post', 'my_chat_member', 'chat_member']);
const GROUP_CHAT_TYPES = new Set(['group', 'supergroup']);
const PRIORITY = Object.freeze({
  callbackAnswer: 10,
  menu: 20,
  notify: 30,
  card: 35,
  intake: 40,
  publish: 50,
  delete: 55,
});

function updateTypeOf(update) {
  const fields = Object.keys(update).filter((key) => key !== 'update_id');
  if (fields.length !== 1 || fields[0].length > 64) {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }
  return fields[0];
}

function requireMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }
  const messageId = normalizePositiveTelegramId(message.message_id);
  if (!message.chat || typeof message.chat !== 'object') {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }
  return { messageId, chat: message.chat };
}

function displayNameOf(from) {
  const parts = [from.first_name, from.last_name].filter((part) => typeof part === 'string' && part.length > 0);
  const joined = parts.join(' ').trim();
  return joined.length > 0 ? joined.slice(0, 128) : null;
}

function isPrivateChat(chat) {
  return chat.type === 'private';
}

function isGroupChat(chat) {
  return GROUP_CHAT_TYPES.has(chat.type);
}

async function checkUserRateLimit(tx, { identifier, limit, windowSeconds, secret, now }) {
  const bucket = hashAuthRateLimitBucket(identifier, secret);
  if (await tx.isUserRateLimited(bucket, now)) return false;
  await tx.recordUserRateLimit({ bucketHash: bucket, limit, windowSeconds, now });
  return true;
}

function safeCallbackAnswer(callbackId, text = null, alert = false) {
  return Object.freeze({
    jobType: 'callback_answer',
    dedupeKey: `cb:${callbackId}`,
    payload: { callbackId, ...(text ? { text } : {}), ...(alert ? { alert: true } : {}) },
    priority: PRIORITY.callbackAnswer,
  });
}

function notify({ chatId, dedupeKey, text }) {
  return Object.freeze({
    jobType: 'notify',
    dedupeKey,
    payload: { chatId, text },
    priority: PRIORITY.notify,
  });
}

/**
 * Route one authenticated Telegram update inside a single deduplicating transaction.
 * Every external side effect is enqueued as an outbox job; nothing calls Telegram here.
 */
export async function processTelegramUpdate({
  receivedSecret,
  expectedSecret,
  update,
  repository,
  config = {},
  now = () => new Date(),
}) {
  if (!verifyTelegramWebhookSecret(receivedSecret, expectedSecret)) {
    throw new ApplicationError('WEBHOOK_UNAUTHORIZED', 401);
  }
  if (!repository || typeof repository.transaction !== 'function') {
    throw new ApplicationError('UPDATE_STORAGE_UNAVAILABLE', 503);
  }
  const rateLimitSecret = config.rateLimitSecret;
  if (typeof rateLimitSecret !== 'string' || rateLimitSecret.length < 32 || rateLimitSecret.length > 256) {
    throw new ApplicationError('UPDATE_ROUTER_CONFIGURATION_INVALID', 503);
  }
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }

  const updateId = normalizeTelegramId(update.update_id, { allowNegative: false });
  const updateType = updateTypeOf(update);
  let serialized;
  try {
    serialized = JSON.stringify(update);
  } catch {
    throw new ApplicationError('INVALID_TELEGRAM_UPDATE', 400);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_UPDATE_BYTES) {
    throw new ApplicationError('TELEGRAM_UPDATE_TOO_LARGE', 413);
  }
  const payloadSha256 = createHash('sha256').update(serialized, 'utf8').digest();
  const receivedAt = now();
  if (!(receivedAt instanceof Date) || !Number.isFinite(receivedAt.getTime())) {
    throw new ApplicationError('INVALID_CLOCK', 500);
  }

  const outcome = await repository.transaction(async (tx) => {
    const inserted = await tx.insertUpdateOnce({
      updateId,
      updateType,
      payloadSha256,
      receivedAt: receivedAt.toISOString(),
    });
    if (!inserted) return Object.freeze({ accepted: true, duplicate: true, jobs: [] });

    const jobs = [];
    if (KNOWN_CHAT_TYPES.has(updateType)) {
      const chat = extractKnownChatFromUpdate(update);
      if (chat) {
        await tx.upsertKnownChat({
          chatId: chat.chatId,
          chatType: chat.chatType,
          title: chat.title,
          username: chat.username,
          evidenceUpdateTypes: [chat.evidence],
          botStatus: chat.botMembership?.status ?? null,
          canPostMessages: chat.botMembership?.canPostMessages ?? false,
          lastSeenUpdateId: updateId,
          lastSeenAt: receivedAt.toISOString(),
          active: chat.botMembership ? chat.botMembership.isMember : true,
        });
        // One notice per group and status, so the owner can copy the chat id into the
        // panel (or the environment) without looking it up elsewhere.
        if (chat.botMembership && ['creator', 'administrator'].includes(chat.botMembership.status)
            && GROUP_CHAT_TYPES.has(chat.chatType)) {
          jobs.push(notify({
            chatId: chat.chatId,
            dedupeKey: `chat-id:${chat.chatId}:${chat.botMembership.status}`,
            text: `🤖 بات به این گروه اضافه شد.\nشناسهٔ گروه: ${chat.chatId}\nبرای ثبت گروه بررسی، این شناسه را در بخش «مقاصد ارسال» پنل وارد کنید.`,
          }));
        }
      }
    } else if (updateType === 'message') {
      jobs.push(...await routeMessage({
        tx, message: update.message, updateId, receivedAt, rateLimitSecret, env: config.env,
      }));
    } else if (updateType === 'callback_query') {
      jobs.push(...await routeCallback({
        tx, callbackQuery: update.callback_query, receivedAt, rateLimitSecret, config,
      }));
    }

    for (const job of jobs) {
      const enqueued = await tx.enqueueJob({
        dedupeKey: job.dedupeKey,
        jobType: job.jobType,
        payload: job.payload,
        availableAt: job.availableAt ?? receivedAt.toISOString(),
        priority: job.priority ?? 100,
      });
      if (!enqueued && job.dedupeKey.startsWith('cb:') && job.jobType === 'callback_answer') {
        // A retried callback update must still be acknowledged.
        const replay = safeCallbackAnswer(job.payload.callbackId, 'این عمل قبلاً بررسی شد.');
        await tx.enqueueJob({
          dedupeKey: `${replay.dedupeKey}:${updateId}`,
          jobType: replay.jobType,
          payload: replay.payload,
          priority: replay.priority,
        });
      }
    }

    await tx.markUpdateProcessed(updateId, receivedAt.toISOString());
    return Object.freeze({ accepted: true, duplicate: false, jobs });
  });

  return outcome;
}

async function routeMessage({ tx, message, updateId, receivedAt, rateLimitSecret, env }) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return [];
  const { messageId, chat } = requireMessage(message);
  const from = message.from;
  if (!from || typeof from !== 'object' || from.is_bot === true) return [];
  const userId = normalizePositiveTelegramId(from.id);
  const jobs = [];

  if (isPrivateChat(chat)) {
    const chatId = normalizeTelegramChatId(chat.id);
    if (chatId !== userId) return [];
    const text = typeof message.text === 'string' ? message.text : null;

    const allowed = await checkUserRateLimit(tx, {
      identifier: `msg:${userId}`,
      limit: USER_RATE_LIMITS.messageLimit,
      windowSeconds: USER_RATE_LIMITS.messageWindowSeconds,
      secret: rateLimitSecret,
      now: receivedAt,
    });
    if (!allowed) return [];

    if (text && /^\/start(?:@[A-Za-z0-9_]{5,32})?(?:\s|$)/.test(text.trim())) {
      const started = await tx.upsertTelegramUserStart({
        userId,
        username: from.username ?? null,
        displayName: displayNameOf(from),
        now: receivedAt,
      });
      if (started.flowState !== 'blocked') {
        jobs.push(notify({
          chatId: userId,
          dedupeKey: `start:${userId}:${updateId}`,
          text: isActiveFlowState(started.flowState) ? FLOW_TEXTS.active : FLOW_TEXTS.cancelled,
        }));
      }
      return jobs;
    }

    const user = await tx.getTelegramUser(userId);

    if (!user || !isActiveFlowState(user.flowState)) {
      if (user?.flowState !== 'blocked') {
        jobs.push(notify({
          chatId: userId,
          dedupeKey: `start-required:${userId}:${updateId}`,
          text: FLOW_TEXTS.startRequired,
        }));
      }
      return jobs;
    }

    let classification;
    try {
      classification = classifyMessageContent(message);
    } catch {
      return jobs;
    }
    if (!classification.supported) {
      jobs.push(notify({
        chatId: userId,
        dedupeKey: `notify:${userId}:${updateId}`,
        text: FLOW_TEXTS.unsupported,
      }));
      return jobs;
    }

    const staging = await resolveModerationDestination(tx, env);
    if (!staging || staging.active !== true) {
      jobs.push(notify({
        chatId: userId,
        dedupeKey: `notify:${userId}:${updateId}`,
        text: FLOW_TEXTS.intakeClosed,
      }));
      return jobs;
    }

    // No confirmation is queued here: the sender is told "sent" only after the content
    // really reached the review group (see the intake_copy handler).
    if (classification.mediaGroupId) {
      await tx.appendAlbumMessages({
        mediaGroupId: classification.mediaGroupId,
        chatId,
        userId,
        messageIds: [messageId],
        availableAt: new Date(receivedAt.getTime() + INTAKE_QUIET_WINDOW_MS),
      });
      return jobs;
    }

    jobs.push({
      jobType: 'intake_copy',
      dedupeKey: `intake:${updateId}`,
      payload: {
        intakeKey: `msg:${chatId}:${messageId}`,
        userId,
        chatId,
        messageIds: [String(messageId)],
        kind: classification.kind,
      },
      availableAt: receivedAt.toISOString(),
      priority: PRIORITY.intake,
    });
    return jobs;
  }

  if (isGroupChat(chat)) {
    const chatId = normalizeTelegramChatId(chat.id);
    const text = typeof message.text === 'string' ? message.text : null;
    if (!text || !text.startsWith('/')) return jobs;
    const staging = await resolveModerationDestination(tx, env);
    if (!staging || staging.active !== true || String(staging.chatId) !== chatId) return jobs;
    const admin = await tx.getTelegramAdmin(userId);
    if (!admin) return jobs;

    if (publishRequestFromText(text)) {
      const reply = message.reply_to_message;
      if (!reply) return jobs;
      const replyInfo = requireMessage(reply);
      if (reply.from?.is_bot === true) return jobs;
      let classification;
      try {
        classification = classifyMessageContent(reply);
      } catch {
        return jobs;
      }
      if (!classification.supported) {
        jobs.push(notify({
          chatId,
          dedupeKey: `notify:${chatId}:${updateId}`,
          text: 'این نوع پیام برای انتشار مستقیم پشتیبانی نمی‌شود.',
        }));
        return jobs;
      }
      const submission = await tx.insertSubmissionForIntake({
        intakeKey: `group:${updateId}`,
        sourceUserId: normalizePositiveTelegramId(reply.from?.id ?? userId),
        sourceChatId: chatId,
        sourceMessageIds: [String(replyInfo.messageId)],
        stagingChatId: chatId,
        stagingMessageIds: [String(replyInfo.messageId)],
        contentKind: classification.kind,
        mediaGroupId: classification.mediaGroupId,
      });
      if (submission.created) {
        jobs.push({
          jobType: 'moderation_card',
          dedupeKey: `card:${submission.id}`,
          payload: { submissionId: submission.id, requestedBy: userId },
          priority: PRIORITY.card,
        });
      }
      return jobs;
    }

    if (text.startsWith('/delete')) {
      try {
        const link = parseMessageLink(deleteRequestFromText(text));
        const destination = await resolvePublishDestination(tx, env);
        const target = matchLinkToDestination(link, destination);
        jobs.push({
          jobType: 'delete',
          dedupeKey: `delete:${updateId}`,
          payload: {
            chatId: target.chatId,
            messageId: target.messageId,
            requestedBy: userId,
            requestChatId: chatId,
          },
          priority: PRIORITY.delete,
        });
      } catch (error) {
        if (!(error instanceof ApplicationError)) throw error;
        jobs.push(notify({
          chatId,
          dedupeKey: `notify:${chatId}:${updateId}`,
          text: error.code === 'MESSAGE_LINK_TARGET_MISMATCH'
            ? 'این لینک متعلق به مقصد تنظیم‌شده نیست و حذف انجام نشد.'
            : 'لینک پیام معتبر نیست. نمونه: https://t.me/channel/123 یا https://t.me/c/1234567890/123',
        }));
      }
      return jobs;
    }
    return jobs;
  }

  return jobs;
}

async function routeCallback({ tx, callbackQuery, receivedAt, rateLimitSecret, config }) {
  if (!callbackQuery || typeof callbackQuery !== 'object' || Array.isArray(callbackQuery)) return [];
  const callbackId = callbackQuery.id;
  if (typeof callbackId !== 'string' || callbackId.length < 1 || callbackId.length > 256) return [];
  const from = callbackQuery.from;
  if (!from || typeof from !== 'object' || from.is_bot === true) return [];
  const userId = normalizePositiveTelegramId(from.id);
  const jobs = [];

  const allowed = await checkUserRateLimit(tx, {
    identifier: `cb:${userId}`,
    limit: USER_RATE_LIMITS.callbackLimit,
    windowSeconds: USER_RATE_LIMITS.callbackWindowSeconds,
    secret: rateLimitSecret,
    now: receivedAt,
  });
  if (!allowed) {
    jobs.push(safeCallbackAnswer(callbackId, 'کمی دیرتر دوباره تلاش کنید.', true));
    return jobs;
  }

  let parsed;
  try {
    parsed = decodeCallback(callbackQuery.data);
  } catch {
    jobs.push(safeCallbackAnswer(callbackId, 'درخواست نامعتبر است.', true));
    return jobs;
  }

  // Buttons left over from the removed consent/menu flow only get an expiry answer.
  if (parsed.kind === 'expired') {
    jobs.push(safeCallbackAnswer(callbackId, FLOW_TEXTS.expiredButton));
    return jobs;
  }

  const message = callbackQuery.message;
  if (!message || typeof message !== 'object' || !message.chat || typeof message.chat !== 'object') {
    jobs.push(safeCallbackAnswer(callbackId, 'این دکمه منقضی شده است.', true));
    return jobs;
  }
  const chatId = normalizeTelegramChatId(message.chat.id);

  // Decision callbacks must come from the staging moderation group and an allowlisted admin.
  const staging = await resolveModerationDestination(tx, config.env);
  if (!staging || staging.active !== true || String(staging.chatId) !== chatId
      || !isGroupChat(message.chat)) {
    jobs.push(safeCallbackAnswer(callbackId, 'گروه بررسی معتبر نیست.', true));
    return jobs;
  }
  // Either the panel allowlist or a fresh Telegram proof that the presser administers
  // this very review group (fetched before the transaction by resolveGroupAdminAssertion).
  const admin = await tx.getTelegramAdmin(userId)
    ?? groupAdminFromAssertion(config.groupAdmin, { chatId, userId, from });
  if (!admin) {
    jobs.push(safeCallbackAnswer(callbackId, 'شما مجاز به تصمیم‌گیری نیستید.', true));
    return jobs;
  }

  let submission;
  try {
    submission = await tx.getSubmission(parsed.submissionId);
  } catch {
    submission = null;
  }
  if (!submission) {
    jobs.push(safeCallbackAnswer(callbackId, 'پرونده پیدا نشد.', true));
    return jobs;
  }
  if (submission.state !== 'pending_review') {
    jobs.push(safeCallbackAnswer(callbackId, 'برای این پرونده قبلاً تصمیمی گرفته شده است.'));
    return jobs;
  }

  try {
    const decision = await tx.decideSubmissionAndQueue({
      submissionId: submission.id,
      actorTelegramUserId: userId,
      decision: parsed.action === 'approve' ? 'approve' : 'reject',
      expectedVersion: submission.version,
      decidedAt: receivedAt,
    });
    const approved = decision.state === 'approved';
    jobs.push(safeCallbackAnswer(callbackId, approved ? 'تأیید شد؛ در حال ارسال به کانال.' : 'رد شد.'));
    jobs.push({
      jobType: 'card_update',
      dedupeKey: `card:${submission.id}:${decision.version}`,
      payload: {
        submissionId: submission.id,
        decision: approved ? 'approve' : 'reject',
        byLabel: admin.label,
        caseNumber: submission.publicCaseNumber,
      },
      priority: PRIORITY.card,
    });
    jobs.push(notify({
      chatId: submission.sourceUserId,
      dedupeKey: `notify:${submission.sourceUserId}:${decision.version}`,
      text: approved ? FLOW_TEXTS.approved : FLOW_TEXTS.rejected,
    }));
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    if (error.code === 'SUBMISSION_STATE_CONFLICT') {
      jobs.push(safeCallbackAnswer(callbackId, 'این پرونده هم‌زمان تصمیم‌گیری شد.'));
      return jobs;
    }
    throw error;
  }
  return jobs;
}

export const UPDATE_ROUTER_PRIORITIES = PRIORITY;

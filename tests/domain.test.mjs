import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError } from '../src/domain/errors.mjs';
import { extractKnownChatFromUpdate, missingDiscoveryUpdates, normalizeTelegramChatId, normalizeTelegramId, withRequiredDiscoveryUpdates } from '../src/domain/telegram-updates.mjs';
import { validateDestinationSelection } from '../src/domain/destination-policy.mjs';
import { isTelegramWebhookEnabled } from '../src/domain/feature-flags.mjs';
import { decideSubmission } from '../src/domain/moderation.mjs';
import { buildPublishCommand } from '../src/domain/publish-policy.mjs';
import {
  buildForwardCommand,
  chatIdFromPeerKey,
  normalizeOwnerDialog,
  normalizePeerKey,
  peerKeyFromChatId,
} from '../src/domain/forward-policy.mjs';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const actor = Object.freeze({
  id: 'admin-1',
  role: 'superadmin',
  active: true,
  stepUpVerifiedAt: new Date(NOW - 60_000).toISOString(),
});

function assertAppError(fn, code) {
  assert.throws(fn, (error) => error instanceof ApplicationError && error.code === code);
}

test('known-chat discovery accepts channel_post and keeps chat IDs exact strings', () => {
  const known = extractKnownChatFromUpdate({
    update_id: 912,
    channel_post: {
      chat: { id: -1001234567890, type: 'channel', title: 'گفت‌وگوی آزمایشی', username: 'demo_channel' },
    },
  });

  assert.deepEqual(known, {
    chatId: '-1001234567890',
    chatType: 'channel',
    title: 'گفت‌وگوی آزمایشی',
    username: 'demo_channel',
    evidence: 'channel_post',
    botMembership: null,
    updateId: '912',
  });
});

test('my_chat_member records bot membership but chat_member does not assume it', () => {
  const botChange = extractKnownChatFromUpdate({
    update_id: 4,
    my_chat_member: {
      chat: { id: -10022, type: 'supergroup', title: 'Moderation' },
      new_chat_member: { status: 'administrator', can_send_messages: true },
    },
  });
  assert.equal(botChange.botMembership.status, 'administrator');
  assert.equal(botChange.botMembership.isMember, true);

  const otherMemberChange = extractKnownChatFromUpdate({
    update_id: 5,
    chat_member: {
      chat: { id: -10022, type: 'supergroup', title: 'Moderation' },
      new_chat_member: { status: 'left' },
    },
  });
  assert.equal(otherMemberChange.botMembership, null);
});

test('unknown update types and private chats do not become destination choices', () => {
  assert.equal(extractKnownChatFromUpdate({ update_id: 1, message: { chat: { id: 22, type: 'private' } } }), null);
  assert.equal(extractKnownChatFromUpdate({ update_id: 2, poll: { id: 'poll-1' } }), null);
});

test('Telegram IDs reject unsafe numbers and non-canonical strings', () => {
  assert.equal(normalizeTelegramId('-100123'), '-100123');
  assertAppError(() => normalizeTelegramId(Number.MAX_SAFE_INTEGER + 1), 'INVALID_TELEGRAM_UPDATE');
  assertAppError(() => normalizeTelegramId('01'), 'INVALID_TELEGRAM_UPDATE');
  assertAppError(() => normalizeTelegramId('-0'), 'INVALID_TELEGRAM_UPDATE');
  assert.equal(normalizeTelegramChatId(-10012), '-10012');
  assertAppError(() => normalizeTelegramChatId('0'), 'INVALID_TELEGRAM_UPDATE');
});

test('allowed update configuration always includes the required discovery update types', () => {
  assert.deepEqual(
    withRequiredDiscoveryUpdates(['message', 'channel_post', 'message']),
    ['message', 'channel_post', 'my_chat_member', 'chat_member'],
  );
});

test('a live registration reports which discovery update types Telegram will not deliver', () => {
  // Telegram's own default (no stored list) delivers my_chat_member and channel_post.
  for (const absent of [null, undefined, []]) {
    assert.deepEqual(missingDiscoveryUpdates(absent), []);
  }
  // What the panel registered before the discovery types existed: alive, but the bot
  // never learns that it was added to a group.
  assert.deepEqual(
    missingDiscoveryUpdates(['message', 'channel_post', 'callback_query']),
    ['my_chat_member'],
  );
  assert.deepEqual(missingDiscoveryUpdates(['message', 'callback_query']), ['channel_post', 'my_chat_member']);
  assert.deepEqual(
    missingDiscoveryUpdates(withRequiredDiscoveryUpdates(['message', 'callback_query'])),
    [],
  );
  // `chat_member` alone is extra evidence about a chat the bot is already in, not a
  // prerequisite, so a default-shaped list that omits it is not a blocked registration.
  assert.deepEqual(missingDiscoveryUpdates(['message', 'my_chat_member']), ['channel_post']);
  assertAppError(() => missingDiscoveryUpdates('message'), 'INVALID_ALLOWED_UPDATES');
  assertAppError(() => missingDiscoveryUpdates(['message', 7]), 'INVALID_ALLOWED_UPDATES');
});

test('the webhook feature flag has one meaning for the runtime and the panel', () => {
  for (const value of ['true', '1', 'TRUE', ' yes ', 'on']) {
    assert.equal(isTelegramWebhookEnabled({ TELEGRAM_WEBHOOK_ENABLED: value }), true, value);
  }
  for (const value of [undefined, '', '0', 'false', 'no', 'off', 'enabled', ' "true" ']) {
    assert.equal(isTelegramWebhookEnabled({ TELEGRAM_WEBHOOK_ENABLED: value }), false, String(value));
  }
  assert.equal(isTelegramWebhookEnabled({}), false);
  assert.equal(isTelegramWebhookEnabled({ TELEGRAM_WEBHOOK_ENABLED: true }), false);
});

test('destination selection requires a known chat, recent step-up and verified bot rights', () => {
  const result = validateDestinationSelection({
    actor,
    environment: 'staging',
    purpose: 'publish',
    chatId: '-100123',
    knownChat: { chatId: '-100123', chatType: 'channel', active: true, evidence: 'channel_post' },
    verifiedChat: { id: -100123, type: 'channel' },
    botMember: { userId: '12345', status: 'administrator', can_post_messages: true },
    expectedBotUserId: '12345',
    verifiedAt: new Date(NOW - 1_000).toISOString(),
    now: NOW,
  });
  assert.deepEqual(result, {
    environment: 'staging',
    purpose: 'publish',
    chatId: '-100123',
    chatType: 'channel',
    verifiedAt: new Date(NOW).toISOString(),
    changedBy: 'admin-1',
    // A private channel has no username: the MTProto peer is the bare channel id
    // that channels.getSendAs reports (the Bot API "-100" prefix is stripped).
    mtprotoPeerId: '123',
    sendAsVerifiedAt: new Date(NOW).toISOString(),
  });
});

test('publish destinations record the MTProto send-as peer the publisher will require', () => {
  const base = {
    actor,
    environment: 'staging',
    purpose: 'publish',
    chatId: '-1001234567890',
    knownChat: { chatId: '-1001234567890', chatType: 'channel', active: true, evidence: 'channel_post' },
    botMember: { userId: '12345', status: 'administrator', can_post_messages: true },
    expectedBotUserId: '12345',
    verifiedAt: new Date(NOW - 1_000).toISOString(),
    now: NOW,
  };

  // Public channel: the username is stable and is what the send-as candidate
  // list is matched against.
  const withUsername = validateDestinationSelection({
    ...base,
    verifiedChat: { id: -1001234567890, type: 'channel', username: 'Example_Channel' },
  });
  assert.equal(withUsername.mtprotoPeerId, '@Example_Channel');
  assert.equal(withUsername.sendAsVerifiedAt, new Date(NOW).toISOString());

  // A username that cannot be a Telegram handle falls back to the numeric id.
  const oddUsername = validateDestinationSelection({
    ...base,
    verifiedChat: { id: -1001234567890, type: 'channel', username: 'no' },
  });
  assert.equal(oddUsername.mtprotoPeerId, '1234567890');

  // Moderation destinations never publish, so they carry no send-as peer and the
  // table constraint (peer and timestamp set together) stays satisfied. Note the
  // evidence: a group only becomes a known chat through my_chat_member /
  // chat_member, so the webhook must subscribe to those update types.
  const moderation = validateDestinationSelection({
    ...base,
    purpose: 'moderation',
    knownChat: { chatId: '-1001234567890', chatType: 'supergroup', active: true, evidence: 'my_chat_member' },
    verifiedChat: { id: -1001234567890, type: 'supergroup' },
  });
  assert.equal(moderation.mtprotoPeerId, null);
  assert.equal(moderation.sendAsVerifiedAt, null);
});

test('destination selection rejects unknown chats, stale step-up and missing channel rights', () => {
  const base = {
    actor,
    environment: 'staging',
    purpose: 'publish',
    chatId: '-100123',
    knownChat: { chatId: '-100123', chatType: 'channel', active: true, evidence: 'channel_post' },
    verifiedChat: { id: '-100123', type: 'channel' },
    botMember: { userId: '12345', status: 'administrator', can_post_messages: true },
    expectedBotUserId: '12345',
    verifiedAt: new Date(NOW - 1_000).toISOString(),
    now: NOW,
  };
  assertAppError(() => validateDestinationSelection({ ...base, knownChat: null }), 'CHAT_NOT_KNOWN');
  assertAppError(() => validateDestinationSelection({
    ...base,
    actor: { ...actor, stepUpVerifiedAt: new Date(NOW - 6 * 60_000).toISOString() },
  }), 'STEP_UP_REQUIRED');
  assertAppError(() => validateDestinationSelection({
    ...base,
    botMember: { userId: '12345', status: 'administrator', can_post_messages: false },
  }), 'BOT_CANNOT_POST');
  assertAppError(() => validateDestinationSelection({
    ...base,
    verifiedAt: new Date(NOW - 61_000).toISOString(),
  }), 'CHAT_VERIFICATION_STALE');
  assertAppError(() => validateDestinationSelection({
    ...base,
    botMember: { userId: '99999', status: 'administrator', can_post_messages: true },
  }), 'CHAT_VERIFICATION_FAILED');
  assertAppError(() => validateDestinationSelection({
    ...base,
    knownChat: { chatId: '-100123', chatType: 'channel' },
  }), 'CHAT_NOT_KNOWN');
  assertAppError(() => validateDestinationSelection({
    ...base,
    purpose: 'moderation',
    knownChat: { chatId: '-100123', chatType: 'channel', active: true, evidence: 'channel_post' },
  }), 'MODERATION_GROUP_REQUIRED');
});

test('moderation approval is immutable and increments the compare-and-swap version', () => {
  const pending = Object.freeze({ id: 'case-1', state: 'pending_review', version: 7, sourceMessageIds: ['81'] });
  const approved = decideSubmission(pending, { decision: 'approve', actor: { id: 'admin-1', role: 'moderator', active: true }, now: NOW });

  assert.equal(approved.state, 'approved');
  assert.equal(approved.version, 8);
  assert.equal(approved.decidedBy, 'admin-1');
  assert.equal(pending.state, 'pending_review');
  assert.equal(pending.version, 7);
});

test('moderation rejects replayed decisions and unauthorized actors', () => {
  assertAppError(() => decideSubmission({ state: 'approved' }, {
    decision: 'reject', actor: { id: 'admin-1', role: 'admin', active: true },
  }), 'SUBMISSION_NOT_PENDING');
  assertAppError(() => decideSubmission({ state: 'pending_review' }, {
    decision: 'approve', actor: { id: 'user-1', role: 'user', active: true },
  }), 'MODERATOR_FORBIDDEN');
});

test('publish command requires explicit channel identity and a matching Owner session', () => {
  const command = buildPublishCommand({
    submission: { id: 'case-1', state: 'approved', sourceChatId: '-100900', sourceMessageIds: ['51', '52'] },
    destination: { purpose: 'publish', chatType: 'channel', chatId: '-100123', mtprotoPeerId: 'channel-peer-123', environment: 'staging' },
    ownerSession: { status: 'connected', ownerUserId: '555001' },
    expectedOwnerUserId: '555001',
    sendAs: { verified: true, mode: 'channel', peerId: 'channel-peer-123', verifiedAt: new Date(NOW - 1_000).toISOString() },
    now: NOW,
  });
  assert.deepEqual(command, {
    submissionId: 'case-1',
    sourceChatId: '-100900',
    sourceMessageIds: ['51', '52'],
    destinationChatId: '-100123',
    sendAsMode: 'channel',
    sendAsPeerId: 'channel-peer-123',
    environment: 'staging',
  });
});

test('publish command never falls back to the Owner profile or accepts an uncertain identity', () => {
  const input = {
    submission: { id: 'case-1', state: 'approved', sourceChatId: '-100900', sourceMessageIds: ['51'] },
    destination: { purpose: 'publish', chatType: 'channel', chatId: '-100123', mtprotoPeerId: 'channel-peer-123', environment: 'staging' },
    ownerSession: { status: 'connected', ownerUserId: '555001' },
    expectedOwnerUserId: '555001',
    sendAs: { verified: true, mode: 'channel', peerId: 'channel-peer-123', verifiedAt: new Date(NOW - 1_000).toISOString() },
    now: NOW,
  };
  assertAppError(() => buildPublishCommand({ ...input, sendAs: { verified: false, mode: 'channel', peerId: 'channel-peer-123' } }), 'SEND_AS_CHANNEL_REQUIRED');
  assertAppError(() => buildPublishCommand({ ...input, sendAs: { verified: true, mode: 'owner', peerId: 'owner-peer' } }), 'SEND_AS_CHANNEL_REQUIRED');
  assertAppError(() => buildPublishCommand({ ...input, ownerSession: { status: 'connected', ownerUserId: '555002' } }), 'OWNER_ID_MISMATCH');
  assertAppError(() => buildPublishCommand({ ...input, submission: { ...input.submission, sourceMessageIds: [] } }), 'INVALID_SOURCE_MESSAGES');
});

test('intake recognizes common anonymous content and rejects service or paid events', async () => {
  const { classifyMessageContent } = await import('../src/domain/intake.mjs');
  for (const kind of ['photo', 'video', 'animation', 'voice', 'video_note', 'audio', 'sticker', 'document', 'poll', 'contact', 'location', 'venue', 'dice']) {
    assert.equal(classifyMessageContent({ [kind]: {} }).supported, true, kind);
  }
  assert.equal(classifyMessageContent({ text: 'hello' }).kind, 'text');
  assert.equal(classifyMessageContent({ photo: [{}], media_group_id: 'group1' }).mediaGroupId, 'group1');
  assert.equal(classifyMessageContent({ service_message: true }).supported, false);
  assert.equal(classifyMessageContent({ paid_media: {} }).supported, false);
});

test('owner dialogs become panel-safe facts and peer keys map to Bot API chat ids', () => {
  assert.equal(peerKeyFromChatId('-1001234567890'), 'channel:1234567890');
  assert.equal(peerKeyFromChatId('-555001'), 'chat:555001');
  assert.equal(peerKeyFromChatId('777001'), 'user:777001');
  assert.equal(peerKeyFromChatId('not-a-chat'), null);
  assert.equal(chatIdFromPeerKey('channel:1234567890'), '-1001234567890');
  assert.equal(chatIdFromPeerKey('chat:555001'), '-555001');
  assert.equal(chatIdFromPeerKey('self:777001'), '777001');
  assert.equal(normalizePeerKey('channel:0123'), null);
  assert.equal(normalizePeerKey('bot:1'), null);
  assert.equal(normalizePeerKey(' user:777001 '), 'user:777001');

  const saved = normalizeOwnerDialog({
    title: 'Saved',
    entity: { className: 'User', id: 777001, isSelf: true },
  });
  assert.deepEqual(saved, {
    peerKey: 'self:777001', chatId: '777001', chatType: 'self', title: 'Saved', username: null, canSend: true,
  });

  const group = normalizeOwnerDialog({
    title: 'Kir',
    entity: { className: 'Channel', id: 5897088460, megagroup: true, username: 'kir_group' },
  });
  assert.equal(group.peerKey, 'channel:5897088460');
  assert.equal(group.chatId, '-1005897088460');
  assert.equal(group.chatType, 'supergroup');
  assert.equal(group.username, 'kir_group');
  assert.equal(group.canSend, true);

  // A broadcast channel only accepts posts from admins who may post.
  assert.equal(normalizeOwnerDialog({
    title: 'Feed', entity: { className: 'Channel', id: 5, broadcast: true },
  }).canSend, false);
  assert.equal(normalizeOwnerDialog({
    title: 'Feed', entity: { className: 'Channel', id: 5, broadcast: true, adminRights: { postMessages: true } },
  }).canSend, true);
  // A restricted member, a group that bans writing for everyone, and a forbidden peer.
  assert.equal(normalizeOwnerDialog({
    title: 'Muted', entity: { className: 'Channel', id: 6, megagroup: true, bannedRights: { sendMessages: true } },
  }).canSend, false);
  assert.equal(normalizeOwnerDialog({
    title: 'Read only', entity: { className: 'Channel', id: 7, megagroup: true, defaultBannedRights: { sendMessages: true } },
  }).canSend, false);
  assert.equal(normalizeOwnerDialog({
    title: 'Read only', entity: { className: 'Channel', id: 7, megagroup: true, defaultBannedRights: { sendMessages: true }, adminRights: { changeInfo: true } },
  }).canSend, true);
  assert.equal(normalizeOwnerDialog({ entity: { className: 'ChatForbidden', id: 8 } }), null);
  assert.equal(normalizeOwnerDialog({ entity: { className: 'Channel', id: 0 } }), null);
  assert.equal(normalizeOwnerDialog(null), null);
});

test('forward command needs an approved copy, a connected Owner and a real destination', () => {
  const input = {
    submission: {
      id: 'case-1',
      state: 'approved',
      // The bot's private chat is never the source: the anonymous review copy is.
      sourceChatId: '555001',
      sourceMessageIds: ['1'],
      stagingChatId: '-100900',
      stagingMessageIds: ['51', '52'],
    },
    destination: { peerKey: 'channel:123', chatType: 'channel', active: true },
    ownerSession: { status: 'connected', ownerUserId: '555001', hasSession: true },
    expectedOwnerUserId: '555001',
    now: NOW,
  };
  assert.deepEqual(buildForwardCommand(input), {
    submissionId: 'case-1',
    sourceChatId: '-100900',
    sourcePeerKey: 'channel:900',
    sourceMessageIds: ['51', '52'],
    destinationPeerKey: 'channel:123',
    destinationChatId: '-100123',
    ownerUserId: '555001',
  });

  assertAppError(() => buildForwardCommand({ ...input, submission: { ...input.submission, state: 'pending_review' } }), 'SUBMISSION_NOT_APPROVED');
  assertAppError(() => buildForwardCommand({ ...input, submission: { ...input.submission, state: 'published' } }), 'SUBMISSION_NOT_APPROVED');
  // The review group can never be its own destination.
  assertAppError(() => buildForwardCommand({ ...input, destination: { peerKey: 'channel:900', chatType: 'supergroup', active: true } }), 'FORWARD_DESTINATION_IS_SOURCE');
  assertAppError(() => buildForwardCommand({ ...input, destination: { peerKey: 'channel:123', chatType: 'channel', active: false } }), 'FORWARD_DESTINATION_INACTIVE');
  assertAppError(() => buildForwardCommand({ ...input, destination: { peerKey: 'channel:abc', chatType: 'channel', active: true } }), 'FORWARD_DESTINATION_INVALID');
  assertAppError(() => buildForwardCommand({ ...input, destination: { peerKey: 'channel:123', chatType: 'bot', active: true } }), 'FORWARD_DESTINATION_INVALID');
  assertAppError(() => buildForwardCommand({ ...input, ownerSession: { status: 'disconnected', ownerUserId: '555001', hasSession: true } }), 'OWNER_SESSION_NOT_READY');
  assertAppError(() => buildForwardCommand({ ...input, ownerSession: { status: 'connected', ownerUserId: '555001', hasSession: false } }), 'OWNER_SESSION_NOT_READY');
  assertAppError(() => buildForwardCommand({ ...input, ownerSession: { status: 'connected', ownerUserId: '555002', hasSession: true } }), 'OWNER_ID_MISMATCH');
  assertAppError(() => buildForwardCommand({ ...input, expectedOwnerUserId: '555002' }), 'OWNER_ID_MISMATCH');
  assertAppError(() => buildForwardCommand({ ...input, submission: { ...input.submission, stagingMessageIds: [] } }), 'INVALID_SOURCE_MESSAGES');
  assertAppError(() => buildForwardCommand({ ...input, submission: { ...input.submission, stagingMessageIds: ['51', '51'] } }), 'INVALID_SOURCE_MESSAGES');
  assertAppError(() => buildForwardCommand({ ...input, submission: { ...input.submission, stagingChatId: 'x' } }), 'INVALID_FORWARD_SOURCE');
});

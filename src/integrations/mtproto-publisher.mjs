import { createHash } from 'node:crypto';
import { ApplicationError } from '../domain/errors.mjs';
import { buildPublishCommand, PUBLISH_UNCERTAIN } from '../domain/publish-policy.mjs';
import {
  buildForwardCommand,
  FORWARD_UNCERTAIN,
  normalizeOwnerDialog,
} from '../domain/forward-policy.mjs';
import {
  MTPROTO_TIMEOUTS,
  createGramJsClient,
  mtprotoUserId,
  resolveMtprotoCredentials,
  settleWithin,
} from './mtproto-session.mjs';

function publishError(code, status = 502) {
  return new ApplicationError(code, status);
}

function rpcMessage(error) {
  if (!error || typeof error !== 'object') return null;
  if (typeof error.errorMessage === 'string') return error.errorMessage;
  if (typeof error.message === 'string') return error.message.slice(0, 200);
  return null;
}

function mapMtprotoError(error) {
  const message = rpcMessage(error);
  if (message) {
    const flood = /^FLOOD_WAIT_(\d+)$/.exec(message);
    if (flood) return publishError(`FLOOD_WAIT_${flood[1]}`, 429);
    if (['MSG_ID_INVALID', 'PEER_ID_INVALID', 'MSG_ID_EMPTY'].includes(message)) {
      return publishError(PUBLISH_UNCERTAIN, 409);
    }
    if (message.includes('TIMEOUT')) return publishError(PUBLISH_UNCERTAIN, 409);
  }
  if (error instanceof ApplicationError) return error;
  return publishError(PUBLISH_UNCERTAIN, 409);
}

/**
 * Failures raised before anything is sent are definite, not "uncertain": Telegram
 * never saw a forward, so the submission must stay retryable instead of being
 * frozen for manual review. Only the forward call itself may raise PUBLISH_UNCERTAIN.
 */
function mapPreflightError(error) {
  if (error instanceof ApplicationError) return error;
  const mapped = mapMtprotoError(error);
  if (mapped.code === PUBLISH_UNCERTAIN) return publishError('PUBLISH_PREFLIGHT_FAILED', 503);
  return mapped;
}

/**
 * Resolve a Bot API chat id to an MTProto InputPeer. A fresh StringSession has an
 * empty entity cache, so the first attempt goes over the network; if that fails
 * the account's dialogs are loaded once to prime the cache and the lookup is
 * retried before giving up.
 */
async function resolveInputPeer(client, chatId) {
  const numeric = Number(chatId);
  if (!Number.isSafeInteger(numeric)) throw publishError('PUBLISH_PEER_UNRESOLVED', 503);
  if (typeof client.getInputEntity !== 'function') {
    throw publishError('PUBLISH_PEER_UNRESOLVED', 503);
  }
  try {
    return await client.getInputEntity(numeric);
  } catch (error) {
    if (typeof client.getDialogs !== 'function') throw error;
    await client.getDialogs({ limit: 100 });
    return client.getInputEntity(numeric);
  }
}

/**
 * Telegram refusals that prove nothing was forwarded. The destination is resolved from
 * the live dialog list right before the call, so these are configuration problems the
 * Owner can fix (no posting right, protected content in the review group, a peer that
 * is gone) — never an ambiguous result that must be frozen for manual review.
 */
const FORWARD_DEFINITE_ERRORS = new Set([
  'CHAT_WRITE_FORBIDDEN',
  'CHAT_ADMIN_REQUIRED',
  'CHAT_FORBIDDEN',
  'CHAT_RESTRICTED',
  'CHAT_GUEST_SEND_FORBIDDEN',
  'CHANNEL_PRIVATE',
  'CHANNEL_INVALID',
  'FORWARD_MESSAGES_FORBIDDEN',
  'PEER_ID_INVALID',
  'USER_IS_BLOCKED',
  'USER_DEACTIVATED',
  'USER_RESTRICTED',
]);

function mapForwardError(error) {
  if (error instanceof ApplicationError) return error;
  const message = rpcMessage(error);
  if (message) {
    const flood = /^FLOOD_WAIT_(\d+)$/.exec(message);
    if (flood) return publishError(`FLOOD_WAIT_${flood[1]}`, 429);
    if (FORWARD_DEFINITE_ERRORS.has(message)) return publishError('FORWARD_REJECTED', 409);
    if (['MSG_ID_INVALID', 'MSG_ID_EMPTY'].includes(message) || message.includes('TIMEOUT')) {
      return publishError(FORWARD_UNCERTAIN, 409);
    }
  }
  return publishError(FORWARD_UNCERTAIN, 409);
}

/** Nothing has been sent yet, so an unexplained failure stays retryable. */
function mapForwardPreflightError(error) {
  if (error instanceof ApplicationError) return error;
  return publishError('FORWARD_PREFLIGHT_FAILED', 503);
}

function mapDialogError(error) {
  if (error instanceof ApplicationError) return error;
  return publishError('OWNER_DIALOGS_FAILED', 502);
}

/**
 * The dialogs of the logged-in account, one network call per chunk. The bound keeps a
 * silent socket from outliving the request (a serverless function has no other guard).
 */
async function loadDialogs(client, limit) {
  if (typeof client.getDialogs !== 'function') throw publishError('OWNER_DIALOGS_FAILED', 503);
  const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 100;
  const dialogs = await settleWithin(
    Promise.resolve(client.getDialogs({ limit: bounded })),
    MTPROTO_TIMEOUTS.invokeMs * 2,
    'OWNER_DIALOGS_FAILED',
  );
  return Array.isArray(dialogs) ? dialogs : [];
}

/** The InputPeer of a dialog that is already in hand, without a second lookup. */
async function inputPeerOf(client, dialog, chatId) {
  if (dialog?.inputEntity) return dialog.inputEntity;
  if (dialog?.entity && typeof client.getInputEntity === 'function') {
    try {
      return await client.getInputEntity(dialog.entity);
    } catch {
      // Fall through to the numeric resolution below.
    }
  }
  return resolveInputPeer(client, chatId);
}

/**
 * Deterministic Telegram random_id values: stable per (submission, media index)
 * so a retry after an ambiguous result reuses the same ids and Telegram
 * deduplicates the duplicate forward instead of posting twice. The kind keeps the
 * publish and the owner-forward namespaces apart.
 */
function randomIdFor(submissionId, index, kind = 'publish') {
  const digest = createHash('sha256')
    .update(`${kind}:${submissionId}:${index}`)
    .digest('hex');
  const raw = BigInt(`0x${digest.slice(0, 16)}`);
  return raw >= (1n << 63n) ? raw - (1n << 64n) : raw;
}

function absoluteId(value) {
  if (value === null || value === undefined) return null;
  return String(value).replace(/^-/, '');
}

function peerAbsoluteId(peer) {
  if (!peer || typeof peer !== 'object') return null;
  return absoluteId(peer.channelId ?? peer.chatId ?? peer.userId ?? peer.id);
}

function collectMessageIds(result, fallbackCount) {
  const ids = [];
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
      return;
    }
    const className = typeof value.className === 'string' ? value.className : '';
    if (typeof value.id === 'number' && className.startsWith('Message')
        && className !== 'Messages') {
      ids.push(value.id);
    }
    for (const key of ['updates', 'messages', 'message', 'recentMessages', 'newMessages']) {
      if (value[key] !== undefined) walk(value[key]);
    }
  };
  walk(result);
  if (ids.length === 0) return null;
  return [...new Set(ids)].slice(0, fallbackCount);
}

function matchesConfiguredPeer(entity, configuredPeer) {
  if (!entity || typeof entity !== 'object') return false;
  if (configuredPeer.startsWith('@')) {
    const wanted = configuredPeer.slice(1).toLowerCase();
    return typeof entity.username === 'string' && entity.username.toLowerCase() === wanted;
  }
  return peerAbsoluteId(entity) === absoluteId(configuredPeer);
}

/**
 * MTProto publish executor. Contract (fail-closed):
 *  - the destination, owner session, approved state and fresh send-as proof are
 *    re-validated through the shared `buildPublishCommand` guard BEFORE any
 *    forward happens — there is no path that posts as the Owner's profile;
 *  - channels.GetSendAs is called on every publish and must list the configured
 *    `mtprotoPeerId` as an allowed candidate (`send_as=channel`);
 *  - an ambiguous transport result raises PUBLISH_UNCERTAIN (outbox keeps the
 *    job as `uncertain` for human verification), never a silent duplicate.
 */
export function createMtprotoPublisher({
  apiId,
  apiHash,
  sessionLoader,
  clientFactory,
  now = () => new Date(),
} = {}) {
  if (!Number.isSafeInteger(apiId) || apiId < 1) throw new TypeError('apiId is required');
  if (typeof apiHash !== 'string' || apiHash.length < 16) throw new TypeError('apiHash is required');
  if (typeof sessionLoader !== 'function') throw new TypeError('sessionLoader must be a function');
  if (typeof clientFactory !== 'function') throw new TypeError('clientFactory must be a function');

  let clientPromise = null;
  let connectedOwnerUserId = null;

  async function loadClient() {
    const session = await sessionLoader();
    if (!session || session.status !== 'connected' || !session.sessionString) {
      throw publishError('PUBLISH_BLOCKED_OWNER_SESSION', 503);
    }
    if (connectedOwnerUserId && connectedOwnerUserId !== session.ownerUserId) {
      await resetClient();
    }
    if (!clientPromise) {
      connectedOwnerUserId = session.ownerUserId;
      clientPromise = (async () => {
        let client;
        try {
          client = await clientFactory({
            apiId,
            apiHash,
            sessionString: session.sessionString,
          });
        } catch (error) {
          throw error instanceof ApplicationError ? error : publishError('MTProto_CLIENT_UNAVAILABLE', 503);
        }
        try {
          // GramJS invoke() requires an open socket (same as the QR login steps), and
          // connect() resolves `false` — rather than throwing — when it never got one.
          const connected = await settleWithin(
            client.connect?.(), MTPROTO_TIMEOUTS.connectMs, 'MTProto_CONNECT_FAILED',
          );
          if (connected === false || client.connected !== true) {
            throw new ApplicationError('MTProto_CONNECT_FAILED', 502);
          }
        } catch (error) {
          try {
            await client.disconnect?.();
          } catch {
            // Best effort; the socket is already unusable.
          }
          throw error instanceof ApplicationError ? error : publishError('MTProto_CONNECT_FAILED', 502);
        }
        return client;
      })().catch((error) => {
        clientPromise = null;
        connectedOwnerUserId = null;
        throw error;
      });
    }
    return clientPromise;
  }

  async function resetClient() {
    const pending = clientPromise;
    clientPromise = null;
    connectedOwnerUserId = null;
    if (pending) {
      try {
        const client = await pending;
        await client.disconnect?.();
      } catch {
        // Best effort; the next publish builds a fresh connection.
      }
    }
  }

  return Object.freeze({
    async publish({
      submission, destination, ownerSession, expectedOwnerUserId, now: nowArg,
    }) {
      if (!submission || !destination) throw publishError('PUBLISH_BLOCKED_DESTINATION', 503);
      const nowMs = nowArg instanceof Date ? nowArg.getTime() : (nowArg ?? now().getTime());
      const client = await loadClient();
      const { Api } = await import('telegram/tl/index.js');

      let me;
      let destinationPeer;
      let sourcePeer;
      let sendAsEntity;
      let command;
      try {
        // 1) Prove the live session belongs to the expected Owner account.
        me = await client.getMe();
        const meId = mtprotoUserId(me?.id);
        if (!meId || !expectedOwnerUserId || meId !== String(expectedOwnerUserId)) {
          await resetClient();
          throw publishError('PUBLISH_BLOCKED_OWNER_SESSION', 409);
        }

        // 2) Fresh send-as proof for THIS destination, captured right now.
        destinationPeer = await resolveInputPeer(client, destination.chatId);
        const sendAsPeers = await client.invoke(new Api.channels.GetSendAs({
          peer: destinationPeer,
        }));
        const configuredPeer = String(destination.mtprotoPeerId ?? '');
        if (!configuredPeer) throw publishError('SEND_AS_CHANNEL_REQUIRED', 409);
        const candidateList = Array.isArray(sendAsPeers?.peers) ? sendAsPeers.peers : [];
        const chatList = Array.isArray(sendAsPeers?.chats) ? sendAsPeers.chats : [];
        const chatByAbsId = new Map(
          chatList.map((chat) => [peerAbsoluteId(chat), chat]).filter(([key]) => key !== null),
        );
        const match = candidateList.find((entry) => {
          if (entry?.allowed === false) return false;
          const absId = peerAbsoluteId(entry?.peer);
          const entity = chatByAbsId.get(absId) ?? entry?.peer;
          return matchesConfiguredPeer(entity, configuredPeer);
        });
        if (!match) throw publishError('SEND_AS_CHANNEL_REQUIRED', 409);
        const absMatchId = peerAbsoluteId(match.peer);
        sendAsEntity = chatByAbsId.get(absMatchId) ?? match.peer;

        // 3) The shared fail-closed guard re-checks state, destination, owner
        //    session identity and send-as freshness before anything is sent.
        command = buildPublishCommand({
          // Publish the anonymous moderation copy, not the bot's private chat.
          submission: { ...submission, sourceChatId: submission.stagingChatId, sourceMessageIds: submission.stagingMessageIds },
          destination,
          ownerSession,
          expectedOwnerUserId,
          sendAs: {
            verified: true,
            mode: 'channel',
            peerId: configuredPeer,
            verifiedAt: new Date(nowMs).toISOString(),
          },
          now: nowMs,
        });
        sourcePeer = await resolveInputPeer(client, command.sourceChatId);
      } catch (error) {
        throw mapPreflightError(error);
      }
      const meId = String(me.id);

      // 4) Forward as the channel with forward attribution dropped. Stable
      //    random ids make an ambiguous retry idempotent server-side.
      const messageIdsToForward = command.sourceMessageIds.map(Number);
      const randomIds = command.sourceMessageIds.map((_, index) => randomIdFor(submission.id, index));
      let result;
      try {
        result = await client.invoke(new Api.messages.ForwardMessages({
          fromPeer: sourcePeer,
          id: messageIdsToForward,
          randomId: randomIds,
          toPeer: destinationPeer,
          dropAuthor: true,
          sendAs: sendAsEntity,
        }));
      } catch (error) {
        throw mapMtprotoError(error);
      }
      const publishedIds = collectMessageIds(result, messageIdsToForward.length);
      if (!publishedIds || publishedIds.length === 0) {
        throw publishError(PUBLISH_UNCERTAIN, 409);
      }
      return Object.freeze({
        messageIds: publishedIds,
        peerId: command.sendAsPeerId,
        sendAsVerifiedAt: nowMs,
        ownerUserId: meId,
      });
    },

    /**
     * The chats of the logged-in account, for the panel's forward-destination list.
     * Read-only: nothing is sent, no message text or member list leaves this call —
     * only the display facts the panel renders. The Owner identity is re-proved on
     * every call, so a rotated session cannot list another account's dialogs.
     */
    async listDialogs({ expectedOwnerUserId, limit = 200 } = {}) {
      let client;
      try {
        client = await loadClient();
      } catch (error) {
        // A storage or session failure must reach the panel as its own code.
        throw mapDialogError(error);
      }
      let me;
      let dialogs;
      try {
        me = await settleWithin(client.getMe(), MTPROTO_TIMEOUTS.invokeMs, 'OWNER_DIALOGS_FAILED');
        const meId = mtprotoUserId(me?.id);
        if (!meId || !expectedOwnerUserId || meId !== String(expectedOwnerUserId)) {
          await resetClient();
          throw publishError('PUBLISH_BLOCKED_OWNER_SESSION', 409);
        }
        dialogs = await loadDialogs(client, limit);
      } catch (error) {
        throw mapDialogError(error);
      }
      const entries = dialogs.map((dialog) => normalizeOwnerDialog(dialog)).filter((entry) => entry !== null);
      return Object.freeze({ ownerUserId: mtprotoUserId(me.id), dialogs: Object.freeze(entries) });
    },

    /**
     * Forward the anonymous review-group copy to a chat of the logged-in account.
     * Contract (fail-closed):
     *  - the shared `buildForwardCommand` guard re-checks state, source and Owner
     *    session identity BEFORE anything is sent;
     *  - the destination must still be one of the account's dialogs and still be
     *    writable, re-read live on every forward — a stale choice is refused;
     *  - `dropAuthor` hides where the copy came from, so neither the sender nor the
     *    review group is revealed; the message is posted by the Owner account;
     *  - an ambiguous transport result raises FORWARD_UNCERTAIN (the outbox keeps the
     *    job as `uncertain` for human verification), never a silent duplicate.
     */
    async forward({
      submission, destination, ownerSession, expectedOwnerUserId, now: nowArg,
    }) {
      if (!submission || !destination) throw publishError('FORWARD_DESTINATION_INVALID', 503);
      const nowMs = nowArg instanceof Date ? nowArg.getTime() : (nowArg ?? now().getTime());
      let client;
      try {
        client = await loadClient();
      } catch (error) {
        // Nothing has been sent: the failure is definite and the job stays retryable.
        throw mapForwardPreflightError(error);
      }
      const { Api } = await import('telegram/tl/index.js');

      let me;
      let command;
      let sourcePeer;
      let destinationPeer;
      try {
        // 1) Prove the live session belongs to the expected Owner account.
        me = await settleWithin(client.getMe(), MTPROTO_TIMEOUTS.invokeMs, 'FORWARD_PREFLIGHT_FAILED', 503);
        const meId = mtprotoUserId(me?.id);
        if (!meId || !expectedOwnerUserId || meId !== String(expectedOwnerUserId)) {
          await resetClient();
          throw publishError('FORWARD_BLOCKED_OWNER_SESSION', 409);
        }

        // 2) The shared fail-closed guard, before any dialog is read or anything is sent.
        command = buildForwardCommand({
          submission,
          destination,
          ownerSession,
          expectedOwnerUserId,
          now: nowMs,
        });

        // 3) Both peers come from the account's live dialogs. A destination that is no
        //    longer a dialog (left, deleted, never existed) is refused, not guessed.
        const dialogs = await loadDialogs(client, 200);
        const byPeerKey = new Map();
        for (const dialog of dialogs) {
          const entry = normalizeOwnerDialog(dialog);
          if (entry !== null && !byPeerKey.has(entry.peerKey)) byPeerKey.set(entry.peerKey, { dialog, entry });
        }
        const target = byPeerKey.get(command.destinationPeerKey);
        if (!target) throw publishError('FORWARD_DESTINATION_NOT_FOUND', 409);
        if (target.entry.canSend === false) throw publishError('FORWARD_DESTINATION_NOT_SENDABLE', 409);
        destinationPeer = await inputPeerOf(client, target.dialog, command.destinationChatId);
        const source = byPeerKey.get(command.sourcePeerKey);
        sourcePeer = source
          ? await inputPeerOf(client, source.dialog, command.sourceChatId)
          : await resolveInputPeer(client, command.sourceChatId);
      } catch (error) {
        throw mapForwardPreflightError(error);
      }
      const meId = String(me.id);

      // 4) Forward as the Owner account with attribution dropped. Stable random ids
      //    make an ambiguous retry idempotent server-side.
      const messageIdsToForward = command.sourceMessageIds.map(Number);
      const randomIds = command.sourceMessageIds.map(
        (_, index) => randomIdFor(submission.id, index, 'forward'),
      );
      let result;
      try {
        result = await settleWithin(
          client.invoke(new Api.messages.ForwardMessages({
            fromPeer: sourcePeer,
            id: messageIdsToForward,
            randomId: randomIds,
            toPeer: destinationPeer,
            dropAuthor: true,
          })),
          MTPROTO_TIMEOUTS.invokeMs * 2,
          FORWARD_UNCERTAIN,
          409,
        );
      } catch (error) {
        throw mapForwardError(error);
      }
      const forwardedIds = collectMessageIds(result, messageIdsToForward.length);
      if (!forwardedIds || forwardedIds.length === 0) {
        throw publishError(FORWARD_UNCERTAIN, 409);
      }
      return Object.freeze({
        messageIds: forwardedIds,
        peerKey: command.destinationPeerKey,
        destinationChatId: command.destinationChatId,
        ownerUserId: meId,
        forwardedAt: nowMs,
      });
    },

    async logout() {
      if (!clientPromise) return false;
      try {
        const client = await clientPromise;
        const { Api } = await import('telegram/tl/index.js');
        await client.invoke(new Api.auth.LogOut());
      } catch {
        // The local session is being discarded either way.
      }
      await resetClient();
      return true;
    },

    async disconnect() {
      await resetClient();
    },

    get connectedOwnerUserId() {
      return connectedOwnerUserId;
    },
  });
}

// Vercel-only helper: a publisher bound to resolved credentials (env override or
// the published Telegram Desktop default), or null when an override is invalid —
// publish jobs then defer safely instead of guessing.
export function createPublisherFromEnv({ repository, env = process.env, clientFactory } = {}) {
  let credentials;
  try {
    credentials = resolveMtprotoCredentials(env);
  } catch {
    return null;
  }
  if (!credentials) return null;
  if (!repository || typeof repository.transaction !== 'function') return null;
  const { apiId, apiHash } = credentials;
  return createMtprotoPublisher({
    apiId,
    apiHash,
    // loadClient() needs { status, ownerUserId, sessionString }. The Vault accessor
    // returns the bare session string, so the linked owner_sessions row is read in
    // the same transaction and the pair is only returned when it is connected.
    sessionLoader: () => repository.transaction(async (tx) => {
      const session = await tx.getOwnerSession();
      if (!session || session.status !== 'connected') return null;
      const sessionString = await tx.getOwnerVaultSecret();
      if (typeof sessionString !== 'string' || sessionString.length < 1) return null;
      return {
        status: 'connected',
        ownerUserId: session.ownerUserId,
        sessionString,
      };
    }),
    clientFactory: clientFactory
      ?? (({ sessionString }) => createGramJsClient({ apiId, apiHash, sessionString })),
  });
}

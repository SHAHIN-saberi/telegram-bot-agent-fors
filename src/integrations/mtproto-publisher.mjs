import { createHash } from 'node:crypto';
import { ApplicationError } from '../domain/errors.mjs';
import { buildPublishCommand, PUBLISH_UNCERTAIN } from '../domain/publish-policy.mjs';
import { createGramJsClient, resolveMtprotoCredentials } from './mtproto-session.mjs';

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
 * Deterministic Telegram random_id values: stable per (submission, media index)
 * so a retry after an ambiguous result reuses the same ids and Telegram
 * deduplicates the duplicate forward instead of posting twice.
 */
function randomIdFor(submissionId, index) {
  const digest = createHash('sha256')
    .update(`publish:${submissionId}:${index}`)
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
        const client = await clientFactory({
          apiId,
          apiHash,
          sessionString: session.sessionString,
        });
        // GramJS invoke() requires an open socket (same as the QR login steps).
        await client.connect?.();
        return client;
      })().catch((error) => {
        clientPromise = null;
        connectedOwnerUserId = null;
        throw publishError('MTProto_CLIENT_UNAVAILABLE', 503, { cause: error });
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
      if (submission.contentKind !== 'text') {
        throw publishError('PUBLISH_BLOCKED_TEXT_ONLY', 400);
      }
      const nowMs = nowArg instanceof Date ? nowArg.getTime() : (nowArg ?? now().getTime());
      const client = await loadClient();
      const { Api } = await import('telegram/tl/index.js');

      // 1) Prove the live session belongs to the expected Owner account.
      let me;
      try {
        me = await client.getMe();
      } catch (error) {
        throw mapMtprotoError(error);
      }
      const meId = me && typeof me.id === 'number' ? String(me.id) : null;
      if (!meId || !expectedOwnerUserId || meId !== String(expectedOwnerUserId)) {
        await resetClient();
        throw publishError('PUBLISH_BLOCKED_OWNER_SESSION', 409);
      }

      // 2) Fresh send-as proof for THIS destination, captured right now.
      let sendAsPeers;
      try {
        sendAsPeers = await client.invoke(new Api.channels.GetSendAs({
          peer: Number(destination.chatId),
        }));
      } catch (error) {
        throw mapMtprotoError(error);
      }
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
      const sendAsEntity = chatByAbsId.get(absMatchId) ?? match.peer;

      // 3) The shared fail-closed guard re-checks state, destination, owner
      //    session identity and send-as freshness before anything is sent.
      const command = buildPublishCommand({
        submission,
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

      // 4) Forward as the channel with forward attribution dropped. Stable
      //    random ids make an ambiguous retry idempotent server-side.
      const messageIdsToForward = command.sourceMessageIds.map(Number);
      const randomIds = command.sourceMessageIds.map((_, index) => randomIdFor(submission.id, index));
      let result;
      try {
        result = await client.invoke(new Api.messages.ForwardMessages({
          fromPeer: Number(command.sourceChatId),
          id: messageIdsToForward,
          randomId: randomIds,
          toPeer: Number(command.destinationChatId),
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

// Vercel-only helper: a publisher bound to resolved credentials (env override
// or the published Telegram Desktop default), or null when an override is
// invalid — publish jobs then defer safely instead of guessing.
export function createPublisherFromEnv({ repository, env = process.env, clientFactory } = {}) {
  let credentials;
  try {
    credentials = resolveMtprotoCredentials(env);
  } catch {
    return null;
  }
  if (!repository || typeof repository.transaction !== 'function') return null;
  const { apiId, apiHash } = credentials;
  return createMtprotoPublisher({
    apiId,
    apiHash,
    sessionLoader: () => repository.transaction((tx) => tx.getOwnerVaultSecret()),
    clientFactory: clientFactory
      ?? (({ sessionString }) => createGramJsClient({ apiId, apiHash, sessionString })),
  });
}

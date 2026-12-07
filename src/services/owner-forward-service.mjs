import { ApplicationError } from '../domain/errors.mjs';
import { assertRecentDestinationStepUp } from '../domain/destination-policy.mjs';
import { resolveModerationDestination } from '../domain/destination-config.mjs';
import { normalizePeerKey, peerKeyFromChatId } from '../domain/forward-policy.mjs';

const ADMIN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireExecutor(mtproto) {
  if (!mtproto || typeof mtproto.listDialogs !== 'function' || typeof mtproto.forward !== 'function') {
    throw new ApplicationError('OWNER_FORWARD_UNAVAILABLE', 503);
  }
  return mtproto;
}

/**
 * The authenticated session uses adminId; the domain policy expects an actor with an
 * `id`. A caller-supplied legacy `id` is never accepted in its place.
 */
function policyActor(actor) {
  if (actor?.authLevel !== 'full' || typeof actor.adminId !== 'string' || !ADMIN_ID.test(actor.adminId)) {
    throw new ApplicationError('ADMIN_FORBIDDEN', 403);
  }
  return { ...actor, id: actor.adminId };
}

async function loadConnectedOwner(repository) {
  if (!repository || typeof repository.transaction !== 'function') {
    throw new ApplicationError('DESTINATION_STORAGE_UNAVAILABLE', 503);
  }
  const owner = await repository.transaction((tx) => tx.getOwnerSession());
  if (!owner || owner.status !== 'connected' || owner.hasSession === false || !owner.ownerUserId) {
    throw new ApplicationError('OWNER_SESSION_NOT_CONNECTED', 409);
  }
  return owner;
}

/**
 * The chats the logged-in Owner account can forward to, read live from Telegram.
 * The review group is never offered as a target (it is the source of every forward),
 * and the response says whether the account can actually see that group — without it
 * no approved message could ever be forwarded.
 */
export async function listOwnerDialogs({ repository, mtproto, env = {} }) {
  const executor = requireExecutor(mtproto);
  const owner = await loadConnectedOwner(repository);
  const source = await repository.transaction((tx) => resolveModerationDestination(tx, env));
  const sourcePeerKey = source?.chatId ? peerKeyFromChatId(source.chatId) : null;
  const listed = await executor.listDialogs({ expectedOwnerUserId: owner.ownerUserId });
  const dialogs = listed.dialogs.filter((dialog) => dialog.peerKey !== sourcePeerKey);
  return Object.freeze({
    ownerUserId: listed.ownerUserId ?? String(owner.ownerUserId),
    dialogs: Object.freeze(dialogs),
    source: Object.freeze({
      configured: Boolean(source),
      chatId: source?.chatId ?? null,
      title: source?.title ?? null,
      peerKey: sourcePeerKey,
      available: sourcePeerKey !== null
        && listed.dialogs.some((dialog) => dialog.peerKey === sourcePeerKey),
    }),
  });
}

/**
 * Stores the forward destination. The choice is re-read from the account's live dialogs
 * inside this call: a peer key that is not a dialog right now — or one the account may
 * not write to — is refused instead of being stored and failing later on every message.
 */
export async function configureOwnerForwardDestination({
  actor,
  repository,
  mtproto,
  env = {},
  peerKey,
  now = () => new Date(),
}) {
  const verifiedAt = now();
  assertRecentDestinationStepUp(policyActor(actor), verifiedAt);
  const normalized = normalizePeerKey(peerKey);
  if (normalized === null) throw new ApplicationError('FORWARD_DESTINATION_INVALID', 400);

  const listed = await listOwnerDialogs({ repository, mtproto, env });
  const selected = listed.dialogs.find((dialog) => dialog.peerKey === normalized);
  if (!selected) throw new ApplicationError('FORWARD_DESTINATION_NOT_FOUND', 404);
  if (selected.canSend === false) throw new ApplicationError('FORWARD_DESTINATION_NOT_SENDABLE', 409);

  await repository.transaction(async (tx) => {
    await tx.upsertOwnerForwardDestination({
      peerKey: selected.peerKey,
      chatId: selected.chatId,
      chatType: selected.chatType,
      title: selected.title,
      username: selected.username,
      changedBy: actor.adminId,
      verifiedAt,
    });
    await tx.appendAudit({
      actorAdminId: actor.adminId,
      action: 'owner_forward.configure',
      resourceType: 'owner_forward_destination',
      resourceId: selected.peerKey,
      metadata: { chatType: selected.chatType },
    });
  });

  return Object.freeze({
    peerKey: selected.peerKey,
    chatId: selected.chatId,
    chatType: selected.chatType,
    title: selected.title,
    username: selected.username,
    active: true,
    verifiedAt: verifiedAt.toISOString(),
  });
}

export async function clearOwnerForwardDestination({
  actor,
  repository,
  now = () => new Date(),
}) {
  assertRecentDestinationStepUp(policyActor(actor), now());
  if (!repository || typeof repository.transaction !== 'function') {
    throw new ApplicationError('DESTINATION_STORAGE_UNAVAILABLE', 503);
  }
  return repository.transaction(async (tx) => {
    const cleared = await tx.clearOwnerForwardDestination();
    await tx.appendAudit({
      actorAdminId: actor.adminId,
      action: 'owner_forward.clear',
      resourceType: 'owner_forward_destination',
      metadata: { cleared },
    });
    return cleared === true;
  });
}

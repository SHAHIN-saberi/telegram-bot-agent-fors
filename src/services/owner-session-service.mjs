import { ApplicationError } from '../domain/errors.mjs';
import {
  pollQrLogin,
  requestQrLogin,
  resolveMtprotoCredentials,
  revokeOwnerSession,
} from '../integrations/mtproto-session.mjs';

// In-process, serverless-safe Owner MTProto login service using QR scanning
// (account session method): the phone that is already logged in scans the code,
// so no SMS/2FA round trip happens here. Login progress lives in an encrypted
// HTTP cookie owned by the route layer; the authorized session string is
// written straight into the Vault and never returned to any caller.
export function createOwnerSessionService({
  repository,
  env = process.env,
  clientFactory,
  now = () => new Date(),
} = {}) {
  if (!repository || typeof repository.transaction !== 'function') {
    throw new TypeError('repository is required');
  }

  let credentials = null;
  try {
    credentials = resolveMtprotoCredentials(env);
  } catch {
    credentials = null;
  }
  const loginConfigured = credentials !== null;

  function factory() {
    if (!credentials) throw new ApplicationError('MTProto_NOT_CONFIGURED', 503);
    return clientFactory;
  }

  // The repository returns { status, ownerUserId, hasSession, ... } — there is no
  // `connected` boolean. Reading `session.connected` made the panel report every
  // session as disconnected and skipped the Telegram-side revoke on disconnect.
  function isConnected(session) {
    return session?.status === 'connected' && session.hasSession === true;
  }

  function toStatus(session) {
    const connected = isConnected(session);
    return Object.freeze({
      status: connected ? 'connected' : 'disconnected',
      connected,
      ownerUserId: connected ? String(session.ownerUserId) : null,
      connectedAt: connected && session.connectedAt
        ? new Date(session.connectedAt).toISOString() : null,
      loginConfigured,
    });
  }

  return Object.freeze({
    async status() {
      const session = await repository.transaction((tx) => tx.getOwnerSession());
      return toStatus(session);
    },

    // Step 1: mint a QR login token bound to a fresh auth session.
    async startQrLogin() {
      const outcome = await requestQrLogin({
        apiId: credentials?.apiId,
        apiHash: credentials?.apiHash,
        sessionString: '',
        clientFactory: factory(),
      });
      if (outcome.status !== 'qr') {
        // Extremely rare: the export returned an authorization immediately.
        await persistConnected({
          ownerUserId: outcome.ownerUserId,
          sessionString: outcome.sessionString,
        });
        return Object.freeze({
          status: 'connected',
          ownerUserId: outcome.ownerUserId,
          migratedToDc: outcome.migratedToDc ?? null,
        });
      }
      return Object.freeze({
        status: 'qr',
        state: Object.freeze({
          phase: 'qr',
          token: outcome.token,
          expiresAt: outcome.expiresAt,
          sessionString: outcome.sessionString,
        }),
      });
    },

    // Step 2: poll the same auth session until the phone confirms the scan.
    async pollQrLogin(state) {
      if (!state || typeof state.sessionString !== 'string' || state.sessionString.length < 1) {
        throw new ApplicationError('OWNER_LOGIN_EXPIRED', 409);
      }
      const outcome = await pollQrLogin({
        apiId: credentials?.apiId,
        apiHash: credentials?.apiHash,
        sessionString: state.sessionString,
        clientFactory: factory(),
      });
      if (outcome.status === 'connected') {
        await persistConnected({
          ownerUserId: outcome.ownerUserId,
          sessionString: outcome.sessionString,
        });
        return Object.freeze({
          status: 'connected',
          ownerUserId: outcome.ownerUserId,
          // Audit fact only: the account's home DC when the login had to move there.
          migratedToDc: outcome.migratedToDc ?? null,
        });
      }
      return Object.freeze({
        status: 'waiting',
        state: Object.freeze({
          phase: 'qr',
          token: outcome.token,
          expiresAt: outcome.expiresAt,
          sessionString: outcome.sessionString,
        }),
        tokenRotated: outcome.token !== state.token,
      });
    },

    async revokeAndDisconnect() {
      const session = await repository.transaction((tx) => tx.getOwnerSession());
      if (!isConnected(session)) {
        await repository.transaction((tx) =>
          tx.disconnectOwnerSession({ status: 'disconnected', disconnectedAt: now() }));
        return toStatus(null);
      }
      let revoked = false;
      try {
        const sessionString = await repository.transaction((tx) => tx.getOwnerVaultSecret());
        if (sessionString && credentials) {
          revoked = await revokeOwnerSession({
            apiId: credentials.apiId,
            apiHash: credentials.apiHash,
            sessionString,
            clientFactory: clientFactory ?? undefined,
          });
        }
      } catch {
        // Local disconnect must still succeed when Telegram is unreachable.
      }
      await repository.transaction((tx) =>
        tx.disconnectOwnerSession({ status: 'disconnected', disconnectedAt: now() }));
      return Object.freeze({ status: 'disconnected', revoked });
    },
  });

  async function persistConnected({ ownerUserId, sessionString }) {
    const connectedAt = now();
    // One transaction: an orphaned Vault secret must not outlive a failed link.
    await repository.transaction(async (tx) => {
      const vaultSecretId = await tx.createOwnerVaultSecret({
        secret: sessionString,
        description: 'Owner MTProto session',
      });
      await tx.connectOwnerSession({ ownerUserId, vaultSecretId, connectedAt });
    });
  }
}

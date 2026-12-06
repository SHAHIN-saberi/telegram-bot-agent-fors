import { ApplicationError } from '../domain/errors.mjs';
import {
  completeQrLoginWithPassword,
  pollQrLogin,
  requestQrLogin,
  resolveMtprotoCredentials,
  revokeOwnerSession,
} from '../integrations/mtproto-session.mjs';

// In-process, serverless-safe Owner MTProto login service using QR scanning
// (account session method): the phone that is already logged in scans the code, so
// no SMS code is involved. An account with two-step verification is not finished by
// the scan alone — Telegram answers it with SESSION_PASSWORD_NEEDED and the cloud
// password is then checked on the same auth session. Login progress lives in an
// encrypted HTTP cookie owned by the route layer; the authorized session string is
// written straight into the Vault and never returned to any caller, and the password
// is never stored anywhere.
export function createOwnerSessionService({
  repository,
  env = process.env,
  clientFactory,
  srpCheck,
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
      if (outcome.status === 'password_required') {
        // No QR was ever shown, so there is nothing to continue: start over.
        throw new ApplicationError('OWNER_QR_RESTART', 409);
      }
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
      if (outcome.status === 'password_required') {
        // The scan was accepted and the account has two-step verification. The login
        // is finished with the cloud password on this auth session, which after a DC
        // migration is the one created on the account's home DC.
        return Object.freeze({
          status: 'password_required',
          hint: outcome.hint ?? null,
          migratedToDc: outcome.migratedToDc ?? null,
          state: Object.freeze({
            phase: 'qr',
            token: state.token,
            expiresAt: state.expiresAt,
            sessionString: outcome.sessionString,
          }),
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

    // Step 3 (only for an account with two-step verification): Telegram answered the
    // scanned QR with SESSION_PASSWORD_NEEDED. The password is used once for the SRP
    // proof on the same auth session and is never stored, logged or returned.
    async completeQrLoginWithPassword(state, password) {
      if (!state || typeof state.sessionString !== 'string' || state.sessionString.length < 1) {
        throw new ApplicationError('OWNER_LOGIN_EXPIRED', 409);
      }
      const outcome = await completeQrLoginWithPassword({
        apiId: credentials?.apiId,
        apiHash: credentials?.apiHash,
        sessionString: state.sessionString,
        password,
        clientFactory: factory(),
        srpCheck: srpCheck ?? undefined,
      });
      await persistConnected({
        ownerUserId: outcome.ownerUserId,
        sessionString: outcome.sessionString,
      });
      return Object.freeze({
        status: 'connected',
        ownerUserId: outcome.ownerUserId,
        migratedToDc: outcome.migratedToDc ?? null,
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

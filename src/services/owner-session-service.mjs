import { ApplicationError } from '../domain/errors.mjs';
import {
  assertApiCredentials,
  normalizeOwnerPhone,
  revokeOwnerSession,
  startOwnerLogin,
  submitOwnerCode,
  submitOwnerPassword,
} from '../integrations/mtproto-session.mjs';

// In-process, serverless-safe Owner MTProto login service. Login progress
// (phoneCodeHash + the unauthorized auth session) lives in an encrypted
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
    credentials = assertApiCredentials({
      apiId: Number.parseInt(env.TELEGRAM_API_ID, 10),
      apiHash: String(env.TELEGRAM_API_HASH ?? ''),
    });
  } catch {
    credentials = null;
  }
  const loginConfigured = credentials !== null;

  function factory() {
    if (!credentials) throw new ApplicationError('MTProto_NOT_CONFIGURED', 503);
    return clientFactory;
  }

  function toStatus(session) {
    return Object.freeze({
      status: session?.connected === true ? 'connected' : 'disconnected',
      connected: session?.connected === true,
      ownerUserId: session?.connected === true ? String(session.ownerUserId) : null,
      connectedAt: session?.connected === true && session.connectedAt
        ? new Date(session.connectedAt).toISOString() : null,
      loginConfigured,
    });
  }

  return Object.freeze({
    async status() {
      const session = await repository.transaction((tx) => tx.getOwnerSession());
      return toStatus(session);
    },

    // Step 1: request the login code. Returns the state the route must keep
    // in its encrypted cookie until the next step.
    async startLogin({ phone } = {}) {
      const state = await startOwnerLogin({
        apiId: credentials?.apiId,
        apiHash: credentials?.apiHash,
        phone: normalizeOwnerPhone(phone),
        clientFactory: factory(),
      });
      return Object.freeze({ status: 'code_sent', state });
    },

    // Step 2: submit the code. 'connected' persists to Vault immediately;
    // 'password_needed' returns a refreshed state for the cookie.
    async submitCode({ phone, phoneCodeHash, sessionString, code } = {}) {
      const outcome = await submitOwnerCode({
        apiId: credentials?.apiId,
        apiHash: credentials?.apiHash,
        phone,
        phoneCodeHash,
        sessionString,
        code,
        clientFactory: factory(),
      });
      if (outcome.status === 'connected') {
        await persistConnected({ ownerUserId: outcome.ownerUserId, sessionString: outcome.sessionString });
        return Object.freeze({ status: 'connected', ownerUserId: outcome.ownerUserId });
      }
      return Object.freeze({
        status: 'password_needed',
        state: Object.freeze({ phone, phoneCodeHash, sessionString: outcome.sessionString }),
      });
    },

    // Step 3: submit the 2FA password. Persists to Vault and returns only status.
    async submitPassword({ sessionString, password } = {}) {
      const outcome = await submitOwnerPassword({
        apiId: credentials?.apiId,
        apiHash: credentials?.apiHash,
        sessionString,
        password,
        clientFactory: factory(),
      });
      await persistConnected({ ownerUserId: outcome.ownerUserId, sessionString: outcome.sessionString });
      return Object.freeze({ status: 'connected', ownerUserId: outcome.ownerUserId });
    },

    async revokeAndDisconnect() {
      const session = await repository.transaction((tx) => tx.getOwnerSession());
      if (!session || session.connected !== true) {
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

import { ApplicationError } from '../domain/errors.mjs';
import { normalizeOwnerPhone } from '../integrations/mtproto-session.mjs';

const CONTROL_TIMEOUT_MS = 20_000;

function configError(code, status = 503) {
  return new ApplicationError(code, status);
}

/** The session ciphertext lives only in Vault — never in a panel response. */
function sanitizeLoginResult(result) {
  const allowed = ['status', 'delivery', 'ownerUserId'];
  const sanitized = {};
  for (const key of allowed) {
    if (result?.[key] !== undefined) sanitized[key] = result[key];
  }
  return Object.freeze(sanitized);
}

function requireControl(config) {
  const url = config.ownerControlUrl;
  if (!url) throw configError('OWNER_SESSION_CONTROL_DISABLED', 503);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw configError('OWNER_SESSION_CONTROL_DISABLED', 503);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw configError('OWNER_SESSION_CONTROL_DISABLED', 503);
  }
  if (!config.ownerControlSecret) throw configError('OWNER_SESSION_CONTROL_DISABLED', 503);
  return parsed;
}

/**
 * Panel-side relay to the worker that owns the MTProto login client.
 * One-shot inputs (phone/code/password) are forwarded and forgotten; only the
 * resulting session ciphertext is persisted — through the worker, which writes
 * the Vault secret directly. The panel never sees the session string.
 */
export function createOwnerSessionService({ config, repository, fetchImpl = fetch } = {}) {
  if (!config || !repository) throw new TypeError('config and repository are required');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');

  async function control(path, body, { method = 'POST' } = {}) {
    const endpoint = requireControl(config);
    const url = new URL(path, endpoint);
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-worker-control-secret': config.ownerControlSecret,
        },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      });
    } catch (error) {
      throw configError('OWNER_SESSION_CONTROL_UNAVAILABLE', 503, { cause: error });
    }
    if (!response || typeof response.json !== 'function') {
      throw configError('OWNER_SESSION_CONTROL_UNAVAILABLE', 503);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw configError('OWNER_SESSION_CONTROL_UNAVAILABLE', 503);
    }
    if (!response.ok || payload?.ok === false) {
      const code = typeof payload?.error === 'string' ? payload.error : 'OWNER_LOGIN_FAILED';
      const status = Number.isInteger(payload?.status) ? payload.status : 502;
      throw new ApplicationError(code.slice(0, 80), status);
    }
    return payload.result ?? {};
  }

  return Object.freeze({
    async status() {
      const session = await repository.transaction((tx) => tx.getOwnerSession());
      let worker = { status: 'unknown' };
      try {
        worker = await control('/owner-login/status', null, { method: 'GET' });
      } catch (error) {
        if (error instanceof ApplicationError
            && ['OWNER_SESSION_CONTROL_DISABLED', 'OWNER_SESSION_CONTROL_UNAVAILABLE'].includes(error.code)) {
          worker = { status: 'unreachable' };
        } else {
          throw error;
        }
      }
      return Object.freeze({
        status: session.status,
        connected: session.status === 'connected',
        ownerUserId: session.ownerUserId,
        connectedAt: session.connectedAt,
        updatedAt: session.updatedAt,
        workerLogin: worker.status,
      });
    },

    async startLogin({ phone }) {
      const normalizedPhone = normalizeOwnerPhone(phone);
      return sanitizeLoginResult(await control('/owner-login/start', { phone: normalizedPhone }));
    },

    async submitCode({ code }) {
      return sanitizeLoginResult(await control('/owner-login/code', { code }));
    },

    async submitPassword({ password }) {
      return sanitizeLoginResult(await control('/owner-login/password', { password }));
    },

    async cancelLogin() {
      return control('/owner-login/cancel', {});
    },

    async revokeAndDisconnect() {
      let revoked = false;
      try {
        revoked = Boolean((await control('/owner-logout', {})).revoked);
      } catch (error) {
        // Local disconnect must still happen when Telegram is unreachable.
        if (!(error instanceof ApplicationError)) throw error;
      }
      await repository.transaction((tx) => tx.disconnectOwnerSession({
        actorTelegramUserId: null,
        now: new Date().toISOString(),
      }));
      return Object.freeze({ revoked });
    },
  });
}

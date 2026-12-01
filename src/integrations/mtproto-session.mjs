import { ApplicationError } from '../domain/errors.mjs';

const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;
const CODE_PATTERN = /^\d{3,10}(?:-[A-Za-z0-9]{3,10})?$/;
const MAX_PASSWORD_BYTES = 1_024;
const LOGIN_STATE_TTL_MS = 10 * 60 * 1000;

function authError(code, status = 400) {
  return new ApplicationError(code, status);
}

export function normalizeOwnerPhone(value) {
  if (typeof value !== 'string') throw authError('OWNER_PHONE_INVALID');
  const phone = value.replace(/[\s()-]/g, '');
  if (!PHONE_PATTERN.test(phone)) throw authError('OWNER_PHONE_INVALID');
  return phone;
}

export function normalizeOwnerCode(value) {
  if (typeof value !== 'string' || value.length > 32 || !CODE_PATTERN.test(value.trim())) {
    throw authError('OWNER_CODE_INVALID');
  }
  return value.trim();
}

export function normalizeOwnerPassword(value) {
  if (typeof value !== 'string' || value.length < 1
      || Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_BYTES
      || /[\u0000-\u001f\u007f]/.test(value)) {
    throw authError('OWNER_PASSWORD_INVALID');
  }
  return value;
}

function rpcErrorMessage(error) {
  if (!error || typeof error !== 'object') return null;
  if (typeof error.errorMessage === 'string') return error.errorMessage;
  if (typeof error.message === 'string') return error.message.slice(0, 200);
  return null;
}

function mapLoginError(error) {
  const message = rpcErrorMessage(error);
  if (message) {
    const flood = /^FLOOD_WAIT_(\d+)$/.exec(message);
    if (flood) return authError(`FLOOD_WAIT_${flood[1]}`, 429);
    if (['PHONE_CODE_INVALID', 'PHONE_CODE_EXPIRED', 'PHONE_CODE_HASH_INVALID'].includes(message)) {
      return authError('OWNER_CODE_INVALID', 400);
    }
    if (['PHONE_NUMBER_INVALID', 'PHONE_NUMBER_BANNED'].includes(message)) {
      return authError('OWNER_PHONE_INVALID', 400);
    }
    if (message === 'PASSWORD_HASH_INVALID') return authError('OWNER_PASSWORD_INVALID', 400);
    if (message === 'SESSION_PASSWORD_NEEDED') return authError('OWNER_PASSWORD_NEEDED', 403);
  }
  return authError('OWNER_LOGIN_FAILED', 502);
}

/**
 * In-memory Owner login flow. The code and password never touch the database,
 * logs or the panel: the panel only relays one-shot inputs to the worker that
 * owns the MTProto client. `clientFactory` is injectable so the state machine
 * is unit-testable without a network.
 */
export function createOwnerLoginFlow({
  apiId,
  apiHash,
  clientFactory,
  now = () => new Date(),
  ttlMs = LOGIN_STATE_TTL_MS,
} = {}) {
  if (!Number.isSafeInteger(apiId) || apiId < 1 || apiId > 2_000_000_000) {
    throw new TypeError('A registered Telegram api_id is required');
  }
  if (typeof apiHash !== 'string' || !/^[0-9a-f]{32}$/i.test(apiHash)) {
    throw new TypeError('A 32-character Telegram api_hash is required');
  }
  if (typeof clientFactory !== 'function') throw new TypeError('clientFactory must be a function');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 3_600_000) {
    throw new TypeError('ttlMs is outside the allowed range');
  }

  let state = null;

  function freshState(partial) {
    state = Object.freeze({
      startedAt: now().getTime(),
      expiresAt: now().getTime() + ttlMs,
      ...partial,
    });
    return state;
  }

  function requireLiveState(expectations = []) {
    if (!state) throw authError('OWNER_LOGIN_NOT_ACTIVE', 409);
    if (now().getTime() > state.expiresAt) {
      void clearState('expired');
      throw authError('OWNER_LOGIN_EXPIRED', 409);
    }
    for (const expected of expectations) {
      if (state.phase !== expected) throw authError('OWNER_LOGIN_STATE_INVALID', 409);
    }
    return state;
  }

  async function clearState(reason) {
    const previous = state;
    state = null;
    if (previous?.client && typeof previous.client.disconnect === 'function') {
      try {
        await previous.client.disconnect();
      } catch {
        // The login attempt is over; a dead socket must not leak state.
      }
    }
    return reason;
  }

  return Object.freeze({
    async start({ phone }) {
      const normalizedPhone = normalizeOwnerPhone(phone);
      await clearState('restart');
      const client = await clientFactory({ sessionString: '' });
      let codeResult;
      try {
        codeResult = await client.sendCode({ apiId, apiHash }, normalizedPhone);
      } catch (error) {
        await client.disconnect?.().catch(() => {});
        throw mapLoginError(error);
      }
      if (!codeResult || typeof codeResult.phoneCodeHash !== 'string' || !codeResult.phoneCodeHash) {
        await client.disconnect?.().catch(() => {});
        throw authError('OWNER_LOGIN_FAILED', 502);
      }
      const delivery = typeof codeResult.type === 'string' ? codeResult.type : 'unknown';
      freshState({
        phase: 'code_sent',
        phone: normalizedPhone,
        phoneCodeHash: codeResult.phoneCodeHash,
        client,
      });
      return Object.freeze({ status: 'code_sent', delivery });
    },

    async submitCode({ code }) {
      const current = requireLiveState(['code_sent']);
      const normalizedCode = normalizeOwnerCode(code);
      const { Api } = await import('telegram/tl/index.js');
      let user;
      try {
        user = await current.client.invoke(new Api.auth.SignIn({
          phoneNumber: current.phone,
          phoneCodeHash: current.phoneCodeHash,
          phoneCode: normalizedCode,
        }));
      } catch (error) {
        const message = rpcErrorMessage(error);
        if (message === 'SESSION_PASSWORD_NEEDED') {
          freshState({ ...current, phase: 'password_needed' });
          throw authError('OWNER_PASSWORD_NEEDED', 403);
        }
        if (message === 'PHONE_CODE_EXPIRED' || message === 'PHONE_CODE_INVALID') {
          await clearState('invalid_code');
        }
        throw mapLoginError(error);
      }
      const authorized = user?.user ?? user;
      const ownerUserId = authorized && typeof authorized.id === 'number' ? String(authorized.id) : null;
      if (!ownerUserId) {
        await clearState('bad_user');
        throw authError('OWNER_LOGIN_FAILED', 502);
      }
      const sessionString = typeof current.client.session?.save === 'function'
        ? current.client.session.save()
        : null;
      if (typeof sessionString !== 'string' || sessionString.length < 1) {
        await clearState('no_session');
        throw authError('OWNER_LOGIN_FAILED', 502);
      }
      const client = current.client;
      state = null;
      return Object.freeze({ status: 'connected', ownerUserId, sessionString, client });
    },

    async submitPassword({ password }) {
      const current = requireLiveState(['password_needed']);
      const normalizedPassword = normalizeOwnerPassword(password);
      const { Api } = await import('telegram/tl/index.js');
      let user;
      try {
        // GramJS computes SRP and runs auth.checkPassword from this callback.
        user = await current.client.signInWithPassword(
          { apiId, apiHash },
          {
            password: async () => normalizedPassword,
            onError: async (error) => {
              const message = rpcErrorMessage(error);
              if (message === 'PASSWORD_HASH_INVALID') throw authError('OWNER_PASSWORD_INVALID', 400);
              throw mapLoginError(error);
            },
          },
        );
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw mapLoginError(error);
      } finally {
        // Best effort: drop the local reference to the password.
        normalizedPassword.replace(/./g, ' ');
      }
      const ownerUserId = user && typeof user.id === 'number' ? String(user.id) : null;
      if (!ownerUserId) {
        await clearState('bad_user');
        throw authError('OWNER_LOGIN_FAILED', 502);
      }
      const sessionString = typeof current.client.session?.save === 'function'
        ? current.client.session.save()
        : null;
      if (typeof sessionString !== 'string' || sessionString.length < 1) {
        await clearState('no_session');
        throw authError('OWNER_LOGIN_FAILED', 502);
      }
      const client = current.client;
      state = null;
      return Object.freeze({ status: 'connected', ownerUserId, sessionString, client });
    },

    async cancel() {
      return clearState('cancelled');
    },

    status() {
      if (!state) return Object.freeze({ status: 'idle' });
      if (now().getTime() > state.expiresAt) return Object.freeze({ status: 'expired' });
      return Object.freeze({ status: state.phase });
    },
  });
}

/** Load GramJS lazily so panel-only processes never pay for it. */
export async function loadGramJs() {
  const [{ TelegramClient }, { StringSession }, { Api }] = await Promise.all([
    import('telegram'),
    import('telegram/sessions/index.js'),
    import('telegram/tl/index.js'),
  ]);
  if (typeof TelegramClient !== 'function' || typeof StringSession !== 'function' || !Api) {
    throw new ApplicationError('MTProto_CLIENT_UNAVAILABLE', 503);
  }
  return Object.freeze({ TelegramClient, StringSession, Api });
}

export async function createGramJsClient({ apiId, apiHash, sessionString = '' }) {
  const { TelegramClient, StringSession } = await loadGramJs();
  const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 3,
    useWSS: true,
    autoReconnect: false,
  });
  if (!client.session) throw new ApplicationError('MTProto_CLIENT_UNAVAILABLE', 503);
  return client;
}

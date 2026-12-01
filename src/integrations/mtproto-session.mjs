import { ApplicationError } from '../domain/errors.mjs';

const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;
const CODE_PATTERN = /^\d{3,10}(?:-[A-Za-z0-9]{3,10})?$/;
const MAX_PASSWORD_BYTES = 1_024;
export const OWNER_LOGIN_STATE_TTL_MS = 10 * 60 * 1000;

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

export function assertApiCredentials({ apiId, apiHash } = {}) {
  if (!Number.isSafeInteger(apiId) || apiId < 1 || apiId > 2_000_000_000) {
    throw new TypeError('A registered Telegram api_id is required');
  }
  if (typeof apiHash !== 'string' || !/^[0-9a-f]{32}$/i.test(apiHash)) {
    throw new TypeError('A 32-character Telegram api_hash is required');
  }
  return Object.freeze({ apiId, apiHash });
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

function defaultClientFactory(credentials) {
  return async ({ sessionString = '' } = {}) => createGramJsClient({ ...credentials, sessionString });
}

async function disconnectQuietly(client) {
  try {
    if (client && typeof client.disconnect === 'function') await client.disconnect();
  } catch {
    // Best effort: a dead socket must never mask the real outcome.
  }
}

function savedSessionString(client) {
  const sessionString = typeof client?.session?.save === 'function' ? client.session.save() : null;
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_FAILED', 502);
  }
  return sessionString;
}

/**
 * Serverless owner-login steps. Each step is a fresh GramJS client; the caller
 * persists the returned state (encrypted HTTP cookie) between steps. The final
 * session string never leaves the service layer that calls these functions.
 */
export async function startOwnerLogin({ apiId, apiHash, phone, clientFactory } = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  const normalizedPhone = normalizeOwnerPhone(phone);
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await factory({ sessionString: '' });
  try {
    const { Api } = await import('telegram/tl/index.js');
    const result = await client.invoke(new Api.auth.SendCode({
      phoneNumber: normalizedPhone,
      apiId: credentials.apiId,
      apiHash: credentials.apiHash,
      settings: new Api.CodeSettings({
        // Never expose flash-call/push payloads to the panel: SMS only.
        settings: [],
      }),
    }));
    if (!result || typeof result.phone_code_hash !== 'string' || !result.phone_code_hash) {
      throw authError('OWNER_LOGIN_FAILED', 502);
    }
    return Object.freeze({
      phone: normalizedPhone,
      phoneCodeHash: result.phone_code_hash,
      sessionString: savedSessionString(client),
    });
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw mapLoginError(error);
  } finally {
    await disconnectQuietly(client);
  }
}

// Returns { status: 'connected', ownerUserId, sessionString } or
// { status: 'password_needed', sessionString } — never throws for the
// expected 2FA branch so the route can persist the next step.
export async function submitOwnerCode({
  apiId, apiHash, phone, phoneCodeHash, sessionString, code, clientFactory,
} = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  if (typeof phone !== 'string' || !PHONE_PATTERN.test(phone)) throw authError('OWNER_PHONE_INVALID');
  if (typeof phoneCodeHash !== 'string' || phoneCodeHash.length < 1 || phoneCodeHash.length > 256) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  const normalizedCode = normalizeOwnerCode(code);
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await factory({ sessionString });
  try {
    const { Api } = await import('telegram/tl/index.js');
    let user;
    try {
      user = await client.invoke(new Api.auth.SignIn({
        phoneNumber: phone,
        phoneCodeHash,
        phoneCode: normalizedCode,
      }));
    } catch (error) {
      const message = rpcErrorMessage(error);
      if (message === 'SESSION_PASSWORD_NEEDED') {
        return Object.freeze({ status: 'password_needed', sessionString: savedSessionString(client) });
      }
      throw mapLoginError(error);
    }
    const authorized = user?.user ?? user;
    const ownerUserId = authorized && typeof authorized.id === 'number' ? String(authorized.id) : null;
    if (!ownerUserId) throw authError('OWNER_LOGIN_FAILED', 502);
    return Object.freeze({
      status: 'connected',
      ownerUserId,
      sessionString: savedSessionString(client),
    });
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw mapLoginError(error);
  } finally {
    await disconnectQuietly(client);
  }
}

export async function submitOwnerPassword({
  apiId, apiHash, sessionString, password, clientFactory,
} = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  const normalizedPassword = normalizeOwnerPassword(password);
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await factory({ sessionString });
  try {
    let user;
    try {
      // GramJS computes SRP and runs auth.checkPassword from this callback.
      user = await client.signInWithPassword(
        { apiId: credentials.apiId, apiHash: credentials.apiHash },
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
    if (!ownerUserId) throw authError('OWNER_LOGIN_FAILED', 502);
    return Object.freeze({
      status: 'connected',
      ownerUserId,
      sessionString: savedSessionString(client),
    });
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw mapLoginError(error);
  } finally {
    await disconnectQuietly(client);
  }
}

// Best-effort invalidation of the MTProto session on Telegram's side.
export async function revokeOwnerSession({ apiId, apiHash, sessionString, clientFactory } = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  if (typeof sessionString !== 'string' || sessionString.length < 1) return false;
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await factory({ sessionString });
  try {
    const { Api } = await import('telegram/tl/index.js');
    await client.invoke(new Api.auth.LogOut({}));
    return true;
  } catch {
    return false;
  } finally {
    await disconnectQuietly(client);
  }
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

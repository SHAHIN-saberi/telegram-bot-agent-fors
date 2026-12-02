import { ApplicationError } from '../domain/errors.mjs';

export const OWNER_LOGIN_STATE_TTL_MS = 10 * 60 * 1000;

function authError(code, status = 400) {
  return new ApplicationError(code, status);
}

// Telegram Desktop's publicly published api pair (client source, not a secret).
// Used only as a default so the owner never has to register an application at
// my.telegram.org; TELEGRAM_API_ID/TELEGRAM_API_HASH in the environment override it.
const DESKTOP_API_ID = 2040;
const DESKTOP_API_HASH = 'b18441a1ff607e10a989891a570bbf15';

export function resolveMtprotoCredentials(env = process.env) {
  const rawId = env.TELEGRAM_API_ID;
  const rawHash = env.TELEGRAM_API_HASH;
  const hasOverride = rawId !== undefined && rawId !== ''
    || rawHash !== undefined && rawHash !== '';
  if (!hasOverride) {
    return Object.freeze({ apiId: DESKTOP_API_ID, apiHash: DESKTOP_API_HASH, source: 'desktop_default' });
  }
  const apiId = Number.parseInt(String(rawId ?? ''), 10);
  const apiHash = String(rawHash ?? '');
  if (!Number.isSafeInteger(apiId) || apiId < 1 || apiId > 2_000_000_000
      || !/^[0-9a-f]{32}$/i.test(apiHash)) {
    throw new TypeError('TELEGRAM_API_ID/TELEGRAM_API_HASH override is present but invalid');
  }
  return Object.freeze({ apiId, apiHash, source: 'env' });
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

/**
 * Structural facts only — never messages, hosts, tokens or session data — so the
 * function log can show *which phase* failed without ever leaking a credential.
 */
function logSafeFailure(event, phase, error) {
  try {
    const rpc = rpcErrorMessage(error);
    console.error(JSON.stringify({
      event,
      phase,
      name: typeof error?.name === 'string' ? error.name.slice(0, 64) : 'Error',
      code: typeof error?.code === 'string' || typeof error?.code === 'number'
        ? String(error.code).slice(0, 64) : null,
      rpc: rpc && /^[A-Z0-9_]{1,64}$/.test(rpc) ? rpc : null,
    }));
  } catch {
    // Logging must never change the outcome.
  }
}

/**
 * Map a failure to a code that identifies the phase. The previous single
 * OWNER_QR_FAILED bucket made a socket failure, a missing client module and an
 * RPC rejection indistinguishable in the panel and in the logs.
 */
function mapPhaseError(error, phase) {
  if (error instanceof ApplicationError) return error;
  const message = rpcErrorMessage(error);
  if (message) {
    const flood = /^FLOOD_WAIT_(\d+)$/.exec(message);
    if (flood) return authError(`FLOOD_WAIT_${flood[1]}`, 429);
    if (['API_ID_INVALID', 'API_HASH_INVALID'].includes(message)) {
      return authError('MTProto_API_CREDENTIALS_INVALID', 503);
    }
  }
  if (phase === 'client') return authError('MTProto_CLIENT_UNAVAILABLE', 503);
  if (phase === 'connect') return authError('MTProto_CONNECT_FAILED', 502);
  if (phase === 'invoke') return authError('MTProto_RPC_FAILED', 502);
  return authError('OWNER_QR_FAILED', 502);
}

function defaultClientFactory(credentials) {
  return async ({ sessionString = '', useWss = true } = {}) => createGramJsClient({
    ...credentials,
    sessionString,
    useWss,
  });
}

async function disconnectQuietly(client) {
  try {
    if (client && typeof client.disconnect === 'function') await client.disconnect();
  } catch {
    // Best effort: a dead socket must never mask the real outcome.
  }
}

/**
 * Build a fresh client and open its socket. GramJS invoke() throws
 * "Cannot send requests while disconnected" without connect(), and a serverless
 * egress path can reject the WebSocket transport, so the default is WSS with one
 * automatic retry over plain TCP. `transport` pins a single transport when set.
 */
async function createAndConnect({ factory, sessionString, transport = 'auto' }) {
  const useWssAttempts = transport === 'tcp' ? [false] : transport === 'wss' ? [true] : [true, false];
  let lastError = null;
  for (const useWss of useWssAttempts) {
    let client;
    try {
      client = await factory({ sessionString, useWss });
    } catch (error) {
      logSafeFailure('owner_qr_client_failed', 'client', error);
      throw mapPhaseError(error, 'client');
    }
    try {
      await client.connect?.();
      return client;
    } catch (error) {
      lastError = error;
      logSafeFailure('owner_qr_connect_failed', useWss ? 'wss' : 'tcp', error);
      await disconnectQuietly(client);
    }
  }
  throw mapPhaseError(lastError, 'connect');
}

function savedSessionString(client) {
  const sessionString = typeof client?.session?.save === 'function' ? client.session.save() : null;
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_QR_FAILED', 502);
  }
  return sessionString;
}

function qrTokenString(token) {
  if (Buffer.isBuffer(token)) return token.toString('base64url');
  if (typeof token === 'string' && token.length > 0) {
    return Buffer.from(token, 'base64url').toString('base64url');
  }
  return null;
}

export function qrLoginUrl(token) {
  // Already base64url-normalized by requestQrLogin/pollQrLogin.
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw authError('OWNER_QR_FAILED', 502);
  }
  return `tg://login?token=${token}`;
}

async function loadApi() {
  try {
    const { Api } = await import('telegram/tl/index.js');
    if (!Api) throw new Error('telegram/tl did not expose Api');
    return Api;
  } catch (error) {
    logSafeFailure('owner_qr_client_failed', 'client', error);
    throw mapPhaseError(error, 'client');
  }
}

async function exportLoginToken(client, credentials) {
  const Api = await loadApi();
  try {
    return await client.invoke(new Api.auth.ExportLoginToken({
      apiId: credentials.apiId,
      apiHash: credentials.apiHash,
      exceptIds: [],
    }));
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    logSafeFailure('owner_qr_invoke_failed', 'invoke', error);
    throw mapPhaseError(error, 'invoke');
  }
}

/**
 * Serverless QR login steps. Each step is a fresh GramJS client bound to the
 * same StringSession (auth-key continuity), so the phone's scan always lands on
 * the session the caller keeps in its encrypted cookie. The authorized session
 * string never leaves the service layer that calls these functions.
 *
 * Mirrors GramJS signInUserWithQrCode, but without the blocking loop:
 * one export per invocation; the panel refreshes the QR whenever the token
 * rotates and polls until auth.loginTokenSuccess arrives.
 */
export async function requestQrLogin({
  apiId, apiHash, sessionString = '', clientFactory, transport = 'auto',
} = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await createAndConnect({ factory, sessionString, transport });
  try {
    const result = await exportLoginToken(client, credentials);
    return interpretExportResult(result, client);
  } finally {
    await disconnectQuietly(client);
  }
}

// Polls the same auth session. Returns:
//   { status: 'qr', token, expiresAt, sessionString }  — not scanned yet (token may rotate)
//   { status: 'connected', ownerUserId, sessionString } — scan confirmed
export async function pollQrLogin({
  apiId, apiHash, sessionString, clientFactory, transport = 'auto',
} = {}) {
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  const credentials = assertApiCredentials({ apiId, apiHash });
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await createAndConnect({ factory, sessionString, transport });
  try {
    const result = await exportLoginToken(client, credentials);
    return interpretExportResult(result, client);
  } finally {
    await disconnectQuietly(client);
  }
}

// GramJS TL long values are big-integer objects, not JavaScript numbers.
export function mtprotoUserId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) return null;
  let text;
  try { text = String(value); } catch { return null; }
  if (!/^[1-9]\d{0,18}$/.test(text) || BigInt(text) > 9223372036854775807n) return null;
  return text;
}

async function interpretExportResult(result, client) {
  const { Api } = await import('telegram/tl/index.js');
  const className = result?.className;

  if (className === 'auth.LoginTokenSuccess'
      && result.authorization?.className === 'auth.Authorization') {
    const user = result.authorization.user;
    const ownerUserId = mtprotoUserId(user?.id);
    if (!ownerUserId) throw authError('OWNER_QR_FAILED', 502);
    return Object.freeze({
      status: 'connected',
      ownerUserId,
      sessionString: savedSessionString(client),
    });
  }

  if (className === 'auth.LoginTokenMigrateTo') {
    // Account home DC differs from the connected one: move and import there,
    // exactly like GramJS signInUserWithQrCode does.
    const dcId = result.dcId;
    const migrateToken = result.token;
    try {
      if (typeof client._switchDC === 'function') await client._switchDC(dcId);
      const imported = await client.invoke(new Api.auth.ImportLoginToken({ token: migrateToken }));
      return interpretExportResult(imported, client);
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      logSafeFailure('owner_qr_invoke_failed', 'invoke', error);
      throw mapPhaseError(error, 'invoke');
    }
  }

  if (className === 'auth.LoginToken') {
    const token = qrTokenString(result.token);
    if (!token) throw authError('OWNER_QR_FAILED', 502);
    const expiresAt = Number.isFinite(result.expires) ? result.expires * 1000 : Date.now() + 30_000;
    return Object.freeze({
      status: 'qr',
      token,
      expiresAt,
      sessionString: savedSessionString(client),
    });
  }

  throw authError('OWNER_QR_FAILED', 502);
}

// Best-effort invalidation of the MTProto session on Telegram's side.
export async function revokeOwnerSession({ apiId, apiHash, sessionString, clientFactory } = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  if (typeof sessionString !== 'string' || sessionString.length < 1) return false;
  const factory = clientFactory ?? defaultClientFactory(credentials);
  let client;
  try {
    client = await factory({ sessionString });
  } catch {
    return false;
  }
  try {
    // LogOut is an RPC like any other: it needs an open socket first.
    await client.connect?.();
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

export async function createGramJsClient({ apiId, apiHash, sessionString = '', useWss = true }) {
  const { TelegramClient, StringSession } = await loadGramJs();
  const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 3,
    useWSS: useWss,
    autoReconnect: false,
  });
  if (!client.session) throw new ApplicationError('MTProto_CLIENT_UNAVAILABLE', 503);
  return client;
}

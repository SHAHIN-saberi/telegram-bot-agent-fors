import { ApplicationError } from '../domain/errors.mjs';

export const OWNER_LOGIN_STATE_TTL_MS = 10 * 60 * 1000;

function authError(code, status = 400) {
  return new ApplicationError(code, status);
}

// Telegram Desktop's publicly published api pair (client source, not a secret).
// The owner asked for QR/account-session login that works without registering an
// application at my.telegram.org, so this is the default; TELEGRAM_API_ID and
// TELEGRAM_API_HASH in the environment override it. The hash must stay exactly
// the value tdesktop ships: a different 32-hex string is a different app and
// Telegram answers API_ID_INVALID, which is what kept the QR login from starting.
// Do not add tdesktop's 17349 pair as a fallback: its own source calls it
// "TEST ONLY" and "very limited by the Telegram API server".
const DESKTOP_API_ID = 2040;
const DESKTOP_API_HASH = 'b18441a1ff607e10a989891a5462e627';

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

// Telegram error names that mean "this login session cannot continue; mint a new
// QR". AUTH_RESTART is the documented one for auth.exportLoginToken. The auth-key
// names show up when the same key was used from two places at once (two overlapping
// polls) or was dropped: every later export on that session fails the same way, so
// retrying is pointless and the panel must start over.
const RESTART_RPC_ERRORS = new Set([
  'AUTH_RESTART',
  'AUTH_KEY_DUPLICATED',
  'AUTH_KEY_UNREGISTERED',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
]);

/** Keep the Telegram error name on the mapped error for the audit trail. */
function withRpc(mapped, message) {
  if (message && /^[A-Z0-9_]{1,64}$/.test(message)) mapped.rpc = message;
  return mapped;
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
    if (flood) return withRpc(authError(`FLOOD_WAIT_${flood[1]}`, 429), message);
    if (['API_ID_INVALID', 'API_HASH_INVALID'].includes(message)) {
      return withRpc(authError('MTProto_API_CREDENTIALS_INVALID', 503), message);
    }
    // "This API id was published somewhere, you can't use it now": Telegram refused
    // the public default, and only an unpublished pair can replace it.
    if (message === 'API_ID_PUBLISHED_FLOOD') {
      return withRpc(authError('MTProto_API_ID_PUBLISHED', 503), message);
    }
    if (RESTART_RPC_ERRORS.has(message)) {
      return withRpc(authError('OWNER_QR_RESTART', 409), message);
    }
  }
  if (phase === 'client') return withRpc(authError('MTProto_CLIENT_UNAVAILABLE', 503), message);
  if (phase === 'connect') return withRpc(authError('MTProto_CONNECT_FAILED', 502), message);
  if (phase === 'invoke') return withRpc(authError('MTProto_RPC_FAILED', 502), message);
  return withRpc(authError('OWNER_QR_FAILED', 502), message);
}

function defaultClientFactory(credentials) {
  return async ({ sessionString = '', useWss = true } = {}) => createGramJsClient({
    ...credentials,
    sessionString,
    useWss,
  });
}

// A serverless invocation must answer in seconds, so every socket step is bounded.
// GramJS has no usable connect timeout of its own and a request sent on a sender
// whose loops never started never settles.
export const MTPROTO_TIMEOUTS = Object.freeze({
  connectMs: 8_000,
  invokeMs: 8_000,
  disconnectMs: 2_000,
});

/**
 * Await `promise` for at most `ms`. On timeout reject with `code`; the abandoned
 * promise keeps a handler so a late rejection cannot crash the process.
 */
export async function settleWithin(promise, ms, code, status = 502) {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  let timer = null;
  try {
    return await Promise.race([
      guarded,
      new Promise((_, reject) => {
        // Not unref'd: the timer is the only thing that can end a step whose
        // socket promise never settles, so it must keep the loop alive.
        timer = setTimeout(() => reject(authError(code, status)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function disconnectQuietly(client, timeouts = MTPROTO_TIMEOUTS) {
  try {
    if (client && typeof client.disconnect === 'function') {
      await settleWithin(client.disconnect(), timeouts.disconnectMs, 'MTProto_DISCONNECT_TIMEOUT');
    }
  } catch {
    // Best effort: a dead socket must never mask the real outcome, and a socket
    // that refuses to close must never hold the request open.
  }
}

/**
 * Build a fresh client and open its socket. GramJS needs connect() before
 * invoke(), but `connect()` resolves with `false` (instead of throwing) once every
 * transport attempt failed, and invoke() on such a client hangs forever. Both the
 * return value and `client.connected` are therefore checked, and the step is
 * bounded. A serverless egress path can reject one port, so the default is 443
 * first with one automatic retry on port 80. `transport` pins a single one.
 */
async function createAndConnect({ factory, sessionString, transport = 'auto', timeouts = MTPROTO_TIMEOUTS }) {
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
      const connected = await settleWithin(
        client.connect?.(), timeouts.connectMs, 'MTProto_CONNECT_FAILED',
      );
      if (connected === false || client.connected !== true) {
        throw authError('MTProto_CONNECT_FAILED', 502);
      }
      return client;
    } catch (error) {
      lastError = error;
      // On Node, GramJS' "WSS" switch only moves the same TCP transport to port 443.
      logSafeFailure('owner_qr_connect_failed', useWss ? 'port443' : 'port80', error);
      await disconnectQuietly(client, timeouts);
    }
  }
  throw mapPhaseError(lastError, 'connect');
}

function savedSessionString(client) {
  let sessionString = null;
  try {
    sessionString = typeof client?.session?.save === 'function' ? client.session.save() : null;
  } catch (error) {
    logSafeFailure('owner_qr_session_failed', 'session', error);
    throw authError('OWNER_QR_FAILED', 502);
  }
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

async function exportLoginToken(client, credentials, timeouts = MTPROTO_TIMEOUTS) {
  const Api = await loadApi();
  try {
    return await settleWithin(
      client.invoke(new Api.auth.ExportLoginToken({
        apiId: credentials.apiId,
        apiHash: credentials.apiHash,
        exceptIds: [],
      })),
      timeouts.invokeMs,
      'MTProto_RPC_FAILED',
    );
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
  apiId, apiHash, sessionString = '', clientFactory, transport = 'auto', timeouts = MTPROTO_TIMEOUTS,
} = {}) {
  const credentials = assertApiCredentials({ apiId, apiHash });
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await createAndConnect({ factory, sessionString, transport, timeouts });
  try {
    const result = await exportLoginToken(client, credentials, timeouts);
    return await interpretExportResult(result, client, timeouts);
  } finally {
    await disconnectQuietly(client, timeouts);
  }
}

// Polls the same auth session. Returns:
//   { status: 'qr', token, expiresAt, sessionString }  — not scanned yet (token may rotate)
//   { status: 'connected', ownerUserId, sessionString } — scan confirmed
export async function pollQrLogin({
  apiId, apiHash, sessionString, clientFactory, transport = 'auto', timeouts = MTPROTO_TIMEOUTS,
} = {}) {
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  const credentials = assertApiCredentials({ apiId, apiHash });
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const client = await createAndConnect({ factory, sessionString, transport, timeouts });
  try {
    const result = await exportLoginToken(client, credentials, timeouts);
    return await interpretExportResult(result, client, timeouts);
  } finally {
    await disconnectQuietly(client, timeouts);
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

async function interpretExportResult(result, client, timeouts = MTPROTO_TIMEOUTS) {
  const Api = await loadApi();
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
      if (typeof client._switchDC === 'function') {
        await settleWithin(client._switchDC(dcId), timeouts.connectMs, 'MTProto_CONNECT_FAILED');
      }
      const imported = await settleWithin(
        client.invoke(new Api.auth.ImportLoginToken({ token: migrateToken })),
        timeouts.invokeMs,
        'MTProto_RPC_FAILED',
      );
      return interpretExportResult(imported, client, timeouts);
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
    await settleWithin(client.connect?.(), MTPROTO_TIMEOUTS.connectMs, 'MTProto_CONNECT_FAILED');
    const Api = await loadApi();
    await settleWithin(
      client.invoke(new Api.auth.LogOut({})),
      MTPROTO_TIMEOUTS.invokeMs,
      'MTProto_RPC_FAILED',
    );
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
  // One attempt per transport: the caller bounds the whole step and retries on the
  // other port. GramJS' own retries (default: unlimited) would outlive the request.
  const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 1,
    retryDelay: 0,
    useWSS: useWss,
    autoReconnect: false,
  });
  if (!client.session) throw new ApplicationError('MTProto_CLIENT_UNAVAILABLE', 503);
  return client;
}

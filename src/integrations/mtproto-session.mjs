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

// A scanned QR on an account with two-step verification is NOT answered with
// auth.loginTokenSuccess: Telegram raises this RPC error instead, and the login is
// finished on the same auth session with account.getPassword + auth.checkPassword.
// GramJS' own signInUserWithQrCode catches exactly this error and falls back to its
// password step; the panel has to do the same and ask the owner for the password.
const PASSWORD_REQUIRED_RPC = 'SESSION_PASSWORD_NEEDED';
// Internal marker that turns the RPC error into a normal step outcome.
const PASSWORD_REQUIRED_RESULT = Object.freeze({ className: 'auth.SessionPasswordNeeded' });
// The SRP challenge is single-use; these mean "fetch a fresh one and try again".
const SRP_RETRY_ERRORS = new Set(['SRP_ID_INVALID', 'SRP_PASSWORD_CHANGED']);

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
    // The cloud password on the QR password step was wrong (or empty).
    if (['PASSWORD_HASH_INVALID', 'PASSWORD_EMPTY'].includes(message)) {
      return withRpc(authError('OWNER_PASSWORD_INVALID', 400), message);
    }
    // The password step itself was refused: the pending QR login is gone, so only a
    // new QR can continue. In the QR steps this error never gets here — it is
    // intercepted first and becomes the "ask the owner for the password" outcome.
    if (message === PASSWORD_REQUIRED_RPC) {
      return withRpc(authError('OWNER_QR_RESTART', 409), message);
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
        const timeoutError = authError(code, status);
        // Lets the audit trail tell "the step never answered" from "the step failed".
        timeoutError.timeout = true;
        timer = setTimeout(() => reject(timeoutError), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Structural facts for the audit trail: which phase failed, on which port, and why —
 * never a message, a host or session data. `TIMEOUT` is our own bound; anything else
 * is the transport error name (ECONNREFUSED, ECONNRESET, …) or the error class.
 */
function describeCause(error) {
  if (!error || typeof error !== 'object') return null;
  if (error.timeout === true) return 'TIMEOUT';
  const tagged = typeof error.cause === 'string' ? error.cause : null;
  if (tagged && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(tagged)) return tagged;
  if (error instanceof ApplicationError) return null;
  const code = typeof error.code === 'string' ? error.code : null;
  if (code && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  const name = typeof error.name === 'string' ? error.name : null;
  return name && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : null;
}

function tagFailure(error, fields) {
  if (!error || typeof error !== 'object') return error;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    error[key] = value;
  }
  return error;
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
 *
 * `dc` points a session at one exact data center before the socket opens: GramJS
 * only falls back to its default DC when the session has no address yet.
 *
 * Resolves with the connected client and the transport that worked, so a follow-up
 * connection (the DC migration) can pin it instead of paying for a second attempt.
 */
async function createAndConnect({
  factory, sessionString, transport = 'auto', timeouts = MTPROTO_TIMEOUTS, dc = null,
}) {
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
      if (dc) {
        if (typeof client?.session?.setDC !== 'function') {
          throw authError('MTProto_CLIENT_UNAVAILABLE', 503);
        }
        client.session.setDC(dc.id, dc.ipAddress, useWss ? 443 : 80);
      }
      const connected = await settleWithin(
        client.connect?.(), timeouts.connectMs, 'MTProto_CONNECT_FAILED',
      );
      if (connected === false || client.connected !== true) {
        throw tagFailure(authError('MTProto_CONNECT_FAILED', 502), { cause: 'NOT_CONNECTED' });
      }
      return { client, useWss };
    } catch (error) {
      // On Node, GramJS' "WSS" switch only moves the same TCP transport to port 443.
      logSafeFailure('owner_qr_connect_failed', useWss ? 'port443' : 'port80', error);
      lastError = tagFailure(mapPhaseError(error, 'connect'), {
        phase: 'connect',
        transport: useWss ? 'port443' : 'port80',
        cause: describeCause(error),
      });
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
    // The scan was accepted and the account has two-step verification: the login
    // continues with the cloud password on this same auth session.
    if (rpcErrorMessage(error) === PASSWORD_REQUIRED_RPC) return PASSWORD_REQUIRED_RESULT;
    throw mapPhaseError(error, 'invoke');
  }
}

/**
 * The account's own password hint for the panel's password prompt. Best effort: the
 * hint is a convenience and must never be the reason a login step fails.
 */
async function passwordHint(client, timeouts = MTPROTO_TIMEOUTS) {
  try {
    const Api = await loadApi();
    const state = await settleWithin(
      client.invoke(new Api.account.GetPassword({})), timeouts.invokeMs, 'MTProto_RPC_FAILED',
    );
    const hint = typeof state?.hint === 'string'
      ? state.hint.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64)
      : '';
    return hint.length > 0 ? hint : null;
  } catch {
    return null;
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
  const { client, useWss } = await createAndConnect({ factory, sessionString, transport, timeouts });
  try {
    const result = await exportLoginToken(client, credentials, timeouts);
    return await interpretExportResult(result, client, {
      timeouts, factory, transport: useWss ? 'wss' : 'tcp',
    });
  } finally {
    await disconnectQuietly(client, timeouts);
  }
}

// Polls the same auth session. Returns:
//   { status: 'qr', token, expiresAt, sessionString }  — not scanned yet (token may rotate)
//   { status: 'connected', ownerUserId, sessionString, migratedToDc } — scan confirmed
export async function pollQrLogin({
  apiId, apiHash, sessionString, clientFactory, transport = 'auto', timeouts = MTPROTO_TIMEOUTS,
} = {}) {
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  const credentials = assertApiCredentials({ apiId, apiHash });
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const { client, useWss } = await createAndConnect({ factory, sessionString, transport, timeouts });
  try {
    const result = await exportLoginToken(client, credentials, timeouts);
    return await interpretExportResult(result, client, {
      timeouts, factory, transport: useWss ? 'wss' : 'tcp',
    });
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

/**
 * The address of a data center, read from the config the connected client can
 * already reach. Only a plain IPv4 option is usable: the login runs on the default
 * TCP transport, so media-only, obfuscated-only and secret options are skipped.
 */
async function resolveDcAddress(client, dcId, timeouts = MTPROTO_TIMEOUTS) {
  const Api = await loadApi();
  let config;
  try {
    config = await settleWithin(
      client.invoke(new Api.help.GetConfig({})), timeouts.invokeMs, 'MTProto_RPC_FAILED',
    );
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    logSafeFailure('owner_qr_invoke_failed', 'migrate', error);
    throw mapPhaseError(error, 'invoke');
  }
  const options = Array.isArray(config?.dcOptions) ? config.dcOptions : [];
  const candidates = options.filter((option) => Number(option?.id) === dcId && option?.ipv6 !== true);
  const withoutSecret = (option) => !(option.secret && option.secret.length > 0);
  const usable = candidates.find((option) => !option.mediaOnly && !option.tcpoOnly && withoutSecret(option))
    ?? candidates.find((option) => !option.mediaOnly && !option.tcpoOnly)
    ?? candidates[0];
  const ipAddress = typeof usable?.ipAddress === 'string' ? usable.ipAddress : '';
  if (ipAddress.length < 1 || ipAddress.length > 64) throw authError('OWNER_QR_FAILED', 502);
  return ipAddress;
}

async function interpretExportResult(result, client, context = {}) {
  const {
    timeouts = MTPROTO_TIMEOUTS,
    factory = null,
    transport = 'auto',
    depth = 0,
    migratedToDc = null,
  } = context;
  const Api = await loadApi();
  const className = result?.className;

  if (className === PASSWORD_REQUIRED_RESULT.className) {
    return Object.freeze({
      status: 'password_required',
      // The auth session that has to finish the login: after a DC migration this is
      // the session created on the account's home DC, not the one that exported the
      // token.
      sessionString: savedSessionString(client),
      hint: await passwordHint(client, timeouts),
      migratedToDc,
    });
  }

  if (className === 'auth.LoginTokenSuccess'
      && result.authorization?.className === 'auth.Authorization') {
    const user = result.authorization.user;
    const ownerUserId = mtprotoUserId(user?.id);
    if (!ownerUserId) throw authError('OWNER_QR_FAILED', 502);
    return Object.freeze({
      status: 'connected',
      ownerUserId,
      sessionString: savedSessionString(client),
      migratedToDc,
    });
  }

  if (className === 'auth.LoginTokenMigrateTo') {
    // The scan was accepted and the account's home DC is not the one the token was
    // exported on. GramJS' own `_switchDC` cannot finish this on a StringSession: it
    // clears the auth key, but `connect()` → `session.load()` restores the original
    // key from the string, so the new DC receives the old DC's key, never answers,
    // and connect() hangs until the bound expires — every poll then reports
    // MTProto_CONNECT_FAILED with no RPC. A fresh client with a fresh auth key on the
    // target DC is the only correct continuation.
    const dcId = Number(result.dcId);
    if (!Number.isSafeInteger(dcId) || dcId < 1 || dcId > 1_000) {
      throw authError('OWNER_QR_FAILED', 502);
    }
    if (!factory || depth >= 2) throw authError('OWNER_QR_FAILED', 502);
    try {
      const ipAddress = await resolveDcAddress(client, dcId, timeouts);
      const { client: migrated } = await createAndConnect({
        factory, sessionString: '', transport, timeouts, dc: { id: dcId, ipAddress },
      });
      try {
        const imported = await settleWithin(
          migrated.invoke(new Api.auth.ImportLoginToken({ token: result.token })),
          timeouts.invokeMs,
          'MTProto_RPC_FAILED',
        ).catch((error) => {
          if (error instanceof ApplicationError) throw error;
          // Same rule as the export: the scan is accepted, the account has two-step
          // verification, and the password is checked on this (home DC) session.
          if (rpcErrorMessage(error) === PASSWORD_REQUIRED_RPC) return PASSWORD_REQUIRED_RESULT;
          throw error;
        });
        return await interpretExportResult(imported, migrated, {
          timeouts, factory, transport, depth: depth + 1, migratedToDc: dcId,
        });
      } finally {
        await disconnectQuietly(migrated, timeouts);
      }
    } catch (error) {
      if (error instanceof ApplicationError) throw tagFailure(error, { phase: 'migrate', dcId });
      logSafeFailure('owner_qr_invoke_failed', 'migrate', error);
      throw tagFailure(mapPhaseError(error, 'invoke'), { phase: 'migrate', dcId });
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

/** Load GramJS' SRP helper lazily, like the client itself. */
async function loadPasswordHelper() {
  try {
    const { computeCheck } = await import('telegram/Password.js');
    if (typeof computeCheck !== 'function') {
      throw new Error('telegram/Password did not expose computeCheck');
    }
    return { computeCheck };
  } catch (error) {
    logSafeFailure('owner_qr_client_failed', 'client', error);
    throw mapPhaseError(error, 'client');
  }
}

/**
 * Finish a QR login that Telegram answered with SESSION_PASSWORD_NEEDED.
 *
 * The plain cloud password is used once, in memory, to compute the SRP proof
 * (account.getPassword → auth.checkPassword, exactly like GramJS signInWithPassword).
 * Only the proof goes over the wire; the password is never stored, logged or
 * returned, and the authorized session string goes to the caller that writes it to
 * the Vault — never to a browser.
 *
 * @param {object} options
 * @param {(state: object, password: string) => Promise<object>} [options.srpCheck]
 *   SRP proof builder; defaults to GramJS' computeCheck.
 */
export async function completeQrLoginWithPassword({
  apiId, apiHash, sessionString, password, clientFactory, srpCheck = null,
  transport = 'auto', timeouts = MTPROTO_TIMEOUTS,
} = {}) {
  if (typeof sessionString !== 'string' || sessionString.length < 1) {
    throw authError('OWNER_LOGIN_EXPIRED', 409);
  }
  if (typeof password !== 'string' || password.length < 1 || password.length > 256) {
    throw authError('OWNER_PASSWORD_INVALID', 400);
  }
  const credentials = assertApiCredentials({ apiId, apiHash });
  const factory = clientFactory ?? defaultClientFactory(credentials);
  const computeSrpCheck = srpCheck ?? (async (state, plain) => {
    const { computeCheck } = await loadPasswordHelper();
    return computeCheck(state, plain);
  });
  const { client } = await createAndConnect({ factory, sessionString, transport, timeouts });
  try {
    const Api = await loadApi();
    let result = null;
    // The SRP challenge is single-use: SRP_ID_INVALID / SRP_PASSWORD_CHANGED mean the
    // server wants a fresh account.getPassword, which is the documented retry.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = await settleWithin(
        client.invoke(new Api.account.GetPassword({})),
        timeouts.invokeMs,
        'MTProto_RPC_FAILED',
      );
      let check;
      try {
        check = await computeSrpCheck(state, password);
      } catch (error) {
        logSafeFailure('owner_qr_password_failed', 'srp', error);
        throw authError('OWNER_QR_FAILED', 502);
      }
      try {
        result = await settleWithin(
          client.invoke(new Api.auth.CheckPassword({ password: check })),
          timeouts.invokeMs,
          'MTProto_RPC_FAILED',
        );
        break;
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        if (attempt === 0 && SRP_RETRY_ERRORS.has(rpcErrorMessage(error))) continue;
        throw error;
      }
    }
    if (result?.className !== 'auth.Authorization') throw authError('OWNER_QR_FAILED', 502);
    const ownerUserId = mtprotoUserId(result.user?.id);
    if (!ownerUserId) throw authError('OWNER_QR_FAILED', 502);
    return Object.freeze({
      status: 'connected',
      ownerUserId,
      sessionString: savedSessionString(client),
      migratedToDc: null,
    });
  } catch (error) {
    if (!(error instanceof ApplicationError)) {
      logSafeFailure('owner_qr_password_failed', 'password', error);
    }
    // Every failure of this step says so in the audit trail, timeouts included.
    throw tagFailure(
      error instanceof ApplicationError ? error : mapPhaseError(error, 'invoke'),
      { phase: 'password' },
    );
  } finally {
    await disconnectQuietly(client, timeouts);
  }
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

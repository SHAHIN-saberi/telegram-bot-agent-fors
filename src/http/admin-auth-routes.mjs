import { isIP } from 'node:net';
import { ApplicationError } from '../domain/errors.mjs';
import { hashSessionToken } from '../security/admin-auth.mjs';
import { constantTimeCsrfMatches } from '../services/admin-auth-service.mjs';

const MAX_BODY_BYTES = 16 * 1024;
const JSON_HEADERS = Object.freeze({
  'cache-control': 'no-store, max-age=0',
  'content-type': 'application/json; charset=utf-8',
  'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
});

function error(code, status = 400) {
  return new ApplicationError(code, status);
}

export function readHeader(req, name) {
  const value = req.headers?.[name] ?? req.headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.length === 1 && typeof value[0] === 'string' ? value[0] : null;
  return typeof value === 'string' ? value : null;
}

function parseCookies(req) {
  const header = readHeader(req, 'cookie');
  if (!header || header.length > 4_096) return new Map();
  const cookies = new Map();
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9_!#$%&'*+.^`|~-]{1,128}$/.test(name) || value.length > 2_048) continue;
    if (cookies.has(name)) cookies.set(name, null);
    else cookies.set(name, value);
  }
  return cookies;
}

function cookieNames(config) {
  return config.secureCookies
    ? { session: '__Host-panel_session', csrf: '__Host-panel_csrf', secure: true }
    : { session: 'panel_session', csrf: 'panel_csrf', secure: false };
}

function makeSessionCookies(config, tokens) {
  const names = cookieNames(config);
  const secure = names.secure ? '; Secure' : '';
  const common = `; Path=/; Max-Age=${tokens.maxAgeSeconds}; SameSite=Strict${secure}`;
  return [
    `${names.session}=${tokens.token}; HttpOnly${common}`,
    `${names.csrf}=${tokens.csrfToken}${common}`,
  ];
}

function clearSessionCookies(config) {
  const names = cookieNames(config);
  const secure = names.secure ? '; Secure' : '';
  const common = `; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Strict${secure}`;
  return [
    `${names.session}=; HttpOnly${common}`,
    `${names.csrf}=${common}`,
  ];
}

export function getClientKey(req) {
  const xRealIp = readHeader(req, 'x-real-ip')?.trim();
  if (xRealIp && isIP(xRealIp)) return xRealIp;
  const forwarded = readHeader(req, 'x-forwarded-for');
  if (forwarded && forwarded.length <= 512) {
    const candidate = forwarded.split(',')[0].trim();
    if (isIP(candidate)) return candidate;
  }
  const remote = req.socket?.remoteAddress;
  return typeof remote === 'string' && isIP(remote) ? remote : 'unknown';
}

export async function readJsonBody(req) {
  const contentType = readHeader(req, 'content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) throw error('JSON_REQUIRED', 415);
  const contentLength = Number(readHeader(req, 'content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    req.resume?.();
    throw error('REQUEST_TOO_LARGE', 413);
  }

  const suppliedBody = req.body;
  if (suppliedBody !== undefined && suppliedBody !== null) {
    const encoded = typeof suppliedBody === 'string' || Buffer.isBuffer(suppliedBody)
      ? Buffer.from(suppliedBody)
      : Buffer.from(JSON.stringify(suppliedBody));
    if (encoded.length > MAX_BODY_BYTES) throw error('REQUEST_TOO_LARGE', 413);
    if (encoded.length === 0) return {};
    try {
      const parsed = JSON.parse(encoded.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      return parsed;
    } catch {
      throw error('REQUEST_JSON_INVALID', 400);
    }
  }

  const chunks = [];
  let total = 0;
  if (typeof req[Symbol.asyncIterator] === 'function') {
    for await (const chunk of req) {
      const buffer = Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_BODY_BYTES) {
        req.resume?.();
        throw error('REQUEST_TOO_LARGE', 413);
      }
      chunks.push(buffer);
    }
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    return parsed;
  } catch {
    throw error('REQUEST_JSON_INVALID', 400);
  }
}

export function send(res, status, body, extraHeaders = {}) {
  const headers = { ...JSON_HEADERS, ...extraHeaders };
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function parsePath(req) {
  try {
    return new URL(req.url ?? '/', 'https://panel.invalid').pathname;
  } catch {
    throw error('REQUEST_URL_INVALID', 400);
  }
}

export function ensureOriginHeader(req) {
  const origin = readHeader(req, 'origin');
  if (!origin) throw error('ORIGIN_FORBIDDEN', 403);
  return origin;
}

export function sessionCookie(req, config) {
  const names = cookieNames(config);
  const value = parseCookies(req).get(names.session);
  return typeof value === 'string' ? value : null;
}

export async function loadSessionForRequest(req, { repository, config }) {
  const token = sessionCookie(req, config);
  if (!token) throw error('AUTHENTICATION_REQUIRED', 401);
  let tokenHash;
  try {
    tokenHash = hashSessionToken(token);
  } catch {
    throw error('AUTHENTICATION_REQUIRED', 401);
  }
  const session = await repository.getAdminSession(tokenHash);
  if (!session || !session.active) throw error('AUTHENTICATION_REQUIRED', 401);
  return { token, tokenHash, session };
}

export function verifyCsrf(req, session, config) {
  const names = cookieNames(config);
  const cookieValue = parseCookies(req).get(names.csrf);
  const headerValue = readHeader(req, 'x-csrf-token');
  if (!constantTimeCsrfMatches(headerValue, cookieValue, session.csrfTokenHash)) {
    throw error('CSRF_INVALID', 403);
  }
}

export function createAdminAuthHandler({ service, repository, config } = {}) {
  if (!service || typeof service.login !== 'function'
      || !repository || typeof repository.getAdminSession !== 'function'
      || !config || typeof config.origin !== 'string') {
    throw new TypeError('Admin auth service, repository, and validated config are required');
  }

  return async function adminAuthHandler(req, res) {
    const method = req.method ?? 'GET';
    let path;
    try {
      path = parsePath(req);
    } catch (requestError) {
      send(res, requestError.status ?? 400, { error: requestError.code ?? 'REQUEST_URL_INVALID' });
      return;
    }

    if (!path.startsWith('/api/auth/')) {
      if (typeof req.resume === 'function') req.resume();
      send(res, 404, { error: 'NOT_FOUND' });
      return;
    }
    const route = path.slice('/api/auth'.length);
    const clientKey = getClientKey(req);
    const origin = readHeader(req, 'origin');

    try {
      if (method === 'GET' && route === '/session') {
        const token = sessionCookie(req, config);
        const result = await service.getSession({ sessionToken: token });
        send(res, result.status, result.body);
        return;
      }
      if (method === 'GET' && route === '/bootstrap-status') {
        const result = await service.getBootstrapStatus();
        send(res, result.status, result.body);
        return;
      }

      if (method !== 'POST') {
        req.resume?.();
        send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, POST' });
        return;
      }

      const body = await readJsonBody(req);
      let result;
      let extraHeaders = {};
      let cookies = null;

      if (route === '/bootstrap') {
        result = await service.bootstrap({
          bootstrapKey: readHeader(req, 'x-panel-bootstrap-key'),
          origin,
          clientKey,
        });
      } else if (route === '/login') {
        result = await service.login({
          username: body.username,
          password: body.password,
          origin,
          clientKey,
        });
      } else if (route === '/logout') {
        ensureOriginHeader(req);
        const token = sessionCookie(req, config);
        if (token) {
          const bound = await loadSessionForRequest(req, { repository, config });
          verifyCsrf(req, bound.session, config);
        }
        result = await service.logout({ sessionToken: token, origin });
        cookies = clearSessionCookies(config);
      } else {
        const bound = await loadSessionForRequest(req, { repository, config });
        ensureOriginHeader(req);
        verifyCsrf(req, bound.session, config);
        const sessionToken = bound.token;

        if (route === '/credentials') {
          result = await service.changeCredentials({
            sessionToken,
            username: body.username,
            password: body.password,
            origin,
          });
        } else if (route === '/passkeys/registration/options') {
          result = await service.beginRegistration({ sessionToken, origin, label: body.label });
        } else if (route === '/passkeys/registration/verify') {
          result = await service.finishRegistration({
            sessionToken,
            origin,
            response: body.response,
            label: body.label,
          });
        } else if (route === '/passkeys/authentication/options') {
          result = await service.beginAuthentication({ sessionToken, origin, purpose: 'login' });
        } else if (route === '/passkeys/authentication/verify') {
          result = await service.finishAuthentication({
            sessionToken,
            origin,
            response: body.response,
            purpose: 'login',
            clientKey,
          });
        } else if (route === '/passkeys/step-up/options') {
          result = await service.beginStepUp({ sessionToken, origin });
        } else if (route === '/passkeys/step-up/verify') {
          result = await service.finishStepUp({
            sessionToken,
            origin,
            response: body.response,
            clientKey,
          });
        } else {
          send(res, 404, { error: 'NOT_FOUND' });
          return;
        }
      }

      if (result?.sessionTokens) cookies = makeSessionCookies(config, result.sessionTokens);
      if (cookies) extraHeaders = { 'set-cookie': cookies };
      send(res, result?.status ?? 200, result?.body ?? { ok: true }, extraHeaders);
    } catch (requestError) {
      const status = requestError instanceof ApplicationError
        ? requestError.status
        : 500;
      const code = requestError instanceof ApplicationError
        ? requestError.code
        : 'INTERNAL_ERROR';
      // Error codes are identifiers such as MTProto_CONNECT_FAILED: letters, digits and
      // underscores only. The previous uppercase-only pattern silently replaced every
      // mixed-case code with INTERNAL_ERROR, so the panel could never explain them.
      send(res, status, { error: /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'INTERNAL_ERROR' });
    }
  };
}

export const ADMIN_AUTH_HTTP_LIMITS = Object.freeze({ maxBodyBytes: MAX_BODY_BYTES });

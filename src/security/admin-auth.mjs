import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
} from '@simplewebauthn/server';
import { ApplicationError } from '../domain/errors.mjs';

const MIN_PASSWORD_BYTES = 16;
const MAX_PASSWORD_BYTES = 1_024;
const ARGON2_OPTIONS = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
  hashLength: 32,
});
const BOOTSTRAP_KEY_MIN_LENGTH = 32;
const SESSION_TOKEN_BYTES = 32;

function authError(code, status = 400) {
  return new ApplicationError(code, status);
}

function utf8Length(value) {
  return Buffer.byteLength(value, 'utf8');
}

export function normalizeAdminUsername(value) {
  if (typeof value !== 'string') throw authError('USERNAME_INVALID', 400);
  const username = value.normalize('NFKC').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username)) throw authError('USERNAME_INVALID', 400);
  return username;
}

export function hashAuthRateLimitBucket(identifier, secret) {
  if (typeof identifier !== 'string' || identifier.length < 1 || identifier.length > 256
      || typeof secret !== 'string' || secret.length < 32 || secret.length > 256) {
    throw authError('AUTH_RATE_LIMIT_CONFIGURATION_INVALID', 503);
  }
  return createHmac('sha256', secret).update(identifier, 'utf8').digest();
}

export function validateNewAdminPassword(password) {
  if (typeof password !== 'string') throw authError('PASSWORD_INVALID', 400);
  const length = utf8Length(password);
  if (length < MIN_PASSWORD_BYTES || length > MAX_PASSWORD_BYTES || /[\u0000-\u001F\u007F]/u.test(password)) {
    throw authError('PASSWORD_INVALID', 400);
  }
  return password;
}

export async function hashAdminPassword(password) {
  const validPassword = validateNewAdminPassword(password);
  try {
    return await argon2.hash(validPassword, ARGON2_OPTIONS);
  } catch {
    throw authError('PASSWORD_HASH_UNAVAILABLE', 503);
  }
}

export async function verifyAdminPassword(password, passwordHash) {
  if (typeof password !== 'string' || utf8Length(password) > MAX_PASSWORD_BYTES
      || typeof passwordHash !== 'string' || passwordHash.length < 40 || passwordHash.length > 512) return false;
  try {
    return await argon2.verify(passwordHash, password);
  } catch {
    return false;
  }
}

export function generateInitialAdminCredentials() {
  return Object.freeze({
    username: `admin-${randomBytes(9).toString('hex')}`,
    password: randomBytes(32).toString('base64url'),
  });
}

export function createSessionSecrets() {
  return Object.freeze({
    sessionToken: randomBytes(SESSION_TOKEN_BYTES).toString('base64url'),
    csrfToken: randomBytes(SESSION_TOKEN_BYTES).toString('base64url'),
  });
}

export function hashSessionToken(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(value)) {
    throw authError('SESSION_INVALID', 401);
  }
  return createHash('sha256').update(value, 'ascii').digest();
}

export function hashCsrfToken(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(value)) {
    throw authError('CSRF_INVALID', 403);
  }
  return createHash('sha256').update(value, 'ascii').digest();
}

export function verifyBootstrapKey(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string'
      || received.length < BOOTSTRAP_KEY_MIN_LENGTH || expected.length < BOOTSTRAP_KEY_MIN_LENGTH
      || received.length > 256 || expected.length > 256) return false;
  const receivedHash = createHash('sha256').update(received, 'utf8').digest();
  const expectedHash = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(receivedHash, expectedHash);
}

/**
 * Lock RP ID and origin to a single configured HTTPS origin. The Vercel hostname is
 * deliberately not inferred from forwarded headers; WebAuthn stays disabled until known.
 */
export function loadAdminAuthConfig(env = process.env) {
  const baseUrl = env.PANEL_BASE_URL;
  const rpId = env.WEBAUTHN_RP_ID;
  const bootstrapKey = env.PANEL_BOOTSTRAP_KEY ?? null;
  const rateLimitSecret = env.AUTH_RATE_LIMIT_SECRET;
  if (typeof baseUrl !== 'string' || typeof rpId !== 'string'
      || (bootstrapKey !== null && (typeof bootstrapKey !== 'string'
        || bootstrapKey.length < BOOTSTRAP_KEY_MIN_LENGTH || bootstrapKey.length > 256))
      || typeof rateLimitSecret !== 'string' || rateLimitSecret.length < 32 || rateLimitSecret.length > 256) {
    throw authError('ADMIN_AUTH_CONFIGURATION_INVALID', 503);
  }

  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw authError('ADMIN_AUTH_CONFIGURATION_INVALID', 503);
  }
  const isLocalHttp = env.NODE_ENV !== 'production'
    && parsed.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if ((!isLocalHttp && parsed.protocol !== 'https:')
      || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
      || parsed.origin !== baseUrl.replace(/\/$/, '')
      || rpId !== parsed.hostname) {
    throw authError('ADMIN_AUTH_CONFIGURATION_INVALID', 503);
  }

  // Optional worker control relay for the MTProto Owner session. Empty string
  // disables the feature fail-closed (503) instead of guessing a target.
  const ownerControlUrl = env.OWNER_SESSION_CONTROL_URL ?? env.WORKER_CONTROL_URL ?? '';
  const ownerControlSecret = env.OWNER_SESSION_CONTROL_SECRET ?? env.WORKER_CONTROL_SECRET ?? '';
  if (ownerControlUrl !== '') {
    let controlParsed;
    try {
      controlParsed = new URL(ownerControlUrl);
    } catch {
      throw authError('ADMIN_AUTH_CONFIGURATION_INVALID', 503);
    }
    if (!['http:', 'https:'].includes(controlParsed.protocol)
        || controlParsed.username || controlParsed.password) {
      throw authError('ADMIN_AUTH_CONFIGURATION_INVALID', 503);
    }
  }
  if (ownerControlSecret !== ''
      && (ownerControlSecret.length < 32 || ownerControlSecret.length > 256)) {
    throw authError('ADMIN_AUTH_CONFIGURATION_INVALID', 503);
  }

  return Object.freeze({
    rpId,
    origin: parsed.origin,
    rpName: 'Telegram Operations Panel',
    bootstrapKey,
    rateLimitSecret,
    secureCookies: parsed.protocol === 'https:',
    ownerControlUrl,
    ownerControlSecret,
  });
}

export function assertExpectedOrigin(receivedOrigin, expectedOrigin) {
  if (typeof receivedOrigin !== 'string' || receivedOrigin !== expectedOrigin) {
    throw authError('ORIGIN_FORBIDDEN', 403);
  }
}

export async function createPasskeyRegistrationOptions({
  config,
  userId,
  username,
  existingCredentials = [],
}) {
  if (!config || typeof config.rpId !== 'string' || typeof config.rpName !== 'string'
      || typeof userId !== 'string' || typeof username !== 'string'
      || !Array.isArray(existingCredentials)) {
    throw authError('WEBAUTHN_CONFIGURATION_INVALID', 503);
  }
  return generateRegistrationOptions({
    rpName: config.rpName,
    rpID: config.rpId,
    userID: Buffer.from(userId, 'utf8'),
    userName: username,
    userDisplayName: username,
    attestationType: 'none',
    timeout: 60_000,
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
    },
    excludeCredentials: existingCredentials.map((credential) => ({
      id: credential.credentialId,
      ...(Array.isArray(credential.transports) && credential.transports.length > 0
        ? { transports: credential.transports }
        : {}),
    })),
  });
}

export async function createPasskeyAuthenticationOptions({ config, credentials = [] }) {
  if (!config || typeof config.rpId !== 'string' || !Array.isArray(credentials)) {
    throw authError('WEBAUTHN_CONFIGURATION_INVALID', 503);
  }
  return generateAuthenticationOptions({
    rpID: config.rpId,
    timeout: 60_000,
    userVerification: 'required',
    allowCredentials: credentials.map((credential) => ({
      id: credential.credentialId,
      ...(Array.isArray(credential.transports) && credential.transports.length > 0
        ? { transports: credential.transports }
        : {}),
    })),
  });
}

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  verifyAuthenticationResponse as verifyAuthenticationResponseDefault,
  verifyRegistrationResponse as verifyRegistrationResponseDefault,
} from '@simplewebauthn/server';
import { ApplicationError } from '../domain/errors.mjs';
import {
  assertExpectedOrigin,
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  createSessionSecrets,
  generateInitialAdminCredentials,
  hashAdminPassword,
  hashAuthRateLimitBucket,
  hashCsrfToken,
  hashSessionToken,
  normalizeAdminUsername,
  validateNewAdminPassword,
  verifyAdminPassword,
  verifyBootstrapKey,
} from '../security/admin-auth.mjs';

const BOOTSTRAP_SESSION_SECONDS = 10 * 60;
const INTERMEDIATE_SESSION_SECONDS = 10 * 60;
const FULL_SESSION_SECONDS = 8 * 60 * 60;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const STEP_UP_MAX_AGE_MS = 10 * 60 * 1000;
const REQUIRED_PASSKEYS = 2;
const MAX_USERNAME_INPUT = 256;
const MAX_PASSWORD_INPUT_BYTES = 1_024;
const ALLOWED_TRANSPORTS = new Set(['usb', 'nfc', 'ble', 'internal', 'hybrid']);

function authError(code, status = 400) {
  return new ApplicationError(code, status);
}

function validDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw authError('AUTH_TIME_INVALID', 503);
  return date;
}

function makeBucket(secret, category, value) {
  const safeValue = typeof value === 'string' && value.length > 0 ? value.slice(0, MAX_USERNAME_INPUT) : 'unknown';
  return hashAuthRateLimitBucket(`${category}:${safeValue}`, secret);
}

function normalizeRateLimitClient(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) return 'unknown';
  return value;
}

function validateOrigin(origin, config) {
  assertExpectedOrigin(origin, config.origin);
}

function getClientData(response, expectedType) {
  const encoded = response?.response?.clientDataJSON;
  if (typeof encoded !== 'string' || encoded.length < 16 || encoded.length > 16_384
      || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw authError('WEBAUTHN_RESPONSE_INVALID', 401);
  }
  let clientData;
  try {
    clientData = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw authError('WEBAUTHN_RESPONSE_INVALID', 401);
  }
  if (!clientData || typeof clientData !== 'object' || Array.isArray(clientData)
      || clientData.type !== expectedType
      || typeof clientData.challenge !== 'string'
      || !/^[A-Za-z0-9_-]{20,128}$/.test(clientData.challenge)
      || typeof clientData.origin !== 'string' || clientData.crossOrigin === true) {
    throw authError('WEBAUTHN_RESPONSE_INVALID', 401);
  }
  return clientData;
}

function validateCredentialResponse(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || response.type !== 'public-key'
      || typeof response.id !== 'string' || response.id.length < 1 || response.id.length > 1024
      || !/^[A-Za-z0-9_-]+$/.test(response.id)
      || response.rawId !== response.id
      || !response.response || typeof response.response !== 'object' || Array.isArray(response.response)) {
    throw authError('WEBAUTHN_RESPONSE_INVALID', 401);
  }
}

function sanitizeCredentialLabel(value, index) {
  const fallback = index === 0 ? 'Primary passkey' : 'Recovery passkey';
  const label = typeof value === 'string' ? value.normalize('NFC').trim() : fallback;
  if (label.length < 1 || Array.from(label).length > 80 || /[\u0000-\u001F\u007F]/u.test(label)) {
    throw authError('PASSKEY_LABEL_INVALID', 400);
  }
  return label;
}

function sanitizeTransports(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item) => typeof item === 'string' && ALLOWED_TRANSPORTS.has(item)))].slice(0, 8);
}

function stageFor(session) {
  if (!session) return 'anonymous';
  if (session.mustRotateCredentials) return 'rotate_credentials';
  if (session.authLevel === 'full') return 'authenticated';
  if (session.authLevel === 'enrollment') return 'enroll_passkeys';
  return 'verify_passkey';
}

function publicSession(session) {
  return Object.freeze({
    authenticated: Boolean(session),
    stage: stageFor(session),
    username: session?.username ?? null,
    role: session?.role ?? null,
    mustRotateCredentials: session?.mustRotateCredentials ?? false,
    passkeysRemaining: session
      ? Math.max(0, REQUIRED_PASSKEYS - session.passkeyCount)
      : REQUIRED_PASSKEYS,
    stepUpExpiresAt: session?.stepUpVerifiedAt
      ? new Date(Date.parse(session.stepUpVerifiedAt) + STEP_UP_MAX_AGE_MS).toISOString()
      : null,
    expiresAt: session?.expiresAt ?? null,
  });
}

export function createAdminAuthService({
  repository,
  config,
  now = () => new Date(),
  verifyRegistrationResponseImpl = verifyRegistrationResponseDefault,
  verifyAuthenticationResponseImpl = verifyAuthenticationResponseDefault,
} = {}) {
  if (!repository || typeof repository.transaction !== 'function'
      || typeof repository.getAdminByUsername !== 'function'
      || typeof repository.getAdminSession !== 'function'
      || typeof repository.getWebAuthnCredentials !== 'function'
      || !config || typeof config.origin !== 'string' || typeof config.rpId !== 'string'
      || typeof config.rateLimitSecret !== 'string') {
    throw new TypeError('A repository and validated admin-auth configuration are required');
  }
  if (typeof verifyRegistrationResponseImpl !== 'function'
      || typeof verifyAuthenticationResponseImpl !== 'function') {
    throw new TypeError('WebAuthn verifier implementations must be functions');
  }

  let dummyPasswordHashPromise;
  const getDummyPasswordHash = () => {
    dummyPasswordHashPromise ??= hashAdminPassword(`unused-${randomBytes(32).toString('base64url')}`);
    return dummyPasswordHashPromise;
  };

  function currentTime() {
    return validDate(now());
  }

  function makeAuthBuckets(username, clientKey) {
    const normalizedClient = normalizeRateLimitClient(clientKey);
    const clientBucket = makeBucket(config.rateLimitSecret, 'ip', normalizedClient);
    const accountBucket = username
      ? makeBucket(config.rateLimitSecret, 'username', username)
      : null;
    return [clientBucket, ...(accountBucket ? [accountBucket] : [])];
  }

  async function assertNotRateLimited(buckets, timestamp) {
    for (const bucket of buckets) {
      if (await repository.isAuthRateLimited(bucket, timestamp)) {
        throw authError('AUTH_RATE_LIMITED', 429);
      }
    }
  }

  async function recordFailedAuth(buckets, timestamp, adminId = null) {
    await repository.transaction(async (transaction) => {
      for (const bucket of buckets) await transaction.setAuthRateLimit({ bucketHash: bucket, now: timestamp });
      if (adminId) await transaction.recordAdminLoginFailure({ adminId, now: timestamp });
    });
  }

  async function clearSuccessfulLogin(buckets, transaction, adminId, timestamp) {
    for (const bucket of buckets) await transaction.clearAuthRateLimit(bucket);
    await transaction.clearAdminLoginFailures(adminId, timestamp);
  }

  async function makeSession({ adminId, authLevel, timestamp, ttlSeconds, stepUpVerifiedAt = null, transaction }) {
    const secrets = createSessionSecrets();
    const sessionTokenHash = hashSessionToken(secrets.sessionToken);
    const csrfTokenHash = hashCsrfToken(secrets.csrfToken);
    const expiresAt = new Date(timestamp.getTime() + ttlSeconds * 1000);
    await transaction.insertAdminSession({
      sessionTokenHash,
      csrfTokenHash,
      adminId,
      authLevel,
      expiresAt,
      stepUpVerifiedAt,
    });
    return Object.freeze({
      token: secrets.sessionToken,
      csrfToken: secrets.csrfToken,
      expiresAt: expiresAt.toISOString(),
      maxAgeSeconds: ttlSeconds,
    });
  }

  async function loadBoundSession(sessionToken, timestamp) {
    const sessionTokenHash = hashSessionToken(sessionToken);
    const session = await repository.getAdminSession(sessionTokenHash, timestamp);
    if (!session || !session.active) throw authError('SESSION_INVALID', 401);
    const credentials = await repository.getWebAuthnCredentials(session.adminId);
    return {
      sessionTokenHash,
      session: Object.freeze({ ...session, passkeyCount: credentials.length }),
      credentials,
    };
  }

  function ensureSessionCanEnroll(session) {
    if (session.mustRotateCredentials) throw authError('CREDENTIAL_ROTATION_REQUIRED', 403);
    if (!['enrollment', 'full'].includes(session.authLevel)) throw authError('AUTH_LEVEL_INSUFFICIENT', 403);
    if (session.authLevel === 'full') ensureFreshStepUp(session);
  }

  function ensureFreshStepUp(session) {
    const verifiedAt = session?.stepUpVerifiedAt ? Date.parse(session.stepUpVerifiedAt) : NaN;
    const timestamp = currentTime().getTime();
    if (!Number.isFinite(verifiedAt) || timestamp - verifiedAt < 0 || timestamp - verifiedAt > STEP_UP_MAX_AGE_MS) {
      throw authError('STEP_UP_REQUIRED', 403);
    }
  }

  async function createWebAuthnChallenge({ challenge, sessionTokenHash, session, ceremony, timestamp }) {
    await repository.transaction((transaction) => transaction.insertWebAuthnChallenge({
      challenge,
      adminId: session.adminId,
      sessionTokenHash,
      ceremony,
      expectedOrigin: config.origin,
      rpId: config.rpId,
      expiresAt: new Date(timestamp.getTime() + CHALLENGE_TTL_MS),
    }));
  }

  async function challengeRecordFor(response, expectedType, ceremony, bound, timestamp) {
    validateCredentialResponse(response);
    const clientData = getClientData(response, expectedType);
    const record = await repository.getWebAuthnChallenge({
      challenge: clientData.challenge,
      adminId: bound.session.adminId,
      sessionTokenHash: bound.sessionTokenHash,
      ceremony,
      now: timestamp,
    });
    if (!record) throw authError('WEBAUTHN_CHALLENGE_INVALID', 401);
    return { clientData, record };
  }

  async function consumeInvalidChallenge(record, bound, timestamp) {
    await repository.transaction((transaction) => transaction.consumeWebAuthnChallenge({
      challenge: record.challenge,
      adminId: bound.session.adminId,
      sessionTokenHash: bound.sessionTokenHash,
      ceremony: record.ceremony,
      consumedAt: timestamp,
    }));
  }

  async function verifyAuthentication({ response, bound, purpose, timestamp, rateLimitBuckets }) {
    const { record } = await challengeRecordFor(response, 'webauthn.get', 'authentication', bound, timestamp);
    const credential = bound.credentials.find(({ credentialId }) => credentialId === response.id);
    if (!credential) {
      await consumeInvalidChallenge(record, bound, timestamp);
      throw authError('WEBAUTHN_AUTHENTICATION_FAILED', 401);
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponseImpl({
        response,
        expectedChallenge: record.challenge,
        expectedOrigin: record.expectedOrigin,
        expectedRPID: record.rpId,
        credential: {
          id: credential.credentialId,
          publicKey: credential.publicKey,
          counter: credential.signCount,
          transports: [...credential.transports],
        },
        requireUserVerification: true,
      });
    } catch {
      await consumeInvalidChallenge(record, bound, timestamp);
      throw authError('WEBAUTHN_AUTHENTICATION_FAILED', 401);
    }

    const info = verification?.authenticationInfo;
    if (verification?.verified !== true || !info
        || info.credentialID !== credential.credentialId
        || !Number.isSafeInteger(info.newCounter) || info.newCounter < credential.signCount
        || !['singleDevice', 'multiDevice'].includes(info.credentialDeviceType)
        || typeof info.credentialBackedUp !== 'boolean'
        || info.userVerified !== true
        || info.origin !== record.expectedOrigin || info.rpID !== record.rpId) {
      await consumeInvalidChallenge(record, bound, timestamp);
      throw authError('WEBAUTHN_AUTHENTICATION_FAILED', 401);
    }

    const responseSession = await repository.transaction(async (transaction) => {
      await transaction.consumeWebAuthnChallenge({
        challenge: record.challenge,
        adminId: bound.session.adminId,
        sessionTokenHash: bound.sessionTokenHash,
        ceremony: 'authentication',
        consumedAt: timestamp,
      });
      await transaction.updateWebAuthnCredentialAfterAuthentication({
        credentialId: credential.credentialId,
        adminId: bound.session.adminId,
        previousSignCount: credential.signCount,
        newSignCount: info.newCounter,
        lastUsedAt: timestamp,
        credentialDeviceType: info.credentialDeviceType,
        credentialBackedUp: info.credentialBackedUp,
      });
      await clearSuccessfulLogin(rateLimitBuckets, transaction, bound.session.adminId, timestamp);

      if (purpose === 'step_up') {
        await transaction.updateAdminSession({
          sessionTokenHash: bound.sessionTokenHash,
          authLevel: 'full',
          expiresAt: bound.session.expiresAt,
          stepUpVerifiedAt: timestamp,
          now: timestamp,
        });
        return null;
      }

      const refreshed = await makeSession({
        adminId: bound.session.adminId,
        authLevel: 'full',
        timestamp,
        ttlSeconds: FULL_SESSION_SECONDS,
        stepUpVerifiedAt: timestamp,
        transaction,
      });
      await transaction.revokeAdminSession(bound.sessionTokenHash, timestamp);
      return refreshed;
    });

    return responseSession;
  }

  return Object.freeze({
    async bootstrap({ bootstrapKey, origin, clientKey }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const buckets = makeAuthBuckets(null, clientKey);
      await assertNotRateLimited(buckets, timestamp);
      if (typeof config.bootstrapKey !== 'string') throw authError('BOOTSTRAP_DISABLED', 503);
      if (!verifyBootstrapKey(bootstrapKey, config.bootstrapKey)) {
        await recordFailedAuth(buckets, timestamp);
        throw authError('BOOTSTRAP_KEY_INVALID', 403);
      }

      const initialCredentials = generateInitialAdminCredentials();
      const passwordHash = await hashAdminPassword(initialCredentials.password);
      const sessionTokens = await repository.transaction(async (transaction) => {
        await transaction.acquireBootstrapLock();
        if (await transaction.countAdminAccounts() !== 0) throw authError('BOOTSTRAP_ALREADY_CLAIMED', 409);
        const account = await transaction.createAdminAccount({
          username: initialCredentials.username,
          passwordHash,
        });
        await transaction.appendAudit({
          actorAdminId: null,
          action: 'admin.bootstrap',
          resourceType: 'admin_account',
          resourceId: account.id,
          metadata: { role: 'superadmin' },
        });
        for (const bucket of buckets) await transaction.clearAuthRateLimit(bucket);
        return makeSession({
          adminId: account.id,
          authLevel: 'password',
          timestamp,
          ttlSeconds: BOOTSTRAP_SESSION_SECONDS,
          transaction,
        });
      });

      return Object.freeze({
        status: 201,
        body: Object.freeze({
          ok: true,
          stage: 'rotate_credentials',
          initialCredentials: Object.freeze({
            username: initialCredentials.username,
            password: initialCredentials.password,
          }),
          message: 'Save these credentials now. The password is shown only once.',
        }),
        sessionTokens,
      });
    },

    async getBootstrapStatus() {
      if (typeof config.bootstrapKey !== 'string') {
        return Object.freeze({ status: 200, body: Object.freeze({ available: false }) });
      }
      const adminCount = await repository.transaction((transaction) => transaction.countAdminAccounts());
      return Object.freeze({
        status: 200,
        body: Object.freeze({ available: adminCount === 0 }),
      });
    },

    async login({ username, password, origin, clientKey }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const rawUsername = typeof username === 'string' && username.length <= MAX_USERNAME_INPUT
        ? username.normalize('NFKC').trim().toLowerCase()
        : 'invalid';
      const usernameBucketLabel = /^[a-z0-9][a-z0-9._-]{2,63}$/.test(rawUsername) ? rawUsername : null;
      const buckets = makeAuthBuckets(usernameBucketLabel, clientKey);
      await assertNotRateLimited(buckets, timestamp);

      let normalizedUsername = null;
      try {
        normalizedUsername = normalizeAdminUsername(username);
      } catch {
        // Continue with a dummy Argon2id verification so a malformed or missing account
        // does not take a noticeably cheaper path than a valid username.
      }
      const validPasswordShape = typeof password === 'string'
        && Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_INPUT_BYTES;
      let account = normalizedUsername ? await repository.getAdminByUsername(normalizedUsername) : null;
      const hash = account?.passwordHash ?? await getDummyPasswordHash();
      const matches = await verifyAdminPassword(validPasswordShape ? password : '', hash);
      const isLocked = account?.lockedUntil && Date.parse(account.lockedUntil) > timestamp.getTime();
      if (!account || !account.active || isLocked || !validPasswordShape || !matches) {
        await recordFailedAuth(buckets, timestamp, account?.active ? account.id : null);
        throw authError(isLocked ? 'AUTH_RATE_LIMITED' : 'AUTHENTICATION_FAILED', isLocked ? 429 : 401);
      }

      const credentials = await repository.getWebAuthnCredentials(account.id);
      const authLevel = account.mustRotateCredentials
        ? 'password'
        : (account.mustEnrollBackupPasskey || credentials.length < REQUIRED_PASSKEYS ? 'enrollment' : 'password');
      const sessionTokens = await repository.transaction(async (transaction) => {
        await clearSuccessfulLogin(buckets, transaction, account.id, timestamp);
        return makeSession({
          adminId: account.id,
          authLevel,
          timestamp,
          ttlSeconds: INTERMEDIATE_SESSION_SECONDS,
          transaction,
        });
      });
      const sessionForStage = {
        authLevel,
        mustRotateCredentials: account.mustRotateCredentials,
        passkeyCount: credentials.length,
      };
      return Object.freeze({
        status: 200,
        body: Object.freeze({ ok: true, ...publicSession(sessionForStage) }),
        sessionTokens,
      });
    },

    async getSession({ sessionToken }) {
      if (typeof sessionToken !== 'string') {
        return Object.freeze({ status: 200, body: publicSession(null) });
      }
      let sessionTokenHash;
      try {
        sessionTokenHash = hashSessionToken(sessionToken);
      } catch {
        return Object.freeze({ status: 200, body: publicSession(null) });
      }
      const timestamp = currentTime();
      const session = await repository.getAdminSession(sessionTokenHash, timestamp);
      if (!session || !session.active) return Object.freeze({ status: 200, body: publicSession(null) });
      const credentials = await repository.getWebAuthnCredentials(session.adminId);
      return Object.freeze({
        status: 200,
        body: Object.freeze({
          ok: true,
          ...publicSession({ ...session, passkeyCount: credentials.length }),
        }),
      });
    },

    async changeCredentials({ sessionToken, username, password, origin }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const bound = await loadBoundSession(sessionToken, timestamp);
      if (bound.session.authLevel !== 'password' || !bound.session.mustRotateCredentials) {
        throw authError('CREDENTIAL_ROTATION_REQUIRED', 403);
      }
      const nextUsername = normalizeAdminUsername(username);
      validateNewAdminPassword(password);
      const collision = await repository.getAdminByUsername(nextUsername);
      if (collision && collision.id !== bound.session.adminId) throw authError('USERNAME_UNAVAILABLE', 409);
      const passwordHash = await hashAdminPassword(password);
      const credentials = bound.credentials;
      const sessionTokens = await repository.transaction(async (transaction) => {
        await transaction.updateAdminCredentials({
          adminId: bound.session.adminId,
          username: nextUsername,
          passwordHash,
          updatedAt: timestamp,
        });
        await transaction.appendAudit({
          actorAdminId: bound.session.adminId,
          action: 'admin.credentials.rotate',
          resourceType: 'admin_account',
          resourceId: bound.session.adminId,
          metadata: { usernameChanged: nextUsername !== bound.session.username },
        });
        await transaction.revokeAdminSession(bound.sessionTokenHash, timestamp);
        return makeSession({
          adminId: bound.session.adminId,
          authLevel: 'enrollment',
          timestamp,
          ttlSeconds: INTERMEDIATE_SESSION_SECONDS,
          transaction,
        });
      });
      return Object.freeze({
        status: 200,
        body: Object.freeze({
          ok: true,
          stage: 'enroll_passkeys',
          username: nextUsername,
          passkeysRemaining: Math.max(0, REQUIRED_PASSKEYS - credentials.length),
        }),
        sessionTokens,
      });
    },

    async beginRegistration({ sessionToken, origin, label }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const bound = await loadBoundSession(sessionToken, timestamp);
      ensureSessionCanEnroll(bound.session);
      if (bound.session.authLevel === 'enrollment' && bound.credentials.length >= REQUIRED_PASSKEYS
          && !bound.session.mustEnrollBackupPasskey) {
        throw authError('PASSKEY_ENROLLMENT_COMPLETE', 409);
      }
      const credentialLabel = sanitizeCredentialLabel(label, bound.credentials.length);
      const options = await createPasskeyRegistrationOptions({
        config,
        userId: bound.session.adminId,
        username: bound.session.username,
        existingCredentials: bound.credentials,
      });
      await createWebAuthnChallenge({
        challenge: options.challenge,
        sessionTokenHash: bound.sessionTokenHash,
        session: bound.session,
        ceremony: 'registration',
        timestamp,
      });
      return Object.freeze({
        status: 200,
        body: Object.freeze({
          ok: true,
          options,
          label: credentialLabel,
          passkeysRemaining: Math.max(0, REQUIRED_PASSKEYS - bound.credentials.length),
        }),
      });
    },

    async finishRegistration({ sessionToken, origin, response, label }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const bound = await loadBoundSession(sessionToken, timestamp);
      ensureSessionCanEnroll(bound.session);
      validateCredentialResponse(response);
      const { record } = await challengeRecordFor(response, 'webauthn.create', 'registration', bound, timestamp);

      let verification;
      try {
        verification = await verifyRegistrationResponseImpl({
          response,
          expectedChallenge: record.challenge,
          expectedOrigin: record.expectedOrigin,
          expectedRPID: record.rpId,
          requireUserVerification: true,
        });
      } catch {
        await consumeInvalidChallenge(record, bound, timestamp);
        throw authError('WEBAUTHN_REGISTRATION_FAILED', 401);
      }
      const registrationInfo = verification?.registrationInfo;
      const credential = registrationInfo?.credential;
      if (verification?.verified !== true || !credential
          || typeof credential.id !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(credential.id)
          || !(credential.publicKey instanceof Uint8Array)
          || credential.publicKey.length < 32 || credential.publicKey.length > 4096
          || !Number.isSafeInteger(credential.counter) || credential.counter < 0
          || !['singleDevice', 'multiDevice'].includes(registrationInfo.credentialDeviceType)
          || typeof registrationInfo.credentialBackedUp !== 'boolean'
          || registrationInfo.userVerified !== true
          || registrationInfo.origin !== record.expectedOrigin
          || (registrationInfo.rpID !== undefined && registrationInfo.rpID !== record.rpId)) {
        await consumeInvalidChallenge(record, bound, timestamp);
        throw authError('WEBAUTHN_REGISTRATION_FAILED', 401);
      }
      const credentialLabel = sanitizeCredentialLabel(label, bound.credentials.length);
      const transports = sanitizeTransports(response.response.transports);

      const result = await repository.transaction(async (transaction) => {
        await transaction.consumeWebAuthnChallenge({
          challenge: record.challenge,
          adminId: bound.session.adminId,
          sessionTokenHash: bound.sessionTokenHash,
          ceremony: 'registration',
          consumedAt: timestamp,
        });
        await transaction.insertWebAuthnCredential({
          credentialId: credential.id,
          adminId: bound.session.adminId,
          publicKey: Buffer.from(credential.publicKey),
          signCount: credential.counter,
          transports,
          label: credentialLabel,
          credentialDeviceType: registrationInfo.credentialDeviceType,
          credentialBackedUp: registrationInfo.credentialBackedUp,
        });
        const passkeyCount = await transaction.countWebAuthnCredentials(bound.session.adminId);
        if (passkeyCount >= REQUIRED_PASSKEYS) {
          await transaction.setAdminBackupPasskeyRequirement(bound.session.adminId, false);
          const sessionTokens = await makeSession({
            adminId: bound.session.adminId,
            authLevel: 'full',
            timestamp,
            ttlSeconds: FULL_SESSION_SECONDS,
            stepUpVerifiedAt: timestamp,
            transaction,
          });
          await transaction.revokeAdminSession(bound.sessionTokenHash, timestamp);
          await transaction.appendAudit({
            actorAdminId: bound.session.adminId,
            action: 'admin.passkeys.enrolled',
            resourceType: 'admin_account',
            resourceId: bound.session.adminId,
            metadata: { passkeyCount },
          });
          return { passkeyCount, sessionTokens, stage: 'authenticated' };
        }

        await transaction.appendAudit({
          actorAdminId: bound.session.adminId,
          action: 'admin.passkey.enrolled',
          resourceType: 'admin_account',
          resourceId: bound.session.adminId,
          metadata: { passkeyCount },
        });
        return { passkeyCount, sessionTokens: null, stage: 'enroll_passkeys' };
      });

      return Object.freeze({
        status: 200,
        body: Object.freeze({
          ok: true,
          stage: result.stage,
          passkeysRegistered: result.passkeyCount,
          passkeysRemaining: Math.max(0, REQUIRED_PASSKEYS - result.passkeyCount),
          message: result.passkeyCount >= REQUIRED_PASSKEYS
            ? 'Two distinct passkeys are registered.'
            : 'Register one separate recovery passkey on another device or security key.',
        }),
        ...(result.sessionTokens ? { sessionTokens: result.sessionTokens } : {}),
      });
    },

    async beginAuthentication({ sessionToken, origin, purpose = 'login' }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const bound = await loadBoundSession(sessionToken, timestamp);
      if (purpose === 'login') {
        if (bound.session.authLevel !== 'password' || bound.session.mustRotateCredentials) {
          throw authError('AUTH_LEVEL_INSUFFICIENT', 403);
        }
      } else if (purpose === 'step_up') {
        if (bound.session.authLevel !== 'full' || bound.session.mustRotateCredentials) {
          throw authError('AUTH_LEVEL_INSUFFICIENT', 403);
        }
      } else {
        throw authError('AUTH_PURPOSE_INVALID', 400);
      }
      if (bound.credentials.length === 0) throw authError('WEBAUTHN_ENROLLMENT_REQUIRED', 409);
      const options = await createPasskeyAuthenticationOptions({ config, credentials: bound.credentials });
      await createWebAuthnChallenge({
        challenge: options.challenge,
        sessionTokenHash: bound.sessionTokenHash,
        session: bound.session,
        ceremony: 'authentication',
        timestamp,
      });
      return Object.freeze({ status: 200, body: Object.freeze({ ok: true, options }) });
    },

    async finishAuthentication({ sessionToken, origin, response, purpose = 'login', clientKey }) {
      const timestamp = currentTime();
      validateOrigin(origin, config);
      const bound = await loadBoundSession(sessionToken, timestamp);
      if (purpose === 'login') {
        if (bound.session.authLevel !== 'password' || bound.session.mustRotateCredentials) {
          throw authError('AUTH_LEVEL_INSUFFICIENT', 403);
        }
      } else if (purpose === 'step_up') {
        if (bound.session.authLevel !== 'full' || bound.session.mustRotateCredentials) {
          throw authError('AUTH_LEVEL_INSUFFICIENT', 403);
        }
      } else {
        throw authError('AUTH_PURPOSE_INVALID', 400);
      }
      const buckets = makeAuthBuckets(bound.session.username, clientKey);
      await assertNotRateLimited(buckets, timestamp);
      try {
        const sessionTokens = await verifyAuthentication({
          response,
          bound,
          purpose,
          timestamp,
          rateLimitBuckets: buckets,
        });
        return Object.freeze({
          status: 200,
          body: Object.freeze({
            ok: true,
            stage: purpose === 'login' ? 'authenticated' : 'step_up_complete',
            stepUpExpiresAt: new Date(timestamp.getTime() + STEP_UP_MAX_AGE_MS).toISOString(),
          }),
          ...(sessionTokens ? { sessionTokens } : {}),
        });
      } catch (error) {
        if (error instanceof ApplicationError && error.code.startsWith('WEBAUTHN_')) {
          await recordFailedAuth(buckets, timestamp);
        }
        throw error;
      }
    },

    async beginStepUp({ sessionToken, origin }) {
      return this.beginAuthentication.call(this, { sessionToken, origin, purpose: 'step_up' });
    },

    async finishStepUp({ sessionToken, origin, response, clientKey }) {
      return this.finishAuthentication.call(this, {
        sessionToken,
        origin,
        response,
        clientKey,
        purpose: 'step_up',
      });
    },

    async logout({ sessionToken, origin }) {
      validateOrigin(origin, config);
      if (typeof sessionToken === 'string') {
        try {
          const hash = hashSessionToken(sessionToken);
          await repository.transaction((transaction) => transaction.revokeAdminSession(hash, currentTime()));
        } catch (error) {
          if (!(error instanceof ApplicationError)) throw error;
          if (error.status >= 500) throw error;
        }
      }
      return Object.freeze({ status: 200, body: Object.freeze({ ok: true, authenticated: false }) });
    },

    async inspectSession(sessionToken) {
      return this.getSession.call(this, { sessionToken });
    },

    async requireFullSession(sessionToken, timestamp = currentTime()) {
      const bound = await loadBoundSession(sessionToken, timestamp);
      if (bound.session.authLevel !== 'full' || bound.session.mustRotateCredentials) {
        throw authError('AUTHENTICATION_REQUIRED', 401);
      }
      return Object.freeze({
        sessionTokenHash: bound.sessionTokenHash,
        session: bound.session,
      });
    },

    async requireFreshStepUp(session) {
      ensureFreshStepUp(session);
      return true;
    },

    publicSession,
  });
}

export const ADMIN_AUTH_LIMITS = Object.freeze({
  bootstrapSessionSeconds: BOOTSTRAP_SESSION_SECONDS,
  intermediateSessionSeconds: INTERMEDIATE_SESSION_SECONDS,
  fullSessionSeconds: FULL_SESSION_SECONDS,
  challengeTtlMs: CHALLENGE_TTL_MS,
  stepUpMaxAgeMs: STEP_UP_MAX_AGE_MS,
  requiredPasskeys: REQUIRED_PASSKEYS,
  allowedTransports: Object.freeze([...ALLOWED_TRANSPORTS]),
});

export function constantTimeCsrfMatches(received, cookieValue, expectedHash) {
  if (typeof received !== 'string' || typeof cookieValue !== 'string' || received !== cookieValue
      || !Buffer.isBuffer(expectedHash)) return false;
  let receivedHash;
  try {
    receivedHash = hashCsrfToken(received);
  } catch {
    return false;
  }
  return receivedHash.length === expectedHash.length && timingSafeEqual(receivedHash, expectedHash);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { runCoreMigration } from '../db/migrate.mjs';
import { PostgresRepository } from '../src/repositories/postgres-repository.mjs';
import { createAdminAuthHandler } from '../src/http/admin-auth-routes.mjs';
import { createAdminAuthService } from '../src/services/admin-auth-service.mjs';

const MIGRATION_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
const ORIGIN = 'https://panel.example.vercel.app';
const AUTH_CONFIG = Object.freeze({
  origin: ORIGIN,
  rpId: 'panel.example.vercel.app',
  rpName: 'Telegram Operations Panel',
  bootstrapKey: 'B'.repeat(48),
  rateLimitSecret: 'R'.repeat(48),
  secureCookies: true,
});
const NOW = new Date('2026-12-01T10:00:00.000Z');

function pgCompatiblePool(db) {
  return {
    async query(sql, parameters = []) { return db.query(sql, parameters); },
    async connect() {
      return {
        async query(sql, parameters = []) { return db.query(sql, parameters); },
        release() {},
      };
    },
    async end() { await db.close(); },
  };
}

async function makeRepository() {
  const db = new PGlite();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  await db.exec('create role anon; create role authenticated; create role service_role;');
  const template = await readFile(MIGRATION_URL, 'utf8');
  const client = {
    query(sql, parameters = []) {
      return sql.includes('create schema if not exists app_private;') && parameters.length === 0
        ? db.exec(sql)
        : db.query(sql, parameters);
    },
  };
  await runCoreMigration(client, template);
  return repository;
}

function webauthnResponse({ challenge, type, id }) {
  const clientDataJSON = Buffer.from(JSON.stringify({
    type,
    challenge,
    origin: ORIGIN,
  })).toString('base64url');
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON,
      transports: ['internal'],
      attestationObject: 'AA',
      authenticatorData: 'AA',
      signature: 'AA',
      userHandle: null,
    },
    clientExtensionResults: {},
  };
}

function verificationStubs() {
  let publicKeyByte = 41;
  return {
    async verifyRegistrationResponseImpl({ response, expectedChallenge, expectedOrigin, expectedRPID }) {
      const clientData = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8'));
      assert.equal(clientData.challenge, expectedChallenge);
      return {
        verified: true,
        registrationInfo: {
          credential: {
            id: response.id,
            publicKey: Buffer.alloc(65, publicKeyByte++),
            counter: 0,
          },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          userVerified: true,
          origin: expectedOrigin,
          rpID: expectedRPID,
        },
      };
    },
    async verifyAuthenticationResponseImpl({ response, expectedOrigin, expectedRPID }) {
      return {
        verified: true,
        authenticationInfo: {
          credentialID: response.id,
          newCounter: 1,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          userVerified: true,
          origin: expectedOrigin,
          rpID: expectedRPID,
        },
      };
    },
  };
}

test('bootstrap, credential rotation, two passkeys, login, and step-up work as one-shot server-side flow', async () => {
  const repository = await makeRepository();
  const service = createAdminAuthService({
    repository,
    config: AUTH_CONFIG,
    now: () => NOW,
    ...verificationStubs(),
  });
  try {
    await assert.rejects(service.bootstrap({
      bootstrapKey: AUTH_CONFIG.bootstrapKey,
      origin: 'https://attacker.example',
      clientKey: '203.0.113.8',
    }), { code: 'ORIGIN_FORBIDDEN' });

    const bootstrapped = await service.bootstrap({
      bootstrapKey: AUTH_CONFIG.bootstrapKey,
      origin: ORIGIN,
      clientKey: '203.0.113.8',
    });
    assert.equal(bootstrapped.status, 201);
    assert.match(bootstrapped.body.initialCredentials.username, /^admin-[a-f0-9]{18}$/);
    assert.ok(bootstrapped.body.initialCredentials.password.length >= 32);
    assert.equal(bootstrapped.body.stage, 'rotate_credentials');
    assert.ok(bootstrapped.sessionTokens.token);
    await assert.rejects(service.bootstrap({
      bootstrapKey: AUTH_CONFIG.bootstrapKey,
      origin: ORIGIN,
      clientKey: '203.0.113.8',
    }), { code: 'BOOTSTRAP_ALREADY_CLAIMED' });

    const rotated = await service.changeCredentials({
      sessionToken: bootstrapped.sessionTokens.token,
      username: 'primary-operator',
      password: 'correct horse battery staple for the panel',
      origin: ORIGIN,
    });
    assert.equal(rotated.body.stage, 'enroll_passkeys');
    assert.equal(await service.getSession({ sessionToken: bootstrapped.sessionTokens.token }).then(({ body }) => body.stage), 'anonymous');
    let sessionToken = rotated.sessionTokens.token;

    const register = async (id, label) => {
      const started = await service.beginRegistration({ sessionToken, origin: ORIGIN, label });
      const response = webauthnResponse({
        challenge: started.body.options.challenge,
        type: 'webauthn.create',
        id,
      });
      return service.finishRegistration({ sessionToken, origin: ORIGIN, response, label });
    };

    const firstPasskey = await register('cGFzc2tleS1wcmltYXJ5', 'Primary passkey');
    assert.equal(firstPasskey.body.passkeysRegistered, 1);
    assert.equal(firstPasskey.body.passkeysRemaining, 1);
    assert.equal(firstPasskey.body.stage, 'enroll_passkeys');

    const secondPasskey = await register('cGFzc2tleS1yZWNvdmVyeQ', 'Recovery passkey');
    assert.equal(secondPasskey.body.passkeysRegistered, 2);
    assert.equal(secondPasskey.body.passkeysRemaining, 0);
    assert.equal(secondPasskey.body.stage, 'authenticated');
    assert.ok(secondPasskey.sessionTokens);
    sessionToken = secondPasskey.sessionTokens.token;
    assert.equal((await service.getSession({ sessionToken })).body.stage, 'authenticated');

    const login = await service.login({
      username: 'primary-operator',
      password: 'correct horse battery staple for the panel',
      origin: ORIGIN,
      clientKey: '203.0.113.8',
    });
    assert.equal(login.body.stage, 'verify_passkey');
    const loginToken = login.sessionTokens.token;
    const authenticationOptions = await service.beginAuthentication({
      sessionToken: loginToken,
      origin: ORIGIN,
      purpose: 'login',
    });
    const authenticationResponse = webauthnResponse({
      challenge: authenticationOptions.body.options.challenge,
      type: 'webauthn.get',
      id: 'cGFzc2tleS1wcmltYXJ5',
    });
    const completedLogin = await service.finishAuthentication({
      sessionToken: loginToken,
      origin: ORIGIN,
      response: authenticationResponse,
      purpose: 'login',
      clientKey: '203.0.113.8',
    });
    assert.equal(completedLogin.body.stage, 'authenticated');
    assert.ok(completedLogin.sessionTokens);
    assert.equal((await service.getSession({ sessionToken: loginToken })).body.stage, 'anonymous');
    sessionToken = completedLogin.sessionTokens.token;

    const stepUpOptions = await service.beginStepUp({ sessionToken, origin: ORIGIN });
    const stepUpResponse = webauthnResponse({
      challenge: stepUpOptions.body.options.challenge,
      type: 'webauthn.get',
      id: 'cGFzc2tleS1yZWNvdmVyeQ',
    });
    const steppedUp = await service.finishStepUp({
      sessionToken,
      origin: ORIGIN,
      response: stepUpResponse,
      clientKey: '203.0.113.8',
    });
    assert.equal(steppedUp.body.stage, 'step_up_complete');
    assert.equal(steppedUp.sessionTokens, undefined);
    assert.ok((await service.getSession({ sessionToken })).body.stepUpExpiresAt);
  } finally {
    await repository.close();
  }
});

test('auth HTTP route sets secure host cookies, requires CSRF, and never exposes the session token in JSON', async () => {
  const repository = await makeRepository();
  const service = createAdminAuthService({ repository, config: AUTH_CONFIG, now: () => new Date() });
  const handler = createAdminAuthHandler({ service, repository, config: AUTH_CONFIG });
  try {
    async function invoke(method, url, { headers = {}, body } = {}) {
      const result = {};
      const req = { method, url, headers, body, resume() {} };
      const res = {
        writeHead(status, responseHeaders) {
          result.status = status;
          result.headers = responseHeaders;
        },
        end(content) { result.body = content; },
      };
      await handler(req, res);
      result.json = JSON.parse(result.body);
      return result;
    }

    const bootstrap = await invoke('POST', '/api/auth/bootstrap', {
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        'x-panel-bootstrap-key': AUTH_CONFIG.bootstrapKey,
      },
      body: {},
    });
    assert.equal(bootstrap.status, 201);
    assert.match(bootstrap.headers['cache-control'], /no-store/);
    assert.equal(bootstrap.headers['set-cookie'].length, 2);
    assert.match(bootstrap.headers['set-cookie'][0], /^__Host-panel_session=.*HttpOnly.*Secure/);
    assert.match(bootstrap.headers['set-cookie'][1], /^__Host-panel_csrf=.*Secure/);
    assert.equal(JSON.stringify(bootstrap.json).includes('sessionTokens'), false);
    const sessionCookie = bootstrap.headers['set-cookie'][0].split(';', 1)[0];
    const csrfCookie = bootstrap.headers['set-cookie'][1].split(';', 1)[0];
    const cookie = `${sessionCookie}; ${csrfCookie}`;

    const getSession = await invoke('GET', '/api/auth/session', { headers: { cookie } });
    assert.equal(getSession.status, 200);
    assert.equal(getSession.json.stage, 'rotate_credentials');

    const blocked = await invoke('POST', '/api/auth/credentials', {
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: { username: 'new-operator', password: 'a sufficiently long panel password' },
    });
    assert.equal(blocked.status, 403);
    assert.deepEqual(blocked.json, { error: 'CSRF_INVALID' });

    const accepted = await invoke('POST', '/api/auth/credentials', {
      headers: {
        origin: ORIGIN,
        cookie,
        'content-type': 'application/json',
        'x-csrf-token': csrfCookie.slice(csrfCookie.indexOf('=') + 1),
      },
      body: { username: 'new-operator', password: 'a sufficiently long panel password' },
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.stage, 'enroll_passkeys');
    assert.equal(accepted.headers['set-cookie'].length, 2);
    assert.doesNotMatch(accepted.body, /argon2|passwordHash|sessionToken/);
  } finally {
    await repository.close();
  }
});

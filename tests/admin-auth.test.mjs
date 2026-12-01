import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertExpectedOrigin,
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  createSessionSecrets,
  generateInitialAdminCredentials,
  hashAdminPassword,
  hashCsrfToken,
  hashSessionToken,
  loadAdminAuthConfig,
  verifyAdminPassword,
  verifyBootstrapKey,
} from '../src/security/admin-auth.mjs';

const BASE_ENV = {
  NODE_ENV: 'production',
  PANEL_BASE_URL: 'https://panel.example.vercel.app',
  WEBAUTHN_RP_ID: 'panel.example.vercel.app',
  PANEL_BOOTSTRAP_KEY: 'A'.repeat(48),
  AUTH_RATE_LIMIT_SECRET: 'R'.repeat(48),
};

test('Argon2id password hashing enforces a strong input and never stores plaintext', async () => {
  const password = 'correct horse battery staple 2026';
  const passwordHash = await hashAdminPassword(password);
  assert.match(passwordHash, /^\$argon2id\$/);
  assert.notEqual(passwordHash, password);
  assert.equal(await verifyAdminPassword(password, passwordHash), true);
  assert.equal(await verifyAdminPassword('not-the-password', passwordHash), false);
  assert.equal(await verifyAdminPassword(password, 'not-an-argon-hash'), false);
  await assert.rejects(hashAdminPassword('short'), { code: 'PASSWORD_INVALID' });
});

test('initial credentials and session tokens are random, distinct, and hashable', () => {
  const first = generateInitialAdminCredentials();
  const second = generateInitialAdminCredentials();
  assert.match(first.username, /^admin-[a-f0-9]{18}$/);
  assert.ok(Buffer.byteLength(first.password, 'utf8') >= 32);
  assert.notEqual(first.username, second.username);
  assert.notEqual(first.password, second.password);

  const tokens = createSessionSecrets();
  assert.notEqual(tokens.sessionToken, tokens.csrfToken);
  assert.equal(hashSessionToken(tokens.sessionToken).length, 32);
  assert.equal(hashCsrfToken(tokens.csrfToken).length, 32);
  assert.notEqual(hashSessionToken(tokens.sessionToken).toString('hex'), tokens.sessionToken);
});

test('bootstrap key and request origin checks fail closed', () => {
  const expected = BASE_ENV.PANEL_BOOTSTRAP_KEY;
  assert.equal(verifyBootstrapKey(expected, expected), true);
  assert.equal(verifyBootstrapKey(`${expected}x`, expected), false);
  assert.equal(verifyBootstrapKey('short', expected), false);
  assert.throws(() => assertExpectedOrigin('https://evil.example', 'https://panel.example.vercel.app'), {
    code: 'ORIGIN_FORBIDDEN',
  });
  assert.doesNotThrow(() => assertExpectedOrigin('https://panel.example.vercel.app', 'https://panel.example.vercel.app'));
});

test('WebAuthn config requires the exact HTTPS host as RP ID and fails closed without it', () => {
  const config = loadAdminAuthConfig(BASE_ENV);
  assert.equal(config.origin, 'https://panel.example.vercel.app');
  assert.equal(config.rpId, 'panel.example.vercel.app');
  assert.equal(config.secureCookies, true);
  assert.throws(() => loadAdminAuthConfig({ ...BASE_ENV, WEBAUTHN_RP_ID: 'vercel.app' }), {
    code: 'ADMIN_AUTH_CONFIGURATION_INVALID',
  });
  assert.throws(() => loadAdminAuthConfig({ ...BASE_ENV, PANEL_BASE_URL: 'http://panel.example.vercel.app' }), {
    code: 'ADMIN_AUTH_CONFIGURATION_INVALID',
  });
  assert.throws(() => loadAdminAuthConfig({ ...BASE_ENV, PANEL_BASE_URL: undefined }), {
    code: 'ADMIN_AUTH_CONFIGURATION_INVALID',
  });
});

test('WebAuthn registration/authentication options enforce user verification and configured RP ID', async () => {
  const config = loadAdminAuthConfig(BASE_ENV);
  const registration = await createPasskeyRegistrationOptions({
    config,
    userId: 'admin-id-1',
    username: 'admin-qa',
    existingCredentials: [{ credentialId: 'ZHVtbXktY3JlZGVudGlhbA', transports: ['internal'] }],
  });
  assert.equal(registration.rp.id, config.rpId);
  assert.equal(registration.user.name, 'admin-qa');
  assert.equal(registration.authenticatorSelection.userVerification, 'required');
  assert.equal(registration.excludeCredentials.length, 1);
  assert.ok(registration.challenge.length > 20);

  const authentication = await createPasskeyAuthenticationOptions({
    config,
    credentials: [{ credentialId: 'ZHVtbXktY3JlZGVudGlhbA', transports: ['internal'] }],
  });
  assert.equal(authentication.rpId, config.rpId);
  assert.equal(authentication.userVerification, 'required');
  assert.equal(authentication.allowCredentials.length, 1);
  assert.ok(authentication.challenge.length > 20);
});

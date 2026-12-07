import test from 'node:test';
import assert from 'node:assert/strict';

import {
  completeQrLoginWithPassword,
  pollQrLogin,
  mtprotoUserId,
  qrLoginUrl,
  requestQrLogin,
  resolveMtprotoCredentials,
} from '../src/integrations/mtproto-session.mjs';
import { createMtprotoPublisher, createPublisherFromEnv } from '../src/integrations/mtproto-publisher.mjs';
import { createOwnerSessionService } from '../src/services/owner-session-service.mjs';
import { createOwnerLoginStateCodec, OWNER_LOGIN_COOKIE } from '../src/security/owner-login-state.mjs';
import { TelegramBotApi, TelegramBotApiError } from '../src/integrations/telegram-bot-api.mjs';
import { ApplicationError } from '../src/domain/errors.mjs';

const API_ID = 12_345_678;
const API_HASH = 'a'.repeat(32);
const OWNER_ID = '777001';

function rpcError(errorMessage) {
  const error = new Error(errorMessage);
  error.errorMessage = errorMessage;
  return error;
}

function createFakeClient(overrides = {}) {
  const { invoke: userInvoke, ...rest } = overrides;
  const client = {
    session: {
      save: () => 'saved-session-string-not-a-secret-placeholder',
      setDC(dcId, ip, port) {
        client.dc = { dcId, ip, port };
      },
    },
    disconnected: false,
    connected: false,
    switchedDc: null,
    resolvedPeers: [],
    dialogsLoaded: false,
    async connect() {
      client.connected = true;
    },
    async invoke(...args) {
      // GramJS throws "Cannot send requests while disconnected" without connect().
      if (client.connected !== true) throw new Error('invoke before connect');
      if (userInvoke) return userInvoke(...args);
      throw new Error('invoke not stubbed');
    },
    async _switchDC(dcId) {
      client.switchedDc = dcId;
    },
    async signInWithPassword() {
      return { id: 777001 };
    },
    async getMe() {
      return { id: 777001 };
    },
    // A real GramJS client turns a numeric id into an InputPeer through its
    // entity cache (empty for a fresh session) and then over the network.
    async getInputEntity(peer) {
      client.resolvedPeers.push(peer);
      return peer;
    },
    async getDialogs() {
      client.dialogsLoaded = true;
      return [];
    },
    async disconnect() {
      client.disconnected = true;
    },
    ...rest,
  };
  return client;
}

const loginToken = (token, expires = Math.floor(Date.now() / 1000) + 30) => ({
  className: 'auth.LoginToken',
  token: Buffer.from(token, 'utf8'),
  expires,
});
const loginSuccess = () => ({
  className: 'auth.LoginTokenSuccess',
  authorization: { className: 'auth.Authorization', user: { id: 777001 } },
});

test('credential resolution: Telegram Desktop default, env override, fail-closed on bad override', () => {
  const fallback = resolveMtprotoCredentials({});
  assert.equal(fallback.source, 'desktop_default');
  assert.equal(fallback.apiId, 2040);
  assert.match(fallback.apiHash, /^[0-9a-f]{32}$/);
  // Regression: the default hash was a different 32-hex string, so Telegram
  // answered API_ID_INVALID and the QR login could never start.
  assert.equal(fallback.apiHash, 'b18441a1ff607e10a989891a5462e627');

  const override = resolveMtprotoCredentials({
    TELEGRAM_API_ID: '12345678',
    TELEGRAM_API_HASH: API_HASH,
  });
  assert.equal(override.source, 'env');
  assert.equal(override.apiId, 12345678);

  assert.throws(
    () => resolveMtprotoCredentials({ TELEGRAM_API_ID: '12345678', TELEGRAM_API_HASH: 'zz' }),
    TypeError,
  );
  assert.throws(
    () => resolveMtprotoCredentials({ TELEGRAM_API_ID: 'not-a-number', TELEGRAM_API_HASH: API_HASH }),
    TypeError,
  );
});

test('QR login: request mints a token, poll waits, scan connects — each step a fresh client', async () => {
  const calls = [];
  const clients = [];
  const clientFactory = async ({ sessionString }) => {
    const client = createFakeClient({
      async invoke(request) {
        calls.push(request.className);
        if (request.className === 'auth.ExportLoginToken') {
          assert.ok(typeof sessionString === 'string');
          if (calls.filter((c) => c === 'auth.ExportLoginToken').length === 1) {
            return loginToken('first-qr-token');
          }
          return loginToken('rotated-qr-token');
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    clients.push(client);
    return client;
  };

  const started = await requestQrLogin({ apiId: API_ID, apiHash: API_HASH, clientFactory });
  assert.equal(started.status, 'qr');
  assert.equal(started.token, Buffer.from('first-qr-token').toString('base64url'));
  assert.ok(started.expiresAt > Date.now());
  assert.ok(started.sessionString.length > 0);
  assert.equal(clients[0].connected, true, 'connect() must run before invoke (GramJS requirement)');
  assert.equal(clients[0].disconnected, true);
  assert.equal(qrLoginUrl(started.token), `tg://login?token=${started.token}`);

  const waiting = await pollQrLogin({
    apiId: API_ID, apiHash: API_HASH, sessionString: started.sessionString, clientFactory,
  });
  assert.equal(waiting.status, 'qr'); // low-level step; the service maps it to 'waiting'
  assert.equal(waiting.token, Buffer.from('rotated-qr-token').toString('base64url'));
  assert.equal(clients[1].disconnected, true);

  // Third export returns success once the phone confirmed the scan.
  const connectedFactory = async () => createFakeClient({
    async invoke(request) {
      if (request.className === 'auth.ExportLoginToken') return loginSuccess();
      throw new Error(`unexpected ${request.className}`);
    },
  });
  const connected = await pollQrLogin({
    apiId: API_ID, apiHash: API_HASH,
    sessionString: started.sessionString, clientFactory: connectedFactory,
  });
  assert.equal(connected.status, 'connected');
  assert.equal(connected.ownerUserId, OWNER_ID);
  assert.ok(connected.sessionString.length > 0);
});

test('QR login migrates to the account home DC on a brand-new auth key', async () => {
  const events = [];
  const factoryCalls = [];
  const clients = [];
  const clientFactory = async ({ sessionString, useWss }) => {
    factoryCalls.push({ sessionString, useWss });
    const onHomeDc = clients.length === 1;
    const client = createFakeClient({
      session: {
        save: () => (onHomeDc ? 'home-dc-session-string' : 'export-dc-session-string'),
        setDC(dcId, ip, port) {
          client.dc = { dcId, ip, port };
        },
      },
      async invoke(request) {
        events.push(request.className);
        if (request.className === 'help.GetConfig') {
          return {
            dcOptions: [
              { id: 4, ipAddress: '149.154.167.91', port: 443, ipv6: false },
              { id: 2, ipAddress: '149.154.167.52', port: 443, ipv6: false, mediaOnly: true },
              { id: 2, ipAddress: '149.154.167.53', port: 443, ipv6: false, tcpoOnly: true },
              { id: 2, ipAddress: '149.154.167.51', port: 443, ipv6: false },
              { id: 2, ipAddress: '2001:67c:4e8:f004::a', port: 443, ipv6: true },
            ],
          };
        }
        if (request.className === 'auth.ExportLoginToken') {
          return { className: 'auth.LoginTokenMigrateTo', dcId: 2, token: Buffer.from('migrate-token') };
        }
        if (request.className === 'auth.ImportLoginToken') {
          assert.equal(request.token.toString(), 'migrate-token', 'the migrated token is imported');
          return loginSuccess();
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    clients.push(client);
    return client;
  };

  const outcome = await pollQrLogin({
    apiId: API_ID, apiHash: API_HASH, sessionString: 'export-dc-session-string', clientFactory,
  });
  assert.equal(outcome.status, 'connected');
  assert.equal(outcome.ownerUserId, OWNER_ID);
  assert.equal(outcome.migratedToDc, 2);
  // The session that gets stored is the one created on the account's home DC.
  assert.equal(outcome.sessionString, 'home-dc-session-string');
  // Regression: GramJS' own _switchDC on a StringSession clears the auth key, but
  // connect() → session.load() restores the original key from the string, so the new
  // DC receives the old DC's key, never answers, and every poll fails with
  // MTProto_CONNECT_FAILED. The new DC must get a fresh session and a fresh key.
  assert.equal(clients[0].switchedDc, null, '_switchDC must not be used on a StringSession');
  assert.deepEqual(factoryCalls.map((call) => call.sessionString), ['export-dc-session-string', '']);
  assert.deepEqual(clients[1].dc, { dcId: 2, ip: '149.154.167.51', port: 443 });
  assert.deepEqual(events, ['auth.ExportLoginToken', 'help.GetConfig', 'auth.ImportLoginToken']);
  assert.equal(clients[0].disconnected, true);
  assert.equal(clients[1].disconnected, true);
});

test('a DC migration that cannot finish says where it failed', async () => {
  const originalError = console.error;
  console.error = () => {};
  const timeouts = { connectMs: 40, invokeMs: 40, disconnectMs: 40 };
  try {
    // The new DC never answers: the failure must name the migration, the DC and the port.
    const hungOnHomeDc = async ({ sessionString }) => (sessionString === ''
      ? createFakeClient({ async connect() { await new Promise(() => {}); } })
      : createFakeClient({
        async invoke(request) {
          if (request.className === 'help.GetConfig') {
            return { dcOptions: [{ id: 2, ipAddress: '149.154.167.51', port: 443, ipv6: false }] };
          }
          if (request.className === 'auth.ExportLoginToken') {
            return { className: 'auth.LoginTokenMigrateTo', dcId: 2, token: Buffer.from('m') };
          }
          throw new Error(`unexpected ${request.className}`);
        },
      }));
    await assert.rejects(
      () => pollQrLogin({
        apiId: API_ID, apiHash: API_HASH, sessionString: 'export-dc', clientFactory: hungOnHomeDc, timeouts,
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED'
        && error.phase === 'migrate'
        && error.dcId === 2
        && error.transport === 'port443'
        && error.cause === 'TIMEOUT',
    );

    // The target DC is not in the config at all: a failed step, not a hung one.
    const unknownDc = async () => createFakeClient({
      async invoke(request) {
        if (request.className === 'help.GetConfig') return { dcOptions: [{ id: 4, ipAddress: '149.154.167.91' }] };
        if (request.className === 'auth.ExportLoginToken') {
          return { className: 'auth.LoginTokenMigrateTo', dcId: 2, token: Buffer.from('m') };
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    await assert.rejects(
      () => pollQrLogin({ apiId: API_ID, apiHash: API_HASH, sessionString: 'export-dc', clientFactory: unknownDc }),
      (error) => error.code === 'OWNER_QR_FAILED' && error.phase === 'migrate' && error.dcId === 2,
    );
  } finally {
    console.error = originalError;
  }
});

test('a connect failure records its port and cause for the audit trail', async () => {
  const originalError = console.error;
  console.error = () => {};
  const timeouts = { connectMs: 40, invokeMs: 40, disconnectMs: 40 };
  try {
    // A transport error on both ports: the last attempt's port and the syscall name.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID, apiHash: API_HASH, timeouts,
        clientFactory: async () => createFakeClient({
          async connect() {
            const error = new Error('connect ECONNREFUSED 149.154.167.91:443');
            error.code = 'ECONNREFUSED';
            throw error;
          },
        }),
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED'
        && error.phase === 'connect'
        && error.transport === 'port80'
        && error.cause === 'ECONNREFUSED',
    );

    // connect() resolved without a socket (GramJS reports this instead of throwing).
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID, apiHash: API_HASH, timeouts, transport: 'wss',
        clientFactory: async () => createFakeClient({ async connect() { return false; } }),
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED'
        && error.transport === 'port443'
        && error.cause === 'NOT_CONNECTED',
    );

    // A socket that never answers is our own bound, not a transport error.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID, apiHash: API_HASH, timeouts, transport: 'wss',
        clientFactory: async () => createFakeClient({ async connect() { await new Promise(() => {}); } }),
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED'
        && error.transport === 'port443'
        && error.cause === 'TIMEOUT',
    );
  } finally {
    console.error = originalError;
  }
});

test('a scanned QR on a 2FA account asks for the cloud password, and the password step finishes it', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    // Telegram accepts the scan but will not hand over the authorization until the
    // cloud password is checked on the same auth session (GramJS' own QR login
    // catches the same error and falls back to its password step).
    const calls = [];
    const pending = createFakeClient({
      session: { save: () => 'password-pending-session', setDC() {} },
      async invoke(request) {
        calls.push(request.className);
        if (request.className === 'auth.ExportLoginToken') throw rpcError('SESSION_PASSWORD_NEEDED');
        if (request.className === 'account.GetPassword') {
          return { className: 'account.Password', hint: 'the hint', srpId: 7 };
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    const required = await pollQrLogin({
      apiId: API_ID, apiHash: API_HASH, sessionString: 'export-dc-session',
      clientFactory: async () => pending,
    });
    // A normal outcome the panel can act on, not an error it has to guess at.
    assert.equal(required.status, 'password_required');
    assert.equal(required.sessionString, 'password-pending-session');
    assert.equal(required.hint, 'the hint');
    assert.equal(required.migratedToDc, null);
    assert.deepEqual(calls, ['auth.ExportLoginToken', 'account.GetPassword']);
    assert.equal(pending.disconnected, true);

    // The password step: account.getPassword → SRP proof → auth.checkPassword.
    const passwordCalls = [];
    const srpInputs = [];
    const finishing = createFakeClient({
      session: { save: () => 'authorized-session', setDC() {} },
      async invoke(request) {
        passwordCalls.push(request.className);
        if (request.className === 'account.GetPassword') {
          return { className: 'account.Password', hint: 'the hint', srpId: 7 };
        }
        if (request.className === 'auth.CheckPassword') {
          assert.equal(request.password, 'srp-proof');
          return { className: 'auth.Authorization', user: { id: 777001 } };
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    const connected = await completeQrLoginWithPassword({
      apiId: API_ID,
      apiHash: API_HASH,
      sessionString: required.sessionString,
      password: 'cloud-password-sentinel',
      clientFactory: async () => finishing,
      srpCheck: async (state, password) => {
        srpInputs.push({ srpId: state.srpId, password });
        return 'srp-proof';
      },
    });
    assert.equal(connected.status, 'connected');
    assert.equal(connected.ownerUserId, OWNER_ID);
    assert.equal(connected.sessionString, 'authorized-session');
    assert.deepEqual(passwordCalls, ['account.GetPassword', 'auth.CheckPassword']);
    // The plain password reaches the SRP step and nothing else — not the outcome,
    // not the session string, not the request that goes to Telegram.
    assert.deepEqual(srpInputs, [{ srpId: 7, password: 'cloud-password-sentinel' }]);
    assert.equal(JSON.stringify(connected).includes('cloud-password-sentinel'), false);
    assert.equal(finishing.disconnected, true);

    // A wrong password is its own code and never ends the login session.
    const wrong = createFakeClient({
      async invoke(request) {
        if (request.className === 'account.GetPassword') return { className: 'account.Password', srpId: 7 };
        if (request.className === 'auth.CheckPassword') throw rpcError('PASSWORD_HASH_INVALID');
        throw new Error(`unexpected ${request.className}`);
      },
    });
    await assert.rejects(
      () => completeQrLoginWithPassword({
        apiId: API_ID, apiHash: API_HASH, sessionString: 'pending', password: 'wrong-password-sentinel',
        clientFactory: async () => wrong, srpCheck: async () => 'srp-proof',
      }),
      (error) => error.code === 'OWNER_PASSWORD_INVALID' && error.status === 400
        && error.rpc === 'PASSWORD_HASH_INVALID' && error.phase === 'password',
    );

    // The pending QR login is gone: only a new QR can continue.
    const gone = createFakeClient({
      async invoke(request) {
        if (request.className === 'account.GetPassword') return { className: 'account.Password', srpId: 7 };
        if (request.className === 'auth.CheckPassword') throw rpcError('SESSION_PASSWORD_NEEDED');
        throw new Error(`unexpected ${request.className}`);
      },
    });
    await assert.rejects(
      () => completeQrLoginWithPassword({
        apiId: API_ID, apiHash: API_HASH, sessionString: 'pending', password: 'cloud-password-sentinel',
        clientFactory: async () => gone, srpCheck: async () => 'srp-proof',
      }),
      (error) => error.code === 'OWNER_QR_RESTART' && error.status === 409,
    );

    // The SRP challenge is single-use: a fresh one is the documented retry.
    let checks = 0;
    const retry = createFakeClient({
      async invoke(request) {
        if (request.className === 'account.GetPassword') {
          return { className: 'account.Password', srpId: 7 + checks };
        }
        if (request.className === 'auth.CheckPassword') {
          checks += 1;
          if (checks === 1) throw rpcError('SRP_ID_INVALID');
          return { className: 'auth.Authorization', user: { id: 777001 } };
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    const retried = await completeQrLoginWithPassword({
      apiId: API_ID, apiHash: API_HASH, sessionString: 'pending', password: 'cloud-password-sentinel',
      clientFactory: async () => retry, srpCheck: async () => 'srp-proof',
    });
    assert.equal(retried.status, 'connected');
    assert.equal(checks, 2, 'the second challenge is fetched and used');

    // An empty password never opens a socket.
    await assert.rejects(
      () => completeQrLoginWithPassword({
        apiId: API_ID, apiHash: API_HASH, sessionString: 'pending', password: '',
        clientFactory: async () => { throw new Error('must not connect'); },
      }),
      (error) => error.code === 'OWNER_PASSWORD_INVALID' && error.status === 400,
    );
  } finally {
    console.error = originalError;
  }
});

test('after a DC migration the cloud password is checked on the home-DC session', async () => {
  const clients = [];
  const clientFactory = async () => {
    const onHomeDc = clients.length === 1;
    const client = createFakeClient({
      session: {
        save: () => (onHomeDc ? 'home-dc-pending-session' : 'export-dc-session'),
        setDC() {},
      },
      async invoke(request) {
        if (request.className === 'help.GetConfig') {
          return { dcOptions: [{ id: 2, ipAddress: '149.154.167.51', port: 443, ipv6: false }] };
        }
        if (request.className === 'auth.ExportLoginToken') {
          return { className: 'auth.LoginTokenMigrateTo', dcId: 2, token: Buffer.from('m') };
        }
        if (request.className === 'auth.ImportLoginToken') throw rpcError('SESSION_PASSWORD_NEEDED');
        if (request.className === 'account.GetPassword') {
          return { className: 'account.Password', hint: 'home hint' };
        }
        throw new Error(`unexpected ${request.className}`);
      },
    });
    clients.push(client);
    return client;
  };
  const required = await pollQrLogin({
    apiId: API_ID, apiHash: API_HASH, sessionString: 'export-dc-session', clientFactory,
  });
  assert.equal(required.status, 'password_required');
  // The password must be checked where the login will live, not on the DC that only
  // exported the token.
  assert.equal(required.sessionString, 'home-dc-pending-session');
  assert.equal(required.hint, 'home hint');
  assert.equal(required.migratedToDc, 2);
});

test('QR login maps Telegram errors and rejects missing session state', async () => {
  const floodFactory = async () => createFakeClient({
    async invoke() { throw rpcError('FLOOD_WAIT_42'); },
  });
  await assert.rejects(
    () => requestQrLogin({ apiId: API_ID, apiHash: API_HASH, clientFactory: floodFactory }),
    (error) => error.code === 'FLOOD_WAIT_42' && error.status === 429,
  );

  const badCredsFactory = async () => createFakeClient({
    async invoke() { throw rpcError('API_ID_INVALID'); },
  });
  await assert.rejects(
    () => requestQrLogin({ apiId: API_ID, apiHash: API_HASH, clientFactory: badCredsFactory }),
    (error) => error.code === 'MTProto_API_CREDENTIALS_INVALID' && error.status === 503,
  );

  await assert.rejects(
    () => pollQrLogin({ apiId: API_ID, apiHash: API_HASH, sessionString: '' }),
    (error) => error.code === 'OWNER_LOGIN_EXPIRED' && error.status === 409,
  );
});

test('owner login state codec seals QR progress and fails closed on tamper/expiry', () => {
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const codec = createOwnerLoginStateCodec({
    secret: 'r'.repeat(48),
    ttlMs: 600_000,
    now: () => clock,
  });
  const encoded = codec.encode({
    phase: 'qr',
    token: 'qr-token-value',
    expiresAt: clock + 30_000,
    sessionString: 'unauthorized-auth-session',
  });
  assert.equal(typeof encoded, 'string');
  assert.ok(!encoded.includes('unauthorized-auth-session'), 'state must be encrypted at rest');
  assert.ok(!encoded.includes('qr-token-value'), 'qr token must be encrypted at rest');

  const decoded = codec.decode(encoded);
  assert.equal(decoded.phase, 'qr');
  assert.equal(decoded.token, 'qr-token-value');
  assert.equal(decoded.sessionString, 'unauthorized-auth-session');

  assert.equal(codec.decode(`${encoded}tamper`), null);
  assert.equal(codec.decode('not.a.cookie'), null);
  clock += 600_001;
  assert.equal(codec.decode(encoded), null, 'expired state is rejected');
  assert.equal(OWNER_LOGIN_COOKIE, 'owner_login_state');
});

test('owner session service: QR start/poll persists to Vault in one transaction, no session leaks', async () => {
  const txCalls = [];
  const client = createFakeClient({
    async invoke(request) {
      if (request.className === 'auth.ExportLoginToken') return loginSuccess();
      throw new Error(`unexpected ${request.className}`);
    },
  });
  const repository = {
    async transaction(fn) {
      txCalls.push('begin');
      const tx = {
        async getOwnerSession() {
          return { status: 'disconnected', ownerUserId: null, hasSession: false };
        },
        async getOwnerVaultSecret() {
          return 'stored-session';
        },
        async createOwnerVaultSecret() {
          return '11111111-1111-4111-8111-111111111111';
        },
        async connectOwnerSession(input) {
          txCalls.push('connect');
          assert.equal(input.ownerUserId, '777001');
          assert.equal(input.vaultSecretId, '11111111-1111-4111-8111-111111111111');
        },
        async disconnectOwnerSession() {
          txCalls.push('disconnect');
          return { status: 'disconnected' };
        },
      };
      return fn(tx);
    },
  };

  // The built-in pair makes login configured without any environment variable.
  const service = createOwnerSessionService({
    repository,
    env: {},
    clientFactory: async () => client,
  });
  const status = await service.status();
  assert.equal(status.loginConfigured, true);
  assert.equal(status.connected, false);

  // A start that immediately returns authorization (scan already confirmed).
  const started = await service.startQrLogin();
  assert.equal(started.status, 'connected');
  assert.equal(started.ownerUserId, '777001');
  assert.equal(Object.hasOwn(started, 'sessionString'), false, 'session string must never leave the service');
  assert.ok(txCalls.includes('connect'));
});

test('owner session service: a 2FA account finishes through the password step, the password is never stored', async () => {
  const seen = [];
  const repository = {
    async transaction(fn) {
      return fn({
        async getOwnerSession() {
          return { status: 'disconnected', ownerUserId: null, hasSession: false };
        },
        async createOwnerVaultSecret({ secret }) {
          seen.push({ vaultSecret: secret });
          return '11111111-1111-4111-8111-111111111111';
        },
        async connectOwnerSession(input) {
          seen.push({ ownerUserId: input.ownerUserId });
        },
      });
    },
  };
  const clientFactory = async ({ sessionString }) => (sessionString === 'export-dc-session'
    ? createFakeClient({
      session: { save: () => 'pending-session', setDC() {} },
      async invoke(request) {
        if (request.className === 'auth.ExportLoginToken') throw rpcError('SESSION_PASSWORD_NEEDED');
        if (request.className === 'account.GetPassword') return { className: 'account.Password', hint: 'the hint' };
        throw new Error(`unexpected ${request.className}`);
      },
    })
    : createFakeClient({
      session: { save: () => 'authorized-session', setDC() {} },
      async invoke(request) {
        if (request.className === 'account.GetPassword') return { className: 'account.Password', srpId: 7 };
        if (request.className === 'auth.CheckPassword') {
          return { className: 'auth.Authorization', user: { id: 777001 } };
        }
        throw new Error(`unexpected ${request.className}`);
      },
    }));
  const service = createOwnerSessionService({
    repository,
    env: {},
    clientFactory,
    srpCheck: async () => 'srp-proof',
  });

  const pending = await service.pollQrLogin({
    phase: 'qr', token: 'qr-token', expiresAt: Date.now() + 30_000, sessionString: 'export-dc-session',
  });
  assert.equal(pending.status, 'password_required');
  assert.equal(pending.hint, 'the hint');
  // The state the password step continues with is the auth session Telegram asked
  // the password on.
  assert.equal(pending.state.sessionString, 'pending-session');
  assert.equal(pending.state.token, 'qr-token');
  assert.equal(seen.length, 0, 'nothing is stored before the password is accepted');

  const connected = await service.completeQrLoginWithPassword(pending.state, 'cloud-password-sentinel');
  assert.equal(connected.status, 'connected');
  assert.equal(connected.ownerUserId, '777001');
  assert.equal(Object.hasOwn(connected, 'sessionString'), false, 'session string must never leave the service');
  assert.deepEqual(seen, [{ vaultSecret: 'authorized-session' }, { ownerUserId: '777001' }]);
  assert.equal(JSON.stringify(seen).includes('cloud-password-sentinel'), false);

  await assert.rejects(
    () => service.completeQrLoginWithPassword(null, 'cloud-password-sentinel'),
    (error) => error.code === 'OWNER_LOGIN_EXPIRED' && error.status === 409,
  );
});

test('owner session service fails closed on invalid credential override', async () => {
  const repository = {
    async transaction(fn) {
      return fn({
        async getOwnerSession() { return { status: 'disconnected', hasSession: false }; },
      });
    },
  };
  const service = createOwnerSessionService({
    repository,
    env: { TELEGRAM_API_ID: 'garbage', TELEGRAM_API_HASH: 'zz' },
    clientFactory: async () => {
      throw new Error('network must not be touched when unconfigured');
    },
  });
  const status = await service.status();
  assert.equal(status.loginConfigured, false);
  await assert.rejects(
    () => service.startQrLogin(),
    (error) => error instanceof ApplicationError
      && error.code === 'MTProto_NOT_CONFIGURED'
      && error.status === 503,
  );
});

test('publisher fails closed when send-as proof, owner identity or destination is wrong', async () => {
  const submission = {
    id: '11111111-1111-4111-8111-111111111111',
    state: 'approved',
    sourceChatId: '-1002223334445',
    sourceMessageIds: ['55'],
    stagingChatId: '-1002223334445',
    stagingMessageIds: ['55'],
    contentKind: 'text',
  };
  const destination = {
    purpose: 'publish',
    chatType: 'channel',
    environment: 'staging',
    chatId: '-1009998887776',
    mtprotoPeerId: '1009998887776',
  };
  const ownerSession = { status: 'connected', ownerUserId: OWNER_ID };

  async function makePublisher(clientOverrides, session = {
    status: 'connected',
    ownerUserId: OWNER_ID,
    sessionString: 'stored-session',
  }) {
    return createMtprotoPublisher({
      apiId: API_ID,
      apiHash: API_HASH,
      sessionLoader: async () => session,
      clientFactory: async () => createFakeClient(clientOverrides),
    });
  }

  const noSession = await makePublisher({}, null);
  await assert.rejects(
    () => noSession.publish({ submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'PUBLISH_BLOCKED_OWNER_SESSION',
  );

  const wrongOwner = await makePublisher({ getMe: async () => ({ id: 424242 }) });
  await assert.rejects(
    () => wrongOwner.publish({ submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'PUBLISH_BLOCKED_OWNER_SESSION',
  );

  const noSendAs = await makePublisher({
    invoke: async (request) => {
      if (request.className === 'channels.GetSendAs') return { peers: [], chats: [] };
      throw new Error(`unexpected ${request.className}`);
    },
  });
  await assert.rejects(
    () => noSendAs.publish({ submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'SEND_AS_CHANNEL_REQUIRED',
  );

  const notAllowed = await makePublisher({
    invoke: async (request) => {
      if (request.className === 'channels.GetSendAs') {
        return {
          peers: [{ peer: { className: 'PeerChannel', channelId: '1009998887776' }, allowed: false }],
          chats: [],
        };
      }
      throw new Error(`unexpected ${request.className}`);
    },
  });
  await assert.rejects(
    () => notAllowed.publish({ submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'SEND_AS_CHANNEL_REQUIRED',
  );

  const flooding = await makePublisher({
    invoke: async (request) => {
      if (request.className === 'channels.GetSendAs') throw rpcError('FLOOD_WAIT_17');
      throw new Error(`unexpected ${request.className}`);
    },
  });
  await assert.rejects(
    () => flooding.publish({ submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'FLOOD_WAIT_17' && error.status === 429,
  );
});

test('publisher forwards with dropAuthor + send-as channel and returns message ids', async () => {
  const seen = [];
  const client = createFakeClient({
    getMe: async () => ({ id: 777001 }),
    async invoke(request) {
      seen.push(request);
      if (request.className === 'channels.GetSendAs') {
        return {
          peers: [{ peer: { className: 'PeerChannel', channelId: '1009998887776' }, allowed: true }],
          chats: [{ className: 'Channel', id: '1009998887776', accessHash: '999' }],
        };
      }
      if (request.className === 'messages.ForwardMessages') {
        return {
          className: 'Updates',
          updates: [{
            className: 'UpdateNewMessage',
            message: { className: 'Message', id: 987654 },
          }],
        };
      }
      throw new Error(`unexpected ${request.className}`);
    },
  });
  const publisher = createMtprotoPublisher({
    apiId: API_ID,
    apiHash: API_HASH,
    sessionLoader: async () => ({ status: 'connected', ownerUserId: OWNER_ID, sessionString: 'stored' }),
    clientFactory: async () => client,
  });
  const submission = {
    id: '22222222-2222-4222-8222-222222222222',
    state: 'publishing',
    sourceChatId: '555001',
    sourceMessageIds: ['42'],
    stagingChatId: '-1002223334445',
    stagingMessageIds: ['55'],
    contentKind: 'sticker',
  };
  const destination = {
    purpose: 'publish',
    chatType: 'channel',
    environment: 'staging',
    chatId: '-1009998887776',
    mtprotoPeerId: '1009998887776',
  };
  const result = await publisher.publish({
    submission,
    destination,
    ownerSession: { status: 'connected', ownerUserId: OWNER_ID },
    expectedOwnerUserId: OWNER_ID,
    now: 1_764_600_000_000,
  });
  assert.deepEqual(result.messageIds, [987654]);
  assert.equal(result.peerId, '1009998887776');
  assert.equal(result.ownerUserId, OWNER_ID);
  assert.equal(result.sendAsVerifiedAt, 1_764_600_000_000);

  const forward = seen.find((request) => request.className === 'messages.ForwardMessages');
  assert.ok(forward);
  assert.equal(forward.dropAuthor, true);
  assert.equal(forward.toPeer, -1009998887776);
  assert.equal(forward.fromPeer, -1002223334445);
  assert.deepEqual(forward.id, [55]);
  assert.equal(forward.sendAs.className, 'Channel');
  assert.ok(Array.isArray(forward.randomId) && forward.randomId.length === 1);
  assert.equal(typeof forward.randomId[0], 'bigint');
  // Both chats were resolved to input peers before any RPC — a bare numeric id
  // is not enough for a fresh session whose entity cache is empty.
  assert.deepEqual(client.resolvedPeers, [-1009998887776, -1002223334445]);
  assert.equal(client.dialogsLoaded, false, 'a cache hit must not load the dialog list');
});

test('publisher primes the entity cache with dialogs and stays retryable when a peer cannot be resolved', async () => {
  const submission = {
    id: '33333333-3333-4333-8333-333333333333',
    state: 'publishing',
    sourceChatId: '-1002223334445',
    sourceMessageIds: ['55'],
    stagingChatId: '-1002223334445',
    stagingMessageIds: ['55'],
    contentKind: 'text',
  };
  const destination = {
    purpose: 'publish',
    chatType: 'channel',
    environment: 'staging',
    chatId: '-1009998887776',
    mtprotoPeerId: '1009998887776',
  };
  const ownerSession = { status: 'connected', ownerUserId: OWNER_ID };
  const sendAs = {
    peers: [{ peer: { className: 'PeerChannel', channelId: '1009998887776' }, allowed: true }],
    chats: [{ className: 'Channel', id: '1009998887776', accessHash: '999' }],
  };
  const forwarded = {
    className: 'Updates',
    updates: [{ className: 'UpdateNewMessage', message: { className: 'Message', id: 987654 } }],
  };
  const sessionLoader = async () => ({
    status: 'connected', ownerUserId: OWNER_ID, sessionString: 'stored-session',
  });

  // (a) The first lookup misses the empty cache; loading the dialogs primes it.
  const primed = createFakeClient({
    async invoke(request) {
      if (request.className === 'channels.GetSendAs') return sendAs;
      if (request.className === 'messages.ForwardMessages') return forwarded;
      throw new Error(`unexpected ${request.className}`);
    },
  });
  let lookups = 0;
  primed.getInputEntity = async (peer) => {
    primed.resolvedPeers.push(peer);
    lookups += 1;
    if (lookups === 1) throw new Error('Could not find the input entity');
    return peer;
  };
  const publisher = createMtprotoPublisher({
    apiId: API_ID, apiHash: API_HASH, sessionLoader, clientFactory: async () => primed,
  });
  const result = await publisher.publish({
    submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID, now: 1_764_600_000_000,
  });
  assert.deepEqual(result.messageIds, [987654]);
  assert.equal(primed.dialogsLoaded, true);
  assert.deepEqual(primed.resolvedPeers, [-1009998887776, -1009998887776, -1002223334445]);

  // (b) An unresolvable destination means nothing was sent: the job must stay
  // retryable instead of freezing the submission as publish_uncertain.
  const sent = [];
  const lost = createFakeClient({
    async invoke(request) {
      sent.push(request.className);
      if (request.className === 'channels.GetSendAs') return sendAs;
      throw new Error(`unexpected ${request.className}`);
    },
    async getInputEntity() { throw new Error('Could not find the input entity'); },
    async getDialogs() { throw new Error('network down'); },
  });
  const lostPublisher = createMtprotoPublisher({
    apiId: API_ID, apiHash: API_HASH, sessionLoader, clientFactory: async () => lost,
  });
  await assert.rejects(
    () => lostPublisher.publish({
      submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID, now: 1_764_600_000_000,
    }),
    (error) => error.code === 'PUBLISH_PREFLIGHT_FAILED' && error.status === 503,
  );
  assert.deepEqual(sent, [], 'no forward may be attempted when the destination is unknown');
});

test('createPublisherFromEnv loads the connected owner session through the Vault accessor', async () => {
  const seen = [];
  const client = createFakeClient({
    async invoke(request) {
      if (request.className === 'channels.GetSendAs') {
        return {
          peers: [{ peer: { className: 'PeerChannel', channelId: '1009998887776' }, allowed: true }],
          chats: [{ className: 'Channel', id: '1009998887776', accessHash: '999' }],
        };
      }
      if (request.className === 'messages.ForwardMessages') {
        return {
          className: 'Updates',
          updates: [{ className: 'UpdateNewMessage', message: { className: 'Message', id: 987654 } }],
        };
      }
      throw new Error(`unexpected ${request.className}`);
    },
  });
  let connected = true;
  const repository = {
    async transaction(work) {
      return work({
        // Regression: the loader returned the bare Vault string while loadClient
        // expects { status, ownerUserId, sessionString }, so every publish was
        // blocked with PUBLISH_BLOCKED_OWNER_SESSION.
        async getOwnerSession() {
          return connected
            ? { status: 'connected', ownerUserId: OWNER_ID, hasSession: true }
            : { status: 'disconnected', ownerUserId: null, hasSession: false };
        },
        async getOwnerVaultSecret() { return 'vault-session-string'; },
      });
    },
  };
  const publisher = createPublisherFromEnv({
    repository,
    env: {},
    clientFactory: async (input) => { seen.push(input); return client; },
  });
  const submission = {
    id: '44444444-4444-4444-8444-444444444444',
    state: 'publishing',
    sourceChatId: '-1002223334445',
    sourceMessageIds: ['55'],
    stagingChatId: '-1002223334445',
    stagingMessageIds: ['55'],
    contentKind: 'text',
  };
  const destination = {
    purpose: 'publish',
    chatType: 'channel',
    environment: 'staging',
    chatId: '-1009998887776',
    mtprotoPeerId: '1009998887776',
  };
  const ownerSession = { status: 'connected', ownerUserId: OWNER_ID };
  const result = await publisher.publish({
    submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID, now: 1_764_600_000_000,
  });
  assert.deepEqual(result.messageIds, [987654]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionString, 'vault-session-string');
  assert.equal(seen[0].apiId, 2040, 'the Telegram Desktop pair is the default');

  connected = false;
  await assert.rejects(
    () => publisher.publish({
      submission, destination, ownerSession, expectedOwnerUserId: OWNER_ID, now: 1_764_600_000_000,
    }),
    (error) => error.code === 'PUBLISH_BLOCKED_OWNER_SESSION',
  );
});

test('QR login separates client, connect and RPC failures and falls back from WSS to TCP', async () => {
  const originalError = console.error;
  const logs = [];
  console.error = (line) => logs.push(String(line));
  try {
    // (1) The client could not be built at all (module import, bad options).
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        clientFactory: async () => { throw new Error('Cannot find module telegram'); },
      }),
      (error) => error.code === 'MTProto_CLIENT_UNAVAILABLE' && error.status === 503,
    );

    // (2) Both transports fail to connect.
    const transports = [];
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        clientFactory: async ({ useWss }) => {
          transports.push(useWss);
          return createFakeClient({ async connect() { throw new Error('socket hang up'); } });
        },
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED' && error.status === 502,
    );
    assert.deepEqual(transports, [true, false], 'WSS is tried first, then plain TCP');

    // (3) WSS is blocked but TCP works: the fallback client is used.
    const fallback = await requestQrLogin({
      apiId: API_ID,
      apiHash: API_HASH,
      clientFactory: async ({ useWss }) => createFakeClient({
        async connect() {
          if (useWss) throw new Error('websocket handshake failed');
          this.connected = true;
        },
        async invoke(request) {
          if (request.className === 'auth.ExportLoginToken') return loginToken('fallback-token');
          throw new Error(`unexpected ${request.className}`);
        },
      }),
    });
    assert.equal(fallback.status, 'qr');

    // (4) A pinned transport is not retried on the other one.
    const pinned = [];
    await requestQrLogin({
      apiId: API_ID,
      apiHash: API_HASH,
      transport: 'tcp',
      clientFactory: async ({ useWss }) => {
        pinned.push(useWss);
        return createFakeClient({
          async invoke(request) {
            if (request.className === 'auth.ExportLoginToken') return loginToken('tcp-token');
            throw new Error(`unexpected ${request.className}`);
          },
        });
      },
    });
    assert.deepEqual(pinned, [false]);

    // (5) The RPC itself failed for a reason that is not flood or credentials.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        clientFactory: async () => createFakeClient({
          async invoke() { throw new Error('connection reset'); },
        }),
      }),
      (error) => error.code === 'MTProto_RPC_FAILED' && error.status === 502,
    );

    // (5b) A published api_id is refused by Telegram until an own pair is configured.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        clientFactory: async () => createFakeClient({
          async invoke() { throw rpcError('API_ID_PUBLISHED_FLOOD'); },
        }),
      }),
      (error) => error.code === 'MTProto_API_ID_PUBLISHED' && error.status === 503,
    );

    // (5c) Telegram says this auth session cannot continue. Retrying is pointless,
    // so the panel must start a new QR instead of polling a dead session.
    for (const rpc of ['AUTH_RESTART', 'AUTH_KEY_DUPLICATED', 'AUTH_KEY_UNREGISTERED']) {
      await assert.rejects(
        () => requestQrLogin({
          apiId: API_ID,
          apiHash: API_HASH,
          clientFactory: async () => createFakeClient({
            async invoke() { throw rpcError(rpc); },
          }),
        }),
        (error) => error.code === 'OWNER_QR_RESTART' && error.status === 409 && error.rpc === rpc,
      );
    }

    // (6) An unexpected result class is still the generic QR failure.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        clientFactory: async () => createFakeClient({
          async invoke() { return { className: 'auth.SomethingElse' }; },
        }),
      }),
      (error) => error.code === 'OWNER_QR_FAILED' && error.status === 502,
    );
  } finally {
    console.error = originalError;
  }
  // The structured log identifies the phase and never carries session material.
  assert.ok(logs.length > 0);
  for (const line of logs) {
    const entry = JSON.parse(line);
    assert.match(entry.event, /^owner_qr_/);
    assert.equal(Object.hasOwn(entry, 'sessionString'), false);
    assert.doesNotMatch(line, /saved-session-string-not-a-secret-placeholder/);
  }
});

test('owner session service reports the repository status and revokes a connected session', async () => {
  const calls = [];
  const repository = {
    async transaction(fn) {
      return fn({
        // Regression: the service read `session.connected`, which the repository
        // never returns, so the panel always showed "disconnected".
        async getOwnerSession() {
          return {
            status: 'connected',
            ownerUserId: '777001',
            hasSession: true,
            connectedAt: '2026-12-01T12:00:00.000Z',
          };
        },
        async getOwnerVaultSecret() { return 'stored-session-string'; },
        async disconnectOwnerSession(input) { calls.push(['disconnect', input.status]); },
      });
    },
  };
  const client = createFakeClient({
    async invoke(request) { calls.push(['invoke', request.className]); return {}; },
  });
  const service = createOwnerSessionService({
    repository, env: {}, clientFactory: async () => client,
  });

  const status = await service.status();
  assert.deepEqual(status, {
    status: 'connected',
    connected: true,
    ownerUserId: '777001',
    connectedAt: '2026-12-01T12:00:00.000Z',
    loginConfigured: true,
  });

  const revoked = await service.revokeAndDisconnect();
  assert.deepEqual(revoked, { status: 'disconnected', revoked: true });
  assert.deepEqual(calls, [['invoke', 'auth.LogOut'], ['disconnect', 'disconnected']]);
  assert.equal(client.connected, true, 'LogOut is an RPC: the socket must be open first');

  // A row that is not connected is only marked locally; Telegram is not called.
  const localCalls = [];
  const localService = createOwnerSessionService({
    env: {},
    clientFactory: async () => { throw new Error('Telegram must not be reached'); },
    repository: {
      async transaction(fn) {
        return fn({
          async getOwnerSession() { return { status: 'disconnected', hasSession: false }; },
          async disconnectOwnerSession(input) { localCalls.push(input.status); },
        });
      },
    },
  });
  assert.deepEqual(await localService.revokeAndDisconnect(), {
    status: 'disconnected', connected: false, ownerUserId: null, connectedAt: null, loginConfigured: true,
  });
  assert.deepEqual(localCalls, ['disconnected']);
});

test('createPublisherFromEnv uses default credentials and rejects invalid overrides', () => {
  const repository = { async transaction() { throw new Error('must not run without publisher'); } };
  // No env at all → Telegram Desktop default pair is used.
  const publisher = createPublisherFromEnv({ repository, env: {} });
  assert.equal(typeof publisher?.publish, 'function');
  // Invalid override → null (publish defers safely).
  assert.equal(createPublisherFromEnv({
    repository,
    env: { TELEGRAM_API_ID: '12345678', TELEGRAM_API_HASH: 'zz' },
  }), null);
});

test('setWebhook/deleteWebhook call the Bot API with the secret and validate inputs', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ path: String(url), payload: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };
  const api = new TelegramBotApi({ token: '123456:ABC-DEF123', fetchImpl });

  await api.setWebhook({
    url: 'https://panel.example.vercel.app/webhooks/telegram',
    secretToken: 'whsec_abcdefghijklmnop',
    allowedUpdates: ['message', 'channel_post'],
    dropPendingUpdates: true,
  });
  const set = requests.at(-1);
  assert.ok(set.path.endsWith('/setWebhook'));
  assert.equal(set.payload.url, 'https://panel.example.vercel.app/webhooks/telegram');
  assert.equal(set.payload.secret_token, 'whsec_abcdefghijklmnop');
  assert.equal(set.payload.drop_pending_updates, true);
  assert.deepEqual(set.payload.allowed_updates, ['message', 'channel_post']);

  await api.deleteWebhook({});
  assert.ok(requests.at(-1).path.endsWith('/deleteWebhook'));

  await assert.rejects(
    () => api.setWebhook({ url: 'http://insecure.example', secretToken: 'whsec_abcdefghijklmnop' }),
    (error) => error instanceof TelegramBotApiError && error.code === 'TELEGRAM_RESPONSE_INVALID',
  );
  await assert.rejects(
    () => api.setWebhook({ url: 'https://panel.example.vercel.app/x', secretToken: 'short' }),
    (error) => error instanceof TelegramBotApiError && error.code === 'TELEGRAM_RESPONSE_INVALID',
  );
});

test('getWebhookInfo reports the stored allowed_updates and never the Telegram error text', async () => {
  let result = {
    url: 'https://panel.example.vercel.app/webhooks/telegram',
    pending_update_count: 3,
    last_error_message: 'Wrong response from the webhook: 500 Internal Server Error',
    allowed_updates: ['message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_member', 7, ''],
  };
  const api = new TelegramBotApi({
    token: '123456:ABC-DEF123',
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result }), { status: 200 }),
  });

  const info = await api.getWebhookInfo();
  assert.equal(info.url, 'https://panel.example.vercel.app/webhooks/telegram');
  assert.equal(info.pendingUpdateCount, 3);
  assert.equal(info.lastErrorMessage, 'present');
  assert.deepEqual(info.allowedUpdates, [
    'message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_member',
  ]);

  // No stored list means Telegram's own default set, which is not the same as an
  // explicit empty list of types; `null` keeps that distinction visible to the caller.
  result = { url: 'https://panel.example.vercel.app/webhooks/telegram', pending_update_count: 0 };
  const byDefault = await api.getWebhookInfo();
  assert.equal(byDefault.allowedUpdates, null);
  assert.equal(byDefault.lastErrorMessage, null);
});

test('GramJS long user IDs are accepted without loss of precision', () => {
  assert.equal(mtprotoUserId({ toString: () => '777001' }), '777001');
  assert.equal(mtprotoUserId(777001n), '777001');
  assert.equal(mtprotoUserId(Number.MAX_SAFE_INTEGER + 1), null);
  assert.equal(mtprotoUserId({ toString: () => 'NaN' }), null);
});

test('a client that never really connected or never answers fails fast with its own code', async () => {
  const originalError = console.error;
  console.error = () => {};
  const timeouts = { connectMs: 40, invokeMs: 40, disconnectMs: 40 };
  try {
    // GramJS resolves connect() with `false` after its retries instead of throwing,
    // and invoke() on such a client never settles: the step must be treated as failed.
    let invoked = 0;
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        timeouts,
        clientFactory: async () => createFakeClient({
          async connect() { return false; },
          async invoke() { invoked += 1; return loginToken('never'); },
        }),
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED' && error.status === 502,
    );
    assert.equal(invoked, 0, 'a client that is not connected must never be asked to invoke');

    // A client that resolves connect() but reports itself disconnected is the same failure.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        timeouts,
        clientFactory: async () => createFakeClient({
          async connect() { return undefined; },
          async invoke() { invoked += 1; return loginToken('never'); },
        }),
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED' && error.status === 502,
    );
    assert.equal(invoked, 0);

    // A socket that neither connects nor fails must not hold the request open.
    const startedAt = Date.now();
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        transport: 'wss',
        timeouts,
        clientFactory: async () => createFakeClient({
          async connect() { await new Promise(() => {}); },
          async disconnect() { await new Promise(() => {}); },
        }),
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED' && error.status === 502,
    );
    assert.ok(Date.now() - startedAt < 2_000, 'the bounded step must answer in milliseconds');

    // An RPC that never answers is a bounded RPC failure, not a hung request.
    await assert.rejects(
      () => requestQrLogin({
        apiId: API_ID,
        apiHash: API_HASH,
        timeouts,
        clientFactory: async () => createFakeClient({
          async invoke() { await new Promise(() => {}); },
        }),
      }),
      (error) => error.code === 'MTProto_RPC_FAILED' && error.status === 502,
    );

    // The same rule protects the publisher's Owner connection.
    const publisher = createMtprotoPublisher({
      apiId: API_ID,
      apiHash: API_HASH,
      sessionLoader: async () => ({ status: 'connected', ownerUserId: OWNER_ID, sessionString: 'session' }),
      clientFactory: async () => createFakeClient({ async connect() { return false; } }),
    });
    await assert.rejects(
      () => publisher.publish({
        submission: { id: 's1', stagingMessageIds: ['1'], stagingChatId: '-1001' },
        destination: { chatId: '-1002', chatType: 'channel', mtprotoPeerId: '123' },
        sendAsPeerId: '123',
      }),
      (error) => error.code === 'MTProto_CONNECT_FAILED',
    );
  } finally {
    console.error = originalError;
  }
});

/* ---------- Owner-account forward (destination list + delivery) ---------- */

function dialogFixtures() {
  return [
    {
      title: 'Kir',
      inputEntity: { className: 'InputPeerChannel', channelId: '2223334445', accessHash: '1' },
      entity: { className: 'Channel', id: 2223334445, megagroup: true },
    },
    {
      title: 'Feed',
      inputEntity: { className: 'InputPeerChannel', channelId: '9998887776', accessHash: '2' },
      entity: {
        className: 'Channel', id: 9998887776, broadcast: true, username: 'feed_channel',
        adminRights: { postMessages: true },
      },
    },
    {
      title: 'Saved',
      inputEntity: { className: 'InputPeerSelf' },
      entity: { className: 'User', id: 777001, isSelf: true },
    },
    {
      title: 'A friend',
      inputEntity: { className: 'InputPeerUser', userId: '4242', accessHash: '3' },
      entity: { className: 'User', id: 4242 },
    },
    {
      title: 'Read only',
      inputEntity: { className: 'InputPeerChannel', channelId: '31337', accessHash: '4' },
      entity: { className: 'Channel', id: 31337, megagroup: true, bannedRights: { sendMessages: true } },
    },
    { title: 'Gone', entity: { className: 'ChannelForbidden', id: 99 } },
  ];
}

function forwardFixture() {
  return {
    submission: {
      id: '55555555-5555-4555-8555-555555555555',
      state: 'publishing',
      sourceChatId: '555001',
      sourceMessageIds: ['42'],
      stagingChatId: '-1002223334445',
      stagingMessageIds: ['55'],
      contentKind: 'text',
    },
    destination: { peerKey: 'channel:9998887776', chatType: 'channel', active: true },
    ownerSession: { status: 'connected', ownerUserId: OWNER_ID, hasSession: true },
    expectedOwnerUserId: OWNER_ID,
  };
}

function makeForwarder(client, session = {
  status: 'connected', ownerUserId: OWNER_ID, sessionString: 'stored-session',
}) {
  return createMtprotoPublisher({
    apiId: API_ID,
    apiHash: API_HASH,
    sessionLoader: async () => session,
    clientFactory: async () => client,
  });
}

test('owner dialog list is read-only, identity-checked and carries no message content', async () => {
  const dialogs = dialogFixtures();
  const client = createFakeClient({ async getDialogs() { return dialogs; } });
  const listed = await makeForwarder(client).listDialogs({ expectedOwnerUserId: OWNER_ID });
  assert.equal(listed.ownerUserId, OWNER_ID);
  assert.deepEqual(listed.dialogs.map((entry) => entry.peerKey), [
    'channel:2223334445', 'channel:9998887776', 'self:777001', 'user:4242', 'channel:31337',
  ]);
  assert.deepEqual(listed.dialogs[1], {
    peerKey: 'channel:9998887776',
    chatId: '-1009998887776',
    chatType: 'channel',
    title: 'Feed',
    username: 'feed_channel',
    canSend: true,
  });
  assert.equal(listed.dialogs[4].canSend, false, 'a restricted member cannot be a destination');
  // The forbidden peer is dropped, and nothing but display facts leaves the call.
  assert.equal(JSON.stringify(listed).includes('accessHash'), false);

  const wrongOwner = createFakeClient({ async getDialogs() { return dialogs; } });
  await assert.rejects(
    () => makeForwarder(wrongOwner).listDialogs({ expectedOwnerUserId: '424242' }),
    (error) => error.code === 'PUBLISH_BLOCKED_OWNER_SESSION',
  );

  const noDialogs = createFakeClient({ getDialogs: undefined });
  await assert.rejects(
    () => makeForwarder(noDialogs).listDialogs({ expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'OWNER_DIALOGS_FAILED',
  );

  const broken = createFakeClient({ async getDialogs() { throw new Error('network down'); } });
  await assert.rejects(
    () => makeForwarder(broken).listDialogs({ expectedOwnerUserId: OWNER_ID }),
    (error) => error.code === 'OWNER_DIALOGS_FAILED' && error.status === 502,
  );
});

test('owner forward posts as the Owner account with attribution dropped and no send-as', async () => {
  const dialogs = dialogFixtures();
  const seen = [];
  const client = createFakeClient({
    async getDialogs() { return dialogs; },
    async invoke(request) {
      seen.push(request);
      if (request.className === 'messages.ForwardMessages') {
        return {
          className: 'Updates',
          updates: [{ className: 'UpdateNewMessage', message: { className: 'Message', id: 987654 } }],
        };
      }
      throw new Error(`unexpected ${request.className}`);
    },
  });
  const result = await makeForwarder(client).forward({ ...forwardFixture(), now: 1_764_600_000_000 });
  assert.deepEqual(result.messageIds, [987654]);
  assert.equal(result.peerKey, 'channel:9998887776');
  assert.equal(result.destinationChatId, '-1009998887776');
  assert.equal(result.ownerUserId, OWNER_ID);
  assert.equal(result.forwardedAt, 1_764_600_000_000);

  const forward = seen.find((request) => request.className === 'messages.ForwardMessages');
  assert.ok(forward);
  // Anonymous in the only sense that matters: neither the sender nor the review group
  // is revealed, and the message is posted by the logged-in account itself.
  assert.equal(forward.dropAuthor, true);
  assert.equal(forward.sendAs, undefined);
  assert.equal(forward.fromPeer, dialogs[0].inputEntity, 'the review-group copy is the source');
  assert.equal(forward.toPeer, dialogs[1].inputEntity);
  assert.deepEqual(forward.id, [55]);
  assert.equal(typeof forward.randomId[0], 'bigint');
  // No peer was resolved by numeric id: both came from the live dialog list.
  assert.deepEqual(client.resolvedPeers, []);
});

test('owner forward fails closed before sending when the choice or the session is wrong', async () => {
  const dialogs = dialogFixtures();
  const sent = [];
  function client() {
    return createFakeClient({
      async getDialogs() { return dialogs; },
      async invoke(request) {
        sent.push(request.className);
        throw new Error(`unexpected ${request.className}`);
      },
    });
  }
  const base = forwardFixture();

  await assert.rejects(
    () => makeForwarder(client()).forward({
      ...base, destination: { peerKey: 'channel:555', chatType: 'channel', active: true },
    }),
    (error) => error.code === 'FORWARD_DESTINATION_NOT_FOUND' && error.status === 409,
  );
  await assert.rejects(
    () => makeForwarder(client()).forward({
      ...base, destination: { peerKey: 'channel:31337', chatType: 'supergroup', active: true },
    }),
    (error) => error.code === 'FORWARD_DESTINATION_NOT_SENDABLE',
  );
  await assert.rejects(
    () => makeForwarder(client()).forward({
      ...base, destination: { peerKey: 'channel:2223334445', chatType: 'supergroup', active: true },
    }),
    (error) => error.code === 'FORWARD_DESTINATION_IS_SOURCE',
  );
  await assert.rejects(
    () => makeForwarder(client()).forward({ ...base, expectedOwnerUserId: '424242' }),
    (error) => error.code === 'FORWARD_BLOCKED_OWNER_SESSION',
  );
  await assert.rejects(
    () => makeForwarder(client()).forward({
      ...base, submission: { ...base.submission, state: 'pending_review' },
    }),
    (error) => error.code === 'SUBMISSION_NOT_APPROVED',
  );
  await assert.rejects(
    () => makeForwarder(client(), null).forward(base),
    (error) => error.code === 'PUBLISH_BLOCKED_OWNER_SESSION',
  );
  // A source the account cannot see is a definite, retryable failure, never a forward.
  const noSource = createFakeClient({
    async getDialogs() { return dialogs.filter((dialog) => dialog.title !== 'Kir'); },
    async getInputEntity() { throw new Error('Could not find the input entity'); },
    async invoke(request) { sent.push(request.className); throw new Error('unexpected'); },
  });
  await assert.rejects(
    () => makeForwarder(noSource).forward(base),
    (error) => error.code === 'FORWARD_PREFLIGHT_FAILED' && error.status === 503,
  );
  assert.deepEqual(sent, [], 'nothing may be forwarded when a precondition fails');
});

test('owner forward tells a definite Telegram refusal from an ambiguous result', async () => {
  const dialogs = dialogFixtures();
  function forwarderThatFails(errorMessage) {
    return makeForwarder(createFakeClient({
      async getDialogs() { return dialogs; },
      async invoke(request) {
        if (request.className === 'messages.ForwardMessages') throw rpcError(errorMessage);
        throw new Error(`unexpected ${request.className}`);
      },
    }));
  }
  const base = forwardFixture();

  await assert.rejects(
    () => forwarderThatFails('CHAT_WRITE_FORBIDDEN').forward(base),
    (error) => error.code === 'FORWARD_REJECTED' && error.status === 409,
  );
  await assert.rejects(
    () => forwarderThatFails('FORWARD_MESSAGES_FORBIDDEN').forward(base),
    (error) => error.code === 'FORWARD_REJECTED',
  );
  await assert.rejects(
    () => forwarderThatFails('FLOOD_WAIT_17').forward(base),
    (error) => error.code === 'FLOOD_WAIT_17' && error.status === 429,
  );
  await assert.rejects(
    () => forwarderThatFails('MSG_ID_INVALID').forward(base),
    (error) => error.code === 'FORWARD_UNCERTAIN' && error.status === 409,
  );
  await assert.rejects(
    () => forwarderThatFails('network is down').forward(base),
    (error) => error.code === 'FORWARD_UNCERTAIN',
  );

  // A forward Telegram accepted but answered without a message id is ambiguous too.
  const silent = makeForwarder(createFakeClient({
    async getDialogs() { return dialogs; },
    async invoke(request) {
      if (request.className === 'messages.ForwardMessages') return { className: 'Updates', updates: [] };
      throw new Error(`unexpected ${request.className}`);
    },
  }));
  await assert.rejects(
    () => silent.forward(base),
    (error) => error.code === 'FORWARD_UNCERTAIN',
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  pollQrLogin,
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
    session: { save: () => 'saved-session-string-not-a-secret-placeholder' },
    disconnected: false,
    connected: false,
    switchedDc: null,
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

test('QR login migrates to the account home DC like GramJS does', async () => {
  const events = [];
  const client = createFakeClient({
    async invoke(request) {
      events.push(request.className);
      if (request.className === 'auth.ExportLoginToken') {
        return { className: 'auth.LoginTokenMigrateTo', dcId: 2, token: Buffer.from('migrate-token') };
      }
      if (request.className === 'auth.ImportLoginToken') return loginSuccess();
      throw new Error(`unexpected ${request.className}`);
    },
  });
  const outcome = await requestQrLogin({
    apiId: API_ID, apiHash: API_HASH,
    clientFactory: async () => client,
  });
  assert.equal(outcome.status, 'connected');
  assert.equal(outcome.ownerUserId, OWNER_ID);
  assert.equal(client.switchedDc, 2);
  assert.deepEqual(events, ['auth.ExportLoginToken', 'auth.ImportLoginToken']);
  assert.equal(client.disconnected, true);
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
          return { connected: false, ownerUserId: null };
        },
        async getOwnerVaultSecret() {
          return { status: 'connected', ownerUserId: '777001', sessionString: 'stored-session' };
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

  // Default credentials (Telegram Desktop pair) make login configured without env.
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

test('owner session service fails closed on invalid credential override', async () => {
  const repository = {
    async transaction(fn) {
      return fn({
        async getOwnerSession() { return { connected: false }; },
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
    sourceChatId: '-1002223334445',
    sourceMessageIds: ['55'],
    contentKind: 'text',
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
  assert.equal(forward.sendAs.className, 'Channel');
  assert.ok(Array.isArray(forward.randomId) && forward.randomId.length === 1);
  assert.equal(typeof forward.randomId[0], 'bigint');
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

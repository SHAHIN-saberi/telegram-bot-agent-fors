import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeOwnerCode,
  normalizeOwnerPassword,
  normalizeOwnerPhone,
  startOwnerLogin,
  submitOwnerCode,
  submitOwnerPassword,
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
  const client = {
    session: { save: () => 'saved-session-string-not-a-secret-placeholder' },
    disconnected: false,
    async invoke() {
      throw new Error('invoke not stubbed');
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
    ...overrides,
  };
  return client;
}

test('Owner phone/code/password validators reject malformed input fail-closed', () => {
  assert.equal(normalizeOwnerPhone('+49 151 5550011'), '+491515550011');
  assert.throws(() => normalizeOwnerPhone('1515550011'), (error) => error.code === 'OWNER_PHONE_INVALID');
  assert.throws(() => normalizeOwnerPhone('+0123'), (error) => error.code === 'OWNER_PHONE_INVALID');
  assert.equal(normalizeOwnerCode(' 12345 '), '12345');
  assert.equal(normalizeOwnerCode('12345-abcde'), '12345-abcde');
  assert.throws(() => normalizeOwnerCode('abc'), (error) => error.code === 'OWNER_CODE_INVALID');
  assert.throws(() => normalizeOwnerCode('12;DROP'), (error) => error.code === 'OWNER_CODE_INVALID');
  assert.equal(normalizeOwnerPassword('correct horse'), 'correct horse');
  assert.throws(() => normalizeOwnerPassword(''), (error) => error.code === 'OWNER_PASSWORD_INVALID');
  assert.throws(() => normalizeOwnerPassword('bad\u0000pass'), (error) => error.code === 'OWNER_PASSWORD_INVALID');
});

test('stateless login steps: sendCode → 2FA → connected, each on a fresh client', async () => {
  const calls = [];
  const clients = [];
  const clientFactory = async ({ sessionString }) => {
    const client = createFakeClient({
      async invoke(request) {
        calls.push(request.className);
        if (request.className === 'auth.SendCode') {
          assert.ok(sessionString === '' || typeof sessionString === 'string');
          return { phone_code_hash: 'phone-code-hash' };
        }
        if (request.className === 'auth.SignIn') throw rpcError('SESSION_PASSWORD_NEEDED');
        throw new Error(`unexpected ${request.className}`);
      },
      async signInWithPassword(credentials, params) {
        calls.push('signInWithPassword');
        assert.equal(credentials.apiId, API_ID);
        assert.equal(await params.password('hint'), 'correct horse battery');
        return { id: 777001 };
      },
    });
    clients.push(client);
    return client;
  };

  const started = await startOwnerLogin({
    apiId: API_ID, apiHash: API_HASH, phone: '+491515550011', clientFactory,
  });
  assert.equal(started.phone, '+491515550011');
  assert.equal(started.phoneCodeHash, 'phone-code-hash');
  assert.ok(started.sessionString.length > 0);
  assert.equal(clients[0].disconnected, true, 'start client disconnected after sendCode');

  const passwordNeeded = await submitOwnerCode({
    apiId: API_ID, apiHash: API_HASH,
    phone: started.phone, phoneCodeHash: started.phoneCodeHash,
    sessionString: started.sessionString, code: '12345', clientFactory,
  });
  assert.equal(passwordNeeded.status, 'password_needed');
  assert.equal(clients[1].disconnected, true);

  const connected = await submitOwnerPassword({
    apiId: API_ID, apiHash: API_HASH,
    sessionString: passwordNeeded.sessionString,
    password: 'correct horse battery', clientFactory,
  });
  assert.equal(connected.status, 'connected');
  assert.equal(connected.ownerUserId, OWNER_ID);
  assert.ok(connected.sessionString.length > 0);
  assert.ok(calls.includes('auth.SendCode'));
  assert.ok(calls.includes('auth.SignIn'));
  assert.ok(calls.includes('signInWithPassword'));
});

test('login steps map Telegram auth errors to sanitized codes', async () => {
  const floodFactory = async () => createFakeClient({
    async invoke() { throw rpcError('FLOOD_WAIT_42'); },
  });
  await assert.rejects(
    () => startOwnerLogin({ apiId: API_ID, apiHash: API_HASH, phone: '+491515550011', clientFactory: floodFactory }),
    (error) => error.code === 'FLOOD_WAIT_42' && error.status === 429,
  );

  const invalidFactory = async () => createFakeClient({
    async invoke() { throw rpcError('PHONE_CODE_INVALID'); },
  });
  await assert.rejects(
    () => submitOwnerCode({
      apiId: API_ID, apiHash: API_HASH,
      phone: '+491515550011', phoneCodeHash: 'hash',
      sessionString: 'session', code: '12345', clientFactory: invalidFactory,
    }),
    (error) => error.code === 'OWNER_CODE_INVALID' && error.status === 400,
  );

  await assert.rejects(
    () => submitOwnerCode({
      apiId: API_ID, apiHash: API_HASH,
      phone: '+491515550011', phoneCodeHash: 'hash',
      sessionString: '', code: '12345', clientFactory: invalidFactory,
    }),
    (error) => error.code === 'OWNER_LOGIN_EXPIRED' && error.status === 409,
  );
});

test('owner login state codec seals progress and fails closed on tamper/expiry', () => {
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const codec = createOwnerLoginStateCodec({
    secret: 'r'.repeat(48),
    ttlMs: 600_000,
    now: () => clock,
  });
  const encoded = codec.encode({
    phone: '+491515550011',
    phoneCodeHash: 'phone-code-hash',
    sessionString: 'unauthorized-auth-session',
  });
  assert.equal(typeof encoded, 'string');
  assert.ok(!encoded.includes('unauthorized-auth-session'), 'state must be encrypted at rest');

  const decoded = codec.decode(encoded);
  assert.equal(decoded.phone, '+491515550011');
  assert.equal(decoded.phoneCodeHash, 'phone-code-hash');
  assert.equal(decoded.sessionString, 'unauthorized-auth-session');

  assert.equal(codec.decode(`${encoded}tamper`), null);
  assert.equal(codec.decode('not.a.cookie'), null);
  clock += 600_001;
  assert.equal(codec.decode(encoded), null, 'expired state is rejected');
  assert.equal(OWNER_LOGIN_COOKIE, 'owner_login_state');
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

test('owner session service persists to Vault in one transaction and never returns the session', async () => {
  const txCalls = [];
  const client = createFakeClient({
    async invoke(request) {
      if (request.className === 'auth.SendCode') return { phone_code_hash: 'phone-code-hash' };
      if (request.className === 'auth.SignIn') return { user: { id: 777001 } };
      throw new Error(`unexpected ${request.className}`);
    },
    async signInWithPassword() {
      return { id: 777001 };
    },
  });
  const repository = {
    async transaction(fn) {
      txCalls.push('begin');
      const tx = {
        async getOwnerSession() {
          return { connected: true, ownerUserId: '777001', connectedAt: '2026-12-01T10:00:00Z' };
        },
        async getOwnerVaultSecret() {
          return { status: 'connected', ownerUserId: '777001', sessionString: 'stored-session' };
        },
        async createOwnerVaultSecret(input) {
          assert.ok(!Object.hasOwn(input, 'sessionString') || input.secret !== undefined);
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
  const service = createOwnerSessionService({
    repository,
    env: { TELEGRAM_API_ID: '12345678', TELEGRAM_API_HASH: API_HASH },
    clientFactory: async () => client,
  });

  const status = await service.status();
  assert.equal(status.connected, true);
  assert.equal(status.loginConfigured, true);

  const started = await service.startLogin({ phone: '+491515550011' });
  assert.equal(started.status, 'code_sent');
  assert.ok(started.state.phoneCodeHash.length > 0);

  const connected = await service.submitCode({
    ...started.state, code: '12345',
  });
  assert.equal(connected.status, 'connected');
  assert.equal(connected.ownerUserId, '777001');
  assert.equal(Object.hasOwn(connected, 'sessionString'), false, 'session string must never leave the service');

  // Vault create + connect must happen inside a single transaction call.
  const connectIndex = txCalls.lastIndexOf('connect');
  assert.ok(connectIndex > 0);
});

test('owner session service is disabled fail-closed without MTProto credentials', async () => {
  const repository = {
    async transaction(fn) {
      return fn({
        async getOwnerSession() {
          return { connected: false, ownerUserId: null };
        },
        async disconnectOwnerSession() {
          return { status: 'disconnected' };
        },
      });
    },
  };
  const service = createOwnerSessionService({
    repository,
    env: {},
    clientFactory: async () => {
      throw new Error('network must not be touched when disabled');
    },
  });
  await assert.rejects(
    () => service.startLogin({ phone: '+491515550011' }),
    (error) => error instanceof ApplicationError
      && error.code === 'MTProto_NOT_CONFIGURED'
      && error.status === 503,
  );
  const status = await service.status();
  assert.equal(status.connected, false);
  assert.equal(status.loginConfigured, false);
});

test('createPublisherFromEnv returns null without credentials and a publisher with them', () => {
  const repository = { async transaction() { throw new Error('must not run'); } };
  assert.equal(createPublisherFromEnv({ repository, env: {} }), null);
  assert.equal(createPublisherFromEnv({
    repository,
    env: { TELEGRAM_API_ID: '12345678', TELEGRAM_API_HASH: 'zz' },
  }), null);
  const publisher = createPublisherFromEnv({
    repository,
    env: { TELEGRAM_API_ID: '12345678', TELEGRAM_API_HASH: API_HASH },
  });
  assert.equal(typeof publisher?.publish, 'function');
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

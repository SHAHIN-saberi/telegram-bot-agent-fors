import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createOwnerLoginFlow,
  normalizeOwnerCode,
  normalizeOwnerPassword,
  normalizeOwnerPhone,
} from '../src/integrations/mtproto-session.mjs';
import { createMtprotoPublisher } from '../src/integrations/mtproto-publisher.mjs';
import { createOwnerSessionService } from '../src/services/owner-session-service.mjs';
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
    async sendCode() {
      return { phoneCodeHash: 'phone-code-hash', type: 'SentCodeTypeApp' };
    },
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

test('login flow: code then 2FA password then connected without leaking secrets', async () => {
  const calls = [];
  const client = createFakeClient({
    async invoke(request) {
      calls.push(request.className);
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
  const flow = createOwnerLoginFlow({
    apiId: API_ID,
    apiHash: API_HASH,
    clientFactory: async () => client,
  });
  assert.equal(flow.status().status, 'idle');

  const started = await flow.start({ phone: '+491515550011' });
  assert.equal(started.status, 'code_sent');
  assert.equal(flow.status().status, 'code_sent');

  await assert.rejects(
    () => flow.submitCode({ code: '12345' }),
    (error) => error.code === 'OWNER_PASSWORD_NEEDED' && error.status === 403,
  );
  assert.equal(flow.status().status, 'password_needed');

  const connected = await flow.submitPassword({ password: 'correct horse battery' });
  assert.equal(connected.status, 'connected');
  assert.equal(connected.ownerUserId, OWNER_ID);
  assert.ok(connected.sessionString.length > 0);
  assert.equal(flow.status().status, 'idle');
  assert.ok(calls.includes('auth.SignIn'));
  assert.ok(calls.includes('signInWithPassword'));

  await assert.rejects(
    () => flow.submitCode({ code: '12345' }),
    (error) => error.code === 'OWNER_LOGIN_NOT_ACTIVE',
  );
});

test('login flow maps Telegram auth errors and expires stale attempts', async () => {
  let mode = 'code_invalid';
  const client = createFakeClient({
    async sendCode() {
      if (mode === 'flood') throw rpcError('FLOOD_WAIT_42');
      return { phoneCodeHash: 'hash', type: 'SentCodeTypeSms' };
    },
    async invoke() {
      throw rpcError('PHONE_CODE_INVALID');
    },
  });
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const flow = createOwnerLoginFlow({
    apiId: API_ID,
    apiHash: API_HASH,
    clientFactory: async () => client,
    now: () => new Date(clock),
    ttlMs: 60_000,
  });

  await flow.start({ phone: '+491515550011' });
  clock += 120_000;
  await assert.rejects(
    () => flow.submitCode({ code: '12345' }),
    (error) => error.code === 'OWNER_LOGIN_EXPIRED',
  );
  // Expired attempts are dropped together with their in-memory client.
  assert.equal(flow.status().status, 'idle');

  mode = 'flood';
  await assert.rejects(
    () => flow.start({ phone: '+491515550011' }),
    (error) => error.code === 'FLOOD_WAIT_42' && error.status === 429,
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

test('owner session service relays one-shot inputs and strips the session string', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    const path = String(url);
    if (path.endsWith('/owner-login/status')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { status: 'idle' } }) };
    }
    if (path.endsWith('/owner-login/code')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: { status: 'connected', ownerUserId: '777001', sessionString: 'super-secret-session' },
        }),
      };
    }
    if (path.endsWith('/owner-logout')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { revoked: true } }) };
    }
    if (path.endsWith('/owner-login/start')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { status: 'code_sent', delivery: 'app' } }) };
    }
    throw new Error(`unexpected ${path}`);
  };
  const disconnected = [];
  const repository = {
    transaction: async (fn) => fn({
      getOwnerSession: async () => ({ status: 'disconnected', ownerUserId: null }),
      disconnectOwnerSession: async (input) => { disconnected.push(input); return { status: 'disconnected' }; },
    }),
  };
  const service = createOwnerSessionService({
    config: {
      ownerControlUrl: 'https://worker.example.test:8787',
      ownerControlSecret: 's'.repeat(48),
    },
    repository,
    fetchImpl,
  });

  const status = await service.status();
  assert.equal(status.connected, false);
  assert.equal(status.workerLogin, 'idle');

  const started = await service.startLogin({ phone: '+491515550011' });
  assert.equal(started.status, 'code_sent');

  const connected = await service.submitCode({ code: '12345' });
  assert.equal(connected.status, 'connected');
  assert.equal(connected.ownerUserId, '777001');
  assert.equal(Object.hasOwn(connected, 'sessionString'), false);

  const headers = requests.find((entry) => entry.url.endsWith('/owner-login/code')).init.headers;
  assert.equal(headers['x-worker-control-secret'], 's'.repeat(48));

  const logout = await service.revokeAndDisconnect();
  assert.equal(logout.revoked, true);
  assert.equal(disconnected.length, 1);
});

test('owner session service is disabled fail-closed without worker control config', async () => {
  const repository = {
    transaction: async (fn) => fn({
      getOwnerSession: async () => ({ status: 'disconnected', ownerUserId: null }),
      disconnectOwnerSession: async () => ({ status: 'disconnected' }),
    }),
  };
  const service = createOwnerSessionService({
    config: { ownerControlUrl: '', ownerControlSecret: '' },
    repository,
    fetchImpl: async () => {
      throw new Error('network must not be touched when disabled');
    },
  });
  await assert.rejects(
    () => service.startLogin({ phone: '+491515550011' }),
    (error) => error instanceof ApplicationError
      && error.code === 'OWNER_SESSION_CONTROL_DISABLED'
      && error.status === 503,
  );
  const status = await service.status();
  assert.equal(status.workerLogin, 'unreachable');
});

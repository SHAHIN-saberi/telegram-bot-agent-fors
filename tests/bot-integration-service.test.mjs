import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { runCoreMigration } from '../db/migrate.mjs';
import { PostgresRepository } from '../src/repositories/postgres-repository.mjs';
import { createBotIntegrationService } from '../src/services/bot-integration-service.mjs';
import { TelegramBotApiError } from '../src/integrations/telegram-bot-api.mjs';

const MIGRATION_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
function makeActor(id) {
  return Object.freeze({ adminId: id, role: 'superadmin', active: true, authLevel: 'full' });
}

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
  const account = await repository.transaction(async (transaction) => transaction.createAdminAccount({
    username: 'bot-owner',
    passwordHash: 'x'.repeat(64),
  }));
  return { repository, adminId: account.id };
}

test('Bot token validation is server-side, Vault metadata is atomic, and UI-facing responses never include the token', async () => {
  const { repository, adminId } = await makeRepository();
  const actor = makeActor(adminId);
  const secrets = new Map();
  const deleted = [];
  let nextSecret = 1;
  let requests = 0;
  const vaultRepository = new Proxy(repository, {
    get(target, property) {
      if (property === 'createVaultSecret') {
        return async ({ secret }) => {
          const id = `20000000-0000-4000-8000-00000000000${nextSecret++}`;
          secrets.set(id, secret);
          return id;
        };
      }
      if (property === 'deleteVaultSecret') {
        return async (id) => {
          deleted.push(id);
          secrets.delete(id);
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const service = createBotIntegrationService({
    repository: vaultRepository,
    telegramFactory(token) {
      return {
        async getMe() {
          requests += 1;
          if (token === 'bad') {
            throw new TelegramBotApiError('TELEGRAM_REQUEST_REJECTED', { status: 401 });
          }
          return { id: '987654321', username: 'sample_bot', isBot: true };
        },
      };
    },
  });
  try {
    assert.deepEqual(await service.getStatus(), {
      configured: false,
      status: 'not_configured',
      username: null,
    });
    await assert.rejects(service.saveToken({ actor, token: 'bad' }), {
      code: 'BOT_TOKEN_REJECTED',
    });
    assert.equal(secrets.size, 0);

    const first = await service.saveToken({ actor, token: '123456:secret-token-a' });
    assert.deepEqual(first, { configured: true, status: 'active', username: 'sample_bot' });
    assert.equal(JSON.stringify(first).includes('secret-token'), false);
    assert.deepEqual(await service.getStatus(), {
      configured: true,
      status: 'active',
      username: 'sample_bot',
    });
    assert.equal(secrets.size, 1);

    await service.saveToken({ actor, token: '123456:secret-token-b' });
    assert.equal(secrets.size, 1);
    assert.equal(deleted.length, 1);

    const disconnected = await service.disconnect({ actor });
    assert.deepEqual(disconnected, { configured: false, status: 'disabled', username: null });
    assert.equal(secrets.size, 0);
    assert.equal(deleted.length, 2);
    assert.equal(requests, 3);

    await assert.rejects(service.saveToken({
      actor: { ...actor, adminId: undefined, id: adminId },
      token: '123456:secret-token-c',
    }), { code: 'AUTHORIZATION_REQUIRED' });
    assert.equal(requests, 3);

    await assert.rejects(service.saveToken({
      actor: { ...actor, role: 'admin' },
      token: '123456:secret-token-c',
    }), { code: 'AUTHORIZATION_REQUIRED' });
  } finally {
    await repository.close();
  }
});

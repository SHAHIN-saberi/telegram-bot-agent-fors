import { createAdminAuthHandler } from '../http/admin-auth-routes.mjs';
import { createAdminHandler } from '../http/admin-routes.mjs';
import { PostgresRepository, createPostgresPoolFromEnvironment } from '../repositories/postgres-repository.mjs';
import { loadAdminAuthConfig } from '../security/admin-auth.mjs';
import { createAdminAuthService } from '../services/admin-auth-service.mjs';
import { createBotIntegrationService } from '../services/bot-integration-service.mjs';

/**
 * Build the server-only auth runtime. No database connection is attempted until a route
 * actually needs it, and incomplete auth configuration fails closed before touching data.
 */
export async function createAdminAuthRuntime(env = process.env) {
  const config = loadAdminAuthConfig(env);
  const pool = await createPostgresPoolFromEnvironment(env);
  const repository = new PostgresRepository({ pool });
  const service = createAdminAuthService({ repository, config });
  const botIntegrationService = createBotIntegrationService({ repository });
  const handler = createAdminAuthHandler({ service, repository, config });
  const adminHandler = createAdminHandler({
    authService: service,
    botIntegrationService,
    repository,
    config,
  });
  return Object.freeze({
    config,
    repository,
    service,
    botIntegrationService,
    handler,
    adminHandler,
    async close() {
      await repository.close();
    },
  });
}

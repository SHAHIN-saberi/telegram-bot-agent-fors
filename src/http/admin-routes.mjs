import { ApplicationError } from '../domain/errors.mjs';
import { decideSubmissionForPanel } from '../services/submission-decision-service.mjs';
import {
  ensureOriginHeader,
  getClientKey,
  loadSessionForRequest,
  readJsonBody,
  send,
  verifyCsrf,
} from './admin-auth-routes.mjs';

function authError(code, status = 403) {
  return new ApplicationError(code, status);
}

function isAuthorized(actor) {
  return actor?.active === true && actor.role === 'superadmin' && actor.authLevel === 'full';
}

export function createAdminHandler({ authService, botIntegrationService, repository, config } = {}) {
  if (!authService || typeof authService.requireFullSession !== 'function'
      || typeof botIntegrationService?.getStatus !== 'function'
      || !repository || typeof repository.getAdminSession !== 'function'
      || !config || typeof config.origin !== 'string') {
    throw new TypeError('Auth service, admin service, repository, and validated config are required');
  }

  return async function adminHandler(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'https://panel.invalid').pathname;
    } catch {
      req.resume?.();
      send(res, 400, { error: 'REQUEST_URL_INVALID' });
      return;
    }
    if (!pathname.startsWith('/api/admin/')) {
      req.resume?.();
      send(res, 404, { error: 'NOT_FOUND' });
      return;
    }

    const method = req.method ?? 'GET';
    const route = pathname.slice('/api/admin'.length);
    try {
      if (route !== '/bot-token' && route !== '/bot-token/disconnect' && route !== '/submission-decision') {
        req.resume?.();
        send(res, 404, { error: 'NOT_FOUND' });
        return;
      }
      if (method !== 'GET' && method !== 'POST') {
        req.resume?.();
        send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: route === '/bot-token' ? 'GET, POST' : 'POST' });
        return;
      }
      if (method === 'GET' && route !== '/bot-token') {
        req.resume?.();
        send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
        return;
      }

      const bound = await loadSessionForRequest(req, { repository, config });
      const full = await authService.requireFullSession(bound.token);
      if (!isAuthorized(full.session)) throw authError('AUTHORIZATION_REQUIRED', 403);

      if (method === 'GET') {
        const status = await botIntegrationService.getStatus();
        send(res, 200, { ok: true, ...status });
        return;
      }

      ensureOriginHeader(req);
      verifyCsrf(req, bound.session, config);
      await authService.requireFreshStepUp(full.session);
      if (route === '/submission-decision') {
        const body = await readJsonBody(req);
        const result = await decideSubmissionForPanel({
          actor: full.session, submissionId: body.submissionId, decision: body.decision,
          expectedVersion: body.expectedVersion, repository,
        });
        send(res, 200, { ok: true, submission: result });
        return;
      }
      if (route === '/bot-token/disconnect') {
        const status = await botIntegrationService.disconnect({ actor: full.session });
        send(res, 200, { ok: true, ...status });
        return;
      }

      const body = await readJsonBody(req);
      const status = await botIntegrationService.saveToken({
        actor: full.session,
        token: body.token,
        clientKey: getClientKey(req),
      });
      send(res, 200, { ok: true, ...status });
    } catch (requestError) {
      req.resume?.();
      const status = requestError instanceof ApplicationError ? requestError.status : 500;
      const code = requestError instanceof ApplicationError ? requestError.code : 'INTERNAL_ERROR';
      send(res, status, { error: /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'INTERNAL_ERROR' });
    }
  };
}

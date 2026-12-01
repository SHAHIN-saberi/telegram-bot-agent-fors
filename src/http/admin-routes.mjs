import { ApplicationError } from '../domain/errors.mjs';
import { configureDestination } from '../services/destination-service.mjs';
import { decideSubmissionForPanel } from '../services/submission-decision-service.mjs';
import { createOwnerSessionService } from '../services/owner-session-service.mjs';
import { TelegramBotApi } from '../integrations/telegram-bot-api.mjs';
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

const GET_ROUTES = new Set([
  '/bot-token',
  '/destinations',
  '/submissions',
  '/telegram-admins',
  '/owner-session',
]);
const POST_ROUTES = new Set([
  '/bot-token',
  '/bot-token/disconnect',
  '/submission-decision',
  '/destinations',
  '/telegram-admins',
  '/owner-session/start',
  '/owner-session/code',
  '/owner-session/password',
  '/owner-session/cancel',
  '/owner-session/disconnect',
]);
const DELETE_ROUTE_PATTERN = /^\/telegram-admins\/([1-9]\d{0,18})$/;
const SUBMISSION_ROUTE_PATTERN = /^\/submissions\/([1-9]\d{0,18})$/;

function parseLimit(value, fallback = 50) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, 1), 100);
}

export function createAdminHandler({ authService, botIntegrationService, repository, config } = {}) {
  if (!authService || typeof authService.requireFullSession !== 'function'
      || typeof botIntegrationService?.getStatus !== 'function'
      || !repository || typeof repository.getAdminSession !== 'function'
      || !config || typeof config.origin !== 'string') {
    throw new TypeError('Auth service, admin service, repository, and validated config are required');
  }

  function ownerService() {
    return createOwnerSessionService({ config, repository });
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
    const submissionMatch = SUBMISSION_ROUTE_PATTERN.exec(route);
    const deleteMatch = DELETE_ROUTE_PATTERN.exec(route);
    try {
      const isGet = method === 'GET' && (GET_ROUTES.has(route) || Boolean(submissionMatch));
      const isPost = method === 'POST' && POST_ROUTES.has(route);
      const isDelete = method === 'DELETE' && Boolean(deleteMatch);
      if (!isGet && !isPost && !isDelete) {
        req.resume?.();
        if (GET_ROUTES.has(route) || POST_ROUTES.has(route) || submissionMatch || deleteMatch) {
          const allow = [
            GET_ROUTES.has(route) || submissionMatch ? 'GET' : null,
            POST_ROUTES.has(route) ? 'POST' : null,
            deleteMatch ? 'DELETE' : null,
          ].filter(Boolean).join(', ');
          send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow });
        } else {
          send(res, 404, { error: 'NOT_FOUND' });
        }
        return;
      }

      const bound = await loadSessionForRequest(req, { repository, config });
      const full = await authService.requireFullSession(bound.token);
      if (!isAuthorized(full.session)) throw authError('AUTHORIZATION_REQUIRED', 403);

      if (isGet) {
        if (route === '/bot-token') {
          const status = await botIntegrationService.getStatus();
          send(res, 200, { ok: true, ...status });
          return;
        }
        if (route === '/destinations') {
          const destinations = await repository.transaction((tx) => tx.listDestinations());
          send(res, 200, { ok: true, destinations });
          return;
        }
        if (route === '/submissions') {
          const url = new URL(req.url ?? '/', 'https://panel.invalid');
          const state = url.searchParams.get('state');
          const submissions = await repository.transaction((tx) => tx.listSubmissions({
            limit: parseLimit(url.searchParams.get('limit')),
            state: state && state !== 'all' ? state : null,
          }));
          send(res, 200, { ok: true, submissions });
          return;
        }
        if (submissionMatch) {
          const submission = await repository.transaction(
            (tx) => tx.getSubmission(Number(submissionMatch[1])),
          );
          send(res, 200, { ok: true, submission });
          return;
        }
        if (route === '/telegram-admins') {
          const admins = await repository.transaction((tx) => tx.listTelegramAdmins());
          send(res, 200, { ok: true, admins });
          return;
        }
        if (route === '/owner-session') {
          const status = await ownerService().status();
          send(res, 200, { ok: true, ownerSession: status });
          return;
        }
        send(res, 404, { error: 'NOT_FOUND' });
        return;
      }

      ensureOriginHeader(req);
      verifyCsrf(req, bound.session, config);
      await authService.requireFreshStepUp(full.session);

      if (isDelete) {
        const telegramUserId = Number(deleteMatch[1]);
        if (full.session.telegramUserId !== null
            && Number(full.session.telegramUserId) === telegramUserId) {
          throw authError('ADMIN_SELF_REMOVAL_FORBIDDEN', 403);
        }
        const admins = await repository.transaction((tx) => tx.removeTelegramAdmin({
          actor: full.session, telegramUserId,
        }));
        send(res, 200, { ok: true, admins });
        return;
      }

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
      if (route === '/telegram-admins') {
        const body = await readJsonBody(req);
        const admins = await repository.transaction((tx) => tx.upsertTelegramAdmin({
          actor: full.session,
          telegramUserId: body.telegramUserId,
          displayName: body.displayName,
          createdBy: full.session.telegramUserId,
        }));
        send(res, 200, { ok: true, admins });
        return;
      }
      if (route === '/destinations') {
        const body = await readJsonBody(req);
        const integration = await repository.getBotIntegration();
        const token = await repository.getActiveBotToken();
        if (!integration || integration.status !== 'active'
            || !integration.botUserId || !token) {
          throw new ApplicationError('BOT_NOT_CONFIGURED', 400);
        }
        const destination = await configureDestination({
          actor: full.session,
          environment: body.environment,
          purpose: body.purpose,
          chatId: body.chatId,
          expectedBotUserId: integration.botUserId,
          telegram: new TelegramBotApi({ token }),
          repository,
        });
        send(res, 200, { ok: true, destination });
        return;
      }

      const service = ownerService();
      if (route === '/owner-session/start') {
        const body = await readJsonBody(req);
        const result = await service.startLogin({ phone: body.phone });
        send(res, 200, { ok: true, login: result });
        return;
      }
      if (route === '/owner-session/code') {
        const body = await readJsonBody(req);
        const result = await service.submitCode({ code: body.code });
        send(res, 200, { ok: true, login: result });
        return;
      }
      if (route === '/owner-session/password') {
        const body = await readJsonBody(req);
        const result = await service.submitPassword({ password: body.password });
        send(res, 200, { ok: true, login: result });
        return;
      }
      if (route === '/owner-session/cancel') {
        const result = await service.cancelLogin();
        send(res, 200, { ok: true, login: result });
        return;
      }
      if (route === '/owner-session/disconnect') {
        const result = await service.revokeAndDisconnect();
        send(res, 200, { ok: true, ...result });
        return;
      }

      if (route === '/bot-token') {
        const body = await readJsonBody(req);
        const status = await botIntegrationService.saveToken({
          actor: full.session,
          token: body.token,
          clientKey: getClientKey(req),
        });
        send(res, 200, { ok: true, ...status });
        return;
      }
      send(res, 404, { error: 'NOT_FOUND' });
    } catch (requestError) {
      req.resume?.();
      const status = requestError instanceof ApplicationError ? requestError.status : 500;
      const code = requestError instanceof ApplicationError ? requestError.code : 'INTERNAL_ERROR';
      send(res, status, { error: /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'INTERNAL_ERROR' });
    }
  };
}

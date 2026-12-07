import { ApplicationError } from '../domain/errors.mjs';
import { isTelegramWebhookEnabled } from '../domain/feature-flags.mjs';
import { missingDiscoveryUpdates, withRequiredDiscoveryUpdates } from '../domain/telegram-updates.mjs';
import { configureDestination } from '../services/destination-service.mjs';
import { decideSubmissionForPanel } from '../services/submission-decision-service.mjs';
import { createOwnerSessionService } from '../services/owner-session-service.mjs';
import {
  clearOwnerForwardDestination,
  configureOwnerForwardDestination,
  listOwnerDialogs,
} from '../services/owner-forward-service.mjs';
import { createOutboxDispatcher } from '../services/outbox-dispatcher.mjs';
import { createPublisherFromEnv } from '../integrations/mtproto-publisher.mjs';
import { createOwnerLoginStateCodec, OWNER_LOGIN_COOKIE } from '../security/owner-login-state.mjs';
import { qrLoginUrl } from '../integrations/mtproto-session.mjs';
import QRCode from 'qrcode';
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
  '/known-chats',
  '/submissions',
  '/telegram-admins',
  '/owner-session',
  '/owner-forward-destination',
  '/owner-dialogs',
  '/webhook',
]);
const POST_ROUTES = new Set([
  '/bot-token',
  '/bot-token/disconnect',
  '/submission-decision',
  '/destinations',
  '/telegram-admins',
  '/owner-session/qr/start',
  '/owner-session/qr/poll',
  '/owner-session/qr/password',
  '/owner-session/cancel',
  '/owner-session/disconnect',
  '/owner-forward-destination',
  '/owner-forward-destination/clear',
  '/webhook/enable',
  '/webhook/disable',
  '/drain',
]);
const DELETE_ROUTE_PATTERN = /^\/telegram-admins\/([1-9]\d{0,18})$/;
const SUBMISSION_ROUTE_PATTERN = /^\/submissions\/([1-9]\d{0,18})$/;

function readCookieValue(req, name) {
  const header = req.headers?.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function ownerLoginCookieHeader(config, value, maxAgeSeconds) {
  const attrs = [
    `${OWNER_LOGIN_COOKIE}=${value}`,
    'Path=/api/admin/owner-session',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (config.secureCookies) attrs.push('Secure');
  return attrs.join('; ');
}

async function qrDataUrl(token) {
  try {
    return await QRCode.toDataURL(qrLoginUrl(token), {
      width: 300,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#1f2d3d', light: '#ffffff' },
    });
  } catch {
    throw new ApplicationError('OWNER_QR_FAILED', 502);
  }
}

/**
 * Structural facts only — never messages, headers, tokens or session data — so the
 * function log can show which route failed and how without leaking anything.
 */
function logRequestFailure(route, method, error) {
  try {
    console.error(JSON.stringify({
      event: 'admin_request_failed',
      route,
      method,
      name: typeof error?.name === 'string' ? error.name.slice(0, 64) : 'Error',
      code: typeof error?.code === 'string' || typeof error?.code === 'number'
        ? String(error.code).slice(0, 64) : null,
    }));
  } catch {
    // Logging must never change the outcome.
  }
}

/**
 * The Owner login is a chain of network and crypto steps. Anything unexpected in it
 * becomes one explicit code the panel can explain, never a bare INTERNAL_ERROR.
 */
async function ownerLoginStep(step) {
  try {
    return await step();
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('OWNER_LOGIN_FAILED', 502);
  }
}

/**
 * Owner-login outcomes go to the audit trail as structural facts only (step, code,
 * Telegram error name). Function logs are not always readable from outside, and a
 * failed QR poll used to be invisible until someone opened DevTools. The write must
 * never change the outcome of the login step.
 */
async function recordOwnerLoginEvent(repository, session, action, metadata) {
  try {
    await repository.transaction((tx) => tx.appendAudit({
      actorAdminId: session?.adminId ?? null,
      action,
      resourceType: 'owner_session',
      metadata,
    }));
  } catch {
    // Diagnostics only.
  }
}

function ownerLoginFailureMetadata(step, error) {
  const safe = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : null);
  return {
    step,
    code: typeof error?.code === 'string' ? error.code.slice(0, 80) : null,
    rpc: safe(error?.rpc, /^[A-Z0-9_]{1,64}$/),
    // Which phase failed and why, so a retry can be diagnosed without function logs:
    // connect vs. the DC migration, the port, a bound timeout vs. a transport error.
    phase: safe(error?.phase, /^[a-z]{1,32}$/),
    transport: safe(error?.transport, /^[a-z0-9]{1,16}$/),
    cause: safe(error?.cause, /^[A-Za-z][A-Za-z0-9_]{0,63}$/)
      ?? (error?.timeout === true ? 'TIMEOUT' : null),
    dcId: Number.isSafeInteger(error?.dcId) && error.dcId > 0 && error.dcId <= 1_000
      ? error.dcId : null,
  };
}

function parseLimit(value, fallback = 50) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, 1), 100);
}

export function createAdminHandler({
  authService,
  botIntegrationService,
  repository,
  config,
  telegramFactory = (token) => new TelegramBotApi({ token }),
  ownerSessionService = null,
  mtproto = null,
  env = process.env,
} = {}) {
  if (!authService || typeof authService.requireFullSession !== 'function'
      || typeof botIntegrationService?.getStatus !== 'function'
      || !repository || typeof repository.getAdminSession !== 'function'
      || !config || typeof config.origin !== 'string') {
    throw new TypeError('Auth service, admin service, repository, and validated config are required');
  }

  // Sealed-cookie codec for the owner login steps; absent when the encryption
  // secret is missing — owner login then fails closed with OWNER_LOGIN_UNAVAILABLE.
  let loginStateCodec = null;
  if (typeof config.rateLimitSecret === 'string' && config.rateLimitSecret.length >= 16) {
    loginStateCodec = createOwnerLoginStateCodec({ secret: config.rateLimitSecret });
  }

  let ownerServiceInstance = null;
  function ownerService() {
    ownerServiceInstance ??= ownerSessionService
      ?? createOwnerSessionService({ repository, env });
    return ownerServiceInstance;
  }

  // The Owner-account MTProto executor (publish, forward, dialog list). Tests inject
  // one; otherwise it is built from the environment and the Vault session on first use.
  let mtprotoInstance = null;
  function mtprotoExecutor() {
    mtprotoInstance ??= mtproto ?? createPublisherFromEnv({ repository, env });
    return mtprotoInstance;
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
          const destinations = await repository.transaction((tx) => tx.listDestinationBindings());
          send(res, 200, { ok: true, destinations });
          return;
        }
        if (route === '/known-chats') {
          // The groups and channels the bot has actually registered (membership event
          // or channel post). It is what the destination form can accept, so the panel
          // shows it instead of making the owner guess a chat id. Read-only.
          const knownChats = await repository.transaction((tx) => tx.listKnownChats({ activeOnly: true }));
          send(res, 200, { ok: true, knownChats });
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
        if (route === '/owner-forward-destination') {
          const destination = await repository.transaction(
            (tx) => tx.getOwnerForwardDestination(),
          );
          send(res, 200, { ok: true, destination });
          return;
        }
        if (route === '/owner-dialogs') {
          // The chat titles of the Owner's personal account are not panel data: a
          // fresh Passkey confirmation is required before they are read from Telegram.
          await authService.requireFreshStepUp(full.session);
          const listed = await listOwnerDialogs({
            repository, mtproto: mtprotoExecutor(), env,
          });
          send(res, 200, { ok: true, ...listed });
          return;
        }
        if (route === '/webhook') {
          const secret = env.TELEGRAM_WEBHOOK_SECRET;
          const url = `${config.origin}/webhooks/telegram`;
          // Live truth from Telegram: the env flag only gates the inbound runtime;
          // registration is what actually makes the bot receive updates. The flag
          // is read through the same helper the inbound runtime uses, so the panel
          // can never report "enabled" while the webhook answers 503.
          let registered = false;
          let pendingUpdateCount = null;
          let lastError = null;
          let liveState = 'ok';
          let allowedUpdates = null;
          let missingDiscovery = null;
          try {
            const token = await repository.getActiveBotToken();
            if (token) {
              const info = await telegramFactory(token).getWebhookInfo();
              registered = typeof info.url === 'string' && info.url.length > 0;
              pendingUpdateCount = Number.isInteger(info.pendingUpdateCount) ? info.pendingUpdateCount : 0;
              lastError = info.lastErrorMessage ?? null;
              allowedUpdates = Array.isArray(info.allowedUpdates) ? [...info.allowedUpdates] : null;
              missingDiscovery = [...missingDiscoveryUpdates(info.allowedUpdates)];
            } else {
              liveState = 'bot_missing';
            }
          } catch {
            liveState = 'unavailable';
          }
          send(res, 200, { ok: true, webhook: {
            enabled: isTelegramWebhookEnabled(env),
            registered,
            pendingUpdateCount,
            lastError,
            liveState,
            url,
            secretConfigured: typeof secret === 'string' && secret.length >= 6,
            // What Telegram will actually deliver. `allowedUpdates: null` is Telegram's
            // default set; a non-empty `missingDiscoveryUpdates` means no group or channel
            // can ever become a known chat until the webhook is registered again.
            allowedUpdates,
            missingDiscoveryUpdates: missingDiscovery,
            discoveryOk: missingDiscovery === null ? null : missingDiscovery.length === 0,
          } });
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
        // The repository contract is deleteTelegramAdmin({ userId }); the previous
        // call used a method name that does not exist and 500'd every removal.
        await repository.transaction((tx) => tx.deleteTelegramAdmin({ userId: telegramUserId }));
        const admins = await repository.transaction((tx) => tx.listTelegramAdmins());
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
        // Repository contract: upsertTelegramAdmin({ userId, label, addedBy }) where
        // addedBy is the panel admin UUID (the table column references admin_accounts).
        await repository.transaction((tx) => tx.upsertTelegramAdmin({
          userId: body.telegramUserId,
          label: typeof body.displayName === 'string' && body.displayName.trim().length > 0
            ? body.displayName.trim().slice(0, 64)
            : `admin-${String(body.telegramUserId ?? '').slice(0, 16)}`,
          addedBy: full.session.adminId,
        }));
        const admins = await repository.transaction((tx) => tx.listTelegramAdmins());
        send(res, 200, { ok: true, admins });
        return;
      }
      if (route === '/owner-forward-destination') {
        const body = await readJsonBody(req);
        const destination = await configureOwnerForwardDestination({
          actor: full.session,
          repository,
          mtproto: mtprotoExecutor(),
          env,
          peerKey: body.peerKey,
        });
        send(res, 200, { ok: true, destination });
        return;
      }
      if (route === '/owner-forward-destination/clear') {
        const cleared = await clearOwnerForwardDestination({
          actor: full.session,
          repository,
        });
        send(res, 200, { ok: true, cleared });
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
          telegram: telegramFactory(token),
          repository,
        });
        send(res, 200, { ok: true, destination });
        return;
      }

      const service = ownerService();
      const clearLoginCookie = ownerLoginCookieHeader(config, '', 0);
      const loginCookieMaxAge = Math.floor((loginStateCodec?.ttlMs ?? 600_000) / 1000);
      const ownerStep = async (stepName, step) => {
        try {
          return await ownerLoginStep(step);
        } catch (error) {
          await recordOwnerLoginEvent(
            repository, full.session, 'owner_login.failed', ownerLoginFailureMetadata(stepName, error),
          );
          throw error;
        }
      };
      const ownerConnected = (stepName, result) => recordOwnerLoginEvent(
        repository, full.session, 'owner_login.connected', {
          step: stepName,
          ownerUserId: result.ownerUserId ?? null,
          migratedToDc: Number.isSafeInteger(result.migratedToDc) ? result.migratedToDc : null,
        },
      );
      if (route === '/owner-session/qr/start') {
        if (!loginStateCodec) throw new ApplicationError('OWNER_LOGIN_UNAVAILABLE', 503);
        const result = await ownerStep('qr/start', () => service.startQrLogin());
        if (result.status === 'connected') {
          await ownerConnected('qr/start', result);
          send(res, 200, {
            ok: true,
            login: { status: 'connected', ownerUserId: result.ownerUserId ?? null },
          }, { 'set-cookie': clearLoginCookie });
          return;
        }
        const image = await ownerStep('qr/start:image', () => qrDataUrl(result.state.token));
        const sealed = await ownerStep('qr/start:state', () => loginStateCodec.encode(result.state));
        send(res, 200, {
          ok: true,
          login: { status: 'qr', qrDataUrl: image, expiresAt: result.state.expiresAt },
        }, {
          'set-cookie': ownerLoginCookieHeader(config, sealed, loginCookieMaxAge),
        });
        return;
      }
      if (route === '/owner-session/qr/poll') {
        if (!loginStateCodec) throw new ApplicationError('OWNER_LOGIN_UNAVAILABLE', 503);
        const state = loginStateCodec.decode(readCookieValue(req, OWNER_LOGIN_COOKIE));
        if (!state) {
          const expired = new ApplicationError('OWNER_LOGIN_EXPIRED', 409);
          await recordOwnerLoginEvent(
            repository, full.session, 'owner_login.failed', ownerLoginFailureMetadata('qr/poll', expired),
          );
          throw expired;
        }
        const result = await ownerStep('qr/poll', () => service.pollQrLogin(state));
        if (result.status === 'connected') {
          await ownerConnected('qr/poll', result);
          send(res, 200, {
            ok: true,
            login: { status: 'connected', ownerUserId: result.ownerUserId ?? null },
          }, { 'set-cookie': clearLoginCookie });
          return;
        }
        if (result.status === 'password_required') {
          // The scan was accepted and the account has two-step verification: Telegram
          // will not hand over the authorization until the cloud password is checked
          // on this auth session. The sealed state now carries that session (the home
          // DC one after a migration); the password itself is never part of it.
          await recordOwnerLoginEvent(repository, full.session, 'owner_login.password_required', {
            step: 'qr/poll',
            migratedToDc: Number.isSafeInteger(result.migratedToDc) ? result.migratedToDc : null,
          });
          const sealed = await ownerStep('qr/poll:state', () => loginStateCodec.encode(result.state));
          send(res, 200, {
            ok: true,
            login: {
              status: 'password_required',
              hint: typeof result.hint === 'string' ? result.hint : null,
              expiresAt: result.state.expiresAt,
            },
          }, {
            'set-cookie': ownerLoginCookieHeader(config, sealed, loginCookieMaxAge),
          });
          return;
        }
        // Waiting: refresh the sealed cookie (the token may have rotated).
        const image = result.tokenRotated
          ? await ownerStep('qr/poll:image', () => qrDataUrl(result.state.token)) : null;
        const sealed = await ownerStep('qr/poll:state', () => loginStateCodec.encode(result.state));
        send(res, 200, {
          ok: true,
          login: {
            status: 'waiting',
            qrDataUrl: image,
            expiresAt: result.state.expiresAt,
          },
        }, {
          'set-cookie': ownerLoginCookieHeader(config, sealed, loginCookieMaxAge),
        });
        return;
      }
      if (route === '/owner-session/qr/password') {
        if (!loginStateCodec) throw new ApplicationError('OWNER_LOGIN_UNAVAILABLE', 503);
        const state = loginStateCodec.decode(readCookieValue(req, OWNER_LOGIN_COOKIE));
        if (!state) {
          const expired = new ApplicationError('OWNER_LOGIN_EXPIRED', 409);
          await recordOwnerLoginEvent(
            repository, full.session, 'owner_login.failed', ownerLoginFailureMetadata('qr/password', expired),
          );
          throw expired;
        }
        // The password is read from the body, used once for the SRP proof and dropped.
        // It is never written to the audit trail, a log line or the sealed cookie.
        const body = await readJsonBody(req);
        const password = typeof body.password === 'string' && body.password.length <= 256 ? body.password : '';
        const result = await ownerStep('qr/password', () => service.completeQrLoginWithPassword(state, password));
        await ownerConnected('qr/password', result);
        send(res, 200, {
          ok: true,
          login: { status: 'connected', ownerUserId: result.ownerUserId ?? null },
        }, { 'set-cookie': clearLoginCookie });
        return;
      }
      if (route === '/owner-session/cancel') {
        send(res, 200, { ok: true, login: { status: 'idle' } }, { 'set-cookie': clearLoginCookie });
        return;
      }
      if (route === '/owner-session/disconnect') {
        const result = await ownerLoginStep(() => service.revokeAndDisconnect());
        send(res, 200, { ok: true, ...result }, { 'set-cookie': clearLoginCookie });
        return;
      }

      if (route === '/webhook/enable') {
        const secret = env.TELEGRAM_WEBHOOK_SECRET;
        if (typeof secret !== 'string' || secret.length < 6) {
          throw new ApplicationError('WEBHOOK_SECRET_MISSING', 503);
        }
        const token = await repository.getActiveBotToken();
        if (!token) throw new ApplicationError('BOT_NOT_CONFIGURED', 400);
        const url = `${config.origin}/webhooks/telegram`;
        // my_chat_member / chat_member are what make a group or channel a
        // "known chat"; without them no destination can ever be configured.
        const allowedUpdates = withRequiredDiscoveryUpdates(['message', 'callback_query']);
        try {
          await telegramFactory(token).setWebhook({
            url,
            secretToken: secret,
            allowedUpdates,
            dropPendingUpdates: true,
          });
        } catch (error) {
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError('WEBHOOK_REGISTRATION_FAILED', 502);
        }
        await repository.transaction((tx) => tx.appendAudit({
          actorAdminId: full.session.adminId,
          action: 'webhook.enable',
          resourceType: 'telegram_webhook',
          metadata: { url },
        }));
        send(res, 200, { ok: true, webhook: { enabled: true, url, allowedUpdates } });
        return;
      }
      if (route === '/webhook/disable') {
        const token = await repository.getActiveBotToken();
        if (!token) throw new ApplicationError('BOT_NOT_CONFIGURED', 400);
        try {
          await telegramFactory(token).deleteWebhook({ dropPendingUpdates: false });
        } catch (error) {
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError('WEBHOOK_REGISTRATION_FAILED', 502);
        }
        await repository.transaction((tx) => tx.appendAudit({
          actorAdminId: full.session.adminId,
          action: 'webhook.disable',
          resourceType: 'telegram_webhook',
          metadata: {},
        }));
        send(res, 200, { ok: true, webhook: { enabled: false } });
        return;
      }
      if (route === '/drain') {
        const dispatcher = createOutboxDispatcher({
          repository,
          telegramFactory,
          mtproto: mtprotoExecutor(),
          env,
          config: {},
        });
        const summary = await dispatcher.drain({ limit: 20, maxMs: 8_000 });
        // The dispatcher reports claimed/completed/deferred/failed/uncertain; the
        // old `summary.processed` was always undefined and audited as 0.
        await repository.transaction((tx) => tx.appendAudit({
          actorAdminId: full.session.adminId,
          action: 'outbox.drain',
          resourceType: 'outbox',
          metadata: {
            claimed: summary.claimed,
            completed: summary.completed,
            deferred: summary.deferred,
            failed: summary.failed,
            uncertain: summary.uncertain,
          },
        }));
        send(res, 200, { ok: true, processed: summary.claimed, ...summary });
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
      logRequestFailure(route, method, requestError);
      const status = requestError instanceof ApplicationError ? requestError.status : 500;
      const code = requestError instanceof ApplicationError ? requestError.code : 'INTERNAL_ERROR';
      // Error codes are identifiers such as MTProto_CONNECT_FAILED: letters, digits and
      // underscores only. The previous uppercase-only pattern silently replaced every
      // mixed-case code with INTERNAL_ERROR, so the panel could never explain them.
      send(res, status, { error: /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'INTERNAL_ERROR' });
    }
  };
}

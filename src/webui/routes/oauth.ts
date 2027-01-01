import { deepSeekBalance } from '../../deepseek-http.js';
import { type DeepSeekLogins, loopbackOrigin } from '../../oauth-deepseek.js';
import { logout, oauthStatus } from '../../oauth-store.js';
import { type OpenAILogins, resumeVerification } from '../../oauth-openai.js';
import { piProvider } from '../../pi-accounts.js';
import type { PiLogins } from '../../pi-login.js';
import type { oauthProfile, Credentials } from '../../credentials.js';
import { ConflictError } from '../files.js';
import type { Handler, ResponseHandler, Routes } from './registry.js';
import { HttpError, htmlType, send, isPlainObject } from './http.js';
import type { Services } from './context.js';
import { bindingConflict, requireRevision } from './model-bindings.js';

type OAuthContext = Pick<Services, 'files' | 'providers' | 'allKnownSecrets'> & {
  deepSeek: DeepSeekLogins;
  logins: OpenAILogins;
  piLogins: PiLogins;
  deepSeekTarget(): { credential: Credentials['get']; locale: 'zh_CN' | 'en_US' };
  oauthTarget(requireConfig?: boolean): ReturnType<typeof oauthProfile>;
  guardCallback(handler: ResponseHandler, refuseLife?: boolean): ResponseHandler;
};

export function registerOAuth(routes: Routes, ctx: OAuthContext) {
  // Browser redirects carry no operator cookie. Only pending operator-created state can authorize this hop.
  routes.direct('GET', '/oauth/callback', ctx.guardCallback(async ({ request, response }) => {
    try {
      const origin = loopbackOrigin(request.headers.host, request.socket.remoteAddress);
      const next = await ctx.deepSeek.complete(ctx.deepSeekTarget().credential, origin, new URL(request.url!, origin));
      return send(response, 302, '', 'text/plain', { Location: next });
    } catch {
      return send(response, 400, 'DeepSeek sign-in failed. Check the operator page.', 'text/plain');
    }
  }, true), 'public');
  const complete = ctx.guardCallback(async ({ request, response, url }) => {
    try {
      const signed = await ctx.logins.complete(ctx.oauthTarget().file, 'http://' + request.headers.host + url.pathname + url.search);
      if (!signed.planEnabled) return send(response, 200, '<!doctype html><title>ChatGPT</title>Signed in. ChatGPT plan usage is disabled. You may close this page.', htmlType);
      return send(response, 200, '<!doctype html><title>ChatGPT</title>Signed in to ChatGPT. You may close this page.', htmlType);
    } catch {
      return send(response, 400, '<!doctype html><title>ChatGPT</title>ChatGPT sign-in failed. Try again from the operator page.', htmlType);
    }
  });
  routes.direct('GET', '/auth/openai/callback', complete, 'public');
  routes.direct('GET', '/auth/callback', complete, 'public');

  routes.on('GET', '/api/oauth/deepseek/status', () => ctx.deepSeek.status(ctx.deepSeekTarget().credential));
  routes.on('POST', '/api/oauth/deepseek/start', ({ body, origin }) => {
    if (!origin || typeof body?.configHash !== 'string') throw new HttpError(400, 'Reload the configuration.');
    ctx.files.guardConfig(body.configHash);
    const { credential, locale } = ctx.deepSeekTarget();
    ctx.allKnownSecrets();
    requireRevision(ctx.files.credentials(), body.secretRevision);
    return ctx.deepSeek.start(credential, origin, locale, body.secretRevision, body.configHash);
  });
  routes.on('POST', '/api/oauth/deepseek/cancel', ({ body }) => ctx.deepSeek.cancel(ctx.deepSeekTarget().credential, body?.sessionId));
  routes.on('POST', '/api/oauth/deepseek/logout', ({ body }) => {
    const { credential, locale } = ctx.deepSeekTarget();
    ctx.allKnownSecrets();
    requireRevision(ctx.files.credentials(), body?.secretRevision);
    return ctx.deepSeek.logout(credential, locale, body?.secretRevision);
  });
  routes.on('GET', '/api/deepseek/balance', ({ url }) => {
    const query = url.searchParams;
    const source = query.get('source');
    const credentials = ctx.files.credentials();
    requireRevision(credentials, query.get('secretRevision'));
    const key = query.get('apiKeyEnv') ?? 'DEEPSEEK_API_KEY';
    if (source === 'apiKey' && !ctx.providers().walletBinding(ctx.files.raw(), key, query)) throw new ConflictError(bindingConflict);
    const { locale } = ctx.deepSeekTarget();
    return deepSeekBalance(credentials.get, source, locale, key, credentials.revision);
  });
  // Device authorization is completed by Pi, not by an unauthenticated browser callback.
  const pi = (action: 'status' | 'start' | 'cancel' | 'logout'): Handler => async ({ params, body, url }) => {
    const account = piProvider(params[0]);
    if (!account) throw new HttpError(400, 'Unknown sign-in provider. / 未知的登录服务。');
    const query = url.searchParams;
    const session = action === 'status' ? query.get('sessionId') ?? undefined : body?.sessionId;
    if (!isPlainObject(body) || Object.keys(body).some(key => action !== 'cancel' || key !== 'sessionId')
      || query.size !== (action === 'status' && session !== undefined ? 1 : 0)
      || ((session !== undefined || action === 'cancel') && (typeof session !== 'string' || !/^[\w-]{1,128}$/.test(session)))) {
      throw new HttpError(400, 'Invalid sign-in request. / 登录请求无效。');
    }
    const { provider, label } = account;
    try {
      const { file, setupId } = ctx.oauthTarget();
      switch (action) {
        case 'status': return ctx.piLogins.status(file, provider, session);
        case 'start': return await ctx.piLogins.start(file, provider, setupId);
        case 'cancel': return ctx.piLogins.cancel(file, provider, session);
        case 'logout': return await ctx.piLogins.logout(file, provider);
      }
    } catch {
      // Provider failures can include URLs, device codes or token responses.
      throw new HttpError(400, `Could not complete the ${label} sign-in request. / 无法完成 ${label} 登录请求。`);
    }
  };
  routes.on('GET', '/api/oauth/pi/:provider/status', pi('status'));
  routes.on('POST', '/api/oauth/pi/:provider/start', pi('start'));
  routes.on('POST', '/api/oauth/pi/:provider/cancel', pi('cancel'));
  routes.on('POST', '/api/oauth/pi/:provider/logout', pi('logout'));

  routes.on('GET', '/api/oauth/openai/status', () => {
    const { file, configHash, setupStatus } = ctx.oauthTarget();
    return { ...(setupStatus ?? oauthStatus(file)), configHash };
  });
  routes.on('POST', '/api/oauth/openai/start', ({ port, body }) => {
    const { file, setupId } = ctx.oauthTarget();
    return ctx.logins.start(file, body.port ?? port, '/auth/openai/callback', body, setupId);
  });
  routes.on('POST', '/api/oauth/openai/complete', ({ body }) => {
    if (body.retryVerification === true) {
      if (typeof body.accountId !== 'string' || body.sessionId !== undefined || body.redirectUrl !== undefined) {
        throw new HttpError(400, 'Expected only the accountId for the pending ChatGPT verification.');
      }
      return resumeVerification(ctx.oauthTarget().file, body.accountId);
    }
    if (typeof body.sessionId !== 'string' || typeof body.redirectUrl !== 'string') throw new HttpError(400, 'Expected sessionId and redirectUrl.');
    return ctx.logins.complete(ctx.oauthTarget().file, body.redirectUrl, body.sessionId);
  });
  routes.on('POST', '/api/oauth/openai/logout', ({ body }) => {
    if (!isPlainObject(body) || (body.accountId !== undefined && typeof body.accountId !== 'string')) {
      throw new HttpError(400, 'Expected an optional accountId.');
    }
    const { file } = ctx.oauthTarget(!body.accountId);
    ctx.logins.clear();
    return logout(file, body.accountId);
  });
}

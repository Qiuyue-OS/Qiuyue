import { isDeepStrictEqual } from 'node:util';
import { DEEPSEEK, confirmedDeepSeekReader } from '../../deepseek-store.js';
import { CHATGPT, oauthSecrets, oauthStatus } from '../../oauth-store.js';
import { piAccount } from '../../pi-accounts.js';
import { CredentialConflictError, createRedactionSecretSource } from '../../credentials.js';
import { modelReadiness, modelUse } from '../../model.js';
import { LOCAL_NO_AUTH } from '../../model-config.js';
import { probeModel } from '../../probe.js';
import { builtinEvalCases, builtinReviewEvalCases, evalModel, type EvalProgress } from '../../eval.js';
import { ConflictError } from '../files.js';
import { allowsSetupEnvironment, catalog, remoteModelList, testEmbedding, testModel, testRerank, type ProviderProfile } from '../providers.js';
import { diagnoseError, safeDetail } from '../diagnostics.js';
import { lookupPricing } from '../pricing-lookup.js';
import type { AnalyticsWindow } from '../reader.js';
import type { EvalHistoryStore } from '../workbench.js';
import type { Handler, Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import type { Services } from './context.js';
import { accountSource } from '../../subscription.js';
import { bindingConflict, modelConflictCode, requireRevision, requireModelSource, requirePiModel } from './model-bindings.js';

type ModelsContext = Pick<Services, 'current' | 'files' | 'providers' | 'pricing' | 'reader' | 'allKnownSecrets'> & {
  knownValues(): string[];
  errorStatus(error: unknown): number;
  rememberSecrets(values: Iterable<string>): string[];
  evalHistory(): EvalHistoryStore;
};

export function registerModels(routes: Routes, ctx: ModelsContext) {
  /** All three model checks enforce the wizard's endpoint and credential binding. */
  async function modelCheck(body: any, operation: 'list' | 'test' | 'probe') {
    const started = Date.now();
    const profile = body?.provider as ProviderProfile;
    const target = operation === 'list' ? profile : body?.model;
    const ephemeralKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    const anonymous = target?.apiKeyEnv === LOCAL_NO_AUTH;
    const pi = piAccount(target?.apiKeyEnv);
    const subscription = target?.apiKeyEnv === CHATGPT || !!pi;
    const account = subscription || target?.apiKeyEnv === DEEPSEEK;
    let key: string | undefined;
    let oauthPath: string | undefined;
    const redactions = () => pi && oauthPath ? ctx.rememberSecrets(oauthSecrets(oauthPath))
      : [key ?? '', ephemeralKey, ...ctx.knownValues()];
    const diagnostic = (error: unknown, secrets = redactions()) => {
      let plan;
      try { if (!pi && oauthPath) plan = oauthStatus(oauthPath); } catch { /* Keep the original failure. */ }
      return diagnoseError(error instanceof HttpError ? error.message : error, secrets, {
        target: operation === 'list' ? 'models' : 'model', billingMode: subscription ? 'subscription' : 'api',
        provider: pi?.provider, retryAt: plan?.retryAt, quotaExceeded: plan?.quotaExceeded,
      });
    };
    try {
      if (!isPlainObject(target)) throw new HttpError(400, 'A model or provider configuration is required.');
      if (anonymous && ephemeralKey) throw new HttpError(400, 'Leave the API key empty for a keyless endpoint.');
      if (pi && operation === 'list') throw new HttpError(400, 'Use the account model list. / 请使用登录账号的模型列表。');
      const environment = operation !== 'list' && body.useEnvironment === true;
      if (environment && (ephemeralKey || !await allowsSetupEnvironment(body.model))) {
        throw new ConflictError('Choose the matching built-in provider to use this environment key.');
      }
      const configHash = typeof body.configHash === 'string' ? body.configHash : undefined;
      const secretRevision = typeof body.secretRevision === 'string' ? body.secretRevision : undefined;
      if (configHash !== undefined) ctx.files.guardConfig(configHash);
      const creds = ctx.files.credentials();
      if (subscription) oauthPath = creds.get.oauthFile;
      if (secretRevision !== undefined && secretRevision !== creds.revision) {
        throw new CredentialConflictError('Credentials changed since this page loaded. Reload before testing.');
      }
      if (!ephemeralKey) {
        const candidate = operation !== 'list' ? body.model : {
          ...profile, provider: typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : profile.name,
        };
        requireModelSource(ctx, creds, candidate, secretRevision, operation === 'list' ? profile.id : undefined, environment);
      }
      if (pi) {
        requirePiModel(creds, body.model);
        ctx.rememberSecrets(oauthSecrets(oauthPath));
      }
      const name = typeof target.apiKeyEnv === 'string' ? target.apiKeyEnv : '';
      key = anonymous || account ? undefined : ephemeralKey || creds.get(name);
      const credential = target.apiKeyEnv === DEEPSEEK ? confirmedDeepSeekReader(creds.get, creds.revision)
        : subscription ? creds.get : (requested: string) => requested === name ? key : undefined;
      if (operation === 'list') return await remoteModelList(profile, fetch, credential);
      if (operation === 'probe') {
        const result = await probeModel(body.model, {
          credential, requireVision: body.requireVision !== false, checkMidConvoTools: body.checkMidConvoTools !== false,
        });
        const { basic, vision, tools, compactionOff } = result.checks;
        const firstFailed = [basic, vision, tools, compactionOff].find(check => check.status === 'fail' && check.error);
        const secrets = redactions();
        const failure = !result.ok && firstFailed ? diagnostic(firstFailed.error, secrets) : undefined;
        for (const check of Object.values(result.checks)) {
          if (check.error) check.error = safeDetail(check.error, secrets);
          if (check.detail) check.detail = safeDetail(check.detail, secrets);
        }
        return { ...result, ...failure };
      }
      return await testModel(body.model, 60_000, credential, {
        requireVision: body.requireVision !== false,
        ...(subscription ? { pricing: ctx.pricing().read() } : {}),
      });
    } catch (error) {
      const details = diagnostic(error);
      const status = ctx.errorStatus(error);
      throw new HttpError(status, details.rawDetail, {
        ok: false, ...details, ...(status === 409 && { code: modelConflictCode(error) }), latencyMs: Date.now() - started,
        authOk: details.errorCategory === 'auth' ? false : null,
        vision: 'untested', toolCalling: 'untested',
      });
    }
  }

  routes.on('GET', '/api/model-usage', ({ url }) => {
    const rawWindow = url.searchParams.get('window');
    const window: AnalyticsWindow = rawWindow === 'today' || rawWindow === '7d' || rawWindow === '30d' ? rawWindow : '24h';
    const timeZone = window === 'today' ? ctx.current().config?.timeZone : undefined;
    return ctx.reader().modelUsage(Date.now(), { window, pricing: ctx.pricing().read(), timeZone });
  });
  routes.on('GET', '/api/pricing', () => ctx.pricing().read());
  routes.on('POST', '/api/pricing/lookup', ({ body }) => {
    const raw = ctx.files.raw();
    return lookupPricing(body?.models, raw, ctx.providers().list(raw), ctx.files.credentials().get);
  });
  routes.on('PUT', '/api/pricing', ({ body }) => ctx.pricing().save(body));
  routes.on('POST', '/api/models/resolve', ({ body }) => {
    const config = ctx.files.check(body.raw);
    return { main: modelUse(config, 'main'), review: modelUse(config, 'review'), readiness: modelReadiness(config, ctx.files.credentials().get) };
  });

  routes.on('GET', '/api/providers', () => ({ providers: ctx.providers().list(ctx.files.raw()) }));
  routes.on('PUT', '/api/providers', ({ body }) => {
    const raw = ctx.files.raw();
    const credentials = ctx.files.credentials();
    const saved = ctx.providers().list(raw);
    const providers = ctx.providers().save(body.providers, profile => {
      const account = accountSource(profile.apiKeyEnv);
      if (profile.apiKeyEnv === LOCAL_NO_AUTH || (!account && !credentials.get(profile.apiKeyEnv))) return;
      const retained = saved.some(old => isDeepStrictEqual(old, profile));
      if (!retained) requireRevision(credentials, body.secretRevision);
      if (account) return;
      const target = { ...profile, provider: profile.name };
      // Removing a conflicting entry may leave an unchanged provider as the sole destination.
      if (!ctx.providers().hasBinding(raw, target, { providers: saved })
        && !(retained && ctx.providers().hasBinding(raw, target, { providers: body.providers }))) throw new ConflictError(bindingConflict);
    });
    return { providers };
  });
  routes.on('POST', '/api/providers/models', ({ body }) => modelCheck(body, 'list'));
  routes.on('GET', '/api/catalog', ({ url }) => catalog(url.searchParams.get('provider') ?? undefined));
  routes.on('POST', '/api/test/model', ({ body }) => modelCheck(body, 'test'));
  routes.on('POST', '/api/probe/model', ({ body }) => modelCheck(body, 'probe'));
  routes.on('GET', '/api/eval/cases', ({ url }) => {
    const role = url.searchParams.get('role') === 'review' ? 'review' : 'main';
    const source = role === 'review' ? builtinReviewEvalCases : builtinEvalCases;
    return {
      role,
      cases: source.map(item => ({ id: item.id, category: item.category, description: item.description, role })),
    };
  });
  routes.on('GET', '/api/eval/history', () => ({ entries: ctx.evalHistory().list() }));
  routes.on('DELETE', '/api/eval/history/:id', ({ params }) => {
    const id = decoded(params[0]!);
    if (!id) throw new HttpError(400, 'Invalid eval run ID.');
    if (!ctx.evalHistory().remove(id)) throw new HttpError(404, 'Eval history entry not found.');
    return { removed: true, runId: id };
  });
  // Only the original POST runs the suite and records its report. Readers see
  // just the current built-in case and counts for their in-flight request.
  const activeEvals = new Map<string, EvalProgress>();
  routes.on('GET', '/api/eval/progress/:id', ({ params }) => activeEvals.get(params[0]!) ?? null);
  const evaluate = ({ body, origin }: Parameters<Handler>[0], onCaseStart?: (progress: EvalProgress) => void) => {
    const current = ctx.current();
    const { config } = current;
    if (!config) throw new HttpError(400, 'Fix configuration errors before running behavioral evaluation.');
    const credentials = ctx.files.credentials();
    ctx.allKnownSecrets(current, credentials);
    const liveSecrets = createRedactionSecretSource(() => config, credentials.paths, credentials);
    const role = body.role === 'review' ? 'review' : 'main';
    const target = body.model || modelUse(config, role).thinking;
    if (target.apiKeyEnv === DEEPSEEK && !origin) throw new HttpError(400, 'Use a local loopback address.');
    if (typeof body.configHash === 'string') ctx.files.guardConfig(body.configHash);
    const inline = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (inline && (accountSource(target.apiKeyEnv) || target.apiKeyEnv === LOCAL_NO_AUTH)) throw new HttpError(400, 'Leave the API key empty.');
    if (!inline) requireModelSource(ctx, credentials, target, body.secretRevision);
    requirePiModel(credentials, target);
    const caseIds = Array.isArray(body.caseIds) ? body.caseIds.map(String) : undefined;
    return evalModel({
      config,
      role,
      onCaseStart,
      ...(body.model ? { modelOverride: body.model } : {}),
      credential: target.apiKeyEnv === DEEPSEEK ? confirmedDeepSeekReader(credentials.get, credentials.revision)
        : inline ? name => name === target.apiKeyEnv ? inline : undefined : credentials.get,
      redactionSecrets: () => ctx.rememberSecrets(inline ? [...liveSecrets(), inline] : liveSecrets()),
      ...(caseIds?.length ? { caseIds } : {}),
    });
  };
  routes.on('POST', '/api/eval/run', async request => {
    const id = request.body.progressId;
    if (id !== undefined && (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || activeEvals.has(id))) {
      throw new HttpError(400, 'Invalid or already active evaluation progress ID.');
    }
    ctx.evalHistory().list(); // Fail before spending model calls on a result that could not be recorded.
    try {
      const report = await evaluate(request, id ? progress => activeEvals.set(id, progress) : undefined);
      // Persist only the case IDs from the sanitized report.
      const entry = ctx.evalHistory().record(report.role, report);
      return { entry, report };
    } finally {
      if (id) activeEvals.delete(id);
    }
  });

  routes.on('POST', '/api/test/embedding', ({ body }) => {
    const rawEmb = isPlainObject(body.embedding) ? body.embedding : {};
    const apiKeyEnv = typeof rawEmb.apiKeyEnv === 'string' && rawEmb.apiKeyEnv.trim() ? rawEmb.apiKeyEnv.trim() : 'MODEL_API_KEY';
    if (piAccount(apiKeyEnv)) throw new HttpError(400, 'Embeddings require a separate API key. / 向量模型需要独立的 API 密钥。');
    return testEmbedding({ enabled: true, threshold: 0.65, searchThreshold: 0.55, limit: 3, timeoutMs: 15_000, selfNames: [], ...rawEmb, apiKeyEnv }, ctx.files.credentials().get);
  });
  routes.on('POST', '/api/test/rerank', ({ body }) => {
    if (body.role !== 'rerank' && body.role !== 'searchRerank') throw new HttpError(400, 'Choose a reranker.');
    if (typeof body.configHash !== 'string') throw new HttpError(400, 'A configuration revision is required.');
    ctx.files.guardConfig(body.configHash);
    const { config } = ctx.current();
    if (!config) throw new HttpError(400, 'Fix configuration errors before testing.');
    const credentials = ctx.files.credentials();
    requireRevision(credentials, body.secretRevision);
    return testRerank(config, body.role, credentials.get);
  });
}

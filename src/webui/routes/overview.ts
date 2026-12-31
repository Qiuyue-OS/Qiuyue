import { credentialReady } from '../../oauth-store.js';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createConfigAppRegistry, type Config } from '../../config.js';
import { modelUse } from '../../model.js';
import { LOCAL_NO_AUTH } from '../../model-config.js';
import { redactStatusActions } from '../../store/conversations.js';
import { DEFAULT_LOCAL_CHAT_APP_ID, isPlaceholderModelId, summarizeLocalChatInstances } from '../../init.js';
import { busyReasons, changedSince } from '../daemon.js';
import type { OperatorFiles } from '../files.js';
import { localProbes } from '../providers.js';
import { diagnoseError, diagnosticBundle, safeDetail } from '../diagnostics.js';
import type { LifeReader } from '../reader.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject } from './http.js';
import { type Services, identityName } from './context.js';
import type { resolveServiceBackend } from './service.js';
import type { DesktopInfo } from './desktop.js';

type OverviewContext = Pick<Services,
  'files' | 'current' | 'jobs' | 'reader' | 'pricing' | 'mirror' | 'continuity' | 'allKnownSecrets' | 'probeDaemon'
> & {
  resolveServiceBackend: typeof resolveServiceBackend;
  desktopInfoPayload: DesktopInfo;
};

export function registerOverview(routes: Routes, ctx: OverviewContext) {
  function readRuntimeErrors(service: unknown, config: Config | undefined, view: 'history' | 'overview') {
    const errors = ctx.reader().recentErrors(config, view);
    if (isPlainObject(service)) {
      const message = service.lastError ?? service.error;
      if (typeof message === 'string' && message) errors.unshift({ at: null, source: 'service', target: 'service', message });
    }
    return errors;
  }

  /** Read-only first-run readiness summary; inspects manifests statically and never reveals secrets (ADR-0020). */
  function onboardingSummary(
    raw: Record<string, any>,
    config: Config | undefined,
    info: {
      daemonRunning: boolean;
      personaPath: string | undefined;
      credentials: ReturnType<OperatorFiles['credentials']>;
      context: ReturnType<Services['continuity']> | null;
      activity: ReturnType<LifeReader['activity']>;
      counts: Record<string, number>;
    },
  ) {
    const configExists = existsSync(ctx.files.configPath);
    const personaExists = Boolean(info.personaPath && existsSync(info.personaPath));
    const credentialsExists = existsSync(info.credentials.paths.file);
    const mainModel = config ? modelUse(config, 'main').thinking : (isPlainObject(raw.model) ? raw.model : {});
    const modelConfigured = !isPlaceholderModelId(mainModel?.id);
    const modelKeyEnv = typeof mainModel?.apiKeyEnv === 'string' && mainModel.apiKeyEnv.trim()
      ? mainModel.apiKeyEnv.trim()
      : 'MODEL_API_KEY';
    const modelKeySet = modelKeyEnv === LOCAL_NO_AUTH || credentialReady(modelKeyEnv, info.credentials.get);
    const modelProblems = info.context?.models?.problems ?? [];
    const modelReady = Boolean(config && modelConfigured && modelKeySet && modelProblems.length === 0);

    const baseDir = dirname(ctx.files.configPath);
    const appsDir = config?.appsDirectory ?? resolve(
      baseDir,
      typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
    );
    const registry = createConfigAppRegistry(appsDir);
    const localChatEntry = registry.get(DEFAULT_LOCAL_CHAT_APP_ID);
    const localChatInstalled = Boolean(localChatEntry);
    const localChatInstances = summarizeLocalChatInstances(config?.apps ?? raw.apps, registry);
    const hasEnabledLocalChat = localChatInstalled && localChatInstances.some(inst => inst.enabled);

    const rawApps: Record<string, unknown> = isPlainObject(config?.apps)
      ? config!.apps
      : isPlainObject(raw.apps)
        ? raw.apps
        : {};
    const hasEnabledChat = Object.entries(rawApps).some(([instanceId, entry]) => {
      if (typeof entry === 'boolean') return entry && registry.get(instanceId)?.manifest.category === 'chat';
      if (!isPlainObject(entry)) return false;
      const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;
      if (!enabled) return false;
      const appId = typeof entry.app === 'string' && entry.app.trim() ? entry.app.trim() : instanceId;
      return registry.get(appId)?.manifest.category === 'chat';
    });

    const hasMemory = Object.values(info.counts).some(count => count > 0);
    const hasEvents = Boolean(info.activity.lastTrace) || hasMemory || ctx.reader().recentEvents(1).length > 0;
    const ready = Boolean(config && personaExists && modelReady && hasEnabledChat && info.daemonRunning);

    return {
      configExists,
      configValid: Boolean(config),
      personaExists,
      credentialsExists,
      modelConfigured,
      modelKeyEnv,
      modelKeySet,
      modelReady,
      modelProblem: modelProblems[0] ?? null,
      localChatInstalled,
      localChatError: localChatInstalled ? null : (registry.error(DEFAULT_LOCAL_CHAT_APP_ID) ?? null),
      localChatInstances,
      localChatViews: localChatEntry?.manifest.views ?? [],
      hasEnabledLocalChat,
      hasEnabledChat,
      hasEvents,
      ready,
    };
  }

  routes.on('GET', '/api/setup/local-probes', () => localProbes());
  routes.on('GET', '/api/diagnostics/bundle', async () => {
    try {
      const current = ctx.current();
      const daemon = await ctx.probeDaemon();
      const service = await ctx.resolveServiceBackend(current.raw)?.state();
      return diagnosticBundle(current.config, daemon, readRuntimeErrors(service, current.config, 'history'), ctx.allKnownSecrets(current),
        ctx.mirror().connected ? ctx.mirror().status?.model : undefined);
    } catch {
      // File and database errors may contain home directories or configuration excerpts.
      throw new HttpError(400, 'Could not prepare a sanitized diagnostic bundle.');
    }
  });
  routes.on('GET', '/api/overview', async () => {
    const { raw, config, configHash, error } = ctx.current();
    const serviceBackend = ctx.resolveServiceBackend(raw);
    const { status, running, pid, startedAt } = await ctx.probeDaemon();
    const activity = ctx.reader().activity();
    const counts = ctx.reader().counts();
    const context = config ? ctx.continuity(config) : null;
    const personaFile = (() => { try { return ctx.files.personaPath(raw); } catch { return undefined; } })();
    const credentials = ctx.files.credentials();
    const changed = changedSince(startedAt, { config: ctx.files.configPath, persona: personaFile, prompt: ctx.files.activePromptPath(raw), credentials: credentials.paths.file });
    const service = serviceBackend ? await serviceBackend.state() : null;
    const errors = readRuntimeErrors(service, config, 'overview');
    const secrets = errors.length ? ctx.allKnownSecrets({ raw, config }, credentials) : [];
    const runtimeErrors = errors.map(({ at, source, message, ...context }) => ({ at, source, ...diagnoseError(message, secrets, context) }));
    const budget = ctx.reader().budget(config, ctx.pricing().read());
    const onboarding = onboardingSummary(raw, config, {
      daemonRunning: running,
      personaPath: personaFile,
      credentials,
      context,
      activity,
      counts,
    });
    return {
      lang: config?.uiLanguage ?? (raw.uiLanguage === 'zh' ? 'zh' : 'en'),
      identityName: identityName(config, raw),
      timeZone: config?.timeZone,
      configPath: ctx.files.configPath,
      config: {
        valid: Boolean(config),
        hash: configHash,
        error,
        embedding: { enabled: config ? config.embedding.enabled : raw.embedding?.enabled === true },
      },
      daemon: { running, pid, startedAt, changed },
      // A pending config edit may give an existing tool namespace a different meaning.
      instanceMeta: config && !changed.includes('config')
        ? Object.entries(config.apps).map(([instanceId, instance]) => ({ instanceId, appId: instance.app })) : [],
      service: service && 'lastError' in service && service.lastError
        ? { ...service, lastError: safeDetail(service.lastError, secrets) } : service,
      runtimeErrors, budget,
      desktop: ctx.desktopInfoPayload(),
      live: { connected: ctx.mirror().connected, message: ctx.mirror().message },
      status: status && redactStatusActions(status, () => ctx.allKnownSecrets({ raw, config }, credentials)),
      busy: busyReasons(ctx.mirror(), ctx.reader()), activity, counts, forgetRevision: ctx.reader().forgetRevision(),
      context, onboarding, job: ctx.jobs().job ?? null,
    };
  }, { startup: true });
}

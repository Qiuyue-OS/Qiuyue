import { bundled } from '../bundled-management.mjs';
import { appContributions } from '../app-contributions.js';
import { credentialReady } from '../../oauth-store.js';
import { existsSync } from 'node:fs';
import { createConfigAppRegistry, type Config } from '../../config.js';
import { modelUse } from '../../model.js';
import { LOCAL_NO_AUTH } from '../../model-config.js';
import { redactStatusActions } from '../../store/conversations.js';
import { DEFAULT_LOCAL_CHAT_APP_ID, isPlaceholderModelId, summarizeLocalChatInstances } from '../../init.js';
import { composerDescriptor } from '../composer.js';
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

    const appsDir = config?.appsDirectory ?? ctx.files.appsDirectory(raw, true);
    const registry = createConfigAppRegistry(appsDir);
    const { appModels, appCollections } = appContributions(raw, ctx.files.base, registry);
    const appModelLinks = appModels
      .map(({ role, model }) => ({ role, capability: model.capability }));
    // Only labels and static view references go in the overview, never settings or credentials.
    const bindings = new Map(Object.entries(config?.apps ?? {}).map(([instanceId, app]) => [instanceId, app.app]));
    if (config) for (const entry of registry.list()) {
      if (!entry.traits.multiInstance && entry.manifest.defaultEnabled && !bindings.has(entry.id)) bindings.set(entry.id, entry.id);
    }
    const instanceMeta = [...bindings].map(([instanceId, appId]) => {
      const entry = registry.get(appId);
      const declarations = entry?.manifest.management;
      const widgets = config?.apps[instanceId]?.enabled !== false && entry?.manifest.contributes?.widgets;
      const metadata = { instanceId, appId, ...(widgets && widgets.length ? { widgets } : {}) };
      if (!entry || !declarations) return metadata;
      const { label, operations } = declarations;
      const fallback = Object.hasOwn(bundled, appId) ? bundled[appId] : undefined;
      if (fallback && JSON.stringify([label, operations]) === JSON.stringify([fallback.label, fallback.operations])) return metadata;
      return { ...metadata, singleton: !entry.traits.multiInstance, management: { label, operations } };
    });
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
      instanceMeta,
      appModelLinks, appCollections,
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
      composers: [...bindings].flatMap(([id, app]) => composerDescriptor(config, id, registry.get(app)?.manifest) ?? []),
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
    const { instanceMeta, appModelLinks, appCollections, ...onboarding } = onboardingSummary(raw, config, {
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
      instanceMeta: changed.includes('config') ? [] : instanceMeta,
      appModelLinks, appCollections,
      service: service && 'lastError' in service && service.lastError
        ? { ...service, lastError: safeDetail(service.lastError, secrets) } : service,
      runtimeErrors, budget,
      desktop: ctx.desktopInfoPayload(),
      live: { connected: ctx.mirror().connected, message: ctx.mirror().message },
      status: status && redactStatusActions(status, () => ctx.allKnownSecrets({ raw, config }, credentials)),
      busy: busyReasons(ctx.mirror(), ctx.reader()), activity, counts, memoryRevision: ctx.reader().memoryRevision(), forgetRevision: ctx.reader().forgetRevision(),
      context, onboarding, job: ctx.jobs().job ?? null,
    };
  }, { startup: true });
}

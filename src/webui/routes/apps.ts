import { BUILTIN_APP_IDS } from '../../apps/index.js';
import { appCredentialReferences, declaredFallbackCredentialNames } from '../../credentials.js';
import { dirname, resolve } from 'node:path';
import { createConfigAppRegistry } from '../../config.js';
import { errorText } from '../../domain.js';
import { appActionRevision, type AppManagerStatus, type AppReloadResult } from '../../app-manager.js';
import {
  CREDENTIAL_ENV_PATTERN,
  formatAppToolName,
  normalizeToolPermissions,
  permitsCatalogOperation,
  type ResolvedAppTraits,
} from '../../app-manifest.js';
import { appCredentialPolicy } from '../public/credential-target.js';
import { hash } from '../files.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject } from './http.js';
import type { Services, createInspection } from './context.js';
import { resolveInstanceTokenEnv, mergeAppSettings } from './app-instances.js';
import { officialPackageUpdates } from './packages.js';

type AppsContext = Pick<Services,
  'files' | 'current' | 'bundledAppsDir' | 'callDaemon' | 'control' | 'probeDaemon' | 'continuity' | 'invalidate'
> & {
  instanceTools: ReturnType<typeof createInspection>['instanceTools'];
};

export function registerApps(routes: Routes, ctx: AppsContext) {
  const listApps = async () => {
    const { raw, config, error } = ctx.current();
    const configHash = (() => { try { return hash(ctx.files.configText()); } catch { return ''; } })();
    let running: AppManagerStatus | null = null;
    let runtimeError: string | undefined;
    try { running = await ctx.callDaemon({ args: ['apps', 'status'] }) as AppManagerStatus; }
    catch (err) { runtimeError = errorText(err); }

    const daemonRunning = Boolean(running) || (await ctx.probeDaemon()).running;
    const baseDir = dirname(ctx.files.configPath);
    const appsDirectory = config?.appsDirectory ?? resolve(baseDir, typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const appsDataDirectory = config?.appsDataDirectory ?? resolve(baseDir, typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory : 'data/apps');
    const appReloadTimeoutMs = config?.appReloadTimeoutMs ?? (typeof raw.appReloadTimeoutMs === 'number' ? raw.appReloadTimeoutMs : 120_000);

    // Strictly static discovery (app.json + catalog.json): never executes external index.mjs (ADR-0020).
    const registry = createConfigAppRegistry(appsDirectory);
    const discoveredEntries = registry.list();
    const diagnostics = registry.diagnostics();
    const metadata = Object.fromEntries(discoveredEntries.map(entry => [entry.id, entry.manifest]));
    const errors = Object.fromEntries(diagnostics.map(diag => [diag.id, diag.error]));

    const { info: updateInfo } = officialPackageUpdates(ctx.bundledAppsDir, appsDirectory);
    const templates = discoveredEntries.map(entry => {
      const update = updateInfo(entry.id, entry.manifest.version);
      const providerTokenEnvs = entry.manifest.traits?.credential?.providerDefaultEnvs;
      return {
        id: entry.id,
        origin: entry.origin,
        manifest: entry.manifest,
        traits: entry.traits,
        tokenPolicy: appCredentialPolicy(entry.manifest, entry.id),
        ...(providerTokenEnvs ? { providerTokenEnvs } : {}),
        category: entry.manifest.category ?? 'utility',
        provides: entry.manifest.provides ?? [],
        requires: entry.manifest.requires ?? [],
        permissions: entry.manifest.permissions ?? null,
        views: entry.manifest.views ?? [],
        hasCatalog: Boolean(entry.catalog),
        catalogActionCount: entry.catalog?.actions.length ?? 0,
        catalogSource: entry.catalog?.source ?? null,
        ...(entry.catalogError ? { catalogError: entry.catalogError } : {}),
        directory: entry.directory ?? null,
        ...update,
      };
    });

    const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
    const inspected = config ? ctx.continuity(config) : null;
    const inspectedInstanceTools = config ? ctx.instanceTools() : undefined;

    // Read credential status metadata only (masked value / source / set boolean — never raw secret values).
    const credRefs = appCredentialReferences({ appsDirectory, apps: config?.apps ?? (rawAppsObj as Record<string, any>) }, registry);
    const credNames = new Set<string>([
      ...credRefs.map(ref => ref.name),
      ...declaredFallbackCredentialNames(discoveredEntries),
    ]);
    for (const value of Object.values(rawAppsObj)) {
      if (isPlainObject(value) && typeof value.tokenEnv === 'string' && CREDENTIAL_ENV_PATTERN.test(value.tokenEnv)) {
        credNames.add(value.tokenEnv);
      }
    }
    const credentials = ctx.files.credentials();
    const credStatusMap = new Map(
      credentials.list([...credNames]).map(item => [
        item.name,
        { name: item.name, set: item.set, source: item.source, writable: item.writable, maskedValue: item.value },
      ]),
    );
    const resolveCredStatus = (name: string) => {
      const cached = credStatusMap.get(name);
      if (cached) return cached;
      const item = credentials.list([name]).find(entry => entry.name === name);
      const status = item
        ? { name: item.name, set: item.set, source: item.source, writable: item.writable, maskedValue: item.value }
        : { name, set: false, source: 'missing' as const, writable: true, maskedValue: '' };
      credStatusMap.set(name, status);
      return status;
    };

    const runningMap = new Map((running?.apps ?? []).map(app => [app.instanceId, app]));
    const orderedIds: string[] = [];
    const seenIds = new Set<string>();
    const pushId = (id: string) => { if (!seenIds.has(id)) { seenIds.add(id); orderedIds.push(id); } };

    for (const id of Object.keys(rawAppsObj)) pushId(id);
    for (const entry of discoveredEntries) {
      if (!entry.traits.multiInstance && entry.manifest.defaultEnabled === true) pushId(entry.id);
    }
    for (const live of running?.apps ?? []) pushId(live.instanceId);

    const instances = orderedIds.map(instanceId => {
      const rawEntry = Object.hasOwn(rawAppsObj, instanceId) ? rawAppsObj[instanceId] : undefined;
      const rawObj: Record<string, unknown> = isPlainObject(rawEntry) ? rawEntry : {};
      const cfgEntry = config?.apps[instanceId];
      const live = runningMap.get(instanceId);
      const appId = cfgEntry?.app
        ?? (typeof rawObj.app === 'string' && rawObj.app.trim() ? rawObj.app.trim() : undefined)
        ?? live?.appId
        ?? instanceId;
      const regEntry = registry.get(appId);
      const traits: ResolvedAppTraits = regEntry?.traits ?? {
        multiInstance: false,
        reload: live?.reload ?? 'hot',
        essential: live?.essential ?? false,
      };
      const configured = Object.hasOwn(rawAppsObj, instanceId);
      const autoEnabled = !configured && Boolean(regEntry && !regEntry.traits.multiInstance && regEntry.manifest.defaultEnabled === true);
      const removedFromConfig = !configured && !autoEnabled && Boolean(live);
      const enabled = cfgEntry
        ? cfgEntry.enabled
        : typeof rawEntry === 'boolean'
          ? rawEntry
          : isPlainObject(rawEntry)
            ? (typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true)
            : autoEnabled
              ? true
              : false;
      const essential = cfgEntry?.essential
        ?? (typeof rawObj.essential === 'boolean' ? rawObj.essential : undefined)
        ?? live?.essential
        ?? traits.essential;
      const essentialOverride = cfgEntry?.essential !== undefined
        ? cfgEntry.essential
        : (typeof rawObj.essential === 'boolean' ? rawObj.essential : null);
      const accountId = cfgEntry?.accountId
        ?? (typeof rawObj.accountId === 'string' && rawObj.accountId.trim() ? rawObj.accountId.trim() : undefined)
        ?? live?.account?.accountId
        ?? null;
      const account = traits.account && accountId
        ? { platform: traits.account.platform, accountId }
        : (live?.account ?? null);

      const rawSettings = isPlainObject(rawObj.settings) ? structuredClone(rawObj.settings) : {};
      const settings = mergeAppSettings(regEntry?.manifest.defaults, rawSettings);
      const rawTokenEnv = typeof rawObj.tokenEnv === 'string' && rawObj.tokenEnv.trim() ? rawObj.tokenEnv.trim() : null;
      const tokenEnv = resolveInstanceTokenEnv(appId, regEntry, rawObj, settings);
      const tokenStatus = tokenEnv ? resolveCredStatus(tokenEnv) : null;

      let tools: { allow: '*' | string[]; deny: string[] } = { allow: '*', deny: [] };
      if (cfgEntry) {
        tools = cfgEntry.tools;
      } else if (rawObj.tools !== undefined) {
        try { tools = normalizeToolPermissions(rawObj.tools); } catch { /* fallback for invalid draft */ }
      }

      const hasCatalog = Boolean(regEntry?.catalog);
      const catalogActionCount = regEntry?.catalog?.actions.length ?? 0;
      const defaultDeny = new Set(regEntry?.catalog?.defaultDeny);
      const allowedOperations = regEntry?.catalog?.actions.filter(action => permitsCatalogOperation(tools, action.name, defaultDeny));
      const allowedOperationCount = allowedOperations?.length ?? null;

      let toolNames: string[] = [];
      if (enabled) {
        if (regEntry?.origin === 'builtin' && inspectedInstanceTools?.[instanceId]) {
          toolNames = inspectedInstanceTools[instanceId]!;
        } else if (allowedOperations) {
          toolNames = allowedOperations.map(action => formatAppToolName(instanceId, action.name, traits.multiInstance));
        }
      }

      const reloadMode = live?.reload ?? traits.reload ?? 'hot';
      const restartRequired = live ? live.restartRequired : reloadMode === 'restart';
      const pending = live?.pending ?? false;
      const state = daemonRunning
        ? (live ? live.state : (enabled ? 'unloaded' : 'disabled'))
        : (regEntry?.catalogError && enabled ? 'failed' : enabled ? 'stopped' : 'disabled');
      const instanceError = live?.error
        ?? regEntry?.catalogError
        ?? (!regEntry ? (registry.error(appId) ?? `Unknown app "${appId}".`) : null);

      return {
        instanceId,
        appId,
        origin: regEntry?.origin ?? live?.origin ?? 'unknown',
        name: regEntry?.manifest.name ?? live?.name ?? appId,
        version: regEntry?.manifest.version ?? live?.version ?? (regEntry?.origin === 'builtin' ? 'built-in' : null),
        description: regEntry?.manifest.description ?? '',
        management: regEntry?.manifest.management,
        category: regEntry?.manifest.category ?? live?.category ?? 'utility',
        configured,
        autoEnabled,
        removedFromConfig,
        enabled,
        essential,
        essentialOverride,
        account,
        accountId,
        tokenEnv,
        rawTokenEnv,
        tokenStatus,
        tools,
        settings,
        rawSettings,
        traits,
        provides: regEntry?.manifest.provides ?? [],
        requires: regEntry?.manifest.requires ?? [],
        permissions: regEntry?.manifest.permissions ?? null,
        views: regEntry?.manifest.views ?? [],
        actionRevision: appActionRevision(regEntry?.manifest),
        hasCatalog,
        catalogActionCount,
        allowedOperationCount,
        reloadMode,
        restartRequired,
        pending,
        state,
        loadedAt: live?.loadedAt ?? null,
        error: instanceError,
        toolCount: toolNames.length,
        toolNames,
      };
    });

    const configuredInstances = Object.keys(config?.apps ?? rawAppsObj);
    const ids = [...new Set([...BUILTIN_APP_IDS, ...discoveredEntries.map(entry => entry.id), ...configuredInstances, ...(running?.apps.map(app => app.instanceId) ?? [])])];

    return {
      templates,
      instances,
      diagnostics,
      daemonRunning,
      appsDirectory,
      appsDataDirectory,
      appReloadTimeoutMs,
      configHash,
      // Existing compatibility fields retained for seamless consumers and tests:
      ids,
      metadata,
      errors,
      builtinIds: [...BUILTIN_APP_IDS],
      discovered: discoveredEntries,
      configured: config?.apps ?? raw.apps ?? {},
      switches: config?.apps ?? raw.apps ?? {},
      inspected,
      error: error ?? null,
      running,
      runtimeError,
      directory: appsDirectory,
    };
  };

  const reloadApps = async ({ body }: { body: any }) => {
    const target = body.target ?? body.id ?? 'all';
    if (typeof target !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(target)) {
      throw new HttpError(400, 'Invalid app or instance ID.');
    }
    const result = await ctx.control(['apps', 'reload', target]) as AppReloadResult;
    const results: { instanceId: string; status: 'reloaded' | 'restart_required' | 'error'; reason?: string; error?: string }[] = [];
    for (const instanceId of result.changed ?? []) {
      results.push({ instanceId, status: 'reloaded' });
    }
    for (const instanceId of result.skippedRestartRequired ?? []) {
      results.push({
        instanceId,
        status: 'restart_required',
        ...(result.reason ? { reason: result.reason } : {}),
      });
    }
    if (result.status === 'failed') {
      results.push({
        instanceId: result.target,
        status: 'error',
        ...(result.error ? { error: result.error } : {}),
      });
    }
    ctx.invalidate();
    return {
      ...result,
      reloaded: result.changed ?? [],
      results,
    };
  };

  routes.on('GET', '/api/apps', listApps);
  routes.on('GET', '/api/plugins', listApps);
  routes.on('POST', '/api/apps/reload', reloadApps);
  routes.on('POST', '/api/plugins/reload', reloadApps);
}

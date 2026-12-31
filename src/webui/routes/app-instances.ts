import { dirname, resolve } from 'node:path';
import { createConfigAppRegistry } from '../../config.js';
import { assertValidInstanceId, manifestCredentialFields, normalizeToolPermissions } from '../../app-manifest.js';
import type { AppRegistryEntry } from '../../app-registry.js';
import { credentialTarget, requiresCredentialToEnable } from '../public/credential-target.js';
import { type OperatorFiles, hash } from '../files.js';
import type { Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import type { Services } from './context.js';

export function mergeAppSettings(
  defaults: Record<string, unknown> | undefined,
  rawSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...structuredClone(defaults ?? {}),
    ...structuredClone(rawSettings ?? {}),
  };
  if (isPlainObject(defaults?.features) && isPlainObject(rawSettings?.features)) {
    merged.features = {
      ...structuredClone(defaults.features),
      ...structuredClone(rawSettings.features),
    };
  }
  return merged;
}

export function resolveInstanceTokenEnv(
  appId: string,
  entry: AppRegistryEntry | undefined,
  rawObj: Record<string, unknown>,
  mergedSettings: Record<string, unknown>,
): string | null {
  const target = credentialTarget(appId, entry?.manifest, rawObj.tokenEnv, mergedSettings, entry?.manifest.traits?.credential?.providerDefaultEnvs);
  if (target.effective) return target.effective;
  if (entry) {
    for (const field of manifestCredentialFields(entry.manifest)) {
      const value = mergedSettings[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

function assertEssentialInstanceCredentials(
  entry: AppRegistryEntry,
  instanceId: string,
  payload: Record<string, unknown>,
  credentials: ReturnType<OperatorFiles['credentials']>,
): void {
  const enabled = typeof payload.enabled === 'boolean' ? payload.enabled : true;
  if (!enabled) return;

  const account = entry.traits.account;
  const essential = typeof payload.essential === 'boolean' ? payload.essential : entry.traits.essential;
  const settings = mergeAppSettings(entry.manifest.defaults, isPlainObject(payload.settings) ? payload.settings : {});
  const tokenEnv = resolveInstanceTokenEnv(entry.id, entry, payload, settings);
  if (!requiresCredentialToEnable({
    traits: entry.traits,
    manifest: entry.manifest,
    appId: entry.id,
    effectiveEssential: essential,
    effectiveTokenEnv: tokenEnv,
  }) || !tokenEnv) return;

  const token = credentials.get(tokenEnv)?.trim() ?? '';
  const appLabel = entry.manifest.name ?? entry.id;
  if (!token) {
    throw new HttpError(
      400,
      `Cannot enable "${instanceId}" (${appLabel}): required credential ${tokenEnv} is not set. `
      + `Set it in Models & keys → Credentials, or save a draft with enabled: false. / `
      + `无法启用「${instanceId}」（${appLabel}）：请在「模型与凭据 → 凭据」填写 ${tokenEnv}，或将实例保存为停用草稿。`,
    );
  }
  if (account?.tokenFormat === 'id-token' && !/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new HttpError(
      400,
      `Cannot enable "${instanceId}" (${appLabel}): credential ${tokenEnv} must use the "id:token" format. `
      + `Correct it in Models & keys → Credentials, or save a draft with enabled: false. / `
      + `无法启用「${instanceId}」（${appLabel}）：请在「模型与凭据 → 凭据」将 ${tokenEnv} 改为 id:token 格式，或将实例保存为停用草稿。`,
    );
  }
}

export function buildAppInstancePayload(
  appId: string,
  existing: unknown,
  patch: Record<string, unknown>,
  isCreate: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    typeof existing === 'boolean'
      ? { app: appId, enabled: existing }
      : isPlainObject(existing)
        ? structuredClone(existing)
        : {};
  const next: Record<string, unknown> = { ...base, app: appId };

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
    next.enabled = patch.enabled;
  } else if (isCreate && next.enabled === undefined) {
    next.enabled = true;
  }

  if (Object.hasOwn(patch, 'essential')) {
    if (patch.essential === null || patch.essential === undefined) delete next.essential;
    else if (typeof patch.essential === 'boolean') next.essential = patch.essential;
    else throw new HttpError(400, 'essential must be a boolean or null.');
  }

  if (Object.hasOwn(patch, 'accountId')) {
    if (patch.accountId === null || patch.accountId === undefined || patch.accountId === '') {
      delete next.accountId;
    } else if (typeof patch.accountId === 'string') {
      next.accountId = patch.accountId.trim();
    } else {
      throw new HttpError(400, 'accountId must be a string or null.');
    }
  }

  if (Object.hasOwn(patch, 'tokenEnv')) {
    if (patch.tokenEnv === null || patch.tokenEnv === undefined || patch.tokenEnv === '') {
      delete next.tokenEnv;
    } else if (typeof patch.tokenEnv === 'string') {
      next.tokenEnv = patch.tokenEnv.trim();
    } else {
      throw new HttpError(400, 'tokenEnv must be a string or null.');
    }
  }

  if (Object.hasOwn(patch, 'tools')) {
    if (patch.tools === null || patch.tools === undefined) {
      delete next.tools;
    } else {
      const normalized = normalizeToolPermissions(patch.tools);
      next.tools = {
        allow: normalized.allow === '*' ? '*' : [...normalized.allow].sort(),
        deny: [...normalized.deny].sort(),
      };
    }
  }

  if (Object.hasOwn(patch, 'settings')) {
    if (patch.settings === null || patch.settings === undefined) {
      delete next.settings;
    } else if (isPlainObject(patch.settings)) {
      const cleaned = Object.fromEntries(
        Object.entries(structuredClone(patch.settings)).filter(([, value]) => value !== undefined),
      );
      if (Object.keys(cleaned).length > 0) next.settings = cleaned;
      else delete next.settings;
    } else {
      throw new HttpError(400, 'settings must be an object.');
    }
  }

  return next;
}

type AppInstancesContext = Pick<Services, 'files' | 'current' | 'continuity' | 'invalidate'>;

export function registerAppInstances(routes: Routes, ctx: AppInstancesContext) {
  const loadCatalog = (appId: string | undefined) => {
    if (!appId) throw new HttpError(404, 'Unknown app.');
    const { raw, config } = ctx.current();
    const appsDir = config?.appsDirectory ?? resolve(dirname(ctx.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const registry = createConfigAppRegistry(appsDir);
    if (!registry.has(appId)) throw new HttpError(404, `Unknown app "${appId}".`);
    const catalog = registry.catalog(appId);
    if (!catalog) throw new HttpError(404, `No static catalog available for app "${appId}".`);
    return catalog;
  };

  const createAppInstanceConfig = ({ body }: { body: any }) => {
    const raw = ctx.files.raw();
    const appsDir = resolve(dirname(ctx.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const registry = createConfigAppRegistry(appsDir);
    const appId = typeof body.app === 'string' ? body.app.trim() : '';
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
    if (!appId) throw new HttpError(400, 'app is required.');
    const entry = registry.get(appId);
    if (!entry) {
      const discoveryError = registry.error(appId);
      throw new HttpError(400, discoveryError ? `App "${appId}" failed discovery: ${discoveryError}` : `Unknown app "${appId}".`);
    }
    assertValidInstanceId(instanceId, entry.id, entry.traits.multiInstance);

    const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
    if (Object.hasOwn(currentApps, instanceId)) {
      throw new HttpError(409, `App instance "${instanceId}" already exists.`);
    }
    const nextInstancePayload = buildAppInstancePayload(entry.id, undefined, body, true);
    assertEssentialInstanceCredentials(entry, instanceId, nextInstancePayload, ctx.files.credentials());
    currentApps[instanceId] = nextInstancePayload;
    const nextRaw = { ...raw, apps: currentApps };
    const saved = ctx.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
    ctx.invalidate();
    return {
      instanceId,
      instance: saved.apps[instanceId],
      hash: hash(ctx.files.configText()),
      context: ctx.continuity(saved),
      reloadMode: entry.traits.reload,
      restartRequired: entry.traits.reload === 'restart',
    };
  };

  const updateAppInstanceConfig = ({ params, body }: { params: string[]; body: any }) => {
    const instanceId = decoded(params[0]!);
    if (!instanceId) throw new HttpError(400, 'Invalid instance ID.');
    const raw = ctx.files.raw();
    const appsDir = resolve(dirname(ctx.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const registry = createConfigAppRegistry(appsDir);
    const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
    const existsInConfig = Object.hasOwn(currentApps, instanceId);
    const existing = existsInConfig ? currentApps[instanceId] : undefined;

    let appId: string;
    if (existsInConfig) {
      appId = isPlainObject(existing) && typeof existing.app === 'string' && existing.app.trim()
        ? existing.app.trim()
        : instanceId;
      if (typeof body.app === 'string' && body.app.trim() && body.app.trim() !== appId) {
        throw new HttpError(400, `Cannot change app type of existing instance "${instanceId}" from "${appId}" to "${body.app}".`);
      }
    } else {
      const singleton = registry.get(instanceId);
      if (!singleton || singleton.traits.multiInstance) {
        throw new HttpError(404, `App instance "${instanceId}" was not found.`);
      }
      appId = singleton.id;
    }

    const entry = registry.get(appId);
    if (!entry) {
      const discoveryError = registry.error(appId);
      throw new HttpError(400, discoveryError ? `App "${appId}" failed discovery: ${discoveryError}` : `Unknown app "${appId}".`);
    }

    const nextInstancePayload = buildAppInstancePayload(entry.id, existing, body, !existsInConfig);
    assertEssentialInstanceCredentials(entry, instanceId, nextInstancePayload, ctx.files.credentials());
    currentApps[instanceId] = nextInstancePayload;
    const nextRaw = { ...raw, apps: currentApps };
    const saved = ctx.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
    ctx.invalidate();
    return {
      instanceId,
      instance: saved.apps[instanceId],
      hash: hash(ctx.files.configText()),
      context: ctx.continuity(saved),
      reloadMode: entry.traits.reload,
      restartRequired: entry.traits.reload === 'restart',
    };
  };

  const deleteAppInstanceConfig = ({ params, body }: { params: string[]; body: any }) => {
    const instanceId = decoded(params[0]!);
    if (!instanceId) throw new HttpError(400, 'Invalid instance ID.');
    const raw = ctx.files.raw();
    const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
    if (!Object.hasOwn(currentApps, instanceId)) {
      throw new HttpError(404, `App instance "${instanceId}" was not found.`);
    }
    const existing = currentApps[instanceId];
    const appId = isPlainObject(existing) && typeof existing.app === 'string' && existing.app.trim()
      ? existing.app.trim()
      : instanceId;
    const appsDir = resolve(dirname(ctx.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const registry = createConfigAppRegistry(appsDir);
    const entry = registry.get(appId);
    if (entry && !entry.traits.multiInstance) {
      throw new HttpError(400, `Singleton app "${instanceId}" cannot be deleted; disable it instead.`);
    }

    delete currentApps[instanceId];
    const nextRaw = { ...raw, apps: currentApps };
    const saved = ctx.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
    ctx.invalidate();
    return {
      deleted: true,
      instanceId,
      hash: hash(ctx.files.configText()),
      context: ctx.continuity(saved),
      reloadMode: entry?.traits.reload ?? 'hot',
      restartRequired: entry?.traits.reload === 'restart',
    };
  };

  routes.on('POST', '/api/apps/instances', createAppInstanceConfig);
  routes.on('PUT', '/api/apps/instances/:instanceId', updateAppInstanceConfig);
  routes.on('DELETE', '/api/apps/instances/:instanceId', deleteAppInstanceConfig);
  routes.on('GET', '/api/apps/:appId/catalog', ({ params }) => loadCatalog(decoded(params[0]!)));
  routes.on('GET', '/api/adapters/:driver/catalog', ({ params }) => loadCatalog(decoded(params[0]!)));
}

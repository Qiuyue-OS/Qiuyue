import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { errorText } from '../../domain.js';
import type { AppManagerStatus } from '../../app-manager.js';
import { validAppId } from '../../app-manifest.js';
import { BUILTIN_APP_IDS } from '../../apps/index.js';
import {
  computeAppIntegrity,
  installAppPackage,
  listAvailableBuiltinPackages,
  listInstalledPackages,
  removeAppPackage,
  readAppsLockfile,
  type AppLockEntry,
  type InstalledAppPackageInfo,
} from '../../app-pkg.js';
import { ui } from '../../ui-language.js';
import { compareSemver, isSemver } from '../desktop.js';
import type { Routes } from './registry.js';
import { decoded, HttpError, isPlainObject } from './http.js';
import type { Services } from './context.js';

const BUILTIN_APP_ID_SET = new Set<string>(BUILTIN_APP_IDS);

// Only a matching first-party lock entry identifies an official installation.
// A manifest with the same ID may instead be a fork, local directory or Git package.
export function officialPackageUpdates(bundledDir: string | null, appsDir: string, installed?: InstalledAppPackageInfo[]) {
  const available = listAvailableBuiltinPackages(undefined, bundledDir ?? undefined);
  const bundled = new Map(available.filter(item => bundledDir && !item.isolatedDependencies
    && item.directory === join(bundledDir, item.id)
    && ['index.mjs', 'index.js'].some(file => existsSync(join(item.directory, file))))
    .map(item => [item.id, item.version]));
  let locks: Record<string, AppLockEntry> = {};
  const verified = new Map(installed?.map(pkg => [pkg.id, pkg]));
  if (!installed && bundled.size) {
    try { locks = readAppsLockfile(appsDir).apps; } catch { /* Keep the repair UI available, offer no updates. */ }
  }
  const info = (id: string, current?: string) => {
    const pkg = verified.get(id);
    const lock = installed ? pkg?.lock : locks[id];
    const bundledVersion = bundled.get(id) ?? null;
    const newer = Boolean(current && bundledVersion && lock?.source.kind === 'builtin-package'
      && lock.source.ref === id && lock.id === id && lock.version === current
      && isSemver(current) && isSemver(bundledVersion) && compareSemver(bundledVersion, current) > 0);
    // /api/apps polls frequently. Hash only possible upgrades there. Package
    // listings and writes already verified each directory against its own lock.
    let integrityOk = pkg?.integrityOk ?? null;
    if (!installed && newer && lock) {
      try { integrityOk = computeAppIntegrity(join(appsDir, id)) === lock.integrity; }
      catch { integrityOk = false; }
    }
    return { bundledVersion, integrityOk, updateAvailable: newer && integrityOk === true };
  };
  return { available, info };
}

type PackagesContext = Pick<Services,
  'files' | 'current' | 'callDaemon' | 'bundledAppsDir' | 'installPackage' | 'managementTokenEnvNames' | 'invalidate'
>;

export function registerPackages(routes: Routes, ctx: PackagesContext) {
  routes.on('GET', '/api/apps/packages', () => {
    const { raw, config } = ctx.current();
    const baseDir = dirname(ctx.files.configPath);
    const appsDir = config?.appsDirectory ?? resolve(
      baseDir,
      typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
    );
    const packages = listInstalledPackages(appsDir);
    const { available, info } = officialPackageUpdates(ctx.bundledAppsDir, appsDir, packages);
    const installed = packages.map(item => ({
      ...item, ...info(item.id, item.manifest?.version),
    }));
    return {
      appsDir,
      bundledOffline: Boolean(ctx.bundledAppsDir),
      installed,
      available,
    };
  });
  routes.on('POST', '/api/apps/packages/install', async ({ body }) => {
    if (!isPlainObject(body) || typeof body.source !== 'string' || !body.source.trim()) {
      throw new HttpError(400, 'Package source (ID, local path, or .tgz archive) is required.');
    }
    const { raw, config } = ctx.current();
    const baseDir = dirname(ctx.files.configPath);
    const appsDir = config?.appsDirectory ?? resolve(
      baseDir,
      typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
    );
    return { appsDir, installed: await ctx.installPackage(body.source.trim(), appsDir, raw) };
  });
  routes.on('POST', '/api/apps/packages/upgrade', async ({ body }) => {
    if (!isPlainObject(body) || body.confirm !== true || !Array.isArray(body.targets)
      || !body.targets.length || body.targets.length > 50) {
      throw new HttpError(400, 'Confirm a non-empty list of official package updates.');
    }
    const targets = new Set<string>();
    const { raw, config } = ctx.current();
    const appsDir = config?.appsDirectory ?? resolve(dirname(ctx.files.configPath),
      typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps');
    const bundledAppsDir = ctx.bundledAppsDir;
    if (!bundledAppsDir) throw new HttpError(409, 'Official packages are not available offline.');
    const installed = listInstalledPackages(appsDir);
    const { info } = officialPackageUpdates(bundledAppsDir, appsDir, installed);
    for (const target of body.targets) {
      if (!isPlainObject(target) || typeof target.id !== 'string' || !validAppId(target.id)
        || target.id === 'all' || BUILTIN_APP_ID_SET.has(target.id) || targets.has(target.id)
        || typeof target.currentVersion !== 'string' || typeof target.bundledVersion !== 'string') {
        throw new HttpError(400, 'Each update needs a distinct official app ID and both versions.');
      }
      const pkg = installed.find(item => item.id === target.id);
      const update = info(target.id, pkg?.manifest?.version);
      if (!update.updateAvailable || !pkg?.integrityOk
        || target.currentVersion !== pkg.manifest?.version || target.bundledVersion !== update.bundledVersion) {
        throw new HttpError(409, ui(
          'The package list or local files changed. No updates applied. Review the versions and confirm again.',
          '应用列表或本地文件已变化，本次未更新。请核对版本后重新确认。',
        ));
      }
      targets.add(target.id);
    }

    // Validate the entire selection before writing. Install only from the bundled
    // directory, never from a lockfile URL/path or the CLI's "all" expansion.
    const upgraded = [];
    const failed = [];
    for (const id of targets) {
      try {
        upgraded.push(await installAppPackage(id, {
          appsDir, bundledAppsDir, expectedId: id,
          allowSourceBuild: false, stripEnvKeys: ctx.managementTokenEnvNames(raw),
        }));
      } catch (error) {
        failed.push({ id, error: errorText(error) });
      }
    }
    ctx.invalidate();
    return { appsDir, upgraded, failed, skipped: [] };
  });
  routes.on('DELETE', '/api/apps/packages/:id', async ({ params, body }) => {
    const appId = decoded(params[0]!);
    if (!appId || !validAppId(appId)) {
      throw new HttpError(400, 'Invalid app package ID.');
    }
    if (BUILTIN_APP_ID_SET.has(appId)) {
      throw new HttpError(400, `Cannot uninstall built-in system app "${appId}". / 无法卸载内置系统应用「${appId}」。`);
    }
    const { raw, config } = ctx.current();
    const baseDir = dirname(ctx.files.configPath);
    const appsDir = config?.appsDirectory ?? resolve(
      baseDir,
      typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory.trim() : 'apps',
    );
    const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
    const enabledInstances: string[] = [];
    const disabledInstances: string[] = [];
    for (const [instanceId, rawEntry] of Object.entries(rawAppsObj)) {
      if (typeof rawEntry === 'boolean') {
        if (instanceId === appId) (rawEntry ? enabledInstances : disabledInstances).push(instanceId);
      } else if (isPlainObject(rawEntry)) {
        const entryApp = typeof rawEntry.app === 'string' && rawEntry.app.trim() ? rawEntry.app.trim() : instanceId;
        if (entryApp === appId) {
          const isEnabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true;
          (isEnabled ? enabledInstances : disabledInstances).push(instanceId);
        }
      }
    }
    let liveRunning: string[] = [];
    try {
      const liveStatus = await ctx.callDaemon({ args: ['apps', 'status'] }) as AppManagerStatus;
      liveRunning = (liveStatus?.apps ?? [])
        .filter(app => app.appId === appId && app.state === 'running')
        .map(app => app.instanceId);
    } catch {
      // Offline daemon: config check above still guards enabled instances.
    }
    const activeEnabled = [...new Set([...enabledInstances, ...liveRunning])].sort();
    if (activeEnabled.length > 0) {
      throw new HttpError(
        409,
        `Cannot uninstall "${appId}". Disable and delete its instances first (enabled or running: ${activeEnabled.join(', ')}). / `
        + `无法卸载「${appId}」。请先停用并删除仍在使用它的实例（${activeEnabled.join(', ')}）。`,
      );
    }
    const force = isPlainObject(body) && body.force === true;
    if (disabledInstances.length > 0 && !force) {
      disabledInstances.sort();
      throw new HttpError(
        409,
        `Cannot uninstall app package "${appId}": disabled instance(s) [${disabledInstances.join(', ')}] still reference it in config.json. Remove those instances first. / `
        + `无法卸载应用包「${appId}」：配置中仍有已停用实例（${disabledInstances.join(', ')}）引用此包，请先删除对应实例后再卸载。`,
      );
    }
    try {
      const removed = removeAppPackage(appId, {
        appsDir,
        configuredApps: rawAppsObj as Record<string, any>,
        force,
      });
      ctx.invalidate();
      return { appsDir, removed };
    } catch (error) {
      const message = errorText(error);
      if (message.includes('is not installed')) throw new HttpError(404, message);
      if (message.includes('still referenced by instance')) throw new HttpError(409, message);
      throw error;
    }
  });
}

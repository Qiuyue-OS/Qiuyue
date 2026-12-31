import type { AppSetupScan } from '../../app-sdk.js';
import type { AccountScans, ScanCommitResult } from '../account-scans.js';
import { probes, scans } from '../account-providers.mjs';
import { diagnoseBot, sendBotTest } from '../bot-diagnostics.js';
import { CredentialConflictError, Credentials, explicitAppCredentialNames } from '../../credentials.js';
import { existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createConfigAppRegistry } from '../../config.js';
import { assertValidInstanceId } from '../../app-manifest.js';
import { computeAppIntegrity, readAppsLockfile } from '../../app-pkg.js';
import { ConflictError, hash } from '../files.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject } from './http.js';
import type { Current, Services } from './context.js';
import { buildAppInstancePayload } from './app-instances.js';

type AccountsContext = Pick<Services,
  'files' | 'current' | 'reader' | 'bundledAppsDir' | 'installPackage' | 'invalidate' | 'assertBoundProfile'
> & {
  credentialUsed(current: Current, name: string): boolean;
  scans(): AccountScans;
  unavailable(): boolean;
};

export function registerAccounts(routes: Routes, ctx: AccountsContext) {
  function integrityFor(appsDir: string, appId: string) {
    const lock = readAppsLockfile(appsDir).apps[appId];
    const entry = createConfigAppRegistry(appsDir).get(appId);
    if (!entry || entry.catalogError || lock?.source.kind !== 'builtin-package' || lock.source.ref !== appId
      || lock.id !== appId || lock.version !== entry.manifest.version
      || lock.integrity !== computeAppIntegrity(join(appsDir, appId))) {
      throw new HttpError(409, 'An unmodified official package is required.');
    }
    return lock.integrity;
  }

  async function startScan(provider: AppSetupScan, body: Record<string, unknown>) {
    const { id: appId, instancePrefix } = provider;
    const { hash: base, secretRevision, instanceId: requested } = body;
    if (typeof base !== 'string' || !base || typeof secretRevision !== 'string' || !secretRevision
      || (requested !== undefined && typeof requested !== 'string')) {
      throw new HttpError(400, 'Expected hash, secretRevision and an optional instanceId.');
    }
    ctx.assertBoundProfile();
    const text = ctx.files.configText();
    if (hash(text) !== base) throw new HttpError(409, 'Refresh Apps before connecting.');
    const raw = ctx.files.raw(text);
    const appsDir = resolve(ctx.files.base, raw.appsDirectory ?? 'apps');
    let instanceId = requested ?? instancePrefix + '_main';
    for (let n = 2; requested === undefined && Object.hasOwn(raw.apps ?? {}, instanceId); n++) instanceId = instancePrefix + '_' + n;
    assertValidInstanceId(instanceId, appId, true);
    if (Object.hasOwn(raw.apps ?? {}, instanceId) || ctx.files.credentials().revision !== secretRevision) {
      throw new HttpError(409, 'Refresh Apps and credentials before connecting.');
    }
    if (!lstatSync(join(appsDir, appId), { throwIfNoEntry: false })) {
      const bundled = ctx.bundledAppsDir;
      if (!bundled || !existsSync(join(bundled, appId, 'app.json'))) {
        throw new HttpError(409, 'Install the official package first.');
      }
      await ctx.installPackage(appId, appsDir, raw);
      // This installer only writes the package and its lock. It never produces a new config hash.
      ctx.files.guardConfig(base);
      if (ctx.files.credentials().revision !== secretRevision) throw new HttpError(409, 'Refresh credentials before connecting.');
    }
    const integrity = integrityFor(appsDir, appId);
    const owner = ctx.scans();
    return owner.start(provider, (accountId, secret) => {
      // Same synchronous conditional-write boundary as /instances and /secrets.
      if (owner !== ctx.scans() || ctx.unavailable()) return { state: 'failed', code: 'conflict' };
      try {
        ctx.assertBoundProfile();
        if (integrity !== integrityFor(appsDir, appId)) return { state: 'failed', code: 'conflict' };
        return saveScan(provider, instanceId, accountId, secret, base, secretRevision);
      } catch (error) {
        if (!(error instanceof HttpError || error instanceof ConflictError || error instanceof CredentialConflictError)) {
          return { state: 'failed', code: 'save_failed' };
        }
        return { state: 'failed', code: 'conflict' };
      }
    });
  }

  function keyUsed(current: Current, name: string) {
    return ctx.credentialUsed(current, name) || explicitAppCredentialNames(current.raw.apps).includes(name);
  }

  function saveScan(provider: AppSetupScan, instanceId: string, accountId: string, secret: string, base: string, revision: string): ScanCommitResult {
    const current = ctx.current();
    const appId = provider.id;
    const { tokenEnv, settings } = provider.settings(accountId);
    const conflict = { state: 'failed', code: 'conflict' } as const;
    if (!current.config || current.configHash !== base || Object.hasOwn(current.config.apps, instanceId)
      || Object.values(current.config.apps).some(app => app.app === appId && app.accountId === accountId)
      || keyUsed(current, tokenEnv)) return conflict;
    const credentials = new Credentials({ file: current.config.credentialsFile });
    if (credentials.revision !== revision || credentials.list([tokenEnv]).some(item => item.name === tokenEnv && item.source !== 'missing')) {
      return conflict;
    }
    const instance = buildAppInstancePayload(appId, undefined, {
      enabled: true, accountId, tokenEnv, settings,
    }, true);
    const next = { ...current.raw, apps: { ...current.raw.apps, [instanceId]: instance } };
    ctx.files.check(next);
    ctx.files.guardConfig(base);
    const written = credentials.set(tokenEnv, secret, revision);
    const saved = { state: 'saved', instanceId, accountId, restartRequired: true } as const;
    ctx.invalidate();
    try {
      if (new Credentials(credentials.paths).revision !== written) return { state: 'failed', code: 'check_credentials' };
      ctx.files.saveConfig(next, base);
      return saved;
    } catch {
      // saveConfig can also fail while snapshotting *after* replacing config.json.
      const uncertain = { state: 'failed', code: 'check_credentials' } as const;
      try {
        const after = ctx.current();
        const latest = new Credentials(credentials.paths);
        if (!after.config || after.config.credentialsFile !== credentials.paths.file
          || latest.revision !== written || latest.get(tokenEnv) !== secret) return uncertain;
        if (after.configHash === hash(JSON.stringify(next, null, 2) + '\n')) return saved;
        if (Object.hasOwn(after.config.apps, instanceId) || keyUsed(after, tokenEnv)) return uncertain;
        ctx.files.guardConfig(after.configHash);
        latest.remove(tokenEnv, written);
        return { state: 'failed', code: 'save_failed' };
      } catch { return uncertain; }
    }
  }

  for (const provider of scans) {
    const endpoint = '/api/apps/' + provider.id + '/qr';
    routes.on('POST', endpoint, ({ body }) => {
      if (!isPlainObject(body)) throw new HttpError(400, 'Expected account setup options.');
      return startScan(provider, body);
    }, { local: true });
    for (const method of ['GET', 'DELETE'] as const) {
      routes.on(method, endpoint + '/:id', ({ params }) => {
        const result = ctx.scans().snapshot(provider, params[0]!, method === 'DELETE');
        if (!result) throw new HttpError(404, 'Unknown account setup session.');
        return result;
      }, { local: true });
    }
  }
  for (const probe of probes) {
    const endpoint = '/api/apps/' + probe.id;
    routes.on('POST', endpoint + '/diagnose', ({ body }) => {
      if (typeof body?.token !== 'string' || probe.validOptions?.(body) === false) {
        throw new HttpError(400, 'Invalid setup options.');
      }
      return diagnoseBot(probe, body.token.trim(), body);
    }, { local: true });
    routes.on('POST', endpoint + '/test-message', ({ body, obsolete }) => {
      if (typeof body?.token !== 'string' || typeof body.accountId !== 'string' || typeof body.targetId !== 'string') {
        throw new HttpError(400, 'Expected token, accountId and targetId.');
      }
      return sendBotTest(probe, body.token.trim(), body.accountId, body.targetId, () => {
        ctx.assertBoundProfile();
        return Boolean(obsolete?.()) || ctx.reader().paused();
      });
    }, { local: true });
  }
}

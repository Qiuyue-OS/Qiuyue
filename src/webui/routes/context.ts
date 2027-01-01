import { CHATGPT, oauthFile, oauthStatus, readOAuth } from '../../oauth-store.js';
import { piAccount } from '../../pi-accounts.js';
import { Credentials } from '../../credentials.js';
import { resolve } from 'node:path';
import { galleryPath } from '../../apps/gallery/directory.js';
import { residentDisplayName, type Config } from '../../config.js';
import type { daemonStatus, ControlRequest } from '../../control.js';
import type { installAppPackage } from '../../app-pkg.js';
import type { LiveMirror, ServiceJobs } from '../daemon.js';
import { type OperatorFiles, hash } from '../files.js';
import { inspectConfig } from '../inspect.js';
import type { ProviderProfiles } from '../providers.js';
import type { LifeReader } from '../reader.js';
import type { PricingStore } from '../workbench.js';
import { isPlainObject } from './http.js';

export type Paths = { database: string; socket: string; log: string };

export type Current = { raw: Record<string, any>; config?: Config; configHash?: string; error?: string };

// Routes pick just the capabilities they use. Read profile-bound resources
// lazily so a successful restore or path switch cannot leave stale readers.
export interface Services {
  files: OperatorFiles;
  current(): Current;
  paths(): Paths;
  reader(): LifeReader;
  jobs(): ServiceJobs;
  mirror(): LiveMirror;
  pricing(): PricingStore;
  providers(): ProviderProfiles;
  bundledAppsDir: string | null;
  assertBoundProfile(): void;
  callDaemon(request: ControlRequest): Promise<unknown>;
  control(args: string[]): Promise<unknown>;
  probeDaemon(requireOfflineProof?: boolean): Promise<{
    status: Awaited<ReturnType<typeof daemonStatus>> | null; running: boolean; pid?: number; startedAt?: number;
  }>;
  matchesProfile(target: Pick<Paths, 'database' | 'socket'>): boolean;
  switchProfile<T>(target: Pick<Paths, 'database' | 'socket'>, commit: () => T): Promise<T>;
  allKnownSecrets(current?: Current, credentials?: Credentials): string[];
  managementTokenEnvNames(raw?: Record<string, any>): string[];
  installPackage(source: string, appsDir: string, raw: Record<string, any>): ReturnType<typeof installAppPackage>;
  continuity: ReturnType<typeof createInspection>['continuity'];
  invalidate(): void;
}

const DAEMON_OFFLINE_CODES = new Set(['ENOENT', 'ECONNREFUSED']);

export function isDaemonOfflineError(error: unknown): boolean {
  return DAEMON_OFFLINE_CODES.has((error as NodeJS.ErrnoException | null)?.code ?? '');
}

export function identityName(config?: Config, raw?: Record<string, any>): string {
  if (config) return residentDisplayName(config);
  const uiLanguage: 'en' | 'zh' = raw?.uiLanguage === 'zh' ? 'zh' : 'en';
  const candidate = isPlainObject(raw?.identity) && typeof raw.identity.name === 'string' ? raw.identity.name.trim() : '';
  const name = candidate && [...candidate].length <= 80 ? candidate : undefined;
  return residentDisplayName({ uiLanguage, ...(name !== undefined ? { identity: { name } } : {}) });
}

export function drawingDirectory(files: OperatorFiles) {
  let raw = {};
  try { raw = files.raw(); } catch { /* saved runtime directory remains readable */ }
  return resolve(files.base, galleryPath(raw));
}

export function createInspection(currentReader: () => LifeReader) {
  let inspected: { key: string; result: ReturnType<typeof inspectConfig> } | undefined;
  /** Whether a start with this configuration would continue the working context saved now. */
  function continuity(config: Config, reader = currentReader()) {
    const saved = reader.workingContext();
    const credentials = new Credentials({ file: config.credentialsFile });
    const serialized = JSON.stringify(config);
    let authStatus = serialized.includes(CHATGPT) ? oauthStatus(oauthFile(config.credentialsFile)).status : '';
    // Device logins can change independently of the ordinary credential revision.
    if ([config.model, config.review?.model, config.compaction.model].some(model => piAccount(model?.apiKeyEnv))) {
      const { pi } = readOAuth(oauthFile(config.credentialsFile));
      if (pi) authStatus += JSON.stringify(pi, [...Object.keys(pi), 'generation', 'credential', 'availableModelIds']);
    }
    const key = hash(serialized + credentials.revision + authStatus);
    if (inspected?.key !== key) inspected = { key, result: inspectConfig(config, credentials.get) };
    const result = inspected.result;
    // An external app's tools are known only once its code runs, which the page never does (ADR-0020).
    const externalActive = result.hasExternalApps;
    return {
      continues: externalActive ? null : Boolean(saved?.current && result.identities.includes(saved.identity)),
      unknown: externalActive,
      saved: saved ? { at: saved.updatedAt, current: saved.current } : null,
      plugins: result.plugins,
      apps: result.apps,
      tools: result.tools.length,
      credentials: result.credentials,
      models: result.models,
    };
  }
  return {
    continuity,
    instanceTools: () => inspected?.result.instanceTools,
    invalidate: () => { inspected = undefined; },
  };
}

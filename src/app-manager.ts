/**
 * Multi-instance App lifecycle and hot-reload manager (`AppManager`).
 *
 * Enforces:
 * - Instance key validation (`multiInstance: true` vs singleton) and `accountIdPattern` validation
 * - Global `${platform}:${accountId}` uniqueness across ALL active instances (even across apps)
 * - `essential` fail-fast startup vs non-essential fault isolation (with instance-level override)
 * - `reload: 'hot'` between-thought hot reload with fresh snapshots, AbortSignal disposal, and rollback
 * - `reload: 'restart'` gating refusing hot reload with clear `restartRequired` status/reason
 */
import { join } from 'node:path';
import { waitFor } from './async.js';
import { hasAppInstanceState, hasUncleanedAppState } from './backup.js';
import { checkCredentialName, environmentCredential, type CredentialReader } from './credentials.js';
import { errorText } from './domain.js';
import { digest, type Store } from './store.js';
import { pendingLegacyAppCleanup, releaseLegacyAppCleanup } from './store/legacy-cleanup.js';
import type {
  AppAccount,
  AppCategory,
  AppDefinition,
  AppInstanceHealth,
  AppJobInfo,
  AppManifest,
  AppPermissions,
  AppReloadMode,
  AppSemanticsConfig,
} from './app-sdk.js';
export type { AppInstanceHealth, AppJobInfo } from './app-sdk.js';
import type { SemanticSource } from './embedding.js';
import type { ToolSet } from './tools.js';
import type { publicFetch } from './web.js';
import {
  assertValidInstanceId,
  appSettings,
  isCredentialRequired,
  resolveAppCredential,
  normalizeToolPermissions,
  resolveAppTraits,
  validateAccountId,
  validateToolPermissions,
  type ResolvedAppTraits,
} from './app-manifest.js';
import { AppRegistry, type AppOrigin, type AppRegistryEntry } from './app-registry.js';
import { appSource, assertCompatibleDefinition, loadExternalAppModule } from './app-loader.js';
import {
  AppHost,
  createAppInstance,
  createDisabledAppInstance,
  type ActivityPrompt,
  type AppRuntimeInstance,
} from './app-host.js';

export interface AppInstanceConfig {
  /** Target App ID. Optional for singleton apps (defaults to the instance key). */
  app?: string;
  enabled?: boolean;
  accountId?: string;
  tokenEnv?: string;
  /** Instance-level override of `traits.essential`. */
  essential?: boolean;
  tools?: Partial<AppPermissions>;
  settings?: Record<string, unknown>;
}

/** Singleton apps also support boolean shorthand (`"gallery": true`). */
export type AppInstanceEntryConfig = boolean | AppInstanceConfig;

export interface AppsRuntimeConfig {
  appsDirectory: string;
  appsDataDirectory: string;
  appReloadTimeoutMs: number;
  apps: Record<string, AppInstanceEntryConfig>;
}

/** Pin a management request to the same normalized App configuration that
 * the caller read, including its account, defaults and private data location. */
export function appInstanceBinding(config: AppsRuntimeConfig, instanceId: string) {
  return digest([config.appsDataDirectory, instanceId, config.apps[instanceId]]);
}

export function appComposerBinding(config: AppsRuntimeConfig, instanceId: string, manifest: AppManifest) {
  return digest([appInstanceBinding(config, instanceId), manifest.id, manifest.version, manifest.traits?.account?.platform,
    manifest.contributes?.composer]);
}

/** Updating a package can change the operator's prompt or its command without touching config.json. */
export function appActionRevision(manifest?: AppManifest) {
  if (!manifest?.contributes?.actions?.length) return;
  return digest([manifest.id, manifest.version, manifest.defaults, manifest.traits?.credential, manifest.contributes.actions]);
}

/** Thought-boundary synchronization hook (matched by `LifeRuntime.maintain`). */
export interface AppMaintenanceGate {
  maintain<T>(signal: AbortSignal, change: () => Promise<T>): Promise<T>;
}

export interface AppInstanceStatus {
  readonly instanceId: string;
  readonly appId: string;
  readonly origin: AppOrigin | 'unknown';
  readonly name: string;
  readonly version: string | null;
  readonly category?: AppCategory;
  readonly state: 'running' | 'disabled' | 'failed' | 'unloaded';
  readonly reload: AppReloadMode;
  readonly restartRequired: boolean;
  readonly essential: boolean;
  readonly account?: AppAccount;
  readonly loadedAt: number | null;
  readonly sourceHash?: string;
  readonly pending: boolean;
  readonly error: string | null;
}

export interface AppReloadResult {
  readonly id: string;
  readonly target: string;
  readonly status: 'done' | 'restart_required' | 'failed';
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly changed: string[];
  readonly skippedRestartRequired: string[];
  readonly restartRequired: boolean;
  readonly contextReset: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly cleanupErrors: string[];
}

export interface AppManagerStatus {
  readonly ready: boolean;
  readonly apps: AppInstanceStatus[];
  readonly discovered: AppRegistryEntry[];
  readonly diagnostics: ReturnType<AppRegistry['diagnostics']>;
  readonly restartRequired: string[];
  readonly lastReload: AppReloadResult | null;
  readonly configError?: string;
}

export interface AppManagerOptions {
  readonly config: AppsRuntimeConfig;
  readonly registry: AppRegistry;
  readonly host: AppHost;
  readonly store: Store;
  readonly readConfig?: () => AppsRuntimeConfig;
  readonly credential?: CredentialReader;
  readonly readCredentials?: () => CredentialReader;
  readonly semantics?: SemanticSource;
  readonly embedding?: Partial<AppSemanticsConfig>;
  readonly timeZone?: string;
  readonly uiLanguage?: 'en' | 'zh';
  readonly actionsPerHour?: number | null;
  readonly fetchUrl?: typeof publicFetch;
}

interface ResolvedInstancePlan {
  readonly instanceId: string;
  readonly appId: string;
  readonly entry?: AppRegistryEntry;
  readonly traits?: ResolvedAppTraits;
  readonly enabled: boolean;
  readonly essential: boolean;
  readonly account?: AppAccount;
  readonly tokenEnv?: string;
  readonly permissions: { allow: '*' | string[]; deny: string[] };
  readonly settings: Record<string, unknown>;
  readonly fingerprint: string;
  readonly validationError?: string;
}

interface InstalledRecord {
  readonly instance: AppRuntimeInstance;
  readonly legacyCleanup?: { listeners: Set<() => void>; done: boolean };
  readonly origin: AppOrigin;
  readonly loadedAt: number;
  readonly fingerprint: string;
  readonly sourceHash?: string;
}

export class AppManager {
  private config: AppsRuntimeConfig;
  readonly registry: AppRegistry;
  readonly host: AppHost;
  private readonly store: Store;
  private readonly readConfig: () => AppsRuntimeConfig;
  private readonly credential: CredentialReader;
  private readonly readCredentials: () => CredentialReader;
  private readonly semantics?: SemanticSource;
  private readonly embedding?: Partial<AppSemanticsConfig>;
  private readonly timeZone?: string;
  private readonly uiLanguage?: 'en' | 'zh';
  private readonly actionsPerHour?: number | null;
  private readonly fetchUrl?: typeof publicFetch;

  private readonly installed = new Map<string, InstalledRecord>();
  private readonly errors = new Map<string, string>();
  private legacyCleanupSeq?: number;
  private gate?: AppMaintenanceGate;
  private refresh?: () => boolean;
  private prompts?: () => ActivityPrompt[];
  private deferred?: ToolSet['deferred'];
  private activeReload?: Promise<AppReloadResult>;
  private reloadController?: AbortController;
  private ready = false;
  private stopped = false;
  private lastReload?: AppReloadResult;

  constructor(options: AppManagerOptions) {
    this.config = structuredClone(options.config);
    this.registry = options.registry;
    this.host = options.host;
    this.store = options.store;
    this.readConfig = options.readConfig ?? (() => structuredClone(this.config));
    this.credential = options.credential ?? environmentCredential;
    this.readCredentials = options.readCredentials ?? (() => this.credential);
    this.semantics = options.semantics;
    this.embedding = options.embedding;
    this.timeZone = options.timeZone;
    this.uiLanguage = options.uiLanguage;
    this.actionsPerHour = options.actionsPerHour;
    this.fetchUrl = options.fetchUrl;
  }

  /** Connect the thought-boundary maintenance gate (e.g. `LifeRuntime`), working-context refresh callback, and optional prompt preview callback. */
  connect(gate: AppMaintenanceGate, refresh?: () => boolean, prompts?: () => ActivityPrompt[], deferred?: ToolSet['deferred']): void {
    this.gate = gate;
    this.refresh = refresh;
    this.prompts = prompts;
    this.deferred = deferred;
  }

  /** Control-socket command dispatcher for `apps list|status|reload|prompts|notes|deferred|manage|action`. */
  request(args: string[]): unknown {
    const [sub, target, ...rest] = args;
    if (sub === 'list') {
      if (target !== undefined) throw new Error('Usage: apps list');
      return this.list();
    }
    if (sub === 'status') {
      if (target !== undefined) throw new Error('Usage: apps status');
      return this.status();
    }
    if (sub === 'jobs') {
      if (target !== undefined) throw new Error('Usage: apps jobs');
      return this.listJobs();
    }
    if (sub === 'prompts') {
      if (target !== undefined) throw new Error('Usage: apps prompts');
      return this.prompts?.() ?? [];
    }
    if (sub === 'notes') {
      if (target !== undefined) throw new Error('Usage: apps notes');
      return this.host.platformNotes();
    }
    if (sub === 'deferred') {
      if (target !== undefined) throw new Error('Usage: apps deferred');
      return this.deferred?.() ?? [];
    }
    if (sub === 'action') {
      // Resolve the command from the installed snapshot at dispatch. A prior
      // status check would race reload, and the discovery registry can be newer.
      const [id, binding, revision] = rest;
      const instance = target && this.host.get(target);
      const action = instance && instance.manifest.contributes?.actions?.find(item => item.id === id);
      if (!this.ready || !instance || !instance.enabled() || !instance.runOperatorAction || !action
        || rest.length !== 3 || appInstanceBinding(this.config, instance.instanceId) !== binding
        || appActionRevision(instance.manifest) !== revision) {
        throw new Error('App action unavailable or changed.');
      }
      return instance.runOperatorAction(action.command);
    }
    if (sub === 'manage') {
      const manageArgs = args.slice(1);
      let readOnlyOnly = false;
      let expectedAppId: string | undefined;
      let expectedBinding: string | undefined;
      let expectedComposer: string | undefined;
      const usage = 'Usage: apps manage [--read-only] [--expect-app <appId>] [--expect-binding <digest>] [--expect-composer <digest>] <instanceId> <command> [json]';
      while (manageArgs[0] === '--read-only' || manageArgs[0] === '--expect-app' || manageArgs[0] === '--expect-binding' || manageArgs[0] === '--expect-composer') {
        const flag = manageArgs.shift();
        if (flag === '--read-only') {
          readOnlyOnly = true;
        } else {
          const next = manageArgs.shift();
          if (!next) throw new Error(usage);
          if (flag === '--expect-binding') expectedBinding = next;
          else if (flag === '--expect-composer') expectedComposer = next;
          else expectedAppId = next;
        }
      }
      const [instanceId, command, payload, ...extra] = manageArgs;
      if (!instanceId || !command || extra.length > 0) {
        throw new Error(usage);
      }
      const parsed = payload ? JSON.parse(payload) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Management arguments must be a JSON object.');
      }
      // Check at dispatch, without an asynchronous status-check/reload gap.
      if (expectedBinding && appInstanceBinding(this.config, instanceId) !== expectedBinding) {
        throw new Error('The running App does not match expected app settings.');
      }
      if (expectedComposer) {
        const manifest = this.host.get(instanceId)?.manifest;
        const composer = manifest?.contributes?.composer;
        if (!manifest || !composer || appComposerBinding(this.config, instanceId, manifest) !== expectedComposer
          || (command !== 'send' && !(command === 'create_group' && composer.groups))) {
          throw new Error('The running App does not match expected app composer.');
        }
      }
      return this.host.manage(instanceId, command, parsed as Record<string, any>, readOnlyOnly, expectedAppId);
    }
    if (sub === 'reload') {
      if (rest.length > 0) throw new Error('Usage: apps reload [instanceId|all]');
      return this.reload(target ?? 'all');
    }
    throw new Error('Usage: apps list | apps status | apps reload [instanceId|all]');
  }

  private planInstance(instanceId: string, raw: AppInstanceEntryConfig): ResolvedInstancePlan {
    const isBool = typeof raw === 'boolean';
    const obj: AppInstanceConfig = isBool ? { enabled: raw } : (raw ?? {});
    const requestedAppId = obj.app ?? instanceId;
    const entry = this.registry.get(requestedAppId);
    const baseFingerprint = digest({ instanceId, raw });

    if (!entry) {
      const regError = this.registry.error(requestedAppId);
      const enabled = isBool ? raw : (obj.enabled ?? true);
      return {
        instanceId,
        appId: requestedAppId,
        enabled,
        essential: obj.essential ?? false,
        permissions: { allow: '*', deny: [] },
        settings: {},
        fingerprint: baseFingerprint,
        validationError: regError
          ? `App "${requestedAppId}" failed discovery: ${regError}`
          : `Unknown app "${requestedAppId}" referenced by instance "${instanceId}". ${this.registry.missingHint(requestedAppId)}`,
      };
    }

    const traits = entry.traits;
    const enabled = isBool ? raw : (obj.enabled ?? true);
    const essential = obj.essential ?? traits.essential;

    try {
      if (isBool && traits.multiInstance) {
        throw new Error(`Multi-instance app "${entry.id}" cannot use boolean shorthand; provide an object with "app: \\"${entry.id}\\"".`);
      }
      if (!isBool && traits.multiInstance && obj.app === undefined) {
        throw new Error(`Multi-instance entry "${instanceId}" must explicitly specify "app: \\"${entry.id}\\"".`);
      }
      assertValidInstanceId(instanceId, entry.id, traits.multiInstance);

      if (obj.tokenEnv !== undefined) {
        if (typeof obj.tokenEnv !== 'string') {
          throw new Error(`Invalid tokenEnv for "${instanceId}": must be a credential environment variable name.`);
        }
        checkCredentialName(obj.tokenEnv);
      }

      if (entry.catalogError && enabled) {
        throw new Error(`Invalid catalog for app "${entry.id}": ${entry.catalogError}`);
      }

      const permissions = normalizeToolPermissions(obj.tools);
      if (enabled && entry.catalog) {
        const extraOps = entry.manifest.extraOperations ? new Set(entry.manifest.extraOperations) : undefined;
        validateToolPermissions(permissions, entry.catalog, extraOps);
      }

      let account: AppAccount | undefined;
      if (traits.account) {
        if (obj.accountId !== undefined) {
          const validAccountId = validateAccountId(obj.accountId, traits.account, `${instanceId}.accountId`);
          account = { platform: traits.account.platform, accountId: validAccountId };
        } else if (traits.account.required && enabled) {
          throw new Error(`App instance "${instanceId}" (${entry.id}) requires accountId for platform "${traits.account.platform}".`);
        }
      } else if (obj.accountId !== undefined) {
        throw new Error(`App "${entry.id}" does not declare an account trait; remove accountId from "${instanceId}".`);
      }

      const settings = appSettings(entry.manifest, obj.settings ?? {}, `${instanceId}.settings`, enabled);
      const tokenEnv = resolveAppCredential(entry.manifest, obj.tokenEnv, settings).effective;

      const fingerprint = digest({
        app: entry.id,
        enabled,
        accountId: account?.accountId,
        tokenEnv,
        essential,
        permissions,
        settings,
      });

      return {
        instanceId,
        appId: entry.id,
        entry,
        traits,
        enabled,
        essential,
        ...(account ? { account } : {}),
        ...(tokenEnv ? { tokenEnv } : {}),
        permissions,
        settings,
        fingerprint,
      };
    } catch (error) {
      return {
        instanceId,
        appId: entry.id,
        entry,
        traits,
        enabled,
        essential,
        permissions: { allow: '*', deny: [] },
        settings: {},
        fingerprint: baseFingerprint,
        validationError: errorText(error),
      };
    }
  }

  private collectPlans(cfg: AppsRuntimeConfig): ResolvedInstancePlan[] {
    const plans: ResolvedInstancePlan[] = [];
    const seen = new Set<string>();

    for (const [instanceId, raw] of Object.entries(cfg.apps)) {
      seen.add(instanceId);
      plans.push(this.planInstance(instanceId, raw));
    }

    // Unconfigured singletons that explicitly declare `defaultEnabled: true` participate automatically.
    for (const entry of this.registry.list()) {
      if (!entry.traits.multiInstance && entry.manifest.defaultEnabled === true && !seen.has(entry.id)) {
        seen.add(entry.id);
        plans.push(this.planInstance(entry.id, { app: entry.id, enabled: true }));
      }
    }

    return plans;
  }

  /** Enforce global `${platform}:${accountId}` uniqueness across ALL enabled instances (even across different apps). */
  private assertGlobalAccountUniqueness(plans: readonly ResolvedInstancePlan[]): void {
    const claimed = new Map<string, string>();
    for (const plan of plans) {
      if (!plan.enabled || !plan.account) continue;
      const key = `${plan.account.platform}:${plan.account.accountId}`;
      const existing = claimed.get(key);
      if (existing) {
        throw new Error(`Duplicate platform account "${key}" configured on both "${existing}" and "${plan.instanceId}".`);
      }
      claimed.set(key, plan.instanceId);
    }
  }

  private async instantiatePlan(
    plan: ResolvedInstancePlan,
    cfg: AppsRuntimeConfig,
    credential: CredentialReader,
    signal: AbortSignal,
  ): Promise<InstalledRecord> {
    const dataDirectory = join(cfg.appsDataDirectory, plan.instanceId);

    if (!plan.enabled) {
      const manifest = plan.entry?.manifest ?? { id: plan.appId, apiVersion: 3 as const };
      return {
        instance: createDisabledAppInstance({
          instanceId: plan.instanceId,
          manifest,
          traits: plan.entry?.traits,
          essential: plan.essential,
          account: plan.account,
          dataDirectory,
        }),
        origin: plan.entry?.origin ?? 'external',
        loadedAt: Date.now(),
        fingerprint: plan.fingerprint,
      };
    }

    if (plan.validationError) {
      throw new Error(plan.validationError);
    }
    const entry = plan.entry!;
    const policy = entry.traits.credential?.policy;
    if (policy && isCredentialRequired(policy, plan.essential) && (!plan.tokenEnv || !credential(plan.tokenEnv)?.trim())) {
      throw new Error(`Missing required credential ${plan.tokenEnv ?? 'name'} for ${plan.instanceId}.`);
    }

    let definition: AppDefinition;
    let sourceHash: string | undefined;
    let onCleanup: (() => void) | undefined;
    let appDirectory = entry.directory ?? cfg.appsDirectory;

    if (entry.origin === 'builtin') {
      const resolved = await this.registry.resolveBuiltinDefinition(entry.id);
      if (!resolved) throw new Error(`Built-in app "${entry.id}" has no executable definition.`);
      definition = assertCompatibleDefinition(resolved, entry.manifest);
    } else {
      if (!entry.directory) throw new Error(`External app "${entry.id}" has no source directory.`);
      const loaded = await loadExternalAppModule(entry.id, entry.directory, signal);
      definition = loaded.definition;
      sourceHash = loaded.sourceHash;
      onCleanup = loaded.cleanup;
      appDirectory = loaded.directory;
    }

    const legacyCleanup = this.legacyCleanupSeq === undefined
      ? undefined : { listeners: new Set<() => void>(), done: false };
    const instance = await createAppInstance({
      definition,
      instanceId: plan.instanceId,
      traits: entry.traits,
      essential: plan.essential,
      enabled: true,
      account: plan.account,
      tokenEnv: plan.tokenEnv,
      settings: plan.settings,
      permissions: plan.permissions,
      directory: appDirectory,
      dataDirectory,
      store: this.store,
      credential,
      setupSignal: signal,
      host: this.host,
      subscribeForgotten: legacyCleanup && (listener => {
        // Multiple registrations of the same function have independent lifetimes.
        const subscription = () => listener();
        legacyCleanup.listeners.add(subscription);
        return () => { legacyCleanup.listeners.delete(subscription); };
      }),
      ...(this.semantics ? { semantics: this.semantics } : {}),
      ...(this.embedding ? { embedding: this.embedding } : {}),
      ...(this.timeZone !== undefined ? { timeZone: this.timeZone } : {}),
      ...(this.uiLanguage !== undefined ? { uiLanguage: this.uiLanguage } : {}),
      ...(this.actionsPerHour !== undefined ? { actionsPerHour: this.actionsPerHour } : {}),
      ...(this.fetchUrl ? { fetchUrl: this.fetchUrl } : {}),
      onCleanup,
    });

    return {
      instance,
      legacyCleanup,
      origin: entry.origin,
      loadedAt: Date.now(),
      fingerprint: plan.fingerprint,
      ...(sourceHash !== undefined ? { sourceHash } : {}),
    };
  }

  private recordInstanceOwner({ instanceId, appId, dataDirectory }: AppRuntimeInstance): void {
    // Check before onStart can write new data. Removing an instance leaves its
    // storage behind, and a different App cannot vouch for that storage.
    const owners = this.store.setting<Record<string, string>>('appInstanceOwners', {});
    if (owners[instanceId] === appId) return;
    if (Object.hasOwn(owners, instanceId)) {
      try {
        if (hasAppInstanceState(this.store.db, instanceId, dataDirectory)) return;
      } catch {
        this.store.log('app_error', { instance: instanceId, message: 'Cannot verify previous App data ownership.' });
        return;
      }
    }
    this.store.setSetting('appInstanceOwners', { ...owners, [instanceId]: appId });
  }

  private recordError(instanceId: string, error: unknown): void {
    const message = errorText(error);
    this.errors.set(instanceId, message);
    this.store.log('app_error', { instance: instanceId, message });
  }

  // Only an older installation can leave work. Start and reload run serially,
  // and a replacement must reconcile its own cache before it can count as clean.
  private async resumeLegacyCleanup(records: Iterable<InstalledRecord>): Promise<void> {
    if (this.legacyCleanupSeq === undefined) return;
    for (const { instance, legacyCleanup } of records) {
      if (!legacyCleanup || !instance.enabled()) continue;
      let complete = true;
      for (const listener of legacyCleanup.listeners) {
        try {
          const result: unknown = listener();
          if (result instanceof Promise) await waitFor(result, instance.signal);
        } catch {
          complete = false;
        }
      }
      legacyCleanup.done = complete;
      if (!complete && !this.stopped) this.store.log('app_error', {
        instance: instance.instanceId, message: 'Legacy App cleanup failed.',
      });
    }
  }

  private finishLegacyCleanup(): void {
    if (this.stopped || this.activeReload || this.legacyCleanupSeq === undefined) return;
    const owners = this.store.setting<Record<string, string>>('appInstanceOwners', {});
    const cleaned = new Set<string>();
    for (const { instance, legacyCleanup } of this.installed.values()) {
      if (!instance.enabled()) continue;
      if (!legacyCleanup?.done) return;
      if (owners[instance.instanceId] === instance.appId) cleaned.add(instance.instanceId);
    }
    try {
      if (hasUncleanedAppState(this.store.db, [this.config.appsDataDirectory], cleaned)) return;
    } catch {
      // An unreadable directory must keep backups blocked without aborting daemon startup.
      this.store.log('app_error', { instance: 'all', message: 'Cannot verify App data after memory forget.' });
      return;
    }
    if (releaseLegacyAppCleanup(this.store.db, this.legacyCleanupSeq)) {
      this.legacyCleanupSeq = undefined;
      for (const record of this.installed.values()) record.legacyCleanup?.listeners.clear();
    }
  }

  /**
   * Start all configured App Instances:
   * - Enforces global `${platform}:${accountId}` uniqueness before activating any instance.
   * - If an `essential` instance fails setup or `onStart`, aborts startup cleanly and disposes already-started instances.
   * - If a non-essential instance fails, isolates the error, cleans it up, records its error status, and keeps the daemon healthy.
   */
  async start(signal?: AbortSignal): Promise<void> {
    if (this.ready || this.stopped) {
      throw new Error('AppManager has already started or stopped.');
    }
    this.registry.refresh();
    const plans = this.collectPlans(this.config);
    this.assertGlobalAccountUniqueness(plans);

    // Retire already acknowledged counters without registering any callbacks.
    this.legacyCleanupSeq = pendingLegacyAppCleanup(this.store.db);
    if (this.legacyCleanupSeq === undefined) releaseLegacyAppCleanup(this.store.db);

    const staged: InstalledRecord[] = [];
    const started: InstalledRecord[] = [];

    const abortStartup = async () => {
      const toStop = [...new Set([...started, ...staged].map(record => record.instance))];
      await Promise.allSettled(toStop.map(instance => waitFor(instance.stop(), AbortSignal.timeout(5000))));
      this.host.install([]);
      this.installed.clear();
    };

    const startupDeadline = () => {
      const timeout = AbortSignal.timeout(this.config.appReloadTimeoutMs);
      return signal ? AbortSignal.any([signal, timeout]) : timeout;
    };
    for (const plan of plans) {
      let record: InstalledRecord | undefined;
      try {
        signal?.throwIfAborted();
        record = await this.instantiatePlan(
          plan,
          this.config,
          this.credential,
          startupDeadline(),
        );
        signal?.throwIfAborted();
        staged.push(record);
        // Validate against already staged instances before starting (catches tool name collisions early).
        this.host.validate(staged.map(item => item.instance));
        if (plan.enabled) {
          this.recordInstanceOwner(record.instance);
          await record.instance.migrateChatHistory?.(signal);
          await waitFor(record.instance.start(), startupDeadline());
          signal?.throwIfAborted();
          started.push(record);
        }
        this.errors.delete(plan.instanceId);
      } catch (error) {
        if (record) {
          const idx = staged.indexOf(record);
          if (idx >= 0) staged.splice(idx, 1);
          try { await waitFor(record.instance.stop(), AbortSignal.timeout(5000)); } catch { /* preserve startup error */ }
        }
        // A stop request applies to the entire startup, even for optional Apps.
        if (signal?.aborted) return abortStartup();
        if (plan.essential) {
          this.recordError(plan.instanceId, error);
          await abortStartup();
          throw error;
        }
        this.recordError(plan.instanceId, error);
      }
    }

    if (signal?.aborted) return abortStartup();
    try {
      this.host.install(staged.map(item => item.instance));
    } catch (error) {
      await abortStartup();
      throw error;
    }

    for (const record of staged) {
      this.installed.set(record.instance.instanceId, record);
    }
    this.refresh?.();
    const pending = this.resumeLegacyCleanup(this.installed.values());
    if (signal) {
      try { await waitFor(pending, signal); }
      catch (error) {
        if (error !== signal.reason) throw error;
        return abortStartup();
      }
    } else await pending;
    this.finishLegacyCleanup();
    this.ready = !this.stopped;
  }

  /** List status for every configured, running, or failed App Instance. */
  list(): AppInstanceStatus[] {
    let desired = this.config;
    try { desired = this.readConfig(); } catch { /* fall back to running config when saved config is invalid */ }
    this.registry.refresh();

    const desiredPlans = new Map(this.collectPlans(desired).map(plan => [plan.instanceId, plan]));
    const ids = [...new Set([...this.installed.keys(), ...desiredPlans.keys(), ...this.errors.keys()])];

    return ids.map(instanceId => {
      const running = this.installed.get(instanceId);
      const desiredPlan = desiredPlans.get(instanceId);
      const entry = desiredPlan?.entry ?? (running ? this.registry.get(running.instance.appId) : undefined);
      const appId = running?.instance.appId ?? desiredPlan?.appId ?? instanceId;
      const origin: AppOrigin | 'unknown' = running?.origin ?? entry?.origin ?? 'unknown';
      const reload: AppReloadMode = running?.instance.traits.reload ?? entry?.traits.reload ?? 'hot';
      const essential = running?.instance.essential ?? desiredPlan?.essential ?? entry?.traits.essential ?? false;
      const account = running?.instance.account ?? desiredPlan?.account;

      let pending = false;
      let sourceError: string | undefined;
      if (running && !desiredPlan) {
        pending = true;
      } else if (!running && desiredPlan?.enabled) {
        pending = true;
      } else if (running && desiredPlan) {
        if (running.fingerprint !== desiredPlan.fingerprint) pending = true;
        if (running.origin === 'external' && desiredPlan.enabled && entry?.directory) {
          try {
            if (appSource(entry.directory).hash !== running.sourceHash) pending = true;
          } catch (error) {
            sourceError = errorText(error);
            pending = true;
          }
        }
      }

      const state: AppInstanceStatus['state'] = running
        ? running.instance.enabled() ? 'running' : 'disabled'
        : this.errors.has(instanceId) ? 'failed' : 'unloaded';

      return {
        instanceId,
        appId,
        origin,
        name: entry?.manifest.name ?? running?.instance.manifest.name ?? appId,
        version: entry?.manifest.version ?? running?.instance.manifest.version ?? (origin === 'builtin' ? 'built-in' : null),
        ...(entry?.manifest.category !== undefined ? { category: entry.manifest.category } : {}),
        state,
        reload,
        restartRequired: reload === 'restart',
        essential,
        ...(account ? { account } : {}),
        loadedAt: running?.loadedAt ?? null,
        ...(running?.sourceHash !== undefined ? { sourceHash: running.sourceHash } : {}),
        pending,
        error: this.errors.get(instanceId) ?? desiredPlan?.validationError ?? sourceError ?? null,
      };
    });
  }

  /** All background and periodic jobs currently tracked across running App Instances. */
  listJobs(): AppJobInfo[] {
    return this.host.listJobs();
  }

  /** Per-instance health summary (compatible with kernel health reporting & control telemetry). */
  appHealth(): AppInstanceHealth[] {
    return this.list().map(item => {
      const running = this.installed.get(item.instanceId)?.instance;
      const failures = running ? running.jobFailures() : (item.state === 'failed' ? 1 : 0);
      const error = item.error ?? running?.lastJobError() ?? null;
      return {
        instanceId: item.instanceId,
        appId: item.appId,
        state: item.state,
        reload: item.reload,
        restartRequired: item.reload === 'restart' && item.pending,
        essential: item.essential,
        failures,
        error,
      };
    });
  }

  /** Full manager status snapshot (instances, discovered apps, diagnostics, restart-required list, last reload). */
  status(): AppManagerStatus {
    let configError: string | undefined;
    try { this.readConfig(); } catch (error) { configError = errorText(error); }
    const apps = this.list();
    const restartRequired = apps
      .filter(item => item.restartRequired && item.pending)
      .map(item => item.instanceId);
    return {
      ready: this.ready && !this.stopped,
      apps,
      discovered: this.registry.list(),
      diagnostics: this.registry.diagnostics(),
      restartRequired,
      lastReload: this.lastReload ?? null,
      ...(configError !== undefined ? { configError } : {}),
    };
  }

  /**
   * Reload a single hot-reloadable App Instance or `'all'` hot-reloadable instances between thoughts.
   *
   * - Instances with `reload: 'restart'` refuse hot reload with `status: 'restart_required'` and clear `reason`.
   * - Waits on the connected `AppMaintenanceGate` (`LifeRuntime.maintain`) honoring `appReloadTimeoutMs`.
   * - On any preparation, startup, or validation failure, rolls back cleanly and preserves the running version.
   */
  async reload(target: string | 'all' = 'all'): Promise<AppReloadResult> {
    if (!this.ready || this.stopped) {
      throw new Error('AppManager is not ready or is stopping.');
    }
    if (this.activeReload) {
      throw new Error('An app reload is already in progress.');
    }

    const startedAt = Date.now();
    const id = crypto.randomUUID();
    const controller = new AbortController();
    this.reloadController = controller;
    const timeout = setTimeout(
      () => controller.abort(new Error('App reload timed out; the running version was kept.')),
      this.config.appReloadTimeoutMs,
    );

    const run = this.performReload(id, target, startedAt, controller.signal)
      .catch(error => {
        const message = errorText(error);
        if (target !== 'all') this.recordError(target, error);
        else this.store.log('app_error', { instance: 'all', message });
        return {
          id,
          target,
          status: 'failed' as const,
          startedAt,
          finishedAt: Date.now(),
          changed: [],
          skippedRestartRequired: [],
          restartRequired: false,
          contextReset: false,
          error: message,
          cleanupErrors: [],
        };
      })
      .finally(() => {
        clearTimeout(timeout);
        this.activeReload = undefined;
        this.reloadController = undefined;
      });

    this.activeReload = run;
    const result = await run;
    this.lastReload = result;
    if (result.status === 'done') this.finishLegacyCleanup();
    return result;
  }

  private isRestartRequired(instanceId: string, desiredPlan?: ResolvedInstancePlan): boolean {
    const running = this.installed.get(instanceId);
    if (running?.instance.traits.reload === 'restart') return true;
    if (desiredPlan?.traits?.reload === 'restart') return true;
    return false;
  }

  private async performReload(
    id: string,
    target: string | 'all',
    startedAt: number,
    signal: AbortSignal,
  ): Promise<AppReloadResult> {
    this.registry.refresh();
    const desired = this.readConfig();
    const freshCredential = this.readCredentials();
    const desiredPlans = new Map(this.collectPlans(desired).map(plan => [plan.instanceId, plan]));

    if (target !== 'all') {
      const desiredPlan = desiredPlans.get(target);
      const running = this.installed.get(target);
      const hadError = this.errors.has(target);
      if (!running && !desiredPlan && !hadError) {
        throw new Error(`App instance "${target}" is not configured or installed.`);
      }
      if (this.isRestartRequired(target, desiredPlan)) {
        const appLabel = running?.instance.appId ?? desiredPlan?.appId ?? target;
        const reason = `App instance "${target}" (${appLabel}) declares reload: "restart" and requires a daemon restart.`;
        return {
          id,
          target,
          status: 'restart_required',
          startedAt,
          finishedAt: Date.now(),
          changed: [],
          skippedRestartRequired: [target],
          restartRequired: true,
          contextReset: false,
          reason,
          cleanupErrors: [],
        };
      }
    }

    const skippedRestartRequired: string[] = [];
    const targetIds = new Set<string>();

    if (target === 'all') {
      const allIds = new Set([...this.installed.keys(), ...desiredPlans.keys(), ...this.errors.keys()]);
      for (const instanceId of allIds) {
        const desiredPlan = desiredPlans.get(instanceId);
        const running = this.installed.get(instanceId);
        if (this.isRestartRequired(instanceId, desiredPlan)) {
          // Track restart-required instances whose configuration or source changed.
          let changed = !running || !desiredPlan || running.fingerprint !== desiredPlan.fingerprint;
          if (!changed && running?.origin === 'external' && desiredPlan?.enabled && desiredPlan.entry?.directory) {
            try { changed = appSource(desiredPlan.entry.directory).hash !== running.sourceHash; }
            catch { changed = true; }
          }
          if (changed) skippedRestartRequired.push(instanceId);
          continue;
        }
        targetIds.add(instanceId);
      }
    } else {
      targetIds.add(target);
    }

    // Build effective candidate config (updating only hot-reloaded target IDs, preserving restart-required instances).
    const nextConfig = structuredClone(this.config);
    nextConfig.appReloadTimeoutMs = desired.appReloadTimeoutMs;
    for (const instanceId of targetIds) {
      if (Object.hasOwn(desired.apps, instanceId)) {
        nextConfig.apps[instanceId] = structuredClone(desired.apps[instanceId]!);
      } else {
        delete nextConfig.apps[instanceId];
      }
    }

    const candidates = new Map<string, InstalledRecord>();
    const leftOut = new Map<string, unknown>();
    const previousInstances = [...this.host.installed()];
    let committed = false;

    try {
      for (const instanceId of targetIds) {
        signal.throwIfAborted();
        const plan = desiredPlans.get(instanceId);
        if (!plan) continue; // Removed from config -> will be retired.
        try {
          const built = await this.instantiatePlan(plan, nextConfig, freshCredential, signal);
          candidates.set(instanceId, built);
        } catch (error) {
          // For `reload('all')`, an un-running optional instance failing should not block healthy instances from reloading.
          if (target !== 'all' || this.installed.has(instanceId) || plan.essential || signal.aborted) {
            throw error;
          }
          leftOut.set(instanceId, error);
        }
      }

      // Assemble full replacement roster preserving untouched & restart-required instances.
      const replacement: AppRuntimeInstance[] = previousInstances.flatMap(inst =>
        targetIds.has(inst.instanceId)
          ? candidates.has(inst.instanceId)
            ? [candidates.get(inst.instanceId)!.instance]
            : []
          : [inst],
      );
      for (const [instanceId, record] of candidates) {
        if (!previousInstances.some(inst => inst.instanceId === instanceId)) {
          replacement.push(record.instance);
        }
      }

      // Validate global `${platform}:${accountId}` uniqueness, unique instance IDs, and unique tool names BEFORE entering thought boundary.
      this.host.validate(replacement);

      const retiring = previousInstances.filter(inst => targetIds.has(inst.instanceId));
      const executeSwap = async () => {
        const resumeCallbacks: (() => void)[] = [];
        try {
          for (const inst of retiring) {
            resumeCallbacks.push(inst.quiesce());
          }
          await waitFor(Promise.all(retiring.map(inst => inst.idle())), signal);
          signal.throwIfAborted();

          for (const record of candidates.values()) {
            if (record.instance.enabled()) {
              this.recordInstanceOwner(record.instance);
              await waitFor(record.instance.start(), signal);
            }
            signal.throwIfAborted();
          }

          const beforeFingerprint = this.host.workingContextFingerprint();
          const oldConfig = structuredClone(this.config);
          let contextReset = false;
          try {
            this.config = nextConfig;
            this.host.install(replacement);
            const afterFingerprint = this.host.workingContextFingerprint();
            const refreshed = this.refresh?.() ?? false;
            contextReset = refreshed || beforeFingerprint !== afterFingerprint;
            if (contextReset) this.store.bumpGeneration();
          } catch (error) {
            this.config = oldConfig;
            this.host.install(previousInstances);
            this.refresh?.();
            throw error;
          }

          committed = true;
          for (const instanceId of targetIds) {
            this.installed.delete(instanceId);
            this.errors.delete(instanceId);
          }
          for (const [instanceId, record] of candidates) {
            this.installed.set(instanceId, record);
          }
          for (const [instanceId, err] of leftOut) {
            this.recordError(instanceId, err);
          }

          const cleanupResults = await Promise.allSettled(
            retiring.map(inst => waitFor(inst.stop(), AbortSignal.timeout(5000))),
          );
          await this.resumeLegacyCleanup(candidates.values());
          const cleanupErrors = cleanupResults.flatMap(res => (res.status === 'rejected' ? [errorText(res.reason)] : []));
          const changed = [...targetIds].filter(instanceId => !leftOut.has(instanceId));

          this.store.log('apps_reloaded', {
            instances: changed,
            skippedRestartRequired,
            contextReset,
            cleanupErrors,
          });

          return {
            id,
            target,
            status: 'done' as const,
            startedAt,
            finishedAt: Date.now(),
            changed,
            skippedRestartRequired,
            restartRequired: skippedRestartRequired.length > 0,
            contextReset,
            ...(skippedRestartRequired.length
              ? { reason: `Restart required for: ${skippedRestartRequired.join(', ')}.` }
              : {}),
            cleanupErrors,
          };
        } finally {
          if (!committed) {
            for (const resume of resumeCallbacks.reverse()) {
              try { resume(); } catch { /* best-effort resume on rollback */ }
            }
          }
        }
      };

      if (this.gate) {
        return await this.gate.maintain(signal, executeSwap);
      }
      return await executeSwap();
    } finally {
      if (!committed) {
        await Promise.allSettled(
          [...candidates.values()].map(record => waitFor(record.instance.stop(), AbortSignal.timeout(5000))),
        );
        // Rolling back the roster cannot undo a candidate's writes to pending legacy data.
        for (const [id, candidate] of candidates) {
          const retained = this.installed.get(id);
          if (retained?.instance.enabled() && retained.instance.appId !== candidate.instance.appId) {
            // Reclaim an empty namespace, but never a failed candidate's writes.
            this.recordInstanceOwner(retained.instance);
          }
          if (retained?.legacyCleanup && candidate.legacyCleanup) retained.legacyCleanup.done = false;
        }
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    this.reloadController?.abort(new Error('AppManager is shutting down.'));
    if (this.activeReload) {
      await this.activeReload.catch(() => {});
    }
    await this.host.stop();
    this.installed.clear();
  }

  /** Alias for `stop()`. */
  dispose(): Promise<void> {
    return this.stop();
  }
}

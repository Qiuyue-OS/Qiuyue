/**
 * Unified static registry for built-in (`src/apps/*`) and external (`apps/<appId>/`) Apps.
 *
 * Strictly static (ADR-0020): discovers and validates `app.json` and `catalog.json`
 * without ever importing or executing external `index.mjs` code.
 */
import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppCatalogFile, AppDefinition, AppManifest } from './app-sdk.js';
import {
  CREDENTIAL_ENV_PATTERN,
  loadAppCatalogFromDir,
  loadAppManifestFromDir,
  manifestCredentialFields,
  resolveAppCredential,
  resolveAppTraits,
  validateAppCatalog,
  validateAppManifest,
  validAppId,
  type ResolvedAppTraits,
} from './app-manifest.js';

export type AppOrigin = 'builtin' | 'external';

export interface BuiltinAppRegistration {
  readonly manifest: AppManifest;
  /** Optional static catalog or lazy catalog reader (e.g. local cache). */
  readonly catalog?: AppCatalogFile | (() => AppCatalogFile | undefined);
  /** Direct or lazy AppDefinition — only invoked by the daemon runtime, never during static discovery. */
  readonly definition: AppDefinition | (() => AppDefinition | Promise<AppDefinition>);
  readonly directory?: string;
}

export interface AppRegistryEntry {
  readonly id: string;
  readonly origin: AppOrigin;
  readonly manifest: AppManifest;
  readonly traits: ResolvedAppTraits;
  readonly directory?: string;
  readonly catalogFile?: string;
  readonly catalog?: AppCatalogFile;
  readonly catalogError?: string;
}

export interface AppDiscoveryDiagnostic {
  readonly id: string;
  readonly origin: AppOrigin;
  readonly directory?: string;
  readonly error: string;
}

export interface AppCredentialReference {
  readonly name: string;
  readonly appId: string;
  readonly instanceId?: string;
  readonly source: 'account-default' | 'instance-token' | 'settings-field';
  readonly field?: string;
}

export interface AppRegistryOptions {
  readonly builtins?: readonly BuiltinAppRegistration[];
  readonly appsDirectory?: string;
}

export interface InstanceCredentialHint {
  readonly app?: string;
  readonly enabled?: boolean;
  readonly tokenEnv?: string;
  readonly settings?: Record<string, unknown>;
}

const SKIPPED_DIRS = new Set(['node_modules', '.qiuyue-cache', '.git']);

/** The checkout this code runs from; `src/` and the built `dist/` both sit one level below it. */
const CHECKOUT = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** Apps that no longer exist under their old ID, and where an instance of each goes now. */
const RETIRED_APPS: Readonly<Record<string, string>> = {
  searxng: 'The "searxng" app was merged into the built-in "web-search" app: remove this instance and set apps["web-search"] with settings.provider ("searxng", "tavily", "bocha", or "brave") and the same settings, with the credential name in tokenEnv. See "Upgrading an installation" in docs/apps.md.',
};

/** Discover candidate external app directories under `appsDirectory` without reading or importing code. */
export function discoverExternalAppDirs(appsDirectory: string): string[] {
  try {
    return readdirSync(appsDirectory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !SKIPPED_DIRS.has(entry.name) && validAppId(entry.name))
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export class AppRegistry {
  readonly appsDirectory?: string;
  private readonly builtinRegs = new Map<string, BuiltinAppRegistration>();
  private readonly builtinOrder: string[] = [];
  private readonly entries = new Map<string, AppRegistryEntry>();
  private readonly externalErrors = new Map<string, AppDiscoveryDiagnostic>();
  private readonly builtinErrors = new Map<string, AppDiscoveryDiagnostic>();

  constructor(options: AppRegistryOptions = {}) {
    this.appsDirectory = options.appsDirectory;
    for (const reg of options.builtins ?? []) {
      this.registerBuiltin(reg);
    }
    this.refresh();
  }

  /** Register a built-in app statically. Rejects duplicate built-in IDs immediately. */
  registerBuiltin(registration: BuiltinAppRegistration): void {
    const manifest = validateAppManifest(registration.manifest);
    if (this.builtinRegs.has(manifest.id)) {
      throw new Error(`Duplicate built-in app ID: ${manifest.id}`);
    }
    this.builtinRegs.set(manifest.id, { ...registration, manifest });
    this.builtinOrder.push(manifest.id);
    this.loadBuiltinEntry(manifest.id);
  }

  private loadBuiltinEntry(appId: string): void {
    const reg = this.builtinRegs.get(appId);
    if (!reg) return;
    this.builtinErrors.delete(appId);
    const traits = resolveAppTraits(reg.manifest);
    let catalog: AppCatalogFile | undefined;
    let catalogError: string | undefined;
    if (reg.catalog !== undefined) {
      try {
        const raw = typeof reg.catalog === 'function' ? reg.catalog() : reg.catalog;
        if (raw !== undefined) catalog = validateAppCatalog(raw, `builtin:${appId}:catalog`);
      } catch (error) {
        catalogError = error instanceof Error ? error.message : String(error);
        this.builtinErrors.set(appId, { id: appId, origin: 'builtin', directory: reg.directory, error: catalogError });
      }
    }
    this.entries.set(appId, {
      id: appId,
      origin: 'builtin',
      manifest: reg.manifest,
      traits,
      ...(reg.directory !== undefined ? { directory: reg.directory } : {}),
      ...(catalog !== undefined ? { catalog } : {}),
      ...(catalogError !== undefined ? { catalogError } : {}),
    });
  }

  /**
   * Re-scan `appsDirectory` statically (`app.json` + optional `catalog.json`).
   * External conflicts with built-ins and malformed manifests/catalogs are isolated per app.
   */
  refresh(): void {
    this.entries.clear();
    this.externalErrors.clear();
    this.builtinErrors.clear();

    for (const id of this.builtinOrder) {
      this.loadBuiltinEntry(id);
    }

    if (!this.appsDirectory) return;

    let appIds: string[];
    try {
      appIds = discoverExternalAppDirs(this.appsDirectory);
    } catch (error) {
      this.externalErrors.set('*', {
        id: '*',
        origin: 'external',
        directory: this.appsDirectory,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const id of appIds) {
      const dir = join(this.appsDirectory, id);
      if (this.builtinRegs.has(id)) {
        this.externalErrors.set(id, {
          id,
          origin: 'external',
          directory: dir,
          error: `External app "${id}" conflicts with a built-in app of the same ID.`,
        });
        continue;
      }

      let manifest: AppManifest;
      try {
        manifest = loadAppManifestFromDir(dir, id);
      } catch (error) {
        this.externalErrors.set(id, {
          id,
          origin: 'external',
          directory: dir,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      let catalog: AppCatalogFile | undefined;
      let catalogFile: string | undefined;
      let catalogError: string | undefined;
      try {
        const loaded = loadAppCatalogFromDir(dir, manifest);
        catalog = loaded.catalog;
        catalogFile = loaded.catalogFile;
      } catch (error) {
        catalogError = error instanceof Error ? error.message : String(error);
        this.externalErrors.set(id, {
          id,
          origin: 'external',
          directory: dir,
          error: catalogError,
        });
      }

      this.entries.set(id, {
        id,
        origin: 'external',
        manifest,
        traits: resolveAppTraits(manifest),
        directory: dir,
        ...(catalogFile !== undefined ? { catalogFile } : {}),
        ...(catalog !== undefined ? { catalog } : {}),
        ...(catalogError !== undefined ? { catalogError } : {}),
      });
    }
  }

  has(appId: string): boolean {
    return this.entries.has(appId);
  }

  get(appId: string): AppRegistryEntry | undefined {
    return this.entries.get(appId);
  }

  /** All discovered apps (built-ins in registration order, followed by sorted external apps). */
  list(): AppRegistryEntry[] {
    const builtins = this.builtinOrder
      .map(id => this.entries.get(id))
      .filter((entry): entry is AppRegistryEntry => entry !== undefined);
    const externals = [...this.entries.values()]
      .filter(entry => entry.origin === 'external')
      .sort((a, b) => a.id.localeCompare(b.id));
    return [...builtins, ...externals];
  }

  /** Offline discovery of apps whose static `app.json` declares `provides` containing `capability`. */
  findByCapability(capability: string): AppRegistryEntry[] {
    return this.list().filter(entry => entry.manifest.provides?.includes(capability) === true);
  }

  /** All isolated discovery diagnostics (conflicts, malformed `app.json`, malformed `catalog.json`). */
  diagnostics(): AppDiscoveryDiagnostic[] {
    return [...this.builtinErrors.values(), ...this.externalErrors.values()];
  }

  error(appId: string): string | undefined {
    return this.externalErrors.get(appId)?.error ?? this.builtinErrors.get(appId)?.error;
  }

  /**
   * What an operator can do about a configured App that is neither built in nor installed: an App that ships in this
   * checkout under `packages/` only needs installing, and a retired one names its replacement. Reads no App code (ADR-0020).
   */
  missingHint(appId: string): string {
    if (RETIRED_APPS[appId]) return RETIRED_APPS[appId]!;
    const where = this.appsDirectory ? ` in ${this.appsDirectory}` : '';
    if (!validAppId(appId) || !existsSync(join(CHECKOUT, 'packages', appId, 'app.json'))) {
      return `No app with this ID is built in or installed${where}.`;
    }
    // The installer's default target is `apps/` in the checkout; anywhere else has to be named.
    const target = this.appsDirectory ? resolve(this.appsDirectory) : join(CHECKOUT, 'apps');
    const inside = relative(CHECKOUT, target);
    const custom = target === join(CHECKOUT, 'apps') ? '' : ` --dir ${inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : target}`;
    return `It is an optional package of this checkout that is not installed${where}: run \`npm run app:install -- ${appId}${custom}\` in ${CHECKOUT} and start again. See "Upgrading an installation" in docs/apps.md.`;
  }

  /** Retrieve the static catalog for an App without executing any external code (ADR-0020). */
  catalog(appId: string): AppCatalogFile | undefined {
    const entry = this.entries.get(appId);
    if (!entry) return undefined;
    if (entry.catalogError) {
      throw new Error(`Invalid catalog for app "${appId}": ${entry.catalogError}`);
    }
    return entry.catalog ? structuredClone(entry.catalog) : undefined;
  }

  /** Resolve a built-in app's executable `AppDefinition`. Never touches external modules. */
  async resolveBuiltinDefinition(appId: string): Promise<AppDefinition | undefined> {
    const reg = this.builtinRegs.get(appId);
    if (!reg) return undefined;
    return typeof reg.definition === 'function' ? await reg.definition() : reg.definition;
  }

  /**
   * Statically discover credential environment variable references across discovered apps
   * and configured app instances (`defaultTokenEnv`, configured `tokenEnv`, and `credential: true` schema fields).
   */
  credentialReferences(
    instances: Record<string, boolean | InstanceCredentialHint> = {},
    options: { enabledOnly?: boolean } = {},
  ): AppCredentialReference[] {
    const enabledOnly = options.enabledOnly === true;
    const refs: AppCredentialReference[] = [];
    const seen = new Set<string>();
    const add = (ref: AppCredentialReference) => {
      if (!CREDENTIAL_ENV_PATTERN.test(ref.name)) return;
      const key = `${ref.name}\0${ref.appId}\0${ref.instanceId ?? ''}\0${ref.source}\0${ref.field ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(ref);
    };

    const configuredApps = new Set<string>();
    for (const [instanceId, raw] of Object.entries(instances)) {
      const hint: InstanceCredentialHint = typeof raw === 'boolean' ? { enabled: raw } : (raw ?? {});
      const appId = hint.app ?? instanceId;
      const entry = this.entries.get(appId);
      if (!entry) continue;
      configuredApps.add(appId);
      if (enabledOnly && hint.enabled === false) continue;

      const mergedSettings = { ...entry.manifest.defaults, ...hint.settings };
      const { effective, field } = resolveAppCredential(entry.manifest, hint.tokenEnv, mergedSettings);
      if (hint.tokenEnv) add({ name: hint.tokenEnv, appId, instanceId, source: 'instance-token' });
      // A disabled draft still references its explicit keys. Defaults remain
      // discoverable for masking without being attributed to a running instance.
      if (hint.enabled !== false && effective && effective !== hint.tokenEnv && !(field && effective === mergedSettings[field])) {
        add({ name: effective, appId, instanceId, source: 'account-default' });
      }
      for (const field of manifestCredentialFields(entry.manifest)) {
        const name = mergedSettings[field];
        if (typeof name === 'string' && name) {
          add({ name, appId, instanceId, source: 'settings-field', field });
        }
      }
    }

    // Also include default credential references for discovered apps that are not yet instantiated
    // so WebUI / offline credential discovery can surface them without executing app code.
    for (const entry of this.list()) {
      if (configuredApps.has(entry.id)) continue;
      if (enabledOnly && (entry.traits.multiInstance || entry.manifest.defaultEnabled !== true)) continue;
      const { effective, field } = resolveAppCredential(entry.manifest);
      if (effective && !(field && effective === entry.manifest.defaults?.[field])) {
        add({ name: effective, appId: entry.id, source: 'account-default' });
      }
      for (const field of manifestCredentialFields(entry.manifest)) {
        const name = entry.manifest.defaults?.[field];
        if (typeof name === 'string' && name) {
          add({ name, appId: entry.id, source: 'settings-field', field });
        }
      }
    }

    return refs;
  }
}

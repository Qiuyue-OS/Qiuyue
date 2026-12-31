/**
 * Qiuyue OS App Package Manager (`src/app-pkg.ts`).
 *
 * Provides offline-safe, static-validation-first App package lifecycle operations:
 * - Multi-source installation (`installAppPackage`):
 *   - First-party checkout packages (`packages/<id>/`) delegating to `scripts/install-app.mjs`
 *   - Local directories (`app.json` + optional `catalog.json` + `index.mjs`/`index.js`, or `index.ts` bundled via esbuild)
 *   - Local `.tgz` / `.tar.gz` archives (strict pre-extract path traversal & symlink/hardlink rejection + post-extract scan)
 *   - Git URLs (`git+https://...`, `https://...git`, `ssh://...`) via shallow `git clone --depth 1`
 * - Provenance & integrity ledger (`<appsDir>/.qiuyue-apps.lock.json`, atomic mode `0600`)
 * - Safe uninstallation (`removeAppPackage`) that protects referenced config instances (including disabled ones) and NEVER deletes `data/apps/` or SQLite
 * - Upgrade & static listing (`upgradeAppPackages`, `listInstalledPackages`, `listAvailableBuiltinPackages`)
 *
 * Strictly ADR-0020 compliant: never imports or executes external App code (`index.mjs`/`index.js`).
 * Strictly shell-free: external commands (`tar`, `git`, `npm`) always run via `spawnSync` with argument arrays.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AppCategory, AppManifest } from './app-sdk.js';
import {
  loadAppCatalogFromDir,
  loadAppManifestFromDir,
  VALID_APP_CATEGORIES,
  validAppId,
} from './app-manifest.js';
import { BUILTIN_APP_IDS } from './apps/index.js';
import {
  replaceFileAtomic,
  resolveBundledAppsDir,
  resolveNpmInvocation,
  setPrivateMode,
} from './platform-io.js';

export const APPS_LOCKFILE_NAME = '.qiuyue-apps.lock.json';
export const APPS_LOCKFILE_VERSION = 1 as const;

/** The checkout this code runs from; `src/` and built `dist/` both sit one level below it. */
const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BUILTIN_APP_ID_SET = new Set<string>(BUILTIN_APP_IDS);
const PRESERVED_DIRS = new Set(['node_modules', '.qiuyue-cache']);
const SKIPPED_TOP_LEVEL_DIRS = new Set(['node_modules', '.qiuyue-cache', '.git']);
const VALID_LOCK_SOURCE_KINDS = new Set<AppPackageSourceKind>(['builtin-package', 'local', 'archive', 'git']);
const VALID_CATEGORY_SET = new Set<string>(VALID_APP_CATEGORIES);
const ARCHIVE_IGNORE_ENTRIES = new Set(['__MACOSX', '.DS_Store']);
const GIT_REF_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/;
const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';

export type AppPackageSourceKind = 'builtin-package' | 'local' | 'archive' | 'git';

export interface AppPackageSource {
  readonly kind: AppPackageSourceKind;
  readonly ref: string;
}

export interface AppLockEntry {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly category?: AppCategory;
  readonly source: AppPackageSource;
  readonly installedAt: string;
  readonly integrity: string;
}

export interface AppsLockfile {
  readonly version: typeof APPS_LOCKFILE_VERSION;
  readonly apps: Record<string, AppLockEntry>;
}

export interface CommandRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => CommandRunResult;

export interface BuiltinPackageSummary {
  readonly management?: Pick<NonNullable<AppManifest['management']>, 'nameZh' | 'descriptionZh' | 'serviceHint'>;
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly category: AppCategory;
  readonly isolatedDependencies: boolean;
  readonly directory: string;
}

export interface InstalledAppPackageInfo {
  readonly id: string;
  readonly directory: string;
  readonly manifest?: AppManifest;
  readonly manifestError?: string;
  readonly hasCatalog: boolean;
  readonly catalogError?: string;
  readonly lock?: AppLockEntry;
  /**
   * `true` when tracked in `.qiuyue-apps.lock.json` and the current directory SHA-256 matches `lock.integrity`;
   * `false` when tracked and tampered/mismatched/symlinked;
   * `null` when no lockfile entry exists (untracked / pre-lockfile install).
   */
  readonly integrityOk: boolean | null;
  readonly currentIntegrity?: string;
  readonly integrityError?: string;
}

export interface InstallAppPackageOptions {
  /** Target apps directory (e.g. `config.appsDirectory`). Defaults to `<repoRoot>/apps`. */
  readonly appsDir?: string;
  /** Checkout root used to discover first-party packages under `packages/<id>/`. Defaults to this checkout. */
  readonly repoRoot?: string;
  /** Optional explicit pre-built bundled-apps directory override (used by desktop/WebUI runtime). */
  readonly bundledAppsDir?: string;
  /** Optional build output directory override for first-party package builds. */
  readonly outputDir?: string;
  /** Forwarded to first-party packages when a static catalog is intentionally omitted. */
  readonly allowMissingCatalog?: boolean;
  /** Optional expected app ID check (used by `upgradeAppPackages` and bundled installs to prevent ID mismatch). */
  readonly expectedId?: string;
  /**
   * When `false` (used by WebUI per ADR-0020), refuses executing source package build scripts
   * (`scripts/install-app.mjs`, `packages/<id>/build.mjs`, or on-the-fly TypeScript bundling)
   * and accepts only pre-built packages (`index.mjs` / `index.js`).
   */
  readonly allowSourceBuild?: boolean;
  /** Skip running `npm --prefix <targetDir> install --omit=dev` (useful in isolated offline tests). */
  readonly skipNpmInstall?: boolean;
  /** Additional sensitive environment variable names (e.g. custom `webui.tokenEnv`) to strip from child tool processes (`tar`, `git`, `npm`). */
  readonly stripEnvKeys?: readonly string[];
  /** Injectable command runner for `tar`, `git`, and `npm` (defaults to shell-free `spawnSync`). */
  readonly runCommand?: CommandRunner;
  /** Injectable ISO timestamp factory for deterministic testing. */
  readonly now?: () => string;
}

export interface InstallAppPackageResult {
  readonly id: string;
  readonly targetDir: string;
  readonly manifest: AppManifest;
  readonly source: AppPackageSource;
  readonly lockEntry: AppLockEntry;
  readonly bundledFromTypeScript: boolean;
  readonly installedDependencies: boolean;
}

export interface ConfiguredAppEntryHint {
  readonly app?: string;
  readonly enabled?: boolean;
}

export interface RemoveAppPackageOptions {
  /** Target apps directory. If omitted and `configPath` is set, derived from `config.json`'s `appsDirectory`. */
  readonly appsDir?: string;
  /** Path to `config.json` to inspect for instances referencing `appId` (including disabled ones). */
  readonly configPath?: string;
  /** Pre-loaded `config.apps` map (checked instead of reading `configPath` when supplied). */
  readonly configuredApps?: Readonly<Record<string, boolean | ConfiguredAppEntryHint>>;
  /** Allow removing an app even when instance(s) in config still reference it. */
  readonly force?: boolean;
  /** Checkout root fallback when neither `appsDir` nor `configPath` is provided. */
  readonly repoRoot?: string;
}

export interface RemoveAppPackageResult {
  readonly id: string;
  readonly removedDir: string;
  readonly removedLockEntry: boolean;
  /** All configured instances referencing this app, including disabled ones (name retained for compatibility). */
  readonly activeInstances: string[];
}

export interface UpgradeAppPackagesOptions extends InstallAppPackageOptions {
  /** Continue upgrading remaining targets when one fails (default: `true`). */
  readonly continueOnError?: boolean;
}

export interface UpgradeAppPackagesResult {
  readonly upgraded: InstallAppPackageResult[];
  readonly skipped: Array<{ readonly id: string; readonly reason: string }>;
  readonly failed: Array<{ readonly id: string; readonly error: string }>;
}

interface ParsedGitSource {
  readonly canonicalRef: string;
  readonly cloneUrl: string;
  readonly branch?: string;
}

type ResolvedSource =
  | { readonly kind: 'builtin-package'; readonly id: string; readonly ref: string; readonly fromCheckout?: true }
  | { readonly kind: 'local'; readonly path: string; readonly ref: string }
  | { readonly kind: 'archive'; readonly path: string; readonly ref: string }
  | { readonly kind: 'git'; readonly git: ParsedGitSource; readonly ref: string };

interface PackageJsonDeps {
  readonly dependencies?: Record<string, string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lstatIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function sanitizedChildEnv(raw?: NodeJS.ProcessEnv, extraStripKeys?: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(raw ?? process.env) };
  delete env.QIUYUE_DESKTOP_SESSION_TOKEN;
  delete env.QIUYUE_WEBUI_READY_JSON;
  delete env.WEBUI_TOKEN;
  if (extraStripKeys) {
    for (const key of extraStripKeys) {
      if (key) delete env[key];
    }
  }
  return env;
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
  extraStripKeys?: readonly string[],
): CommandRunResult {
  const result = spawnSync(command, args, {
    cwd: options?.cwd,
    env: sanitizedChildEnv(options?.env, extraStripKeys),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { error: result.error } : {}),
  };
}

function createCommandRunner(options: InstallAppPackageOptions): CommandRunner {
  if (options.runCommand) return options.runCommand;
  return (command, args, runOpts) => defaultRunCommand(command, args, runOpts, options.stripEnvKeys);
}

function assertCommandSucceeded(result: CommandRunResult, label: string): void {
  if (result.error) {
    throw new Error(`${label} failed to launch: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`${label} failed (exit ${result.status ?? 'signal'})${detail ? `: ${detail}` : '.'}`);
  }
}

/** Resolve the real filesystem location of a path whose trailing components may not exist yet. */
function realLocation(targetPath: string): string {
  const missing: string[] = [];
  let current = resolve(targetPath);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...missing);
}

function pathContains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function collectRegularFiles(directory: string, prefix = ''): string[] {
  const entries = readdirSync(join(directory, prefix), { withFileTypes: true })
    .sort((a, b) => compareCodeUnits(a.name, b.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (prefix === '' && SKIPPED_TOP_LEVEL_DIRS.has(entry.name)) continue;
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new Error(`App directory contains symbolic link: ${relPath}`);
    }
    if (entry.isDirectory()) {
      files.push(...collectRegularFiles(directory, relPath));
    } else if (entry.isFile()) {
      files.push(relPath);
    } else {
      throw new Error(`App directory contains non-regular file: ${relPath}`);
    }
  }
  return files;
}

/**
 * Compute a deterministic SHA-256 integrity digest over all sorted non-preserved
 * regular files in an installed App directory (excluding top-level `node_modules`,
 * `.qiuyue-cache`, and `.git`). Refuses symlinks and special files.
 */
export function computeAppIntegrity(appDir: string): string {
  const resolved = resolve(appDir);
  const stat = lstatIfExists(resolved);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`App directory must be a regular directory: ${resolved}`);
  }
  const files = collectRegularFiles(resolved);
  const hash = createHash('sha256');
  for (const relPath of files) {
    const data = readFileSync(join(resolved, relPath));
    hash.update(relPath, 'utf8').update('\0').update(String(data.length)).update('\0').update(data).update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Read and validate `<appsDir>/.qiuyue-apps.lock.json` (returns empty v1 lockfile when absent). */
export function readAppsLockfile(appsDir: string): AppsLockfile {
  const lockPath = join(resolve(appsDir), APPS_LOCKFILE_NAME);
  const stat = lstatIfExists(lockPath);
  if (!stat) return { version: APPS_LOCKFILE_VERSION, apps: {} };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Apps lockfile must be a regular file: ${lockPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${lockPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed) || parsed.version !== APPS_LOCKFILE_VERSION || !isPlainObject(parsed.apps)) {
    throw new Error(`Invalid apps lockfile schema in ${lockPath}: expected { version: 1, apps: {} }.`);
  }
  const apps: Record<string, AppLockEntry> = {};
  for (const [key, rawEntry] of Object.entries(parsed.apps)) {
    if (!validAppId(key) || !isPlainObject(rawEntry) || rawEntry.id !== key) {
      throw new Error(`Invalid lockfile entry "${key}" in ${lockPath}.`);
    }
    if (
      !isPlainObject(rawEntry.source)
      || typeof rawEntry.source.kind !== 'string'
      || !VALID_LOCK_SOURCE_KINDS.has(rawEntry.source.kind as AppPackageSourceKind)
      || typeof rawEntry.source.ref !== 'string'
      || !rawEntry.source.ref.trim()
    ) {
      throw new Error(`Invalid lockfile source for "${key}" in ${lockPath}.`);
    }
    if (typeof rawEntry.installedAt !== 'string' || !rawEntry.installedAt.trim()) {
      throw new Error(`Invalid lockfile installedAt for "${key}" in ${lockPath}.`);
    }
    if (typeof rawEntry.integrity !== 'string' || !rawEntry.integrity.trim()) {
      throw new Error(`Invalid lockfile integrity for "${key}" in ${lockPath}.`);
    }
    if (rawEntry.name !== undefined && typeof rawEntry.name !== 'string') {
      throw new Error(`Invalid lockfile name for "${key}" in ${lockPath}.`);
    }
    if (rawEntry.version !== undefined && typeof rawEntry.version !== 'string') {
      throw new Error(`Invalid lockfile version for "${key}" in ${lockPath}.`);
    }
    if (rawEntry.category !== undefined && (typeof rawEntry.category !== 'string' || !VALID_CATEGORY_SET.has(rawEntry.category))) {
      throw new Error(`Invalid lockfile category for "${key}" in ${lockPath}.`);
    }
    apps[key] = {
      id: key,
      ...(rawEntry.name !== undefined ? { name: rawEntry.name } : {}),
      ...(rawEntry.version !== undefined ? { version: rawEntry.version } : {}),
      ...(rawEntry.category !== undefined ? { category: rawEntry.category as AppCategory } : {}),
      source: {
        kind: rawEntry.source.kind as AppPackageSourceKind,
        ref: rawEntry.source.ref,
      },
      installedAt: rawEntry.installedAt,
      integrity: rawEntry.integrity,
    };
  }
  return { version: APPS_LOCKFILE_VERSION, apps };
}

/** Atomically write `<appsDir>/.qiuyue-apps.lock.json` with mode `0600` (refusing symlinks). */
export function writeAppsLockfile(appsDir: string, lockfile: AppsLockfile): string {
  const resolvedDir = resolve(appsDir);
  if (existsSync(resolvedDir)) {
    if (!statSync(resolvedDir).isDirectory()) {
      throw new Error(`Apps directory is not a directory: ${resolvedDir}`);
    }
  } else {
    mkdirSync(resolvedDir, { recursive: true });
  }
  const lockPath = join(resolvedDir, APPS_LOCKFILE_NAME);
  const existingStat = lstatIfExists(lockPath);
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`Refusing to overwrite non-regular or symlink lockfile: ${lockPath}`);
  }
  const sortedApps: Record<string, AppLockEntry> = {};
  for (const key of Object.keys(lockfile.apps).sort(compareCodeUnits)) {
    const entry = lockfile.apps[key];
    if (entry) sortedApps[key] = entry;
  }
  const payload = JSON.stringify({ version: APPS_LOCKFILE_VERSION, apps: sortedApps }, null, 2) + '\n';
  const tempPath = join(resolvedDir, `.${APPS_LOCKFILE_NAME}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, payload, { mode: 0o600, flag: 'wx' });
    setPrivateMode(tempPath, 0o600);
    replaceFileAtomic(tempPath, lockPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return lockPath;
}

function readPackageJsonIfRegular(dir: string): PackageJsonDeps | undefined {
  const pkgPath = join(dir, 'package.json');
  const stat = lstatIfExists(pkgPath);
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`package.json must be a regular file: ${pkgPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${pkgPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`package.json must be a JSON object: ${pkgPath}`);
  }
  if (parsed.dependencies !== undefined) {
    if (!isPlainObject(parsed.dependencies)) {
      throw new Error(`package.json dependencies must be an object: ${pkgPath}`);
    }
    const deps: Record<string, string> = {};
    for (const [name, version] of Object.entries(parsed.dependencies)) {
      if (typeof version !== 'string' || !version.trim()) {
        throw new Error(`package.json dependency "${name}" must specify a version string: ${pkgPath}`);
      }
      deps[name] = version;
    }
    return { dependencies: deps };
  }
  return {};
}

function dependenciesEqual(
  a?: Readonly<Record<string, string>>,
  b?: Readonly<Record<string, string>>,
): boolean {
  const aEntries = a ? Object.entries(a) : [];
  const bEntries = b ? Object.entries(b) : [];
  if (aEntries.length !== bEntries.length) return false;
  for (const [name, version] of aEntries) {
    if (!b || !Object.hasOwn(b, name) || b[name] !== version) return false;
  }
  return true;
}

function dependenciesSatisfied(dir: string, dependencies?: Readonly<Record<string, string>>): boolean {
  if (!dependencies) return true;
  for (const [name, expected] of Object.entries(dependencies)) {
    const pkgFile = join(dir, 'node_modules', name, 'package.json');
    if (!existsSync(pkgFile)) return false;
    try {
      const installed = JSON.parse(readFileSync(pkgFile, 'utf8')) as { version?: unknown };
      if (/^\d+\.\d+\.\d+/.test(expected) && installed.version !== expected) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function bundledAppsDirForRoot(repoRoot: string, explicitBundledDir?: string): string | undefined {
  if (explicitBundledDir?.trim()) {
    const resolvedExplicit = resolve(explicitBundledDir.trim());
    if (existsSync(resolvedExplicit)) return resolvedExplicit;
  }
  const resolvedRoot = resolve(repoRoot);
  return resolveBundledAppsDir(resolvedRoot, resolvedRoot === DEFAULT_REPO_ROOT ? process.env : {});
}

function collectPackageSummariesFromDir(dir: string, seen: Set<string>, out: BuiltinPackageSummary[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validAppId(entry.name) || seen.has(entry.name)) continue;
    const pkgDir = join(dir, entry.name);
    const manifestStat = lstatIfExists(join(pkgDir, 'app.json'));
    if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) continue;
    let manifest: AppManifest;
    try {
      manifest = loadAppManifestFromDir(pkgDir, entry.name);
    } catch {
      continue;
    }
    let isolatedDependencies = false;
    try {
      const pkg = readPackageJsonIfRegular(pkgDir);
      isolatedDependencies = Boolean(pkg?.dependencies && Object.keys(pkg.dependencies).length > 0);
    } catch {
      isolatedDependencies = false;
    }
    seen.add(manifest.id);
    out.push({
      id: manifest.id,
      name: manifest.name ?? manifest.id,
      ...(manifest.management ? { management: { nameZh: manifest.management.nameZh,
        descriptionZh: manifest.management.descriptionZh, serviceHint: manifest.management.serviceHint } } : {}),
      ...(manifest.version !== undefined ? { version: manifest.version } : {}),
      ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      category: manifest.category ?? 'utility',
      isolatedDependencies,
      directory: pkgDir,
    });
  }
}

/** List all first-party App packages shipped under bundled-apps or `<repoRoot>/packages/<id>/` without executing code. */
export function listAvailableBuiltinPackages(
  repoRoot = DEFAULT_REPO_ROOT,
  explicitBundledDir?: string,
): BuiltinPackageSummary[] {
  const resolvedRoot = resolve(repoRoot);
  const results: BuiltinPackageSummary[] = [];
  const seen = new Set<string>();
  const bundledDir = bundledAppsDirForRoot(resolvedRoot, explicitBundledDir);
  if (bundledDir) {
    collectPackageSummariesFromDir(bundledDir, seen, results);
  }
  collectPackageSummariesFromDir(join(resolvedRoot, 'packages'), seen, results);
  return results.sort(
    (a, b) => compareCodeUnits(a.category, b.category) || compareCodeUnits(a.id, b.id),
  );
}

/**
 * Statically inspect every installed App under `appsDir`, merging metadata from
 * `<appsDir>/.qiuyue-apps.lock.json` and verifying SHA-256 integrity without executing code (ADR-0020).
 */
export function listInstalledPackages(appsDir: string): InstalledAppPackageInfo[] {
  const resolvedAppsDir = resolve(appsDir);
  if (!existsSync(resolvedAppsDir)) return [];
  const lockfile = readAppsLockfile(resolvedAppsDir);
  const entries = readdirSync(resolvedAppsDir, { withFileTypes: true })
    .filter(
      entry =>
        !SKIPPED_TOP_LEVEL_DIRS.has(entry.name)
        && validAppId(entry.name)
        && (entry.isDirectory() || entry.isSymbolicLink()),
    )
    .sort((a, b) => compareCodeUnits(a.name, b.name));

  const results: InstalledAppPackageInfo[] = [];
  for (const entry of entries) {
    const id = entry.name;
    const dir = join(resolvedAppsDir, id);
    const lock = lockfile.apps[id];

    if (entry.isSymbolicLink()) {
      const error = `App directory "${dir}" is a symbolic link.`;
      results.push({
        id,
        directory: dir,
        manifestError: error,
        hasCatalog: false,
        ...(lock ? { lock } : {}),
        integrityOk: lock ? false : null,
        integrityError: error,
      });
      continue;
    }

    let manifest: AppManifest | undefined;
    let manifestError: string | undefined;
    try {
      manifest = loadAppManifestFromDir(dir, id);
    } catch (error) {
      manifestError = error instanceof Error ? error.message : String(error);
    }

    let hasCatalog = false;
    let catalogError: string | undefined;
    if (manifest) {
      try {
        const loaded = loadAppCatalogFromDir(dir, manifest);
        hasCatalog = loaded.catalog !== undefined;
      } catch (error) {
        catalogError = error instanceof Error ? error.message : String(error);
      }
    }

    let currentIntegrity: string | undefined;
    let integrityError: string | undefined;
    try {
      currentIntegrity = computeAppIntegrity(dir);
    } catch (error) {
      integrityError = error instanceof Error ? error.message : String(error);
    }

    const integrityOk = lock
      ? integrityError === undefined && currentIntegrity === lock.integrity
      : null;

    results.push({
      id,
      directory: dir,
      ...(manifest !== undefined ? { manifest } : {}),
      ...(manifestError !== undefined ? { manifestError } : {}),
      hasCatalog,
      ...(catalogError !== undefined ? { catalogError } : {}),
      ...(lock !== undefined ? { lock } : {}),
      integrityOk,
      ...(currentIntegrity !== undefined ? { currentIntegrity } : {}),
      ...(integrityError !== undefined ? { integrityError } : {}),
    });
  }
  return results;
}

function parseGitSource(raw: string): ParsedGitSource {
  if (raw.startsWith('-') || /\s/.test(raw)) {
    throw new Error(`Invalid git URL "${raw}".`);
  }
  const withoutPrefix = raw.startsWith('git+') ? raw.slice('git+'.length) : raw;
  let parsed: URL;
  try {
    parsed = new URL(withoutPrefix);
  } catch {
    throw new Error(`Invalid git URL "${raw}".`);
  }
  if (!['https:', 'http:', 'ssh:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported git URL protocol "${parsed.protocol}". Only https://, http://, and ssh:// are permitted.`);
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.username || parsed.password) {
      throw new Error('Git HTTP(S) URLs must not embed credentials (user/password/token).');
    }
  } else if (parsed.password) {
    throw new Error('Git SSH URLs must not embed a password.');
  }
  if (!parsed.hostname) {
    throw new Error(`Git URL "${raw}" is missing a hostname.`);
  }
  if (parsed.protocol === 'ssh:') {
    let decodedUser: string;
    let decodedHost: string;
    try {
      decodedUser = decodeURIComponent(parsed.username);
      decodedHost = decodeURIComponent(parsed.hostname);
    } catch {
      throw new Error(`Invalid git SSH URL authority in "${raw}".`);
    }
    if (
      decodedUser.startsWith('-')
      || parsed.username.startsWith('-')
      || decodedHost.startsWith('-')
      || parsed.hostname.startsWith('-')
    ) {
      throw new Error(`Git SSH URL "${raw}" must not have a username or hostname starting with "-".`);
    }
  }
  if (parsed.search) {
    throw new Error('Git URLs must not include query parameters.');
  }
  let branch: string | undefined;
  if (parsed.hash) {
    const candidate = decodeURIComponent(parsed.hash.slice(1));
    if (
      !candidate
      || candidate.startsWith('-')
      || candidate.includes('..')
      || candidate.includes('@{')
      || candidate.includes('\\')
      || !GIT_REF_PATTERN.test(candidate)
    ) {
      throw new Error(`Invalid git ref "${candidate}" in "${raw}".`);
    }
    branch = candidate;
  }
  const cloneUrlObj = new URL(parsed.href);
  cloneUrlObj.hash = '';
  const cloneUrl = cloneUrlObj.href;
  return {
    canonicalRef: raw,
    cloneUrl,
    ...(branch !== undefined ? { branch } : {}),
  };
}

function isArchiveFilename(value: string): boolean {
  return /\.(?:tgz|tar\.gz)$/i.test(value);
}

function isUrlLike(value: string): boolean {
  return /^(?:git\+)?[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith('ext::');
}

function resolvePackageSource(source: string, repoRoot: string, explicitBundledDir?: string): ResolvedSource {
  if (typeof source !== 'string' || !source.trim()) {
    throw new Error('App package source must be a non-empty string.');
  }
  const trimmed = source.trim();
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error('App package source contains invalid control characters.');
  }

  // 1. Git URLs (`git+https://...`, `git+ssh://...`, `ssh://...`, `https://...git[#ref]`)
  if (trimmed.startsWith('git+') || trimmed.startsWith('ssh://') || trimmed.startsWith('ext::')) {
    const git = parseGitSource(trimmed);
    return { kind: 'git', git, ref: git.canonicalRef };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid URL source "${trimmed}".`);
    }
    if (parsed.pathname.toLowerCase().endsWith('.git')) {
      const git = parseGitSource(trimmed);
      return { kind: 'git', git, ref: git.canonicalRef };
    }
    throw new Error(
      `Unsupported URL source "${trimmed}". Use a git URL (git+https://..., https://...git, or ssh://...) or a local directory/.tgz archive.`,
    );
  }
  if (isUrlLike(trimmed)) {
    throw new Error(`Unsupported URL source "${trimmed}". Only https://, http://, and ssh:// git URLs are permitted.`);
  }

  // 2. Local archive tarball (`.tgz` / `.tar.gz`)
  if (isArchiveFilename(trimmed)) {
    const archivePath = resolve(trimmed);
    if (!existsSync(archivePath) || !statSync(archivePath).isFile()) {
      throw new Error(`App archive not found or is not a file: ${archivePath}`);
    }
    return { kind: 'archive', path: archivePath, ref: archivePath };
  }

  // 3. Explicit local path (`./...`, `../...`, `/...`, or any path containing path separators)
  const isExplicitPath =
    trimmed.startsWith('.')
    || trimmed.startsWith('/')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /^[A-Za-z]:/.test(trimmed);
  if (isExplicitPath) {
    const localPath = resolve(trimmed);
    // A checkout package that defines its catalog in `catalog.ts` is complete only after the package build.
    const id = basename(localPath);
    if (
      existsSync(join(localPath, 'catalog.ts'))
      && !existsSync(join(localPath, 'catalog.json'))
      // `relative`, not `===`: Windows paths may differ in drive-letter or folder casing.
      && relative(realLocation(join(repoRoot, 'packages', id)), realLocation(localPath)) === ''
    ) {
      return { kind: 'builtin-package', id, ref: id, fromCheckout: true };
    }
    return { kind: 'local', path: localPath, ref: localPath };
  }

  // 4. Bare package ID -> check first-party checkout `packages/<id>/` first
  if (validAppId(trimmed)) {
    if (BUILTIN_APP_ID_SET.has(trimmed)) {
      throw new Error(`"${trimmed}" is a built-in system app and cannot be installed as an external package.`);
    }
    const bundledDir = bundledAppsDirForRoot(repoRoot, explicitBundledDir);
    if (bundledDir && existsSync(join(bundledDir, trimmed, 'app.json'))) {
      return { kind: 'builtin-package', id: trimmed, ref: trimmed };
    }
    const builtinPkgDir = join(repoRoot, 'packages', trimmed);
    if (existsSync(join(builtinPkgDir, 'app.json'))) {
      return { kind: 'builtin-package', id: trimmed, ref: trimmed };
    }
    const localCandidate = resolve(trimmed);
    if (existsSync(localCandidate) && statSync(localCandidate).isDirectory() && existsSync(join(localCandidate, 'app.json'))) {
      return { kind: 'local', path: localCandidate, ref: localCandidate };
    }
    const available = listAvailableBuiltinPackages(repoRoot, explicitBundledDir).map(item => item.id).join(', ');
    throw new Error(
      `Unknown app package "${trimmed}".${available ? ` Available first-party packages: ${available}.` : ''}`,
    );
  }

  // 5. Fallback: bare existing directory name (e.g. `MyCustomApp`)
  const fallbackDir = resolve(trimmed);
  if (existsSync(fallbackDir) && statSync(fallbackDir).isDirectory()) {
    return { kind: 'local', path: fallbackDir, ref: fallbackDir };
  }

  throw new Error(`Unknown app package source "${trimmed}".`);
}

function assertSafeTargetDir(id: string, targetDir: string, sourceDir: string): void {
  const realTarget = realLocation(targetDir);
  const realSource = realLocation(sourceDir);
  if (pathContains(realSource, realTarget) || pathContains(realTarget, realSource)) {
    throw new Error(
      `Refusing to install "${id}" into ${targetDir}: it overlaps the source directory ${sourceDir}.`,
    );
  }
  const stat = lstatIfExists(targetDir);
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to overwrite non-directory or symlink target: ${targetDir}`);
  }
  for (const preserved of PRESERVED_DIRS) {
    const preservedStat = lstatIfExists(join(targetDir, preserved));
    if (preservedStat && (preservedStat.isSymbolicLink() || !preservedStat.isDirectory())) {
      throw new Error(
        `Refusing to install "${id}" into ${targetDir}: preserved entry "${preserved}" is a symlink or non-directory.`,
      );
    }
  }
  const replaced = readdirSync(targetDir).filter(entry => !PRESERVED_DIRS.has(entry));
  if (replaced.length === 0) return;

  let installedId: unknown;
  try {
    const manifestStat = lstatIfExists(join(targetDir, 'app.json'));
    if (manifestStat && !manifestStat.isSymbolicLink() && manifestStat.isFile()) {
      const parsed = JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')) as { id?: unknown };
      installedId = parsed?.id;
    }
  } catch {
    installedId = undefined;
  }
  if (installedId !== id) {
    throw new Error(
      `Refusing to install "${id}" into ${targetDir}: the directory has other content and is not an earlier install of this App (no app.json with id "${id}").`,
    );
  }
}

async function bundleTypeScriptEntrypoint(
  appId: string,
  sourceDir: string,
  externalDeps: readonly string[],
): Promise<string> {
  let esbuild: typeof import('esbuild');
  try {
    esbuild = await import('esbuild');
  } catch {
    throw new Error(
      `App "${appId}" provides index.ts without index.mjs/index.js, and esbuild is not available to bundle it.`,
    );
  }
  const result = await esbuild.build({
    entryPoints: [join(sourceDir, 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['node:*', ...externalDeps],
    write: false,
  });
  const text = result.outputFiles?.[0]?.text;
  if (!text) {
    throw new Error(`Failed to bundle ${join(sourceDir, 'index.ts')}: esbuild produced empty output.`);
  }
  return text;
}

async function installFromVerifiedDirectory(
  sourceDir: string,
  recordedSource: AppPackageSource,
  appsDir: string,
  options: InstallAppPackageOptions,
): Promise<InstallAppPackageResult> {
  const resolvedSourceDir = resolve(sourceDir);
  const sourceStat = lstatIfExists(resolvedSourceDir);
  if (!sourceStat) {
    throw new Error(`App source directory does not exist: ${resolvedSourceDir}`);
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error(`Refusing to install from non-directory or symlink source: ${resolvedSourceDir}`);
  }

  // 1. Scan all source files upfront: rejects symlinks & special files before reading anything.
  const filesToCopy = collectRegularFiles(resolvedSourceDir);

  // 2. Statically validate `app.json` (apiVersion: 3) and optional `catalog.json` (ADR-0020).
  const manifest = loadAppManifestFromDir(resolvedSourceDir);
  if (BUILTIN_APP_ID_SET.has(manifest.id)) {
    throw new Error(`Refusing to install external app "${manifest.id}": it shadows a built-in system app.`);
  }
  if (options.expectedId !== undefined && manifest.id !== options.expectedId) {
    throw new Error(
      `Refusing to install app "${manifest.id}": expected app ID "${options.expectedId}".`,
    );
  }
  loadAppCatalogFromDir(resolvedSourceDir, manifest);

  // 3. Validate package.json (if present) and check entrypoint (`index.mjs`, `index.js`, or `index.ts`).
  const pkg = readPackageJsonIfRegular(resolvedSourceDir);
  const runtimeDeps = pkg?.dependencies;
  const runtimeDepNames = runtimeDeps ? Object.keys(runtimeDeps) : [];

  const hasMjs = filesToCopy.includes('index.mjs');
  const hasJs = filesToCopy.includes('index.js');
  const hasTs = filesToCopy.includes('index.ts');
  if (!hasMjs && !hasJs && !hasTs) {
    throw new Error(
      `App "${manifest.id}" in ${resolvedSourceDir} is missing an entrypoint (expected index.mjs, index.js, or index.ts).`,
    );
  }

  // 4. Verify target directory & lockfile safety BEFORE building or mutating disk.
  const resolvedAppsDir = resolve(appsDir);
  const targetDir = join(resolvedAppsDir, manifest.id);
  assertSafeTargetDir(manifest.id, targetDir, resolvedSourceDir);
  if (existsSync(resolvedAppsDir)) {
    readAppsLockfile(resolvedAppsDir);
  }

  // 5. Bundle `index.ts` statically in memory if neither `index.mjs` nor `index.js` exists.
  let bundledEntryCode: string | undefined;
  let bundledFromTypeScript = false;
  if (!hasMjs && !hasJs && hasTs) {
    if (options.allowSourceBuild === false) {
      throw new Error(
        `App "${manifest.id}" only provides index.ts; WebUI package installation accepts pre-built packages (index.mjs/index.js) only (ADR-0020). Install from CLI instead.`,
      );
    }
    bundledEntryCode = await bundleTypeScriptEntrypoint(manifest.id, resolvedSourceDir, runtimeDepNames);
    bundledFromTypeScript = true;
  }

  // 6. Stage into a hidden same-filesystem sibling directory, install dependencies, and swap atomically.
  const existingTarget = lstatIfExists(targetDir);
  let depsChanged = true;
  if (existingTarget) {
    try {
      const existingPkg = readPackageJsonIfRegular(targetDir);
      depsChanged = !dependenciesEqual(existingPkg?.dependencies, runtimeDeps);
    } catch {
      depsChanged = true;
    }
  }

  mkdirSync(resolvedAppsDir, { recursive: true });
  const swapId = randomBytes(4).toString('hex');
  const stagingDir = join(resolvedAppsDir, `.${manifest.id}.staging-${swapId}`);
  const backupDir = join(resolvedAppsDir, `.${manifest.id}.backup-${swapId}`);
  mkdirSync(stagingDir, { mode: 0o755 });

  const movedPreserved: string[] = [];
  let movedTargetToBackup = false;
  let swappedIntoPlace = false;
  let installedDependencies = false;
  let lockEntry!: AppLockEntry;

  try {
    for (const relPath of filesToCopy) {
      const destPath = join(stagingDir, relPath);
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(join(resolvedSourceDir, relPath), destPath);
    }
    if (bundledEntryCode !== undefined) {
      writeFileSync(join(stagingDir, 'index.mjs'), bundledEntryCode, 'utf8');
    }

    // 7. Install isolated runtime dependencies inside stagingDir before moving existing node_modules,
    // so a failed or interrupted npm install never leaves the previous installation's node_modules mutated.
    const needsNpmInstall =
      !options.skipNpmInstall
      && Boolean(runtimeDeps)
      && runtimeDepNames.length > 0
      && (depsChanged || !existingTarget || !dependenciesSatisfied(targetDir, runtimeDeps));
    if (needsNpmInstall) {
      const npmArgs = ['--prefix', stagingDir, 'install', '--omit=dev', '--ignore-scripts'];
      let res: CommandRunResult;
      if (options.runCommand) {
        res = options.runCommand(NPM_BIN, npmArgs, { cwd: stagingDir });
      } else {
        const npm = resolveNpmInvocation();
        res = defaultRunCommand(npm.command, [...npm.prefixArgs, ...npmArgs], { cwd: stagingDir }, options.stripEnvKeys);
      }
      assertCommandSucceeded(res, `npm --prefix ${stagingDir} install --omit=dev --ignore-scripts`);
      installedDependencies = true;
    }

    if (existingTarget) {
      for (const dirName of PRESERVED_DIRS) {
        if (dirName === 'node_modules' && installedDependencies) continue;
        const origPreserved = join(targetDir, dirName);
        if (!lstatIfExists(origPreserved)) continue;
        renameSync(origPreserved, join(stagingDir, dirName));
        movedPreserved.push(dirName);
      }
    }

    if (existingTarget) {
      renameSync(targetDir, backupDir);
      movedTargetToBackup = true;
    }
    renameSync(stagingDir, targetDir);
    swappedIntoPlace = true;

    // 8. Compute deterministic integrity digest and atomically update `.qiuyue-apps.lock.json` (mode 0600)
    // before removing `backupDir`, so any failure rolls back the swapped package cleanly.
    const integrity = computeAppIntegrity(targetDir);
    const installedAt = (options.now ?? (() => new Date().toISOString()))();
    lockEntry = {
      id: manifest.id,
      ...(manifest.name !== undefined ? { name: manifest.name } : {}),
      ...(manifest.version !== undefined ? { version: manifest.version } : {}),
      ...(manifest.category !== undefined ? { category: manifest.category } : {}),
      source: recordedSource,
      installedAt,
      integrity,
    };
    const lockfile = readAppsLockfile(resolvedAppsDir);
    lockfile.apps[manifest.id] = lockEntry;
    writeAppsLockfile(resolvedAppsDir, lockfile);
  } catch (error) {
    let stagedBack = !swappedIntoPlace;
    if (swappedIntoPlace && lstatIfExists(targetDir) && !lstatIfExists(stagingDir)) {
      try {
        renameSync(targetDir, stagingDir);
        stagedBack = true;
      } catch {
        stagedBack = false;
      }
    }
    if (stagedBack) {
      let targetAvailable = !movedTargetToBackup;
      if (movedTargetToBackup && lstatIfExists(backupDir) && !lstatIfExists(targetDir)) {
        try {
          renameSync(backupDir, targetDir);
          targetAvailable = true;
        } catch {
          targetAvailable = false;
        }
      }
      let allPreservedRestored = true;
      for (const dirName of movedPreserved) {
        const stagedPreserved = join(stagingDir, dirName);
        if (!lstatIfExists(stagedPreserved)) continue;
        const origPreserved = join(targetDir, dirName);
        if (targetAvailable && !lstatIfExists(origPreserved)) {
          try {
            renameSync(stagedPreserved, origPreserved);
          } catch {
            allPreservedRestored = false;
          }
        } else {
          allPreservedRestored = false;
        }
      }
      if (allPreservedRestored) {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup; preserve the original install error.
        }
      }
    }
    throw error;
  }

  if (movedTargetToBackup) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup after lockfile commit.
    }
  }

  return {
    id: manifest.id,
    targetDir,
    manifest,
    source: recordedSource,
    lockEntry,
    bundledFromTypeScript,
    installedDependencies,
  };
}

function validateTarEntries(entriesOutput: string, verboseOutput: string, archivePath: string, extractDir: string): void {
  const entries = entriesOutput
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(line => line.length > 0);
  if (entries.length === 0) {
    throw new Error(`Archive "${archivePath}" is empty.`);
  }
  for (const entry of entries) {
    if (entry.includes('\0') || entry.includes('\\')) {
      throw new Error(`Refusing archive "${archivePath}": unsafe path "${entry}".`);
    }
    if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`Refusing archive "${archivePath}": absolute path "${entry}" is not allowed.`);
    }
    const segments = entry.split('/');
    if (segments.some(seg => seg === '..')) {
      throw new Error(`Refusing archive "${archivePath}": path traversal entry "${entry}" is not allowed.`);
    }
    const resolved = resolve(extractDir, entry);
    const rel = relative(extractDir, resolved);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing archive "${archivePath}": entry "${entry}" escapes extraction directory.`);
    }
  }

  const verboseLines = verboseOutput
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(line => line.length > 0);
  if (verboseLines.length !== entries.length) {
    throw new Error(
      `Refusing archive "${archivePath}": inconsistent archive entry listing (${entries.length} paths vs ${verboseLines.length} metadata entries).`,
    );
  }
  for (const line of verboseLines) {
    const fileType = line[0];
    if (fileType === 'l' || fileType === 'h') {
      throw new Error(`Refusing archive "${archivePath}": symbolic or hard links are not allowed (${line}).`);
    }
    if (fileType !== '-' && fileType !== 'd') {
      throw new Error(`Refusing archive "${archivePath}": unsupported archive entry type "${fileType ?? ''}" (${line}).`);
    }
  }
}

function assertExtractedTreeSafe(rootDir: string, currentDir = rootDir, realRoot = realpathSync(rootDir)): void {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Extracted archive contains forbidden symbolic link: ${relative(rootDir, fullPath)}`);
    }
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new Error(`Extracted archive contains non-regular entry: ${relative(rootDir, fullPath)}`);
    }
    const realEntry = realpathSync(fullPath);
    if (!pathContains(realRoot, realEntry)) {
      throw new Error(`Extracted archive entry escapes extraction directory: ${relative(rootDir, fullPath)}`);
    }
    if (stat.isDirectory()) {
      assertExtractedTreeSafe(rootDir, fullPath, realRoot);
    }
  }
}

function locateExtractedPackageRoot(extractDir: string, archivePath: string): string {
  const rootManifest = lstatIfExists(join(extractDir, 'app.json'));
  if (rootManifest && !rootManifest.isSymbolicLink() && rootManifest.isFile()) {
    return extractDir;
  }
  const topEntries = readdirSync(extractDir, { withFileTypes: true })
    .filter(entry => !ARCHIVE_IGNORE_ENTRIES.has(entry.name));
  if (topEntries.length === 1 && topEntries[0]!.isDirectory()) {
    const candidate = join(extractDir, topEntries[0]!.name);
    const nestedManifest = lstatIfExists(join(candidate, 'app.json'));
    if (nestedManifest && !nestedManifest.isSymbolicLink() && nestedManifest.isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Archive "${archivePath}" does not contain a valid app.json at its root or inside a single top-level directory.`,
  );
}

async function installFromArchive(
  archivePath: string,
  appsDir: string,
  options: InstallAppPackageOptions,
): Promise<InstallAppPackageResult> {
  const runCommand = createCommandRunner(options);
  const tempDir = mkdtempSync(join(tmpdir(), 'qiuyue-app-archive-'));
  try {
    const listRes = runCommand('tar', ['-tzf', archivePath]);
    assertCommandSucceeded(listRes, `tar -tzf ${archivePath}`);

    const verboseRes = runCommand('tar', ['-tvzf', archivePath]);
    assertCommandSucceeded(verboseRes, `tar -tvzf ${archivePath}`);

    validateTarEntries(listRes.stdout, verboseRes.stdout, archivePath, tempDir);

    const extractRes = runCommand('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archivePath, '-C', tempDir]);
    assertCommandSucceeded(extractRes, `tar -xzf ${archivePath}`);

    assertExtractedTreeSafe(tempDir);
    const packageRoot = locateExtractedPackageRoot(tempDir, archivePath);

    return await installFromVerifiedDirectory(
      packageRoot,
      { kind: 'archive', ref: archivePath },
      appsDir,
      options,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function installFromGit(
  git: ParsedGitSource,
  appsDir: string,
  options: InstallAppPackageOptions,
): Promise<InstallAppPackageResult> {
  const runCommand = createCommandRunner(options);
  const tempDir = mkdtempSync(join(tmpdir(), 'qiuyue-app-git-'));
  const cloneDir = join(tempDir, 'repo');
  try {
    const args = ['clone', '--depth', '1', '--no-recurse-submodules'];
    if (git.branch) {
      args.push('--branch', git.branch);
    }
    args.push('--', git.cloneUrl, cloneDir);

    const cloneRes = runCommand('git', args, {
      cwd: tempDir,
      env: sanitizedChildEnv({ ...process.env, GIT_TERMINAL_PROMPT: '0' }, options.stripEnvKeys),
    });
    assertCommandSucceeded(cloneRes, `git clone ${git.cloneUrl}`);

    return await installFromVerifiedDirectory(
      cloneDir,
      { kind: 'git', ref: git.canonicalRef },
      appsDir,
      options,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

interface InstallAppScriptModule {
  installApp: (
    id: string,
    options?: {
      appsDir?: string;
      outputDir?: string;
      allowMissingCatalog?: boolean;
      skipNpmInstall?: boolean;
      now?: () => string;
      runNpm?: (args: string[], label: string) => void;
      validateStaged?: (stagedDir: string) => void | Promise<void>;
    },
  ) => Promise<{
    id: string;
    outputDir: string;
    targetDir: string;
    lockEntry: AppLockEntry;
    installedDependencies?: boolean;
  }>;
}

async function installFromBuiltinPackage(
  id: string,
  appsDir: string,
  repoRoot: string,
  options: InstallAppPackageOptions,
  fromCheckout = false,
): Promise<InstallAppPackageResult> {
  if (BUILTIN_APP_ID_SET.has(id)) {
    throw new Error(`Refusing to install external app "${id}": it shadows a built-in system app.`);
  }
  if (options.expectedId !== undefined && id !== options.expectedId) {
    throw new Error(`Refusing to install app "${id}": expected app ID "${options.expectedId}".`);
  }

  // A source directory named by path is built as it stands, never replaced by a prebuilt copy.
  const bundledDir = fromCheckout ? undefined : bundledAppsDirForRoot(repoRoot, options.bundledAppsDir);
  if (bundledDir) {
    const prebuiltDir = join(bundledDir, id);
    if (
      existsSync(join(prebuiltDir, 'app.json'))
      && (existsSync(join(prebuiltDir, 'index.mjs')) || existsSync(join(prebuiltDir, 'index.js')))
    ) {
      return installFromVerifiedDirectory(
        prebuiltDir,
        { kind: 'builtin-package', ref: id },
        appsDir,
        { ...options, expectedId: id },
      );
    }
  }

  if (options.allowSourceBuild === false) {
    throw new Error(
      `Pre-built package "${id}" is not available offline. Build/install from source via CLI ("npm run app:install -- ${id}") rather than inside the WebUI process (ADR-0020).`,
    );
  }

  const installerPath = join(repoRoot, 'scripts', 'install-app.mjs');
  const builderPath = join(repoRoot, 'packages', 'build.mjs');

  if (existsSync(installerPath) && existsSync(builderPath)) {
    const mod = (await import(pathToFileURL(installerPath).href)) as InstallAppScriptModule;
    let installedDependencies = false;
    const bridgedRunNpm = options.runCommand
      ? (args: string[], label: string) => {
          const res = options.runCommand!(NPM_BIN, args, { cwd: repoRoot });
          assertCommandSucceeded(res, label);
          if (args.includes('install') && args.includes('--omit=dev')) {
            installedDependencies = true;
          }
        }
      : undefined;

    const validateInstalledDir = (dir: string) => {
      const manifest = loadAppManifestFromDir(dir, id);
      const catalogRel = manifest.catalogFile ?? 'catalog.json';
      if (!options.allowMissingCatalog || lstatIfExists(join(dir, ...catalogRel.split('/')))) {
        loadAppCatalogFromDir(dir, manifest);
      }
      return manifest;
    };

    const installed = await mod.installApp(id, {
      appsDir,
      ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
      ...(options.allowMissingCatalog !== undefined ? { allowMissingCatalog: options.allowMissingCatalog } : {}),
      ...(options.skipNpmInstall !== undefined ? { skipNpmInstall: options.skipNpmInstall } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(bridgedRunNpm !== undefined ? { runNpm: bridgedRunNpm } : {}),
      validateStaged: stagedDir => {
        validateInstalledDir(stagedDir);
      },
    });

    const manifest = validateInstalledDir(installed.targetDir);

    return {
      id,
      targetDir: installed.targetDir,
      manifest,
      source: installed.lockEntry.source,
      lockEntry: installed.lockEntry,
      bundledFromTypeScript: true,
      installedDependencies: installed.installedDependencies ?? installedDependencies,
    };
  }

  // Fallback for custom repoRoot layouts (e.g. unit tests with lightweight synthetic packages/).
  return installFromVerifiedDirectory(
    join(repoRoot, 'packages', id),
    { kind: 'builtin-package', ref: id },
    appsDir,
    options,
  );
}

/**
 * Install an App package from a first-party package ID, local directory, `.tgz`/`.tar.gz` archive,
 * or git URL into `<appsDir>/<appId>/` and record its provenance & SHA-256 integrity in
 * `<appsDir>/.qiuyue-apps.lock.json`.
 */
export async function installAppPackage(
  source: string,
  options: InstallAppPackageOptions = {},
): Promise<InstallAppPackageResult> {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const appsDir = resolve(options.appsDir ?? join(repoRoot, 'apps'));
  const resolved = resolvePackageSource(source, repoRoot, options.bundledAppsDir);

  switch (resolved.kind) {
    case 'builtin-package':
      return installFromBuiltinPackage(resolved.id, appsDir, repoRoot, options, resolved.fromCheckout);
    case 'local':
      return installFromVerifiedDirectory(
        resolved.path,
        { kind: 'local', ref: resolved.ref },
        appsDir,
        options,
      );
    case 'archive':
      return installFromArchive(resolved.path, appsDir, options);
    case 'git':
      return installFromGit(resolved.git, appsDir, options);
  }
}

function findReferencedInstancesForApp(
  appId: string,
  configuredApps: Readonly<Record<string, unknown>>,
): string[] {
  const referenced: string[] = [];
  for (const [instanceId, rawEntry] of Object.entries(configuredApps)) {
    if (typeof rawEntry === 'boolean') {
      if (instanceId === appId) referenced.push(instanceId);
      continue;
    }
    if (!isPlainObject(rawEntry)) continue;
    const entryApp = typeof rawEntry.app === 'string' && rawEntry.app.trim() ? rawEntry.app.trim() : instanceId;
    if (entryApp === appId) {
      referenced.push(instanceId);
    }
  }
  return referenced.sort(compareCodeUnits);
}

/**
 * Safely uninstall `<appsDir>/<appId>/` and remove its entry from `.qiuyue-apps.lock.json`.
 *
 * Refuses to remove apps still referenced by any instance in `config.json` (including disabled ones) unless `force: true`.
 * NEVER deletes `data/apps/<instanceId>/` or SQLite history.
 */
export function removeAppPackage(
  appId: string,
  options: RemoveAppPackageOptions = {},
): RemoveAppPackageResult {
  if (!validAppId(appId)) {
    throw new Error(`Invalid app ID "${String(appId)}".`);
  }
  if (BUILTIN_APP_ID_SET.has(appId)) {
    throw new Error(`Cannot remove built-in system app "${appId}".`);
  }

  let parsedConfigApps: Record<string, unknown> | undefined;
  let configDerivedAppsDir: string | undefined;
  if (options.configPath !== undefined) {
    const resolvedConfigPath = resolve(options.configPath);
    const configStat = lstatIfExists(resolvedConfigPath);
    if (!configStat || configStat.isSymbolicLink() || !configStat.isFile()) {
      throw new Error(`Configuration file not found or not a regular file: ${resolvedConfigPath}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resolvedConfigPath, 'utf8'));
    } catch (error) {
      throw new Error(`Invalid JSON in ${resolvedConfigPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Configuration file must contain a JSON object: ${resolvedConfigPath}`);
    }
    if (isPlainObject(parsed.apps)) {
      parsedConfigApps = parsed.apps;
    }
    const rawAppsDir = typeof parsed.appsDirectory === 'string' && parsed.appsDirectory.trim()
      ? parsed.appsDirectory.trim()
      : 'apps';
    configDerivedAppsDir = resolve(dirname(resolvedConfigPath), rawAppsDir);
  }

  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const appsDir = resolve(options.appsDir ?? configDerivedAppsDir ?? join(repoRoot, 'apps'));
  const targetDir = join(appsDir, appId);

  const targetStat = lstatIfExists(targetDir);
  if (!targetStat) {
    throw new Error(`App "${appId}" is not installed in ${appsDir}.`);
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new Error(`Refusing to remove non-directory or symlink path: ${targetDir}`);
  }

  const manifestPath = join(targetDir, 'app.json');
  const manifestStat = lstatIfExists(manifestPath);
  if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(
      `Refusing to remove "${targetDir}": not an installed app (missing regular app.json).`,
    );
  }
  let manifestId: unknown;
  try {
    const parsedManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id?: unknown };
    manifestId = isPlainObject(parsedManifest) ? parsedManifest.id : undefined;
  } catch {
    manifestId = undefined;
  }
  if (manifestId !== appId) {
    throw new Error(
      `Refusing to remove "${targetDir}": app.json id "${String(manifestId)}" does not match "${appId}".`,
    );
  }

  const appsMap = options.configuredApps ?? parsedConfigApps;
  const activeInstances = appsMap ? findReferencedInstancesForApp(appId, appsMap) : [];
  if (activeInstances.length > 0 && !options.force) {
    throw new Error(
      `Refusing to remove app "${appId}": still referenced by instance(s) ${activeInstances.join(', ')} in config.json. Remove those entries from config.json first (even disabled instances must resolve an installed app at startup), or pass force: true.`,
    );
  }

  // Validate lockfile upfront if it exists before removing files.
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  const hasLockfile = lstatIfExists(lockPath) !== undefined;
  const lockfile = hasLockfile ? readAppsLockfile(appsDir) : { version: APPS_LOCKFILE_VERSION, apps: {} };

  rmSync(targetDir, { recursive: true, force: true });

  let removedLockEntry = false;
  if (Object.hasOwn(lockfile.apps, appId)) {
    delete lockfile.apps[appId];
    writeAppsLockfile(appsDir, lockfile);
    removedLockEntry = true;
  }

  return {
    id: appId,
    removedDir: targetDir,
    removedLockEntry,
    activeInstances,
  };
}

/**
 * Upgrade specific installed Apps or `'all'` installed Apps by re-installing from each App's
 * recorded source in `.qiuyue-apps.lock.json` (falling back to first-party `packages/<id>/`
 * for pre-lockfile installations).
 */
export async function upgradeAppPackages(
  targets: 'all' | string | readonly string[],
  options: UpgradeAppPackagesOptions = {},
): Promise<UpgradeAppPackagesResult> {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const appsDir = resolve(options.appsDir ?? join(repoRoot, 'apps'));
  const continueOnError = options.continueOnError ?? true;

  const isAll =
    targets === 'all'
    || (Array.isArray(targets) && targets.length === 1 && targets[0] === 'all');

  const requestedIds: string[] = [];
  if (isAll) {
    if (existsSync(appsDir)) {
      for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
        if (!SKIPPED_TOP_LEVEL_DIRS.has(entry.name) && validAppId(entry.name) && entry.isDirectory()) {
          requestedIds.push(entry.name);
        }
      }
      requestedIds.sort(compareCodeUnits);
    }
  } else {
    const rawList = typeof targets === 'string' ? [targets] : [...targets];
    const seen = new Set<string>();
    for (const id of rawList) {
      if (!validAppId(id)) {
        throw new Error(`Invalid app ID "${String(id)}".`);
      }
      if (!seen.has(id)) {
        seen.add(id);
        requestedIds.push(id);
      }
    }
  }

  const lockfile = existsSync(appsDir) ? readAppsLockfile(appsDir) : { version: APPS_LOCKFILE_VERSION, apps: {} };
  const upgraded: InstallAppPackageResult[] = [];
  const skipped: Array<{ readonly id: string; readonly reason: string }> = [];
  const failed: Array<{ readonly id: string; readonly error: string }> = [];

  for (const id of requestedIds) {
    const targetDir = join(appsDir, id);
    const targetStat = lstatIfExists(targetDir);
    if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      const error = `App "${id}" is not installed in ${appsDir}.`;
      failed.push({ id, error });
      if (!continueOnError) break;
      continue;
    }

    const lockEntry = lockfile.apps[id];
    const bundledDir = bundledAppsDirForRoot(repoRoot, options.bundledAppsDir);
    let upgradeSource: string | undefined;
    if (lockEntry) {
      upgradeSource = lockEntry.source.ref;
    } else if (
      (bundledDir && existsSync(join(bundledDir, id, 'app.json')))
      || existsSync(join(repoRoot, 'packages', id, 'app.json'))
    ) {
      upgradeSource = id;
    }

    if (!upgradeSource) {
      skipped.push({
        id,
        reason: `No source recorded in ${APPS_LOCKFILE_NAME} and no first-party package found at packages/${id}.`,
      });
      continue;
    }

    try {
      const perAppOutputDir =
        options.outputDir !== undefined
          ? (isAll || requestedIds.length > 1 ? join(options.outputDir, id) : options.outputDir)
          : undefined;
      const result = await installAppPackage(upgradeSource, {
        ...options,
        ...(perAppOutputDir !== undefined ? { outputDir: perAppOutputDir } : {}),
        appsDir,
        repoRoot,
        expectedId: id,
      });
      upgraded.push(result);
    } catch (error) {
      failed.push({
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!continueOnError) break;
    }
  }

  return { upgraded, skipped, failed };
}

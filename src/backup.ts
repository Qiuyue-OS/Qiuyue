import { createHash, randomBytes } from 'node:crypto';
import { createCredentialGuard, rejectOAuthPath, isSensitiveFilename, assertNotCredentialDocument, readOperatorText } from './credential-guard.js';
export { createCredentialGuard } from './credential-guard.js';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadAppManifestFromDir } from './app-manifest.js';
import { discoverExternalAppDirs } from './app-registry.js';
import { BUILTIN_APP_IDS } from './apps/index.js';
import { policyPath, resolveDrawingsDirectory, type Config } from './config.js';
import { checkSystemPrompt } from './prompts.js';
import { rejectCredentialHeaders } from './model-config.js';
import { assertNoOfflineOperation, databaseGuard, lockRestore, RESTORE_GUARD_SUFFIX, RESTORE_LOCK_SUFFIX } from './store/database-lock.js';
import { drawingCleanupPending, rebindRestoredDrawings } from './store/drawing-files.js';
import { pendingLegacyAppCleanup } from './store/legacy-cleanup.js';
import { assertIdleEndpoint } from './control-connection.js';
import { isNamedPipe, replaceFileAtomic, sameConfigPath, setPrivateMode, stripWindowsVerbatimPrefix } from './platform-io.js';
import { acquireDatabaseLeaseLock, assertLeaseLockFree, checkDatabaseDaemonLease, DATABASE_LEASE_SUFFIX, offlineReadPath, type Store } from './store.js';

export interface InstalledAppInventoryEntry {
  id: string;
  version?: string;
  category?: string;
}

export interface BackupAppsDataSummary {
  instances: string[];
  count: number;
  bytes: number;
}

export interface BackupManifestV1 {
  version: 1;
  /** Originating OS platform (`process.platform`) when recorded, used to disambiguate cross-OS paths. */
  platform?: NodeJS.Platform;
  createdAt: string;
  configFile: string;
  database: { file: string; bytes: number; method: 'vacuum-into' };
  files: string[];
  drawings: { count: number; bytes: number };
  excluded: string[];
}

export interface BackupManifest {
  version: 2;
  /** Originating OS platform (`process.platform`) when created, used to disambiguate cross-OS paths. */
  platform?: NodeJS.Platform;
  /** Required when files contains the independent policy slot. */
  policySha256?: string;
  createdAt: string;
  configFile: string;
  database: { file: string; bytes: number; method: 'vacuum-into' };
  files: string[];
  drawings: { count: number; bytes: number };
  appsData: BackupAppsDataSummary;
  installedApps: InstalledAppInventoryEntry[];
  excluded: string[];
}

export type AnyBackupManifest = BackupManifestV1 | BackupManifest;

export interface BackupResult {
  backupDir: string;
  manifest: BackupManifest;
  pruned: string[];
}

export interface BackupInspection {
  snapshotDir: string;
  version: 1 | 2;
  createdAt: string;
  manifest: AnyBackupManifest;
  databasePath: string;
  databaseBytes: number;
  integrityOk: true;
  files: string[];
  drawings: { count: number; bytes: number };
  appsData: BackupAppsDataSummary;
  installedApps: InstalledAppInventoryEntry[];
}

export interface RestoreOptions {
  expectedSocket?: string;
  dryRun?: boolean;
  preBackupDir?: string;
  now?: Date;
}

export interface RestorePlannedFile {
  source: string;
  target: string;
}

export interface RestorePlan {
  dryRun: true;
  snapshotDir: string;
  version: 1 | 2;
  createdAt: string;
  configPath: string;
  targetDatabase: string;
  targetSocket: string;
  targetDatabaseExists: boolean;
  targetConfigExists: boolean;
  targetAppsDirectory: string;
  files: RestorePlannedFile[];
  drawings: { targetDir: string; count: number; bytes: number };
  appsData: { targetDir: string; instances: string[]; count: number; bytes: number };
  installedApps: InstalledAppInventoryEntry[];
  missingApps: string[];
  warnings: string[];
  excluded: string[];
}

export interface RestoreResult {
  dryRun: false;
  restored: true;
  snapshotDir: string;
  version: 1 | 2;
  createdAt: string;
  configPath: string;
  targetDatabase: string;
  targetSocket: string;
  targetAppsDirectory: string;
  safetyBackupDir?: string;
  files: RestorePlannedFile[];
  drawings: { targetDir: string; count: number; bytes: number };
  appsData: { targetDir: string; instances: string[]; count: number; bytes: number };
  installedApps: InstalledAppInventoryEntry[];
  missingApps: string[];
  warnings: string[];
  excluded: string[];
  integrityOk: true;
}

const BACKUP_DIR_PATTERN = /^backup-\d{8}T\d{6}-\d{3}-[0-9a-f]{6}$/;
const BUILTIN_APP_ID_SET = new Set<string>(BUILTIN_APP_IDS);
const SQLITE_FILE_PATTERN = /\.(?:sqlite|sqlite3|db)$/i;
const SQLITE_SIDECAR_PATTERN = /\.(?:sqlite|sqlite3|db)-(?:wal|shm|journal)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatBackupStamp(now: Date): string {
  if (!Number.isFinite(now.getTime())) {
    throw new Error('Invalid backup timestamp.');
  }
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}-${iso.slice(20, 23)}`;
}

type SnapshotTree = 'drawings' | 'apps-data';

// Only <instance>/.staging contains drafts. Nested directories belong to the App.
function isAppStagingDirectory(tree: SnapshotTree, depth: number, name: string): boolean {
  return tree === 'apps-data' && depth === 1 && name === '.staging';
}

function isSqliteFile(name: string): boolean {
  return SQLITE_FILE_PATTERN.test(name);
}

function isPairedSqliteSidecar(dir: string, entry: string): boolean {
  if (!SQLITE_SIDECAR_PATTERN.test(entry)) return false;
  const base = join(dir, entry.replace(/-(?:wal|shm|journal)$/i, ''));
  return lstatIfExists(base)?.isFile() === true;
}

function isSafePathSegment(segment: string): boolean {
  return Boolean(
    segment
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('/')
    && !segment.includes('\\')
    && !segment.includes('\0'),
  );
}

function validateSafeRelativePath(filePath: string, label: string): string[] {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0') || filePath.includes('\\') || isAbsolute(filePath)) {
    throw new Error(`${label} must be a safe relative path without path traversal or absolute prefix.`);
  }
  const segments = filePath.split('/');
  if (segments.some(seg => !isSafePathSegment(seg))) {
    throw new Error(`${label} contains invalid path segments ("${filePath}").`);
  }
  return segments;
}

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const MANIFEST_PLATFORM_RE = /^[a-z0-9_-]{1,32}$/i;

export interface SnapshotPathNormalizationContext {
  hostPlatform?: NodeJS.Platform;
  originPlatform?: NodeJS.Platform;
  provenWindowsOrigin?: boolean;
  allowNamedPipe?: boolean;
  forbidOuterWhitespace?: boolean;
}

export interface NormalizedSnapshotPathEntry {
  label: string;
  raw: string;
  normalized: string;
}

function hasProvenWindowsSlot(manifest: AnyBackupManifest, raw: Record<string, unknown>): boolean {
  const checks: ReadonlyArray<readonly [string, string]> = [
    ['systemPolicyFile', 'system-policy/'],
    ['systemPromptFile', 'system-prompt/'],
    ['personaFile', 'persona/'],
  ];
  for (const [field, prefix] of checks) {
    const val = raw[field];
    if (typeof val !== 'string' || !val.includes('\\') || val.includes('/')) continue;
    const trimmed = val.trim();
    if (!trimmed || WINDOWS_DRIVE_PREFIX_RE.test(trimmed) || trimmed.startsWith('\\')) continue;
    const slot = manifest.files.find(file => file.startsWith(prefix));
    if (!slot) continue;
    const slotName = posix.basename(slot);
    // Since manifest.files forbids backslashes, a pure-backslash relative path whose
    // win32 basename matches slotName while its POSIX basename does not cannot originate on POSIX.
    if (posix.basename(trimmed) !== slotName && win32.basename(trimmed) === slotName) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and, when restoring a Windows-origin snapshot onto POSIX, normalize unambiguous
 * portable backslash relative paths (e.g. `prompts\policy.md`, `.\system-policy.md`,
 * `data\life.sqlite`) into canonical POSIX relative paths (`prompts/policy.md`).
 *
 * Preserves same-platform Windows paths (including verbatim/UNC/pipe/mixed separators) and
 * same-family POSIX paths (including legal literal-backslash filenames and directories)
 * without silent redirection; rejects cross-OS incompatible, alien absolute, or ambiguous paths.
 */
export function normalizePortableSnapshotPath(
  rawPath: string,
  label: string,
  context: SnapshotPathNormalizationContext = {},
): { value: string; normalized: boolean } {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error(`Invalid ${label} path.`);
  }
  if (context.forbidOuterWhitespace && rawPath.trim() !== rawPath) {
    throw new Error(`Invalid ${label} path.`);
  }
  const hostPlatform = context.hostPlatform ?? process.platform;
  const originPlatform = context.originPlatform;
  const trimmed = rawPath.trim();

  if (hostPlatform === 'win32') {
    if (originPlatform !== undefined && originPlatform !== 'win32') {
      if (trimmed.includes('\\')) {
        throw new Error(`${label} ("${rawPath}") contains literal backslashes from a POSIX snapshot and cannot be restored faithfully on Windows.`);
      }
      if (trimmed.startsWith('/')) {
        throw new Error(`${label} ("${rawPath}") uses an absolute POSIX path and cannot be restored portably on Windows.`);
      }
      if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
        throw new Error(`${label} ("${rawPath}") uses a Windows drive-prefixed path from a POSIX snapshot and cannot be restored safely on Windows.`);
      }
      return { value: trimmed, normalized: false };
    }
    if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed) && !win32.isAbsolute(trimmed)) {
      throw new Error(`${label} ("${rawPath}") uses a drive-relative Windows path and cannot be restored safely.`);
    }
    if (isNamedPipe(trimmed) && !context.allowNamedPipe) {
      throw new Error(`${label} ("${rawPath}") uses a Windows named pipe and cannot be used for ${label}.`);
    }
    return { value: trimmed, normalized: false };
  }

  // Host is POSIX (linux / darwin / etc.)
  if (originPlatform !== undefined && originPlatform !== 'win32') {
    if (isNamedPipe(trimmed)) {
      throw new Error(`${label} ("${rawPath}") uses a Windows named pipe and cannot be restored portably on this platform.`);
    }
    return { value: trimmed, normalized: false };
  }

  if (isNamedPipe(trimmed)) {
    throw new Error(`${label} ("${rawPath}") uses a Windows named pipe and cannot be restored portably on this platform.`);
  }
  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
    throw new Error(`${label} ("${rawPath}") uses a Windows drive path and cannot be restored portably.`);
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new Error(`${label} ("${rawPath}") uses a UNC or network path and cannot be restored portably.`);
  }
  if (trimmed.startsWith('\\')) {
    throw new Error(`${label} ("${rawPath}") uses a root-relative Windows path and cannot be restored portably.`);
  }
  if (!trimmed.includes('\\')) {
    return { value: trimmed, normalized: false };
  }
  if (trimmed.includes('/')) {
    throw new Error(`${label} ("${rawPath}") mixes "/" and "\\" path separators.`);
  }
  if (trimmed.endsWith('\\') || trimmed.includes('\\\\')) {
    throw new Error(`${label} ("${rawPath}") contains invalid backslash path segments.`);
  }
  if (originPlatform === undefined && !context.provenWindowsOrigin) {
    throw new Error(
      `${label} ("${rawPath}") contains backslashes without snapshot platform metadata; cannot determine whether it is a Windows relative path or a literal POSIX filename.`,
    );
  }
  const parts = trimmed.split('\\');
  let start = 0;
  while (start < parts.length && parts[start] === '.') start++;
  const segments = parts.slice(start);
  if (segments.length === 0 || segments.some(seg => !isSafePathSegment(seg))) {
    throw new Error(`${label} ("${rawPath}") contains unsafe or ambiguous relative path segments.`);
  }
  return { value: segments.join('/'), normalized: true };
}

function normalizeSnapshotConfigPaths(
  raw: Record<string, unknown>,
  configBytes: Buffer | undefined,
  manifest: AnyBackupManifest,
  hostPlatform: NodeJS.Platform = process.platform,
): {
  raw: Record<string, unknown>;
  configBytes: Buffer | undefined;
  normalizedPaths: NormalizedSnapshotPathEntry[];
} {
  const next: Record<string, unknown> = structuredClone(raw);
  const normalizedPaths: NormalizedSnapshotPathEntry[] = [];
  const originPlatform = manifest.platform;
  const provenWindowsOrigin = originPlatform === undefined && hasProvenWindowsSlot(manifest, raw);

  const normalizeField = (
    val: string,
    label: string,
    options?: { allowNamedPipe?: boolean; forbidOuterWhitespace?: boolean },
  ) => normalizePortableSnapshotPath(val, label, {
    hostPlatform,
    originPlatform,
    provenWindowsOrigin,
    ...options,
  });

  const normalizeTop = (
    key: string,
    label: string,
    options?: { allowNamedPipe?: boolean; forbidOuterWhitespace?: boolean; skipValue?: string },
  ) => {
    const val = next[key];
    if (typeof val !== 'string') return;
    if (options?.skipValue !== undefined && val.trim() === options.skipValue) return;
    if (!val.trim()) return;
    const res = normalizeField(val, label, options);
    if (res.normalized) {
      normalizedPaths.push({ label, raw: val.trim(), normalized: res.value });
      next[key] = res.value;
    }
  };

  normalizeTop('personaFile', 'personaFile');
  normalizeTop('systemPromptFile', 'systemPromptFile', { forbidOuterWhitespace: true });
  normalizeTop('systemPolicyFile', 'systemPolicyFile', { forbidOuterWhitespace: true });
  normalizeTop('database', 'database', { skipValue: ':memory:' });
  normalizeTop('socket', 'socket', { allowNamedPipe: true });
  normalizeTop('credentialsFile', 'credentialsFile');
  normalizeTop('appsDirectory', 'appsDirectory');
  normalizeTop('appsDataDirectory', 'appsDataDirectory');

  const apps = isPlainObject(next.apps) ? next.apps : undefined;
  for (const appId of ['gallery', 'drawing'] as const) {
    const entry = apps && isPlainObject(apps[appId]) ? apps[appId] : undefined;
    const settings = entry && isPlainObject(entry.settings) ? entry.settings : undefined;
    if (settings && typeof settings.dir === 'string' && settings.dir.trim()) {
      const res = normalizeField(settings.dir, `apps.${appId}.settings.dir`);
      if (res.normalized) {
        normalizedPaths.push({ label: `apps.${appId}.settings.dir`, raw: settings.dir.trim(), normalized: res.value });
        settings.dir = res.value;
      }
    }
  }
  const legacyDrawing = isPlainObject(next.drawing) ? next.drawing : undefined;
  if (legacyDrawing && typeof legacyDrawing.dir === 'string' && legacyDrawing.dir.trim()) {
    const res = normalizeField(legacyDrawing.dir, 'drawing.dir');
    if (res.normalized) {
      normalizedPaths.push({ label: 'drawing.dir', raw: legacyDrawing.dir.trim(), normalized: res.value });
      legacyDrawing.dir = res.value;
    }
  }

  return {
    raw: next,
    configBytes: normalizedPaths.length > 0 ? Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8') : configBytes,
    normalizedPaths,
  };
}

function hasConfigPath(paths: ReadonlySet<string>, candidate: string): boolean {
  for (const existing of paths) {
    if (sameConfigPath(existing, candidate)) return true;
  }
  return false;
}

function isSubPath(parent: string, child: string): boolean {
  const rel = relative(stripWindowsVerbatimPrefix(resolve(parent)), stripWindowsVerbatimPrefix(resolve(child)));
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

function isSameOrInside(parent: string, child: string): boolean {
  if (isSubPath(parent, child)) return true;
  try {
    if (existsSync(parent) && existsSync(child)) {
      return isSubPath(realpathSync(parent), realpathSync(child));
    }
  } catch { /* ignore */ }
  return false;
}

function ensurePrivateDir(dir: string, rootBoundary?: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  setPrivateMode(dir, 0o700);
  if (rootBoundary) {
    const boundary = resolve(rootBoundary);
    let cursor = resolve(dir);
    while (cursor !== boundary && isSubPath(boundary, cursor)) {
      setPrivateMode(cursor, 0o700);
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (existsSync(boundary)) setPrivateMode(boundary, 0o700);
  }
}

function ensurePrivateSubdir(dir: string, exclusiveBase: string): void {
  const resolvedDir = resolve(dir);
  const resolvedBase = resolve(exclusiveBase);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  let cursor = resolvedDir;
  while (cursor !== resolvedBase && isSubPath(resolvedBase, cursor)) {
    setPrivateMode(cursor, 0o700);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function resolveThroughDeepestExistingAncestor(targetPath: string): string {
  const resolved = resolve(targetPath);
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    let stat: Stats | undefined;
    try {
      stat = lstatIfExists(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        stat = undefined;
      } else {
        throw error;
      }
    }
    if (stat) break;
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    trailing.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    return trailing.length > 0 ? join(realpathSync(cursor), ...trailing) : realpathSync(cursor);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
      return resolved;
    }
    throw error;
  }
}

function lstatIfExists(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function assertAncestorsAreDirectories(targetPath: string, label: string): void {
  let cursor = dirname(resolve(targetPath));
  while (true) {
    let stat: Stats;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
        continue;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      let resolvedStat: Stats;
      try {
        resolvedStat = statSync(cursor);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new Error(`Expected directory ancestor for ${label}: ${cursor}`);
        }
        throw error;
      }
      if (!resolvedStat.isDirectory()) {
        throw new Error(`Expected directory ancestor for ${label}: ${cursor}`);
      }
    } else if (!stat.isDirectory()) {
      throw new Error(`Expected directory ancestor for ${label}: ${cursor}`);
    }
    break;
  }
}

function assertNoSymlinkBetween(baseDir: string, targetPath: string, label: string): void {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  if (!isSubPath(resolvedBase, resolvedTarget)) {
    throw new Error(`${label} escapes base directory ("${targetPath}").`);
  }
  if (existsSync(resolvedBase)) {
    const baseStat = lstatSync(resolvedBase);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new Error(`Refusing to traverse symbolic link or non-directory base: ${resolvedBase}`);
    }
  }
  const rel = relative(resolvedBase, resolvedTarget);
  if (!rel) return;
  const segments = rel.split(sep).filter(Boolean);
  let cursor = resolvedBase;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to traverse symbolic link for ${label}: ${cursor}`);
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`Expected directory along path for ${label}: ${cursor}`);
    }
  }
}

function resolveTargetInsideBase(configBase: string, rawPath: string, label: string, allowBaseItself = false): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error(`Invalid ${label} path.`);
  }
  const resolvedBase = resolve(configBase);
  const target = resolve(resolvedBase, rawPath.trim());
  if (!isSubPath(resolvedBase, target) || (!allowBaseItself && sameConfigPath(target, resolvedBase))) {
    throw new Error(`${label} ("${rawPath}") escapes target directory "${resolvedBase}".`);
  }
  return target;
}

function vacuumSqliteFile(src: string, dest: string, offline = false): void {
  // Closing the last writable connection can checkpoint and unlink sidecars
  // before the safety snapshot and interruption markers are durable.
  const db = new DatabaseSync(offline ? offlineReadPath(src) : src, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('VACUUM INTO ?').run(dest);
  } finally {
    db.close();
  }
  setPrivateMode(dest, 0o600);
}

function verifySqliteIntegrity(dbPath: string, label: string, requireNonEmpty = false): void {
  const stat = lstatSync(dbPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} must be a regular file: ${dbPath}`);
  }
  if (requireNonEmpty && stat.size === 0) {
    throw new Error(`${label} is empty and cannot be verified: ${dbPath}`);
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(offlineReadPath(dbPath), { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check?: unknown }[];
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
      const detail = rows.map(row => String(row.integrity_check ?? '')).filter(Boolean).join('; ');
      throw new Error(`${label} failed SQLite integrity check${detail ? `: ${detail}` : ''}.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('failed SQLite integrity check')) {
      throw error;
    }
    throw new Error(
      `${label} failed SQLite integrity check: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    db?.close();
  }
}

function copyDrawingsRecursive(
  srcDir: string,
  destDir: string,
  isCredential: (path: string) => boolean,
  options: { strict?: boolean; label?: string } = {},
): { count: number; bytes: number } {
  const strict = Boolean(options.strict);
  const label = options.label ?? 'drawings directory';
  const rootStat = lstatIfExists(srcDir);
  if (!rootStat) return { count: 0, bytes: 0 };
  // lstat: a link is not a directory. Skipping it would publish a snapshot without these files.
  if (!rootStat.isDirectory()) throw new Error(`Refusing to back up symbolic link or non-directory ${label}: ${srcDir}`);
  let count = 0;
  let bytes = 0;
  const walk = (currentSrc: string, currentDest: string) => {
    for (const entry of readdirSync(currentSrc).sort()) {
      if (!isSafePathSegment(entry)) {
        if (strict) throw new Error(`Refusing to back up unsafe path segment in ${label}: ${entry}`);
        continue;
      }
      const from = join(currentSrc, entry);
      if (isCredential(from)) continue;
      let stat: Stats;
      try {
        stat = lstatSync(from);
      } catch (error) {
        if (!strict && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink()) {
        if (strict) throw new Error(`Refusing to back up symbolic link in ${label}: ${from}`);
        continue;
      }
      const to = join(currentDest, entry);
      if (stat.isDirectory()) {
        walk(from, to);
      } else if (stat.isFile()) {
        ensurePrivateDir(currentDest, destDir);
        copyFileSync(from, to);
        setPrivateMode(to, 0o600);
        count++;
        bytes += stat.size;
      } else if (strict) {
        throw new Error(`Refusing to back up non-regular entry in ${label}: ${from}`);
      }
    }
  };
  walk(srcDir, destDir);
  return { count, bytes };
}

function copyAppsDataRecursive(
  srcDir: string,
  destDir: string,
  isCredential: (path: string) => boolean,
  options: { includeRootFiles?: boolean; rootFilesDestDir?: string; strict?: boolean; label?: string } = {},
): BackupAppsDataSummary {
  const strict = Boolean(options.strict);
  const label = options.label ?? 'appsDataDirectory';
  const rootStat = lstatIfExists(srcDir);
  if (!rootStat) return { instances: [], count: 0, bytes: 0 };
  // lstat: a link is not a directory. Skipping it would publish a snapshot without these files.
  if (!rootStat.isDirectory()) throw new Error(`Refusing to back up symbolic link or non-directory ${label}: ${srcDir}`);

  const instances: string[] = [];
  let totalCount = 0;
  let totalBytes = 0;

  const copyEntryFile = (entry: string, from: string, statSize: number, currentDest: string, baseDest = destDir, countInSummary = true) => {
    const to = join(currentDest, entry);
    ensurePrivateDir(currentDest, baseDest);
    let writtenBytes = statSize;
    if (isSqliteFile(entry)) {
      vacuumSqliteFile(from, to, strict);
      writtenBytes = statSync(to).size;
    } else {
      copyFileSync(from, to);
      setPrivateMode(to, 0o600);
    }
    if (countInSummary) {
      totalBytes += writtenBytes;
      totalCount++;
    }
  };

  for (const instanceName of readdirSync(srcDir).sort()) {
    if (!isSafePathSegment(instanceName)) {
      if (strict) throw new Error(`Refusing to back up unsafe path segment in ${label}: ${instanceName}`);
      continue;
    }
    const instanceSrc = join(srcDir, instanceName);
    if (isCredential(instanceSrc)) continue;
    let instanceStat: Stats;
    try {
      instanceStat = lstatSync(instanceSrc);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (!strict || isPairedSqliteSidecar(srcDir, instanceName))) {
        continue;
      }
      throw error;
    }
    if (instanceStat.isSymbolicLink()) {
      if (strict) throw new Error(`Refusing to back up symbolic link in ${label}: ${instanceSrc}`);
      continue;
    }
    if (instanceStat.isFile()) {
      if (!options.includeRootFiles) continue;
      if (isPairedSqliteSidecar(srcDir, instanceName)) continue;
      const rootDest = options.rootFilesDestDir ?? destDir;
      copyEntryFile(instanceName, instanceSrc, instanceStat.size, rootDest, rootDest, options.rootFilesDestDir === undefined);
      continue;
    }
    if (!instanceStat.isDirectory()) {
      if (strict) throw new Error(`Refusing to back up non-regular entry in ${label}: ${instanceSrc}`);
      continue;
    }
    let instanceCount = 0;
    const walk = (currentSrc: string, currentDest: string, depth: number) => {
      for (const entry of readdirSync(currentSrc).sort()) {
        if (!isSafePathSegment(entry)) {
          if (strict) throw new Error(`Refusing to back up unsafe path segment in ${label}: ${entry}`);
          continue;
        }
        const from = join(currentSrc, entry);
        if (isCredential(from)) continue;
        let stat: Stats;
        try {
          stat = lstatSync(from);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (!strict || isPairedSqliteSidecar(currentSrc, entry))) {
            continue;
          }
          throw error;
        }
        if (stat.isSymbolicLink()) {
          if (strict) throw new Error(`Refusing to back up symbolic link in ${label}: ${from}`);
          continue;
        }
        const to = join(currentDest, entry);
        if (stat.isDirectory()) {
          if (isAppStagingDirectory('apps-data', depth, entry)) continue;
          walk(from, to, depth + 1);
        } else if (stat.isFile()) {
          if (isPairedSqliteSidecar(currentSrc, entry)) continue;
          copyEntryFile(entry, from, stat.size, currentDest);
          instanceCount++;
        } else if (strict) {
          throw new Error(`Refusing to back up non-regular entry in ${label}: ${from}`);
        }
      }
    };

    walk(instanceSrc, join(destDir, instanceName), 1);
    if (instanceCount > 0) {
      instances.push(instanceName);
    }
  }

  return { instances, count: totalCount, bytes: totalBytes };
}

/** Statically scan external `appsDirectory` (`app.json` only, never executing external app code per ADR-0020). */
function scanInstalledApps(appsDir: string): InstalledAppInventoryEntry[] {
  // The inventory only reads app.json, so a linked appsDirectory is followed as the App loader follows it.
  if (!statSync(appsDir, { throwIfNoEntry: false })?.isDirectory()) return [];

  const installed: InstalledAppInventoryEntry[] = [];
  for (const appId of discoverExternalAppDirs(appsDir)) {
    if (BUILTIN_APP_ID_SET.has(appId)) continue;
    const appDir = join(appsDir, appId);
    let dirStat;
    try {
      dirStat = lstatSync(appDir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    try {
      const manifest = loadAppManifestFromDir(appDir, appId);
      installed.push({
        id: manifest.id,
        ...(manifest.version !== undefined ? { version: manifest.version } : {}),
        ...(manifest.category !== undefined ? { category: manifest.category } : {}),
      });
    } catch {
      // Malformed or incomplete app.json is skipped cleanly without failing backup/restore.
    }
  }
  return installed;
}

function copySafeFile(src: string, dest: string, isCredential: (path: string) => boolean): boolean {
  if (!existsSync(src) || isCredential(src)) return false;
  const stat = lstatSync(src);
  if (stat.isSymbolicLink()) throw new Error('Cannot back up an operator document via a symbolic link.');
  if (!stat.isFile()) return false;
  const bytes = readFileSync(src);
  assertNotCredentialDocument(bytes.toString('utf8'));
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, bytes, { mode: 0o600 });
  setPrivateMode(dest, 0o600);
  return true;
}

function policyDigest(file: string): string {
  const bytes = readFileSync(file);
  if (!bytes.toString('utf8').trim()) throw new Error('The system policy file is empty.');
  return createHash('sha256').update(bytes).digest('hex');
}

/** Both references are required, including a policy shadowed by a full template. */
function backupPromptFiles(
  raw: Record<string, unknown>, configPath: string, destination: string, files: string[],
  isCredential: (path: string) => boolean, backedUpPaths?: Set<string>,
): string | undefined {
  const base = dirname(configPath);
  const policy = policyPath(configPath, raw);
  const copy = (file: string, field: string, slot: string) => {
    const src = resolveTargetInsideBase(base, file, field);
    assertNoSymlinkBetween(base, src, field);
    const name = basename(src);
    const dest = join(destination, slot, name);
    if (!isSafePathSegment(name) || !copySafeFile(src, dest, isCredential)) {
      throw new Error(`Cannot safely back up ${field}. Check the file and its credential separation.`);
    }
    setPrivateMode(dirname(dest), 0o700);
    files.push(`${slot}/${name}`);
    backedUpPaths?.add(src);
    return dest;
  };
  if (typeof raw.systemPromptFile === 'string') {
    checkSystemPrompt(readOperatorText(copy(raw.systemPromptFile, 'systemPromptFile', 'system-prompt')));
  }
  if (policy) return policyDigest(copy(policy, 'systemPolicyFile', 'system-policy'));
}

function syncStagedFile(path: string): void {
  // Windows requires write access for fsync. Keep the staged contents intact.
  const fd = openSync(path, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function copyFileAtomicPrivate(src: string | Buffer, dest: string, validate?: (staged: string) => void): void {
  const dir = dirname(dest);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(dest)}.restore-${randomBytes(4).toString('hex')}.tmp`);
  try {
    if (typeof src === 'string') copyFileSync(src, temp);
    else writeFileSync(temp, src, { mode: 0o600 });
    setPrivateMode(temp, 0o600);
    validate?.(temp);
    syncStagedFile(temp);
    replaceFileAtomic(temp, dest);
    setPrivateMode(dest, 0o600);
  } finally {
    rmSync(temp, { force: true });
  }
}

const sidecars = ['-wal', '-shm', '-journal'];
function removeSqliteSidecars(dbPath: string): void {
  for (const suffix of sidecars) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function unchangedFile(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  return before?.dev === after?.dev && before?.ino === after?.ino && before?.ctimeNs === after?.ctimeNs
    && before?.size === after?.size && before?.mtimeNs === after?.mtimeNs;
}

function fileDigest(file: string) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) return hash.digest('hex');
      hash.update(buffer.subarray(0, n));
    }
  } finally { closeSync(fd); }
}

// Verify the published tree, including removal of old files on empty restores.
// Stream App data: an individual file may exceed the maximum Buffer size.
function verifyRestoredTree(
  src: string, dest: string, expected: { count: number; bytes: number }, isCredential: (path: string) => boolean,
) {
  let count = 0, bytes = 0;
  function walk(dir: string) {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (isCredential(file)) continue;
      const stat = lstatSync(file);
      if (stat.isDirectory()) walk(file);
      else {
        const original = join(src, relative(dest, file));
        if (!stat.isFile() || !lstatSync(original).isFile() || fileDigest(file) !== fileDigest(original)) {
          throw new Error(`Restored file failed verification: ${file}`);
        }
        count++;
        bytes += stat.size;
      }
    }
  }
  if (lstatIfExists(dest)) walk(dest);
  if (count !== expected.count || bytes !== expected.bytes) throw new Error(`Restored tree failed verification: ${dest}`);
}

function checkSnapshotConfig(raw: Record<string, unknown>) {
  for (const section of [raw, raw.review, raw.compaction]) {
    if (isPlainObject(section) && isPlainObject(section.model)) rejectCredentialHeaders(section.model.headers);
  }
  const prompt = raw.systemPromptFile;
  if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim() || prompt.trim() !== prompt || prompt.includes('\0'))) {
    throw new Error('Invalid systemPromptFile path.');
  }
  if (typeof raw.credentialsFile === 'string') rejectOAuthPath(raw.credentialsFile);
  if (raw.credentialsFile !== undefined && (typeof raw.credentialsFile !== 'string' || !raw.credentialsFile.trim())) {
    throw new Error('Cannot determine credentialsFile for this snapshot.');
  }
}

/** Check a validated instance ID before another App takes over its storage. */
export function hasAppInstanceState(db: DatabaseSync, instanceId: string, dataDirectory: string): boolean {
  // GLOB treats underscores in instance IDs literally. Start at depth 1 to skip only root drafts.
  return !!db.prepare('SELECT 1 FROM settings WHERE key GLOB ? LIMIT 1').get(`app:${instanceId}:*`)
    || hasTreeEntry(dataDirectory, 'apps-data', (_, stat) => stat.isDirectory() || stat.isFile(), 1);
}

/** App storage is opaque. Only an instance that has run its cleanup can vouch for its state. */
export function hasUncleanedAppState(
  db: DatabaseSync,
  appsDataDirs: readonly string[],
  cleanedInstances: ReadonlySet<string> = new Set(),
): boolean {
  for (const { key } of db.prepare("SELECT key FROM settings WHERE key LIKE 'app:%'").iterate()) {
    const instanceId = /^app:([^:]+):/.exec(String(key))?.[1];
    if (!instanceId || !cleanedInstances.has(instanceId)) return true;
  }
  return appsDataDirs.some(dir => hasTreeEntry(dir, 'apps-data', (path, stat, depth) => {
    if (!stat.isDirectory()) return stat.isFile();
    return depth > 0 || !cleanedInstances.has(basename(path));
  }));
}

function assertAppForgetCleanup(source: DatabaseSync | string, appsDataDirs: readonly string[], offline = false): void {
  if (typeof source === 'string' && !lstatIfExists(source)) return;
  const db = typeof source === 'string' ? new DatabaseSync(offline ? offlineReadPath(source) : source, { readOnly: true }) : source;
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='settings'").get()) return;
    if (drawingCleanupPending(db)) throw new Error('Cannot create a backup while drawing forget cleanup is pending. Check the configured directory and file permissions.');
    if (pendingLegacyAppCleanup(db) !== undefined && hasUncleanedAppState(db, appsDataDirs)) {
      throw new Error(
        'Cannot create a backup while memory forget cleanup for App data is pending. '
        + 'Start the daemon with the affected App instances enabled to clear forgotten records. '
        + 'Stop it again before retrying a restore.',
      );
    }
  } finally {
    if (typeof source === 'string') db.close();
  }
}

/**
 * Create an online-safe hot Life Snapshot (v2) using SQLite `VACUUM INTO`, plus config.json,
 * personaFile, optional systemPromptFile and systemPolicyFile, drawings/, appsDataDirectory (`apps-data/` with
 * WAL-safe `VACUUM INTO` for `.sqlite`/`.db` files), and static `installedApps` inventory.
 * Strictly excludes credentialsFile and sensitive secret files.
 */
export function createBackup(
  configPath: string,
  config: Config,
  destDir?: string,
  keepCount?: number,
  store?: Store,
): BackupResult {
  if (keepCount !== undefined && (!Number.isSafeInteger(keepCount) || keepCount < 1)) {
    throw new Error('keepCount must be a positive integer.');
  }
  const resolvedConfigPath = resolve(configPath);
  const configBase = dirname(resolvedConfigPath);
  const dbSource = config.database === ':memory:' ? ':memory:' : resolve(configBase, config.database);
  using guard = databaseGuard(dbSource);
  const drawingsDir = resolveDrawingsDirectory(config, configBase);
  const appsDataDir = resolve(configBase, config.appsDataDirectory);
  const appsDir = resolve(configBase, config.appsDirectory);
  const rootDir = resolve(destDir ?? join(configBase, 'data', 'backups'));
  if (isSameOrInside(drawingsDir, rootDir)) {
    throw new Error('Backup destination directory must not be inside drawing.dir.');
  }
  if (isSameOrInside(appsDataDir, rootDir)) {
    throw new Error('Backup destination directory must not be inside appsDataDirectory.');
  }
  if (existsSync(rootDir) && lstatSync(rootDir).isSymbolicLink()) {
    throw new Error(`Backup destination directory must not be a symbolic link: ${rootDir}`);
  }
  // A running daemon may still hold the old configuration after an operator edit.
  // Guard both credential paths, and copy exactly the bytes we checked.
  if (!lstatSync(resolvedConfigPath).isFile()) throw new Error('Backup requires a regular configuration file.');
  const configText = readFileSync(resolvedConfigPath, 'utf8');
  let rawConfig: Record<string, unknown>;
  try {
    const parsed = JSON.parse(configText);
    if (!isPlainObject(parsed)) throw new Error();
    rawConfig = parsed;
  } catch { throw new Error('Cannot back up invalid configuration. Repair config.json first.'); }
  checkSnapshotConfig(rawConfig);
  const isCredential = createCredentialGuard([
    resolve(configBase, config.credentialsFile),
    resolve(configBase, typeof rawConfig.credentialsFile === 'string' ? rawConfig.credentialsFile : 'credentials.json'),
  ]);
  if (isCredential(resolvedConfigPath) || isCredential(config.database)) {
    throw new Error('Cannot back up a configuration or database that overlaps a credential file.');
  }
  if (!store && (dbSource === ':memory:' || !existsSync(dbSource))) {
    throw new Error(`Database file does not exist: ${config.database}`);
  }
  assertAppForgetCleanup(store?.db ?? dbSource, [appsDataDir]);
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });

  const now = new Date();
  const folderName = `backup-${formatBackupStamp(now)}-${randomBytes(3).toString('hex')}`;
  const backupDir = join(rootDir, folderName);
  ensurePrivateDir(backupDir);

  try {
    const dbDest = join(backupDir, 'life.sqlite');
    if (store) {
      store.db.prepare('VACUUM INTO ?').run(dbDest);
      setPrivateMode(dbDest, 0o600);
    } else {
      vacuumSqliteFile(dbSource, dbDest);
    }
    const dbBytes = statSync(dbDest).size;

    const files = ['config.json'];
    writeFileSync(join(backupDir, 'config.json'), configText, { mode: 0o600 });

    if (typeof rawConfig.personaFile === 'string' && rawConfig.personaFile.trim()) {
      const personaSrc = resolve(configBase, rawConfig.personaFile);
      const personaName = basename(personaSrc);
      const relDest = `persona/${personaName}`;
      if (copySafeFile(personaSrc, join(backupDir, 'persona', personaName), isCredential)) {
        setPrivateMode(join(backupDir, 'persona'), 0o700);
        files.push(relDest);
      }
    }

    const policySha256 = backupPromptFiles(rawConfig, resolvedConfigPath, backupDir, files, isCredential);
    const drawings = copyDrawingsRecursive(drawingsDir, join(backupDir, 'drawings'), isCredential);
    const appsData = copyAppsDataRecursive(appsDataDir, join(backupDir, 'apps-data'), isCredential);
    // Direct callers may have no daemon lease. Check the captured state as well
    // in case a forget committed between preflight and VACUUM INTO.
    assertAppForgetCleanup(dbDest, [join(backupDir, 'apps-data')]);
    assertAppForgetCleanup(store?.db ?? dbSource, [appsDataDir]);
    if (readFileSync(resolvedConfigPath, 'utf8') !== configText) {
      throw new Error('Configuration changed during backup. Retry with the current configuration.');
    }
    const installedApps = scanInstalledApps(appsDir);

    const manifest: BackupManifest = {
      version: 2,
      platform: process.platform,
      createdAt: now.toISOString(),
      configFile: basename(resolvedConfigPath),
      ...(policySha256 ? { policySha256 } : {}),
      database: { file: 'life.sqlite', bytes: dbBytes, method: 'vacuum-into' },
      files,
      drawings,
      appsData,
      installedApps,
      excluded: ['credentialsFile'],
    };
    const manifestPath = join(backupDir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    setPrivateMode(manifestPath, 0o600);

    const pruned: string[] = [];
    if (keepCount !== undefined) {
      const existing = readdirSync(rootDir)
        .filter(name => BACKUP_DIR_PATTERN.test(name) && existsSync(join(rootDir, name, 'manifest.json')))
        .sort();
      while (existing.length > keepCount) {
        const oldest = existing.shift()!;
        if (oldest === folderName) break;
        rmSync(join(rootDir, oldest), { recursive: true, force: true });
        pruned.push(oldest);
      }
    }

    return { backupDir, manifest, pruned };
  } catch (error) {
    rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseManifest(raw: unknown): AnyBackupManifest {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid snapshot manifest.json: expected a JSON object.');
  }
  const version = raw.version;
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported snapshot manifest version: ${String(version)} (expected 1 or 2).`);
  }
  let platform: NodeJS.Platform | undefined;
  if (raw.platform !== undefined) {
    if (typeof raw.platform !== 'string' || !MANIFEST_PLATFORM_RE.test(raw.platform)) {
      throw new Error('Invalid snapshot manifest.json: platform must be a valid platform identifier.');
    }
    platform = raw.platform as NodeJS.Platform;
  }
  if (typeof raw.createdAt !== 'string' || !raw.createdAt.trim()) {
    throw new Error('Invalid snapshot manifest.json: createdAt must be a non-empty string.');
  }
  if (typeof raw.configFile !== 'string' || !isSafePathSegment(raw.configFile)) {
    throw new Error('Invalid snapshot manifest.json: configFile must be a safe filename.');
  }
  if (!isPlainObject(raw.database)) {
    throw new Error('Invalid snapshot manifest.json: database must be an object.');
  }
  if (typeof raw.database.file !== 'string' || !isSafePathSegment(raw.database.file)) {
    throw new Error('Invalid snapshot manifest.json: database.file must be a safe filename.');
  }
  if (isSensitiveFilename(raw.database.file)) {
    throw new Error('Invalid snapshot manifest.json: database.file cannot be a credential filename.');
  }
  if (!isNonNegInt(raw.database.bytes) || raw.database.method !== 'vacuum-into') {
    throw new Error('Invalid snapshot manifest.json: database metadata is invalid.');
  }
  if (!Array.isArray(raw.files) || raw.files.some(item => typeof item !== 'string')) {
    throw new Error('Invalid snapshot manifest.json: files must be an array of relative file paths.');
  }
  const files = raw.files as string[];
  const seenSlots = new Set<string>();
  for (const rel of files) {
    const segments = validateSafeRelativePath(rel, 'manifest.files entry');
    const slot = segments.length === 1 && segments[0] === 'config.json'
      ? 'config'
      : segments.length === 2 && ['persona', 'system-prompt', 'system-policy'].includes(segments[0]!)
        ? segments[0]
        : undefined;
    if (!slot) {
      throw new Error(`Unsupported or unsafe entry in manifest.files: "${rel}".`);
    }
    if (seenSlots.has(slot)) {
      throw new Error(`Duplicate ${slot} entry in manifest.files: "${rel}".`);
    }
    seenSlots.add(slot);
    if (isSensitiveFilename(segments[segments.length - 1]!)) {
      throw new Error(`Snapshot manifest.files must not contain credential file "${rel}".`);
    }
  }

  if (!isPlainObject(raw.drawings) || !isNonNegInt(raw.drawings.count) || !isNonNegInt(raw.drawings.bytes)) {
    throw new Error('Invalid snapshot manifest.json: drawings summary is invalid.');
  }
  if (!Array.isArray(raw.excluded) || raw.excluded.some(item => typeof item !== 'string')) {
    throw new Error('Invalid snapshot manifest.json: excluded must be an array of strings.');
  }

  if (seenSlots.has('system-policy') || raw.policySha256 !== undefined) {
    if (version !== 2 || !seenSlots.has('system-policy') || typeof raw.policySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.policySha256)) {
      throw new Error('Invalid system policy integrity metadata in snapshot manifest.');
    }
  }

  if (version === 1) {
    return {
      version: 1,
      ...(platform !== undefined ? { platform } : {}),
      createdAt: raw.createdAt,
      configFile: raw.configFile,
      database: { file: raw.database.file, bytes: raw.database.bytes, method: 'vacuum-into' },
      files: [...files],
      drawings: { count: raw.drawings.count, bytes: raw.drawings.bytes },
      excluded: [...(raw.excluded as string[])],
    };
  }

  if (
    !isPlainObject(raw.appsData)
    || !Array.isArray(raw.appsData.instances)
    || raw.appsData.instances.some(item => typeof item !== 'string' || !isSafePathSegment(item))
    || !isNonNegInt(raw.appsData.count)
    || !isNonNegInt(raw.appsData.bytes)
  ) {
    throw new Error('Invalid snapshot manifest.json: appsData summary is invalid.');
  }
  if (!Array.isArray(raw.installedApps)) {
    throw new Error('Invalid snapshot manifest.json: installedApps must be an array.');
  }
  const installedApps: InstalledAppInventoryEntry[] = [];
  for (const item of raw.installedApps) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !isSafePathSegment(item.id)) {
      throw new Error('Invalid snapshot manifest.json: installedApps entries must have a valid string id.');
    }
    if (item.version !== undefined && typeof item.version !== 'string') {
      throw new Error(`Invalid snapshot manifest.json: installedApps["${item.id}"].version must be a string.`);
    }
    if (item.category !== undefined && typeof item.category !== 'string') {
      throw new Error(`Invalid snapshot manifest.json: installedApps["${item.id}"].category must be a string.`);
    }
    installedApps.push({
      id: item.id,
      ...(item.version !== undefined ? { version: item.version } : {}),
      ...(item.category !== undefined ? { category: item.category } : {}),
    });
  }

  return {
    version: 2,
    ...(platform !== undefined ? { platform } : {}),
    ...(typeof raw.policySha256 === 'string' ? { policySha256: raw.policySha256 } : {}),
    createdAt: raw.createdAt,
    configFile: raw.configFile,
    database: { file: raw.database.file, bytes: raw.database.bytes, method: 'vacuum-into' },
    files: [...files],
    drawings: { count: raw.drawings.count, bytes: raw.drawings.bytes },
    appsData: {
      instances: [...(raw.appsData.instances as string[])],
      count: raw.appsData.count,
      bytes: raw.appsData.bytes,
    },
    installedApps,
    excluded: [...(raw.excluded as string[])],
  };
}

function parseSnapshotConfig(bytes: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Invalid JSON in snapshot config.json.');
  }
  if (!isPlainObject(parsed)) throw new Error('Snapshot config.json must contain a JSON object.');
  checkSnapshotConfig(parsed);
  return parsed;
}

function validateSnapshotPrompts(resolvedSnapshotDir: string, manifest: AnyBackupManifest, raw: Record<string, unknown>) {
  const template = manifest.files.find(file => file.startsWith('system-prompt/'));
  const ref = raw.systemPromptFile;
  if (typeof ref === 'string') {
    if (!isAbsolute(ref)) resolveTargetInsideBase(resolvedSnapshotDir, ref, 'systemPromptFile');
    if (!template) throw new Error('Snapshot is missing systemPromptFile. Create a new snapshot with the full template.');
    if (basename(ref) !== basename(template)) throw new Error('Snapshot template does not match systemPromptFile.');
    // Compare the portable references without opening any paths from the source machine.
    for (const other of [raw.systemPolicyFile, raw.credentialsFile ?? 'credentials.json']) {
      if (typeof other === 'string' && sameConfigPath(resolve(resolvedSnapshotDir, ref), resolve(resolvedSnapshotDir, other))) {
        throw new Error('Snapshot systemPromptFile must be separate from policy and credentials.');
      }
    }
  } else if (template && manifest.files.includes('config.json')) {
    throw new Error('Snapshot template has no systemPromptFile in config.json.');
  }
  // Historic snapshots without a config can carry standalone files restored by basename.
  if (template) checkSystemPrompt(readOperatorText(join(resolvedSnapshotDir, template)));
  const policyFile = manifest.files.find(file => file.startsWith('system-policy/'));
  if (raw.systemPolicyFile !== undefined || policyFile) {
    if (!policyFile) throw new Error('Snapshot is missing systemPolicyFile. Create a new snapshot with the policy file before restoring.');
    if (typeof raw.systemPolicyFile !== 'string' || !raw.systemPolicyFile.trim() || raw.systemPolicyFile.trim() !== raw.systemPolicyFile
      || basename(raw.systemPolicyFile) !== basename(policyFile)) {
      throw new Error('Snapshot system policy does not match systemPolicyFile in config.json.');
    }
    if (!isAbsolute(raw.systemPolicyFile)) resolveTargetInsideBase(resolvedSnapshotDir, raw.systemPolicyFile, 'systemPolicyFile');
    const credRef = typeof raw.credentialsFile === 'string' ? raw.credentialsFile : 'credentials.json';
    if (sameConfigPath(resolve(resolvedSnapshotDir, raw.systemPolicyFile), resolve(resolvedSnapshotDir, credRef))) {
      throw new Error('Snapshot systemPolicyFile must be separate from credentials.');
    }
    if (manifest.version !== 2 || policyDigest(join(resolvedSnapshotDir, policyFile)) !== manifest.policySha256) {
      throw new Error('Snapshot system policy integrity check failed.');
    }
  }
}

function inspectSnapshotTree(
  rootDir: string,
  label: SnapshotTree,
  options: { checkSqliteIntegrity?: boolean; expectInstances?: boolean; credentialPath?: string } = {},
): BackupAppsDataSummary & { restorable: BackupAppsDataSummary } {
  // Older v2 manifests count staged drafts. Verify those totals in full, but
  // only advertise files that restore will actually copy.
  const restorable: BackupAppsDataSummary = { instances: [], count: 0, bytes: 0 };
  if (!existsSync(rootDir)) {
    return { instances: [], count: 0, bytes: 0, restorable };
  }
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Snapshot ${label} directory must not be a symbolic link: ${rootDir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Snapshot ${label} must be a directory: ${rootDir}`);
  }

  const instances: string[] = [];
  let count = 0;
  let bytes = 0;

  const walk = (currentDir: string, depth: number, staged = false): number => {
    let localFiles = 0;
    for (const entry of readdirSync(currentDir).sort()) {
      if (!isSafePathSegment(entry)) {
        throw new Error(`Snapshot ${label} contains unsafe path segment "${entry}".`);
      }
      const fullPath = join(currentDir, entry);
      if (!isSubPath(rootDir, fullPath)) {
        throw new Error(`Snapshot ${label} entry escapes snapshot directory: ${fullPath}`);
      }
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Snapshot ${label} must not contain symbolic links: ${fullPath}`);
      }
      if (isSensitiveFilename(entry) || (options.credentialPath !== undefined && sameConfigPath(fullPath, options.credentialPath))) {
        throw new Error(`Snapshot ${label} must not contain credential file: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        const before = restorable.count;
        const subFiles = walk(fullPath, depth + 1, staged || isAppStagingDirectory(label, depth, entry));
        if (options.expectInstances && depth === 0 && subFiles > 0) {
          instances.push(entry);
          if (restorable.count > before) restorable.instances.push(entry);
        }
        localFiles += subFiles;
      } else if (stat.isFile()) {
        if (options.expectInstances && depth === 0) {
          throw new Error(`Snapshot ${label} must contain per-instance subdirectories, not top-level file: ${fullPath}`);
        }
        if (options.checkSqliteIntegrity && isPairedSqliteSidecar(currentDir, entry)) {
          throw new Error(`Snapshot ${label} must not contain transient SQLite sidecar file: ${fullPath}`);
        }
        if (options.checkSqliteIntegrity && isSqliteFile(entry)) {
          verifySqliteIntegrity(fullPath, `Snapshot ${label} database "${relative(rootDir, fullPath)}"`);
        }
        localFiles++;
        count++;
        bytes += stat.size;
        if (!staged) {
          restorable.count++;
          restorable.bytes += stat.size;
        }
      } else {
        throw new Error(`Snapshot ${label} contains unsupported non-regular entry: ${fullPath}`);
      }
    }
    return localFiles;
  };

  walk(rootDir, 0);
  return { instances, count, bytes, restorable };
}

/**
 * Validate a Life Snapshot directory offline without mutating disk:
 * checks symlink refusal, manifest schema (v1 or v2), `life.sqlite` `PRAGMA integrity_check`,
 * path-traversal/credential-file guards on `files`, `drawings/`, and `apps-data/`,
 * and integrity checks on any SQLite databases inside `apps-data/`.
 */
export function inspectBackup(snapshotDir: string): BackupInspection {
  return inspectContents(snapshotInputs(snapshotDir));
}

// Keep the exact validated configuration private. A later edit of the snapshot must not
// change its references between planning and publishing the configuration.
function snapshotInputs(snapshotDir: string) {
  if (typeof snapshotDir !== 'string' || !snapshotDir.trim() || snapshotDir.includes('\0')) {
    throw new Error('Snapshot directory path must be a non-empty string.');
  }
  const resolvedSnapshotDir = resolve(snapshotDir);
  if (!existsSync(resolvedSnapshotDir)) {
    throw new Error(`Snapshot directory does not exist: ${resolvedSnapshotDir}`);
  }
  const dirStat = lstatSync(resolvedSnapshotDir);
  if (dirStat.isSymbolicLink()) {
    throw new Error(`Snapshot directory must not be a symbolic link: ${resolvedSnapshotDir}`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Snapshot path is not a directory: ${resolvedSnapshotDir}`);
  }

  const manifestPath = join(resolvedSnapshotDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Snapshot is missing manifest.json: ${manifestPath}`);
  }
  const manifestStat = lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`Snapshot manifest.json must be a regular file: ${manifestPath}`);
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('Invalid JSON in snapshot manifest.json.');
  }
  const manifest = parseManifest(rawManifest);

  const databasePath = join(resolvedSnapshotDir, manifest.database.file);
  if (!isSubPath(resolvedSnapshotDir, databasePath) || !existsSync(databasePath)) {
    throw new Error(`Snapshot is missing database file: ${databasePath}`);
  }
  let configBytes: Buffer | undefined;
  for (const rel of manifest.files) {
    const full = join(resolvedSnapshotDir, ...rel.split('/'));
    assertNoSymlinkBetween(resolvedSnapshotDir, full, `snapshot file "${rel}"`);
    if (!existsSync(full)) {
      throw new Error(`Snapshot is missing file listed in manifest: ${rel}`);
    }
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Snapshot entry must be a regular file: ${rel}`);
    }
    if (rel === 'config.json') {
      configBytes = readFileSync(full);
      assertNotCredentialDocument(configBytes.toString('utf8'));
    } else readOperatorText(full);
  }

  // Older hot backups could include a newly configured credential path under a
  // different file name. Map it into the portable tree without opening the original.
  const parsedRaw = configBytes ? parseSnapshotConfig(configBytes) : {};
  const normalizedSnapshot = configBytes
    ? normalizeSnapshotConfigPaths(parsedRaw, configBytes, manifest)
    : { raw: parsedRaw, configBytes, normalizedPaths: [] };
  const raw = normalizedSnapshot.raw;
  configBytes = normalizedSnapshot.configBytes;
  const normalizedPaths = normalizedSnapshot.normalizedPaths;
  checkSnapshotConfig(raw);
  validateSnapshotPrompts(resolvedSnapshotDir, manifest, raw);
  return { resolvedSnapshotDir, manifest, databasePath, raw, configBytes, normalizedPaths };
}

function inspectContents({ resolvedSnapshotDir, manifest, databasePath, raw }: ReturnType<typeof snapshotInputs>) {
  verifySqliteIntegrity(databasePath, `Snapshot database "${manifest.database.file}"`, true);
  const databaseBytes = statSync(databasePath).size;
  if (databaseBytes !== manifest.database.bytes) {
    throw new Error(
      `Snapshot database "${manifest.database.file}" size mismatch: manifest declares ${manifest.database.bytes} bytes, found ${databaseBytes} bytes.`,
    );
  }
  const credentialPath = (source: string, subtree: string) => {
    const file = typeof raw.credentialsFile === 'string' ? raw.credentialsFile : 'credentials.json';
    if (isAbsolute(source) !== isAbsolute(file)) return undefined;
    const sourceRoot = resolve(resolvedSnapshotDir, source);
    const credential = resolve(resolvedSnapshotDir, file);
    if (!isSubPath(sourceRoot, credential)) return undefined;
    const rel = relative(sourceRoot, credential);
    return join(resolvedSnapshotDir, subtree, rel);
  };
  const drawingsTree = inspectSnapshotTree(join(resolvedSnapshotDir, 'drawings'), 'drawings', {
    credentialPath: credentialPath(resolveRawDrawingsPath(raw), 'drawings'),
  });
  if (drawingsTree.count !== manifest.drawings.count || drawingsTree.bytes !== manifest.drawings.bytes) {
    throw new Error(
      `Snapshot drawings mismatch: manifest declares ${manifest.drawings.count} file(s) (${manifest.drawings.bytes} bytes), found ${drawingsTree.count} file(s) (${drawingsTree.bytes} bytes).`,
    );
  }
  let appsData: BackupAppsDataSummary = { instances: [], count: 0, bytes: 0 };
  if (manifest.version === 2) {
    const appsDataTree = inspectSnapshotTree(join(resolvedSnapshotDir, 'apps-data'), 'apps-data', {
      checkSqliteIntegrity: true,
      expectInstances: true,
      credentialPath: credentialPath(resolveRawAppsDataPath(raw), 'apps-data'),
    });
    if (appsDataTree.count !== manifest.appsData.count || appsDataTree.bytes !== manifest.appsData.bytes) {
      throw new Error(
        `Snapshot apps-data mismatch: manifest declares ${manifest.appsData.count} file(s) (${manifest.appsData.bytes} bytes), found ${appsDataTree.count} file(s) (${appsDataTree.bytes} bytes).`,
      );
    }
    const expectedInstances = [...manifest.appsData.instances].sort();
    const actualInstances = [...appsDataTree.instances].sort();
    if (
      expectedInstances.length !== actualInstances.length
      || expectedInstances.some((name, index) => name !== actualInstances[index])
    ) {
      throw new Error(
        `Snapshot apps-data instances mismatch: manifest declares [${expectedInstances.join(', ')}], found [${actualInstances.join(', ')}].`,
      );
    }
    appsData = appsDataTree.restorable;
  }

  const inspection: BackupInspection = {
    snapshotDir: resolvedSnapshotDir,
    version: manifest.version,
    createdAt: manifest.createdAt,
    manifest,
    databasePath,
    databaseBytes,
    integrityOk: true,
    files: [...manifest.files],
    drawings: { count: drawingsTree.count, bytes: drawingsTree.bytes },
    appsData,
    installedApps: manifest.version === 2 ? manifest.installedApps.map(entry => ({ ...entry })) : [],
  };
  return inspection;
}

function resolveRawDrawingsPath(rawConfig: Record<string, unknown>): string {
  const apps = isPlainObject(rawConfig.apps) ? rawConfig.apps : undefined;
  const gallery = apps && isPlainObject(apps.gallery) ? apps.gallery : undefined;
  const gallerySettings = gallery && isPlainObject(gallery.settings) ? gallery.settings : undefined;
  if (typeof gallerySettings?.dir === 'string' && gallerySettings.dir.trim()) {
    return gallerySettings.dir.trim();
  }
  const drawing = apps && isPlainObject(apps.drawing) ? apps.drawing : undefined;
  const drawingSettings = drawing && isPlainObject(drawing.settings) ? drawing.settings : undefined;
  if (typeof drawingSettings?.dir === 'string' && drawingSettings.dir.trim()) {
    return drawingSettings.dir.trim();
  }
  const legacyDrawing = isPlainObject(rawConfig.drawing) ? rawConfig.drawing : undefined;
  if (typeof legacyDrawing?.dir === 'string' && legacyDrawing.dir.trim()) {
    return legacyDrawing.dir.trim();
  }
  return 'data/drawings';
}

function resolveRawAppsDataPath(rawConfig: Record<string, unknown>): string {
  if (typeof rawConfig.appsDataDirectory === 'string' && rawConfig.appsDataDirectory.trim()) {
    return rawConfig.appsDataDirectory.trim();
  }
  return 'data/apps';
}

function resolveRawAppsDir(rawConfig: Record<string, unknown>, configBase: string): string {
  if (typeof rawConfig.appsDirectory === 'string' && rawConfig.appsDirectory.trim()) {
    return resolve(configBase, rawConfig.appsDirectory.trim());
  }
  return resolve(configBase, 'apps');
}

function resolveRawDatabasePath(rawConfig: Record<string, unknown>): string {
  if (typeof rawConfig.database === 'string' && rawConfig.database.trim()) {
    const trimmed = rawConfig.database.trim();
    if (trimmed === ':memory:') {
      throw new Error('Cannot restore a snapshot into an in-memory database (":memory:").');
    }
    return trimmed;
  }
  return 'data/life.sqlite';
}

function collectReferencedAppIds(
  rawConfig: Record<string, unknown>,
  installedApps: readonly InstalledAppInventoryEntry[],
): string[] {
  const ids = new Set<string>();
  if (isPlainObject(rawConfig.apps)) {
    for (const [instanceId, entry] of Object.entries(rawConfig.apps)) {
      if (typeof entry === 'boolean') {
        ids.add(instanceId);
      } else if (isPlainObject(entry)) {
        const appId = typeof entry.app === 'string' && entry.app.trim() ? entry.app.trim() : instanceId;
        ids.add(appId);
      }
    }
  }
  for (const entry of installedApps) {
    ids.add(entry.id);
  }
  return [...ids].sort();
}

function isCorruptDatabase(error: unknown) {
  const code = (error as { errcode?: number }).errcode;
  return code === 11 || code === 26; // SQLITE_CORRUPT or SQLITE_NOTADB
}

function checkDaemonStopped(dbPath: string): { corruptTargetWarning?: string } {
  const stat = lstatIfExists(dbPath);
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing to restore over symbolic link database: ${dbPath}`);
  }
  if (stat && !stat.isFile()) {
    throw new Error(`Target database path is not a regular file: ${dbPath}`);
  }
  const leasePath = dbPath + DATABASE_LEASE_SUFFIX;
  const lease = lstatIfExists(leasePath);
  if (lease && !lease.isFile()) {
    throw new Error(`Daemon lease lock is not a regular file: ${leasePath}`);
  }
  try {
    checkDatabaseDaemonLease(dbPath);
    return {};
  } catch (error) {
    // Only confirmed life database corruption is recoverable. A failed lock
    // probe, I/O error or unreadable lease must never authorize replacement.
    if (isCorruptDatabase(error)) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        corruptTargetWarning: `Existing target database "${dbPath}" could not be read as SQLite (${message}); proceeding with restore.`,
      };
    }
    throw error;
  }
}

function clearDaemonLeaseInStagedDb(stagedDbPath: string): void {
  let hasLease = false;
  const probe = new DatabaseSync(stagedDbPath, { readOnly: true });
  try {
    const hasSettings = Boolean(
      probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get(),
    );
    if (hasSettings) {
      hasLease = Boolean(probe.prepare("SELECT 1 FROM settings WHERE key='daemon'").get());
    }
  } finally {
    probe.close();
  }
  if (!hasLease) return;

  const db = new DatabaseSync(stagedDbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare("DELETE FROM settings WHERE key='daemon'").run();
    const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
    if (String(modeRow?.journal_mode ?? '').toLowerCase() === 'wal') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
  } finally {
    db.close();
  }
  removeSqliteSidecars(stagedDbPath);
}

function assertPreBackupRootSafe(params: {
  preBackupRoot: string;
  snapshotDir?: string;
  drawingsDir: string;
  appsDataDir: string;
  targetDrawingsDir: string;
  targetAppsDataDir?: string;
  isV2: boolean;
}): void {
  const {
    preBackupRoot,
    snapshotDir,
    drawingsDir,
    appsDataDir,
    targetDrawingsDir,
    targetAppsDataDir,
    isV2,
  } = params;
  const realPreBackupRoot = resolveThroughDeepestExistingAncestor(preBackupRoot);
  const realSnapshotDir = snapshotDir ? resolveThroughDeepestExistingAncestor(snapshotDir) : undefined;
  const realDrawingsDir = resolveThroughDeepestExistingAncestor(drawingsDir);
  const realAppsDataDir = resolveThroughDeepestExistingAncestor(appsDataDir);
  const realTargetDrawingsDir = resolveThroughDeepestExistingAncestor(targetDrawingsDir);
  const realTargetAppsDataDir = targetAppsDataDir !== undefined
    ? resolveThroughDeepestExistingAncestor(targetAppsDataDir)
    : undefined;

  if (snapshotDir && realSnapshotDir && (isSameOrInside(snapshotDir, preBackupRoot) || isSubPath(realSnapshotDir, realPreBackupRoot))) {
    throw new Error('Pre-restore backup directory must not be inside the snapshot being restored.');
  }
  if (
    isSameOrInside(targetDrawingsDir, preBackupRoot)
    || isSameOrInside(preBackupRoot, targetDrawingsDir)
    || isSubPath(realTargetDrawingsDir, realPreBackupRoot)
    || isSubPath(realPreBackupRoot, realTargetDrawingsDir)
  ) {
    throw new Error(
      `Pre-restore backup directory ("${preBackupRoot}") must not overlap with target drawings directory ("${targetDrawingsDir}").`,
    );
  }
  if (
    isV2
    && targetAppsDataDir !== undefined
    && realTargetAppsDataDir !== undefined
    && (
      isSameOrInside(targetAppsDataDir, preBackupRoot)
      || isSameOrInside(preBackupRoot, targetAppsDataDir)
      || isSubPath(realTargetAppsDataDir, realPreBackupRoot)
      || isSubPath(realPreBackupRoot, realTargetAppsDataDir)
    )
  ) {
    throw new Error(
      `Pre-restore backup directory ("${preBackupRoot}") must not overlap with target appsDataDirectory ("${targetAppsDataDir}").`,
    );
  }
  if (isSameOrInside(drawingsDir, preBackupRoot) || isSubPath(realDrawingsDir, realPreBackupRoot)) {
    throw new Error('Pre-restore backup directory must not be inside drawing.dir.');
  }
  if (isSameOrInside(appsDataDir, preBackupRoot) || isSubPath(realAppsDataDir, realPreBackupRoot)) {
    throw new Error('Pre-restore backup directory must not be inside appsDataDirectory.');
  }
  assertAncestorsAreDirectories(preBackupRoot, 'pre-restore backup directory');
  const preStat = lstatIfExists(preBackupRoot);
  if (preStat?.isSymbolicLink()) {
    throw new Error(`Pre-restore backup directory must not be a symbolic link: ${preBackupRoot}`);
  }
  if (preStat && !preStat.isDirectory()) {
    throw new Error(`Pre-restore backup directory is not a directory: ${preBackupRoot}`);
  }
}

function resolveExistingDatabasePath(
  existingRawConfig: Record<string, unknown> | undefined,
  configBase: string,
): string | undefined {
  if (!existingRawConfig) return undefined;
  const rawDb = typeof existingRawConfig.database === 'string' ? existingRawConfig.database.trim() : '';
  if (rawDb === ':memory:') return undefined;
  // Match loadConfig's default (`data/life.sqlite`) when `database` is omitted so cross-path restore checks its live lease too.
  return resolve(configBase, rawDb || 'data/life.sqlite');
}

function createPreRestoreSafetyBackup(params: {
  configPath: string;
  configBase: string;
  existingRawConfig?: Record<string, unknown>;
  fallbackRawConfig: Record<string, unknown>;
  targetDatabase: string;
  targetDrawingsDir: string;
  targetAppsDataDir?: string;
  plannedFiles: readonly RestorePlannedFile[];
  isV2: boolean;
  preBackupRoot: string;
  isCredential: (path: string) => boolean;
  now: Date;
}): string {
  const {
    configPath,
    configBase,
    existingRawConfig,
    fallbackRawConfig,
    targetDatabase,
    targetDrawingsDir,
    targetAppsDataDir,
    plannedFiles,
    isV2,
    preBackupRoot,
    isCredential,
    now,
  } = params;
  const usingFallback = existingRawConfig === undefined;
  const activeRaw = existingRawConfig ?? fallbackRawConfig;
  const resolvedBase = resolve(configBase);
  const resolveOptionalBackupFile = (rawPath: unknown, label: string): string | undefined => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
    if (rawPath.includes('\0')) {
      throw new Error(`Invalid pre-restore ${label} path.`);
    }
    const trimmed = rawPath.trim();
    const candidate = resolve(resolvedBase, trimmed);
    if (usingFallback) {
      if (!isSubPath(resolvedBase, candidate) || sameConfigPath(candidate, resolvedBase)) {
        throw new Error(`Pre-restore fallback ${label} ("${trimmed}") escapes target directory "${resolvedBase}".`);
      }
      assertNoSymlinkBetween(resolvedBase, candidate, `Pre-restore fallback ${label}`);
    }
    return candidate;
  };
  const personaSrc = resolveOptionalBackupFile(activeRaw.personaFile, 'personaFile');
  const existingDbPath = resolveExistingDatabasePath(existingRawConfig, configBase) ?? targetDatabase;
  const drawingsDir = resolve(configBase, resolveRawDrawingsPath(activeRaw));
  const appsDataDir = resolve(configBase, resolveRawAppsDataPath(activeRaw));
  const appsDir = resolveRawAppsDir(activeRaw, configBase);
  const resolvedTargetDrawingsDir = resolve(targetDrawingsDir);
  const resolvedTargetAppsDataDir = targetAppsDataDir !== undefined ? resolve(targetAppsDataDir) : undefined;

  assertPreBackupRootSafe({
    preBackupRoot,
    drawingsDir,
    appsDataDir,
    targetDrawingsDir: resolvedTargetDrawingsDir,
    ...(resolvedTargetAppsDataDir !== undefined ? { targetAppsDataDir: resolvedTargetAppsDataDir } : {}),
    isV2,
  });

  mkdirSync(preBackupRoot, { recursive: true, mode: 0o700 });
  const safetyDir = join(preBackupRoot, `pre-restore-${formatBackupStamp(now)}-${randomBytes(3).toString('hex')}`);
  ensurePrivateDir(safetyDir);

  try {
    const resolvedTargetDatabase = resolve(targetDatabase);
    const backedUpPaths = new Set<string>();
    let dbBytes: number | undefined;
    const dbSource = existsSync(existingDbPath)
      ? existingDbPath
      : existsSync(resolvedTargetDatabase)
        ? resolvedTargetDatabase
        : undefined;
    if (dbSource && !isCredential(dbSource)) {
      const dbStat = lstatSync(dbSource);
      if (dbStat.isFile() && !dbStat.isSymbolicLink()) {
        const dbDest = join(safetyDir, 'life.sqlite');
        try {
          vacuumSqliteFile(dbSource, dbDest, true);
          dbBytes = statSync(dbDest).size;
        } catch (error) {
          if (!isCorruptDatabase(error)) throw error;
          // If the existing DB is corrupt, preserve raw bytes for forensics without blocking recovery.
          rmSync(dbDest, { force: true });
          copyFileSync(dbSource, join(safetyDir, 'life.sqlite.corrupt'));
          setPrivateMode(join(safetyDir, 'life.sqlite.corrupt'), 0o600);
        }
        if (dbBytes !== undefined) assertAppForgetCleanup(dbDest, []);
        backedUpPaths.add(resolve(dbSource));
      }
    }

    let targetDatabaseMeta: { file: string; bytes: number; method: 'vacuum-into' | 'raw-copy' } | undefined;
    if (
      lstatIfExists(resolvedTargetDatabase)?.isFile()
      && !isCredential(resolvedTargetDatabase)
      && !hasConfigPath(backedUpPaths, resolvedTargetDatabase)
    ) {
      const targetDbDir = join(safetyDir, 'target-database');
      const targetDbName = basename(resolvedTargetDatabase);
      ensurePrivateDir(targetDbDir, safetyDir);
      const targetDbDest = join(targetDbDir, targetDbName);
      try {
        vacuumSqliteFile(resolvedTargetDatabase, targetDbDest, true);
        targetDatabaseMeta = {
          file: `target-database/${targetDbName}`,
          bytes: statSync(targetDbDest).size,
          method: 'vacuum-into',
        };
      } catch (error) {
        if (!isCorruptDatabase(error)) throw error;
        rmSync(targetDbDest, { force: true });
        const corruptDest = `${targetDbDest}.corrupt`;
        copyFileSync(resolvedTargetDatabase, corruptDest);
        setPrivateMode(corruptDest, 0o600);
        targetDatabaseMeta = {
          file: `target-database/${targetDbName}.corrupt`,
          bytes: statSync(corruptDest).size,
          method: 'raw-copy',
        };
      }
      if (targetDatabaseMeta.method === 'vacuum-into') assertAppForgetCleanup(targetDbDest, []);
      backedUpPaths.add(resolvedTargetDatabase);
    }

    const files: string[] = [];
    if (existsSync(configPath) && !isCredential(configPath)) {
      if (copySafeFile(configPath, join(safetyDir, 'config.json'), isCredential)) {
        files.push('config.json');
        backedUpPaths.add(resolve(configPath));
      }
    }
    if (personaSrc) {
      const personaName = basename(personaSrc);
      if (copySafeFile(personaSrc, join(safetyDir, 'persona', personaName), isCredential)) {
        setPrivateMode(join(safetyDir, 'persona'), 0o700);
        files.push(`persona/${personaName}`);
        backedUpPaths.add(resolve(personaSrc));
      }
    }
    const policySha256 = existingRawConfig
      ? backupPromptFiles(existingRawConfig, configPath, safetyDir, files, isCredential, backedUpPaths)
      : undefined;
    const targetFiles: string[] = [];
    const targetFilesRoot = join(safetyDir, 'target-files');
    for (const item of plannedFiles) {
      const resolvedTarget = resolve(item.target);
      if (hasConfigPath(backedUpPaths, resolvedTarget) || isCredential(resolvedTarget)) continue;
      const stat = lstatIfExists(resolvedTarget);
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing to back up symbolic link or non-regular target file: ${resolvedTarget}`);
      }
      const segments = validateSafeRelativePath(item.source, 'planned restore file');
      const dest = join(targetFilesRoot, ...segments);
      ensurePrivateDir(dirname(dest), targetFilesRoot);
      copyFileSync(resolvedTarget, dest);
      setPrivateMode(dest, 0o600);
      backedUpPaths.add(resolvedTarget);
      targetFiles.push(`target-files/${segments.join('/')}`);
    }

    const drawings = copyDrawingsRecursive(drawingsDir, join(safetyDir, 'drawings'), isCredential, {
      strict: true,
      label: 'drawings directory',
    });
    const appsData = copyAppsDataRecursive(appsDataDir, join(safetyDir, 'apps-data'), isCredential, {
      includeRootFiles: true,
      rootFilesDestDir: join(safetyDir, 'apps-data-root-files'),
      strict: true,
      label: 'appsDataDirectory',
    });
    let targetDrawings: { count: number; bytes: number } | undefined;
    if (
      !sameConfigPath(resolvedTargetDrawingsDir, drawingsDir)
      && hasNonCredentialFiles(resolvedTargetDrawingsDir, isCredential)
    ) {
      targetDrawings = copyDrawingsRecursive(
        resolvedTargetDrawingsDir,
        join(safetyDir, 'target-drawings'),
        isCredential,
        { strict: true, label: 'target drawings directory' },
      );
    }
    let targetAppsData: BackupAppsDataSummary | undefined;
    if (
      isV2
      && resolvedTargetAppsDataDir !== undefined
      && !sameConfigPath(resolvedTargetAppsDataDir, appsDataDir)
      && hasNonCredentialFiles(resolvedTargetAppsDataDir, isCredential, 'apps-data')
    ) {
      targetAppsData = copyAppsDataRecursive(
        resolvedTargetAppsDataDir,
        join(safetyDir, 'target-apps-data'),
        isCredential,
        { includeRootFiles: true, strict: true, label: 'target appsDataDirectory' },
      );
    }
    const installedApps = scanInstalledApps(appsDir);

    if (dbBytes !== undefined) {
      const manifest: BackupManifest = {
        version: 2,
        platform: process.platform,
        createdAt: now.toISOString(),
        configFile: basename(configPath),
        ...(policySha256 ? { policySha256 } : {}),
        database: { file: 'life.sqlite', bytes: dbBytes, method: 'vacuum-into' },
        files,
        drawings,
        appsData,
        installedApps,
        excluded: ['credentialsFile'],
      };
      const manifestPath = join(safetyDir, 'manifest.json');
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
      setPrivateMode(manifestPath, 0o600);
    } else {
      const metaPath = join(safetyDir, 'pre-restore-meta.json');
      writeFileSync(
        metaPath,
        JSON.stringify(
          {
            kind: 'pre-restore-safety-backup',
            platform: process.platform,
            createdAt: now.toISOString(),
            configFile: basename(configPath),
            ...(policySha256 ? { policySha256 } : {}),
            files,
            drawings,
            appsData,
            ...(targetDatabaseMeta !== undefined ? { targetDatabase: targetDatabaseMeta } : {}),
            ...(targetFiles.length > 0 ? { targetFiles } : {}),
            ...(targetDrawings !== undefined ? { targetDrawings } : {}),
            ...(targetAppsData !== undefined ? { targetAppsData } : {}),
            installedApps,
            excluded: ['credentialsFile'],
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      );
      setPrivateMode(metaPath, 0o600);
    }

    return safetyDir;
  } catch (error) {
    rmSync(safetyDir, { recursive: true, force: true });
    throw error;
  }
}

/** Pre-flight symlink check on a target tree so restore refuses before mutating any file. */
function assertNoSymlinksInTargetTree(
  dir: string,
  isCredential: (path: string) => boolean,
  label: string,
): void {
  if (!existsSync(dir)) return;
  const rootStat = lstatSync(dir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refusing to modify symbolic link or non-directory target ${label}: ${dir}`);
  }
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (isCredential(full)) continue;
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to modify symbolic link in target ${label}: ${full}`);
    }
    if (stat.isDirectory()) {
      assertNoSymlinksInTargetTree(full, isCredential, label);
    }
  }
}

/** Whether a target contains anything eligible for a safety backup. */
function hasNonCredentialFiles(
  dir: string,
  isCredential: (path: string) => boolean,
  tree: SnapshotTree = 'drawings',
): boolean {
  return hasTreeEntry(dir, tree, path => !isCredential(path));
}

function hasTreeEntry(
  dir: string,
  tree: SnapshotTree,
  include: (path: string, stat: Stats, depth: number) => boolean,
  depth = 0,
): boolean {
  if (!lstatIfExists(dir)?.isDirectory()) return false;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    if (!include(full, stat, depth)) continue;
    if (stat.isDirectory()) {
      if (isAppStagingDirectory(tree, depth, entry)) continue;
      if (hasTreeEntry(full, tree, include, depth + 1)) return true;
    } else {
      return true;
    }
  }
  return false;
}

/** Remove stale files inside a target directory without ever touching protected credential files. */
function cleanDirectoryPreservingCredentials(
  dir: string,
  isCredential: (path: string) => boolean,
): boolean {
  if (!existsSync(dir)) return true;
  const rootStat = lstatSync(dir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refusing to clean symbolic link or non-directory target: ${dir}`);
  }
  let allRemoved = true;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (isCredential(full)) {
      allRemoved = false;
      continue;
    }
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to modify symbolic link in target directory: ${full}`);
    }
    if (stat.isDirectory()) {
      const emptied = cleanDirectoryPreservingCredentials(full, isCredential);
      if (emptied) {
        rmSync(full, { recursive: true, force: true });
      } else {
        allRemoved = false;
      }
    } else {
      rmSync(full, { force: true });
    }
  }
  return allRemoved;
}

function restoreTree(
  srcDir: string,
  destDir: string,
  configBase: string,
  isCredential: (path: string) => boolean,
  options: { verifySqlite?: boolean; label: SnapshotTree },
): { instances: string[]; count: number; bytes: number } {
  if (!existsSync(srcDir)) {
    return { instances: [], count: 0, bytes: 0 };
  }
  assertNoSymlinkBetween(configBase, destDir, options.label);
  if (existsSync(destDir)) {
    cleanDirectoryPreservingCredentials(destDir, isCredential);
  }
  ensurePrivateSubdir(destDir, configBase);

  const instances: string[] = [];
  let count = 0;
  let bytes = 0;

  const walk = (currentSrc: string, currentDest: string, depth: number): number => {
    let localFiles = 0;
    for (const entry of readdirSync(currentSrc).sort()) {
      if (!isSafePathSegment(entry)) {
        throw new Error(`Unsafe segment "${entry}" in snapshot ${options.label}.`);
      }
      const from = join(currentSrc, entry);
      const fromStat = lstatSync(from);
      if (fromStat.isSymbolicLink()) {
        throw new Error(`Refusing to restore symbolic link from snapshot ${options.label}: ${from}`);
      }
      if (fromStat.isDirectory() && isAppStagingDirectory(options.label, depth, entry)) continue;
      const to = join(currentDest, entry);
      if (!isSubPath(destDir, to)) {
        throw new Error(`Restored ${options.label} path escapes target directory: ${to}`);
      }
      if (isCredential(to) || isSensitiveFilename(entry)) {
        throw new Error(`Refusing to overwrite protected credential file: ${to}`);
      }
      assertNoSymlinkBetween(configBase, to, options.label);
      if (fromStat.isDirectory()) {
        ensurePrivateDir(to, destDir);
        const subFiles = walk(from, to, depth + 1);
        if (depth === 0 && subFiles > 0) {
          instances.push(entry);
        }
        localFiles += subFiles;
      } else if (fromStat.isFile()) {
        if (options.verifySqlite && isPairedSqliteSidecar(currentSrc, entry)) continue;
        ensurePrivateDir(currentDest, destDir);
        if (options.verifySqlite && isSqliteFile(entry)) {
          removeSqliteSidecars(to);
          copyFileAtomicPrivate(from, to);
          verifySqliteIntegrity(to, `Restored ${options.label} database "${relative(destDir, to)}"`);
        } else {
          copyFileAtomicPrivate(from, to);
        }
        localFiles++;
        count++;
        bytes += statSync(to).size;
      }
    }
    return localFiles;
  };

  walk(srcDir, destDir, 0);
  return { instances, count, bytes };
}

/* Both administrative entry points must probe the address from this snapshot, not only the
 * current profile. Confirmation independently checks the plan and repeats all disk guards. */
export async function restoreOffline(snapshotDir: string, configPath: string, dryRun: boolean, preBackupDir?: string) {
  const plan = restoreBackup(snapshotDir, configPath, { dryRun: true, preBackupDir });
  await assertIdleEndpoint(plan.targetSocket);
  if (dryRun) return plan;
  return restoreBackup(snapshotDir, configPath, { dryRun: false, preBackupDir, expectedSocket: plan.targetSocket });
}

/**
 * Preview or perform an offline Life Snapshot restore (supports both v1 and v2 manifests).
 * - Never touches, overwrites, or deletes `credentialsFile`.
 * - Refuses to run while a live daemon holds the target DB lease or another restore lock exists.
 * - Verifies `PRAGMA integrity_check` before AND after restoring `life.sqlite`.
 * - When `dryRun: true`, returns a complete `RestorePlan` without mutating disk.
 * - When `dryRun` is false, creates a pre-restore safety backup if target DB or config already exist.
 */
export function restoreBackup(
  snapshotDir: string,
  configPath: string,
  options: RestoreOptions & { dryRun: true },
): RestorePlan;
export function restoreBackup(
  snapshotDir: string,
  configPath: string,
  options?: RestoreOptions & { dryRun?: false },
): RestoreResult;
export function restoreBackup(
  snapshotDir: string,
  configPath: string,
  options?: RestoreOptions,
): RestorePlan | RestoreResult;
export function restoreBackup(
  snapshotDir: string,
  configPath: string,
  options: RestoreOptions = {},
): RestorePlan | RestoreResult {
  if (typeof configPath !== 'string' || !configPath.trim() || configPath.includes('\0')) {
    throw new Error('Target configPath must be a non-empty file path.');
  }
  const now = options.now ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new Error('options.now must be a valid Date.');
  }

  const inputs = snapshotInputs(snapshotDir);
  const { raw: snapshotRawConfig, configBytes, normalizedPaths } = inputs;
  const resolvedConfigPath = resolve(configPath);
  const configBase = dirname(resolvedConfigPath);
  if (isSensitiveFilename(basename(resolvedConfigPath))) {
    throw new Error(`Target configPath must not point to a credential file: ${resolvedConfigPath}`);
  }
  assertAncestorsAreDirectories(resolvedConfigPath, 'configPath');
  assertNoSymlinkBetween(configBase, resolvedConfigPath, 'configPath');

  const targetConfigExists = !!lstatIfExists(resolvedConfigPath);
  let originalConfig: Buffer | undefined;
  let existingRawConfig: Record<string, unknown> | undefined;
  if (targetConfigExists) {
    const stat = lstatSync(resolvedConfigPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Target configPath must be a regular file: ${resolvedConfigPath}`);
    }
    originalConfig = readFileSync(resolvedConfigPath);
    try {
      const parsed = JSON.parse(originalConfig.toString('utf8'));
      if (isPlainObject(parsed)) existingRawConfig = parsed;
    } catch {
      // Broken existing config.json is allowed; restoring is a valid recovery path.
    }
  }

  if (existingRawConfig) checkSnapshotConfig(existingRawConfig);
  if (normalizedPaths.length > 0) {
    const existingConfiguredPaths = new Set<string>();
    if (existingRawConfig) {
      const recordExisting = (value: unknown) => {
        if (typeof value === 'string' && value.trim()) {
          existingConfiguredPaths.add(resolve(configBase, value.trim()));
        }
      };
      for (const key of [
        'personaFile',
        'systemPromptFile',
        'systemPolicyFile',
        'database',
        'socket',
        'credentialsFile',
        'appsDirectory',
        'appsDataDirectory',
      ]) {
        recordExisting(existingRawConfig[key]);
      }
      const existingApps = isPlainObject(existingRawConfig.apps) ? existingRawConfig.apps : undefined;
      for (const appId of ['gallery', 'drawing'] as const) {
        const entry = existingApps && isPlainObject(existingApps[appId]) ? existingApps[appId] : undefined;
        const settings = entry && isPlainObject(entry.settings) ? entry.settings : undefined;
        recordExisting(settings?.dir);
      }
      const existingLegacyDrawing = isPlainObject(existingRawConfig.drawing) ? existingRawConfig.drawing : undefined;
      recordExisting(existingLegacyDrawing?.dir);
    }
    for (const entry of normalizedPaths) {
      const literalPath = resolve(configBase, entry.raw);
      if (lstatIfExists(literalPath) !== undefined || hasConfigPath(existingConfiguredPaths, literalPath)) {
        throw new Error(
          `Conflicting target path for ${entry.label}: literal POSIX entry "${entry.raw}" already exists or is configured alongside normalized target "${entry.normalized}".`,
        );
      }
    }
  }
  const effectiveConfigForPaths = Object.keys(snapshotRawConfig).length > 0
    ? snapshotRawConfig
    : (existingRawConfig ?? {});

  const protectedCredPaths = [resolve(configBase, 'credentials.json')];
  if (typeof existingRawConfig?.credentialsFile === 'string' && existingRawConfig.credentialsFile.trim()) {
    protectedCredPaths.push(resolve(configBase, existingRawConfig.credentialsFile));
  }
  if (typeof snapshotRawConfig.credentialsFile === 'string' && snapshotRawConfig.credentialsFile.trim()) {
    protectedCredPaths.push(resolve(configBase, snapshotRawConfig.credentialsFile));
  }
  const isCredential = createCredentialGuard(protectedCredPaths);
  if (isCredential(resolvedConfigPath)) {
    throw new Error(`Refusing to overwrite protected credential file: ${resolvedConfigPath}`);
  }

  const socket = effectiveConfigForPaths.socket ?? 'data/control.sock';
  if (typeof socket !== 'string' || !socket.trim() || socket.includes('\0')) throw new Error('Invalid control socket path.');
  const targetSocket = isNamedPipe(socket.trim()) && process.platform === 'win32'
    ? socket.trim()
    : resolve(configBase, socket);
  if (options.expectedSocket !== undefined && !sameConfigPath(targetSocket, options.expectedSocket)) {
    throw new Error('The control socket changed during restore. Preview again.');
  }
  const targetDatabase = resolveTargetInsideBase(
    configBase,
    resolveRawDatabasePath(effectiveConfigForPaths),
    'database',
  );
  if (isCredential(targetDatabase)) {
    throw new Error(`Refusing to overwrite protected credential file with database: ${targetDatabase}`);
  }
  assertNoSymlinkBetween(configBase, targetDatabase, 'database');
  if (sameConfigPath(targetDatabase, inputs.databasePath)) {
    throw new Error('Target database path must not be the same file as the snapshot database.');
  }

  const configuredDb = resolveExistingDatabasePath(existingRawConfig, configBase);
  const existingDbPath = configuredDb && !sameConfigPath(configuredDb, targetDatabase) ? configuredDb : undefined;
  const databases = existingDbPath ? [targetDatabase, existingDbPath] : [targetDatabase];
  // Check both records and take all existing guards before preparing even a
  // snapshot query. Never create a guard until its destination is validated.
  for (const db of databases) assertNoOfflineOperation(db);
  using guards = new DisposableStack();
  const unguarded: string[] = [];
  for (const db of databases) {
    if (lstatIfExists(db + RESTORE_GUARD_SUFFIX)) {
      guards.use(databaseGuard(db, options.dryRun ? 'preview' : 'restore'));
    } else unguarded.push(db);
  }
  for (const db of databases) assertNoOfflineOperation(db);
  for (const db of databases) {
    const lease = lstatIfExists(db + DATABASE_LEASE_SUFFIX);
    if (lease && !lease.isFile()) throw new Error(`Daemon lease lock is not a regular file: ${db + DATABASE_LEASE_SUFFIX}`);
    assertLeaseLockFree(db);
  }
  const inspection = inspectContents(inputs);
  const targetDrawingsDir = resolveTargetInsideBase(
    configBase,
    resolveRawDrawingsPath(effectiveConfigForPaths),
    'drawings directory',
  );
  const targetAppsDataDir = resolveTargetInsideBase(
    configBase,
    resolveRawAppsDataPath(effectiveConfigForPaths),
    'appsDataDirectory',
  );
  const targetAppsDir = resolveRawAppsDir(effectiveConfigForPaths, configBase);

  for (const [dirLabel, dirPath] of [
    ['drawings directory', targetDrawingsDir],
    ['appsDataDirectory', targetAppsDataDir],
  ] as const) {
    assertNoSymlinkBetween(configBase, dirPath, dirLabel);
    if (isSameOrInside(dirPath, targetDatabase) || isSameOrInside(dirPath, resolvedConfigPath)) {
      throw new Error(`Target ${dirLabel} ("${dirPath}") must not contain config.json or database.`);
    }
    if (isSameOrInside(dirPath, inspection.snapshotDir)) {
      throw new Error(`Snapshot directory must not reside inside target ${dirLabel} ("${dirPath}").`);
    }
  }
  if (
    inspection.version === 2
    && (isSameOrInside(targetDrawingsDir, targetAppsDataDir) || isSameOrInside(targetAppsDataDir, targetDrawingsDir))
  ) {
    throw new Error(
      `Target drawings directory ("${targetDrawingsDir}") must not overlap with target appsDataDirectory ("${targetAppsDataDir}").`,
    );
  }
  const drawingsSrc = join(inspection.snapshotDir, 'drawings');
  const hasDrawingsSrc = existsSync(drawingsSrc);
  const willClearEmptyDrawings = !hasDrawingsSrc && inspection.manifest.drawings.count === 0;
  const willModifyDrawings = hasDrawingsSrc || (willClearEmptyDrawings && existsSync(targetDrawingsDir));
  if (inspection.version === 1 && willModifyDrawings) {
    if (isSameOrInside(targetDrawingsDir, targetAppsDataDir)) {
      throw new Error(
        `Target drawings directory ("${targetDrawingsDir}") must not equal or contain target appsDataDirectory ("${targetAppsDataDir}") during a v1 restore.`,
      );
    }
    if (existingRawConfig) {
      const existingAppsDataDir = resolve(configBase, resolveRawAppsDataPath(existingRawConfig));
      if (
        !sameConfigPath(existingAppsDataDir, targetAppsDataDir)
        && isSameOrInside(targetDrawingsDir, existingAppsDataDir)
      ) {
        throw new Error(
          `Target drawings directory ("${targetDrawingsDir}") must not equal or contain existing appsDataDirectory ("${existingAppsDataDir}") during a v1 restore.`,
        );
      }
    }
  }
  if (willModifyDrawings) {
    assertNoSymlinksInTargetTree(targetDrawingsDir, isCredential, 'drawings directory');
  }
  const appsDataSrc = join(inspection.snapshotDir, 'apps-data');
  const hasAppsDataSrc = existsSync(appsDataSrc);
  const willClearEmptyAppsData =
    inspection.manifest.version === 2 && !hasAppsDataSrc && inspection.manifest.appsData.count === 0;
  if (
    inspection.manifest.version === 2
    && (hasAppsDataSrc || (willClearEmptyAppsData && existsSync(targetAppsDataDir)))
  ) {
    assertNoSymlinksInTargetTree(targetAppsDataDir, isCredential, 'appsDataDirectory');
  }

  const plannedFiles: RestorePlannedFile[] = [
    { source: inspection.manifest.database.file, target: targetDatabase },
  ];
  for (const rel of inspection.files) {
    let target: string;
    if (rel === 'config.json') {
      target = resolvedConfigPath;
    } else if (rel.startsWith('persona/')) {
      const rawPersona = typeof snapshotRawConfig.personaFile === 'string' && snapshotRawConfig.personaFile.trim()
        ? snapshotRawConfig.personaFile.trim()
        : basename(rel);
      target = resolveTargetInsideBase(configBase, rawPersona, 'personaFile');
    } else if (rel.startsWith('system-prompt/')) {
      const rawPrompt = typeof snapshotRawConfig.systemPromptFile === 'string' && snapshotRawConfig.systemPromptFile.trim()
        ? snapshotRawConfig.systemPromptFile.trim()
        : basename(rel);
      target = resolveTargetInsideBase(configBase, rawPrompt, 'systemPromptFile');
    } else if (rel.startsWith('system-policy/')) {
      target = resolveTargetInsideBase(configBase, snapshotRawConfig.systemPolicyFile as string, 'systemPolicyFile');
    } else {
      throw new Error(`Unsupported file entry in snapshot: "${rel}".`);
    }
    assertNoSymlinkBetween(configBase, target, rel);
    plannedFiles.push({ source: rel, target });
  }

  const managedDirs: ReadonlyArray<readonly [string, string]> = inspection.version === 2
    ? [
        ['drawings directory', targetDrawingsDir],
        ['appsDataDirectory', targetAppsDataDir],
      ]
    : [['drawings directory', targetDrawingsDir]];
  const policy = plannedFiles.find(item => item.source.startsWith('system-policy/'));
  // A safety snapshot must be restorable in the opposite direction too. Check both roles
  // before the dry-run return and before creating locks, directories or backup files.
  const currentPolicy = existingRawConfig && policyPath(resolvedConfigPath, existingRawConfig);
  const currentPrompt = existingRawConfig?.systemPromptFile;
  for (const [field, file] of [['systemPolicyFile', currentPolicy], ['systemPromptFile', currentPrompt]] as const) {
    if (file === undefined) continue;
    if (typeof file !== 'string' || file !== file.trim()) throw new Error(`Invalid current ${field}.`);
    const path = resolveTargetInsideBase(configBase, file, field);
    assertNoSymlinkBetween(configBase, path, field);
    const text = lstatIfExists(path)?.isFile() ? readOperatorText(path, isCredential) : '';
    if (!text.trim()) {
      throw new Error(`Restore the missing or empty ${field} before creating a safety backup.`);
    }
    if (field === 'systemPromptFile') checkSystemPrompt(text);
  }
  for (const policyFile of [currentPolicy, policy?.target]) {
    if (!policyFile) continue;
    const reserved = databases.flatMap(db => [db, db + '-wal', db + '-shm', db + '-journal']);
    for (const raw of [snapshotRawConfig, existingRawConfig]) {
      if (!raw) continue;
      for (const name of [raw.personaFile, raw.systemPromptFile, raw.socket ?? 'data/control.sock']) {
        if (typeof name === 'string' && name.trim()) reserved.push(resolve(configBase, name));
      }
    }
    for (const file of plannedFiles) if (file !== policy) reserved.push(file.target);
    const excludedDirs = [inspection.snapshotDir, targetAppsDir, targetDrawingsDir, targetAppsDataDir, resolve(configBase, 'data/backups')];
    if (existingRawConfig) {
      excludedDirs.push(resolveRawAppsDir(existingRawConfig, configBase),
        resolve(configBase, resolveRawDrawingsPath(existingRawConfig)), resolve(configBase, resolveRawAppsDataPath(existingRawConfig)));
    }
    if (createCredentialGuard(reserved)(policyFile) || excludedDirs.some(dir => isSameOrInside(dir, policyFile))) {
      throw new Error('Conflicting systemPolicyFile restore destination. Use a separate policy file.');
    }
  }
  // No restored file or directory may replace a lock inode while it is held.
  const lockFiles = databases.flatMap(db => [
    ...(db === existingDbPath ? [{ source: 'current database', target: db }] : []),
    { source: 'daemon lease lock', target: db + DATABASE_LEASE_SUFFIX },
    { source: 'restore lock', target: db + RESTORE_LOCK_SUFFIX },
    { source: 'restore guard', target: db + RESTORE_GUARD_SUFFIX },
    ...[db, db + DATABASE_LEASE_SUFFIX, db + RESTORE_GUARD_SUFFIX].flatMap(path =>
      sidecars.map(suffix => ({ source: 'SQLite sidecar', target: path + suffix }))),
  ]);
  const seenPlannedTargets: RestorePlannedFile[] = [];
  for (const item of [...plannedFiles, ...lockFiles]) {
    const resolvedTarget = resolve(item.target);
    if (isCredential(resolvedTarget)) {
      throw new Error(`Refusing to overwrite protected credential file: ${resolvedTarget}`);
    }
    for (const prev of seenPlannedTargets) {
      if (sameConfigPath(prev.target, resolvedTarget)) {
        throw new Error(
          `Conflicting restore destination "${resolvedTarget}": both "${prev.source}" and "${item.source}" resolve to the same target path.`,
        );
      }
      if (isSameOrInside(prev.target, resolvedTarget) || isSameOrInside(resolvedTarget, prev.target)) {
        throw new Error(
          `Conflicting restore destination "${resolvedTarget}": "${item.source}" and "${prev.source}" ("${prev.target}") overlap as ancestor/descendant paths.`,
        );
      }
    }
    seenPlannedTargets.push({ source: item.source, target: resolvedTarget });
    assertAncestorsAreDirectories(resolvedTarget, `"${item.source}"`);
    const leafStat = lstatIfExists(resolvedTarget);
    if (leafStat) {
      if (leafStat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symbolic link for "${item.source}": ${resolvedTarget}`);
      }
      if (leafStat.isDirectory()) {
        throw new Error(`Restore destination for "${item.source}" is an existing directory: ${resolvedTarget}`);
      }
      if (!leafStat.isFile()) {
        throw new Error(`Restore destination for "${item.source}" is not a regular file: ${resolvedTarget}`);
      }
      if (inspection.files.includes(item.source)) readOperatorText(resolvedTarget);
    }
    for (const [dirLabel, dirPath] of managedDirs) {
      if (isSameOrInside(dirPath, resolvedTarget) || isSameOrInside(resolvedTarget, dirPath)) {
        throw new Error(
          `Restore destination for "${item.source}" ("${resolvedTarget}") must not overlap with target ${dirLabel} ("${dirPath}").`,
        );
      }
    }
  }

  const warnings: string[] = [];

  const targetDatabaseExists = existsSync(targetDatabase);
  const safetyRawConfig = existingRawConfig ?? snapshotRawConfig;
  const safetyAppsDataDir = resolve(configBase, resolveRawAppsDataPath(safetyRawConfig));
  const safetyDataDirs = inspection.version === 2 && !sameConfigPath(targetAppsDataDir, safetyAppsDataDir)
    ? [safetyAppsDataDir, targetAppsDataDir] : [safetyAppsDataDir];
  const needsSafetyBackup =
    targetDatabaseExists
    || targetConfigExists
    || Boolean(existingDbPath && existsSync(existingDbPath))
    || hasNonCredentialFiles(targetDrawingsDir, isCredential)
    || (inspection.version === 2 && hasNonCredentialFiles(targetAppsDataDir, isCredential, 'apps-data'))
    || plannedFiles.some(item => {
      const resolvedTarget = resolve(item.target);
      return lstatIfExists(resolvedTarget) !== undefined && !isCredential(resolvedTarget);
    });

  // Static check of missing external apps in target appsDirectory (ADR-0020: JSON-only, zero code execution).
  const targetInstalled = scanInstalledApps(targetAppsDir);
  const availableApps = new Set<string>([...BUILTIN_APP_IDS, ...targetInstalled.map(app => app.id)]);
  const referencedApps = collectReferencedAppIds(effectiveConfigForPaths, inspection.installedApps);
  const missingApps = referencedApps.filter(appId => !availableApps.has(appId));
  if (missingApps.length > 0) {
    warnings.push(
      `Missing external app(s) in ${targetAppsDir}: ${missingApps.join(', ')}. Install them before starting the daemon (e.g. npm run app:install -- ${missingApps.join(' ')}).`,
    );
  }

  const effectiveCredFile = typeof effectiveConfigForPaths.credentialsFile === 'string' && effectiveConfigForPaths.credentialsFile.trim()
    ? resolve(configBase, effectiveConfigForPaths.credentialsFile.trim())
    : resolve(configBase, 'credentials.json');
  if (!existsSync(effectiveCredFile)) {
    warnings.push(
      `Credentials file (${effectiveCredFile}) is not included in snapshots and does not exist at target yet; configure credentials before starting the daemon.`,
    );
  }

  const safetyDrawingsDir = resolve(configBase, resolveRawDrawingsPath(safetyRawConfig));
  const preBackupRoot = resolve(options.preBackupDir ?? join(configBase, 'data', 'backups'));
  if (needsSafetyBackup) {
    assertPreBackupRootSafe({
      preBackupRoot,
      snapshotDir: inspection.snapshotDir,
      drawingsDir: safetyDrawingsDir,
      appsDataDir: safetyAppsDataDir,
      targetDrawingsDir,
      ...(inspection.version === 2 ? { targetAppsDataDir } : {}),
      isV2: inspection.version === 2,
    });
  }

  // Only provision missing guards after all static destination checks, including
  // the pre-restore backup root. A new installation has nothing to open in preview.
  const absent = new Set<string>();
  for (const db of unguarded) {
    const guard = guards.use(databaseGuard(db, options.dryRun ? 'preview' : 'restore'));
    if (!guard) absent.add(db);
  }
  for (const db of databases) assertNoOfflineOperation(db);
  if ((originalConfig ? !readFileSync(resolvedConfigPath).equals(originalConfig) : lstatIfExists(resolvedConfigPath))
      || targetDatabaseExists !== existsSync(targetDatabase)) {
    throw new Error('The profile changed during restore. Preview again.');
  }
  // A safety backup can include two databases and two App data trees. Check both
  // here and again under the wx locks, preserving corrupt-DB recovery.
  const checkDatabase = (db: string) => {
    if (absent.has(db)) return;
    const { corruptTargetWarning } = checkDaemonStopped(db);
    if (corruptTargetWarning) {
      if (!warnings.includes(corruptTargetWarning)) warnings.push(corruptTargetWarning);
    } else if (needsSafetyBackup) {
      assertAppForgetCleanup(db, safetyDataDirs, true);
    }
  };
  for (const db of databases) checkDatabase(db);

  if (options.dryRun) {
    for (const db of absent) {
      if (lstatIfExists(db + RESTORE_GUARD_SUFFIX) || lstatIfExists(db)) throw new Error('The profile changed during preview.');
    }
    return {
      dryRun: true,
      snapshotDir: inspection.snapshotDir,
      version: inspection.version,
      createdAt: inspection.createdAt,
      configPath: resolvedConfigPath,
      targetDatabase,
      targetSocket,
      targetDatabaseExists,
      targetConfigExists,
      targetAppsDirectory: targetAppsDir,
      files: plannedFiles,
      drawings: {
        targetDir: targetDrawingsDir,
        count: inspection.drawings.count,
        bytes: inspection.drawings.bytes,
      },
      appsData: {
        targetDir: targetAppsDataDir,
        instances: [...inspection.appsData.instances],
        count: inspection.appsData.count,
        bytes: inspection.appsData.bytes,
      },
      installedApps: inspection.installedApps.map(entry => ({ ...entry })),
      missingApps,
      warnings,
      excluded: [...inspection.manifest.excluded],
    };
  }

  // Non-dry-run: acquire exclusive restore lock before mutating any file on disk.
  const dbParentDir = dirname(targetDatabase);
  ensurePrivateSubdir(dbParentDir, configBase);
  using locks = lockRestore(databases);
  for (const db of databases) checkDatabase(db);
  const unlockLease = acquireDatabaseLeaseLock(targetDatabase);
  let stagedDbPath: string | undefined;
  try {
    let safetyBackupDir: string | undefined;
    if (needsSafetyBackup) {
      safetyBackupDir = createPreRestoreSafetyBackup({
        configPath: resolvedConfigPath,
        configBase,
        ...(existingRawConfig ? { existingRawConfig } : {}),
        fallbackRawConfig: snapshotRawConfig,
        targetDatabase,
        targetDrawingsDir,
        ...(inspection.version === 2 ? { targetAppsDataDir } : {}),
        plannedFiles,
        isV2: inspection.version === 2,
        preBackupRoot,
        isCredential,
        now,
      });
    }

    // Stage life.sqlite in target directory, strip any snapshot-time daemon lease, verify integrity,
    // remove stale target -wal/-shm sidecars, then atomically replace targetDatabase.
    stagedDbPath = join(dbParentDir, `.${basename(targetDatabase)}.restore-${randomBytes(4).toString('hex')}.tmp`);
    copyFileSync(inspection.databasePath, stagedDbPath);
    setPrivateMode(stagedDbPath, 0o600);
    clearDaemonLeaseInStagedDb(stagedDbPath);
    verifySqliteIntegrity(stagedDbPath, 'Staged restored database', true);
    syncStagedFile(stagedDbPath);
    // Verify the staged bytes before publishing either input. Roll both back if the next
    // document or database replacement fails, including on a fresh migration.
    const template = plannedFiles.find(item => item.source.startsWith('system-prompt/'));
    const published: { target: string; saved?: string }[] = [];
    const original = statSync(targetDatabase, { bigint: true, throwIfNoEntry: false });
    const staged = statSync(stagedDbPath, { bigint: true });
    const statSidecar = (suffix: string) => lstatSync(targetDatabase + suffix, { bigint: true, throwIfNoEntry: false });
    let beforeRemoval: (BigIntStats | undefined)[] = [];
    let phase: 'documents' | 'sidecars' | 'database' = 'documents';
    locks.begin(safetyBackupDir);
    try {
      for (const item of [policy, template]) {
        if (!item) continue;
        const field = item === policy ? 'systemPolicyFile' : 'systemPromptFile';
        ensurePrivateSubdir(dirname(item.target), configBase);
        let saved: string | undefined;
        if (lstatIfExists(item.target)) {
          const active = existingRawConfig?.[field];
          saved = safetyBackupDir && join(safetyBackupDir,
            typeof active === 'string' && sameConfigPath(resolve(configBase, active), item.target) ? '' : 'target-files', item.source);
          if (!saved || !readFileSync(saved).equals(readFileSync(item.target))) {
            throw new Error(`Unable to verify the pre-restore ${field} safety copy.`);
          }
        }
        // Track the attempted publication too: rename can succeed before a
        // subsequent operation (e.g. chmod) reports an error.
        published.push({ target: item.target, saved });
        copyFileAtomicPrivate(join(inspection.snapshotDir, item.source), item.target, staged => {
          const text = readOperatorText(staged);
          if (item === template) checkSystemPrompt(text);
          else if (inspection.manifest.version !== 2 || policyDigest(staged) !== inspection.manifest.policySha256) {
            throw new Error('System policy integrity check failed.');
          }
        });
      }
      beforeRemoval = sidecars.map(statSidecar);
      phase = 'sidecars';
      removeSqliteSidecars(targetDatabase);
      phase = 'database';
      replaceFileAtomic(stagedDbPath, targetDatabase);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const denied = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      // Windows can refuse to unlink an open WAL before anything is removed.
      // Only roll back documents if every companion is still intact. A partial
      // deletion or ambiguous I/O failure must leave the publishing marker.
      const hadSidecars = beforeRemoval.some(Boolean);
      const canRollBack = phase === 'documents'
        || (phase === 'database' && !hadSidecars)
        || (phase === 'sidecars' && denied && hadSidecars
          && sidecars.every((suffix, i) => unchangedFile(beforeRemoval[i], statSidecar(suffix))));
      const current = statSync(targetDatabase, { bigint: true, throwIfNoEntry: false });
      if (canRollBack && unchangedFile(original, current) && lstatIfExists(stagedDbPath)) {
        for (const { target, saved } of published.reverse()) {
          if (saved) {
            const previous = readFileSync(saved);
            if (!lstatIfExists(target) || !readFileSync(target).equals(previous)) copyFileAtomicPrivate(previous, target);
            if (!readFileSync(target).equals(previous)) throw new Error('Could not verify document rollback.');
          } else {
            rmSync(target, { force: true });
            if (lstatIfExists(target)) throw new Error('Could not verify document removal.');
          }
        }
        locks.verified();
      }
      if (process.platform === 'win32' && denied) {
        throw new Error(
          `Cannot replace "${targetDatabase}" (${code}). Close open database connections and check write permissions before restoring.`,
          { cause: error },
        );
      }
      throw error;
    }
    stagedDbPath = undefined;
    setPrivateMode(targetDatabase, 0o600);

    // Restore config.json and personaFile atomically with 0600 mode.
    for (const item of plannedFiles) {
      if (sameConfigPath(item.target, targetDatabase) || item === policy || item === template) continue;
      const srcPath = join(inspection.snapshotDir, ...item.source.split('/'));
      ensurePrivateSubdir(dirname(item.target), configBase);
      copyFileAtomicPrivate(item.source === 'config.json' && configBytes ? configBytes : srcPath, item.target);
    }

    // Restore drawings/ and (for v2 snapshots) apps-data/, clearing stale files when rolling back to an empty snapshot tree.
    let restoredDrawings: { instances: string[]; count: number; bytes: number } = { instances: [], count: 0, bytes: 0 };
    if (hasDrawingsSrc) {
      restoredDrawings = restoreTree(drawingsSrc, targetDrawingsDir, configBase, isCredential, { label: 'drawings' });
    } else if (willClearEmptyDrawings && existsSync(targetDrawingsDir)) {
      assertNoSymlinkBetween(configBase, targetDrawingsDir, 'drawings directory');
      cleanDirectoryPreservingCredentials(targetDrawingsDir, isCredential);
    }

    let restoredAppsData: { instances: string[]; count: number; bytes: number } = { instances: [], count: 0, bytes: 0 };
    if (inspection.manifest.version === 2) {
      if (hasAppsDataSrc) {
        restoredAppsData = restoreTree(appsDataSrc, targetAppsDataDir, configBase, isCredential, {
          label: 'apps-data',
          verifySqlite: true,
        });
      } else if (willClearEmptyAppsData && existsSync(targetAppsDataDir)) {
        assertNoSymlinkBetween(configBase, targetAppsDataDir, 'appsDataDirectory');
        cleanDirectoryPreservingCredentials(targetAppsDataDir, isCredential);
      }
    }

    const installed = statSync(targetDatabase, { bigint: true });
    if (installed.ino !== staged.ino || installed.dev !== staged.dev) throw new Error('Database replacement failed verification.');
    const restored = new DatabaseSync(targetDatabase);
    try { rebindRestoredDrawings(restored, targetDrawingsDir, willClearEmptyDrawings); }
    finally { restored.close(); }

    verifySqliteIntegrity(targetDatabase, 'Restored database', true);
    for (const item of plannedFiles.slice(1)) {
      const expected = item.source === 'config.json' && configBytes ? configBytes : readFileSync(join(inspection.snapshotDir, item.source));
      if (!readFileSync(item.target).equals(expected)) throw new Error(`Restored file failed verification: ${item.target}`);
    }
    verifyRestoredTree(drawingsSrc, targetDrawingsDir, inspection.drawings, isCredential);
    if (inspection.version === 2) verifyRestoredTree(appsDataSrc, targetAppsDataDir, inspection.appsData, isCredential);
    locks.verified();

    return {
      dryRun: false,
      restored: true,
      snapshotDir: inspection.snapshotDir,
      version: inspection.version,
      createdAt: inspection.createdAt,
      configPath: resolvedConfigPath,
      targetDatabase,
      targetSocket,
      targetAppsDirectory: targetAppsDir,
      ...(safetyBackupDir !== undefined ? { safetyBackupDir } : {}),
      files: plannedFiles,
      drawings: {
        targetDir: targetDrawingsDir,
        count: restoredDrawings.count,
        bytes: restoredDrawings.bytes,
      },
      appsData: {
        targetDir: targetAppsDataDir,
        instances: restoredAppsData.instances,
        count: restoredAppsData.count,
        bytes: restoredAppsData.bytes,
      },
      installedApps: inspection.installedApps.map(entry => ({ ...entry })),
      missingApps,
      warnings,
      excluded: [...inspection.manifest.excluded],
      integrityOk: true,
    };
  } finally {
    try {
      if (stagedDbPath) {
        removeSqliteSidecars(stagedDbPath);
        rmSync(stagedDbPath, { force: true });
      }
    } finally {
      unlockLease();
    }
  }
}

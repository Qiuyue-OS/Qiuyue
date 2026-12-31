import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';

const NAMED_PIPE_RE = /^\\\\[.?]\\pipe\\/i;
const WINDOWS_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Strip Windows verbatim extended-length prefixes (`\\?\C:\...` -> `C:\...`,
 * `\\?\UNC\host\share\...` -> `\\host\share\...`) for canonical comparisons and
 * deterministic Named Pipe hashing. Leaves device/volume namespaces untouched.
 */
export function stripWindowsVerbatimPrefix(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return path;
  if (/^\\\\\?\\UNC\\/i.test(path)) return `\\\\${path.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:(?:\\|$)/.test(path)) return path.slice(4);
  return path;
}

function canonicalPath(path: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = platform === process.platform
    ? resolve(path)
    : platform === 'win32'
      ? win32.resolve(path)
      : posix.resolve(path);
  let real = resolved;
  if (platform === process.platform) {
    try {
      real = realpathSync(resolved);
    } catch {
      const stripped = stripWindowsVerbatimPrefix(resolved, platform);
      if (stripped !== resolved) {
        try { real = realpathSync(stripped); } catch { real = stripped; }
      }
    }
  }
  return stripWindowsVerbatimPrefix(real, platform);
}

export function sameLexicalPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const sa = stripWindowsVerbatimPrefix(a, platform);
  const sb = stripWindowsVerbatimPrefix(b, platform);
  return platform === 'win32' ? sa.toLowerCase() === sb.toLowerCase() : sa === sb;
}

export function configPathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = canonicalPath(path, platform);
  return platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function sameConfigPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return configPathKey(a, platform) === configPathKey(b, platform);
}

export function isNamedPipe(endpoint: string): boolean {
  return NAMED_PIPE_RE.test(endpoint);
}

/**
 * Map a config socket path to a platform-appropriate Node `net` IPC endpoint.
 * On POSIX, keeps the Unix domain socket path unchanged.
 * On Windows, deterministically maps filesystem paths to a Named Pipe so
 * `config.json` remains portable across OSes without triggering Windows Firewall.
 */
export function controlEndpoint(socketPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return socketPath;
  if (isNamedPipe(socketPath)) return socketPath;
  const resolved = platform === process.platform ? resolve(socketPath) : win32.resolve(socketPath);
  const normalized = stripWindowsVerbatimPrefix(resolved, platform).toLowerCase();
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\qiuyue-control-${digest}`;
}

/**
 * Apply POSIX private permissions (`0600` / `0700`) where supported.
 * Windows relies on per-user NTFS ACLs rather than POSIX mode bits.
 */
export function setPrivateMode(path: string, mode: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return;
  chmodSync(path, mode);
}

function sleepSyncMs(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/**
 * Atomically replace `destPath` with `tempPath`.
 * On Windows, briefly retries transient `EPERM`/`EBUSY`/`EACCES` locks from AV scanners or concurrent readers.
 */
export function replaceFileAtomic(
  tempPath: string,
  destPath: string,
  platform: NodeJS.Platform = process.platform,
  rename: (oldPath: string, newPath: string) => void = renameSync,
): void {
  if (platform !== 'win32') {
    rename(tempPath, destPath);
    return;
  }
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      rename(tempPath, destPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!WINDOWS_RETRYABLE_RENAME_CODES.has(code) || attempt === maxAttempts) {
        throw error;
      }
      sleepSyncMs(15 * attempt);
    }
  }
}

/**
 * Publish a temporary file into `destPath`.
 * When `overwrite` is false, guarantees race-safe creation that fails with `EEXIST` if the file appeared concurrently.
 */
export function publishNewFile(
  tempPath: string,
  destPath: string,
  overwrite: boolean,
  platform: NodeJS.Platform = process.platform,
): void {
  if (overwrite) {
    replaceFileAtomic(tempPath, destPath, platform);
    return;
  }
  try {
    linkSync(tempPath, destPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (platform === 'win32' && (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'EINVAL')) {
      const data = readFileSync(tempPath);
      mkdirSync(dirname(destPath), { recursive: true });
      const fd = openSync(destPath, 'wx', 0o600);
      try {
        writeFileSync(fd, data);
      } catch (writeErr) {
        try { rmSync(destPath, { force: true }); } catch { /* ignore */ }
        throw writeErr;
      } finally {
        closeSync(fd);
      }
      return;
    }
    throw error;
  }
}

export interface NpmInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

/**
 * Resolve a shell-free `npm` invocation that prefers the `npm-cli.js` bundled
 * beside `process.execPath` (bundled Node 24 in desktop/portable distributions),
 * avoiding Windows `npm.cmd` `EINVAL` issues under `spawnSync(..., { shell: false })`.
 */
export function resolveNpmInvocation(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NpmInvocation {
  const execDir = dirname(execPath);
  const candidates = [
    join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { command: execPath, prefixArgs: [candidate] };
    }
  }
  const npmExecPath = env.npm_execpath;
  if (npmExecPath && /\.(?:[cm]?js)$/i.test(npmExecPath) && existsSync(npmExecPath)) {
    return { command: execPath, prefixArgs: [npmExecPath] };
  }
  return {
    command: platform === 'win32' ? 'npm.cmd' : 'npm',
    prefixArgs: [],
  };
}

/**
 * Locate pre-built offline official App packages (staged in desktop/portable distributions).
 */
export function resolveBundledAppsDir(
  repoRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = env.QIUYUE_BUNDLED_APPS_DIR?.trim();
  if (fromEnv) {
    const resolved = resolve(fromEnv);
    if (existsSync(resolved)) return resolved;
  }
  if (repoRoot) {
    const candidate = join(resolve(repoRoot), 'bundled-apps');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Probe whether `ffmpeg` is available on the host PATH. */
export function isFfmpegAvailable(): boolean {
  const res = spawnSync('ffmpeg', ['-version'], {
    stdio: 'ignore',
    shell: false,
    timeout: 3000,
    windowsHide: true,
  });
  return !res.error && res.status === 0;
}

/** Credential writes always create a private file, including when replacing a permissive one. */
export function writePrivate(path: string, text: string | ((writeId: string) => string), options: { durable?: boolean } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const writeId = randomUUID();
  const temp = `${path}.${writeId}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, typeof text === 'function' ? text(writeId) : text);
      if (options.durable) fsyncSync(fd);
    } finally { closeSync(fd); }
    setPrivateMode(temp, 0o600);
    replaceFileAtomic(temp, path);
    if (options.durable) syncDirectory(dirname(path));
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Persist a new credential or key directory entry where the filesystem supports it. */
export function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const dir = openSync(path, 'r');
  try { fsyncSync(dir); }
  catch (error) {
    if (!['EINVAL', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally { closeSync(dir); }
}

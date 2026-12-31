import { vaultKeyFile } from './vault-key-file.js';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import { stripWindowsVerbatimPrefix } from './platform-io.js';

export function isOAuthFilename(name: string): boolean {
  return /^credentials\.oauth\.json(?:\..*)?$/i.test(name);
}

function isVaultFilename(name: string) {
  return /^(?:qiuyue-vault\.key|credentials\.vault\.json(?:\..*)?|.*\.qvault(?:\.[\da-f-]+\.tmp)?)$/i.test(name);
}

/** Also used on normalized snapshot paths before any target files are touched. */
export function rejectOAuthPath(path: string) {
  if (isVaultFilename(win32.basename(path))) throw new Error('Choose a file separate from the credential vault and its archives.');
  if (isOAuthFilename(win32.basename(path))) {
    throw new Error('credentials.oauth.json and its sidecars are reserved for OAuth. Move the ordinary file and update the configuration first.');
  }
}

export function isSensitiveFilename(name: string): boolean {
  return isOAuthFilename(name) || isVaultFilename(name) || /^(?:credentials(?:\.[^/\\]+)?\.json(?:\.lock|\.[\da-f-]+\.tmp)?|\.env(?:\..+)?)$/i.test(name);
}

function resolveThroughExistingAncestor(resolved: string): string {
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    let exists = false;
    try {
      lstatSync(cursor);
      exists = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved;
    }
    if (exists) break;
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    trailing.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    const realAncestor = realpathSync(cursor);
    return trailing.length > 0 ? join(realAncestor, ...trailing) : realAncestor;
  } catch {
    return resolved;
  }
}

export function createCredentialGuard(
  credentialsFiles: string | readonly string[],
  platform: NodeJS.Platform = process.platform,
): (candidate: string) => boolean {
  const inputs = typeof credentialsFiles === 'string' ? [credentialsFiles] : credentialsFiles;
  const protectedPaths = new Set<string>();
  const protectedFiles = new Set<string>();
  const onHostPlatform = platform === process.platform;
  const resolvePath = (path: string) => (onHostPlatform ? resolve(path) : platform === 'win32' ? win32.resolve(path) : posix.resolve(path));
  const baseName = (path: string) => (platform === 'win32' ? win32.basename(path) : onHostPlatform ? basename(path) : posix.basename(path));
  const pathKey = (path: string) => {
    const stripped = stripWindowsVerbatimPrefix(path, platform);
    return platform === 'win32' ? stripped.toLowerCase() : stripped;
  };
  const identity = (path: string) => {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  };
  const paths = platform === 'win32' ? win32 : posix;
  const files = inputs.filter(Boolean).flatMap(file => {
    const oauth = paths.join(paths.dirname(file), 'credentials.oauth.json');
    return [file, file + '.lock', oauth, oauth + '.lock', paths.join(paths.dirname(file), 'credentials.vault.json')];
  });
  const key = onHostPlatform && vaultKeyFile();
  if (key) files.push(key);
  for (const credFile of new Set(files)) {
    const resolvedCred = resolvePath(credFile);
    protectedPaths.add(pathKey(resolvedCred));
    if (onHostPlatform) {
      protectedPaths.add(pathKey(resolveThroughExistingAncestor(resolvedCred)));
      try {
        if (existsSync(resolvedCred)) {
          const real = realpathSync(resolvedCred);
          protectedPaths.add(pathKey(real));
          protectedFiles.add(identity(real));
        }
      } catch { /* ignore */ }
    }
  }
  return (candidate: string) => {
    const resolved = resolvePath(candidate);
    if (protectedPaths.has(pathKey(resolved))) return true;
    if (isSensitiveFilename(baseName(resolved))) return true;
    if (onHostPlatform) {
      if (protectedPaths.has(pathKey(resolveThroughExistingAncestor(resolved)))) return true;
      try {
        if (existsSync(resolved)) {
          const real = realpathSync(resolved);
          if (protectedPaths.has(pathKey(real)) || isSensitiveFilename(baseName(real)) || protectedFiles.has(identity(real))) return true;
        }
      } catch { /* ignore */ }
    }
    return false;
  };
}

/** A former credentialsFile can have any name after rotation. Recognize the whole v1
 * document, never words in prose, and never forward JSON parser excerpts. */
export function assertNotCredentialDocument(text: string): void {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return;
  let value: unknown;
  try { value = JSON.parse(trimmed); } catch { return; }
  if (value && typeof value === 'object' && ('qiuyueVault' in value || 'qiuyueArchive' in value
    || ('wrapped' in value && 'state' in value && 'primary' in value && 'provider' in value))) {
    throw new Error('Choose a text file separate from the credential vault.');
  }
  if (value && typeof value === 'object' && 'version' in value && (value.version === 1 || value.version === 2) &&
    (('credentials' in value && value.credentials && typeof value.credentials === 'object' && !Array.isArray(value.credentials))
      || ('accounts' in value && value.accounts && typeof value.accounts === 'object' && ('openai-chatgpt' in value.accounts || 'extAgentHostId' in value)))) {
    throw new Error('Choose a text file separate from credentials.');
  }
}

export function readOperatorText(path: string, protectedFile?: (path: string) => boolean): string {
  if (protectedFile?.(path)) throw new Error('Choose a text file separate from credentials.');
  const text = readFileSync(path, 'utf8');
  assertNotCredentialDocument(text);
  return text;
}

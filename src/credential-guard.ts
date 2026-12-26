import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';

export function isSensitiveFilename(name: string): boolean {
  return /^(?:credentials(?:\.[^/]+)?\.json|\.env(?:\..+)?)$/i.test(name);
}

export function createCredentialGuard(credentialsFiles: string | readonly string[]): (candidate: string) => boolean {
  const inputs = typeof credentialsFiles === 'string' ? [credentialsFiles] : credentialsFiles;
  const protectedPaths = new Set<string>();
  const protectedFiles = new Set<string>();
  const identity = (path: string) => {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  };
  for (const credFile of inputs) {
    if (!credFile) continue;
    const resolvedCred = resolve(credFile);
    protectedPaths.add(resolvedCred);
    try {
      if (existsSync(resolvedCred)) {
        protectedPaths.add(realpathSync(resolvedCred));
        protectedFiles.add(identity(resolvedCred));
      }
    } catch { /* ignore */ }
  }
  return (candidate: string) => {
    const resolved = resolve(candidate);
    if (protectedPaths.has(resolved)) return true;
    if (isSensitiveFilename(basename(resolved))) return true;
    try {
      if (existsSync(resolved)) {
        const real = realpathSync(resolved);
        if (protectedPaths.has(real) || isSensitiveFilename(basename(real)) || protectedFiles.has(identity(real))) return true;
      }
    } catch { /* ignore */ }
    return false;
  };
}

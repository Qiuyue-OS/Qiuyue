import { readFileSync } from 'node:fs';

let cachedPackageVersion: string | undefined;

export function readAppVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      cachedPackageVersion = parsed.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Fall back when package.json cannot be read.
  }
  cachedPackageVersion = '0.0.0';
  return cachedPackageVersion;
}

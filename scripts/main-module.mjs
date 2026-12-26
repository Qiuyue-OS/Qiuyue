import { realpathSync } from 'node:fs';
import { posix, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Strip Windows verbatim extended-length prefixes (`\\?\C:\...` -> `C:\...`,
 * `\\?\UNC\host\share\...` -> `\\host\share\...`) for canonical entry comparisons.
 *
 * @param {string} filePath
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function stripWindowsVerbatimPrefix(filePath, platform = process.platform) {
  if (platform !== 'win32') return filePath;
  if (/^\\\\\?\\UNC\\/i.test(filePath)) return `\\\\${filePath.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:(?:\\|$)/.test(filePath)) return filePath.slice(4);
  return filePath;
}

/**
 * @param {string} filePath
 * @param {NodeJS.Platform} platform
 * @returns {string}
 */
function normalizeEntryPath(filePath, platform) {
  const stripped = stripWindowsVerbatimPrefix(filePath, platform);
  return platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/**
 * Return true when `moduleUrl` (`import.meta.url`) is the directly executed CLI entry point.
 * Resolves symlinks via `realpath` so symlinked script invocations run reliably on POSIX,
 * handles Windows `\\?\` verbatim prefixes and case-insensitive paths, and returns false
 * when imported by tests or other scripts.
 *
 * @param {string} moduleUrl
 * @param {string | undefined} [argv1]
 * @param {NodeJS.Platform} [platform]
 * @param {(filePath: string) => string} [realpath]
 * @returns {boolean}
 */
export function isMainScript(
  moduleUrl,
  argv1 = process.argv[1],
  platform = process.platform,
  realpath = filePath => realpathSync(filePath),
) {
  if (!argv1) return false;
  const resolvePath = platform === process.platform
    ? resolve
    : platform === 'win32'
      ? win32.resolve
      : posix.resolve;
  const toPath = url => fileURLToPath(url, { windows: platform === 'win32' });
  const toHref = filePath => pathToFileURL(filePath, { windows: platform === 'win32' }).href;
  const resolvedArgv = resolvePath(argv1);
  const strippedArgv = stripWindowsVerbatimPrefix(resolvedArgv, platform);
  try {
    const modulePath = realpath(toPath(moduleUrl));
    let entryPath;
    try {
      entryPath = realpath(resolvedArgv);
    } catch (error) {
      if (strippedArgv !== resolvedArgv) {
        entryPath = realpath(strippedArgv);
      } else {
        throw error;
      }
    }
    return normalizeEntryPath(modulePath, platform) === normalizeEntryPath(entryPath, platform);
  } catch {
    try {
      if (normalizeEntryPath(toPath(moduleUrl), platform) === normalizeEntryPath(strippedArgv, platform)) {
        return true;
      }
    } catch { /* fall through to URL href comparison */ }
    try {
      return toHref(strippedArgv) === moduleUrl;
    } catch {
      return false;
    }
  }
}

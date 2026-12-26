import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sameLexicalPath } from '../platform-io.js';

export const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeSnapshotId(id: string): boolean {
  return Boolean(id) && SAFE_SNAPSHOT_ID_RE.test(id) && id !== '.' && id !== '..' && !id.includes('..');
}

export function backupsDirectoryForConfig(configPath: string): string {
  return resolve(dirname(configPath), 'data', 'backups');
}

export class SnapshotPathError extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message);
    this.name = 'SnapshotPathError';
  }
}

/**
 * Validate a snapshot ID and resolve its directory strictly inside `backupsDir` without
 * following symlinks. Uses platform-aware lexical comparison on real paths so Windows
 * verbatim prefixes or casing do not cause false rejections while still blocking escapes.
 */
export function resolveSafeSnapshotDir(
  backupsDir: string,
  id: string,
): { realRoot: string; snapshotDir: string } {
  if (!isSafeSnapshotId(id)) {
    throw new SnapshotPathError(400, 'Invalid snapshot ID. / 无效的生命快照名称。');
  }
  if (!existsSync(backupsDir)) {
    throw new SnapshotPathError(404, 'Backup directory does not exist. / 备份目录不存在。');
  }
  const rootStat = lstatSync(backupsDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SnapshotPathError(400, 'Backup directory is unsafe or not a directory.');
  }
  const realRoot = realpathSync(backupsDir);
  const candidate = join(realRoot, id);
  if (!existsSync(candidate)) {
    throw new SnapshotPathError(404, `Life Snapshot "${id}" was not found. / 未找到生命快照「${id}」。`);
  }
  const snapStat = lstatSync(candidate);
  if (snapStat.isSymbolicLink() || !snapStat.isDirectory()) {
    throw new SnapshotPathError(400, 'Snapshot path must be a regular directory.');
  }
  const realSnap = realpathSync(candidate);
  if (!sameLexicalPath(dirname(realSnap), realRoot)) {
    throw new SnapshotPathError(400, 'Snapshot path escapes the backup directory.');
  }
  return { realRoot, snapshotDir: candidate };
}

/** Verify that `dirPath` is a real directory with no symlink components in its path. */
export function isRealDirectoryPath(dirPath: string): boolean {
  const resolved = resolve(dirPath);
  return lstatSync(resolved).isDirectory() && sameLexicalPath(realpathSync(resolved), resolved);
}

export interface VerifiedFileReadOptions {
  maxBytes: number;
  minBytes?: number;
  nonBlock?: boolean;
  validateSize?: (size: number) => boolean;
}

/**
 * Read a single-link regular file without following symlinks, verifying inode identity,
 * size bounds, and pre/post read timestamps to prevent TOCTOU swaps or unbounded reads.
 */
export function readVerifiedRegularFile(
  filePath: string,
  options: VerifiedFileReadOptions,
): Buffer | undefined {
  const resolved = resolve(filePath);
  const stat = lstatSync(resolved, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !sameLexicalPath(realpathSync(resolved), resolved)) {
    return undefined;
  }
  const minBytes = BigInt(options.minBytes ?? 0);
  const maxBytes = BigInt(options.maxBytes);
  const flags = constants.O_RDONLY
    | (constants.O_NOFOLLOW ?? 0)
    | (options.nonBlock ? (constants.O_NONBLOCK ?? 0) : 0);
  const fd = openSync(resolved, flags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile()
      || opened.nlink !== 1n
      || opened.dev !== stat.dev
      || opened.ino !== stat.ino
      || opened.size !== stat.size
      || opened.mtimeNs !== stat.mtimeNs
      || opened.ctimeNs !== stat.ctimeNs
      || opened.size < minBytes
      || opened.size > maxBytes
    ) {
      return undefined;
    }
    const size = Number(opened.size);
    if (options.validateSize && !options.validateSize(size)) return undefined;
    // A file that grows after fstat must never enlarge the allocation or the read.
    const data = Buffer.alloc(size);
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      if (!count) return undefined;
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      after.size !== opened.size
      || after.mtimeNs !== opened.mtimeNs
      || after.ctimeNs !== opened.ctimeNs
      || after.nlink !== 1n
    ) {
      return undefined;
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

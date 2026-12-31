import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { defineApp, type AppDefinition, type AppManifest } from '../../app-sdk.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import { setPrivateMode } from '../../platform-io.js';

export const DEFAULT_WORKSPACE_MAX_FILE_BYTES = 131_072; // 128 KiB
export const DEFAULT_WORKSPACE_MAX_FILES = 500;
export const DEFAULT_WORKSPACE_MAX_TOTAL_BYTES = 20_971_520; // 20 MiB
export const DEFAULT_WORKSPACE_READ_LIMIT = 8_000;
export const MAX_WORKSPACE_READ_LIMIT = 65_536;
export const MAX_WORKSPACE_PATH_DEPTH = 4;
export const MAX_WORKSPACE_PATH_LENGTH = 160;
export const WORKSPACE_ALLOWED_EXTENSIONS = ['.md', '.txt', '.json', '.csv'] as const;

const ALLOWED_EXTENSION_SET = new Set<string>(WORKSPACE_ALLOWED_EXTENSIONS);
const SAFE_WORKSPACE_PATH_PATTERN = /^[a-zA-Z0-9\u4e00-\u9fff._/-]+$/;
const HEADING_PROBE_BYTES = 4_096;
const MAX_TITLE_CHARS = 120;
const HARD_READ_CEILING_BYTES = 2 * 1024 * 1024; // 2 MiB hard safety cap for reads
const TEMP_FILE_PREFIX = '.workspace-tmp-';

export const WORKSPACE_MANIFEST: AppManifest = {
  management: {
    nameZh: "个人工作区 (Workspace)",
    descriptionZh: "在独立目录中保存和整理 Markdown 笔记、草稿和长期项目文件。",
    operations: {
      workspace_list: { en: "List workspace files", zh: "列出工作区文件" },
      workspace_read: { en: "Read workspace file", zh: "读取工作区文件" },
      workspace_write: { en: "Write workspace file", zh: "写入工作区文件" },
      workspace_delete: { en: "Delete workspace file", zh: "删除工作区文件" }
    },
    fieldsZh: {
      maxFileBytes: { title: "单文件最大字节数", description: "工作区单个 UTF-8 文件允许的最大字节数（默认 131072）。" },
      maxFiles: { title: "最大文件数量", description: "工作区允许保存的文件总数上限（默认 500）。" },
      maxTotalBytes: { title: "工作区总容量上限（字节）", description: "工作区所有文件合并占用的最大字节数（默认 20971520）。" },
      maxBytes: { title: "单次最大响应字节数", description: "" }
    }
  },
  id: 'workspace',
  apiVersion: 3,
  name: 'Personal Workspace',
  version: '1.0.0',
  description:
    'Personal persistent workspace for Markdown notes, drafts, study notebooks, and cross-day pursuit files inside the isolated workspace data directory.',
  category: 'workspace',
  defaultEnabled: true,
  traits: {
    multiInstance: false,
    reload: 'hot',
    essential: false,
  },
  views: [
    {
      id: 'files',
      title: 'Workspace Files',
      titleZh: '工作区文件',
      description: 'Browse personal notes and files written by the digital life.',
      descriptionZh: '浏览数字生命保存的个人笔记与文件。',
      layout: 'list',
      manageCommand: 'view',
    },
  ],
  defaults: {
    maxFileBytes: DEFAULT_WORKSPACE_MAX_FILE_BYTES,
    maxFiles: DEFAULT_WORKSPACE_MAX_FILES,
    maxTotalBytes: DEFAULT_WORKSPACE_MAX_TOTAL_BYTES,
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      maxFileBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max File Size (bytes)',
        description: 'Maximum UTF-8 byte size allowed for a single workspace file (default: 131072).',
      },
      maxFiles: {
        type: 'integer',
        minimum: 1,
        title: 'Max File Count',
        description: 'Maximum number of files allowed in the personal workspace (default: 500).',
      },
      maxTotalBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max Total Workspace Size (bytes)',
        description: 'Maximum combined UTF-8 byte size of all files in the personal workspace (default: 20971520).',
      },
    },
  },
};

export interface WorkspaceConfig {
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
}

export type WorkspaceWriteMode = 'overwrite' | 'append';

export interface WorkspaceFileEntry {
  readonly path: string;
  readonly title?: string;
  readonly bytes: number;
  readonly updatedAt: number;
}

export interface WorkspaceListOptions {
  readonly prefix?: string;
  readonly query?: string;
}

export interface WorkspaceListResult {
  readonly files: WorkspaceFileEntry[];
  readonly total: number;
  readonly totalBytes: number;
}

export interface WorkspaceReadOptions {
  readonly offset?: number;
  readonly limit?: number;
}

export interface WorkspaceReadResult {
  readonly path: string;
  readonly content: string;
  readonly totalChars: number;
  readonly offset: number;
  readonly truncated: boolean;
  readonly nextOffset: number | null;
  readonly bytes: number;
  readonly updatedAt: number;
}

export interface WorkspaceWriteResult {
  readonly path: string;
  readonly bytes: number;
  readonly created: boolean;
  readonly updatedAt: number;
}

export interface WorkspaceDeleteResult {
  readonly path: string;
  readonly deleted: true;
  readonly prunedDirs: string[];
}

export interface WorkspaceViewItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly meta: string;
  readonly updatedAt: number;
}

export interface WorkspaceViewResult {
  readonly items: WorkspaceViewItem[];
  readonly total: number;
  readonly totalBytes: number;
}

export interface WorkspaceManageReadResult extends WorkspaceReadResult {
  readonly id: string;
  readonly title?: string;
}

export interface WorkspaceAppDeps {
  /** Optional callback invoked when the workspace app initializes its store instance. */
  readonly onReady?: (store: WorkspaceStore) => void;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code;
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function positiveIntSetting(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

/** Resolve effective workspace quota settings with defaults. */
export function resolveWorkspaceConfig(settings: Readonly<Record<string, unknown>> = {}): WorkspaceConfig {
  return {
    maxFileBytes: positiveIntSetting(settings.maxFileBytes, DEFAULT_WORKSPACE_MAX_FILE_BYTES),
    maxFiles: positiveIntSetting(settings.maxFiles, DEFAULT_WORKSPACE_MAX_FILES),
    maxTotalBytes: positiveIntSetting(settings.maxTotalBytes, DEFAULT_WORKSPACE_MAX_TOTAL_BYTES),
  };
}

/**
 * Validate a workspace relative file path strictly:
 * - UTF-8 relative path using `/` separators
 * - Allowed characters: `/^[a-zA-Z0-9\u4e00-\u9fff._/-]+$/`
 * - Max length: 160 characters, max depth: 4 segments
 * - Allowed extensions: `.md`, `.txt`, `.json`, `.csv`
 * - Strictly forbids leading `/`, trailing `/`, empty segments, `.`, `..`, backslashes, null bytes, and dotfiles starting with `.`
 */
export function validateWorkspacePath(rawPath: unknown): string {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error('Workspace path must be a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Workspace path must not contain null bytes.');
  }
  if (rawPath.includes('\\')) {
    throw new Error('Workspace path must use "/" separators and must not contain backslashes.');
  }
  if (rawPath.startsWith('/') || isAbsolute(rawPath)) {
    throw new Error('Workspace path must be relative and must not start with "/".');
  }
  if (rawPath.endsWith('/')) {
    throw new Error('Workspace path must point to a file and must not end with "/".');
  }
  if (rawPath.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new Error(`Workspace path must be at most ${MAX_WORKSPACE_PATH_LENGTH} characters.`);
  }
  if (!SAFE_WORKSPACE_PATH_PATTERN.test(rawPath)) {
    throw new Error(
      'Workspace path contains disallowed characters; use letters, digits, CJK characters, ".", "_", "-", and "/".',
    );
  }

  const segments = rawPath.split('/');
  if (segments.length > MAX_WORKSPACE_PATH_DEPTH) {
    throw new Error(`Workspace path depth (${segments.length}) exceeds maximum depth of ${MAX_WORKSPACE_PATH_DEPTH}.`);
  }

  for (const segment of segments) {
    if (!segment) {
      throw new Error('Workspace path must not contain empty path segments.');
    }
    if (segment === '.' || segment === '..' || segment.includes('..')) {
      throw new Error('Workspace path must not contain "." or ".." traversal segments.');
    }
    if (segment.startsWith('.')) {
      throw new Error('Workspace path must not contain hidden dotfiles or directories starting with ".".');
    }
    if (segment.endsWith('.')) {
      throw new Error('Workspace path segments must not end with ".".');
    }
  }

  const filename = segments[segments.length - 1]!;
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex <= 0) {
    throw new Error(
      `Workspace path must include an allowed extension (${WORKSPACE_ALLOWED_EXTENSIONS.join(', ')}).`,
    );
  }
  const ext = filename.slice(dotIndex).toLowerCase();
  if (!ALLOWED_EXTENSION_SET.has(ext)) {
    throw new Error(
      `Unsupported workspace file extension "${ext}". Allowed extensions: ${WORKSPACE_ALLOWED_EXTENSIONS.join(', ')}.`,
    );
  }

  return rawPath;
}

/** Extract the first ATX Markdown heading (`# ...`) from a UTF-8 text snippet, ignoring fenced code blocks. */
export function extractWorkspaceHeading(text: string): string | undefined {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let inFence = false;
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^`{3,}/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(trimmed);
    if (match?.[1]) {
      const heading = match[1].replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
      if (heading) return heading;
    }
  }
  return undefined;
}

function readHeadingFromFile(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase();
  if (ext !== '.md' && ext !== '.txt') return undefined;
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const buffer = Buffer.allocUnsafe(HEADING_PROBE_BYTES);
    const bytesRead = readSync(fd, buffer, 0, HEADING_PROBE_BYTES, 0);
    if (bytesRead <= 0) return undefined;
    return extractWorkspaceHeading(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function readUtf8NoFollow(filePath: string, maxBytes: number): { content: string; bytes: number; updatedAt: number } {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink()) {
    throw new Error('Workspace path must not target a symbolic link.');
  }
  if (!stats.isFile()) {
    throw new Error('Workspace target must be a regular file.');
  }
  if (stats.size > maxBytes) {
    throw new Error(`Workspace file (${stats.size} bytes) exceeds readable size limit (${maxBytes} bytes).`);
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const content = readFileSync(fd, 'utf8');
    return {
      content,
      bytes: stats.size,
      updatedAt: Math.trunc(stats.mtimeMs),
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function atomicWriteFile(targetPath: string, data: Buffer): { bytes: number; updatedAt: number } {
  const parentDir = dirname(targetPath);
  const tmpPath = join(parentDir, `${TEMP_FILE_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    let written = 0;
    while (written < data.byteLength) {
      written += writeSync(fd, data, written, data.byteLength - written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    setPrivateMode(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
    const stat = lstatSync(targetPath);
    return {
      bytes: stat.size,
      updatedAt: Math.trunc(stat.mtimeMs),
    };
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close error */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore temp cleanup error */ }
    throw error;
  }
}

/**
 * Isolated filesystem store confined strictly to a single workspace root directory (`ctx.dataDirectory`).
 * Enforces safe relative paths, symlink rejection via `lstatSync` + `realpathSync`, file/count/total quotas,
 * atomic mode-0600 writes, and mode-0700 directories.
 */
export class WorkspaceStore {
  readonly config: WorkspaceConfig;

  constructor(
    readonly rootDir: string,
    config: Partial<WorkspaceConfig> = {},
  ) {
    this.config = resolveWorkspaceConfig(config as Record<string, unknown>);
  }

  /** Ensure the workspace root exists as a real non-symlink directory (mode 0700) and return its realpath. */
  private ensureRoot(): string {
    try {
      const stats = lstatSync(this.rootDir);
      if (stats.isSymbolicLink()) {
        throw new Error('Workspace root directory must not be a symbolic link.');
      }
      if (!stats.isDirectory()) {
        throw new Error('Workspace root path exists and is not a directory.');
      }
      return realpathSync(this.rootDir);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    setPrivateMode(this.rootDir, 0o700);
    const stats = lstatSync(this.rootDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error('Workspace root directory could not be initialized safely.');
    }
    return realpathSync(this.rootDir);
  }

  /** Resolve an existing workspace root as a real non-symlink directory, or return `undefined` if not yet created. */
  private existingRoot(): string | undefined {
    try {
      const stats = lstatSync(this.rootDir);
      if (stats.isSymbolicLink()) {
        throw new Error('Workspace root directory must not be a symbolic link.');
      }
      if (!stats.isDirectory()) {
        throw new Error('Workspace root path exists and is not a directory.');
      }
      return realpathSync(this.rootDir);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined;
      throw error;
    }
  }

  /**
   * Verify every existing path component inside `realRoot` is free of symlinks and stays strictly inside `realRoot`.
   * Does not create missing directories.
   */
  private inspectTarget(
    realRoot: string,
    relPath: string,
  ): {
    targetPath: string;
    segments: string[];
    exists: boolean;
    existingBytes: number;
  } {
    const segments = relPath.split('/');
    let cursor = realRoot;
    let parentMissing = false;

    for (let i = 0; i < segments.length; i++) {
      cursor = join(cursor, segments[i]!);
      if (!isStrictlyInside(realRoot, cursor)) {
        throw new Error(`Workspace path "${relPath}" escapes the workspace directory.`);
      }
      if (parentMissing) continue;

      const isLeaf = i === segments.length - 1;
      try {
        const stats = lstatSync(cursor);
        if (stats.isSymbolicLink()) {
          throw new Error(`Workspace path "${relPath}" must not traverse or target symbolic links.`);
        }
        const realCursor = realpathSync(cursor);
        if (!isStrictlyInside(realRoot, realCursor)) {
          throw new Error(`Workspace path "${relPath}" escapes the workspace directory.`);
        }
        if (isLeaf) {
          if (!stats.isFile()) {
            throw new Error(`Workspace path "${relPath}" is not a regular file.`);
          }
          return {
            targetPath: realCursor,
            segments,
            exists: true,
            existingBytes: stats.size,
          };
        }
        if (!stats.isDirectory()) {
          throw new Error(`Workspace path "${relPath}" has a non-directory parent segment.`);
        }
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          if (isLeaf) {
            return {
              targetPath: cursor,
              segments,
              exists: false,
              existingBytes: 0,
            };
          }
          parentMissing = true;
          continue;
        }
        throw error;
      }
    }

    return {
      targetPath: cursor,
      segments,
      exists: false,
      existingBytes: 0,
    };
  }

  /** Create any missing parent directories under `realRoot` one segment at a time with mode 0700 and symlink checks. */
  private ensureParentDirs(realRoot: string, relPath: string, segments: readonly string[]): string {
    let cursor = realRoot;
    for (let i = 0; i < segments.length - 1; i++) {
      cursor = join(cursor, segments[i]!);
      if (!isStrictlyInside(realRoot, cursor)) {
        throw new Error(`Workspace path "${relPath}" escapes the workspace directory.`);
      }
      let created = false;
      try {
        const stats = lstatSync(cursor);
        if (stats.isSymbolicLink()) {
          throw new Error(`Workspace path "${relPath}" must not traverse symbolic links.`);
        }
        if (!stats.isDirectory()) {
          throw new Error(`Workspace path "${relPath}" has a non-directory parent segment.`);
        }
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
        mkdirSync(cursor, { mode: 0o700 });
        setPrivateMode(cursor, 0o700);
        created = true;
      }
      const verified = lstatSync(cursor);
      if (verified.isSymbolicLink() || !verified.isDirectory()) {
        throw new Error(`Workspace path "${relPath}" parent directory is unsafe.`);
      }
      const realCursor = realpathSync(cursor);
      if (!isStrictlyInside(realRoot, realCursor)) {
        throw new Error(`Workspace path "${relPath}" escapes the workspace directory.`);
      }
      if (created) {
        setPrivateMode(realCursor, 0o700);
      }
      cursor = realCursor;
    }
    return cursor;
  }

  /** Safely enumerate all valid regular workspace files inside `realRoot`, never following symlinks. */
  private scanFiles(realRoot: string, includeTitles: boolean): WorkspaceFileEntry[] {
    const entries: WorkspaceFileEntry[] = [];
    const walk = (dir: string, relPrefix: string, depth: number) => {
      if (depth >= MAX_WORKSPACE_PATH_DEPTH) return;
      let children: string[];
      try {
        children = readdirSync(dir);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return;
        throw error;
      }
      for (const name of children) {
        if (!name || name.startsWith('.')) continue;
        const fullPath = join(dir, name);
        let stats;
        try {
          stats = lstatSync(fullPath);
        } catch (error) {
          if (isErrno(error, 'ENOENT')) continue;
          throw error;
        }
        if (stats.isSymbolicLink()) continue;

        let realPath: string;
        try {
          realPath = realpathSync(fullPath);
        } catch (error) {
          if (isErrno(error, 'ENOENT')) continue;
          throw error;
        }
        if (!isStrictlyInside(realRoot, realPath)) continue;

        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (stats.isDirectory()) {
          if (SAFE_WORKSPACE_PATH_PATTERN.test(name) && !name.includes('..') && !name.endsWith('.')) {
            walk(realPath, relPath, depth + 1);
          }
          continue;
        }
        if (!stats.isFile()) continue;

        try {
          validateWorkspacePath(relPath);
        } catch {
          continue;
        }

        const title = includeTitles ? readHeadingFromFile(realPath) : undefined;
        entries.push({
          path: relPath,
          ...(title ? { title } : {}),
          bytes: stats.size,
          updatedAt: Math.trunc(stats.mtimeMs),
        });
      }
    };

    walk(realRoot, '', 0);
    entries.sort((a, b) => (b.updatedAt - a.updatedAt) || a.path.localeCompare(b.path));
    return entries;
  }

  /** List workspace files with optional prefix and substring query filters. */
  list(options: WorkspaceListOptions = {}): WorkspaceListResult {
    const realRoot = this.existingRoot();
    if (!realRoot) {
      return { files: [], total: 0, totalBytes: 0 };
    }
    const prefix = typeof options.prefix === 'string' && options.prefix ? options.prefix : undefined;
    const query = typeof options.query === 'string' && options.query.trim() ? options.query.trim().toLowerCase() : undefined;

    const all = this.scanFiles(realRoot, true);
    const files = all.filter(entry => {
      if (prefix && !entry.path.startsWith(prefix)) return false;
      if (query) {
        const pathMatch = entry.path.toLowerCase().includes(query);
        const titleMatch = entry.title ? entry.title.toLowerCase().includes(query) : false;
        if (!pathMatch && !titleMatch) return false;
      }
      return true;
    });
    const totalBytes = files.reduce((sum, item) => sum + item.bytes, 0);
    return {
      files,
      total: files.length,
      totalBytes,
    };
  }

  private readInternal(
    rawPath: string,
    options: WorkspaceReadOptions = {},
  ): { result: WorkspaceReadResult; title?: string } {
    const relPath = validateWorkspacePath(rawPath);
    const offset = options.offset ?? 0;
    const limit = options.limit ?? DEFAULT_WORKSPACE_READ_LIMIT;

    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('offset must be a non-negative integer.');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKSPACE_READ_LIMIT) {
      throw new Error(`limit must be an integer between 1 and ${MAX_WORKSPACE_READ_LIMIT}.`);
    }

    const realRoot = this.existingRoot();
    if (!realRoot) {
      throw new Error(`Workspace file does not exist: ${relPath}`);
    }
    const inspected = this.inspectTarget(realRoot, relPath);
    if (!inspected.exists) {
      throw new Error(`Workspace file does not exist: ${relPath}`);
    }

    const readCap = Math.max(this.config.maxFileBytes, HARD_READ_CEILING_BYTES);
    const { content: fullText, bytes, updatedAt } = readUtf8NoFollow(inspected.targetPath, readCap);
    const ext = extname(relPath).toLowerCase();
    const title = ext === '.md' || ext === '.txt' ? extractWorkspaceHeading(fullText) : undefined;
    const totalChars = fullText.length;
    const chunk = fullText.slice(offset, offset + limit);
    const truncated = offset + chunk.length < totalChars;
    return {
      result: {
        path: relPath,
        content: chunk,
        totalChars,
        offset,
        truncated,
        nextOffset: truncated ? offset + chunk.length : null,
        bytes,
        updatedAt,
      },
      ...(title ? { title } : {}),
    };
  }

  /** Read a workspace file with offset/limit character pagination. */
  read(rawPath: string, options: WorkspaceReadOptions = {}): WorkspaceReadResult {
    return this.readInternal(rawPath, options).result;
  }

  /** Create, overwrite, or append a workspace file atomically while enforcing all configured quotas. */
  write(rawPath: string, content: string, mode: WorkspaceWriteMode = 'overwrite'): WorkspaceWriteResult {
    const relPath = validateWorkspacePath(rawPath);
    if (typeof content !== 'string') {
      throw new Error('Workspace content must be a string.');
    }
    if (mode !== 'overwrite' && mode !== 'append') {
      throw new Error('Workspace write mode must be "overwrite" or "append".');
    }

    const realRoot = this.ensureRoot();
    const inspected = this.inspectTarget(realRoot, relPath);
    const created = !inspected.exists;

    let finalText = content;
    if (mode === 'append' && !created) {
      const readCap = Math.max(this.config.maxFileBytes, HARD_READ_CEILING_BYTES);
      const existing = readUtf8NoFollow(inspected.targetPath, readCap);
      finalText = existing.content + content;
    }

    const payload = Buffer.from(finalText, 'utf8');
    const nextBytes = payload.byteLength;
    if (nextBytes > this.config.maxFileBytes) {
      throw new Error(
        `Workspace file "${relPath}" (${nextBytes} bytes) exceeds maxFileBytes limit (${this.config.maxFileBytes} bytes).`,
      );
    }

    const currentFiles = this.scanFiles(realRoot, false);
    if (created && currentFiles.length + 1 > this.config.maxFiles) {
      throw new Error(
        `Workspace file count limit reached (${this.config.maxFiles} files). Delete unused files before creating "${relPath}".`,
      );
    }

    const currentTotalBytes = currentFiles.reduce((sum, item) => sum + item.bytes, 0);
    const projectedTotalBytes = currentTotalBytes - inspected.existingBytes + nextBytes;
    if (projectedTotalBytes > this.config.maxTotalBytes) {
      throw new Error(
        `Workspace total size (${projectedTotalBytes} bytes) would exceed maxTotalBytes limit (${this.config.maxTotalBytes} bytes).`,
      );
    }

    const parentDir = this.ensureParentDirs(realRoot, relPath, inspected.segments);
    const targetPath = join(parentDir, inspected.segments[inspected.segments.length - 1]!);
    if (!isStrictlyInside(realRoot, targetPath)) {
      throw new Error(`Workspace path "${relPath}" escapes the workspace directory.`);
    }

    // Re-check target immediately prior to atomic swap to block late symlink replacement.
    try {
      const preStat = lstatSync(targetPath);
      if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new Error(`Workspace path "${relPath}" is not a safe regular file.`);
      }
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }

    const { bytes, updatedAt } = atomicWriteFile(targetPath, payload);
    return {
      path: relPath,
      bytes,
      created,
      updatedAt,
    };
  }

  /** Delete a workspace file and prune any empty parent subdirectories strictly inside the workspace root. */
  delete(rawPath: string): WorkspaceDeleteResult {
    const relPath = validateWorkspacePath(rawPath);
    const realRoot = this.existingRoot();
    if (!realRoot) {
      throw new Error(`Workspace file does not exist: ${relPath}`);
    }
    const inspected = this.inspectTarget(realRoot, relPath);
    if (!inspected.exists) {
      throw new Error(`Workspace file does not exist: ${relPath}`);
    }

    unlinkSync(inspected.targetPath);

    const prunedDirs: string[] = [];
    let currentDir = dirname(inspected.targetPath);
    while (currentDir !== realRoot && isStrictlyInside(realRoot, currentDir)) {
      let stats;
      try {
        stats = lstatSync(currentDir);
      } catch {
        break;
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) break;
      const remaining = readdirSync(currentDir);
      if (remaining.length > 0) break;
      rmdirSync(currentDir);
      prunedDirs.push(relative(realRoot, currentDir).split('\\').join('/'));
      currentDir = dirname(currentDir);
    }

    return {
      path: relPath,
      deleted: true,
      prunedDirs,
    };
  }

  /** Operator read-only view projection for WebUI/CLI browsing (never executes external code, ADR-0020). */
  view(args: Record<string, unknown> = {}): WorkspaceViewResult {
    const prefix = typeof args.prefix === 'string' ? args.prefix : undefined;
    const query = typeof args.query === 'string' ? args.query : undefined;
    const offset = args.offset === undefined ? 0 : args.offset;
    const limit = args.limit === undefined ? undefined : args.limit;

    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('offset must be a non-negative integer.');
    }
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) {
      throw new Error('limit must be a positive integer.');
    }

    const listed = this.list({ prefix, query });
    const sliced = limit === undefined ? listed.files.slice(offset) : listed.files.slice(offset, offset + limit);
    const items: WorkspaceViewItem[] = sliced.map(entry => ({
      id: entry.path,
      title: entry.title ?? entry.path,
      subtitle: entry.path,
      meta: `${formatBytes(entry.bytes)} · ${extname(entry.path).toLowerCase()}`,
      updatedAt: entry.updatedAt,
    }));

    return {
      items,
      total: listed.total,
      totalBytes: listed.totalBytes,
    };
  }

  /** Operator read-only single-file preview projection for WebUI/CLI browsing. */
  manageRead(args: Record<string, unknown> = {}): WorkspaceManageReadResult {
    const rawPath = typeof args.path === 'string' ? args.path : typeof args.id === 'string' ? args.id : '';
    if (!rawPath) {
      throw new Error('A workspace file path or id is required.');
    }
    const offset = args.offset === undefined ? undefined : args.offset;
    const limit = args.limit === undefined ? undefined : args.limit;
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)) {
      throw new Error('offset must be a non-negative integer.');
    }
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKSPACE_READ_LIMIT)) {
      throw new Error(`limit must be an integer between 1 and ${MAX_WORKSPACE_READ_LIMIT}.`);
    }
    const { result, title } = this.readInternal(rawPath, {
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return {
      id: result.path,
      ...result,
      ...(title ? { title } : {}),
    };
  }
}

/** Build the unified App SDK v3 definition for the built-in `workspace` singleton App. */
export function createWorkspaceApp(deps?: WorkspaceAppDeps): AppDefinition {
  return defineApp({
    ...WORKSPACE_MANIFEST,
    setup(ctx) {
      const workspace = new WorkspaceStore(ctx.dataDirectory, resolveWorkspaceConfig(ctx.settings));

      ctx.tool({
        name: 'workspace_list',
        description:
          'List files in your personal workspace. Optionally filter by relative path prefix or substring query matching the path or first Markdown heading. Returns file paths, optional titles, sizes, update times, total count, and total bytes.',
        parameters: {
          type: 'object',
          properties: {
            prefix: {
              type: 'string',
              maxLength: MAX_WORKSPACE_PATH_LENGTH,
              description: 'Optional relative path prefix filter, e.g. "notes/" or "pursuits"',
            },
            query: {
              type: 'string',
              maxLength: 200,
              description: 'Optional case-insensitive substring filter matching the relative path or first Markdown heading',
            },
          },
        },
        readOnly: true,
        executionMode: 'parallel',
        review: true,
        execute: (args: { prefix?: string; query?: string } = {}) => workspace.list(args),
      });

      ctx.tool({
        name: 'workspace_read',
        description:
          'Read a UTF-8 text file from your personal workspace with optional offset and limit pagination (default 8000 characters). Returns a sourceId via call.record so remember can cite what you read.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_WORKSPACE_PATH_LENGTH,
              description: 'Safe relative workspace path ending in .md, .txt, .json, or .csv (e.g. "notes/reading-log.md")',
            },
            offset: {
              type: 'integer',
              minimum: 0,
              description: 'Character offset to start reading from; 0 if omitted',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_WORKSPACE_READ_LIMIT,
              description: `Maximum characters to return per chunk; ${DEFAULT_WORKSPACE_READ_LIMIT} if omitted`,
            },
          },
        },
        readOnly: true,
        executionMode: 'parallel',
        review: true,
        experienceKind: 'read',
        execute: (args: { path: string; offset?: number; limit?: number }, call) => {
          const result = workspace.read(args.path, {
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          });
          return call.record('read', result, { origin: 'self' });
        },
      });

      ctx.tool({
        name: 'workspace_write',
        description:
          'Create, overwrite, or append to a UTF-8 file (.md, .txt, .json, .csv) in your personal workspace. Enforces file size, file count, and total byte limits. Use mode="append" to append directly to the end of an existing file.',
        parameters: {
          type: 'object',
          required: ['path', 'content'],
          properties: {
            path: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_WORKSPACE_PATH_LENGTH,
              description:
                'Safe relative workspace path ending in .md, .txt, .json, or .csv (max depth 4, no leading "/", "..", dotfiles, or backslashes)',
            },
            content: {
              type: 'string',
              description: 'UTF-8 text content to write or append',
            },
            mode: {
              type: 'string',
              enum: ['overwrite', 'append'],
              description: 'Write mode: "overwrite" (default) replaces the file, "append" appends to the end of the file',
            },
          },
        },
        readOnly: false,
        experienceKind: 'write',
        execute: (args: { path: string; content: string; mode?: WorkspaceWriteMode }, call) => {
          if (call.reviewing) {
            throw new Error('Workspace writes are not permitted during memory review.');
          }
          const mode: WorkspaceWriteMode = args.mode ?? 'overwrite';
          const written = workspace.write(args.path, args.content, mode);
          const recorded = call.record(
            'write',
            {
              path: written.path,
              mode,
              bytes: written.bytes,
              created: written.created,
              updatedAt: written.updatedAt,
            },
            { origin: 'self' },
          );
          return {
            path: written.path,
            bytes: written.bytes,
            created: written.created,
            updatedAt: written.updatedAt,
            sourceId: recorded.sourceId,
          };
        },
      });

      ctx.tool({
        name: 'workspace_delete',
        description:
          'Delete a file from your personal workspace and prune any empty parent subdirectories left inside the workspace.',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_WORKSPACE_PATH_LENGTH,
              description: 'Safe relative workspace path of the file to delete',
            },
          },
        },
        readOnly: false,
        experienceKind: 'delete',
        execute: (args: { path: string }, call) => {
          if (call.reviewing) {
            throw new Error('Workspace deletions are not permitted during memory review.');
          }
          const deleted = workspace.delete(args.path);
          const recorded = call.record('delete', deleted, { origin: 'self' });
          return {
            ...deleted,
            sourceId: recorded.sourceId,
          };
        },
      });

      ctx.activity({
        activity: 'Write and organize in your personal workspace: notes, drafts, study notebooks, or material for ongoing pursuits',
        tools: ['workspace_list', 'workspace_read', 'workspace_write', 'workspace_delete'],
        instructions:
          'You have a personal workspace for persistent Markdown, text, JSON, and CSV files. Use it for longer structured notes, study notebooks, drafts, or material for multi-day pursuits (use remember with kind="note" for brief daily diary reflections). Use clear relative paths (such as notes/..., drafts/..., or pursuits/...), and cite the returned sourceId in remember when distilling something into long-term memory.',
      });

      ctx.manage?.('view', args => workspace.view(args ?? {}), { readOnly: true });
      ctx.manage?.('read', args => workspace.manageRead(args ?? {}), { readOnly: true });

      ctx.onStart(() => {
        deps?.onReady?.(workspace);
      });
    },
  });
}

/** Built-in registration entry for `AppRegistry`. */
export function createWorkspaceRegistration(deps?: WorkspaceAppDeps): BuiltinAppRegistration {
  return {
    manifest: WORKSPACE_MANIFEST,
    definition: () => createWorkspaceApp(deps),
  };
}

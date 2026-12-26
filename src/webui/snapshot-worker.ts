/** Offline entry point. Run the same inspection and lease-checked restore as the CLI outside the WebUI process. */
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { inspectBackup, restoreOffline } from '../backup.js';
import { errorText } from '../domain.js';

const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function listLifeSnapshots(backupsDir: string) {
  if (!existsSync(backupsDir)) {
    return { backupsDir, items: [] };
  }
  const rootStat = lstatSync(backupsDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Backup directory is unsafe or not a directory.');
  }
  const items: Array<{
    id: string;
    kind: 'backup' | 'safety';
    path: string;
    version: 1 | 2 | null;
    createdAt: string;
    valid: boolean;
    integrityOk: boolean;
    error: string | null;
    databaseBytes: number | null;
    totalBytes: number | null;
    files: string[];
    drawings: { count: number; bytes: number } | null;
    appsData: { instances: string[]; count: number; bytes: number } | null;
    installedApps: { id: string; version?: string; category?: string }[];
    excluded: string[];
  }> = [];
  for (const name of readdirSync(backupsDir)) {
    if (!SAFE_SNAPSHOT_ID_RE.test(name) || name.includes('..')) continue;
    const fullPath = join(backupsDir, name);
    let stat;
    try { stat = lstatSync(fullPath); } catch { continue; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const isNamedSnapshot = name.startsWith('backup-') || name.startsWith('pre-restore-');
    if (!isNamedSnapshot && !existsSync(join(fullPath, 'manifest.json'))) continue;
    const kind: 'backup' | 'safety' = name.startsWith('pre-restore-') ? 'safety' : 'backup';
    try {
      const info = inspectBackup(fullPath);
      let extraBytes = 0;
      try { extraBytes += statSync(join(info.snapshotDir, 'manifest.json')).size; } catch { /* ignore */ }
      for (const rel of info.files) {
        try { extraBytes += statSync(join(info.snapshotDir, ...rel.split('/'))).size; } catch { /* ignore */ }
      }
      items.push({
        id: name,
        kind,
        path: info.snapshotDir,
        version: info.version,
        createdAt: info.createdAt,
        valid: true,
        integrityOk: true,
        error: null,
        databaseBytes: info.databaseBytes,
        totalBytes: info.databaseBytes + info.drawings.bytes + info.appsData.bytes + extraBytes,
        files: info.files,
        drawings: info.drawings,
        appsData: info.appsData,
        installedApps: info.installedApps,
        excluded: info.manifest.excluded,
      });
    } catch (error) {
      items.push({
        id: name,
        kind,
        path: fullPath,
        version: null,
        createdAt: new Date(stat.mtimeMs).toISOString(),
        valid: false,
        integrityOk: false,
        error: errorText(error),
        databaseBytes: null,
        totalBytes: null,
        files: [],
        drawings: null,
        appsData: null,
        installedApps: [],
        excluded: [],
      });
    }
  }
  items.sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
    return b.id.localeCompare(a.id);
  });
  return { backupsDir, items };
}

export type SnapshotRequest = { operation: 'list' } | { operation: 'preview' | 'restore'; id: string };
export type SnapshotReply = { result: Awaited<ReturnType<typeof execute>> } | { error: string };

async function execute(request: SnapshotRequest) {
  const configPath = process.argv[2];
  if (!configPath) throw new Error('Missing configuration path.');
  const root = resolve(dirname(configPath), 'data', 'backups');
  if (request.operation === 'list') return listLifeSnapshots(root);
  const { id, operation } = request;
  if (!id || !SAFE_SNAPSHOT_ID_RE.test(id) || id.includes('..') || (operation !== 'preview' && operation !== 'restore')) {
    throw new Error('Invalid snapshot operation.');
  }
  if (!lstatSync(root).isDirectory()) throw new Error('Unsafe backup directory.');
  const realRoot = realpathSync(root);
  const candidate = join(realRoot, id);
  if (!lstatSync(candidate).isDirectory() || dirname(realpathSync(candidate)) !== realRoot) {
    throw new Error('Unsafe snapshot directory.');
  }
  return restoreOffline(candidate, configPath, operation === 'preview', realRoot);
}

process.on('message', async (request: SnapshotRequest) => {
  let reply: SnapshotReply;
  try { reply = { result: await execute(request) }; }
  catch (error) { reply = { error: errorText(error) }; }
  process.send?.(reply);
});

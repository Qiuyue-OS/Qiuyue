import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import {
  createBackup,
  inspectBackup,
  restoreBackup,
  type BackupManifestV1,
} from '../src/backup.js';
import { daemonLeaseHeld, Store } from '../src/store.js';
import { callControl, handleControl, requestControl, serveControl } from '../src/control.js';
import { event } from './helpers.js';

function collectFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...collectFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function assertPosixMode(path: string, expected: number): void {
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, expected);
  }
}

function writeExternalApp(
  appsDir: string,
  appId: string,
  manifestOverrides: Record<string, unknown> = {},
  poisonMarkerPath?: string,
) {
  const appDir = join(appsDir, appId);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(
    join(appDir, 'app.json'),
    JSON.stringify(
      {
        id: appId,
        apiVersion: 3,
        version: '1.2.3',
        category: 'chat',
        traits: { multiInstance: true },
        ...manifestOverrides,
      },
      null,
      2,
    ),
  );
  // Poisoned runtime module: ADR-0020 requires backup/restore to NEVER import or execute external app code.
  const markerCode = poisonMarkerPath
    ? `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(poisonMarkerPath)}, 'EXECUTED');`
    : '';
  writeFileSync(
    join(appDir, 'index.mjs'),
    `${markerCode}\nthrow new Error('External app code must NEVER be imported during backup or restore');\n`,
  );
}

function setupWorkspace(options: { withExternalApps?: boolean; customCredentialsFile?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-backup-'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const personaFile = 'persona.md';
  const systemPromptFile = 'system-prompt.md';
  const credentialsFile = options.customCredentialsFile ?? 'credentials.json';
  const secretPayload = JSON.stringify({
    version: 1,
    credentials: { MODEL_API_KEY: 'SUPER_SECRET_KEY_NEVER_COPY' },
    changes: [],
  });
  writeFileSync(join(dir, personaFile), '# Resident\nA singer with her own life.\n');
  writeFileSync(join(dir, systemPromptFile), 'Custom system prompt\n{{persona}}\n\n<!-- current-context -->\n');
  writeFileSync(join(dir, credentialsFile), secretPayload, { mode: 0o600 });

  mkdirSync(join(dir, 'data', 'drawings', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'data', 'drawings', 'moon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(dir, 'data', 'drawings', 'sub', 'sketch.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5]));
  // Decoy credential files & symlinks inside drawings/ must NEVER be copied.
  writeFileSync(join(dir, 'data', 'drawings', 'credentials.json'), '{"SECRET":"NO"}');
  writeFileSync(join(dir, 'data', 'drawings', '.env.local'), 'SECRET=NO');
  symlinkSync(join(dir, credentialsFile), join(dir, 'data', 'drawings', 'linked-secret.txt'));

  // External apps & poison check
  const poisonMarker = join(dir, 'poison-executed.flag');
  const appsDir = join(dir, 'apps');
  mkdirSync(appsDir, { recursive: true });
  const extraAppConfig: Record<string, unknown> = {};
  if (options.withExternalApps) {
    writeExternalApp(appsDir, 'snowluma', { version: '2.1.0', category: 'chat' }, poisonMarker);
    writeExternalApp(appsDir, 'minimal-ext', { version: undefined, category: undefined, traits: { multiInstance: false } }, poisonMarker);
    // Non-app / ignored entries in apps/
    writeFileSync(join(appsDir, '.qiuyue-apps.lock.json'), JSON.stringify({ version: 1, apps: {} }));
    mkdirSync(join(appsDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(appsDir, 'broken-app'), { recursive: true });
    writeFileSync(join(appsDir, 'broken-app', 'app.json'), '{not-valid-json');
    // Built-in shadowing dir must be ignored
    writeExternalApp(appsDir, 'drawing', { version: '9.9.9', category: 'creative', traits: { multiInstance: false } });
    // Symlinked external app dir must be ignored
    const outsideApp = join(dir, 'outside-app');
    writeExternalApp(outsideApp, 'linked-app', { version: '0.1.0', category: 'utility', traits: { multiInstance: false } });
    symlinkSync(join(outsideApp, 'linked-app'), join(appsDir, 'linked-app'));

    extraAppConfig.qq_main = { app: 'snowluma', enabled: true };
  }

  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    ...base,
    personaFile,
    systemPromptFile,
    credentialsFile,
    database: 'data/life.sqlite',
    socket: 'data/control.sock',
    appsDirectory: 'apps',
    appsDataDirectory: 'data/apps',
    apps: {
      ...base.apps,
      drawing: {
        ...base.apps.drawing,
        settings: { ...base.apps.drawing.settings, dir: 'data/drawings' },
      },
      ...extraAppConfig,
    },
  }, null, 2));
  const cfg = loadConfig(configPath);
  return { dir, configPath, cfg, poisonMarker, credentialsFile };
}

test('createBackup produces Snapshot v2 with appsData (regular + live WAL SQLite), static installedApps inventory, and strict credentials exclusion', () => {
  const { dir, configPath, cfg, poisonMarker, credentialsFile } = setupWorkspace({ withExternalApps: true });
  const store = new Store(cfg.database, true);

  // Seed per-instance appsDataDirectory with regular files, nested dirs, live WAL SQLite DB, and decoys.
  const qqDataDir = join(dir, 'data', 'apps', 'qq_main');
  const biliDataDir = join(dir, 'data', 'apps', 'bili_main', 'cache');
  mkdirSync(qqDataDir, { recursive: true });
  mkdirSync(biliDataDir, { recursive: true });
  writeFileSync(join(qqDataDir, 'state.json'), JSON.stringify({ cursor: 42 }));
  writeFileSync(join(biliDataDir, 'feed.txt'), 'favorite video notes');
  // Decoys inside appsDataDirectory must NEVER be copied!
  for (const filename of ['credentials.oauth.json', 'credentials.oauth.json.lock', 'credentials.oauth.json.1234.tmp']) {
    writeFileSync(join(qqDataDir, filename), 'SUPER_SECRET_KEY_NEVER_COPY');
  }
  writeFileSync(join(qqDataDir, 'credentials.json'), '{"TOKEN":"SUPER_SECRET_KEY_NEVER_COPY"}');
  writeFileSync(join(qqDataDir, '.env'), 'API_KEY=SUPER_SECRET_KEY_NEVER_COPY');
  symlinkSync(join(dir, credentialsFile), join(qqDataDir, 'linked-cred.json'));

  // Open a live WAL-mode stickers.sqlite and a nested .db WAL database and keep both open during backup!
  const stickersPath = join(qqDataDir, 'stickers.sqlite');
  const stickerDb = new DatabaseSync(stickersPath);
  stickerDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE stickers(id TEXT PRIMARY KEY, desc TEXT NOT NULL);');
  stickerDb.prepare('INSERT INTO stickers VALUES (?, ?)').run('stk:1', 'laughing cat');
  stickerDb.prepare('INSERT INTO stickers VALUES (?, ?)').run('stk:2', 'sleepy moon');
  assert.equal(existsSync(`${stickersPath}-wal`), true, 'live WAL sidecar should exist during hot backup');

  const cacheDbPath = join(biliDataDir, 'index.db');
  const cacheDb = new DatabaseSync(cacheDbPath);
  cacheDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(k TEXT PRIMARY KEY, v TEXT NOT NULL);');
  cacheDb.prepare('INSERT INTO items VALUES (?, ?)').run('bv1', 'live-wal-db-row');

  try {
    const ev = event(store, 'Live WAL event during v2 backup');
    store.writeMemory({ kind: 'note', title: 'Moonlit walk', content: 'Quiet evening by the lake.', importance: 7, sources: [ev.id] }, false);
    const dest = join(dir, 'backups');
    const result = createBackup(configPath, cfg, dest, undefined, store);

    assert.equal(result.manifest.version, 2);
    assert.equal(result.manifest.database.method, 'vacuum-into');
    assert.ok(result.manifest.database.bytes > 0);
    assert.deepEqual(result.manifest.excluded, ['credentialsFile']);
    assert.equal(result.manifest.drawings.count, 2);
    assert.ok(result.manifest.files.includes('config.json'));
    assert.ok(result.manifest.files.includes('persona/persona.md'));
    assert.ok(result.manifest.files.includes('system-prompt/system-prompt.md'));

    // Verify appsData summary and live WAL SQLite (.sqlite and .db) consistency
    assert.deepEqual(result.manifest.appsData.instances, ['bili_main', 'qq_main']);
    assert.equal(result.manifest.appsData.count, 4); // feed.txt, index.db, state.json, stickers.sqlite
    assert.ok(result.manifest.appsData.bytes > 0);

    const backedCacheDbPath = join(result.backupDir, 'apps-data', 'bili_main', 'cache', 'index.db');
    assert.equal(existsSync(backedCacheDbPath), true);
    assert.equal(existsSync(`${backedCacheDbPath}-wal`), false);
    const verifyCacheDb = new DatabaseSync(backedCacheDbPath, { readOnly: true });
    try {
      assert.equal(verifyCacheDb.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      assert.deepEqual(verifyCacheDb.prepare('SELECT k, v FROM items').all().map(r => ({ k: r.k, v: r.v })), [
        { k: 'bv1', v: 'live-wal-db-row' },
      ]);
    } finally {
      verifyCacheDb.close();
    }

    const backedStickersPath = join(result.backupDir, 'apps-data', 'qq_main', 'stickers.sqlite');
    assert.equal(existsSync(backedStickersPath), true);
    assert.equal(existsSync(`${backedStickersPath}-wal`), false, 'transient -wal sidecar must not be copied');
    assert.equal(existsSync(`${backedStickersPath}-shm`), false, 'transient -shm sidecar must not be copied');
    assertPosixMode(backedStickersPath, 0o600);
    assertPosixMode(join(result.backupDir, 'apps-data', 'qq_main'), 0o700);
    assertPosixMode(join(result.backupDir, 'life.sqlite'), 0o600);
    assertPosixMode(join(result.backupDir, 'manifest.json'), 0o600);

    const verifyStickerDb = new DatabaseSync(backedStickersPath, { readOnly: true });
    try {
      assert.equal(verifyStickerDb.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      const rows = verifyStickerDb.prepare('SELECT id, desc FROM stickers ORDER BY id').all();
      assert.deepEqual(rows.map(r => ({ id: r.id, desc: r.desc })), [
        { id: 'stk:1', desc: 'laughing cat' },
        { id: 'stk:2', desc: 'sleepy moon' },
      ]);
    } finally {
      verifyStickerDb.close();
    }

    // Verify static installedApps inventory (ADR-0020: index.mjs NEVER imported!)
    assert.equal(existsSync(poisonMarker), false, 'external app code must NEVER be executed during backup');
    assert.deepEqual(result.manifest.installedApps, [
      { id: 'minimal-ext' },
      { id: 'snowluma', version: '2.1.0', category: 'chat' },
    ]);

    // Verify backed-up life.sqlite contains live WAL data
    const verifyDb = new DatabaseSync(join(result.backupDir, 'life.sqlite'), { readOnly: true });
    try {
      const rows = verifyDb.prepare('SELECT title FROM memories').all();
      assert.deepEqual(rows.map(r => r.title), ['Moonlit walk']);
    } finally {
      verifyDb.close();
    }

    // Security check: credentialsFile, .env, symlinks, and secret values must NEVER appear anywhere in backup.
    const allFiles = collectFiles(result.backupDir);
    assert.ok(!allFiles.some(f => f.includes('credentials') || f.includes('.env') || f.includes('linked-') || f.endsWith('-wal') || f.endsWith('-shm')));
    for (const rel of allFiles) {
      if (rel.endsWith('.sqlite') || rel.endsWith('.png')) continue;
      assert.doesNotMatch(readFileSync(join(result.backupDir, rel), 'utf8'), /SUPER_SECRET_KEY_NEVER_COPY/);
    }

    // Backup destination inside drawingsDir or appsDataDirectory must be refused
    assert.throws(() => createBackup(configPath, cfg, join(dir, 'data', 'drawings', 'nested'), undefined, store), /drawing\.dir/);
    assert.throws(() => createBackup(configPath, cfg, join(dir, 'data', 'apps', 'nested'), undefined, store), /appsDataDirectory/);
    assert.throws(() => createBackup(configPath, cfg, join(dir, 'data', 'apps'), undefined, store), /appsDataDirectory/);
  } finally {
    cacheDb.close();
    stickerDb.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBackup refuses a linked data directory instead of publishing a snapshot without its files', t => {
  for (const relative of ['data/drawings', 'data/apps']) {
    const { dir, configPath, cfg } = setupWorkspace();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    new Store(cfg.database, true).close();
    const target = join(dir, relative);
    mkdirSync(target, { recursive: true });
    renameSync(target, `${target}-elsewhere`);
    symlinkSync(`${target}-elsewhere`, target, 'dir');

    const dest = join(dir, 'backups');
    assert.throws(() => createBackup(configPath, cfg, dest), /symbolic link/, relative);
    assert.deepEqual(readdirSync(dest), [], 'no partial snapshot stays behind');
  }
});

test('createBackup still lists installed apps when appsDirectory is a link', t => {
  const { dir, configPath, cfg } = setupWorkspace({ withExternalApps: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  new Store(cfg.database, true).close();
  renameSync(join(dir, 'apps'), join(dir, 'apps-elsewhere'));
  symlinkSync(join(dir, 'apps-elsewhere'), join(dir, 'apps'), 'dir');

  const result = createBackup(configPath, cfg, join(dir, 'backups'));
  assert.deepEqual(result.manifest.installedApps.map(app => app.id), ['minimal-ext', 'snowluma']);
});

test('createBackup rotates oldest backups cleanly when keepCount is set and ignores unrelated directories', async () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  try {
    event(store, 'Seed');
    const dest = join(dir, 'backups');
    mkdirSync(join(dest, 'user-custom-folder'), { recursive: true });
    writeFileSync(join(dest, 'user-custom-folder', 'keep.txt'), 'do not touch');

    const b1 = createBackup(configPath, cfg, dest, 2, store);
    await new Promise(resolve => setTimeout(resolve, 10));
    const b2 = createBackup(configPath, cfg, dest, 2, store);
    await new Promise(resolve => setTimeout(resolve, 10));
    const b3 = createBackup(configPath, cfg, dest, 2, store);

    assert.equal(b1.pruned.length, 0);
    assert.equal(b2.pruned.length, 0);
    assert.equal(b3.pruned.length, 1);
    assert.equal(existsSync(b1.backupDir), false);
    assert.equal(existsSync(b2.backupDir), true);
    assert.equal(existsSync(b3.backupDir), true);
    assert.equal(existsSync(join(dest, 'user-custom-folder', 'keep.txt')), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backup control command works both through live daemon socket and offline via requestControl', async () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Control backup event');
  const outLive = join(dir, 'live-backups');
  const outOffline = join(dir, 'offline-backups');
  const server = await serveControl(cfg.socket, req => handleControl(store, req, undefined, undefined, { config: cfg, configPath }));
  try {
    const live = await callControl(cfg.socket, { args: ['backup', '--out', outLive, '--keep', '1'] }) as { backupDir: string; manifest: { version: number } };
    assert.equal(live.manifest.version, 2);
    assert.equal(existsSync(join(live.backupDir, 'life.sqlite')), true);
  } finally {
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
  try {
    const offline = await requestControl(cfg, { args: ['backup', '--out', outOffline, '--keep', '2'] }, configPath) as { backupDir: string; manifest: { version: number; excluded: string[] } };
    assert.equal(offline.manifest.version, 2);
    assert.deepEqual(offline.manifest.excluded, ['credentialsFile']);
    assert.equal(existsSync(join(offline.backupDir, 'life.sqlite')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot checks are static and treat missing forget watermarks as zero (ADR-0020)', t => {
  const { dir, configPath, cfg, poisonMarker } = setupWorkspace({ withExternalApps: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  const versions = join(dir, 'versions');
  store.setSetting('app:qq_main:cache', ['private entry']);
  store.db.exec("DELETE FROM settings WHERE key='appsForgetCleanupSeq'");
  createBackup(configPath, cfg, versions);
  store.db.exec("DELETE FROM settings WHERE key='forgetSeq'");
  const old = createBackup(configPath, cfg, versions);
  assert.equal(restoreBackup(old.backupDir, configPath, { dryRun: true }).dryRun, true);
  legacyV04(store).forget(event(store, 'private entry').id);
  assert.equal(store.setting('appsForgetCleanupSeq', null), null, 'the static checks never initialize settings');
  store.close();

  assert.throws(() => createBackup(configPath, cfg), /forget cleanup.*pending/i);
  for (const dryRun of [true, false]) {
    assert.throws(() => restoreBackup(old.backupDir, configPath, { dryRun }), /forget cleanup.*pending/i);
  }
  assert.equal(existsSync(join(dir, 'data', 'backups')), false);
  assert.equal(existsSync(poisonMarker), false);
});

test('forget without App settings allows drafts alone but blocks persisted files and distinct restore targets', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  legacyV04(store).forget(event(store, 'unrelated core event').id);
  store.close();
  const instance = join(cfg.appsDataDirectory, 'example');
  const drafts = join(instance, '.staging');
  mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, 'unsent'), 'draft');
  const old = createBackup(configPath, cfg, join(dir, 'old'));
  assert.equal(restoreBackup(old.backupDir, configPath, { dryRun: true }).dryRun, true);

  const cache = join(instance, 'nested', '.staging');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'entry'), 'persisted');
  assert.throws(() => createBackup(configPath, cfg), /forget cleanup.*pending/i);

  // Restore copies both the existing and target data trees and databases into its safety backup.
  const backupConfig = join(old.backupDir, 'config.json');
  const alternate = { ...JSON.parse(readFileSync(backupConfig, 'utf8')), database: 'import.sqlite', appsDataDirectory: 'import-data' };
  writeFileSync(backupConfig, JSON.stringify(alternate));
  const assertBlocked = () => {
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(old.backupDir, configPath, { dryRun }), /forget cleanup.*pending/i);
    }
    assert.equal(existsSync(join(dir, 'data', 'backups')), false);
  };
  assertBlocked();
  rmSync(instance, { recursive: true });
  rmSync(cfg.database);
  const target = new Store(join(dir, alternate.database));
  legacyV04(target).forget(event(target, 'target event').id);
  target.close();
  const targetCache = join(dir, alternate.appsDataDirectory, 'other');
  mkdirSync(targetCache, { recursive: true });
  writeFileSync(join(targetCache, 'entry'), 'target cache');
  assertBlocked();
});

test('a forget committed between backup preflight and VACUUM cannot publish a stale snapshot', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database);
  const source = event(store, 'forgotten before VACUUM');
  store.setSetting('app:example:cache', [source.text]);
  const dest = join(dir, 'versions');
  const old = createBackup(configPath, cfg, dest);
  const mkdir = fs.mkdirSync;
  let pending = true;
  t.mock.method(fs, 'mkdirSync', (...args: Parameters<typeof fs.mkdirSync>) => {
    if (pending && args[0] === dest) {
      pending = false;
      legacyV04(store).forget(source.id);
    }
    return mkdir(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => createBackup(configPath, cfg, dest, 1), /forget cleanup.*pending/i);
    assert.equal(store.setting('forgetSeq'), 1);
    assert.deepEqual(readdirSync(dest).map(name => join(dest, name)), [old.backupDir]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restore rechecks forget cleanup after locking, before creating its safety backup', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database);
  const source = event(store, 'forgotten while acquiring restore locks');
  store.setSetting('app:example:cache', [source.text]);
  const { backupDir } = createBackup(configPath, cfg, join(dir, 'old'));
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === cfg.database + '.restore.lock') legacyV04(store).forget(source.id);
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => restoreBackup(backupDir, configPath), /forget cleanup.*pending/i);
    assert.equal(store.setting('forgetSeq'), 1);
    assert.equal(existsSync(cfg.database + '.restore.lock'), false);
    assert.equal(existsSync(join(dir, 'data', 'backups')), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Life Snapshot v2 excludes staged drafts from backups and safety backups and clears them on restore', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = join(cfg.appsDataDirectory, 'local_main');
  const staging = join(local, '.staging');
  const expired = join(staging, crypto.randomUUID() + '.png');
  const sent = join(local, 'uploads', crypto.randomUUID() + '.png');
  mkdirSync(staging, { recursive: true });
  mkdirSync(join(local, 'uploads'));
  writeFileSync(expired, 'expired draft');
  utimesSync(expired, 0, 0);
  writeFileSync(join(staging, crypto.randomUUID() + '.png'), 'fresh draft');
  writeFileSync(sent, 'sent');
  const onlyDrafts = join(cfg.appsDataDirectory, 'only_drafts', '.staging');
  mkdirSync(onlyDrafts, { recursive: true });
  writeFileSync(join(onlyDrafts, 'private.png'), 'unsent');

  const store = new Store(cfg.database, true);
  const backup = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();
  const summary = { instances: ['local_main'], count: 1, bytes: 4 };
  assert.equal(existsSync(join(backup.backupDir, 'apps-data/local_main/.staging')), false);
  assert.equal(existsSync(join(backup.backupDir, 'apps-data/only_drafts')), false);
  assert.deepEqual(backup.manifest.appsData, summary);
  assert.deepEqual(inspectBackup(backup.backupDir).appsData, summary);
  assert.ok(existsSync(expired), 'taking a snapshot does not modify the source');

  const restored = restoreBackup(backup.backupDir, configPath, { preBackupDir: join(dir, 'before') });
  assert.ok(restored.safetyBackupDir);
  assert.deepEqual(inspectBackup(restored.safetyBackupDir).appsData, summary);
  assert.ok(!collectFiles(restored.safetyBackupDir).some(file => file.includes('.staging')));
  assert.equal(existsSync(staging), false);
  assert.equal(existsSync(onlyDrafts), false);
  assert.equal(readFileSync(sent, 'utf8'), 'sent');
});

test('only the App Instance root .staging directory is excluded from snapshots, safety backups and restore', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const progress = 'example/export/.staging/progress.json';
  const draft = 'example/.staging/draft.png';
  const seed = (root: string, value: string) => {
    mkdirSync(join(root, 'example/.staging'), { recursive: true });
    mkdirSync(join(root, 'example/export/.staging'), { recursive: true });
    writeFileSync(join(root, draft), 'unsent');
    writeFileSync(join(root, progress), value);
  };
  const saved = '{"step":1}';
  seed(cfg.appsDataDirectory, saved);
  const store = new Store(cfg.database);
  const { backupDir, manifest } = createBackup(configPath, cfg, undefined, undefined, store);
  store.close();
  const summary = { instances: ['example'], count: 1, bytes: Buffer.byteLength(saved) };
  assert.deepEqual(manifest.appsData, summary);
  assert.deepEqual(inspectBackup(backupDir).appsData, summary);
  assert.equal(readFileSync(join(backupDir, 'apps-data', progress), 'utf8'), saved);
  assert.equal(existsSync(join(backupDir, 'apps-data', draft)), false);

  // With no existing database or config, the nested file alone must trigger a safety backup.
  const target = join(dir, 'fresh/config.json');
  const apps = join(dir, 'fresh/data/apps');
  seed(apps, '{"step":42}');
  const plan = restoreBackup(backupDir, target, { dryRun: true });
  assert.deepEqual(plan.appsData, { targetDir: apps, ...summary });
  const restored = restoreBackup(backupDir, target);
  assert.deepEqual(restored.appsData, plan.appsData);
  assert.ok(restored.safetyBackupDir);
  assert.equal(readFileSync(join(restored.safetyBackupDir, 'apps-data', progress), 'utf8'), '{"step":42}');
  assert.equal(existsSync(join(restored.safetyBackupDir, 'apps-data', draft)), false);
  assert.equal(readFileSync(join(apps, progress), 'utf8'), saved);
  assert.equal(existsSync(join(apps, draft)), false);
});

test('restoring an older v2 snapshot validates its original manifest but never reinstates staged drafts', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database, true);
  const backup = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();
  const staging = join(backup.backupDir, 'apps-data/local_main/.staging');
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'private.png'), 'draft');
  const manifest = { ...backup.manifest, appsData: { instances: ['local_main'], count: 1, bytes: 5 } };
  writeFileSync(join(backup.backupDir, 'manifest.json'), JSON.stringify(manifest));

  const target = join(dir, 'fresh', 'config.json');
  const residual = join(dir, 'fresh/data/apps/local_main/.staging');
  mkdirSync(residual, { recursive: true });
  writeFileSync(join(residual, 'other.png'), 'local draft');
  const plan = restoreBackup(backup.backupDir, target, { dryRun: true });
  assert.ok(existsSync(join(residual, 'other.png')));
  const restored = restoreBackup(backup.backupDir, target);
  assert.equal(existsSync(residual), false);
  assert.equal(restored.safetyBackupDir, undefined, 'an installation containing only staged drafts has no data to back up');
  assert.deepEqual(restored.appsData, { targetDir: plan.appsData.targetDir, instances: [], count: 0, bytes: 0 });
  assert.deepEqual(plan.appsData, restored.appsData);
  writeFileSync(join(staging, 'private.png'), 'different length');
  assert.throws(() => inspectBackup(backup.backupDir), /apps-data mismatch/);
});

test('inspectBackup validates snapshots and restoreBackup dryRun returns full plan without mutating disk', () => {
  const { dir, configPath, cfg, poisonMarker } = setupWorkspace({ withExternalApps: true });
  const freshParent = mkdtempSync(join(tmpdir(), 'qiuyue-restore-dryrun-'));
  const store = new Store(cfg.database, true);
  const qqDataDir = join(dir, 'data', 'apps', 'qq_main');
  mkdirSync(qqDataDir, { recursive: true });
  writeFileSync(join(qqDataDir, 'prefs.json'), '{"ok":true}');

  try {
    const ev = event(store, 'Dry run memory source');
    store.writeMemory({ kind: 'note', title: 'Dry run note', content: 'Verify dry run plan.', importance: 6, sources: [ev.id] }, false);
    const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);

    const inspected = inspectBackup(snap.backupDir);
    assert.equal(inspected.version, 2);
    assert.equal(inspected.integrityOk, true);
    assert.equal(inspected.drawings.count, 2);
    assert.deepEqual(inspected.appsData.instances, ['qq_main']);
    assert.equal(inspected.appsData.count, 1);
    assert.deepEqual(inspected.installedApps, [
      { id: 'minimal-ext' },
      { id: 'snowluma', version: '2.1.0', category: 'chat' },
    ]);

    const freshTargetDir = join(freshParent, 'new-life');
    const freshConfigPath = join(freshTargetDir, 'config.json');
    const plan = restoreBackup(snap.backupDir, freshConfigPath, { dryRun: true });

    assert.equal(plan.dryRun, true);
    assert.equal(plan.version, 2);
    assert.equal(plan.createdAt, snap.manifest.createdAt);
    assert.equal(plan.targetDatabaseExists, false);
    assert.equal(plan.targetConfigExists, false);
    assert.equal(plan.drawings.count, 2);
    assert.deepEqual(plan.appsData.instances, ['qq_main']);
    assert.equal(plan.appsData.count, 1);
    assert.ok(plan.files.some(f => f.source === 'life.sqlite'));
    assert.ok(plan.files.some(f => f.source === 'config.json' && f.target === freshConfigPath));
    assert.ok(plan.files.some(f => f.source === 'persona/persona.md'));
    assert.ok(plan.files.some(f => f.source === 'system-prompt/system-prompt.md'));
    // Built-ins must NOT be flagged missing; external apps not installed in freshTargetDir/apps MUST be flagged!
    assert.deepEqual(plan.missingApps, ['minimal-ext', 'snowluma']);
    assert.ok(plan.warnings.some(w => w.includes('minimal-ext') && w.includes('snowluma')));
    assert.deepEqual(plan.excluded, ['credentialsFile']);

    // Crucial: dryRun MUST NOT mutate disk at all!
    assert.equal(existsSync(freshTargetDir), false, 'dryRun must not create target directory');
    assert.equal(existsSync(poisonMarker), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(freshParent, { recursive: true, force: true });
  }
});

test('restoreBackup restores v2 snapshot cleanly to a fresh directory, strips snapshot daemon lease, and enforces 0600/0700 modes', () => {
  const { dir, configPath, cfg } = setupWorkspace({ withExternalApps: true });
  const freshDir = mkdtempSync(join(tmpdir(), 'qiuyue-restore-fresh-'));
  const store = new Store(cfg.database, true);
  // Hold a live daemon lease WHILE taking the hot backup so snapshot life.sqlite carries a live PID lease!
  const releaseSourceDaemon = store.acquireDaemon();

  const qqDataDir = join(dir, 'data', 'apps', 'qq_main');
  mkdirSync(qqDataDir, { recursive: true });
  writeFileSync(join(qqDataDir, 'meta.json'), '{"version":3}');
  const stickerDb = new DatabaseSync(join(qqDataDir, 'stickers.sqlite'));
  stickerDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE stickers(id TEXT PRIMARY KEY, tag TEXT);');
  stickerDb.prepare('INSERT INTO stickers VALUES (?, ?)').run('s1', 'starlight');

  try {
    const ev = event(store, 'Fresh restore test event');
    store.writeMemory({ kind: 'note', title: 'Portable Soul', content: 'Moved to a new home cleanly.', importance: 8, sources: [ev.id] }, false);
    const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);

    // Pre-install only `snowluma` in target appsDirectory so `minimal-ext` remains reported in missingApps.
    const targetConfigPath = join(freshDir, 'config.json');
    const targetPoisonMarker = join(freshDir, 'target-poison.flag');
    writeExternalApp(join(freshDir, 'apps'), 'snowluma', { version: '2.1.0', category: 'chat' }, targetPoisonMarker);
    // Pre-create target credentialsFile to verify it is NEVER overwritten or deleted!
    const targetCredPath = join(freshDir, 'credentials.json');
    const targetCredContent = JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'TARGET_OWN_SECRET' }, changes: [] });
    writeFileSync(targetCredPath, targetCredContent, { mode: 0o600 });

    const res = restoreBackup(snap.backupDir, targetConfigPath);
    assert.equal(res.dryRun, false);
    assert.equal(res.restored, true);
    assert.equal(res.version, 2);
    assert.equal(res.integrityOk, true);
    assert.equal(res.safetyBackupDir, undefined, 'fresh directory restore needs no safety backup');
    assert.equal(res.drawings.count, 2);
    assert.deepEqual(res.appsData.instances, ['qq_main']);
    assert.equal(res.appsData.count, 2);
    assert.deepEqual(res.missingApps, ['minimal-ext']);
    assert.equal(existsSync(targetPoisonMarker), false, 'target external app code must never execute');

    // Lock file must be cleaned up
    assert.equal(existsSync(`${res.targetDatabase}.restore.lock`), false);

    // Target credentialsFile must remain byte-for-byte untouched!
    assert.equal(readFileSync(targetCredPath, 'utf8'), targetCredContent);

    // Verify restored file & directory permissions (0600 files, 0700 dirs)
    assertPosixMode(targetConfigPath, 0o600);
    assertPosixMode(join(freshDir, 'persona.md'), 0o600);
    assertPosixMode(join(freshDir, 'system-prompt.md'), 0o600);
    assertPosixMode(res.targetDatabase, 0o600);
    assertPosixMode(join(freshDir, 'data', 'drawings'), 0o700);
    assertPosixMode(join(freshDir, 'data', 'drawings', 'moon.png'), 0o600);
    assertPosixMode(join(freshDir, 'data', 'apps', 'qq_main'), 0o700);
    assertPosixMode(join(freshDir, 'data', 'apps', 'qq_main', 'stickers.sqlite'), 0o600);

    // Verify restored life.sqlite data AND that snapshot daemon lease was stripped (so acquireDaemon works!)
    const restoredStore = new Store(res.targetDatabase, true);
    try {
      const releaseRestored = restoredStore.acquireDaemon();
      releaseRestored();
      const mems = restoredStore.search('Portable Soul', 5);
      assert.equal(mems.length, 1);
      assert.equal(mems[0]!.content, 'Moved to a new home cleanly.');
    } finally {
      restoredStore.close();
    }

    // Verify restored apps-data SQLite + regular files
    assert.equal(readFileSync(join(freshDir, 'data', 'apps', 'qq_main', 'meta.json'), 'utf8'), '{"version":3}');
    const restoredStickerDb = new DatabaseSync(join(freshDir, 'data', 'apps', 'qq_main', 'stickers.sqlite'), { readOnly: true });
    try {
      assert.equal(restoredStickerDb.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      const rows = restoredStickerDb.prepare('SELECT id, tag FROM stickers').all();
      assert.deepEqual(rows.map(r => ({ id: r.id, tag: r.tag })), [{ id: 's1', tag: 'starlight' }]);
    } finally {
      restoredStickerDb.close();
    }

    // Verify drawings restored cleanly
    assert.deepEqual(
      readFileSync(join(freshDir, 'data', 'drawings', 'sub', 'sketch.png')),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5]),
    );
  } finally {
    stickerDb.close();
    releaseSourceDaemon();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(freshDir, { recursive: true, force: true });
  }
});

test('restoreBackup over existing installation creates safety backup, cleans stale -wal/-shm sidecars, preserves custom credentialsFile, and allows rollback', () => {
  const { dir, configPath, cfg, credentialsFile } = setupWorkspace({ customCredentialsFile: 'custom-secrets.json' });
  const snapDest = join(dir, 'snapshots');
  const preBackupRoot = join(dir, 'pre-restore-backups');

  // Seed initial state (v1 of our life) and take a snapshot.
  const store1 = new Store(cfg.database, true);
  const ev1 = event(store1, 'Original timeline event');
  store1.writeMemory({ kind: 'note', title: 'Before mistake', content: 'Good memory state.', importance: 8, sources: [ev1.id] }, false);
  const qqDataDir = join(dir, 'data', 'apps', 'qq_main');
  mkdirSync(qqDataDir, { recursive: true });
  const sticker1 = new DatabaseSync(join(qqDataDir, 'stickers.sqlite'));
  sticker1.exec('PRAGMA journal_mode=WAL; CREATE TABLE stickers(id TEXT PRIMARY KEY, tag TEXT);');
  sticker1.prepare('INSERT INTO stickers VALUES (?, ?)').run('s1', 'original-sticker');
  const snap = createBackup(configPath, cfg, snapDest, undefined, store1);
  sticker1.close();
  store1.close();

  // Now mutate the existing installation heavily + leave active WAL/SHM sidecars + extra stale files.
  writeFileSync(join(dir, 'persona.md'), '# Corrupted Persona\nAccidentally overwritten.\n');
  writeFileSync(join(dir, 'data', 'drawings', 'stale-extra.png'), Buffer.from([1, 2, 3, 4]));
  const credBefore = readFileSync(join(dir, credentialsFile), 'utf8');

  const store2 = new Store(cfg.database, true);
  const ev2 = event(store2, 'Post-snapshot mistake event');
  store2.writeMemory({ kind: 'note', title: 'After mistake', content: 'Should be replaced by snapshot.', importance: 5, sources: [ev2.id] }, false);
  // Leave synthetic stale WAL/SHM sidecars after closing to ensure restore deletes them BEFORE renaming life.sqlite!
  store2.close();
  writeFileSync(`${cfg.database}-wal`, Buffer.from('STALE_WAL_BYTES_MUST_BE_REMOVED'));
  writeFileSync(`${cfg.database}-shm`, Buffer.from('STALE_SHM_BYTES_MUST_BE_REMOVED'));

  const sticker2 = new DatabaseSync(join(qqDataDir, 'stickers.sqlite'));
  sticker2.prepare('INSERT INTO stickers VALUES (?, ?)').run('s2', 'post-snapshot-sticker');
  sticker2.close();
  writeFileSync(`${join(qqDataDir, 'stickers.sqlite')}-wal`, Buffer.from('STALE_APP_WAL'));
  writeFileSync(`${join(qqDataDir, 'stickers.sqlite')}-shm`, Buffer.from('STALE_APP_SHM'));

  try {
    const fixedNow = new Date('2026-12-15T08:30:00.000Z');
    const res = restoreBackup(snap.backupDir, configPath, { preBackupDir: preBackupRoot, now: fixedNow });

    assert.equal(res.restored, true);
    assert.equal(res.integrityOk, true);
    assert.ok(res.safetyBackupDir, 'existing installation must produce a pre-restore safety backup');
    assert.ok(res.safetyBackupDir.startsWith(preBackupRoot));
    assert.ok(res.safetyBackupDir.includes('pre-restore-20261215T083000-000-'));

    // Stale -wal/-shm sidecars must be gone!
    assert.equal(existsSync(`${cfg.database}-wal`), false);
    assert.equal(existsSync(`${cfg.database}-shm`), false);
    assert.equal(existsSync(`${join(qqDataDir, 'stickers.sqlite')}-wal`), false);
    assert.equal(existsSync(`${join(qqDataDir, 'stickers.sqlite')}-shm`), false);

    // Custom credentialsFile must be untouched AND excluded from safetyBackupDir!
    assert.equal(readFileSync(join(dir, credentialsFile), 'utf8'), credBefore);
    const safetyFiles = collectFiles(res.safetyBackupDir);
    assert.ok(!safetyFiles.some(f => f.includes('custom-secrets') || f.includes('credentials')));

    // Restored persona, drawings (stale file removed), DB, and stickers must match snapshot!
    assert.match(readFileSync(join(dir, 'persona.md'), 'utf8'), /A singer with her own life/);
    assert.equal(existsSync(join(dir, 'data', 'drawings', 'stale-extra.png')), false);
    assert.equal(existsSync(join(dir, 'data', 'drawings', 'moon.png')), true);

    const restoredDb = new DatabaseSync(cfg.database, { readOnly: true });
    try {
      const titles = restoredDb.prepare('SELECT title FROM memories ORDER BY title').all().map(r => r.title);
      assert.deepEqual(titles, ['Before mistake']);
    } finally {
      restoredDb.close();
    }

    const restoredStickers = new DatabaseSync(join(qqDataDir, 'stickers.sqlite'), { readOnly: true });
    try {
      const rows = restoredStickers.prepare('SELECT id FROM stickers ORDER BY id').all().map(r => r.id);
      assert.deepEqual(rows, ['s1']);
    } finally {
      restoredStickers.close();
    }

    // Verify safety backup itself is a valid inspectable/restorable Snapshot v2 holding the pre-restore state!
    const safetyInspection = inspectBackup(res.safetyBackupDir);
    assert.equal(safetyInspection.version, 2);
    assert.equal(safetyInspection.integrityOk, true);
    const safetyDb = new DatabaseSync(join(res.safetyBackupDir, 'life.sqlite'), { readOnly: true });
    try {
      const titles = safetyDb.prepare('SELECT title FROM memories ORDER BY title').all().map(r => r.title);
      assert.deepEqual(titles, ['After mistake', 'Before mistake']);
    } finally {
      safetyDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBackup supports backward-compatible v1 manifests and preserves existing appsDataDirectory', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const v1SnapDir = mkdtempSync(join(tmpdir(), 'qiuyue-v1-snap-'));
  const targetDir = mkdtempSync(join(tmpdir(), 'qiuyue-v1-target-'));
  const store = new Store(cfg.database, false);

  try {
    const ev = event(store, 'Legacy v1 backup event');
    store.writeMemory({ kind: 'note', title: 'Legacy v1 memory', content: 'Created before Snapshot v2.', importance: 7, sources: [ev.id] }, false);
    store.db.prepare('VACUUM INTO ?').run(join(v1SnapDir, 'life.sqlite'));
    writeFileSync(join(v1SnapDir, 'config.json'), readFileSync(configPath, 'utf8'));
    mkdirSync(join(v1SnapDir, 'persona'), { recursive: true });
    writeFileSync(join(v1SnapDir, 'persona', 'persona.md'), '# Legacy v1 Persona\n');
    mkdirSync(join(v1SnapDir, 'drawings'), { recursive: true });
    writeFileSync(join(v1SnapDir, 'drawings', 'v1.png'), Buffer.from([9, 8, 7]));

    const v1Manifest: BackupManifestV1 = {
      version: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      configFile: 'config.json',
      database: { file: 'life.sqlite', bytes: statSync(join(v1SnapDir, 'life.sqlite')).size, method: 'vacuum-into' },
      files: ['config.json', 'persona/persona.md'],
      drawings: { count: 1, bytes: 3 },
      excluded: ['credentialsFile'],
    };
    writeFileSync(join(v1SnapDir, 'manifest.json'), JSON.stringify(v1Manifest, null, 2));
    assert.throws(() => inspectBackup(v1SnapDir), /missing systemPromptFile/i);
    mkdirSync(join(v1SnapDir, 'system-prompt'));
    writeFileSync(join(v1SnapDir, 'system-prompt', 'system-prompt.md'), cfg.systemPrompt!);
    v1Manifest.files.push('system-prompt/system-prompt.md');
    writeFileSync(join(v1SnapDir, 'manifest.json'), JSON.stringify(v1Manifest));

    // Pre-populate target appsDataDirectory to verify v1 restore does NOT wipe it!
    mkdirSync(join(targetDir, 'data', 'apps', 'existing_inst'), { recursive: true });
    writeFileSync(join(targetDir, 'data', 'apps', 'existing_inst', 'keep.txt'), 'preserve on v1 restore');

    const inspected = inspectBackup(v1SnapDir);
    assert.equal(inspected.version, 1);
    assert.deepEqual(inspected.appsData, { instances: [], count: 0, bytes: 0 });
    assert.deepEqual(inspected.installedApps, []);

    const targetConfigPath = join(targetDir, 'config.json');
    const plan = restoreBackup(v1SnapDir, targetConfigPath, { dryRun: true });
    assert.equal(plan.version, 1);
    assert.equal(plan.drawings.count, 1);
    assert.equal(plan.appsData.count, 0);

    const res = restoreBackup(v1SnapDir, targetConfigPath);
    assert.equal(res.version, 1);
    assert.equal(res.restored, true);
    assert.equal(res.integrityOk, true);
    assert.equal(readFileSync(join(targetDir, 'persona.md'), 'utf8'), '# Legacy v1 Persona\n');
    assert.equal(loadConfig(targetConfigPath).systemPrompt, cfg.systemPrompt);
    assert.equal(readFileSync(join(targetDir, 'data', 'apps', 'existing_inst', 'keep.txt'), 'utf8'), 'preserve on v1 restore');

    const restoredDb = new DatabaseSync(res.targetDatabase, { readOnly: true });
    try {
      assert.deepEqual(restoredDb.prepare('SELECT title FROM memories').all().map(r => r.title), ['Legacy v1 memory']);
    } finally {
      restoredDb.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(v1SnapDir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test('restoreBackup refuses active daemon lease, corrupt lease, and concurrent locks; allows stale dead-PID lease', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const snapDest = join(dir, 'backups');

  const store = new Store(cfg.database, true);
  event(store, 'Initial');
  const snap = createBackup(configPath, cfg, snapDest, undefined, store);

  // Acquire live daemon lease (current process PID)
  const releaseDaemon = store.acquireDaemon();
  try {
    // Both live restore AND dryRun must refuse while daemon is running!
    assert.throws(() => restoreBackup(snap.backupDir, configPath), /Stop the daemon/);
    assert.throws(() => restoreBackup(snap.backupDir, configPath, { dryRun: true }), /Stop the daemon/);
    assert.equal(existsSync(`${cfg.database}.restore.lock`), false);

    // Without a live file lock, corrupt daemon metadata must still be refused.
    releaseDaemon();
    store.db.prepare("INSERT INTO settings VALUES ('daemon', 'not-json')").run();
    assert.throws(() => restoreBackup(snap.backupDir, configPath), /Invalid daemon lease/);

    store.setSetting('daemon', { pid: -5, owner: 'bad' });
    assert.throws(() => restoreBackup(snap.backupDir, configPath), /Invalid daemon lease/);

    // Set stale daemon lease (non-existent PID -> ESRCH)
    store.setSetting('daemon', { pid: 2147483000, owner: 'dead-process' });
  } finally {
    releaseDaemon();
    store.close();
  }

  try {
    // Concurrent restore lock must block cleanly without deleting the existing lock
    const lockPath = `${cfg.database}.restore.lock`;
    writeFileSync(lockPath, 'held', { mode: 0o600 });
    assert.throws(() => restoreBackup(snap.backupDir, configPath), /already in progress/);
    assert.equal(existsSync(lockPath), true, 'must not delete another process lock file');
    rmSync(lockPath, { force: true });

    // With stale lease and no active lock, restore must succeed!
    const res = restoreBackup(snap.backupDir, configPath, { preBackupDir: join(dir, 'pre-backups') });
    assert.equal(res.restored, true);
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restore refuses a legacy lease without a verifiable exclusive WAL lock', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
  const lease = { leaseVersion: 1, pid: 2147483000, owner: 'foreign-process' };
  store.setSetting('daemon', lease);
  store.db.exec('PRAGMA journal_mode=DELETE');
  store.close();

  const inode = statSync(cfg.database, { bigint: true }).ino;
  const assertBlocked = (reason: RegExp) => {
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(backupDir, configPath, { dryRun }), reason);
      assert.equal(statSync(cfg.database, { bigint: true }).ino, inode);
      assert.equal(existsSync(cfg.database + '.lease.sqlite'), false);
      assert.equal(existsSync(cfg.database + '.restore.lock'), false);
    }
  };
  assertBlocked(/Stop the daemon/);
  const reopened = new Store(cfg.database);
  try { assert.deepEqual(reopened.setting('daemon'), lease); }
  finally { reopened.close(); }
  assert.equal(restoreBackup(backupDir, configPath, { dryRun: true }).dryRun, true);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(cfg.database, 0o400);
    assertBlocked(/Cannot verify the legacy daemon lease/);
  }
});

test('restore fails closed when the lease lock is held or unreadable, even with a corrupt life database', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
  store.close();
  const lockPath = cfg.database + '.lease.sqlite';
  const assertBlocked = (reason: RegExp) => {
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(backupDir, configPath, { dryRun }), reason);
      assert.equal(readFileSync(cfg.database, 'utf8'), 'corrupt life database');
      assert.equal(existsSync(cfg.database + '.restore.lock'), false);
    }
  };
  writeFileSync(cfg.database, 'corrupt life database');
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assertBlocked(/Stop the daemon/);
  } finally { lock.close(); }
  writeFileSync(lockPath, 'corrupt lease lock');
  assertBlocked(/Cannot verify the daemon lease lock/);
  assert.equal(readFileSync(lockPath, 'utf8'), 'corrupt lease lock');
});

test('restore rechecks both database leases if a daemon starts between preview and the restore locks', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
  store.close();
  const snapshotConfig = join(backupDir, 'config.json');
  const originalConfig = readFileSync(configPath, 'utf8');
  writeFileSync(snapshotConfig, JSON.stringify({ ...JSON.parse(originalConfig), database: 'data/imported.sqlite' }));
  const target = join(dir, 'data/imported.sqlite');
  const open = fs.openSync;
  for (const database of [target, cfg.database]) {
    const lock = new DatabaseSync(database + '.lease.sqlite');
    // Race an actual SQLite lock against the last step before opening .restore.lock.
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === database + '.restore.lock') lock.exec('BEGIN EXCLUSIVE');
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => restoreBackup(backupDir, configPath), /Stop the daemon/);
      assert.equal(lock.isTransaction, true);
      assert.equal(existsSync(target), false);
      assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
      assert.equal(existsSync(target + '.restore.lock'), false);
      assert.equal(existsSync(cfg.database + '.restore.lock'), false);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      lock.close();
    }
  }
});

test('restore holds the same lease lock through database and App data replacement and releases it on errors', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  const appDir = join(cfg.appsDataDirectory, 'example');
  mkdirSync(appDir, { recursive: true });
  const appFile = join(appDir, 'data.txt');
  writeFileSync(appFile, 'state');
  store.acquireDaemon()();
  const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
  store.close();
  const lockPath = cfg.database + '.lease.sqlite';
  const inode = statSync(lockPath, { bigint: true }).ino;
  const renamed = new Set<string>();
  let interrupt = true;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(daemonLeaseHeld(cfg.database), true);
    assert.equal(statSync(lockPath, { bigint: true }).ino, inode);
    if (interrupt) throw new Error('interrupted replacement');
    rename(from, to);
    renamed.add(String(to));
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  assert.throws(() => restoreBackup(backupDir, configPath), /interrupted replacement/);
  assert.equal(daemonLeaseHeld(cfg.database), false);
  assert.equal(existsSync(cfg.database + '.restore.lock'), false);
  interrupt = false;
  restoreBackup(backupDir, configPath);
  assert.ok(renamed.has(cfg.database) && renamed.has(configPath) && renamed.has(appFile));
  assert.equal(daemonLeaseHeld(cfg.database), false);
  assert.equal(statSync(lockPath, { bigint: true }).ino, inode);
});

test('inspectBackup and restoreBackup reject path traversal, symlinks, credential overwrites, and corrupt snapshots', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const targetDir = mkdtempSync(join(tmpdir(), 'qiuyue-sec-target-'));
  const store = new Store(cfg.database, false);
  event(store, 'Security baseline');
  const baseSnap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const cloneSnap = (name: string): string => {
    const copyDir = join(dir, `snap-${name}`);
    mkdirSync(copyDir, { recursive: true });
    for (const rel of collectFiles(baseSnap.backupDir)) {
      const dest = join(copyDir, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(baseSnap.backupDir, rel)));
    }
    return copyDir;
  };

  try {
    // 1. Symlinked snapshotDir itself
    const linkedSnap = join(dir, 'linked-snapshot');
    symlinkSync(baseSnap.backupDir, linkedSnap);
    assert.throws(() => inspectBackup(linkedSnap), /symbolic link/);

    // 2. Corrupt life.sqlite fails PRAGMA integrity_check
    const corruptDbSnap = cloneSnap('corrupt-db');
    writeFileSync(join(corruptDbSnap, 'life.sqlite'), 'definitely not a sqlite database');
    assert.throws(() => inspectBackup(corruptDbSnap), /integrity check/);
    assert.throws(() => restoreBackup(corruptDbSnap, join(targetDir, 'c1', 'config.json')), /integrity check/);

    // 3. Path traversal in manifest.files
    const traversalManifestSnap = cloneSnap('traversal-manifest');
    const m1 = JSON.parse(readFileSync(join(traversalManifestSnap, 'manifest.json'), 'utf8'));
    m1.files.push('../escape.txt');
    writeFileSync(join(traversalManifestSnap, 'manifest.json'), JSON.stringify(m1));
    assert.throws(() => inspectBackup(traversalManifestSnap), /invalid path segments|safe relative path|Unsupported/i);

    // 4. Path traversal in manifest.database.file
    const traversalDbSnap = cloneSnap('traversal-db');
    const m2 = JSON.parse(readFileSync(join(traversalDbSnap, 'manifest.json'), 'utf8'));
    m2.database.file = '../outside.sqlite';
    writeFileSync(join(traversalDbSnap, 'manifest.json'), JSON.stringify(m2));
    assert.throws(() => inspectBackup(traversalDbSnap), /safe filename/);

    // 5. Symlink inside snapshot drawings/
    const symlinkDrawingsSnap = cloneSnap('symlink-drawings');
    symlinkSync(join(dir, 'credentials.json'), join(symlinkDrawingsSnap, 'drawings', 'sneaky.png'));
    assert.throws(() => inspectBackup(symlinkDrawingsSnap), /symbolic link/);

    // 6. Symlink inside snapshot apps-data/
    const symlinkAppsSnap = cloneSnap('symlink-apps');
    mkdirSync(join(symlinkAppsSnap, 'apps-data', 'qq_main'), { recursive: true });
    symlinkSync(join(dir, 'credentials.json'), join(symlinkAppsSnap, 'apps-data', 'qq_main', 'sneaky.json'));
    assert.throws(() => inspectBackup(symlinkAppsSnap), /symbolic link/);

    // 7. Forbidden credential file sneaked into snapshot apps-data/
    const credAppsSnap = cloneSnap('cred-apps');
    mkdirSync(join(credAppsSnap, 'apps-data', 'qq_main'), { recursive: true });
    writeFileSync(join(credAppsSnap, 'apps-data', 'qq_main', 'credentials.json'), '{"bad":true}');
    assert.throws(() => inspectBackup(credAppsSnap), /credential file/);

    // 8. Path traversal in snapshot config.json targets (database, personaFile, appsDataDirectory, drawing dir)
    for (const [label, patch] of [
      ['database', { database: '../../outside.sqlite' }],
      ['personaFile', { personaFile: '../../outside-persona.md' }],
      ['systemPromptFile', { systemPromptFile: '../outside-prompt.md' }],
      ['appsDataDirectory', { appsDataDirectory: '../../outside-apps' }],
      ['drawings', { apps: { drawing: { app: 'drawing', enabled: false, settings: { dir: '../../outside-drawings' } } } }],
    ] as const) {
      const badCfgSnap = cloneSnap(`cfg-${label}`);
      const snapCfg = JSON.parse(readFileSync(join(badCfgSnap, 'config.json'), 'utf8'));
      Object.assign(snapCfg, patch);
      writeFileSync(join(badCfgSnap, 'config.json'), JSON.stringify(snapCfg));
      assert.throws(
        () => restoreBackup(badCfgSnap, join(targetDir, `escape-${label}`, 'config.json')),
        /escapes target directory/,
        `expected path traversal rejection for ${label}`,
      );
    }

    // 9. Snapshot config.json attempting to overwrite target credentialsFile via personaFile
    const credOverwriteSnap = cloneSnap('cred-overwrite');
    const snapCfgCred = JSON.parse(readFileSync(join(credOverwriteSnap, 'config.json'), 'utf8'));
    snapCfgCred.personaFile = 'credentials.json';
    writeFileSync(join(credOverwriteSnap, 'config.json'), JSON.stringify(snapCfgCred));
    const credTargetDir = join(targetDir, 'cred-guard');
    mkdirSync(credTargetDir, { recursive: true });
    writeFileSync(join(credTargetDir, 'credentials.json'), '{"keep":"secret"}', { mode: 0o600 });
    assert.throws(() => restoreBackup(credOverwriteSnap, join(credTargetDir, 'config.json')), /protected credential file/);
    assert.equal(readFileSync(join(credTargetDir, 'credentials.json'), 'utf8'), '{"keep":"secret"}');

    // 10. Pre-existing symlink on target side must be refused
    const symlinkTargetDir = join(targetDir, 'symlink-target');
    mkdirSync(join(symlinkTargetDir, 'data'), { recursive: true });
    const outsideVictim = join(targetDir, 'outside-victim.md');
    writeFileSync(outsideVictim, 'DO NOT OVERWRITE');
    symlinkSync(outsideVictim, join(symlinkTargetDir, 'persona.md'));
    assert.throws(() => restoreBackup(baseSnap.backupDir, join(symlinkTargetDir, 'config.json')), /symbolic link/);
    assert.equal(readFileSync(outsideVictim, 'utf8'), 'DO NOT OVERWRITE');

    // 11. Unsupported manifest version rejected
    const v99Snap = cloneSnap('v99');
    const m99 = JSON.parse(readFileSync(join(v99Snap, 'manifest.json'), 'utf8'));
    m99.version = 99;
    writeFileSync(join(v99Snap, 'manifest.json'), JSON.stringify(m99));
    assert.throws(() => inspectBackup(v99Snap), /Unsupported snapshot manifest version/);

    // 12. Corrupt SQLite file inside apps-data rejected before touching target
    const corruptAppDbSnap = cloneSnap('corrupt-app-db');
    mkdirSync(join(corruptAppDbSnap, 'apps-data', 'qq_main'), { recursive: true });
    writeFileSync(join(corruptAppDbSnap, 'apps-data', 'qq_main', 'stickers.sqlite'), 'broken-db-bytes');
    assert.throws(() => inspectBackup(corruptAppDbSnap), /integrity check/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test('restoreBackup recovers cleanly when existing target database is corrupted and removes stray -wal/-shm sidecars', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  const ev = event(store, 'Healthy snapshot memory');
  store.writeMemory({ kind: 'note', title: 'Healthy state', content: 'Recoverable snapshot.', importance: 8, sources: [ev.id] }, false);
  const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  // Corrupt target life.sqlite and plant stray -wal/-shm sidecars
  writeFileSync(cfg.database, 'CORRUPTED_TARGET_DB_BYTES');
  writeFileSync(`${cfg.database}-wal`, 'STRAY_WAL');
  writeFileSync(`${cfg.database}-shm`, 'STRAY_SHM');

  try {
    const res = restoreBackup(snap.backupDir, configPath, { preBackupDir: join(dir, 'pre-backups') });
    assert.equal(res.restored, true);
    assert.equal(res.integrityOk, true);
    assert.ok(res.safetyBackupDir);
    assert.equal(existsSync(join(res.safetyBackupDir, 'life.sqlite.corrupt')), true);
    assert.equal(existsSync(`${cfg.database}-wal`), false);
    assert.equal(existsSync(`${cfg.database}-shm`), false);
    assert.ok(res.warnings.some(w => /could not be read as SQLite/i.test(w)));

    const recovered = new DatabaseSync(cfg.database, { readOnly: true });
    try {
      assert.equal(recovered.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      assert.deepEqual(recovered.prepare('SELECT title FROM memories').all().map(r => r.title), ['Healthy state']);
    } finally {
      recovered.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBackup refuses pre-restore safety backup overlap with target drawings or appsDataDirectory before mutating anything', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  const ev = event(store, 'Baseline before overlap test');
  store.writeMemory({ kind: 'note', title: 'Original', content: 'Must stay intact.', importance: 5, sources: [ev.id] }, false);
  const baseSnap = createBackup(configPath, cfg, join(dir, 'source-backups'), undefined, store);
  store.close();

  const cloneSnapWithPatch = (name: string, patch: Record<string, unknown>): string => {
    const copyDir = join(dir, `snap-${name}`);
    mkdirSync(copyDir, { recursive: true });
    for (const rel of collectFiles(baseSnap.backupDir)) {
      const dest = join(copyDir, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(baseSnap.backupDir, rel)));
    }
    const snapCfg = JSON.parse(readFileSync(join(copyDir, 'config.json'), 'utf8'));
    Object.assign(snapCfg, patch);
    writeFileSync(join(copyDir, 'config.json'), JSON.stringify(snapCfg));
    return copyDir;
  };

  try {
    const defaultPreBackupRoot = join(dir, 'data', 'backups');
    const originalConfigBytes = readFileSync(configPath, 'utf8');

    // 1. Snapshot points appsDataDirectory directly at the default safety backup dir (data/backups).
    const appsOverlapSnap = cloneSnapWithPatch('apps-overlap', { appsDataDirectory: 'data/backups' });
    assert.throws(
      () => restoreBackup(appsOverlapSnap, configPath),
      /overlap with target appsDataDirectory/i,
    );
    assert.equal(existsSync(defaultPreBackupRoot), false, 'must not create safety backup directory on overlap');
    assert.equal(existsSync(`${cfg.database}.restore.lock`), false, 'must not leave restore lock behind');
    assert.equal(readFileSync(configPath, 'utf8'), originalConfigBytes);

    // 2. Snapshot points drawing.dir strictly above a custom preBackupDir.
    const customPreBackup = join(dir, 'data', 'custom-draw', 'backups');
    const drawingsOverlapSnap = cloneSnapWithPatch('drawings-overlap', {
      apps: { drawing: { app: 'drawing', enabled: false, settings: { dir: 'data/custom-draw' } } },
    });
    assert.throws(
      () => restoreBackup(drawingsOverlapSnap, configPath, { preBackupDir: customPreBackup }),
      /overlap with target drawings directory/i,
    );
    assert.equal(existsSync(customPreBackup), false, 'must not create custom safety backup directory on overlap');
    assert.equal(existsSync(`${cfg.database}.restore.lock`), false);
    assert.equal(readFileSync(configPath, 'utf8'), originalConfigBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBackup rejects escaping fallback personaFile/systemPromptFile when existing config.json is missing or corrupt', () => {
  const outer = mkdtempSync(join(tmpdir(), 'qiuyue-fallback-outer-'));
  const outsideSecret = join(outer, 'outside-secret.txt');
  writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_CONFIG_BASE');

  const { dir: srcDir, configPath: srcConfigPath, cfg: srcCfg } = setupWorkspace();
  const srcStore = new Store(srcCfg.database, false);
  event(srcStore, 'Snapshot event');
  const baseSnap = createBackup(srcConfigPath, srcCfg, join(srcDir, 'backups'), undefined, srcStore);
  srcStore.close();

  const makeEscapingSnap = (name: string, field: 'personaFile' | 'systemPromptFile'): string => {
    const copyDir = join(outer, `snap-${name}`);
    mkdirSync(copyDir, { recursive: true });
    for (const rel of collectFiles(baseSnap.backupDir)) {
      if (rel.startsWith('persona/') || rel.startsWith('system-prompt/')) continue;
      const dest = join(copyDir, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(baseSnap.backupDir, rel)));
    }
    const manifest = JSON.parse(readFileSync(join(copyDir, 'manifest.json'), 'utf8'));
    manifest.files = manifest.files.filter((entry: string) => entry === 'config.json');
    writeFileSync(join(copyDir, 'manifest.json'), JSON.stringify(manifest));
    const snapCfg = JSON.parse(readFileSync(join(copyDir, 'config.json'), 'utf8'));
    if (field === 'personaFile') delete snapCfg.systemPromptFile;
    snapCfg[field] = '../outside-secret.txt';
    writeFileSync(join(copyDir, 'config.json'), JSON.stringify(snapCfg));
    return copyDir;
  };

  try {
    for (const [mode, field] of [
      ['corrupt', 'personaFile'],
      ['missing', 'systemPromptFile'],
    ] as const) {
      const targetBase = join(outer, `target-${mode}-${field}`);
      mkdirSync(join(targetBase, 'data'), { recursive: true });
      const targetDb = join(targetBase, 'data', 'life.sqlite');
      const existingStore = new Store(targetDb, false);
      existingStore.close();
      const targetConfig = join(targetBase, 'config.json');
      if (mode === 'corrupt') writeFileSync(targetConfig, '{corrupt json');
      const preBackupDir = join(targetBase, 'pre-backups');
      const snap = makeEscapingSnap(`${mode}-${field}`, field);

      assert.throws(
        () => restoreBackup(snap, targetConfig, { preBackupDir }),
        /escapes target directory/i,
      );
      assert.equal(existsSync(preBackupDir), false, 'escaping fallback path must not produce a safety backup');
      assert.equal(existsSync(`${targetDb}.restore.lock`), false);
      if (mode === 'corrupt') {
        assert.equal(readFileSync(targetConfig, 'utf8'), '{corrupt json');
      } else {
        assert.equal(existsSync(targetConfig), false);
      }
    }
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(srcDir, { recursive: true, force: true });
  }
});

test('inspectBackup verifies database, drawings, and apps-data manifest counts, bytes, and instances', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  mkdirSync(join(dir, 'data', 'apps', 'qq_main'), { recursive: true });
  mkdirSync(join(dir, 'data', 'apps', 'bili_main'), { recursive: true });
  writeFileSync(join(dir, 'data', 'apps', 'qq_main', 'state.json'), '{"v":1}');
  writeFileSync(join(dir, 'data', 'apps', 'bili_main', 'feed.txt'), 'notes');
  event(store, 'Manifest consistency baseline');
  const baseSnap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const cloneSnap = (name: string): string => {
    const copyDir = join(dir, `snap-${name}`);
    mkdirSync(copyDir, { recursive: true });
    for (const rel of collectFiles(baseSnap.backupDir)) {
      const dest = join(copyDir, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(baseSnap.backupDir, rel)));
    }
    return copyDir;
  };

  try {
    // 1. Database byte count mismatch
    const dbSizeSnap = cloneSnap('db-size');
    const dbManifest = JSON.parse(readFileSync(join(dbSizeSnap, 'manifest.json'), 'utf8'));
    dbManifest.database.bytes += 1;
    writeFileSync(join(dbSizeSnap, 'manifest.json'), JSON.stringify(dbManifest));
    assert.throws(() => inspectBackup(dbSizeSnap), /database.*size mismatch/i);

    // 2. Missing drawing file, truncated drawing file, and missing drawings/ directory
    const missingDrawingSnap = cloneSnap('missing-drawing');
    rmSync(join(missingDrawingSnap, 'drawings', 'moon.png'));
    assert.throws(() => inspectBackup(missingDrawingSnap), /drawings mismatch/i);

    const truncatedDrawingSnap = cloneSnap('truncated-drawing');
    writeFileSync(join(truncatedDrawingSnap, 'drawings', 'moon.png'), Buffer.from([1]));
    assert.throws(() => inspectBackup(truncatedDrawingSnap), /drawings mismatch/i);

    const droppedDrawingsDirSnap = cloneSnap('dropped-drawings-dir');
    rmSync(join(droppedDrawingsDirSnap, 'drawings'), { recursive: true, force: true });
    assert.throws(() => inspectBackup(droppedDrawingsDirSnap), /drawings mismatch/i);

    // 3. Missing apps-data file and resized apps-data file
    const missingAppFileSnap = cloneSnap('missing-app-file');
    rmSync(join(missingAppFileSnap, 'apps-data', 'qq_main', 'state.json'));
    assert.throws(() => inspectBackup(missingAppFileSnap), /apps-data mismatch/i);

    const resizedAppFileSnap = cloneSnap('resized-app-file');
    writeFileSync(join(resizedAppFileSnap, 'apps-data', 'qq_main', 'state.json'), '{"v":123}');
    assert.throws(() => inspectBackup(resizedAppFileSnap), /apps-data mismatch/i);

    // 4. Mismatched apps-data instances list (same file count and bytes)
    const wrongInstancesSnap = cloneSnap('wrong-instances');
    const instManifest = JSON.parse(readFileSync(join(wrongInstancesSnap, 'manifest.json'), 'utf8'));
    instManifest.appsData.instances = ['bili_main', 'other_main'];
    writeFileSync(join(wrongInstancesSnap, 'manifest.json'), JSON.stringify(instManifest));
    assert.throws(() => inspectBackup(wrongInstancesSnap), /apps-data instances mismatch/i);

    // 5. Unsorted manifest.appsData.instances still matches sorted actual instances
    const reorderedInstancesSnap = cloneSnap('reordered-instances');
    const reorderedManifest = JSON.parse(readFileSync(join(reorderedInstancesSnap, 'manifest.json'), 'utf8'));
    reorderedManifest.appsData.instances = ['qq_main', 'bili_main'];
    writeFileSync(join(reorderedInstancesSnap, 'manifest.json'), JSON.stringify(reorderedManifest));
    assert.equal(inspectBackup(reorderedInstancesSnap).integrityOk, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBackup clears stale files on valid empty snapshots while preserving credentials, checking symlinks, and leaving v1 appsData untouched', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  rmSync(join(dir, 'data', 'drawings'), { recursive: true, force: true });
  rmSync(join(dir, 'data', 'apps'), { recursive: true, force: true });
  const store = new Store(cfg.database, false);
  event(store, 'Empty trees baseline');
  const emptyV2Snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();
  assert.equal(existsSync(join(emptyV2Snap.backupDir, 'drawings')), false);
  assert.equal(existsSync(join(emptyV2Snap.backupDir, 'apps-data')), false);
  assert.equal(emptyV2Snap.manifest.drawings.count, 0);
  assert.equal(emptyV2Snap.manifest.appsData.count, 0);

  const emptyV1Dir = join(dir, 'empty-v1');
  mkdirSync(emptyV1Dir, { recursive: true });
  for (const rel of collectFiles(emptyV2Snap.backupDir)) {
    const dest = join(emptyV1Dir, rel);
    mkdirSync(join(dest, '..'), { recursive: true });
    writeFileSync(dest, readFileSync(join(emptyV2Snap.backupDir, rel)));
  }
  const v1Manifest: BackupManifestV1 = {
    version: 1,
    createdAt: emptyV2Snap.manifest.createdAt,
    configFile: emptyV2Snap.manifest.configFile,
    database: emptyV2Snap.manifest.database,
    files: emptyV2Snap.manifest.files,
    drawings: { count: 0, bytes: 0 },
    excluded: ['credentialsFile'],
  };
  writeFileSync(join(emptyV1Dir, 'manifest.json'), JSON.stringify(v1Manifest));

  const targetV2 = mkdtempSync(join(tmpdir(), 'qiuyue-empty-v2-'));
  const targetV1 = mkdtempSync(join(tmpdir(), 'qiuyue-empty-v1-'));
  try {
    mkdirSync(join(targetV2, 'data', 'drawings', 'nested'), { recursive: true });
    writeFileSync(join(targetV2, 'data', 'drawings', 'future.png'), 'stale-drawing');
    writeFileSync(join(targetV2, 'data', 'drawings', 'nested', 'extra.png'), 'stale-nested');
    writeFileSync(join(targetV2, 'data', 'drawings', 'credentials.json'), '{"keep":"draw-cred"}');
    writeFileSync(join(targetV2, 'data', 'drawings', 'nested', '.env'), 'KEEP=1');
    mkdirSync(join(targetV2, 'data', 'apps', 'qq_main'), { recursive: true });
    writeFileSync(join(targetV2, 'data', 'apps', 'qq_main', 'future.json'), 'stale-app');
    writeFileSync(join(targetV2, 'data', 'apps', 'qq_main', 'credentials.json'), '{"keep":"app-cred"}');

    // Preflight rejects symlinks inside target drawings/ and apps-data/ before mutating disk.
    const drawingLink = join(targetV2, 'data', 'drawings', 'sneaky-link');
    symlinkSync(join(dir, 'persona.md'), drawingLink);
    assert.throws(() => restoreBackup(emptyV2Snap.backupDir, join(targetV2, 'config.json'), { dryRun: true }), /symbolic link/);
    assert.throws(() => restoreBackup(emptyV2Snap.backupDir, join(targetV2, 'config.json')), /symbolic link/);
    assert.equal(existsSync(join(targetV2, 'config.json')), false);
    assert.equal(existsSync(join(targetV2, 'data', 'drawings', 'future.png')), true);
    rmSync(drawingLink);

    const appLink = join(targetV2, 'data', 'apps', 'qq_main', 'sneaky-link');
    symlinkSync(join(dir, 'persona.md'), appLink);
    assert.throws(() => restoreBackup(emptyV2Snap.backupDir, join(targetV2, 'config.json')), /symbolic link/);
    assert.equal(existsSync(join(targetV2, 'config.json')), false);
    assert.equal(existsSync(join(targetV2, 'data', 'apps', 'qq_main', 'future.json')), true);
    rmSync(appLink);

    // Valid empty v2 restore clears stale drawings & appsData while preserving credentials.
    const resV2 = restoreBackup(emptyV2Snap.backupDir, join(targetV2, 'config.json'), { preBackupDir: join(targetV2, 'pre') });
    assert.equal(resV2.drawings.count, 0);
    assert.deepEqual(resV2.appsData.instances, []);
    assert.equal(resV2.appsData.count, 0);
    assert.equal(existsSync(join(targetV2, 'data', 'drawings', 'future.png')), false);
    assert.equal(existsSync(join(targetV2, 'data', 'drawings', 'nested', 'extra.png')), false);
    assert.equal(readFileSync(join(targetV2, 'data', 'drawings', 'credentials.json'), 'utf8'), '{"keep":"draw-cred"}');
    assert.equal(readFileSync(join(targetV2, 'data', 'drawings', 'nested', '.env'), 'utf8'), 'KEEP=1');
    assert.equal(existsSync(join(targetV2, 'data', 'apps', 'qq_main', 'future.json')), false);
    assert.equal(readFileSync(join(targetV2, 'data', 'apps', 'qq_main', 'credentials.json'), 'utf8'), '{"keep":"app-cred"}');

    // Valid empty-drawings v1 restore clears stale drawings, preserves credentials, and leaves appsData untouched.
    mkdirSync(join(targetV1, 'data', 'drawings'), { recursive: true });
    writeFileSync(join(targetV1, 'data', 'drawings', 'stale-v1.png'), 'stale');
    writeFileSync(join(targetV1, 'data', 'drawings', 'credentials.json'), '{"keep":"v1-cred"}');
    mkdirSync(join(targetV1, 'data', 'apps', 'existing'), { recursive: true });
    writeFileSync(join(targetV1, 'data', 'apps', 'existing', 'keep.txt'), 'untouched-by-v1');

    const resV1 = restoreBackup(emptyV1Dir, join(targetV1, 'config.json'));
    assert.equal(resV1.version, 1);
    assert.equal(existsSync(join(targetV1, 'data', 'drawings', 'stale-v1.png')), false);
    assert.equal(readFileSync(join(targetV1, 'data', 'drawings', 'credentials.json'), 'utf8'), '{"keep":"v1-cred"}');
    assert.equal(readFileSync(join(targetV1, 'data', 'apps', 'existing', 'keep.txt'), 'utf8'), 'untouched-by-v1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetV2, { recursive: true, force: true });
    rmSync(targetV1, { recursive: true, force: true });
  }
});

test('restoreBackup rejects overlapping restore destinations in both dryRun and real restore', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-overlap-'));
  const store = new Store(cfg.database, false);
  event(store, 'Overlap baseline');
  const baseSnap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const makePatchedSnap = (name: string, mutate: (snapCfg: Record<string, any>) => void, version: 1 | 2 = 2): string => {
    const copyDir = join(dir, `snap-${name}`);
    mkdirSync(copyDir, { recursive: true });
    for (const rel of collectFiles(baseSnap.backupDir)) {
      const dest = join(copyDir, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(baseSnap.backupDir, rel)));
    }
    const snapCfg = JSON.parse(readFileSync(join(copyDir, 'config.json'), 'utf8'));
    if (snapCfg.apps?.gallery?.settings) delete snapCfg.apps.gallery.settings.dir;
    mutate(snapCfg);
    writeFileSync(join(copyDir, 'config.json'), JSON.stringify(snapCfg));
    if (version === 1) {
      const m = JSON.parse(readFileSync(join(copyDir, 'manifest.json'), 'utf8'));
      const v1: BackupManifestV1 = {
        version: 1,
        createdAt: m.createdAt,
        configFile: m.configFile,
        database: m.database,
        files: m.files,
        drawings: m.drawings,
        excluded: m.excluded,
      };
      writeFileSync(join(copyDir, 'manifest.json'), JSON.stringify(v1));
    }
    return copyDir;
  };

  try {
    const cases: Array<[string, (c: Record<string, any>) => void, RegExp]> = [
      [
        'same-managed-dirs',
        c => {
          c.apps.drawing.settings.dir = 'data/shared';
          c.appsDataDirectory = 'data/shared';
        },
        /overlap with target appsDataDirectory/i,
      ],
      [
        'drawings-inside-apps',
        c => {
          c.apps.drawing.settings.dir = 'data/apps/drawings';
          c.appsDataDirectory = 'data/apps';
        },
        /overlap with target appsDataDirectory/i,
      ],
      [
        'apps-inside-drawings',
        c => {
          c.apps.drawing.settings.dir = 'data/drawings';
          c.appsDataDirectory = 'data/drawings/apps';
        },
        /overlap with target appsDataDirectory/i,
      ],
      [
        'persona-inside-drawings',
        c => {
          c.personaFile = 'data/drawings/persona.md';
        },
        /overlap with target drawings directory/i,
      ],
      [
        'persona-equals-drawings',
        c => {
          c.personaFile = 'data/drawings';
        },
        /overlap with target drawings directory/i,
      ],
      [
        'prompt-inside-apps',
        c => {
          c.systemPromptFile = 'data/apps/system-prompt.md';
        },
        /overlap with target appsDataDirectory/i,
      ],
      [
        'duplicate-planned-file',
        c => {
          c.personaFile = 'system-prompt.md';
          c.systemPromptFile = 'system-prompt.md';
        },
        /Conflicting restore destination/i,
      ],
      [
        'persona-equals-config',
        c => {
          c.personaFile = 'config.json';
        },
        /Conflicting restore destination/i,
      ],
      [
        'persona-replaces-lease-lock',
        c => { c.personaFile = 'data/life.sqlite.lease.sqlite'; },
        /Conflicting restore destination/i,
      ],
      [
        'apps-replace-lease-lock',
        c => { c.appsDataDirectory = 'data/life.sqlite.lease.sqlite'; },
        /overlap with target appsDataDirectory/i,
      ],
      [
        'credentials-as-lease-lock',
        c => { c.credentialsFile = 'data/life.sqlite.lease.sqlite'; },
        /protected credential file/i,
      ],
    ];

    for (const [name, mutate, pattern] of cases) {
      const snap = makePatchedSnap(name, mutate);
      const caseDir = join(targetRoot, name);
      const caseConfig = join(caseDir, 'config.json');
      assert.throws(() => restoreBackup(snap, caseConfig, { dryRun: true }), pattern, `dryRun: ${name}`);
      assert.throws(() => restoreBackup(snap, caseConfig), pattern, `restore: ${name}`);
      assert.equal(existsSync(caseDir), false, `must not create target dir on rejected ${name}`);
    }

    // v1 still clears/overwrites targetDrawingsDir, so drawings equal to or containing
    // appsDataDirectory (snapshot or existing) must be rejected; drawings strictly inside
    // appsDataDirectory stays allowed, while personaFile inside drawings is still rejected.
    for (const [name, mutate] of [
      [
        'v1-same-dirs',
        (c: Record<string, any>) => {
          c.apps.drawing.settings.dir = 'data/shared';
          c.appsDataDirectory = 'data/shared';
        },
      ],
      [
        'v1-apps-inside-drawings',
        (c: Record<string, any>) => {
          c.apps.drawing.settings.dir = 'data/drawings';
          c.appsDataDirectory = 'data/drawings/apps';
        },
      ],
    ] as const) {
      const snap = makePatchedSnap(name, mutate, 1);
      const caseDir = join(targetRoot, name);
      const caseConfig = join(caseDir, 'config.json');
      assert.throws(() => restoreBackup(snap, caseConfig, { dryRun: true }), /equal or contain target appsDataDirectory/i, `dryRun: ${name}`);
      assert.throws(() => restoreBackup(snap, caseConfig), /equal or contain target appsDataDirectory/i, `restore: ${name}`);
      assert.equal(existsSync(caseDir), false);
    }

    // v1 must also refuse wiping a different existingRawConfig appsDataDirectory.
    const v1ExistingAppsSnap = makePatchedSnap(
      'v1-existing-apps',
      c => {
        c.apps.drawing.settings.dir = 'data/legacy-apps';
        c.appsDataDirectory = 'data/other-apps';
      },
      1,
    );
    const v1ExistingDir = join(targetRoot, 'v1-existing-target');
    mkdirSync(join(v1ExistingDir, 'data', 'legacy-apps', 'qq'), { recursive: true });
    writeFileSync(join(v1ExistingDir, 'data', 'legacy-apps', 'qq', 'keep.txt'), 'safe');
    const v1ExistingConfig = join(v1ExistingDir, 'config.json');
    writeFileSync(v1ExistingConfig, JSON.stringify({ appsDataDirectory: 'data/legacy-apps' }));
    assert.throws(
      () => restoreBackup(v1ExistingAppsSnap, v1ExistingConfig, { dryRun: true }),
      /equal or contain existing appsDataDirectory/i,
    );
    assert.throws(
      () => restoreBackup(v1ExistingAppsSnap, v1ExistingConfig),
      /equal or contain existing appsDataDirectory/i,
    );
    assert.equal(readFileSync(join(v1ExistingDir, 'data', 'legacy-apps', 'qq', 'keep.txt'), 'utf8'), 'safe');

    const v1DrawingsInsideApps = makePatchedSnap(
      'v1-drawings-inside-apps',
      c => {
        c.apps.drawing.settings.dir = 'data/apps/drawings';
        c.appsDataDirectory = 'data/apps';
      },
      1,
    );
    assert.equal(restoreBackup(v1DrawingsInsideApps, join(targetRoot, 'v1-ok', 'config.json'), { dryRun: true }).version, 1);

    const v1PersonaInDrawings = makePatchedSnap(
      'v1-persona-in-drawings',
      c => {
        c.personaFile = 'data/drawings/persona.md';
      },
      1,
    );
    assert.throws(
      () => restoreBackup(v1PersonaInDrawings, join(targetRoot, 'v1-bad', 'config.json'), { dryRun: true }),
      /overlap with target drawings directory/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restoreBackup creates a pre-restore safety backup when only drawings or (for v2) appsDataDirectory exist', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Safety backup trigger baseline');
  const v2Snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const v1SnapDir = join(dir, 'v1-snap');
  mkdirSync(v1SnapDir, { recursive: true });
  for (const rel of collectFiles(v2Snap.backupDir)) {
    const dest = join(v1SnapDir, rel);
    mkdirSync(join(dest, '..'), { recursive: true });
    writeFileSync(dest, readFileSync(join(v2Snap.backupDir, rel)));
  }
  const v1Manifest: BackupManifestV1 = {
    version: 1,
    createdAt: v2Snap.manifest.createdAt,
    configFile: v2Snap.manifest.configFile,
    database: v2Snap.manifest.database,
    files: v2Snap.manifest.files,
    drawings: v2Snap.manifest.drawings,
    excluded: ['credentialsFile'],
  };
  writeFileSync(join(v1SnapDir, 'manifest.json'), JSON.stringify(v1Manifest));

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-safety-only-'));
  try {
    // 1. Only drawings exist (no config.json, no life.sqlite)
    const drawingsOnly = join(targetRoot, 'drawings-only');
    mkdirSync(join(drawingsOnly, 'data', 'drawings'), { recursive: true });
    writeFileSync(join(drawingsOnly, 'data', 'drawings', 'existing.png'), Buffer.from([7, 7, 7]));
    writeFileSync(join(drawingsOnly, 'data', 'drawings', 'credentials.json'), '{"secret":"no"}');

    const resDraw = restoreBackup(v2Snap.backupDir, join(drawingsOnly, 'config.json'), { preBackupDir: join(drawingsOnly, 'pre') });
    assert.ok(resDraw.safetyBackupDir, 'expected safety backup when drawings already exist');
    const drawMeta = JSON.parse(readFileSync(join(resDraw.safetyBackupDir, 'pre-restore-meta.json'), 'utf8'));
    assert.equal(drawMeta.kind, 'pre-restore-safety-backup');
    assert.equal(drawMeta.drawings.count, 1);
    assert.deepEqual(readFileSync(join(resDraw.safetyBackupDir, 'drawings', 'existing.png')), Buffer.from([7, 7, 7]));
    assert.equal(existsSync(join(resDraw.safetyBackupDir, 'drawings', 'credentials.json')), false);

    // 2. Only appsDataDirectory exists (v2)
    const appsOnlyV2 = join(targetRoot, 'apps-only-v2');
    mkdirSync(join(appsOnlyV2, 'data', 'apps', 'qq_main'), { recursive: true });
    writeFileSync(join(appsOnlyV2, 'data', 'apps', 'qq_main', 'state.json'), '{"before":true}');

    const resApps = restoreBackup(v2Snap.backupDir, join(appsOnlyV2, 'config.json'), { preBackupDir: join(appsOnlyV2, 'pre') });
    assert.ok(resApps.safetyBackupDir, 'expected safety backup when appsDataDirectory exists on v2 restore');
    const appsMeta = JSON.parse(readFileSync(join(resApps.safetyBackupDir, 'pre-restore-meta.json'), 'utf8'));
    assert.equal(appsMeta.kind, 'pre-restore-safety-backup');
    assert.equal(appsMeta.appsData.count, 1);
    assert.equal(readFileSync(join(resApps.safetyBackupDir, 'apps-data', 'qq_main', 'state.json'), 'utf8'), '{"before":true}');

    // 3. Only appsDataDirectory exists (v1 -> untouched, no safety backup needed)
    const appsOnlyV1 = join(targetRoot, 'apps-only-v1');
    mkdirSync(join(appsOnlyV1, 'data', 'apps', 'qq_main'), { recursive: true });
    writeFileSync(join(appsOnlyV1, 'data', 'apps', 'qq_main', 'state.json'), '{"keep":true}');

    const resAppsV1 = restoreBackup(v1SnapDir, join(appsOnlyV1, 'config.json'));
    assert.equal(resAppsV1.safetyBackupDir, undefined);
    assert.equal(readFileSync(join(appsOnlyV1, 'data', 'apps', 'qq_main', 'state.json'), 'utf8'), '{"keep":true}');

    // 4. Only a credential file inside drawings (no non-credential files -> no safety backup needed)
    const credOnly = join(targetRoot, 'cred-only');
    mkdirSync(join(credOnly, 'data', 'drawings'), { recursive: true });
    writeFileSync(join(credOnly, 'data', 'drawings', 'credentials.json'), '{"secret":"stay"}');

    const resCredOnly = restoreBackup(v2Snap.backupDir, join(credOnly, 'config.json'));
    assert.equal(resCredOnly.safetyBackupDir, undefined);
    assert.equal(readFileSync(join(credOnly, 'data', 'drawings', 'credentials.json'), 'utf8'), '{"secret":"stay"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restoreBackup safety backup covers distinct target dirs, backs up root-level apps-data files, and aborts on strict backup errors', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  rmSync(join(dir, 'data', 'drawings'), { recursive: true, force: true });
  rmSync(join(dir, 'data', 'apps'), { recursive: true, force: true });
  // Confirm normal createBackup still ignores root-level regular files in appsDataDirectory.
  mkdirSync(join(dir, 'data', 'apps'), { recursive: true });
  writeFileSync(join(dir, 'data', 'apps', 'ignored-in-normal-snap.txt'), 'skip');
  const store = new Store(cfg.database, false);
  event(store, 'Empty v2 baseline');
  const emptyV2 = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();
  assert.equal(emptyV2.manifest.appsData.count, 0);

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-safety-targets-'));
  try {
    // 1. Existing config points to data/new-drawings and data/new-apps, while snapshot targets data/drawings and data/apps.
    const moved = join(targetRoot, 'moved');
    const movedConfig = join(moved, 'config.json');
    mkdirSync(join(moved, 'data', 'new-drawings'), { recursive: true });
    mkdirSync(join(moved, 'data', 'new-apps', 'current'), { recursive: true });
    mkdirSync(join(moved, 'data', 'drawings'), { recursive: true });
    mkdirSync(join(moved, 'data', 'apps', 'workspace'), { recursive: true });
    writeFileSync(
      movedConfig,
      JSON.stringify({
        appsDataDirectory: 'data/new-apps',
        drawing: { dir: 'data/new-drawings' },
      }),
    );
    writeFileSync(join(moved, 'data', 'new-drawings', 'active.png'), 'active-drawing');
    writeFileSync(join(moved, 'data', 'new-apps', 'current', 'state.json'), '{"cur":1}');
    writeFileSync(join(moved, 'data', 'new-apps', 'active-root.txt'), 'active-root');
    writeFileSync(join(moved, 'data', 'drawings', 'doomed.png'), 'doomed-drawing');
    writeFileSync(join(moved, 'data', 'drawings', 'credentials.json'), '{"secret":"no"}');
    writeFileSync(join(moved, 'data', 'apps', 'workspace', 'notes.md'), 'important-notes');
    writeFileSync(join(moved, 'data', 'apps', 'doomed-root.txt'), 'doomed-root');
    writeFileSync(join(moved, 'data', 'apps', 'credentials.json'), '{"secret":"no"}');

    const res = restoreBackup(emptyV2.backupDir, movedConfig, { preBackupDir: join(moved, 'pre') });
    assert.ok(res.safetyBackupDir);
    assert.equal(readFileSync(join(res.safetyBackupDir, 'drawings', 'active.png'), 'utf8'), 'active-drawing');
    assert.equal(readFileSync(join(res.safetyBackupDir, 'apps-data', 'current', 'state.json'), 'utf8'), '{"cur":1}');
    assert.equal(readFileSync(join(res.safetyBackupDir, 'apps-data-root-files', 'active-root.txt'), 'utf8'), 'active-root');
    assert.equal(readFileSync(join(res.safetyBackupDir, 'target-drawings', 'doomed.png'), 'utf8'), 'doomed-drawing');
    assert.equal(existsSync(join(res.safetyBackupDir, 'target-drawings', 'credentials.json')), false);
    assert.equal(readFileSync(join(res.safetyBackupDir, 'target-apps-data', 'workspace', 'notes.md'), 'utf8'), 'important-notes');
    assert.equal(readFileSync(join(res.safetyBackupDir, 'target-apps-data', 'doomed-root.txt'), 'utf8'), 'doomed-root');
    assert.equal(existsSync(join(res.safetyBackupDir, 'target-apps-data', 'credentials.json')), false);
    const meta = JSON.parse(readFileSync(join(res.safetyBackupDir, 'pre-restore-meta.json'), 'utf8'));
    assert.equal(meta.targetDrawings.count, 1);
    assert.equal(meta.targetAppsData.count, 2);
    assert.deepEqual(meta.targetAppsData.instances, ['workspace']);
    assert.equal(existsSync(join(moved, 'data', 'apps', 'doomed-root.txt')), false);
    assert.equal(existsSync(join(moved, 'data', 'apps', 'workspace', 'notes.md')), false);

    // 2. Same appsDataDirectory with a root-level regular file: copied to apps-data-root-files/ (keeping apps-data/
    // compatible with inspectBackup's expectInstances invariant) without duplicating target-apps-data/.
    const sameDir = join(targetRoot, 'same');
    mkdirSync(join(sameDir, 'data', 'apps'), { recursive: true });
    writeFileSync(join(sameDir, 'data', 'apps', 'top-level.txt'), 'keep-in-safety');
    const sameRes = restoreBackup(emptyV2.backupDir, join(sameDir, 'config.json'), { preBackupDir: join(sameDir, 'pre') });
    assert.ok(sameRes.safetyBackupDir);
    assert.equal(readFileSync(join(sameRes.safetyBackupDir, 'apps-data-root-files', 'top-level.txt'), 'utf8'), 'keep-in-safety');
    assert.equal(existsSync(join(sameRes.safetyBackupDir, 'target-apps-data')), false);
    assert.equal(existsSync(join(sameDir, 'data', 'apps', 'top-level.txt')), false);

    // 3. Symlink inside existing-config appsDataDirectory aborts safety backup before mutating target.
    const badLink = join(targetRoot, 'bad-link');
    const badConfig = join(badLink, 'config.json');
    const outside = join(targetRoot, 'outside.txt');
    writeFileSync(outside, 'outside');
    mkdirSync(join(badLink, 'data', 'new-apps'), { recursive: true });
    mkdirSync(join(badLink, 'data', 'apps', 'ws'), { recursive: true });
    writeFileSync(badConfig, JSON.stringify({ appsDataDirectory: 'data/new-apps' }));
    symlinkSync(outside, join(badLink, 'data', 'new-apps', 'escape-link'));
    writeFileSync(join(badLink, 'data', 'apps', 'ws', 'keep.txt'), 'untouched');
    const badPre = join(badLink, 'pre');
    assert.throws(() => restoreBackup(emptyV2.backupDir, badConfig, { preBackupDir: badPre }), /symbolic link/i);
    assert.equal(readFileSync(join(badLink, 'data', 'apps', 'ws', 'keep.txt'), 'utf8'), 'untouched');
    assert.equal(existsSync(join(badLink, 'data', 'life.sqlite')), false);
    assert.deepEqual(existsSync(badPre) ? readdirSync(badPre) : [], []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restoreBackup dryRun catches ancestor/descendant plannedFiles, directory leaves, file ancestors, and preBackupRoot overlaps', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Preflight baseline');
  const baseSnap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const makeSnap = (name: string, mutate: (c: Record<string, any>) => void): string => {
    const copyDir = join(dir, `snap-${name}`);
    mkdirSync(copyDir, { recursive: true });
    for (const rel of collectFiles(baseSnap.backupDir)) {
      const dest = join(copyDir, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(baseSnap.backupDir, rel)));
    }
    const snapCfg = JSON.parse(readFileSync(join(copyDir, 'config.json'), 'utf8'));
    mutate(snapCfg);
    writeFileSync(join(copyDir, 'config.json'), JSON.stringify(snapCfg));
    return copyDir;
  };

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-preflight-'));
  try {
    // 1. plannedFiles ancestor/descendant overlap (including against targetDatabase)
    for (const [name, mutate] of [
      ['file-ancestor', (c: Record<string, any>) => { c.personaFile = 'notes'; c.systemPromptFile = 'notes/system-prompt.md'; }],
      ['db-ancestor', (c: Record<string, any>) => { c.database = 'data/life'; c.personaFile = 'data/life/persona.md'; }],
    ] as const) {
      const snap = makeSnap(name, mutate);
      const caseConfig = join(targetRoot, name, 'config.json');
      assert.throws(() => restoreBackup(snap, caseConfig, { dryRun: true }), /ancestor\/descendant|Conflicting restore destination/i, name);
      assert.throws(() => restoreBackup(snap, caseConfig), /ancestor\/descendant|Conflicting restore destination/i, name);
    }

    // 2. Existing directory leaf for planned file and target database
    const dirLeaf = join(targetRoot, 'dir-leaf');
    mkdirSync(join(dirLeaf, 'persona.md'), { recursive: true });
    assert.throws(() => restoreBackup(baseSnap.backupDir, join(dirLeaf, 'config.json'), { dryRun: true }), /existing directory/i);
    assert.throws(() => restoreBackup(baseSnap.backupDir, join(dirLeaf, 'config.json')), /existing directory/i);

    const dbDirLeaf = join(targetRoot, 'db-dir-leaf');
    mkdirSync(join(dbDirLeaf, 'data', 'life.sqlite'), { recursive: true });
    assert.throws(() => restoreBackup(baseSnap.backupDir, join(dbDirLeaf, 'config.json'), { dryRun: true }), /existing directory/i);
    assert.throws(() => restoreBackup(baseSnap.backupDir, join(dbDirLeaf, 'config.json')), /existing directory/i);

    // 3. Existing non-directory strict ancestor (inside configBase and above configBase)
    const fileAnc = join(targetRoot, 'file-anc');
    mkdirSync(fileAnc, { recursive: true });
    writeFileSync(join(fileAnc, 'blocker'), 'not-a-dir');
    const nestedPersonaSnap = makeSnap('nested-persona', c => { c.personaFile = 'blocker/persona.md'; });
    assert.throws(() => restoreBackup(nestedPersonaSnap, join(fileAnc, 'config.json'), { dryRun: true }), /Expected directory/i);
    assert.throws(() => restoreBackup(nestedPersonaSnap, join(fileAnc, 'config.json')), /Expected directory/i);

    const aboveConfig = join(fileAnc, 'blocker', 'nested', 'config.json');
    assert.throws(() => restoreBackup(baseSnap.backupDir, aboveConfig, { dryRun: true }), /Expected directory ancestor/i);
    assert.throws(() => restoreBackup(baseSnap.backupDir, aboveConfig), /Expected directory ancestor/i);

    // 4. preBackupRoot overlaps caught in dryRun (snapshotDir, target dirs, and existing-config dirs)
    const preCase = join(targetRoot, 'pre-case');
    mkdirSync(join(preCase, 'data', 'existing-apps'), { recursive: true });
    mkdirSync(join(preCase, 'data', 'existing-draw'), { recursive: true });
    const preConfig = join(preCase, 'config.json');
    writeFileSync(preConfig, JSON.stringify({ appsDataDirectory: 'data/existing-apps', drawing: { dir: 'data/existing-draw' } }));
    for (const [preBackupDir, pattern] of [
      [join(baseSnap.backupDir, 'nested'), /inside the snapshot/i],
      [join(preCase, 'data', 'drawings', 'bak'), /overlap with target drawings directory/i],
      [join(preCase, 'data', 'apps', 'bak'), /overlap with target appsDataDirectory/i],
      [join(preCase, 'data', 'existing-draw', 'bak'), /inside drawing\.dir/i],
      [join(preCase, 'data', 'existing-apps', 'bak'), /inside appsDataDirectory/i],
    ] as const) {
      assert.throws(() => restoreBackup(baseSnap.backupDir, preConfig, { dryRun: true, preBackupDir }), pattern);
      assert.throws(() => restoreBackup(baseSnap.backupDir, preConfig, { preBackupDir }), pattern);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('SQLite sidecar skipping only ignores paired regular sidecar files, preserving notes-wal/, foo-wal, and orphan.sqlite-wal', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const wsDir = join(dir, 'data', 'apps', 'workspace');
  mkdirSync(join(wsDir, 'notes-wal'), { recursive: true });
  mkdirSync(join(wsDir, 'dir.sqlite-wal'), { recursive: true });
  writeFileSync(join(wsDir, 'notes-wal', 'note.md'), 'keep directory named notes-wal');
  writeFileSync(join(wsDir, 'dir.sqlite-wal', 'inside.txt'), 'keep directory with sqlite-wal suffix');
  writeFileSync(join(wsDir, 'foo-wal'), 'keep bare foo-wal file');
  writeFileSync(join(wsDir, 'orphan.sqlite-wal'), 'keep orphaned sqlite-wal without base db');
  const stickersPath = join(wsDir, 'stickers.sqlite');
  const stickersDb = new DatabaseSync(stickersPath);
  stickersDb.exec("CREATE TABLE stickers(id TEXT PRIMARY KEY); INSERT INTO stickers VALUES ('s1');");
  stickersDb.close();
  writeFileSync(`${stickersPath}-wal`, 'TRANSIENT_PAIRED_WAL');

  const store = new Store(cfg.database, false);
  event(store, 'Sidecar precision baseline');
  const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-sidecar-precision-'));
  try {
    // 1. createBackup preserves notes-wal/, dir.sqlite-wal/, foo-wal, orphan.sqlite-wal, and skips paired stickers.sqlite-wal.
    const snapWs = join(snap.backupDir, 'apps-data', 'workspace');
    assert.equal(readFileSync(join(snapWs, 'notes-wal', 'note.md'), 'utf8'), 'keep directory named notes-wal');
    assert.equal(readFileSync(join(snapWs, 'dir.sqlite-wal', 'inside.txt'), 'utf8'), 'keep directory with sqlite-wal suffix');
    assert.equal(readFileSync(join(snapWs, 'foo-wal'), 'utf8'), 'keep bare foo-wal file');
    assert.equal(readFileSync(join(snapWs, 'orphan.sqlite-wal'), 'utf8'), 'keep orphaned sqlite-wal without base db');
    assert.equal(existsSync(join(snapWs, 'stickers.sqlite')), true);
    assert.equal(existsSync(join(snapWs, 'stickers.sqlite-wal')), false);

    // 2. inspectBackup succeeds on the snapshot and rejects a manually planted paired sidecar.
    const inspected = inspectBackup(snap.backupDir);
    assert.equal(inspected.integrityOk, true);
    const poisonedSnap = join(targetRoot, 'poisoned-snap');
    for (const rel of collectFiles(snap.backupDir)) {
      const dest = join(poisonedSnap, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(snap.backupDir, rel)));
    }
    writeFileSync(join(poisonedSnap, 'apps-data', 'workspace', 'stickers.sqlite-wal'), 'PLANTED');
    assert.throws(() => inspectBackup(poisonedSnap), /transient SQLite sidecar/i);

    // 3. restoreBackup + createPreRestoreSafetyBackup preserve legitimate -wal entries and skip paired sidecars (nested and root).
    const restoreDir = join(targetRoot, 'restore');
    const existingWs = join(restoreDir, 'data', 'apps', 'workspace');
    mkdirSync(join(existingWs, 'notes-wal'), { recursive: true });
    writeFileSync(join(existingWs, 'notes-wal', 'note.md'), 'old-note');
    writeFileSync(join(existingWs, 'foo-wal'), 'old-foo');
    writeFileSync(join(existingWs, 'orphan.sqlite-wal'), 'old-orphan');
    const oldStickers = new DatabaseSync(join(existingWs, 'stickers.sqlite'));
    oldStickers.exec('CREATE TABLE t(x INT);');
    oldStickers.close();
    writeFileSync(join(existingWs, 'stickers.sqlite-wal'), 'OLD_PAIRED_WAL');
    writeFileSync(join(restoreDir, 'data', 'apps', 'root-wal'), 'old-root-wal');
    const rootDb = new DatabaseSync(join(restoreDir, 'data', 'apps', 'root.sqlite'));
    rootDb.exec('CREATE TABLE t(x INT);');
    rootDb.close();
    writeFileSync(join(restoreDir, 'data', 'apps', 'root.sqlite-wal'), 'OLD_ROOT_PAIRED_WAL');

    const res = restoreBackup(snap.backupDir, join(restoreDir, 'config.json'), { preBackupDir: join(restoreDir, 'pre') });
    assert.ok(res.safetyBackupDir);
    const safetyWs = join(res.safetyBackupDir, 'apps-data', 'workspace');
    assert.equal(readFileSync(join(safetyWs, 'notes-wal', 'note.md'), 'utf8'), 'old-note');
    assert.equal(readFileSync(join(safetyWs, 'foo-wal'), 'utf8'), 'old-foo');
    assert.equal(readFileSync(join(safetyWs, 'orphan.sqlite-wal'), 'utf8'), 'old-orphan');
    assert.equal(existsSync(join(safetyWs, 'stickers.sqlite-wal')), false);
    assert.equal(readFileSync(join(res.safetyBackupDir, 'apps-data-root-files', 'root-wal'), 'utf8'), 'old-root-wal');
    assert.equal(existsSync(join(res.safetyBackupDir, 'apps-data-root-files', 'root.sqlite-wal')), false);

    assert.equal(readFileSync(join(existingWs, 'notes-wal', 'note.md'), 'utf8'), 'keep directory named notes-wal');
    assert.equal(readFileSync(join(existingWs, 'foo-wal'), 'utf8'), 'keep bare foo-wal file');
    assert.equal(readFileSync(join(existingWs, 'orphan.sqlite-wal'), 'utf8'), 'keep orphaned sqlite-wal without base db');
    assert.equal(existsSync(join(existingWs, 'stickers.sqlite-wal')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restoreBackup safety backup preserves distinct existing targetDatabase and distinct/standalone plannedFiles targets', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Snapshot baseline');
  const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-safety-distinct-'));
  try {
    // 1. Both existingDbPath (A) and targetDatabase (B) exist, plus distinct persona/systemPrompt targets.
    const bothDir = join(targetRoot, 'both');
    mkdirSync(join(bothDir, 'data'), { recursive: true });
    const dbA = new DatabaseSync(join(bothDir, 'data', 'active.sqlite'));
    dbA.exec("CREATE TABLE marker(v TEXT); INSERT INTO marker VALUES ('db-a');");
    dbA.close();
    const dbB = new DatabaseSync(join(bothDir, 'data', 'life.sqlite'));
    dbB.exec("CREATE TABLE marker(v TEXT); INSERT INTO marker VALUES ('db-b');");
    dbB.close();
    writeFileSync(join(bothDir, 'active-persona.md'), 'active-persona');
    const activePrompt = 'active-prompt {{persona}}\n<!-- current-context -->';
    writeFileSync(join(bothDir, 'active-prompt.md'), activePrompt);
    writeFileSync(join(bothDir, 'persona.md'), 'doomed-persona');
    writeFileSync(join(bothDir, 'system-prompt.md'), 'doomed-prompt');
    writeFileSync(
      join(bothDir, 'config.json'),
      JSON.stringify({ database: 'data/active.sqlite', personaFile: 'active-persona.md', systemPromptFile: 'active-prompt.md' }),
    );

    const bothRes = restoreBackup(snap.backupDir, join(bothDir, 'config.json'), { preBackupDir: join(bothDir, 'pre') });
    assert.ok(bothRes.safetyBackupDir);
    assert.equal(inspectBackup(bothRes.safetyBackupDir).integrityOk, true);
    const checkDbA = new DatabaseSync(join(bothRes.safetyBackupDir, 'life.sqlite'), { readOnly: true });
    const checkDbB = new DatabaseSync(join(bothRes.safetyBackupDir, 'target-database', 'life.sqlite'), { readOnly: true });
    try {
      assert.equal((checkDbA.prepare('SELECT v FROM marker').get() as { v: string }).v, 'db-a');
      assert.equal((checkDbB.prepare('SELECT v FROM marker').get() as { v: string }).v, 'db-b');
    } finally {
      checkDbA.close();
      checkDbB.close();
    }
    assertPosixMode(join(bothRes.safetyBackupDir, 'target-database'), 0o700);
    assertPosixMode(join(bothRes.safetyBackupDir, 'target-database', 'life.sqlite'), 0o600);
    assert.equal(readFileSync(join(bothRes.safetyBackupDir, 'persona', 'active-persona.md'), 'utf8'), 'active-persona');
    assert.equal(readFileSync(join(bothRes.safetyBackupDir, 'system-prompt', 'active-prompt.md'), 'utf8'), activePrompt);
    assert.equal(readFileSync(join(bothRes.safetyBackupDir, 'target-files', 'persona', 'persona.md'), 'utf8'), 'doomed-persona');
    assert.equal(readFileSync(join(bothRes.safetyBackupDir, 'target-files', 'system-prompt', 'system-prompt.md'), 'utf8'), 'doomed-prompt');
    assertPosixMode(join(bothRes.safetyBackupDir, 'target-files'), 0o700);
    assertPosixMode(join(bothRes.safetyBackupDir, 'target-files', 'persona', 'persona.md'), 0o600);

    // 2. Corrupt existingDbPath (A) + valid targetDatabase (B) records targetDatabase and targetFiles in pre-restore-meta.json.
    const corruptDir = join(targetRoot, 'corrupt');
    mkdirSync(join(corruptDir, 'data'), { recursive: true });
    writeFileSync(join(corruptDir, 'data', 'active.sqlite'), 'not-a-sqlite-db');
    const corruptTargetB = new DatabaseSync(join(corruptDir, 'data', 'life.sqlite'));
    corruptTargetB.exec("CREATE TABLE marker(v TEXT); INSERT INTO marker VALUES ('db-b-only');");
    corruptTargetB.close();
    writeFileSync(join(corruptDir, 'persona.md'), 'doomed-persona-2');
    writeFileSync(join(corruptDir, 'config.json'), JSON.stringify({ database: 'data/active.sqlite', personaFile: 'other.md' }));

    const corruptRes = restoreBackup(snap.backupDir, join(corruptDir, 'config.json'), { preBackupDir: join(corruptDir, 'pre') });
    assert.ok(corruptRes.safetyBackupDir);
    assert.equal(readFileSync(join(corruptRes.safetyBackupDir, 'life.sqlite.corrupt'), 'utf8'), 'not-a-sqlite-db');
    const corruptMeta = JSON.parse(readFileSync(join(corruptRes.safetyBackupDir, 'pre-restore-meta.json'), 'utf8'));
    assert.equal(corruptMeta.targetDatabase.file, 'target-database/life.sqlite');
    assert.equal(corruptMeta.targetDatabase.method, 'vacuum-into');
    assert.deepEqual(corruptMeta.targetFiles, ['target-files/persona/persona.md']);

    // 3. NO DB, config, drawings, or appsData exist — only a planned file (persona.md) exists; triggers safety backup.
    const onlyPersonaDir = join(targetRoot, 'only-persona');
    mkdirSync(onlyPersonaDir, { recursive: true });
    writeFileSync(join(onlyPersonaDir, 'persona.md'), 'standalone-persona');
    const onlyPersonaRes = restoreBackup(snap.backupDir, join(onlyPersonaDir, 'config.json'), {
      preBackupDir: join(onlyPersonaDir, 'pre'),
    });
    assert.ok(onlyPersonaRes.safetyBackupDir);
    assert.equal(readFileSync(join(onlyPersonaRes.safetyBackupDir, 'persona', 'persona.md'), 'utf8'), 'standalone-persona');

    // 4. Snapshot without personaFile in config.json (and no DB/config/drawings/appsData) stores standalone persona under target-files/.
    const bareSnap = join(targetRoot, 'bare-snap');
    for (const rel of collectFiles(snap.backupDir)) {
      if (rel === 'config.json') continue;
      const dest = join(bareSnap, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(snap.backupDir, rel)));
    }
    const bareManifest = JSON.parse(readFileSync(join(snap.backupDir, 'manifest.json'), 'utf8'));
    bareManifest.files = bareManifest.files.filter((f: string) => f !== 'config.json');
    writeFileSync(join(bareSnap, 'manifest.json'), JSON.stringify(bareManifest));

    const bareTarget = join(targetRoot, 'bare-target');
    mkdirSync(bareTarget, { recursive: true });
    writeFileSync(join(bareTarget, 'persona.md'), 'bare-standalone-persona');
    writeFileSync(join(bareTarget, 'system-prompt.md'), 'bare-standalone-prompt');
    const bareRes = restoreBackup(bareSnap, join(bareTarget, 'config.json'), { preBackupDir: join(bareTarget, 'pre') });
    assert.ok(bareRes.safetyBackupDir);
    assert.equal(readFileSync(join(bareRes.safetyBackupDir, 'target-files', 'persona', 'persona.md'), 'utf8'), 'bare-standalone-persona');
    assert.equal(readFileSync(join(bareRes.safetyBackupDir, 'target-files', 'system-prompt', 'system-prompt.md'), 'utf8'), 'bare-standalone-prompt');
    const bareMeta = JSON.parse(readFileSync(join(bareRes.safetyBackupDir, 'pre-restore-meta.json'), 'utf8'));
    assert.deepEqual(bareMeta.targetFiles, ['target-files/persona/persona.md', 'target-files/system-prompt/system-prompt.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restoreBackup rejects preBackupRoot whose deepest existing ancestor symlinks into drawings before mkdirSync', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Symlink preBackup baseline');
  const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-prebackup-symlink-'));
  try {
    const patchedSnap = join(targetRoot, 'snap');
    for (const rel of collectFiles(snap.backupDir)) {
      const dest = join(patchedSnap, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(snap.backupDir, rel)));
    }
    const snapCfg = JSON.parse(readFileSync(join(patchedSnap, 'config.json'), 'utf8'));
    snapCfg.database = 'db/life.sqlite';
    snapCfg.apps.drawing.settings.dir = 'drawings';
    snapCfg.appsDataDirectory = 'apps-data';
    writeFileSync(join(patchedSnap, 'config.json'), JSON.stringify(snapCfg));

    const caseDir = join(targetRoot, 'case');
    mkdirSync(join(caseDir, 'drawings'), { recursive: true });
    writeFileSync(join(caseDir, 'drawings', 'existing.png'), 'keep');
    symlinkSync(join(caseDir, 'drawings'), join(caseDir, 'data'), 'dir');

    const targetConfig = join(caseDir, 'config.json');
    assert.equal(existsSync(join(caseDir, 'data', 'backups')), false);
    assert.throws(() => restoreBackup(patchedSnap, targetConfig, { dryRun: true }), /overlap with target drawings directory/i);
    assert.throws(() => restoreBackup(patchedSnap, targetConfig), /overlap with target drawings directory/i);
    assert.equal(existsSync(join(caseDir, 'drawings', 'backups')), false, 'must not create backups dir inside drawings');
    assert.equal(existsSync(join(caseDir, 'db')), false, 'must not create db dir on rejected restore');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restoreBackup checks active daemon lease on default data/life.sqlite when existing config omits database and snapshot targets another path', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Cross-path lease baseline');
  const snap = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  store.close();

  const targetRoot = mkdtempSync(join(tmpdir(), 'qiuyue-default-db-lease-'));
  try {
    const patchedSnap = join(targetRoot, 'snap');
    for (const rel of collectFiles(snap.backupDir)) {
      const dest = join(patchedSnap, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(join(snap.backupDir, rel)));
    }
    const snapCfg = JSON.parse(readFileSync(join(patchedSnap, 'config.json'), 'utf8'));
    snapCfg.database = 'data/imported.sqlite';
    writeFileSync(join(patchedSnap, 'config.json'), JSON.stringify(snapCfg));

    const targetDir = join(targetRoot, 'target');
    mkdirSync(join(targetDir, 'data'), { recursive: true });
    const targetConfig = join(targetDir, 'config.json');
    // Omit `database` so loadConfig resolves default `data/life.sqlite`.
    writeFileSync(targetConfig, JSON.stringify({ personaFile: 'persona.md' }));
    writeFileSync(join(targetDir, 'persona.md'), 'existing-persona');

    const defaultDb = join(targetDir, 'data', 'life.sqlite');
    const liveStore = new Store(defaultDb, false);
    const release = liveStore.acquireDaemon();
    try {
      liveStore.setSetting('daemon', { ...liveStore.setting<object>('daemon'), pid: 2147483000 });
      assert.throws(() => restoreBackup(patchedSnap, targetConfig, { dryRun: true }), /running|daemon|lease/i);
      assert.throws(() => restoreBackup(patchedSnap, targetConfig), /running|daemon|lease/i);
      assert.equal(existsSync(join(targetDir, 'data', 'imported.sqlite')), false);
      assert.equal(readFileSync(join(targetDir, 'persona.md'), 'utf8'), 'existing-persona');
    } finally {
      release();
      liveStore.close();
    }

    // Once released, dryRun succeeds and real restore backs up default DB while restoring imported.sqlite.
    const plan = restoreBackup(patchedSnap, targetConfig, { dryRun: true });
    assert.equal(plan.dryRun, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('restore excludes daemon opens, pending lease claims and offline writes for the whole replacement', async () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database);
  const lock = cfg.database + '.restore.lock';
  try {
    const snap = createBackup(configPath, cfg, undefined, undefined, store);
    writeFileSync(lock, 'restore in progress');
    assert.throws(() => new Store(cfg.database), /restore is already in progress/);
    assert.throws(() => store.acquireDaemon(), /restore is already in progress/);
    await assert.rejects(requestControl(cfg, { args: ['pause'] }, configPath), /restore is already in progress/);
    assert.equal(readFileSync(lock, 'utf8'), 'restore in progress');
    rmSync(lock);
    store.setSetting('afterSnapshot', true);
    if (process.platform === 'win32') {
      // Windows won't unlink an open WAL. A failed restore must leave the live DB usable.
      assert.throws(() => restoreBackup(snap.backupDir, configPath), /close.*database connections/i);
      assert.equal(store.setting('afterSnapshot'), true);
      assert.equal(existsSync(lock), false);
      store.close();
    }
    restoreBackup(snap.backupDir, configPath);
    assert.throws(() => store.acquireDaemon(), /replaced/);
    const reopened = new Store(cfg.database);
    try {
      assert.equal(reopened.setting('afterSnapshot', false), false);
      reopened.acquireDaemon()();
    } finally { reopened.close(); }
  } finally {
    if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const { code, removed, rollback } of [
  { code: 'EBUSY', removed: false, rollback: true },
  { code: 'EBUSY', removed: true, rollback: false },
  { code: 'EIO', removed: false, rollback: false },
]) {
  test(`restore ${rollback ? 'rolls back' : 'keeps the marker'} on ${code} ${removed ? 'after' : 'before'} WAL removal`, t => {
    const { dir, configPath, cfg } = setupWorkspace();
    const store = new Store(cfg.database);
    t.after(() => {
      if (store.db.isOpen) store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
    const prompt = join(dir, 'system-prompt.md');
    const previous = 'current ' + cfg.systemPrompt;
    writeFileSync(prompt, previous);
    store.setSetting('afterSnapshot', true);
    const wal = cfg.database + '-wal';
    const lock = cfg.database + '.restore.lock';
    if (removed) {
      store.close();
      writeFileSync(wal, 'stale'); // Allow a real unlink even on Windows.
    }
    const fault = Object.assign(new Error('WAL removal failed'), { code });
    const remove = fs.rmSync;
    t.mock.method(fs, 'rmSync', (file: fs.PathLike, options?: fs.RmOptions) => {
      if (file !== wal) return remove(file, options);
      assert.ok(existsSync(wal));
      assert.equal(readFileSync(prompt, 'utf8'), cfg.systemPrompt);
      assert.equal(JSON.parse(readFileSync(lock, 'utf8')).phase, 'publishing');
      if (removed) remove(file, options);
      throw fault;
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => restoreBackup(backupDir, configPath),
        error => error === fault || (error instanceof Error && error.cause === fault));
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    assert.equal(existsSync(wal), !removed);
    if (!rollback) {
      assert.equal(JSON.parse(readFileSync(lock, 'utf8')).phase, 'publishing');
      assert.throws(() => new Store(cfg.database), /restore is already in progress/);
    } else {
      assert.equal(store.setting('afterSnapshot'), true);
      assert.equal(existsSync(lock), false);
      assert.equal(readFileSync(prompt, 'utf8'), previous);
      store.close();
      assert.ok(restoreBackup(backupDir, configPath).restored);
    }
  });
}

test('hot backup excludes both running and edited credentials paths and refuses inline model secrets', () => {
  const { dir, configPath, cfg } = setupWorkspace({ customCredentialsFile: 'operator.json' });
  const store = new Store(cfg.database);
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    const instance = join(cfg.appsDataDirectory, 'configuration');
    mkdirSync(instance, { recursive: true });
    const newFile = join(instance, 'tokens.json');
    writeFileSync(newFile, readFileSync(cfg.credentialsFile), { mode: 0o600 });
    linkSync(newFile, join(instance, 'alias.json'));
    raw.credentialsFile = 'data/apps/configuration/tokens.json';
    writeFileSync(configPath, JSON.stringify(raw));
    assert.equal(loadConfig(configPath).credentialsFile, newFile);
    raw.personaFile = 'operator.json';
    writeFileSync(configPath, JSON.stringify(raw));
    assert.throws(() => loadConfig(configPath), /credential/i);
    const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
    assert.ok(!existsSync(join(backupDir, 'apps-data/configuration/tokens.json')));
    assert.ok(!existsSync(join(backupDir, 'apps-data/configuration/alias.json')));
    assert.ok(!existsSync(join(backupDir, 'persona/operator.json')));
    assert.equal(inspectBackup(backupDir).version, 2);

    mkdirSync(join(backupDir, 'apps-data/configuration'), { recursive: true });
    writeFileSync(join(backupDir, 'apps-data/configuration/tokens.json'), 'old synthetic credentials');
    assert.throws(() => inspectBackup(backupDir), /credential file/);

    raw.personaFile = 'persona.md';
    for (const header of ['X-Api-Key', 'Authorization', 'x-auth-token', 'coOKie']) {
      for (const section of [raw, raw.review, raw.compaction]) {
        const previous = section.model;
        section.model = { ...raw.model, headers: { [header]: 'synthetic' } };
        writeFileSync(configPath, JSON.stringify(raw));
        assert.throws(() => loadConfig(configPath), /apiKeyEnv/);
        assert.throws(() => createBackup(configPath, cfg, undefined, undefined, store), /apiKeyEnv/);
        section.model = previous;
      }
    }
    writeFileSync(configPath, '{broken');
    assert.throws(() => createBackup(configPath, cfg, undefined, undefined, store), /invalid configuration/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('policy-only and layered snapshots survive relocation and restore the previous policy from safety backup', t => {
  for (const full of [false, true]) {
    const { dir, configPath } = setupWorkspace();
    const target = mkdtempSync(join(tmpdir(), 'policy-target-'));
    t.after(() => { for (const root of [dir, target]) rmSync(root, { recursive: true, force: true }); });
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!full) delete raw.systemPromptFile;
    raw.systemPolicyFile = 'settings/policy.md';
    mkdirSync(join(dir, 'settings'));
    writeFileSync(join(dir, raw.systemPolicyFile), 'original policy');
    writeFileSync(configPath, JSON.stringify(raw));
    const cfg = loadConfig(configPath);
    const store = new Store(cfg.database);
    const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
    store.close();
    const inspected = inspectBackup(backupDir);
    assert.ok(inspected.files.includes('system-policy/policy.md'));
    assert.equal(inspected.files.includes('system-prompt/system-prompt.md'), full);
    const dest = join(target, 'config.json');
    const plan = restoreBackup(backupDir, dest, { dryRun: true });
    assert.ok(plan.files.some(item => item.source === 'system-policy/policy.md' && item.target === join(target, raw.systemPolicyFile)));
    assert.deepEqual(readdirSync(target), []);
    restoreBackup(backupDir, dest);
    assert.equal(loadConfig(dest).systemPolicy, 'original policy');
    assert.equal(loadConfig(dest).systemPrompt, cfg.systemPrompt);
    assertPosixMode(join(target, raw.systemPolicyFile), 0o600);
    assert.ok(!existsSync(join(target, 'credentials.json')));
    writeFileSync(join(target, raw.systemPolicyFile), 'newer policy');
    const { safetyBackupDir } = restoreBackup(backupDir, dest);
    assert.equal(loadConfig(dest).systemPolicy, 'original policy');
    assert.ok(inspectBackup(safetyBackupDir!).files.includes('system-policy/policy.md'));
    restoreBackup(safetyBackupDir!, dest);
    assert.equal(loadConfig(dest).systemPolicy, 'newer policy');
  }
});

test('invalid or incomplete policy snapshots are rejected before replacing any files', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(cfg.database);
  const legacy = createBackup(configPath, cfg, undefined, undefined, store);
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  raw.systemPolicyFile = 'policy.md';
  writeFileSync(join(legacy.backupDir, 'config.json'), JSON.stringify(raw));
  writeFileSync(join(dir, 'policy.md'), 'first policy');
  writeFileSync(configPath, JSON.stringify(raw));
  const current = createBackup(configPath, loadConfig(configPath), undefined, undefined, store);
  store.setActivity('unchanged', []);
  store.close();
  const credentials = readFileSync(cfg.credentialsFile);
  const reject = (snapshot: string, pattern: RegExp) => {
    for (const dryRun of [true, false]) assert.throws(() => restoreBackup(snapshot, configPath, { dryRun }), pattern);
    assert.deepEqual(readFileSync(cfg.credentialsFile), credentials);
    assert.equal(readFileSync(join(dir, 'policy.md'), 'utf8'), 'first policy');
    assert.ok(!readdirSync(join(dir, 'data/backups')).some(file => file.startsWith('pre-restore-')));
  };
  reject(legacy.backupDir, /missing.*systemPolicyFile.*new snapshot/i);
  const snapshot = current.backupDir;
  const policy = join(snapshot, 'system-policy', 'policy.md');
  writeFileSync(policy, 'other policy');
  reject(snapshot, /policy.*integrity/i);
  writeFileSync(policy, 'first policy');
  for (const name of ['../policy.md', 'persona.md', 'config.json', 'data/life.sqlite', 'data/apps/unsafe/policy.md',
    'data/life.sqlite-wal', 'data/control.sock', 'credentials.json', 'alias.md']) {
    if (name === 'alias.md') linkSync(cfg.credentialsFile, join(dir, name));
    writeFileSync(join(snapshot, 'config.json'), JSON.stringify({ ...raw, systemPolicyFile: name }));
    reject(snapshot, /policy|credential|escapes|conflicting|overlap/i);
  }
  writeFileSync(join(snapshot, 'config.json'), JSON.stringify(raw));
  rmSync(policy);
  reject(snapshot, /missing/i);
  const after = new Store(cfg.database);
  assert.equal(after.settings().activity, 'unchanged');
  after.close();
});

test('hot snapshots require every referenced template even after startup and alongside a policy', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const template = join(dir, raw.systemPromptFile);
  const store = new Store(cfg.database);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'policy.md'), 'independent');
  for (const systemPolicyFile of [undefined, 'policy.md']) {
    writeFileSync(configPath, JSON.stringify({ ...raw, systemPolicyFile }));
    const running = loadConfig(configPath);
    const root = join(dir, 'snapshots');
    const backup = () => createBackup(configPath, running, root, undefined, store);
    const before = existsSync(root) ? readdirSync(root) : [];
    for (const contents of [undefined, '  ', '{{persona}}', '<!-- current-context -->']) {
      if (contents === undefined) rmSync(template);
      else writeFileSync(template, contents);
      assert.throws(backup, /systemPromptFile|system prompt template/i);
      assert.deepEqual(readdirSync(root), before);
    }
    writeFileSync(template, cfg.systemPrompt!);
    assert.ok(inspectBackup(backup().backupDir).files.includes('system-prompt/system-prompt.md'));
  }
});

test('external templates must match the manifest and remain loadable between preview and restore', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  const target = mkdtempSync(join(tmpdir(), 'template-target-'));
  t.after(() => { for (const path of [dir, target]) rmSync(path, { recursive: true, force: true }); });
  const store = new Store(cfg.database);
  const { backupDir, manifest } = createBackup(configPath, cfg, undefined, undefined, store);
  store.close();
  const dest = join(target, 'config.json');
  const config = join(backupDir, 'config.json');
  const template = join(backupDir, 'system-prompt', 'system-prompt.md');
  const raw = JSON.parse(readFileSync(config, 'utf8'));
  const reject = () => {
    const error = /systemPromptFile|system prompt template|system-prompt/i;
    assert.throws(() => inspectBackup(backupDir), error);
    for (const dryRun of [true, false]) assert.throws(() => restoreBackup(backupDir, dest, { dryRun }), error);
    assert.deepEqual(readdirSync(target), []);
  };
  for (const systemPromptFile of [null, undefined, '  ', 'different.md']) {
    writeFileSync(config, JSON.stringify({ ...raw, systemPromptFile }));
    reject();
  }
  for (const field of ['systemPolicyFile', 'credentialsFile']) {
    writeFileSync(config, JSON.stringify({ ...raw, [field]: './' + raw.systemPromptFile }));
    reject();
  }
  writeFileSync(config, JSON.stringify(raw));
  const manifestFile = join(backupDir, 'manifest.json');
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, files: manifest.files.filter(f => !f.startsWith('system-prompt/')) }));
  reject();
  writeFileSync(manifestFile, JSON.stringify(manifest));
  restoreBackup(backupDir, dest, { dryRun: true });
  for (const contents of ['', '{{persona}}', 'no insertion marker']) {
    writeFileSync(template, contents);
    reject();
  }
  rmSync(template);
  reject();
  writeFileSync(template, cfg.systemPrompt!);
  restoreBackup(backupDir, dest);
  assert.equal(loadConfig(dest).systemPrompt, cfg.systemPrompt);
  const active = join(target, raw.systemPromptFile);
  writeFileSync(active, 'invalid current template');
  for (const dryRun of [true, false]) assert.throws(() => restoreBackup(backupDir, dest, { dryRun }), /system prompt template/i);
  assert.equal(readFileSync(active, 'utf8'), 'invalid current template');
  const previous = 'previous ' + cfg.systemPrompt;
  writeFileSync(active, previous);
  const { safetyBackupDir } = restoreBackup(backupDir, dest);
  assert.equal(loadConfig(dest).systemPrompt, cfg.systemPrompt);
  restoreBackup(safetyBackupDir!, dest);
  assert.equal(loadConfig(dest).systemPrompt, previous);
});

test('policy or template restore failure leaves the original files and database intact and releases locks', t => {
  const { dir, configPath } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'policy.md');
  writeFileSync(path, 'snapshot policy');
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...raw, systemPolicyFile: 'policy.md' }));
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
  store.setActivity('unchanged', []);
  store.close();
  writeFileSync(path, 'current policy');
  const full = join(dir, raw.systemPromptFile);
  const previous = 'current ' + cfg.systemPrompt;
  writeFileSync(full, previous);
  const rename = fs.renameSync;
  let failAt = path;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === failAt) throw new Error('synthetic replacement failure');
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    for (failAt of [path, full, cfg.database]) {
      assert.throws(() => restoreBackup(backupDir, configPath), /synthetic replacement failure/);
      assert.equal(readFileSync(path, 'utf8'), 'current policy');
      assert.equal(readFileSync(full, 'utf8'), previous);
      assert.equal(daemonLeaseHeld(cfg.database), false);
      assert.equal(existsSync(cfg.database + '.restore.lock'), false);
      const after = new Store(cfg.database);
      assert.equal(after.settings().activity, 'unchanged');
      after.close();
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('restore preflight refuses credential-shaped operator documents in a snapshot or a destination', t => {
  const { dir, configPath, cfg } = setupWorkspace();
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const store = new Store(cfg.database);
  const { backupDir } = createBackup(configPath, cfg, undefined, undefined, store);
  store.close();
  const marker = 'synthetic-old-fixture-key';
  const old = JSON.stringify({ changes: [], credentials: { KEY: marker }, version: 1 }, null, 2);
  const persona = join(backupDir, 'persona', 'persona.md');
  const text = readFileSync(persona);
  writeFileSync(persona, old);
  assert.throws(() => inspectBackup(backupDir), /credential/i);
  writeFileSync(persona, text);
  writeFileSync(join(dir, 'system-prompt.md'), old);
  for (const dryRun of [true, false]) {
    assert.throws(() => restoreBackup(backupDir, configPath, { dryRun }), (e: Error) => /credential/i.test(e.message) && !e.message.includes(marker));
  }
  assert.equal(readFileSync(join(dir, 'system-prompt.md'), 'utf8'), old);
  assert.ok(!readdirSync(join(dir, 'data/backups')).some(name => name.startsWith('pre-restore-')));
});

test('preflight protects the current policy and full template before a role change or unusable safety backup', t => {
  const a = setupWorkspace();
  const b = setupWorkspace();
  t.after(() => { for (const root of [a.dir, b.dir]) rmSync(root, { recursive: true, force: true }); });
  const raw = JSON.parse(readFileSync(a.configPath, 'utf8'));
  const active = { ...raw, systemPromptFile: undefined, systemPolicyFile: raw.systemPromptFile };
  writeFileSync(a.configPath, JSON.stringify(active));
  const current = join(a.dir, raw.systemPromptFile);
  writeFileSync(current, 'policy A');
  const store = new Store(a.cfg.database);
  store.setActivity('initial activity', []);
  store.close();
  const other = new Store(b.cfg.database);
  const snapshot = createBackup(b.configPath, b.cfg, undefined, undefined, other);
  const separate = { ...raw, systemPromptFile: 'separate.md' };
  writeFileSync(join(b.dir, 'separate.md'), 'template B {{persona}}\n<!-- current-context -->');
  writeFileSync(b.configPath, JSON.stringify(separate));
  const safe = createBackup(b.configPath, loadConfig(b.configPath), undefined, undefined, other);
  other.close();
  const reject = (snapshotDir: string) => {
    const before = readFileSync(a.configPath);
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(snapshotDir, a.configPath, { dryRun }), /policy|template|systemPromptFile/i);
      assert.deepEqual(readFileSync(a.configPath), before);
      assert.equal(existsSync(join(a.dir, 'data/backups')), false);
    }
  };
  reject(snapshot.backupDir);
  assert.equal(readFileSync(current, 'utf8'), 'policy A');
  for (const field of ['systemPolicyFile', 'systemPromptFile']) {
    writeFileSync(a.configPath, JSON.stringify({ ...raw, systemPromptFile: undefined, [field]: raw.systemPromptFile }));
    rmSync(current);
    reject(safe.backupDir);
    assert.equal(existsSync(current), false);
    writeFileSync(current, '   ');
    reject(safe.backupDir);
    assert.equal(readFileSync(current, 'utf8'), '   ');
  }
  writeFileSync(a.configPath, JSON.stringify(active));
  writeFileSync(current, 'policy A');
  const result = restoreBackup(safe.backupDir, a.configPath);
  assert.ok(loadConfig(a.configPath).systemPrompt?.startsWith('template B'));
  assert.ok(inspectBackup(result.safetyBackupDir!).integrityOk);
  assert.ok(restoreBackup(result.safetyBackupDir!, a.configPath, { dryRun: true }).dryRun);
  restoreBackup(result.safetyBackupDir!, a.configPath);
  assert.equal(loadConfig(a.configPath).systemPolicy, 'policy A');
  const restored = new Store(a.cfg.database);
  assert.equal(restored.settings().activity, 'initial activity');
  restored.close();
});

function oauthFixtureSnapshot(configPath: string, cfg: ReturnType<typeof loadConfig>) {
  const store = new Store(cfg.database);
  try { return createBackup(configPath, cfg, undefined, undefined, store).backupDir; }
  finally { store.close(); }
}

test('legacy OAuth path collisions fail before backup, preview or replacement', t => {
  const { dir, cfg, configPath } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backupDir = oauthFixtureSnapshot(configPath, cfg);
  const original = readFileSync(configPath, 'utf8');
  const legacy = join(backupDir, 'config.json');
  const target = join(dir, 'new', 'config.json');
  for (const name of ['credentials.oauth.json', 'Credentials.OAuth.JSON.lock', 'credentials.oauth.json.lock.guard', 'credentials.oauth.json.1234.tmp']) {
    const changed = JSON.stringify({ ...JSON.parse(original), credentialsFile: 'old/' + name });
    writeFileSync(configPath, changed);
    assert.throws(() => loadConfig(configPath), /reserved for OAuth/);
    assert.throws(() => createBackup(configPath, cfg), /reserved for OAuth/);
    writeFileSync(legacy, changed);
    assert.throws(() => inspectBackup(backupDir), /reserved for OAuth/);
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(backupDir, target, { dryRun }), /reserved for OAuth/);
      assert.equal(existsSync(target), false);
    }
  }
});

test('OAuth sidecars stay out of snapshots and safety copies and survive restore', t => {
  const { dir, cfg, configPath } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(cfg.appsDataDirectory, 'fixture');
  mkdirSync(app, { recursive: true });
  const paths = ['', '.lock', '.lock.guard', '.1234.tmp'].map(ext => join(app, 'credentials.oauth.json' + ext));
  for (const file of paths) writeFileSync(file, 'SYNTHETIC_MARKER');
  const backupDir = oauthFixtureSnapshot(configPath, cfg);
  const { safetyBackupDir } = restoreBackup(backupDir, configPath);
  for (const file of paths) assert.equal(readFileSync(file, 'utf8'), 'SYNTHETIC_MARKER');
  for (const root of [backupDir, safetyBackupDir!]) {
    for (const file of collectFiles(root)) assert.ok(!readFileSync(join(root, file)).includes('SYNTHETIC_MARKER'));
  }
});

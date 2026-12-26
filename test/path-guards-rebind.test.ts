import assert from 'node:assert/strict';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { createCredentialGuard, isSensitiveFilename, readOperatorText } from '../src/credential-guard.js';
import { configPathKey, sameConfigPath, sameLexicalPath } from '../src/platform-io.js';
import { Store } from '../src/store.js';
import {
  SnapshotPathError,
  backupsDirectoryForConfig,
  isRealDirectoryPath,
  isSafeSnapshotId,
  readVerifiedRegularFile,
  resolveSafeSnapshotDir,
} from '../src/webui/fs-guards.js';
import { WebUi } from '../src/webui/server.js';

test('sameLexicalPath and configPathKey enforce Windows verbatim/case equivalence without bypassing POSIX case sensitivity or symlinks', t => {
  assert.equal(
    sameLexicalPath(
      '\\\\?\\C:\\Users\\Demo\\Data\\life.sqlite',
      'c:\\users\\demo\\data\\LIFE.SQLITE',
      'win32',
    ),
    true,
  );
  assert.equal(
    sameLexicalPath(
      '\\\\?\\UNC\\fileserver\\share\\life.sqlite',
      '\\\\FILESERVER\\Share\\life.sqlite',
      'win32',
    ),
    true,
  );
  assert.equal(sameLexicalPath('/tmp/Demo/life.sqlite', '/tmp/demo/life.sqlite', 'linux'), false);
  assert.equal(sameLexicalPath('/tmp/Demo/life.sqlite', '/tmp/Demo/life.sqlite', 'linux'), true);
  assert.equal(
    configPathKey('\\\\?\\C:\\Users\\Demo\\config.json', 'win32'),
    configPathKey('c:\\users\\demo\\CONFIG.JSON', 'win32'),
  );
  assert.notEqual(
    configPathKey('/tmp/Demo/config.json', 'linux'),
    configPathKey('/tmp/demo/config.json', 'linux'),
  );

  // Symlink vs real path must NOT compare lexically equal (prevents bypassing parent-symlink guards).
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-lexical-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realDir = join(dir, 'real');
  const linkDir = join(dir, 'link');
  mkdirSync(realDir);
  symlinkSync(realDir, linkDir);
  const realFile = join(realDir, 'item.txt');
  const linkFile = join(linkDir, 'item.txt');
  writeFileSync(realFile, 'hello');
  assert.equal(sameConfigPath(realFile, linkFile), true);
  assert.equal(sameLexicalPath(realFile, linkFile), false);
});

test('createCredentialGuard handles platform path equivalence, uncreated paths, POSIX case sensitivity, real file identity, and legacy fallbacks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-cred-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. POSIX case-sensitive path semantics (portable unit check across all host OSes).
  const posixLower = '/var/lib/qiuyue/custom.dat';
  const posixUpper = '/var/lib/qiuyue/Custom.dat';
  const posixGuard = createCredentialGuard([posixLower], 'linux');
  assert.equal(posixGuard(posixLower), true);
  assert.equal(posixGuard(posixUpper), false, 'uncreated different-case custom file stays distinct on POSIX');

  // Real-disk existing files: distinct only on case-sensitive filesystems; case-folded/same-inode on NTFS/case-insensitive volumes.
  const customLower = join(dir, 'custom.dat');
  const customUpper = join(dir, 'Custom.dat');
  writeFileSync(customLower, 'secret-bytes');
  writeFileSync(customUpper, 'ordinary-note');
  const fsIsCaseSensitive = readFileSync(customLower, 'utf8') === 'secret-bytes';
  if (process.platform === 'linux') {
    assert.equal(fsIsCaseSensitive, true, 'expected case-sensitive filesystem on Linux');
  }
  const existingGuard = createCredentialGuard([customLower]);
  assert.equal(existingGuard(customLower), true);
  if (process.platform === 'win32' || !fsIsCaseSensitive) {
    assert.equal(existingGuard(customUpper), true, 'case-insensitive host filesystem treats different casing as the same protected file');
  } else {
    assert.equal(existingGuard(customUpper), false, 'distinct existing files with different case stay distinct on POSIX');
  }

  // 2. Real file identity (symlink + hardlink) blocks access under any alias.
  const hardAlias = join(dir, 'hard-alias.md');
  const symAlias = join(dir, 'sym-alias.md');
  linkSync(customLower, hardAlias);
  symlinkSync(customLower, symAlias);
  assert.equal(existingGuard(hardAlias), true);
  assert.equal(existingGuard(symAlias), true);

  // 3. Uncreated path through a symlinked parent directory still matches its real target.
  const realSecretsDir = join(dir, 'real-secrets');
  const linkedSecretsDir = join(dir, 'linked-secrets');
  mkdirSync(realSecretsDir);
  symlinkSync(realSecretsDir, linkedSecretsDir);
  const futureGuard = createCredentialGuard([join(linkedSecretsDir, 'future.dat')]);
  assert.equal(futureGuard(join(realSecretsDir, 'future.dat')), true);
  assert.equal(futureGuard(join(realSecretsDir, 'other.dat')), false);

  // 4. Sensitive filename fallback (/i) works across platforms and rejects backslash segments.
  assert.equal(isSensitiveFilename('Credentials.JSON'), true);
  assert.equal(isSensitiveFilename('credentials.prod.json'), true);
  assert.equal(isSensitiveFilename('.ENV'), true);
  assert.equal(isSensitiveFilename('.env.local'), true);
  assert.equal(isSensitiveFilename('credentials.sub\\prod.json'), false);
  assert.equal(posixGuard('/var/lib/qiuyue/Credentials.JSON'), true);
  assert.equal(posixGuard('/var/lib/qiuyue/.ENV'), true);
  assert.equal(existingGuard(join(dir, 'Credentials.JSON')), true);
  assert.equal(existingGuard(join(dir, '.ENV')), true);

  // 5. Windows platform equivalence: case-insensitive + \\?\ verbatim + slash variants for uncreated paths.
  const winGuard = createCredentialGuard(['\\\\?\\C:\\Users\\Demo\\Qiuyue\\vault.dat'], 'win32');
  assert.equal(winGuard('c:\\users\\demo\\qiuyue\\VAULT.DAT'), true);
  assert.equal(winGuard('C:/Users/Demo/Qiuyue/vault.dat'), true);
  assert.equal(winGuard('\\\\?\\c:\\users\\demo\\qiuyue\\vault.dat'), true);
  assert.equal(winGuard('C:\\Users\\Demo\\Qiuyue\\Credentials.JSON'), true);
  assert.equal(winGuard('C:\\Users\\Demo\\Qiuyue\\policy.md'), false);

  // 6. Content fallback: v1 credential JSON document is rejected even under an arbitrary filename.
  const rotated = join(dir, 'renamed-old-key.txt');
  writeFileSync(rotated, JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'synthetic' }, changes: [] }));
  assert.throws(() => readOperatorText(rotated, existingGuard), /separate from credentials/i);
});

test('fs-guards validates snapshot directories and enforces TOCTOU/symlink/hardlink/size bounds on file reads', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-fs-guards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(isSafeSnapshotId('backup-20261227T000000-000-abcdef'), true);
  for (const bad of ['', '.', '..', 'a..b', '../escape', 'a/b', 'a\\b', '.hidden']) {
    assert.equal(isSafeSnapshotId(bad), false, `expected unsafe snapshot id: ${bad}`);
  }

  const backupsDir = backupsDirectoryForConfig(join(dir, 'config.json'));
  assert.equal(backupsDir, join(dir, 'data', 'backups'));

  // Missing backups root -> 404
  assert.throws(
    () => resolveSafeSnapshotDir(backupsDir, 'backup-20261227T000000-000-abcdef'),
    (e: unknown) => e instanceof SnapshotPathError && e.status === 404,
  );

  // Symlinked backups root -> 400
  const outsideRoot = join(dir, 'outside-backups');
  mkdirSync(outsideRoot);
  mkdirSync(join(dir, 'data'), { recursive: true });
  symlinkSync(outsideRoot, backupsDir);
  assert.throws(
    () => resolveSafeSnapshotDir(backupsDir, 'backup-20261227T000000-000-abcdef'),
    (e: unknown) => e instanceof SnapshotPathError && e.status === 400,
  );
  rmSync(backupsDir);

  // Real backups root with valid snapshot, missing snapshot, file entry, and symlink snapshot
  mkdirSync(backupsDir, { recursive: true });
  const validId = 'backup-20261227T000000-000-123456';
  const validDir = join(backupsDir, validId);
  mkdirSync(validDir);
  const resolved = resolveSafeSnapshotDir(backupsDir, validId);
  assert.equal(resolved.snapshotDir, validDir);

  assert.throws(
    () => resolveSafeSnapshotDir(backupsDir, 'backup-20261227T000000-000-missing'),
    (e: unknown) => e instanceof SnapshotPathError && e.status === 404,
  );
  const fileSnap = join(backupsDir, 'backup-file');
  writeFileSync(fileSnap, 'not-a-dir');
  assert.throws(
    () => resolveSafeSnapshotDir(backupsDir, 'backup-file'),
    (e: unknown) => e instanceof SnapshotPathError && e.status === 400,
  );
  const outsideSnap = join(dir, 'outside-snap');
  mkdirSync(outsideSnap);
  symlinkSync(outsideSnap, join(backupsDir, 'backup-link'));
  assert.throws(
    () => resolveSafeSnapshotDir(backupsDir, 'backup-link'),
    (e: unknown) => e instanceof SnapshotPathError && e.status === 400,
  );

  // isRealDirectoryPath and readVerifiedRegularFile
  const mediaRoot = join(dir, 'media');
  const linkedMediaRoot = join(dir, 'media-link');
  mkdirSync(mediaRoot);
  symlinkSync(mediaRoot, linkedMediaRoot);
  assert.equal(isRealDirectoryPath(mediaRoot), true);
  assert.equal(isRealDirectoryPath(linkedMediaRoot), false);

  const goodFile = join(mediaRoot, 'thumb.webp');
  const payload = Buffer.from('RIFF1234WEBPpayload');
  writeFileSync(goodFile, payload);
  assert.deepEqual(
    readVerifiedRegularFile(goodFile, { minBytes: 12, maxBytes: 1024, nonBlock: true }),
    payload,
  );
  assert.equal(readVerifiedRegularFile(goodFile, { minBytes: 100, maxBytes: 1024 }), undefined);
  assert.equal(readVerifiedRegularFile(goodFile, { maxBytes: 4 }), undefined);
  assert.equal(readVerifiedRegularFile(goodFile, { maxBytes: 1024, validateSize: () => false }), undefined);
  // File accessed via symlinked parent directory must be rejected.
  assert.equal(readVerifiedRegularFile(join(linkedMediaRoot, 'thumb.webp'), { maxBytes: 1024 }), undefined);

  // Symlink leaf and hardlinked file (nlink > 1) must both be rejected.
  const symFile = join(mediaRoot, 'sym.webp');
  symlinkSync(goodFile, symFile);
  assert.equal(readVerifiedRegularFile(symFile, { maxBytes: 1024 }), undefined);

  const hardFile = join(mediaRoot, 'hard.webp');
  linkSync(goodFile, hardFile);
  assert.equal(readVerifiedRegularFile(goodFile, { maxBytes: 1024 }), undefined);
  assert.equal(readVerifiedRegularFile(hardFile, { maxBytes: 1024 }), undefined);
});

test('stopped WebUI rebinds across database/socket config save, portable cross-OS snapshot restore, and safety rollback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-rebind-'));
  const token = 'synthetic-rebind-token-0123456789';
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Resident A.\n');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(base, null, 2) + '\n');
  writeFileSync(
    join(dir, 'credentials.json'),
    JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'synthetic-key' }, changes: [] }),
  );

  const paths = WebUi.paths(configPath);
  const storeA = new Store(paths.database);
  storeA.writeMemory({ kind: 'fiction', title: 'Alpha-Memory', content: 'In DB A.', importance: 5, sources: [] }, true);
  storeA.close();

  // Prepare a second DB for config-save profile switch.
  const dbB = join(dir, 'db-b', 'life.sqlite');
  const storeB = new Store(dbB);
  storeB.writeMemory({ kind: 'fiction', title: 'Beta-Memory', content: 'In DB B.', importance: 5, sources: [] }, true);
  storeB.close();

  // Prepare a portable cross-OS backslash snapshot targeting a third DB, socket, and independent policy.
  const snapSrc = mkdtempSync(join(tmpdir(), 'qiuyue-rebind-snap-'));
  t.after(() => rmSync(snapSrc, { recursive: true, force: true }));
  mkdirSync(join(snapSrc, 'prompts'), { recursive: true });
  writeFileSync(join(snapSrc, 'persona.md'), 'Resident C.\n');
  writeFileSync(join(snapSrc, 'prompts', 'system-policy.md'), 'Cross-OS restored policy.\n');
  const snapRaw = {
    ...base,
    personaFile: 'persona.md',
    systemPolicyFile: 'prompts/system-policy.md',
    database: 'db-c/life.sqlite',
    socket: 'db-c/control.sock',
  };
  const snapConfig = join(snapSrc, 'config.json');
  writeFileSync(snapConfig, JSON.stringify(snapRaw, null, 2) + '\n');
  const snapCfg = loadConfig(snapConfig);
  const storeC = new Store(snapCfg.database);
  storeC.writeMemory({ kind: 'fiction', title: 'Gamma-CrossOS', content: 'From Windows-style snapshot.', importance: 5, sources: [] }, true);
  const snapDir = createBackup(snapConfig, snapCfg, join(dir, 'data', 'backups'), undefined, storeC).backupDir;
  storeC.close();
  // Rewrite snapshot manifest + config.json to simulate a Windows-origin snapshot with backslash relative paths.
  const snapManifest = JSON.parse(readFileSync(join(snapDir, 'manifest.json'), 'utf8'));
  writeFileSync(join(snapDir, 'manifest.json'), JSON.stringify({ ...snapManifest, platform: 'win32' }, null, 2) + '\n');
  writeFileSync(
    join(snapDir, 'config.json'),
    JSON.stringify(
      {
        ...snapRaw,
        systemPolicyFile: 'prompts\\system-policy.md',
        database: 'db-c\\life.sqlite',
        socket: 'db-c\\control.sock',
      },
      null,
      2,
    ) + '\n',
  );
  const snapId = basename(snapDir);

  const app = new WebUi(configPath, token, paths, { managed: true });
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    await app.closeAsync();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. Stopped daemon config save switches database + socket from A -> B.
  const cfgGet = await call('/api/config');
  assert.equal(cfgGet.status, 200);
  const saveRes = await call('/api/config', {
    method: 'PUT',
    body: {
      hash: cfgGet.body.hash,
      raw: { ...cfgGet.body.raw, database: 'db-b/life.sqlite', socket: 'db-b/control.sock' },
    },
  });
  assert.equal(saveRes.status, 200);
  assert.equal(app.paths.database, dbB);
  assert.equal(app.paths.socket, join(dir, 'db-b', 'control.sock'));
  assert.match(JSON.stringify((await call('/api/memories')).body), /Beta-Memory/);

  // 2. Preview + execute restore of portable backslash snapshot C rebinds B -> C.
  const preview = await call('/api/backups/restore', {
    method: 'POST',
    body: { id: snapId, dryRun: true },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.targetDatabase, join(dir, 'db-c', 'life.sqlite'));
  assert.equal(preview.body.targetSocket, join(dir, 'db-c', 'control.sock'));

  const restored = await call('/api/backups/restore', {
    method: 'POST',
    body: { id: snapId, confirm: true },
  });
  assert.equal(restored.status, 200);
  assert.equal(app.paths.database, join(dir, 'db-c', 'life.sqlite'));
  assert.equal(app.paths.socket, join(dir, 'db-c', 'control.sock'));
  assert.match(JSON.stringify((await call('/api/memories')).body), /Gamma-CrossOS/);
  assert.equal(loadConfig(configPath).systemPolicy, 'Cross-OS restored policy.\n');

  // 3. Roll back using the generated pre-restore safety backup and verify rebind C -> B.
  const safetyId = basename(restored.body.safetyBackupDir);
  const rolledBack = await call('/api/backups/restore', {
    method: 'POST',
    body: { id: safetyId, confirm: true },
  });
  assert.equal(rolledBack.status, 200);
  assert.equal(app.paths.database, dbB);
  assert.equal(app.paths.socket, join(dir, 'db-b', 'control.sock'));
  assert.match(JSON.stringify((await call('/api/memories')).body), /Beta-Memory/);
});

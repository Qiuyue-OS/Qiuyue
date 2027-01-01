import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBackup, restoreBackup } from '../../src/backup.js';
import { loadConfig } from '../../src/config.js';
import { assertNotCredentialDocument, createCredentialGuard } from '../../src/credential-guard.js';
import { CredentialConflictError, Credentials, createRedactionSecretSource } from '../../src/credentials.js';
import { GRANT, PLATFORM, deepSeekStore } from '../../src/deepseek-store.js';
import { ACCOUNT, oauthFile, readOAuth, updateOAuth } from '../../src/oauth-store.js';
import { Store } from '../../src/store.js';
import { enableVault, exportVault, importVault, unlockVault, vaultState } from '../../src/vault-management.js';
import { vaultPath } from '../../src/vault.js';
import { ManagedDaemon } from '../../src/webui/daemon.js';
import { OperatorFiles } from '../../src/webui/files.js';
import { deferCleanup } from '../helpers/cleanup.js';

const key = 'synthetic-model-original';
const refresh = 'synthetic-refresh-token';
const grant = 'synthetic-deepseek-token';
const password = 'portable test password';
const raw = JSON.stringify({ version: 1, credentials: { OFFLINE_TEST: key, DISABLED: null }, changes: [],
  [GRANT]: { issuer: PLATFORM, token: grant, status: 'ok', generation: '1', deviceId: 'synthetic' } });
const oauthData = JSON.stringify({ version: 2, extAgentHostId: 'urn:uuid:11223344-1122-3344-8899-112233445566', saved: [],
  accounts: { [ACCOUNT]: { accountId: 'id', provider: 'openai', billingMode: 'subscription', clientId: 'oaiapp_synthetic',
    extAgentHostId: 'urn:uuid:11223344-1122-3344-8899-112233445566', callbackPath: '/auth/callback',
    status: 'reauth_required', scopes: [], updatedAt: 1, refreshToken: refresh } } });

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qy-v-'));
  const original = process.env.QIUYUE_VAULT_KEY_FILE;
  const external = join(root, 'qiuyue-vault.key');
  process.env.QIUYUE_VAULT_KEY_FILE = external;
  writeFileSync(external, 'a5'.repeat(32), { mode: 0o600 });
  deferCleanup(t, () => {
    if (original === undefined) delete process.env.QIUYUE_VAULT_KEY_FILE;
    else process.env.QIUYUE_VAULT_KEY_FILE = original;
    rmSync(root, { recursive: true, force: true });
  });
  function profile(name: string, seed: boolean) {
    const dir = join(root, name);
    mkdirSync(dir);
    const config = join(dir, 'config.json');
    const cfg = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
    cfg.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'OFFLINE_TEST' };
    cfg.life.enabled = false;
    cfg.apps = {};
    cfg.credentialsFile = 'custom-private.json';
    writeFileSync(config, JSON.stringify(cfg));
    writeFileSync(join(dir, cfg.personaFile), 'Test resident');
    const file = join(dir, cfg.credentialsFile);
    const oauth = oauthFile(file);
    if (seed) {
      writeFileSync(file, raw, { mode: 0o600 });
      writeFileSync(oauth, oauthData, { mode: 0o600 });
    }
    const read = () => new Credentials({ file, configPath: config }, {});
    return { dir, config, file, oauth, header: vaultPath(file), read };
  }
  return { ...profile('source', true), root, external, profile };
}

const text = (file: string) => readFileSync(file, 'utf8');
function privateFiles(files: string[], ...other: string[]) {
  for (const path of files) {
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    for (const value of [key, refresh, grant, password, 'a5'.repeat(32), ...other]) {
      assert.ok(!text(path).includes(value), 'plaintext found in ' + path);
    }
    assert.throws(() => assertNotCredentialDocument(text(path)), /credential vault/);
  }
}

test('encrypt both stores, rotate grants and keys, preserve redaction and compare encrypted revisions', async t => {
  const f = fixture(t);
  const before = f.read();
  assert.equal(vaultState(f.config).legacy, true);
  await enableVault(f.config, 'file');
  const current = f.read();
  assert.equal(current.get('OFFLINE_TEST'), key);
  assert.equal(current.get('DISABLED'), undefined);
  assert.equal(current.get(GRANT), undefined);
  assert.equal(new Credentials({ file: f.file }, { OFFLINE_TEST: '' }).get('OFFLINE_TEST'), undefined);
  const secrets = createRedactionSecretSource(() => loadConfig(f.config), current.paths, current);
  assert.throws(() => before.set('OLD', 'old', before.revision), CredentialConflictError);
  const revision = current.set('OFFLINE_TEST', 'synthetic-new-key', current.revision);
  assert.equal(f.read().revision, revision);
  assert.throws(() => current.set('STALE', 'updated', current.revision), CredentialConflictError);
  const store = deepSeekStore(current.get);
  assert.equal(store.grant?.token, grant);
  store.save({ ...store.grant!, token: 'synthetic-new-grant' });
  assert.equal(deepSeekStore(current.get).grant?.token, 'synthetic-new-grant');
  assert.equal(readOAuth(f.oauth).accounts[ACCOUNT]?.refreshToken, refresh);
  await updateOAuth(f.oauth, (doc, checkpoint) => {
    doc.accounts[ACCOUNT]!.refreshToken = 'rotated-oauth';
    checkpoint();
    assert.equal(readOAuth(f.oauth).accounts[ACCOUNT]?.refreshToken, 'rotated-oauth');
  });
  const changed = f.read();
  assert.equal(changed.get('OFFLINE_TEST'), 'synthetic-new-key');
  assert.ok(changed.list(['OFFLINE_TEST']).find(entry => entry.name === 'OFFLINE_TEST')?.set);
  for (const value of [key, grant, refresh, 'synthetic-new-key', 'synthetic-new-grant', 'rotated-oauth']) assert.ok(secrets(changed).includes(value));
  privateFiles([f.header, f.file, f.oauth], 'synthetic-new-key', 'synthetic-new-grant', 'rotated-oauth');
  await assert.rejects(enableVault(f.config, 'password', password), /original provider/);
  const files = new OperatorFiles(f.config);
  assert.throws(() => files.check({ ...files.raw(), credentialsFile: 'elsewhere/p.json' }), /Enable a vault/);
});

test('interrupted two-file migration is recoverable and never replaces a later edit', async t => {
  const f = fixture(t);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === f.oauth) throw new Error('simulated interruption');
    rename(from, to);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(enableVault(f.config, 'file'), /simulated interruption/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(vaultState(f.config).pending, true);
  assert.equal(text(f.oauth), oauthData);
  privateFiles([f.header, f.file]);
  assert.throws(f.read, /incomplete/);
  const encrypted = text(f.file);
  writeFileSync(f.oauth, oauthData + '\n');
  await assert.rejects(enableVault(f.config, 'file'), /changed during migration/);
  assert.equal(text(f.oauth), oauthData + '\n');
  writeFileSync(f.oauth, oauthData);
  await enableVault(f.config, 'file');
  assert.equal(vaultState(f.config).pending, false);
  assert.equal(text(f.file), encrypted);
  assert.equal(f.read().get('OFFLINE_TEST'), key);
  assert.equal(readOAuth(f.oauth).accounts[ACCOUNT]?.refreshToken, refresh);
  privateFiles([f.header, f.file, f.oauth]);
});

test('damaged files, swapped parts, missing descriptors and wrong key locations fail closed', async t => {
  const f = fixture(t);
  process.env.QIUYUE_VAULT_KEY_FILE = join(f.dir, 'key');
  writeFileSync(process.env.QIUYUE_VAULT_KEY_FILE, '1c'.repeat(32));
  await assert.rejects(enableVault(f.config, 'file'), /outside/);
  process.env.QIUYUE_VAULT_KEY_FILE = f.external;
  writeFileSync(f.oauth, '{"bad":"sensitive"');
  await assert.rejects(enableVault(f.config, 'file'), /Invalid private/);
  assert.equal(text(f.file), raw);
  assert.equal(existsSync(f.header), false);
  writeFileSync(f.oauth, oauthData);
  await enableVault(f.config, 'file');
  const encrypted = text(f.file);
  for (const value of [raw, text(f.oauth), encrypted.replace(/"encrypted":"./, '"encrypted":"!')]) {
    writeFileSync(f.file, value);
    assert.throws(f.read, /authenticate/);
  }
  writeFileSync(f.file, encrypted);
  const current = f.read();
  rmSync(f.header);
  assert.throws(() => current.set('TEST', 'must-not-leak', current.revision), /Missing/);
  assert.equal(text(f.file), encrypted);
});

test('archive imports across profiles, never overwrites, and stays out of Life Snapshots', async t => {
  const f = fixture(t);
  const target = f.profile('target', false);
  await enableVault(f.config, 'file');
  await enableVault(target.config, 'file');
  const archive = join(f.dir, 'data', 'apps', 'local_main', 'transfer.qvault');
  await exportVault(f.config, archive, password);
  privateFiles([archive]);
  const original = text(archive);
  await assert.rejects(exportVault(f.config, archive, password), /EEXIST/);
  assert.equal(text(archive), original);
  await assert.rejects(importVault(target.config, archive, 'incorrect password'), /authenticate/);
  assert.equal(target.read().get('OFFLINE_TEST'), undefined);
  await importVault(target.config, archive, password);
  assert.equal(target.read().get('OFFLINE_TEST'), key);
  assert.equal(readOAuth(target.oauth).accounts[ACCOUNT]?.refreshToken, refresh);
  assert.notEqual(text(target.file), text(f.file));
  await assert.rejects(importVault(target.config, archive, password), /empty/);
  const guard = createCredentialGuard(f.file);
  for (const path of [archive, f.external, f.header, f.oauth, f.file]) assert.equal(guard(path), true);
  const cfg = loadConfig(f.config);
  const store = new Store(cfg.database, false);
  const before = [f.header, f.file, f.oauth].map(text);
  let dir;
  try {
    const snapshot = createBackup(f.config, cfg, join(f.dir, 'backups'), undefined, store);
    dir = snapshot.backupDir;
    const files = readdirSync(dir, { recursive: true }) as string[];
    assert.ok(!files.some(name => /qvault|credentials|custom-private/.test(name)));
  } finally { store.close(); }
  restoreBackup(dir, f.config, { dryRun: false });
  assert.deepEqual([f.header, f.file, f.oauth].map(text), before);
});

test('a password vault unlocks a real managed daemon across restarts without passing the password', async t => {
  const f = fixture(t);
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  await enableVault(f.config, 'password', password);
  unlockVault(f.config, password);
  const cfg = loadConfig(f.config);
  const logPath = join(f.dir, 'runtime.log');
  const daemon = new ManagedDaemon({
    configPath: f.config, databasePath: cfg.database, socketPath: cfg.socket, logPath,
    readDaemonPid: () => undefined, execArgv: ['--import', 'tsx'], startupTimeoutMs: 30000,
  });
  deferCleanup(t, () => daemon.close());
  await daemon.start();
  assert.equal(daemon.state().ActiveState, 'active');
  await daemon.command('restart');
  assert.equal(daemon.state().ActiveState, 'active');
  await daemon.close();
  assert.ok(![key, grant, refresh, password].some(v => text(logPath).includes(v)));
});

test('migration respects a running daemon lease and serializes concurrent enable attempts', async t => {
  const f = fixture(t);
  const cfg = loadConfig(f.config);
  const store = new Store(cfg.database, false);
  try {
    store.acquireDaemon();
    await assert.rejects(enableVault(f.config, 'file'), /Stop the daemon/);
    assert.equal(text(f.file), raw);
    assert.equal(existsSync(f.header), false);
  } finally { store.close(); }
  await Promise.all([enableVault(f.config, 'file'), enableVault(f.config, 'file')]);
  assert.equal(f.read().get('OFFLINE_TEST'), key);
  privateFiles([f.header, f.file, f.oauth]);
});

test('legacy linked credentials are readable but never replaced by migration', async t => {
  const f = fixture(t);
  fs.linkSync(f.file, join(f.dir, 'existing-link'));
  assert.equal(vaultState(f.config).legacy, true);
  assert.equal(f.read().get('OFFLINE_TEST'), key);
  await assert.rejects(enableVault(f.config, 'file'), /regular files/);
  assert.equal(text(f.file), raw);
  assert.equal(existsSync(f.header), false);
});

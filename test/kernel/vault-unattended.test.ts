import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Credentials } from '../../src/credentials.js';
import { deepSeekStore, GRANT, PLATFORM } from '../../src/deepseek-store.js';
import { ACCOUNT, readOAuth } from '../../src/oauth-store.js';
import { enableVault, planFileKey, switchVault, unlockVault, vaultState } from '../../src/vault-management.js';
import { createVaultKeyFile, managedKeyPath, vaultKeyFile, vaultKeyName } from '../../src/vault-key-file.js';

const token = 'synthetic-switch-key';
const grant = 'synthetic-switch-deepseek';
const refresh = 'synthetic-switch-oauth';
const password = 'synthetic source password';
const replacement = 'synthetic target password';
const registration = 'urn:uuid:adb911c9-3d51-4bec-af98-7da84df3ddbd';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qy-switch-'));
  const profile = join(root, 'profile');
  mkdirSync(profile);
  const config = join(profile, 'config.json'), file = join(profile, 'credentials.json');
  const oauth = join(profile, 'credentials.oauth.json'), header = join(profile, 'credentials.vault.json');
  const original = { ...process.env };
  for (const k of ['QIUYUE_SERVICE_UNIT', 'CREDENTIALS_DIRECTORY', 'QIUYUE_VAULT_KEY_FILE', 'XDG_CONFIG_HOME']) {
    delete process.env[k];
    t.after(() => {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    });
  }
  process.env.XDG_CONFIG_HOME = join(root, 'settings');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  cfg.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'SYNTHETIC_M' };
  cfg.apps = {};
  writeFileSync(config, JSON.stringify(cfg));
  writeFileSync(join(profile, 'persona.md'), 'Test');
  writeFileSync(file, JSON.stringify({ version: 1, credentials: { SYNTHETIC_M: token, OFF: null }, changes: [],
    [GRANT]: { issuer: PLATFORM, token: grant, status: 'ok', generation: '1', deviceId: 'synthetic' } }), { mode: 0o600 });
  writeFileSync(oauth, JSON.stringify({ version: 2, saved: [], extAgentHostId: registration,
    accounts: { [ACCOUNT]: { accountId: 'id', provider: 'openai', billingMode: 'subscription', clientId: 'oaiapp_synthetic',
      extAgentHostId: registration, callbackPath: '/auth/callback', status: 'reauth_required', scopes: [], updatedAt: 1, refreshToken: refresh } } }), { mode: 0o600 });
  const files = () => [header, file, oauth].map(path => readFileSync(path, 'utf8'));
  function cli(args: string[], input?: string, env?: NodeJS.ProcessEnv) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args, '--config', config,
      ...(input ? ['--password-stdin'] : [])], { env: { ...process.env, ...env }, encoding: 'utf8', input, timeout: 30_000 });
    if (child.error) throw child.error;
    for (const secret of [password, replacement, token, grant, refresh]) {
      assert.ok(!(child.stdout + child.stderr).includes(secret));
    }
    return child;
  }
  function check() {
    const credentials = new Credentials({ file }, {});
    assert.equal(credentials.get('SYNTHETIC_M'), token);
    assert.equal(credentials.get('OFF'), undefined);
    assert.equal(deepSeekStore(credentials.get).grant?.token, grant);
    assert.equal(readOAuth(oauth).accounts[ACCOUNT]?.refreshToken, refresh);
    for (const value of [password, replacement, token, grant, refresh]) assert.ok(files().every(text => !text.includes(value)));
  }
  return { root, profile, config, file, header, oauth, cli, check, files };
}

test('switch passwords and file protection in fresh processes, preserve grants, and require the named credential on service launches', async t => {
  const f = fixture(t);
  await enableVault(f.config, 'password', password);
  const before = f.files();
  const change = ['vault', 'switch', '--provider', 'file'];
  assert.equal(f.cli(change, replacement).status, 1);
  assert.deepEqual(f.files(), before);
  assert.equal(existsSync(process.env.XDG_CONFIG_HOME!), false);
  const result = f.cli(change, password);
  assert.equal(result.status, 0, result.stderr);
  f.check();
  const key = managedKeyPath(JSON.parse(readFileSync(f.header, 'utf8')).id);
  const serviceEnv = { QIUYUE_SERVICE_UNIT: 'test.service', CREDENTIALS_DIRECTORY: join(f.root, 'runtime'),
    XDG_CONFIG_HOME: join(f.root, 'other') };
  mkdirSync(serviceEnv.CREDENTIALS_DIRECTORY);
  assert.equal(f.cli(['validate'], undefined, serviceEnv).status, 1);
  const copy = join(serviceEnv.CREDENTIALS_DIRECTORY, vaultKeyName);
  writeFileSync(copy, readFileSync(key), { mode: 0o400 });
  assert.equal(f.cli(['validate'], undefined, serviceEnv).status, 0);
  const other = join(f.root, 'unrelated.key');
  createVaultKeyFile(other);
  assert.equal(f.cli(['validate'], undefined, { ...serviceEnv, QIUYUE_VAULT_KEY_FILE: other }).status, 1);
  const next = f.cli(['vault', 'switch', '--provider', 'password'], replacement);
  assert.equal(next.status, 0, next.stderr);
  assert.throws(() => unlockVault(f.config, password), /authenticate/);
  unlockVault(f.config, replacement);
  f.check();
  assert.ok(existsSync(key), 'retired keys are never destroyed implicitly');
});

test('provider change recovers from interruption with the new key and rejects a stale plan', async t => {
  const f = fixture(t);
  await enableVault(f.config, 'password', password);
  const plan = planFileKey(f.config);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (a: string, b: string) => {
    if (b === f.oauth) throw new Error('interrupted switch');
    rename(a, b);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(switchVault(f.config, 'file', undefined, plan), /interrupted switch/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(vaultState(f.config).pending);
  assert.throws(() => planFileKey(f.config), /Resume/);
  await assert.rejects(enableVault(f.config, 'password', password), /original provider/);
  await enableVault(f.config, 'file');
  assert.equal(vaultState(f.config).pending, false);
  f.check();
  const before = f.files();
  await assert.rejects(switchVault(f.config, 'file', undefined, plan), /Vault changed/);
  assert.deepEqual(f.files(), before);
});

test('only matching credentials trigger file mode, with no fallback to transient or replaced keys', async t => {
  const f = fixture(t);
  process.env.CREDENTIALS_DIRECTORY = join(f.root, 'supplied');
  mkdirSync(process.env.CREDENTIALS_DIRECTORY);
  assert.equal(vaultKeyFile(), undefined);
  assert.throws(() => planFileKey(f.config), /persistent/);
  const path = join(process.env.CREDENTIALS_DIRECTORY, vaultKeyName);
  createVaultKeyFile(path);
  assert.equal(vaultKeyFile(), path);
  const key = readFileSync(path);
  assert.throws(() => createVaultKeyFile(path), /EEXIST/);
  assert.deepEqual(readFileSync(path), key);
  await enableVault(f.config, 'file');
  f.check();
  rmSync(path);
  assert.throws(() => planFileKey(f.config), /original vault key/);
  assert.equal(existsSync(path), false);
});

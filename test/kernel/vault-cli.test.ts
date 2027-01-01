import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCli } from '../../src/cli.js';
import { Credentials } from '../../src/credentials.js';
import { Store } from '../../src/store.js';
import { unlockVault } from '../../src/vault-management.js';

const credentials = 'synthetic-key-for-offline-cli';
const vaultPassword = ' synthetic 密码 123 ';
const archivePassword = 'synthetic archive passphrase';

function cli(configPath: string, args: string[], input = '', keyFile?: string) {
  const env = { ...process.env };
  delete env.QIUYUE_VAULT_KEY_FILE;
  delete env.QIUYUE_MANAGED_VAULT;
  if (keyFile) env.QIUYUE_VAULT_KEY_FILE = keyFile;
  const proc = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args, '--config', configPath], {
    encoding: 'utf8', env, input, timeout: 30_000,
  });
  if (proc.error) throw proc.error;
  for (const secret of [credentials, vaultPassword.trim(), archivePassword]) {
    assert.ok(!(proc.stderr + proc.stdout).includes(secret), 'CLI must not report secret values');
  }
  return proc;
}

test('vault CLI validates flags and describes password input in both languages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-vault-args-'));
  const umask = process.umask();
  t.after(() => { process.umask(umask); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'config.json');
  const output: string[] = [];
  const run = (...args: string[]) => runCli([...args, '--config', path], { log: line => output.push(line) });
  await run('vault', '--help');
  assert.match(output.pop()!, /--password-stdin/);
  for (const args of [
    ['vault', 'enable'], ['vault', 'enable', '--provider', 'plaintext'], ['vault', 'status', '--out', 'foo'],
    ['vault', 'import'], ['vault', 'export', 'foo'], ['vault', 'status', '--password-stdin'],
    ['vault', 'enable', '--provider', 'system', '--password-stdin'], ['status', '--provider', 'password'],
    ['init', '--password-stdin'], ['webui', '--desktop', '--password-stdin'],
  ]) await assert.rejects(run(...args), /vault|--password-stdin/);
  writeFileSync(path, '{"uiLanguage":"zh"}');
  await run('help');
  assert.match(output.pop()!, /凭据库[\s\S]*\.qvault/);
});

test('CLI migrates, unlocks and transfers a password vault across independent processes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-vault-password-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = join(dir, 'config.json');
  const primary = join(dir, 'credentials.json');
  const archive = join(dir, 'transfer.qvault');
  writeFileSync(join(dir, 'persona.md'), 'Synthetic profile.');
  writeFileSync(profile, JSON.stringify({
    personaFile: 'persona.md',
    model: { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'TEST_CLI_SECRET' },
    apps: {},
  }));
  const original = JSON.stringify({ version: 1, credentials: { TEST_CLI_SECRET: credentials }, changes: [] });
  writeFileSync(primary, original, { mode: 0o600 });

  const enable = ['vault', 'enable', '--provider', 'password'];
  const rejected = cli(profile, enable, vaultPassword);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /--password-stdin/);
  assert.equal(readFileSync(primary, 'utf8'), original);
  const created = cli(profile, [...enable, '--password-stdin'], vaultPassword);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).provider, 'password');
  assert.ok(!readFileSync(primary, 'utf8').includes(credentials));

  const status = cli(profile, ['vault', 'status']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).unlocked, false);
  const valid = cli(profile, ['validate', '--password-stdin'], vaultPassword);
  assert.equal(valid.status, 0, valid.stderr || valid.stdout);
  assert.equal(JSON.parse(valid.stdout).valid, true);
  new Store(join(dir, 'data/life.sqlite'), false, 'UTC').close();
  const paused = cli(profile, ['pause']);
  assert.equal(paused.status, 0, paused.stderr);
  const actions = cli(profile, ['actions', 'unknown', '--password-stdin'], vaultPassword);
  assert.equal(actions.status, 0, actions.stderr);
  const auth = ['auth', 'openai', 'status', '--password-stdin'];
  assert.equal(cli(profile, auth, archivePassword).status, 1);
  const unlocked = cli(profile, auth, vaultPassword);
  assert.equal(unlocked.status, 0, unlocked.stderr);
  assert.equal(JSON.parse(unlocked.stdout).status, 'signed_out');

  const transfer = cli(profile, ['vault', 'export', '--out', archive, '--password-stdin'], vaultPassword + '\r\n' + archivePassword + '\n');
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.ok(!readFileSync(archive, 'utf8').includes(credentials));

  const second = join(dir, 'second');
  mkdirSync(second);
  const target = join(second, 'config.json');
  writeFileSync(target, '{}');
  const destination = cli(target, [...enable, '--password-stdin'], vaultPassword);
  assert.equal(destination.status, 0, destination.stderr);
  const imported = cli(target, ['vault', 'import', archive, '--password-stdin'], vaultPassword + '\n' + archivePassword);
  assert.equal(imported.status, 0, imported.stderr);
  unlockVault(target, vaultPassword);
  assert.equal(new Credentials({ file: join(second, 'credentials.json') }, {}).get('TEST_CLI_SECRET'), credentials);
});

test('explicit file key enables encryption on init and requires opt-in migration for legacy credentials', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-vault-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'external-key');
  writeFileSync(keyFile, 'a1'.repeat(32) + '\n', { mode: 0o600 });
  const config = join(dir, 'profile', 'config.json');
  const initialized = cli(config, ['init', '--no-local-chat'], '', keyFile);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.doesNotMatch(initialized.stdout, /API key in .*credentials\.json/);
  const state = cli(config, ['vault', 'status'], '', keyFile);
  assert.equal(JSON.parse(state.stdout).provider, 'file');

  const existing = join(dir, 'existing');
  mkdirSync(existing);
  const profile = join(existing, 'config.json');
  writeFileSync(profile, '{}');
  const raw = JSON.stringify({ version: 1, credentials: { TEST_CLI_SECRET: credentials }, changes: [] });
  writeFileSync(join(existing, 'credentials.json'), raw, { mode: 0o600 });
  const denied = cli(profile, ['auth', 'openai', 'status'], '', keyFile);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /vault enable --provider file/);
  assert.equal(readFileSync(join(existing, 'credentials.json'), 'utf8'), raw);
});

test('vault enable writes nothing beside a database this release cannot open', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-vault-old-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const keyFile = join(mkdtempSync(join(dir, 'key-')), 'key');
  writeFileSync(keyFile, 'a1'.repeat(32) + '\n', { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ database: 'history.sqlite' }));
  const raw = JSON.stringify({ version: 1, credentials: { TEST_CLI_SECRET: credentials }, changes: [] });
  writeFileSync(join(dir, 'credentials.json'), raw, { mode: 0o600 });
  const old = new DatabaseSync(join(dir, 'history.sqlite'));
  old.exec('PRAGMA journal_mode=WAL; CREATE TABLE events(id TEXT); PRAGMA user_version=2');
  old.close();
  const before = readdirSync(dir).sort();
  for (const [args, input] of [
    [['vault', 'enable', '--provider', 'file'], ''],
    [['vault', 'enable', '--provider', 'password', '--password-stdin'], vaultPassword],
  ] as const) {
    const refused = cli(config, [...args], input, keyFile);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /cannot open the database .*history\.sqlite \(user_version 2\), so nothing was changed/);
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.equal(readFileSync(join(dir, 'credentials.json'), 'utf8'), raw);
  }
});

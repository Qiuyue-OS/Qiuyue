import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Credentials } from '../../src/credentials.js';
import { prepareDockerVault } from '../../src/docker-init.js';
import { Store } from '../../src/store.js';
import { vaultState } from '../../src/vault-management.js';

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qy-docker-'));
  const data = join(root, 'data');
  const dir = join(root, 'volume');
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(data);
  const env = { explicit: process.env.QIUYUE_VAULT_KEY_FILE, system: process.env.CREDENTIALS_DIRECTORY };
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  delete process.env.CREDENTIALS_DIRECTORY;
  t.after(() => {
    if (env.explicit === undefined) delete process.env.QIUYUE_VAULT_KEY_FILE;
    else process.env.QIUYUE_VAULT_KEY_FILE = env.explicit;
    if (env.system === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = env.system;
    rmSync(root, { recursive: true, force: true });
  });
  const config = join(data, 'config.json');
  return {
    root, config, data, dir, file: join(data, 'credentials.json'), key: join(dir, 'qiuyue-vault.key'),
    init: (migrate = false, lang?: 'en' | 'zh') => prepareDockerVault(config, dir, migrate, lang),
  };
}

test('Compose provisions a new vault before starter files, preserves it across starts and refuses a lost key', async t => {
  const f = sandbox(t);
  await f.init();
  const key = readFileSync(f.key, 'utf8');
  assert.match(key, /^[a-f0-9]{64}\n$/i);
  assert.equal(vaultState(f.config).provider, 'file');
  if (process.platform !== 'win32') assert.equal(statSync(f.key).mode & 0o777, 0o600);
  assert.ok(!readFileSync(f.file, 'utf8').includes(key.trim()));
  const bytes = readFileSync(f.file);
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  await f.init(); // First invocation interrupted before config.json.
  writeFileSync(f.config, '{}');
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  await f.init();
  assert.equal(readFileSync(f.key, 'utf8'), key);
  assert.deepEqual(readFileSync(f.file), bytes);
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  rmSync(f.key);
  for (const migrate of [false, true]) {
    await assert.rejects(f.init(migrate), /original qiuyue-vault/);
    assert.equal(existsSync(f.key), false);
    assert.deepEqual(readFileSync(f.file), bytes);
  }
});

test('Compose refuses an existing plaintext installation and leaves it untouched until explicit migration', async t => {
  const f = sandbox(t);
  writeFileSync(f.config, '{}');
  const secret = 'synthetic-legacy-test-token';
  const clear = JSON.stringify({ version: 1, credentials: { EXAMPLE: secret }, changes: [] });
  writeFileSync(f.file, clear, { mode: 0o600 });
  await assert.rejects(f.init(), /qiuyue-init migrate/);
  assert.equal(readFileSync(f.file, 'utf8'), clear);
  assert.equal(existsSync(f.key), false);
  await f.init(true);
  assert.equal(vaultState(f.config).provider, 'file');
  assert.ok(!readFileSync(f.file, 'utf8').includes(secret));
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  process.env.CREDENTIALS_DIRECTORY = f.dir;
  assert.equal(new Credentials({ file: f.file }, {}).get('EXAMPLE'), secret);
});

test('Compose starts a profile with an unreadable configuration unchanged so it can be repaired', async t => {
  const f = sandbox(t);
  writeFileSync(f.config, '{');
  await f.init();
  assert.equal(readFileSync(f.config, 'utf8'), '{');
  assert.equal(existsSync(f.file), false);
  assert.equal(existsSync(f.key), false);
});

test('an explicitly mounted Compose secret always wins and never gets regenerated', async t => {
  const f = sandbox(t);
  const external = join(f.root, 'secret');
  process.env.QIUYUE_VAULT_KEY_FILE = external;
  await assert.rejects(f.init());
  assert.equal(existsSync(f.key), false);
  assert.equal(existsSync(external), false);
  writeFileSync(external, 'b4'.repeat(32), { mode: 0o600 });
  await f.init();
  assert.equal(existsSync(f.key), false);
  assert.equal(vaultState(f.config).provider, 'file');
  assert.equal(readFileSync(external, 'utf8'), 'b4'.repeat(32));
});

test('Compose migration checks the offline lease and legacy data before provisioning a key', async t => {
  const f = sandbox(t);
  writeFileSync(f.config, JSON.stringify({ database: 'life.sqlite' }));
  writeFileSync(f.file, JSON.stringify({ version: 1, credentials: {}, changes: [] }), { mode: 0o600 });
  const store = new Store(join(f.root, 'data', 'life.sqlite'));
  try {
    store.acquireDaemon();
    await assert.rejects(f.init(true), /Stop the daemon/);
    assert.equal(existsSync(f.key), false);
  } finally { store.close(); }
  writeFileSync(f.file, '{');
  await assert.rejects(f.init(true), /Invalid credential file/);
  assert.equal(existsSync(f.key), false);
  assert.equal(readFileSync(f.file, 'utf8'), '{');
});

test('Compose never asks to encrypt, nor encrypts, beside a database this release cannot open', async t => {
  const f = sandbox(t);
  writeFileSync(f.config, '{}');
  const clear = JSON.stringify({ version: 1, credentials: { EXAMPLE: 'synthetic' }, changes: [] });
  writeFileSync(f.file, clear, { mode: 0o600 });
  mkdirSync(join(f.data, 'data'));
  const database = join(f.data, 'data', 'life.sqlite');
  const old = new DatabaseSync(database);
  old.exec('CREATE TABLE events(id TEXT); PRAGMA user_version=2');
  old.close();
  const files = () => [readdirSync(f.data), readdirSync(join(f.data, 'data')), readdirSync(f.dir), readFileSync(f.file, 'utf8')];
  const before = files();
  for (const migrate of [false, true]) {
    await assert.rejects(f.init(migrate), (error: Error) => {
      assert.match(error.message, /cannot open the database .*life\.sqlite \(user_version 2\), so nothing was changed/);
      assert.match(error.message, /cannot be undone/);
      assert.match(error.message, /docs\/upgrading\.md#upgrading-from-040-or-earlier-to-050/);
      assert.doesNotMatch(error.message, /qiuyue-init|install\.sh/);
      return true;
    });
    delete process.env.QIUYUE_VAULT_KEY_FILE;
    assert.deepEqual(files(), before);
  }
  rmSync(database);
  // With the database set aside, the refusal names a command that works without a downloaded script.
  for (const lang of ['en', 'zh'] as const) {
    await assert.rejects(f.init(false, lang), new RegExp(`curl -fsSL https://qiuyue-os\\.github\\.io/install\\.sh \\| sh -s -- ${lang} migrate`));
  }
  await f.init(true);
  assert.equal(vaultState(f.config).provider, 'file');
});

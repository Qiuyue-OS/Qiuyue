import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Credentials } from '../src/credentials.js';
import { prepareDockerVault } from '../src/docker-init.js';
import { Store } from '../src/store.js';
import { vaultState } from '../src/vault-management.js';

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
    root, config, dir, file: join(data, 'credentials.json'), key: join(dir, 'qiuyue-vault.key'),
    init: (migrate = false) => prepareDockerVault(config, dir, migrate),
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

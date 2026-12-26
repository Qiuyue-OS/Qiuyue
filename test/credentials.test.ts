import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Credentials, CredentialConflictError, appCredentialReferences, credentialNames, credentialPaths, redactionSecrets } from '../src/credentials.js';
import { loadUiLanguage, ui } from '../src/ui-language.js';
import { loadConfig } from '../src/config.js';
import { installStaticPackageApp } from './packaged-apps.js';

function fixture(work: (paths: ReturnType<typeof credentialPaths>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-credentials-'));
  try { work(credentialPaths(join(dir, 'config.json'))); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const saved = (credentials: Record<string, string | null>) => JSON.stringify({ version: 1, credentials, changes: [] });

test('only environment and file credentials resolve, including explicit empty and disabled values', () => fixture(paths => {
  writeFileSync(join(dirname(paths.file), '.env'), 'A=legacy-a\nB=legacy-b\nC=legacy-c\nD=legacy-d\nQIUYUE_UI_LANGUAGE=zh\nABANDONED_TOKEN=ignored-secret\n');
  writeFileSync(paths.file, saved({ A: 'file-a', B: 'file-b', C: null, UNUSUAL: 'private-value-1234' }));
  const credentials = new Credentials(paths, { A: 'external-a', B: '' });
  assert.equal(credentials.get('A'), 'external-a');
  assert.equal(credentials.get('B'), undefined, 'an explicitly empty external variable is not silently replaced');
  assert.equal(credentials.get('C'), undefined, 'disabled credentials never fall through to .env');
  assert.equal(credentials.get('D'), undefined);
  assert.equal(credentials.list(['D']).find(item => item.name === 'D')?.source, 'missing');
  assert.equal(credentials.get('MISSING'), undefined);
  const list = credentials.list(['A', 'B', 'C', 'D']);
  assert.deepEqual(list.find(item => item.name === 'A'), { name: 'A', source: 'environment', writable: false, set: true, value: '••••al-a' });
  assert.equal(list.find(item => item.name === 'UNUSUAL')?.value, '••••1234', 'every file entry is masked regardless of its name');
  assert.ok(!list.some(item => ['QIUYUE_UI_LANGUAGE', 'ABANDONED_TOKEN'].includes(item.name)));
  assert.ok(!JSON.stringify(credentials).includes('private-value'));
  assert.throws(() => credentials.set('A', 'replacement', credentials.revision), /external environment/);
}));

test('writes stay private, preserve running snapshots, detect stale edits and retain metadata without old values', () => fixture(paths => {
  writeFileSync(join(dirname(paths.file), '.env'), 'MY_KEY=legacy-old-secret\n');
  writeFileSync(paths.file, saved({ MY_KEY: 'file-old-secret' }));
  chmodSync(paths.file, 0o644);
  const running = new Credentials(paths, {});
  running.set('MY_KEY', 'new-value-5678', running.revision);
  if (process.platform !== 'win32') {
    assert.equal(statSync(paths.file).mode & 0o777, 0o600);
  }
  assert.equal(running.get('MY_KEY'), 'file-old-secret');
  const current = new Credentials(paths, {});
  assert.equal(current.get('MY_KEY'), 'new-value-5678');
  assert.equal(process.env.MY_KEY, undefined);
  assert.throws(() => running.set('OTHER', 'lost-update', running.revision), CredentialConflictError);
  assert.throws(() => current.set('OTHER', 'lost-update', running.revision), CredentialConflictError);
  current.set('MY_KEY', null, current.revision);
  const disabled = new Credentials(paths, {});
  assert.equal(disabled.get('MY_KEY'), undefined);
  const text = readFileSync(paths.file, 'utf8');
  assert.ok(!text.includes('file-old-secret') && !text.includes('new-value-5678'));
  assert.deepEqual(JSON.parse(text).changes.map((change: any) => change.action), ['set', 'disable']);
  assert.ok(JSON.parse(text).changes.every((change: any) => Object.keys(change).sort().join() === 'action,at,name'));
}));

test('dotenv changes do not affect credential revisions or writes', () => fixture(paths => {
  const env = join(dirname(paths.file), '.env');
  const credentials = new Credentials(paths, {});
  writeFileSync(env, 'MODEL_API_KEY="malformed\nignored');
  assert.equal(new Credentials(paths, {}).revision, credentials.revision);
  credentials.set('MODEL_API_KEY', 'file-value', credentials.revision);
  assert.equal(new Credentials(paths, {}).get('MODEL_API_KEY'), 'file-value');
  assert.equal(readFileSync(env, 'utf8'), 'MODEL_API_KEY="malformed\nignored');
}));

test('invalid credential files and edits fail without disclosing secrets', () => fixture(paths => {
  writeFileSync(paths.file, '{"credential":"sensitive-malformed-value');
  assert.throws(() => new Credentials(paths, {}), error => error instanceof Error && !error.message.includes('sensitive-malformed-value'));
  rmSync(paths.file);
  const current = new Credentials(paths, {});
  assert.throws(() => current.set('BAD NAME', 'x', current.revision), /name/);
  assert.throws(() => current.set('KEY', 'a\nb', current.revision), /single line/);
  assert.throws(() => credentialPaths(join(dirname(paths.file), 'config.json'), 'config.json'), /separate/);
}));

test('interface language comes only from configuration, without reading dotenv or changing the environment', () => fixture(paths => {
  const path = join(dirname(paths.file), 'config.json');
  const old = process.env.QIUYUE_UI_LANGUAGE;
  process.env.QIUYUE_UI_LANGUAGE = 'zh';
  writeFileSync(join(dirname(paths.file), '.env'), 'QIUYUE_UI_LANGUAGE=zh\n');
  try {
    loadUiLanguage(path); assert.equal(ui('English', 'Chinese'), 'English');
    writeFileSync(path, JSON.stringify({ uiLanguage: 'zh' }));
    loadUiLanguage(path); assert.equal(ui('English', 'Chinese'), 'Chinese');
    writeFileSync(path, '{}'); loadUiLanguage(path);
    assert.equal(ui('English', 'Chinese'), 'English');
    assert.equal(process.env.QIUYUE_UI_LANGUAGE, 'zh');
  } finally {
    if (old === undefined) delete process.env.QIUYUE_UI_LANGUAGE; else process.env.QIUYUE_UI_LANGUAGE = old;
    rmSync(path, { force: true }); loadUiLanguage(path);
  }
}));

test('credential paths and interface language are ordinary validated configuration without credential values', () => fixture(paths => {
  const dir = dirname(paths.file); const path = join(dir, 'config.json');
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Test persona');
  installStaticPackageApp(join(dir, 'apps'), 'discord');
  installStaticPackageApp(join(dir, 'apps'), 'telegram');
  const load = (extra: object) => { writeFileSync(path, JSON.stringify({ ...base, ...extra })); return loadConfig(path); };
  assert.equal(load({}).credentialsFile, paths.file);
  assert.equal(load({ credentialsFile: 'private/keys.json', uiLanguage: 'zh' }).credentialsFile, join(dir, 'private/keys.json'));
  assert.equal(load({ uiLanguage: 'zh' }).uiLanguage, 'zh');
  for (const credentialsFile of ['', null, 42, 'config.json']) assert.throws(() => load({ credentialsFile }), /credentialsFile/);
  assert.throws(() => load({ uiLanguage: 'invalid' }), /uiLanguage/);
}));

test('credential discovery covers core fields, built-in apps, and external SDK v3 apps statically without executing code', () => fixture(paths => {
  const dir = dirname(paths.file);
  const path = join(dir, 'config.json');
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Test persona');
  installStaticPackageApp(join(dir, 'apps'), 'discord');
  installStaticPackageApp(join(dir, 'apps'), 'telegram');

  const extDir = join(dir, 'apps', 'ext-media');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, 'index.mjs'), 'throw new Error("MUST_NOT_LOAD_EXTERNAL_CODE");\n');
  writeFileSync(join(extDir, 'app.json'), JSON.stringify({
    id: 'ext-media',
    apiVersion: 3,
    name: 'External Media',
    version: '1.0.0',
    traits: {
      multiInstance: true,
      account: { platform: 'ext', required: false, defaultTokenEnv: 'EXT_DEFAULT_TOKEN' },
    },
    configSchema: {
      type: 'object',
      properties: {
        apiKeyEnv: { type: 'string', credential: true },
        secondarySecretEnv: { type: 'string', credential: true },
      },
      additionalProperties: false,
    },
  }));

  writeFileSync(path, JSON.stringify({
    ...base,
    apps: {
      ...base.apps,
      'web-search': { app: 'web-search', enabled: true },
      discord_main: { app: 'discord', enabled: false, accountId: '1234567890123456789', tokenEnv: 'DISCORD_BOT_TOKEN' },
      telegram_main: { app: 'telegram', enabled: false, accountId: '123456789', tokenEnv: 'TELEGRAM_BOT_TOKEN' },
      discord_alt: { app: 'discord', enabled: false, accountId: '987654321012345678', tokenEnv: 'DISCORD_ALT_TOKEN' },
      ext_one: { app: 'ext-media', enabled: true, settings: { apiKeyEnv: 'EXT_ONE_API_KEY' } },
      ext_two: { app: 'ext-media', enabled: false, tokenEnv: 'EXT_TWO_TOKEN', settings: { secondarySecretEnv: 'EXT_TWO_SECONDARY' } },
    },
  }));

  const cfg = loadConfig(path);
  const refs = appCredentialReferences(cfg);
  const enabledRefs = appCredentialReferences(cfg, undefined, { enabledOnly: true });
  const names = credentialNames(cfg);

  // Core + built-in + external default, overridden tokenEnv, and configSchema credential fields all discovered statically
  for (const expected of [
    'MODEL_API_KEY',
    'WEBUI_TOKEN',
    'DISCORD_ALT_TOKEN',
    'TELEGRAM_BOT_TOKEN',
    'DISCORD_BOT_TOKEN',
    'DEEPSEEK_API_KEY',
    'EXT_DEFAULT_TOKEN',
    'EXT_ONE_API_KEY',
    'EXT_TWO_TOKEN',
    'EXT_TWO_SECONDARY',
  ]) {
    assert.ok(names.includes(expected), `expected credential name ${expected} in [${names.join(', ')}]`);
  }
  assert.ok(refs.some(ref => ref.appId === 'ext-media' && ref.instanceId === 'ext_one' && ref.name === 'EXT_ONE_API_KEY' && ref.source === 'settings-field'));
  assert.ok(refs.some(ref => ref.appId === 'ext-media' && ref.instanceId === 'ext_two' && ref.name === 'EXT_TWO_TOKEN' && ref.source === 'instance-token'));

  // Display-scoped discovery (`enabledOnly: true`) excludes disabled apps while keeping enabled apps' refs.
  assert.ok(enabledRefs.some(ref => ref.appId === 'web-search' && ref.name === 'DEEPSEEK_API_KEY'));
  assert.ok(enabledRefs.some(ref => ref.appId === 'ext-media' && ref.instanceId === 'ext_one' && ref.name === 'EXT_ONE_API_KEY'));
  assert.equal(enabledRefs.some(ref => ref.instanceId === 'discord_main'), false);
  assert.equal(enabledRefs.some(ref => ref.instanceId === 'ext_two'), false);
}));

test('Credentials.remove deletes stored entries with revision checks, rejects env-managed keys, and keeps redaction intact', () => fixture(paths => {
  const dir = dirname(paths.file);
  writeFileSync(paths.file, JSON.stringify({
    version: 1,
    credentials: { LEGACY_NULL_KEY: null, UNUSED_KEY: 'unused-secret-value-777', ENV_KEY: null },
    changes: [],
  }, null, 2) + '\n');
  const initial = new Credentials(paths, { ENV_KEY: 'external-env-secret' });

  // External env-managed keys cannot be removed via file operations.
  assert.throws(() => initial.remove('ENV_KEY', initial.revision), /external environment/);
  // Stale revision is rejected with CredentialConflictError.
  assert.throws(() => initial.remove('LEGACY_NULL_KEY', 'stale-revision'), CredentialConflictError);
  // Missing keys cannot be removed.
  assert.throws(() => initial.remove('NOT_IN_FILE', initial.revision), /not stored in the credential file/);

  // Removing a legacy null entry deletes it cleanly and records an audit change.
  initial.remove('LEGACY_NULL_KEY', initial.revision);
  const afterNull = new Credentials(paths, {});
  assert.equal(afterNull.list().some(item => item.name === 'LEGACY_NULL_KEY'), false);
  const savedAfterNull = JSON.parse(readFileSync(paths.file, 'utf8'));
  assert.equal(Object.hasOwn(savedAfterNull.credentials, 'LEGACY_NULL_KEY'), false);
  assert.equal(savedAfterNull.changes.at(-1)?.action, 'disable');
  assert.equal(savedAfterNull.changes.at(-1)?.removed, true);
  assert.equal(savedAfterNull.changes.at(-1)?.name, 'LEGACY_NULL_KEY');

  // Removing an unused key clears it from disk while redaction helpers still cover disabled fallback envs.
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue');
  const cfgPath = join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(base));
  const cfg = loadConfig(cfgPath);
  const secrets = redactionSecrets(cfg, new Credentials(paths, { DEEPSEEK_API_KEY: 'env-deepseek-secret-999' }));
  assert.ok(secrets.includes('unused-secret-value-777'));
  assert.ok(secrets.includes('env-deepseek-secret-999'));

  afterNull.remove('UNUSED_KEY', afterNull.revision);
  const afterUnused = new Credentials(paths, {});
  assert.equal(afterUnused.get('UNUSED_KEY'), undefined);
  assert.equal(afterUnused.list().some(item => item.name === 'UNUSED_KEY'), false);
}));


test('v1 removal audit remains readable by legacy clients across writes and explicit downgrade preparation', () => fixture(paths => {
  const legacy = {
    version: 1, credentials: { KEEP: 'example', EMPTY: null },
    changes: [{ name: 'OLD', at: 12, action: 'remove' }, { name: 'KEEP', at: 34, action: 'set' }],
  };
  writeFileSync(paths.file, JSON.stringify(legacy));
  const first = new Credentials(paths, {});
  first.remove('EMPTY', first.revision);
  const data = JSON.parse(readFileSync(paths.file, 'utf8'));
  assert.ok(data.changes.every((item: any) => ['set', 'disable', 'migrate'].includes(item.action)));
  assert.deepEqual(data.credentials, { KEEP: 'example' });
  assert.deepEqual(data.changes[0], { name: 'OLD', at: 12, action: 'disable', removed: true });
  assert.deepEqual(data.changes[1], legacy.changes[1]);
  assert.equal(data.changes[2].removed, true);
  const next = new Credentials(paths, {});
  next.set('NEW', 'test', next.revision);
  assert.deepEqual(JSON.parse(readFileSync(paths.file, 'utf8')).changes.slice(0, 3), data.changes);

  writeFileSync(paths.file, JSON.stringify(legacy));
  const rollback = new Credentials(paths, {});
  assert.throws(() => rollback.prepareDowngrade('stale'), CredentialConflictError);
  assert.equal(rollback.prepareDowngrade(rollback.revision), true);
  const converted = JSON.parse(readFileSync(paths.file, 'utf8'));
  assert.deepEqual(converted.credentials, legacy.credentials);
  assert.deepEqual(converted.changes, data.changes.slice(0, 2));
  const compatible = new Credentials(paths, {});
  assert.equal(compatible.prepareDowngrade(compatible.revision), false);
}));

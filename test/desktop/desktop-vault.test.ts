import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deferCleanup } from '../helpers/cleanup.js';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { html } from '../../src/webui/public/lib.js';
import { VaultPanel } from '../../src/webui/public/vault.js';

const token = 'desktop-vault-synthetic-session';
const password = 'test-only-password-0123456789';
const secret = 'synthetic-model-credential-9876';
const endpoint = '/api/desktop/vault';

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-desktop-vault-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A separate process for each launch also clears the vault session cache. */
async function launch(t: TestContext, dir: string, external?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, QIUYUE_DESKTOP_SESSION_TOKEN: token };
  delete env.QIUYUE_VAULT_KEY_FILE;
  delete env.CREDENTIALS_DIRECTORY;
  delete env.QIUYUE_SERVICE_UNIT;
  if (external) env.QIUYUE_VAULT_KEY_FILE = external;
  const child = spawn(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../../src/cli.ts', import.meta.url)), 'webui', '--desktop', '--managed',
    ...(external ? [] : ['--portable']), '--host', '127.0.0.1', '--port', '0', '--config', join(dir, 'config.json'),
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const end = once(child, 'close');
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { log += chunk; });
  deferCleanup(t, async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await end;
    for (const value of [password, secret, token]) assert.equal(log.includes(value), false);
  });
  await t.waitFor(() => assert.ok(child.exitCode !== null || /QIUYUE_WEBUI_READY .*\n/.test(log)), { timeout: 20_000 });
  const line = log.split('\n').find(item => item.startsWith('QIUYUE_WEBUI_READY '));
  assert.ok(line);
  const origin = new URL(JSON.parse(line.slice('QIUYUE_WEBUI_READY '.length)).url).origin;
  const call = (path: string, body?: unknown, headers?: Record<string, string>, method = body === undefined ? 'GET' : 'POST') =>
    fetch(origin + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json', ...headers } });
  const state = async () => {
    const response = await call('/api/overview');
    assert.equal(response.status, 423);
    return (await response.json()).desktopVault;
  };
  return { call, state, shutdown: async () => {
    assert.equal((await call('/api/desktop/shutdown', {})).status, 200);
    const [code] = await end;
    assert.equal(code, 0);
  } };
}

test('portable startup protects onboarding and only the local authenticated operator can set or unlock the vault', async t => {
  const dir = profile(t);
  const first = await launch(t, dir);
  assert.deepEqual(await first.state(), { provider: 'password', creating: true, legacy: false, pending: false });
  const create = { ...await first.state(), password };
  for (const path of ['/api/secrets', '/api/life', '/api/config', '/api/live', '/chat', '/oauth/callback']) {
    assert.equal((await first.call(path)).status, 423, path);
  }
  assert.equal((await first.call('/api/onboarding/init', {})).status, 423);
  assert.equal((await first.call('/chat/connect', {})).status, 423);
  assert.equal((await first.call(endpoint, create, { Authorization: '' })).status, 401);
  assert.equal((await first.call(endpoint, create, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await first.call(endpoint, create, { Origin: '' })).status, 403);
  assert.equal((await first.call(endpoint, { ...create, password: 'short' })).status, 400);
  assert.equal(existsSync(join(dir, 'credentials.json')), false);
  assert.equal((await first.call(endpoint, create)).status, 200);
  assert.equal((await first.call(endpoint, create)).status, 409);
  assert.equal((await first.call('/api/onboarding/init', { lang: 'zh', installLocalChat: false })).status, 200);
  const { revision, vaultProvider } = await (await first.call('/api/secrets')).json();
  assert.equal(vaultProvider, 'password');
  assert.equal((await (await first.call('/api/desktop/info')).json()).vaultStartup, 'password');
  const setAutomatic = (autoStartDaemon: boolean) =>
    first.call('/api/desktop/settings', { autoStartDaemon }, {}, 'PUT');
  assert.equal((await setAutomatic(false)).status, 200);
  assert.equal((await setAutomatic(true)).status, 200, 'a password is a prerequisite, not a prohibition');
  const saved = await first.call('/api/secrets', { revision, name: 'SYNTHETIC_VAULT_KEY', value: secret }, {}, 'PUT');
  assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes(secret), false);
  const bytes = readFileSync(join(dir, 'credentials.json'), 'utf8');
  assert.ok(JSON.parse(bytes).qiuyueVault);
  assert.ok(!bytes.includes(secret) && !bytes.includes(password));
  await first.shutdown();

  const next = await launch(t, dir);
  const unlock = await next.state();
  assert.deepEqual(unlock, { provider: 'password', creating: false, legacy: false, pending: false, lang: 'zh', waitingToStart: true });
  const denied = await next.call(endpoint, { ...unlock, password: 'invalid-' + password });
  assert.equal(denied.status, 423);
  assert.equal((await denied.text()).includes(password), false);
  assert.equal((await next.call('/api/secrets')).status, 423);
  assert.equal(readFileSync(join(dir, 'credentials.json'), 'utf8'), bytes);
  assert.equal((await next.call(endpoint, { ...unlock, password })).status, 200);
  assert.match(await (await next.call('/api/secrets')).text(), /••••9876/);
  await next.shutdown();

  const config = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, '{');
  const repair = await launch(t, dir);
  const challenge = await repair.state();
  assert.equal(challenge.repairing, true);
  assert.equal((await repair.call('/api/config')).status, 423);
  assert.equal((await repair.call(endpoint, { ...challenge, password })).status, 200);
  const { hash, text } = await (await repair.call('/api/config')).json();
  assert.equal(text, '{');
  const { revision: secretRevision } = await (await repair.call('/api/secrets')).json();
  const repaired = await repair.call('/api/config', { raw, hash, secretRevision }, {}, 'PUT');
  assert.equal(repaired.status, 200);
  assert.equal(readFileSync(join(dir, 'credentials.json'), 'utf8'), bytes);
  await repair.shutdown();
});

test('existing plaintext stays untouched until explicit desktop migration, including a shutdown while locked', async t => {
  const dir = profile(t);
  const config = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  config.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'SYNTHETIC_VAULT_KEY', baseUrl: 'http://127.0.0.1:1/v1' };
  config.life.enabled = config.embedding.enabled = false;
  config.apps = {};
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  writeFileSync(join(dir, config.personaFile), 'Test resident');
  const file = join(dir, 'credentials.json');
  const previous = JSON.stringify({ version: 1, credentials: { SYNTHETIC_VAULT_KEY: secret }, changes: [] });
  writeFileSync(file, previous, { mode: 0o600 });
  const first = await launch(t, dir);
  assert.equal((await first.state()).legacy, true);
  assert.equal(existsSync(join(dir, config.database)), false);
  await first.shutdown();
  assert.equal(readFileSync(file, 'utf8'), previous);
  const next = await launch(t, dir);
  const request = { ...await next.state(), password };
  assert.equal((await next.call(endpoint, { ...request, legacy: false })).status, 409);
  assert.equal(readFileSync(file, 'utf8'), previous);
  assert.equal((await next.call(endpoint, request)).status, 200);
  assert.equal(readFileSync(file, 'utf8').includes(secret), false);
  assert.match(await (await next.call('/api/secrets')).text(), /••••9876/);
  // The managed child needs the same vault key, without inheriting the password.
  await t.waitFor(async () => {
    const overview = await (await next.call('/api/overview')).json();
    assert.equal(overview.status?.ready, true);
  }, { timeout: 20_000 });
  await next.shutdown();
  const log = readFileSync(join(dir, 'data', 'runtime.log'), 'utf8');
  assert.equal(log.includes(secret) || log.includes(password), false);
});

test('desktop migration beside an earlier database says so instead of asking to stop the daemon', async t => {
  const dir = profile(t);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ database: 'life.sqlite' }));
  const file = join(dir, 'credentials.json');
  const previous = JSON.stringify({ version: 1, credentials: { SYNTHETIC_VAULT_KEY: secret }, changes: [] });
  writeFileSync(file, previous, { mode: 0o600 });
  const old = new DatabaseSync(join(dir, 'life.sqlite'));
  old.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE events(id TEXT); PRAGMA user_version=2');
  old.close();
  const app = await launch(t, dir);
  const request = { ...await app.state(), password };
  assert.equal((await app.call(endpoint, request)).status, 423);
  const refused = await app.state();
  assert.equal(refused.failure, 'database');
  assert.match(refused.message.en, /cannot open the database .*life\.sqlite \(user_version 2\), so nothing was changed/);
  assert.match(refused.message.zh, /打不开数据库.*未做任何改动/);
  assert.equal(readFileSync(file, 'utf8'), previous);
  assert.equal(existsSync(join(dir, 'credentials.vault.json')), false);
  // The panel shows that message, from the state the server sent.
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, { window, document });
  try {
    const mount = document.querySelector('main')!;
    render(html`<${VaultPanel} vault=${refused} refresh=${() => {}} />`, mount);
    assert.equal(mount.querySelector('[role="alert"]')?.textContent, refused.message.en);
    render(null, mount);
  } finally {
    for (const key of ['window', 'document']) {
      if (globals[key]) Object.defineProperty(globalThis, key, globals[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
  // Setting the database aside is enough. The running app needs no restart.
  rmSync(join(dir, 'life.sqlite'));
  assert.equal((await app.call(endpoint, request)).status, 200);
  await app.shutdown();
});

test('desktop with an external key auto-opens a fresh vault and stays locked if it loses the key', async t => {
  const dir = profile(t);
  const key = join(profile(t), 'key');
  writeFileSync(key, '91'.repeat(32), { mode: 0o600 });
  const ready = await launch(t, dir, key);
  assert.equal((await ready.call('/api/secrets')).status, 200);
  assert.equal(JSON.parse(readFileSync(join(dir, 'credentials.vault.json'), 'utf8')).provider, 'file');
  const settings = (autoStartDaemon: boolean) =>
    ready.call('/api/desktop/settings', { autoStartDaemon }, {}, 'PUT');
  assert.equal((await settings(false)).status, 200);
  assert.equal((await (await ready.call('/api/desktop/info')).json()).vaultStartup, 'file');
  // A live unlocked session must not conceal an invalid key at the next launch.
  for (const replace of [() => rmSync(key), () => writeFileSync(key, '92'.repeat(32), { mode: 0o600 })]) {
    replace();
    const rejected = await settings(true);
    assert.equal(rejected.status, 409);
    const info = await (await ready.call('/api/desktop/info')).json();
    assert.equal(info.vaultStartup, 'file-unavailable');
    assert.equal(info.settings.autoStartDaemon, false);
    assert.equal((await ready.call('/api/secrets')).status, 200);
    const diagnostics = JSON.stringify(info) + await rejected.text();
    assert.ok(!diagnostics.includes(key) && !diagnostics.includes('92'.repeat(32)));
  }
  writeFileSync(key, '91'.repeat(32));
  assert.equal((await settings(true)).status, 200);
  await ready.shutdown();
  writeFileSync(key, '92'.repeat(32));
  const locked = await launch(t, dir, key);
  const state = await locked.state();
  assert.equal(state.provider, 'file');
  assert.equal(state.failure, 'file');
  assert.equal((await locked.call(endpoint, { ...state, provider: 'password', password })).status, 400);
  writeFileSync(key, '91'.repeat(32));
  assert.equal((await locked.call(endpoint, state)).status, 200);
  await locked.shutdown();
});

test('a malformed legacy credential file allows configuration repair without enabling plain writes', async t => {
  const dir = profile(t);
  const config = JSON.stringify({ uiLanguage: 'zh', credentialsFile: 'original.json' });
  writeFileSync(join(dir, 'config.json'), '{');
  const locked = await launch(t, dir);
  assert.equal((await locked.call('/api/overview')).status, 400);
  assert.equal(existsSync(join(dir, 'credentials.vault.json')), false);
  writeFileSync(join(dir, 'original.json'), '{"broken":"' + secret, { mode: 0o600 });
  writeFileSync(join(dir, 'config.json'), config);
  const issue = await locked.call('/api/overview');
  assert.equal(issue.status, 400);
  assert.equal((await issue.text()).includes(secret), false);
  assert.equal((await (await locked.call('/api/config')).json()).text, config);
  assert.equal((await locked.call('/api/secrets', { value: secret }, {}, 'PUT')).status, 400);
  assert.equal((await locked.call('/api/life')).status, 400);
  assert.equal(existsSync(join(dir, 'credentials.json')), false);
  writeFileSync(join(dir, 'original.json'), JSON.stringify({ version: 1, credentials: { EXAMPLE: secret }, changes: [] }));
  assert.equal((await locked.state()).legacy, true);
  await locked.shutdown();
});

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { readAppsLockfile } from '../../src/app-pkg.js';
import { Store } from '../../src/store.js';
import { AccountScans } from '../../src/webui/account-scans.js';
import { scan } from '../../packages/qq-bot/account-setup.js';
import { hash } from '../../src/webui/files.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { deferred } from '../helpers/runtime.js';
import { packageCatalogText } from '../helpers/package-catalog.js';
import { startTestWebUi } from '../helpers/webui-server.js';

const qr = '/qq-bot/qr';
const appId = '123456789';
const env = 'QQ_BOT_SECRET_' + appId;
const secret = 'synthetic-app-secret';
const discord = 'https://discord.com/api/v10';
const discordToken = 'synthetic.discord.token';
const tgToken = '51234:synthetic-token';
const telegram = 'https://api.telegram.org/bot' + tgToken;
const forbidden = [secret, discordToken, tgToken, 'api.telegram.org/bot', 'test-task-', 'connect.html?', 'task_id'];
const json = (data: unknown, status = 200) => Response.json(data, { status });
const read = (file: string) => readFileSync(file, 'utf8');

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-bots-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const keys = join(dir, 'credentials.json');
  const apps = join(dir, 'apps');
  const bundle = join(dir, 'bundled', 'qq-bot');
  mkdirSync(bundle, { recursive: true });
  copyFileSync(new URL('../../packages/qq-bot/app.json', import.meta.url), join(bundle, 'app.json'));
  writeFileSync(join(bundle, 'catalog.json'), packageCatalogText('qq-bot'));
  writeFileSync(join(bundle, 'index.mjs'), 'throw Error("WebUI must not execute App code");');
  copyFileSync(new URL('../../config.example.json', import.meta.url), config);
  writeFileSync(join(dir, 'persona.md'), 'Test persona');
  writeFileSync(keys, JSON.stringify({ version: 1, credentials: { QQ_BOT_SECRET: 'manual-key' }, changes: [] }));
  const { app, server } = await startTestWebUi(t, config, 'operator', { bundledAppsDir: join(dir, 'bundled') });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const localFetch = globalThis.fetch;
  const requests: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const mock = { request: (_url: string, _init: RequestInit): Response | Promise<Response> => { throw Error('Unexpected fetch'); } };
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return mock.request(url, init);
  });
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => logs.push(args.join(' ')));
  }
  t.after(() => {
    for (const word of forbidden) assert.ok(!logs.join('\n').includes(word), 'log contains sensitive data');
    for (const { init } of requests) assert.equal(init.redirect, 'error');
  });
  async function call(path: string, body?: object, status = 200, headers = {}, method = body ? 'POST' : 'GET') {
    const res = await localFetch(origin + '/api/apps' + path, {
      method, headers: { Authorization: 'Bearer operator', 'Content-Type': 'application/json', Origin: origin, ...headers },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    // Only the operator's waiting snapshot is allowed to expose the scan URL.
    const visible = { ...data };
    if (data.state === 'waiting') delete visible.qrUrl;
    for (const word of forbidden) assert.ok(!JSON.stringify(visible).includes(word), 'response contains sensitive data');
    return data;
  }
  const versions = () => ({
    hash: hash(read(config)),
    secretRevision: app.files.credentials().revision,
  });
  const disk = () => [read(config), read(keys)];
  const cancel = (id: string) => call(qr + '/' + id, {}, 200, {}, 'DELETE');
  return { app, mock, requests, call, cancel, versions, disk, config, keys, apps, bundle };
}

function completed(key: Buffer, badTag = false) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([iv, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  if (badTag) encrypted[encrypted.length - 1] = encrypted.at(-1)! ^ 1;
  return { status: 2, bot_appid: Number(appId), bot_encrypt_secret: encrypted.toString('base64') };
}

function mockQq(ctx: Awaited<ReturnType<typeof setup>>, statuses: number[] = []) {
  const keys: Buffer[] = [];
  const pending = deferred<Response>();
  const polling = deferred();
  const tasks: string[] = [];
  ctx.mock.request = (url, init) => {
    const body = JSON.parse(String(init.body));
    if (url === 'https://q.qq.com/lite/create_bind_task') {
      keys.push(Buffer.from(body.key, 'base64'));
      return json({ retcode: 0, data: { task_id: 'test-task-' + keys.length + '/+' } });
    }
    if (url !== 'https://q.qq.com/lite/poll_bind_result') throw Error('Unexpected endpoint');
    tasks.push(body.task_id);
    if (statuses.length) return json({ retcode: 0, data: { status: statuses.shift() } });
    polling.resolve();
    return pending.promise; // Deliberately deliver even after abort to exercise the commit guard.
  };
  return {
    keys, tasks,
    async ready() {
      await Promise.race([polling.promise, delay(5000, null, { ref: false }).then(() => assert.fail('No poll'))]);
    },
    async respond(data: object = completed(keys.at(-1)!)) {
      pending.resolve(json({ retcode: 0, data }));
      await setImmediate();
    },
  };
}

test('QQ first scan installs a static official bundle, refreshes 1 → 3 → 2 and commits once before DELETE', async t => {
  const ctx = await setup(t);
  const qq = mockQq(ctx, [1, 3]);
  const versions = ctx.versions();
  const now = Date.now();
  const start = await ctx.call(qr, versions);
  assert.equal(start.state, 'waiting');
  assert.ok(start.expiresAt >= now + 300_000 && start.expiresAt <= Date.now() + 300_000);
  assert.equal(start.qrUrl, 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=test-task-1%2F%2B&source=&_wv=2');
  assert.equal(readAppsLockfile(ctx.apps).apps['qq-bot']?.source.kind, 'builtin-package');
  assert.deepEqual(ctx.versions(), versions);
  await qq.ready();
  assert.deepEqual(qq.tasks, ['test-task-1/+', 'test-task-1/+', 'test-task-2/+']);
  assert.deepEqual(qq.keys.map(key => key.length), [32, 32]);
  assert.notDeepEqual(qq.keys[0], qq.keys[1]);
  assert.ok(ctx.requests.every(req => req.init.method === 'POST'));
  assert.deepEqual(await ctx.call(qr + '/' + start.id), { ...start, qrUrl: start.qrUrl.replace('task-1', 'task-2') });
  await qq.respond();
  const saved = { id: start.id, state: 'saved', instanceId: 'qqbot_main', accountId: appId, restartRequired: true };
  assert.deepEqual(await ctx.cancel(start.id), saved);
  assert.deepEqual(await ctx.call(qr + '/' + start.id), saved);
  const apps = ctx.app.files.raw().apps;
  assert.deepEqual(apps.qqbot_main, {
    app: 'qq-bot', enabled: true, accountId: appId, tokenEnv: env, settings: { authMode: 'oauth2', receive: 'websocket' },
  });
  assert.deepEqual(Object.keys(apps).filter(id => apps[id].app === 'qq-bot'), ['qqbot_main']);
  assert.deepEqual(JSON.parse(read(ctx.keys)).credentials, { QQ_BOT_SECRET: 'manual-key', [env]: secret });
  assert.equal(JSON.parse(read(ctx.keys)).changes.length, 1);
  const savedFile = lstatSync(ctx.keys);
  assert.ok(savedFile.isFile(), 'credentials must be a regular file');
  // Windows uses ACLs. Verify the operator can reopen the file for updates on every platform.
  closeSync(openSync(ctx.keys, 'r+'));
  if (process.platform !== 'win32') assert.equal(savedFile.mode & 0o777, 0o600);
  assert.ok(!read(ctx.config).includes(secret));
  for (const { id } of ctx.app.files.history('config')) assert.ok(!ctx.app.files.version('config', id).includes(secret));
});

test('QQ leaves existing manual Webhook configuration and default secret intact', async t => {
  const ctx = await setup(t);
  await ctx.call('/packages/install', { source: 'qq-bot' });
  const raw = ctx.app.files.raw();
  const manual = { app: 'qq-bot', accountId: '53214567', tokenEnv: 'QQ_BOT_SECRET', settings: { receive: 'webhook', webhookPort: 8222 } };
  raw.apps.qqbot_main = manual;
  ctx.app.files.saveConfig(raw);
  const qq = mockQq(ctx);
  const { id } = await ctx.call(qr, ctx.versions());
  await qq.respond();
  assert.equal((await ctx.call(qr + '/' + id)).instanceId, 'qqbot_2');
  assert.deepEqual(ctx.app.files.raw().apps.qqbot_main, manual);
  assert.equal(ctx.app.files.credentials().get('QQ_BOT_SECRET'), 'manual-key');
});

test('QQ refuses a same-name local package and never overwrites it', async t => {
  const ctx = await setup(t);
  await ctx.call('/packages/install', { source: ctx.bundle });
  const before = ctx.disk();
  await ctx.call(qr, ctx.versions(), 409);
  assert.equal(readAppsLockfile(ctx.apps).apps['qq-bot']?.source.kind, 'local');
  assert.deepEqual(ctx.disk(), before);
  assert.equal(ctx.requests.length, 0);
});

test('QQ cancellation wins against a late authenticated result', async t => {
  const ctx = await setup(t);
  const before = ctx.disk();
  const qq = mockQq(ctx);
  const { id } = await ctx.call(qr, ctx.versions());
  await qq.ready();
  assert.equal((await ctx.cancel(id)).state, 'cancelled');
  assert.equal(ctx.requests.at(-1)?.init.signal?.aborted, true);
  await qq.respond();
  assert.equal((await ctx.call(qr + '/' + id)).state, 'cancelled');
  assert.deepEqual(ctx.disk(), before);
});

test('QQ does not adopt a concurrent edit during initial package installation', async t => {
  const ctx = await setup(t);
  const install = ctx.app['installPackage'].bind(ctx.app);
  ctx.app['installPackage'] = async (...args) => {
    const installed = await install(...args);
    writeFileSync(ctx.config, read(ctx.config) + ' ');
    return installed;
  };
  const before = ctx.disk();
  await ctx.call(qr, ctx.versions(), 409);
  assert.deepEqual(ctx.disk(), [before[0] + ' ', before[1]]);
  assert.equal(ctx.requests.length, 0);
});

test('QQ does not replace a configured account or an environment-managed credential', async t => {
  const ctx = await setup(t);
  await ctx.call('/packages/install', { source: 'qq-bot' });
  const raw = ctx.app.files.raw();
  raw.apps.manual = { app: 'qq-bot', accountId: appId, enabled: false };
  ctx.app.files.saveConfig(raw);
  let before = ctx.disk();
  const first = mockQq(ctx);
  const existing = await ctx.call(qr, ctx.versions());
  await first.respond();
  assert.equal((await ctx.call(qr + '/' + existing.id)).code, 'conflict');
  assert.deepEqual(ctx.disk(), before);
  delete raw.apps.manual;
  ctx.app.files.saveConfig(raw);
  before = ctx.disk();
  const old = process.env[env];
  try {
    const second = mockQq(ctx);
    const waiting = await ctx.call(qr, ctx.versions());
    process.env[env] = '';
    await second.respond();
    assert.equal((await ctx.call(qr + '/' + waiting.id)).code, 'conflict');
    assert.deepEqual(ctx.disk(), before);
  } finally {
    if (old === undefined) delete process.env[env];
    else process.env[env] = old;
  }
});

test('QQ create errors expose neither provider payloads nor bind keys', async t => {
  const ctx = await setup(t);
  const before = ctx.disk();
  let key = '';
  ctx.mock.request = (_url, init) => {
    key = JSON.parse(String(init.body)).key;
    return json({ retcode: 1, msg: key + secret, data: { task_id: 'test-task-1' } });
  };
  const result = await ctx.call(qr, ctx.versions(), 400);
  assert.ok(key && !JSON.stringify(result).includes(key));
  assert.deepEqual(ctx.disk(), before);
});

for (const problem of ['tag', 'unknown status', 'config', 'credentials', 'package', 'disabled key', 'reference'] as const) {
  test('QQ rejects ' + problem + ' conflict or invalid response without writing', async t => {
    const ctx = await setup(t);
    if (problem === 'disabled key') {
      const creds = ctx.app.files.credentials();
      creds.set(env, null, creds.revision);
    }
    if (problem === 'reference') {
      const raw = ctx.app.files.raw();
      raw.model.apiKeyEnv = env;
      ctx.app.files.saveConfig(raw);
    }
    const qq = mockQq(ctx);
    const { id } = await ctx.call(qr, { ...ctx.versions(), instanceId: 'mobile_bot' });
    if (problem === 'config') writeFileSync(ctx.config, read(ctx.config) + ' ');
    if (problem === 'credentials') writeFileSync(ctx.keys, read(ctx.keys) + ' ');
    if (problem === 'package') writeFileSync(join(ctx.apps, 'qq-bot', 'index.mjs'), 'modified');
    const before = ctx.disk();
    await qq.respond(problem === 'unknown status' ? { status: 99 } : completed(qq.keys[0]!, problem === 'tag'));
    const result = await ctx.call(qr + '/' + id);
    assert.equal(result.state, 'failed');
    assert.equal(result.code, problem === 'tag' || problem === 'unknown status' ? 'bind_failed' : 'conflict');
    assert.deepEqual(ctx.disk(), before);
  });
}

for (const failure of ['before write', 'changed secret', 'changed revision', 'new reference', 'after publish']) {
  test('QQ compensates only its own unreferenced write on save failure: ' + failure, async t => {
    const ctx = await setup(t);
    const qq = mockQq(ctx);
    const { id } = await ctx.call(qr, ctx.versions());
    const files = ctx.app.files;
    const save = files.saveConfig.bind(files);
    t.mock.method(files, 'saveConfig', (next: Record<string, unknown>, base?: string) => {
      const creds = files.credentials();
      assert.equal(creds.get(env), secret);
      if (failure === 'changed secret') creds.set(env, 'replacement', creds.revision);
      if (failure === 'changed revision') creds.set('OTHER', 'another', creds.revision);
      if (failure === 'new reference') {
        const raw = files.raw();
        raw.model.apiKeyEnv = env;
        save(raw, base);
      }
      if (failure === 'after publish') save(next, base);
      throw Error('Disk error ' + secret);
    });
    await qq.respond();
    const result = await ctx.call(qr + '/' + id);
    if (failure === 'before write') {
      assert.equal(result.code, 'save_failed');
      assert.equal(files.credentials().get(env), undefined);
    } else {
      if (failure === 'after publish') assert.equal(result.state, 'saved');
      else assert.equal(result.code, 'check_credentials');
      assert.equal(files.credentials().get(env), failure === 'changed secret' ? 'replacement' : secret);
    }
    if (failure === 'changed revision') assert.equal(files.credentials().get('OTHER'), 'another');
    if (failure === 'new reference') assert.equal(files.raw().model.apiKeyEnv, env);
    assert.equal(Boolean(files.raw().apps.qqbot_main), failure === 'after publish');
  });
}

test('QQ five-minute deadline aborts the bind and terminal snapshots expire after one minute', async t => {
  const onboarding = new AccountScans();
  const pending = deferred<Response>();
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('create_bind_task')) return json({ retcode: 0, data: { task_id: 'deadline' } });
    signal = init.signal!;
    return pending.promise;
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234 });
  let commits = 0;
  const start = await onboarding.start(scan, () => { commits++; throw Error(); });
  t.mock.timers.tick(300_000);
  assert.equal(signal?.aborted, true);
  pending.resolve(json({ retcode: 0, data: { status: 2 } }));
  await setImmediate();
  assert.equal(commits, 0);
  assert.deepEqual(onboarding.snapshot(scan, start.id), { id: start.id, state: 'expired', code: 'timeout' });
  t.mock.timers.tick(60_000);
  assert.equal(onboarding.snapshot(scan, start.id), undefined);
});

test('QQ profile switch discards pending work, including a late result', async t => {
  const ctx = await setup(t);
  const qq = mockQq(ctx);
  const { id } = await ctx.call(qr, ctx.versions());
  const raw = ctx.app.files.raw();
  const old = ctx.app.paths;
  ctx.app.files.saveConfig({ ...raw, database: 'new-profile/life.sqlite', socket: 'new-profile/control.sock' });
  const paths = ctx.app.files.runtimePaths();
  ctx.app['rebindProfile'](paths.database, paths.socket);
  assert.notEqual(ctx.app.paths.database, old.database);
  assert.equal(ctx.requests.at(-1)?.init.signal?.aborted, true);
  const before = ctx.disk();
  await qq.respond();
  await ctx.call(qr + '/' + id, undefined, 404);
  assert.deepEqual(ctx.disk(), before);
});

const bot = { id: '1234567890123456789', username: 'diagnostic_bot', bot: true };
const tgBot = { id: 51234, username: 'tg_bot', is_bot: true };
const tgMessage = { token: tgToken, accountId: '51234', targetId: '-1001234567890' };

test('Discord separates application grants, limited grants and draft subscriptions without saving', async t => {
  const ctx = await setup(t);
  const before = ctx.disk();
  for (const [payload, expected] of [
    [{ flags: 1 << 18 }, 'granted'],
    [{ flags_new: String((1n << 52n) | (1n << 19n)), flags: 0 }, 'limited'],
    [{ flags_new: String((1 << 19) | (1 << 18)) }, 'granted'],
    [{ flags: 0 }, 'off'],
    [{}, 'unknown'],
    [null, 'unknown'],
  ] as const) {
    ctx.mock.request = url => {
      if (url === discord + '/users/@me') return json(bot);
      if (payload === null) throw Error('transport ' + discordToken);
      return json(payload);
    };
    const options = expected === 'granted' ? { intents: 0 } : {};
    const result = await ctx.call('/discord/diagnose', { token: discordToken, ...options });
    assert.deepEqual(result, {
      auth: 'valid', accountId: bot.id, username: bot.username, messageContent: expected, requested: expected !== 'granted',
    });
  }
  assert.equal(ctx.requests.length, 12);
  ctx.requests.forEach(({ url, init }, i) => {
    assert.equal(url, discord + (i % 2 ? '/applications/@me' : '/users/@me'));
    assert.equal(init.method, 'GET');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bot ' + discordToken);
  });
  assert.deepEqual(ctx.disk(), before);
});

test('Telegram group privacy has three states and diagnoses never send or save', async t => {
  const ctx = await setup(t);
  const before = ctx.disk();
  for (const [value, groupPrivacy] of [[true, 'off'], [false, 'on'], [undefined, 'unknown']] as const) {
    ctx.mock.request = () => json({ ok: true, result: { ...tgBot, can_read_all_group_messages: value } });
    assert.deepEqual(await ctx.call('/telegram/diagnose', { token: tgToken }), {
      auth: 'valid', accountId: '51234', username: 'tg_bot', groupPrivacy,
    });
  }
  assert.deepEqual(ctx.requests.map(item => item.url), Array(3).fill(telegram + '/getMe'));
  assert.deepEqual(ctx.disk(), before);
});

for (const platform of ['telegram', 'discord'] as const) {
  const token = platform === 'telegram' ? tgToken : discordToken;
  const draft = platform === 'telegram' ? tgMessage : { token, accountId: bot.id, targetId: '2345678901234567890' };
  const sendUrl = platform === 'telegram' ? telegram + '/sendMessage' : discord + '/channels/' + draft.targetId + '/messages';
  const me = () => json(platform === 'telegram' ? { ok: true, result: tgBot } : bot);

  test(platform + ' distinguishes invalid identity, rate limits and transport failure without leaking details', async t => {
    const ctx = await setup(t);
    for (const status of [401, 429, 0]) {
      ctx.mock.request = url => {
        if (!status) throw new DOMException('Timeout ' + url + token, 'TimeoutError');
        return json({ description: 'unsafe ' + token, url }, status);
      };
      const result = await ctx.call('/' + platform + '/diagnose', { token });
      assert.equal(result.auth, status === 401 ? 'invalid' : 'unknown');
    }
    assert.equal(ctx.requests.length, 3);
  });

  test(platform + ' verifies identity, sends one fixed test, keeps ambiguous outcomes and never retries', async t => {
    const ctx = await setup(t);
    const path = '/' + platform + '/test-message';
    ctx.mock.request = me;
    const mismatch = await ctx.call(path, { ...draft, accountId: '999999999' });
    assert.deepEqual(mismatch, { outcome: 'failed', code: 'account_mismatch' });
    assert.equal(ctx.requests.length, 1);
    for (const [mode, outcome] of [
      ['confirmed', 'success'], ['rejected', 'failed'], ['timeout', 'unknown'], ['missing receipt', 'unknown'], ['server error', 'unknown'],
    ] as const) {
      ctx.mock.request = (url, init) => {
        if (init.method === 'GET') return me();
        if (mode === 'timeout') throw Error('receipt lost ' + url + token);
        if (mode === 'rejected') return json({ error: token }, 403);
        if (mode === 'server error') return json({ error: url }, 503);
        if (mode === 'missing receipt') return json({ ok: true });
        return json(platform === 'telegram' ? { ok: true, result: { message_id: 123 } } : { id: '123' });
      };
      const offset = ctx.requests.length;
      const result = await ctx.call(path, { ...draft, text: 'ignored', url: 'https://ignored.invalid' });
      assert.equal(result.outcome, outcome);
      if (outcome === 'success') assert.equal(result.messageId, '123');
      const requests = ctx.requests.slice(offset);
      assert.deepEqual(requests.map(item => item.init.method), ['GET', 'POST']);
      assert.equal(requests[1]!.url, sendUrl);
      const payload = JSON.parse(String(requests[1]!.init.body));
      assert.match(payload.text ?? payload.content, /^Qiuyue OS/);
      assert.ok(!JSON.stringify(payload).includes('ignored'));
      if (platform === 'telegram') assert.equal(payload.chat_id, tgMessage.targetId);
    }
  });
}

test('pause is enforced before dispatch even if it changes during the identity probe', async t => {
  const ctx = await setup(t);
  const store = new Store(ctx.app.paths.database, false);
  try {
    const path = '/telegram/test-message';
    store.setSetting('paused', true);
    assert.equal((await ctx.call(path, tgMessage)).code, 'paused');
    assert.equal(ctx.requests.length, 0);
    store.setSetting('paused', false);
    ctx.mock.request = () => {
      store.setSetting('paused', true);
      return json({ ok: true, result: tgBot });
    };
    assert.equal((await ctx.call(path, tgMessage)).code, 'paused');
    assert.equal(ctx.requests.length, 1);
  } finally { store.close(); }
});

test('setup requires a local, same-origin operator and refuses limited Life sessions', async t => {
  const ctx = await setup(t);
  const access = ctx.app['lifeAccess'];
  const grant = access.issue('room', 'companion');
  const value = access.redeem(grant.code, 'room');
  assert.ok(value);
  const limited = { Authorization: '', Cookie: 'qiuyue_life=' + value };
  const paths = [qr, '/discord/diagnose', '/telegram/test-message'];
  for (const path of paths) {
    await ctx.call(path, tgMessage, 401, { Authorization: '' });
    await ctx.call(path, tgMessage, 403, limited);
  }
  for (const path of paths) {
    await ctx.call(path, tgMessage, 403, { Origin: 'https://other.invalid' });
    await ctx.call(path, tgMessage, 415, { 'Content-Type': 'text/plain' });
  }
  await ctx.call('/other/diagnose', tgMessage, 404);
  await ctx.call(qr + '/missing', undefined, 403, { Origin: 'https://other.invalid' });
  await ctx.call('/telegram/test-message', { ...tgMessage, targetId: 123 }, 400);
  await ctx.call('/discord/diagnose', { token: discordToken, intents: -1 }, 400);
  assert.equal(ctx.requests.length, 0);
});

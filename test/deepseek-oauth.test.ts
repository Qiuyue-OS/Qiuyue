import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { LifeRuntime } from '../src/runtime.js';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeContext } from '@earendil-works/pi-ai';
import { remoteModels, testModel } from '../src/webui/providers.js';
import { lifeCookie } from '../src/webui/life/access.js';
import { credentialPaths, Credentials, redactionSecrets } from '../src/credentials.js';
import { loadConfig } from '../src/config.js';
import { createBackup } from '../src/backup.js';
import { createModelBackend, modelReadiness } from '../src/model.js';
import { API, DEEPSEEK, deepSeekStore, GRANT, PLATFORM } from '../src/deepseek-store.js';
import { catalogUrl, deepSeekBalance, deepSeekFetch, deepSeekProfile, messagesUrl } from '../src/deepseek-http.js';
import { DeepSeekLogins } from '../src/oauth-deepseek.js';
import { readAppVersion } from '../src/version.js';
import { Store } from '../src/store.js';
import { PiBrain } from '../src/brain.js';
import { deferCleanup } from './cleanup.js';
import { config, createTools, deferred, event } from './helpers.js';
import { startTestWebUi, TestWebUi } from './webui-server.js';

const model = { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: DEEPSEEK };
const keyModel = { ...model, apiKeyEnv: 'DEEPSEEK_API_KEY' };
const profile = { id: 'ds', name: 'DeepSeek', apiKeyEnv: DEEPSEEK, api: 'openai-completions' as const, baseUrl: API };
const prefix = '/api/oauth/deepseek/';
const token = 'dsh-private-' + randomUUID();
const key = 'sk-private-' + randomUUID();
const envelope = (biz_data: unknown) => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
const init = () => envelope({ authorize_id: 'approval', authorize_url: PLATFORM + '/dsh/authorize?id=approval', expires_in: 300 });
const exchange = () => envelope({ token, authorized_url: PLATFORM + '/dsh/authorized?id=approval', user: { email: 'example@invalid' } });
const summary = () => envelope({ normal_wallets: [{ currency: 'CNY', balance: '0E-16' }, { currency: 'USD', balance: '10.2000' }],
  bonus_wallets: [{ currency: 'USD', balance: '1.50' }] });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-deepseek-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(path, JSON.stringify({ ...raw, model, uiLanguage: 'zh' }));
  writeFileSync(join(dir, raw.personaFile), 'Test');
  const paths = credentialPaths(path);
  const credentials = () => new Credentials(paths, {});
  const first = credentials();
  first.set('DEEPSEEK_API_KEY', key, first.revision);
  const credential = credentials().get;
  const grant = () => deepSeekStore(credential).grant;
  const login = (value = token) => {
    const generation = randomUUID();
    deepSeekStore(credentials().get).save({ issuer: PLATFORM, deviceId: randomUUID(), generation, token: value, status: 'ok' });
    return generation;
  };
  return { path, file: paths.file, dir, credentials, credential, grant, login };
}

async function web(t: TestContext) {
  const f = fixture(t);
  const env = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  deferCleanup(t, () => { if (env !== undefined) process.env.DEEPSEEK_API_KEY = env; });
  const { app, server } = await startTestWebUi(t, f.path, 'operator');
  const port = (server.address() as { port: number }).port;
  const origin = 'http://127.0.0.1:' + port;
  const local = globalThis.fetch;
  const call = async (path: string, body?: object, method = body ? 'POST' : 'GET', status = 200) => {
    const res = await local(origin + path, {
      method, redirect: 'manual', headers: { authorization: 'Bearer operator', origin, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    assert.ok(!text.includes(token) && !text.includes(key));
    assert.equal(res.status, status, path + ': ' + text.slice(0, 250));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return JSON.parse(text);
  };
  const start = async () => call(prefix + 'start', { configHash: (await call('/api/config')).hash, secretRevision: f.credentials().revision });
  return { ...f, call, app, port, origin, start, local };
}

function sse(tool = 'report_color', args: object = { color: 'red' }) {
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: model.id, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: tool
      ? { type: 'tool_use', id: 'call_1', name: tool, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(args) } : { type: 'text_delta', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
}

test('operator PKCE login is session-specific, refreshes revision, and requires a successful image tool call before reporting a pass', async t => {
  const f = await web(t);
  const before = f.credentials().revision;
  let params: any, sent: any, modelRequest: RequestInit | undefined;
  let reply = () => sse();
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === messagesUrl) { modelRequest = options; return reply(); }
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).has('authorization'), false);
    if (url === PLATFORM + '/auth-api/v0/dsh/auth_init') { params = JSON.parse(String(options.body)); return init(); }
    assert.equal(url, PLATFORM + '/auth-api/v0/dsh/auth_exchange');
    sent = JSON.parse(String(options.body));
    return exchange();
  });
  const openai = await f.call('/api/oauth/openai/start', {});
  const a = await f.start();
  assert.equal(a.redirectUri, f.origin + '/oauth/callback');
  assert.equal(params.redirect_uri, a.redirectUri);
  assert.equal(params.locale, 'zh_CN');
  assert.equal(params.login_source, 'web');
  assert.equal(params.code_challenge_method, 'S256');
  const complete = (base: string, state: string) => f.local(base + '?code=example&state=' + state, { redirect: 'manual' });
  assert.equal((await complete(a.redirectUri, new URL(openai.authUrl).searchParams.get('state')!)).status, 400);
  assert.equal((await complete(openai.redirectUri, params.state)).status, 400);
  assert.equal((await complete(a.redirectUri, params.state + '&code=extra')).status, 400);
  assert.equal((await f.call(prefix + 'status')).phase, 'waiting');
  const result = await complete(a.redirectUri, params.state);
  assert.equal(result.status, 302);
  assert.equal(result.headers.get('location'), PLATFORM + '/dsh/authorized?id=approval&login_source=web');
  assert.equal((await complete(a.redirectUri, params.state)).status, 400);
  assert.equal(sent.redirect_uri, a.redirectUri);
  assert.equal(createHash('sha256').update(sent.code_verifier).digest('base64url'), params.code_challenge);
  assert.ok(sent.device_id && sent.device_model && sent.os_version);
  const state = await f.call(prefix + 'status');
  assert.deepEqual([state.sessionId, state.phase, state.status], [a.sessionId, 'succeeded', 'ok']);
  assert.equal(state.attempt.sessionId, a.sessionId);
  assert.notEqual(state.secretRevision, before);
  assert.equal(state.secretRevision, (await f.call('/api/secrets')).revision);
  if (process.platform !== 'win32') assert.equal(statSync(f.file).mode & 0o777, 0o600);
  const H = (await f.call('/api/config')).hash;
  const input = { model, configHash: H, secretRevision: state.secretRevision, requireVision: true };
  await f.call('/api/test/model', { ...input, secretRevision: before }, 'POST', 409);
  await f.call('/api/test/model', { ...input, apiKey: key }, 'POST', 400);
  const report = await f.call('/api/test/model', input);
  assert.ok(report.visionProbed && report.toolsProbed);
  const headers = new Headers(modelRequest!.headers);
  assert.equal(headers.get('x-dsh-auth-token'), token);
  assert.equal(headers.get('anthropic-version'), '2023-06-01');
  assert.equal(headers.get('x-client-version'), readAppVersion());
  for (const name of ['authorization', 'x-api-key', 'host']) assert.equal(headers.has(name), false);
  assert.equal(modelRequest!.redirect, 'error');
  const body = JSON.parse(String(modelRequest!.body));
  assert.ok(body.messages[0].content.some((c: any) => c.type === 'image'));
  assert.equal(body.tools[0].name, 'report_color');
  reply = () => sse('');
  await f.call('/api/test/model', input, 'POST', 400);
  reply = () => sse('report_color', { color: 'blue' });
  await f.call('/api/test/model', input, 'POST', 400);
  const saved = await f.call('/api/onboarding/model', { model, hash: H, secretRevision: state.secretRevision });
  assert.equal(saved.config.raw.model.apiKeyEnv, DEEPSEEK);
  assert.ok(modelReadiness(loadConfig(f.path), f.credential).problems.length === 0);
  const pending = await f.start();
  const status = await f.call(prefix + 'status');
  assert.deepEqual([status.sessionId, status.phase, status.status], [pending.sessionId, 'waiting', 'ok']);
});

test('SSH forwarding uses browser port, rejects another authority, cancels a pending exchange exactly once', async t => {
  const f = await web(t);
  f.login();
  const original = f.grant();
  const started = deferred(), release = deferred();
  let auth: any, exchangeBody: any, cancellation: any, count = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (url.endsWith('/auth_init')) { auth = body; return init(); }
    if (url.endsWith('/auth_exchange')) { exchangeBody = body; started.resolve(); await release.promise; return exchange(); }
    assert.equal(url, PLATFORM + '/auth-api/v0/dsh/auth_cancel');
    assert.equal(new Headers(options.headers).has('x-dsh-auth-token'), false);
    count++; cancellation = body;
    return envelope(null);
  });
  const forwarded = (path: string, host: string, data?: object) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: f.port, path, method: data ? 'POST' : 'GET',
      headers: { host, ...(data && { origin: 'http://' + host, authorization: 'Bearer operator', 'content-type': 'application/json' }) } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  const host = 'localhost:17001';
  const result = await forwarded(prefix + 'start', host, { configHash: (await f.call('/api/config')).hash, secretRevision: f.credentials().revision });
  assert.equal(result.status, 200);
  assert.equal(auth.redirect_uri, 'http://' + host + '/oauth/callback');
  const path = '/oauth/callback?code=sample&state=' + auth.state;
  assert.equal((await forwarded(path, 'localhost:17002')).status, 400);
  const work = forwarded(path, host);
  await started.promise;
  const sessionId = JSON.parse(result.text).sessionId;
  assert.equal((await f.call(prefix + 'cancel', { sessionId })).phase, 'cancelled');
  release.resolve();
  assert.equal((await work).status, 400);
  assert.equal((await forwarded(path, host)).status, 400);
  assert.equal(count, 1);
  assert.deepEqual(cancellation, { authorize_id: 'approval', code_verifier: exchangeBody.code_verifier });
  assert.deepEqual(f.grant(), original);
});

test('wallet preserves decimal strings, independent currencies, unavailable keys and non-authentication failures', async t => {
  const f = await web(t);
  f.login();
  const a = f.grant();
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const h = new Headers(options.headers);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'GET');
    if (!status) throw new Error(token);
    if (status !== 200) return Response.json({ error: token }, { status });
    if (url === API + '/user/balance') {
      assert.equal(h.get('authorization'), 'Bearer ' + key);
      assert.equal(h.has('x-dsh-auth-token'), false);
      return Response.json({ is_available: false, balance_infos: [{ currency: 'USD', topped_up_balance: '2.10', granted_balance: '0E-16', total_balance: '2.10' }] });
    }
    assert.equal(url, PLATFORM + '/api/v0/users/get_user_summary');
    assert.equal(h.get('x-dsh-auth-token'), token);
    assert.equal(h.has('authorization'), false);
    return summary();
  });
  const raw = JSON.parse(readFileSync(f.path, 'utf8'));
  writeFileSync(f.path, JSON.stringify({ ...raw, review: { model: keyModel } }));
  const wallet = '/api/deepseek/balance?secretRevision=' + f.credentials().revision + '&source=';
  assert.deepEqual(await f.call(wallet + 'oauth'), { source: 'oauth', isAvailable: null, balances: [
    { currency: 'CNY', topUp: '0E-16', bonus: null, total: null }, { currency: 'USD', topUp: '10.2000', bonus: '1.50', total: null },
  ] });
  assert.deepEqual(await f.call(wallet + 'apiKey'), { source: 'apiKey', isAvailable: false, balances: [
    { currency: 'USD', topUp: '2.10', bonus: '0E-16', total: '2.10' },
  ] });
  for (status of [403, 402, 429, 0, 401]) {
    const failure = await f.call(wallet + (status === 401 ? 'apiKey' : 'oauth'), undefined, 'GET', 502);
    assert.ok(failure.error && !failure.balances);
    assert.deepEqual(f.grant(), a);
  }
});

test('exact Messages URL, no mixed credentials, catalog 401 retains OAuth and falls back to builtins', async t => {
  const f = fixture(t);
  const generation = f.login();
  let calls = 0;
  const fetcher: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(options?.redirect, 'error');
    const h = new Headers(options?.headers);
    assert.equal(h.has('authorization') || h.has('host') || h.has('x-api-key'), false);
    assert.equal(h.get('x-dsh-auth-token'), token);
    if (String(url) === catalogUrl) return Response.json({}, { status: 401 });
    assert.equal(url, messagesUrl);
    return sse();
  };
  const send = deepSeekFetch(f.credential, generation, fetcher);
  for (const suffix of ['', '?beta=true']) await send(messagesUrl + suffix, { method: 'POST',
    headers: { host: 'other', authorization: 'Bearer abc', 'x-api-key': key } });
  for (const url of [messagesUrl + '?beta=true&other=x', messagesUrl + '?beta=false', messagesUrl + '?other=x',
    API + '/chat/completions', 'https://example.org/anthropic/v1/messages']) await assert.rejects(send(url, { method: 'POST' }));
  assert.ok((await remoteModels(profile, fetcher, f.credential)).includes(model.id));
  assert.equal(calls, 3);
  assert.equal(f.grant()?.generation, generation);
  assert.throws(() => createModelBackend({ ...model, baseUrl: 'https://other.invalid' }, f.credential));
  await assert.rejects(remoteModels({ ...profile, baseUrl: 'https://other.invalid' }, fetcher, f.credential));
  assert.equal(calls, 3);
});

test('only Messages 401 or an authenticated Platform 401/40003 expires a grant', async t => {
  const f = await web(t);
  let result = () => Response.json({}, { status: 401 });
  t.mock.method(globalThis, 'fetch', async () => result());
  const first = f.login();
  for (const status of [402, 403, 429, 500, 302]) {
    result = () => Response.json({ code: 40003 }, { status });
    await assert.rejects(deepSeekFetch(f.credential, first)(messagesUrl, { method: 'POST' }));
    assert.equal(f.grant()?.generation, first);
  }
  result = () => Response.json({}, { status: 401 });
  await assert.rejects(deepSeekFetch(f.credential, first)(messagesUrl, { method: 'POST' }));
  assert.equal(f.grant()?.status, 'reauth_required');
  assert.equal(f.grant()?.token, undefined);
  for (const mode of ['401', '40003']) {
    result = () => mode === '401' ? Response.json({}, { status: 401 }) : Response.json({ code: 40003 });
    await assert.rejects(deepSeekProfile(f.credential, f.login(), 'en_US'));
    assert.equal(f.grant()?.status, 'reauth_required');
    f.login();
    await f.call('/api/deepseek/balance?source=oauth&secretRevision=' + f.credentials().revision, undefined, 'GET', 422);
    assert.equal((await f.call(prefix + 'status')).status, 'reauth_required');
    assert.equal(f.credentials().get('DEEPSEEK_API_KEY'), key);
  }
});

const toolReply = () => sse('qq_main__send_group_msg', { group_id: 100, message: [{ type: 'text', data: { text: 'delivery' } }] });

function brainFixture(t: TestContext, onSend?: () => Promise<void>) {
  const f = fixture(t);
  f.login();
  const cfg = config();
  cfg.credentialsFile = f.file;
  cfg.database = join(f.dir, 'life.sqlite');
  cfg.model = model;
  cfg.apps.qq_main!.tools = { allow: ['send_group_msg'], deny: [] };
  cfg.apps.gallery!.enabled = false;
  const store = new Store(cfg.database);
  deferCleanup(t, () => store.close());
  let sends = 0, brain!: PiBrain;
  const tools = createTools(cfg, store, {
    execute: async () => { sends++; await onSend?.(); return { message_id: -sends }; },
  }, () => brain.thought);
  brain = new PiBrain(cfg, store, tools, undefined, undefined, undefined, f.credential);
  const run = () => { event(store); return brain.run(store.claim(20)!); };
  return { ...f, cfg, store, brain, run, sends: () => sends };
}

for (const stale of ['success', '401', 'abort']) {
  test('switch while A wallet, catalog and model are in flight discards A ' + stale + ' without retry or a late tool', { timeout: 6000 }, async t => {
    const f = brainFixture(t);
    const release = deferred(), ready = deferred();
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      calls.push(url);
      signals.push(options.signal!);
      assert.equal(new Headers(options.headers).get('x-dsh-auth-token'), token);
      if (calls.length === 3) ready.resolve();
      await release.promise;
      if (stale === '401') return Response.json({}, { status: 401 });
      if (url === catalogUrl) return Response.json({ data: [{ id: 'deepseek-flash' }] });
      if (url === messagesUrl) return toolReply();
      return summary();
    });
    const balance = assert.rejects(deepSeekBalance(f.credential, 'oauth', 'en_US'), /session changed/);
    const list = assert.rejects(remoteModels(profile, fetch, f.credential), /session changed/);
    const run = assert.rejects(f.run(), /session changed/);
    await ready.promise;
    // A second reader writes the file, just as WebUI does while the daemon is busy.
    const b = f.login('dsh-second-account');
    if (stale === 'abort') {
      await Promise.all([balance, list, run]);
      assert.ok(signals.every(signal => signal.aborted));
    }
    release.resolve();
    await Promise.all([balance, list, run]);
    await delay(10);
    assert.deepEqual(calls.sort(), [messagesUrl, catalogUrl, PLATFORM + '/api/v0/users/get_user_summary'].sort());
    assert.equal(f.grant()?.generation, b);
    assert.equal(f.grant()?.status, 'ok');
    assert.equal(f.sends(), 0);
    assert.equal(f.store.actions().length, 0);
  });
}

test('a switched grant blocks a fully parsed tool call at actual dispatch', async t => {
  const f = brainFixture(t);
  let calls = 0, prepared = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return toolReply(); });
  f.brain.agent.subscribe(e => {
    if (e.type === 'tool_execution_start') { prepared++; f.login('other-account'); }
  });
  await assert.rejects(f.run(), /session changed/);
  assert.deepEqual([calls, prepared, f.sends()], [1, 1, 0]);
});

for (const outcome of ['success', 'unknown']) test('a sent action survives a grant change without replay: ' + outcome, { timeout: 6000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const entered = deferred(), release = deferred();
  const f = brainFixture(t, async () => {
    entered.resolve();
    await release.promise;
    if (outcome === 'unknown') throw new Error('Lost receipt after dispatch');
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return toolReply(); });
  const first = event(f.store);
  const rt = new LifeRuntime(f.cfg, f.store, f.brain);
  rt.start();
  try {
    await entered.promise;
    f.login('another-account');
    release.resolve();
    await rt.idle();
    assert.equal(f.store.event(first.id)?.status, 'processed');
    assert.equal(f.store.actions()[0]?.status, outcome);
    assert.equal(f.store.settings().paused, false);
    t.mock.timers.tick(36_000);
    await rt.tick();
    await rt.idle();
    assert.deepEqual([calls, f.sends(), f.store.pending()], [1, 1, 0]);
  } finally { release.resolve(); await rt.stop(); }
});

test('a stale API key balance and a detached credential profile cannot deliver results', async t => {
  const f = fixture(t);
  f.login();
  const release = deferred();
  t.mock.method(globalThis, 'fetch', async () => {
    await release.promise;
    return Response.json({ is_available: true, balance_infos: [] });
  });
  const request = assert.rejects(deepSeekBalance(f.credential, 'apiKey', 'en_US'), /session changed/);
  const current = f.credentials();
  current.set('DEEPSEEK_API_KEY', 'another-key', current.revision);
  release.resolve();
  await request;
  const list = remoteModels(profile, async () => {
    writeFileSync(f.path, JSON.stringify({ credentialsFile: 'other.json' }));
    return Response.json({ data: [{ id: model.id }] });
  }, f.credential);
  await assert.rejects(list, /session changed/);
});

test('logout invalidates locally before a failed revocation, preserves ChatGPT, device and manual key', async t => {
  const f = await web(t);
  f.login();
  const deviceId = f.grant()?.deviceId;
  await f.call('/api/oauth/openai/start', {});
  const chatgpt = readFileSync(f.credential.oauthFile!);
  const revision = f.credentials().revision;
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    attempts++;
    assert.equal(url, PLATFORM + '/auth-api/v0/users/logout');
    assert.equal(options.method, 'POST');
    assert.equal(options.body, undefined);
    assert.equal(new Headers(options.headers).get('x-dsh-auth-token'), token);
    assert.equal(f.grant()?.token, undefined);
    throw new Error(token);
  });
  const result = await f.call(prefix + 'logout', { secretRevision: revision });
  assert.equal(result.revocation, 'unconfirmed');
  assert.equal(result.status, 'signed_out');
  assert.notEqual(result.secretRevision, revision);
  assert.equal(f.grant()?.deviceId, deviceId);
  assert.equal(f.credentials().get('DEEPSEEK_API_KEY'), key);
  assert.deepEqual(readFileSync(f.credential.oauthFile!), chatgpt);
  await assert.rejects(testModel(model, 3000, f.credential), /Sign in/);
  assert.equal(attempts, 1);
  const raw = JSON.parse(readFileSync(f.path, 'utf8'));
  writeFileSync(f.path, JSON.stringify({ ...raw, review: { model: keyModel } }));
  const current = await f.call('/api/config');
  current.raw.model.apiKeyEnv = 'DEEPSEEK_API_KEY';
  await f.call('/api/config', { raw: current.raw, hash: current.hash, secretRevision: result.secretRevision }, 'PUT');
  const backend = createModelBackend(current.raw.model, f.credential);
  const context = normalizeContext({ messages: [{ role: 'user', content: 'ping', timestamp: 1 }] });
  let sent = false;
  await backend.stream(backend.model, context, { maxRetries: 0, fetch: async (url, options) => {
    const headers = new Headers(options?.headers);
    assert.equal(url, API + '/chat/completions');
    assert.equal(headers.get('authorization'), 'Bearer ' + key);
    assert.equal(headers.has('x-dsh-auth-token'), false);
    sent = true;
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } }).result();
  assert.ok(sent);
});

test('the private grant never reaches generic v1 readers, Life, config history, logs, or a Life Snapshot', async t => {
  const f = await web(t);
  f.login();
  const legacy = JSON.parse(readFileSync(f.file, 'utf8'));
  assert.equal(legacy.version, 1);
  assert.equal(legacy.credentials[GRANT], undefined);
  assert.equal(legacy.credentials[DEEPSEEK], undefined);
  assert.ok(!JSON.stringify({ credentials: legacy.credentials, changes: legacy.changes }).includes(token));
  const c = f.credentials();
  assert.equal(c.get(GRANT), undefined);
  assert.equal(c.get(DEEPSEEK), undefined);
  assert.ok(!c.list([GRANT, DEEPSEEK]).some(row => row.name === GRANT || row.name === DEEPSEEK));
  assert.ok(redactionSecrets(undefined, c.get).includes(token));
  for (const name of [GRANT, DEEPSEEK]) {
    assert.throws(() => c.set(name, 'test', c.revision));
    assert.throws(() => c.remove(name, c.revision));
  }
  c.set('OTHER', 'some-key', c.revision);
  assert.equal(f.grant()?.token, token);
  const access = f.app['lifeAccess'];
  const cookie = lifeCookie + '=' + access.redeem(access.issue('test', 'mobile').code, 'test');
  for (const path of [prefix + 'status', prefix + 'start', '/api/deepseek/balance?source=oauth']) {
    const result = await f.local(f.origin + path, { headers: { cookie }, method: path.endsWith('start') ? 'POST' : 'GET' });
    assert.equal(result.status, 403);
  }
  const secrets = await f.call('/api/secrets');
  assert.ok(!JSON.stringify(secrets).includes(GRANT));
  const config = await f.call('/api/config');
  await f.call('/api/config', { hash: config.hash, raw: config.raw }, 'PUT');
  await f.call('/api/history/config');
  t.mock.method(globalThis, 'fetch', async () => new Response('event: error\ndata: ' + JSON.stringify({ message: token }) + '\n\n',
    { headers: { 'content-type': 'text/event-stream' } }));
  await f.call('/api/test/model', { model, secretRevision: f.credentials().revision }, 'POST', 502);
  const cfg = loadConfig(f.path);
  const store = new Store(cfg.database);
  try {
    const error = await testModel(model, 3000, f.credential).catch(error => String(error));
    store.log('thought_error', { message: error });
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM trace').all()).includes(token));
    const snapshot = createBackup(f.path, cfg, join(f.dir, 'backups'), undefined, store);
    for (const name of readdirSync(snapshot.backupDir, { recursive: true, encoding: 'utf8' })) {
      const path = join(snapshot.backupDir, name);
      if (statSync(path).isFile()) assert.ok(!readFileSync(path).includes(token));
    }
  } finally { store.close(); }
});

test('an already streaming daemon observes logout by another process before a late Messages tool delta', { timeout: 8000 }, async t => {
  const f = brainFixture(t);
  const entered = deferred(), release = deferred();
  let streamSignal: AbortSignal | undefined;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    requests++;
    streamSignal = options.signal!;
    const data = await toolReply().text();
    const boundary = data.indexOf('event: content_block_start');
    return new Response(new ReadableStream({
      async start(c) {
        c.enqueue(Buffer.from(data.slice(0, boundary)));
        entered.resolve();
        await release.promise;
        if (c.desiredSize !== null && c.desiredSize > 0) {
          c.enqueue(Buffer.from(data.slice(boundary)));
          c.close();
        }
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const run = assert.rejects(f.run(), /session changed/);
  await entered.promise;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { Credentials } from './src/credentials.ts';
    import { DeepSeekLogins } from './src/oauth-deepseek.ts';
    globalThis.fetch = async () => Response.json({ code:0, data:{biz_code:0,biz_data:null} });
    const c = new Credentials({file:process.argv[1]}, {});
    await new DeepSeekLogins().logout(c.get, 'en_US', c.revision);
  `, f.file]);
  await run;
  release.resolve();
  await delay(20);
  assert.ok(streamSignal?.aborted);
  assert.equal(f.grant()?.status, 'signed_out');
  assert.deepEqual([requests, f.sends(), f.store.actions().length], [1, 0, 0]);
});

test('a changed credential revision or an untrusted authorization destination cannot publish a login', async t => {
  const f = fixture(t);
  const manager = new DeepSeekLogins();
  deferCleanup(t, () => manager.clear());
  const origin = 'http://127.0.0.1:12345';
  let state = '', invalid = true;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/auth_init')) {
      state = JSON.parse(String(options.body)).state;
      return invalid ? envelope({ authorize_id: 'test', expires_in: 60, authorize_url: 'https://example.org/dsh/authorize' }) : init();
    }
    if (url.endsWith('/auth_cancel')) return envelope(null);
    throw new Error('Unexpected exchange');
  });
  const start = () => manager.start(f.credential, origin, 'en_US', f.credentials().revision);
  await assert.rejects(start(), /valid response/);
  invalid = false;
  const a = await start();
  const current = f.credentials();
  current.set('OTHER', 'unrelated', current.revision);
  await assert.rejects(manager.complete(f.credential, origin, new URL(a.redirectUri + '?state=' + state + '&code=example')), /session changed/);
  assert.equal(manager.status(f.credential).phase, 'failed');
  assert.equal(f.grant(), undefined);
});

test('wallet and model operations never move a gateway key to the platform or another saved origin or path', async t => {
  const f = await web(t);
  f.login();
  const gateway = async () => {
    const hits: (string | undefined)[] = [];
    const server = createServer(async (req, res) => {
      hits.push(req.headers.authorization);
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'vision' }] }));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { tools, messages } = JSON.parse(Buffer.concat(chunks).toString());
      const echo = tools?.some((tool: any) => tool.function?.name === 'probe_echo')
        && !messages.some((m: any) => m.role === 'tool');
      const delta = echo ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function',
        function: { name: 'probe_echo', arguments: '{"word":"ok","items":[{"type":"text","text":"hi"}]}' } }] }
        : { role: 'assistant', content: 'OK' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: echo ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    deferCleanup(t, () => server[Symbol.asyncDispose]());
    return { hits, baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1' };
  };
  const a = await gateway(), b = await gateway();
  const saved = { ...keyModel, id: 'vision', api: 'openai-completions', baseUrl: a.baseUrl,
    input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };
  const raw = (await f.call('/api/config')).raw;
  writeFileSync(f.path, JSON.stringify({ ...raw, model: saved }));
  const config = await f.call('/api/config');
  const secretRevision = f.credentials().revision;
  const upstream: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (String(url).startsWith(a.baseUrl) || String(url).startsWith(b.baseUrl)) return f.local(url, options);
    upstream.push(String(url));
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + key);
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: model.id }] });
    if (String(url).endsWith('/chat/completions')) {
      const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'probe', type: 'function', function: { name: 'report_color', arguments: '{"color":"red"}' } }] };
      return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ is_available: true, balance_infos: [] });
  });
  const wallet = '/api/deepseek/balance?source=apiKey&secretRevision=' + secretRevision;
  const conflict = async (route: string, data?: object, method = data ? 'POST' : 'GET') => {
    const result = await f.call(route, data, method, 409);
    assert.equal(result.secretRevision, secretRevision);
    assert.equal(result.code, 'credential_binding_mismatch');
  };
  await conflict(wallet);
  await conflict(wallet + '&baseUrl=' + API);
  for (const target of [{ ...saved, baseUrl: b.baseUrl }, { ...saved, baseUrl: a.baseUrl + '/other' }, keyModel]) {
    const provider = { ...profile, apiKeyEnv: saved.apiKeyEnv, name: 'deepseek', baseUrl: 'baseUrl' in target ? target.baseUrl : API };
    await conflict('/api/providers/models', { provider, secretRevision });
    for (const route of ['test/model', 'probe/model', 'eval/run', 'eval/model']) {
      await conflict('/api/' + route, { model: target, secretRevision, caseIds: ['silence_technical_chatter'] });
    }
    await conflict('/api/onboarding/model', { model: target, secretRevision, hash: config.hash });
    await conflict('/api/config', { raw: { ...raw, model: target }, secretRevision, hash: config.hash }, 'PUT');
    await conflict('/api/providers', { providers: [provider], secretRevision }, 'PUT');
  }
  assert.deepEqual([a.hits, b.hits, upstream], [[], [], []]);
  assert.equal((await f.call('/api/config')).hash, config.hash);
  const provider = { ...profile, apiKeyEnv: saved.apiKeyEnv, name: 'deepseek', baseUrl: a.baseUrl + '/' };
  const listed = await f.call('/api/providers/models', { provider, secretRevision });
  assert.deepEqual(listed.models, ['vision']);
  assert.ok((await f.call('/api/test/model', { model: saved, secretRevision })).ok);
  assert.ok((await f.call('/api/probe/model', { model: saved, secretRevision, checkMidConvoTools: false })).ok);
  assert.ok(a.hits.length >= 3 && a.hits.every(auth => auth === 'Bearer ' + key));
  assert.deepEqual(b.hits, []);
  writeFileSync(f.path, JSON.stringify(raw)); // OAuth alone is not a saved API key binding.
  await conflict(wallet);
  writeFileSync(f.path, JSON.stringify({ ...raw, model: keyModel }));
  for (const mismatch of ['provider=other', 'api=anthropic-messages', 'apiKeyEnv=UNBOUND', 'baseUrl=' + a.baseUrl, 'baseUrl=' + API + '/custom']) {
    await conflict(wallet + '&' + mismatch);
  }
  assert.deepEqual(upstream, []);
  assert.ok((await f.call(wallet + '&provider=deepseek&api=openai-completions&baseUrl=https://API.DeepSeek.com:443/')).isAvailable);
  assert.deepEqual(upstream, [API + '/user/balance']);
  const official = { ...profile, name: keyModel.provider, apiKeyEnv: keyModel.apiKeyEnv };
  assert.deepEqual((await f.call('/api/providers/models', { provider: official, secretRevision })).models, [model.id]);
  assert.ok((await f.call('/api/test/model', { model: keyModel, secretRevision })).toolsProbed);
  assert.deepEqual(upstream.slice(1), [API + '/v1/models', API + '/chat/completions']);
});

test('all paid operations bind the current revision, including inherited evaluation and provider writes', async t => {
  const f = await web(t);
  const before = f.credentials().revision;
  f.login();
  const old = f.credentials().revision;
  f.login('second-grant');
  const fresh = f.credentials().revision;
  const config = await f.call('/api/config');
  const next = { ...config.raw, review: { model } };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => { calls.push(String(url)); return sse(''); });
  const denied = async (path: string, body?: object, method = body ? 'POST' : 'GET') => {
    const conflict = await f.call(path, body, method, 409);
    assert.equal(conflict.code, 'secret_revision_mismatch');
    assert.equal(conflict.secretRevision, f.credentials().revision);
  };
  for (const secretRevision of [undefined, before, old]) {
    for (const source of ['oauth', 'apiKey']) {
      await denied('/api/deepseek/balance?source=' + source + (secretRevision ? '&secretRevision=' + secretRevision : ''));
    }
    for (const route of ['test/model', 'probe/model']) await denied('/api/' + route, { model, secretRevision });
    for (const route of ['eval/model', 'eval/run']) await denied('/api/' + route, { role: 'review', secretRevision, caseIds: ['silence_technical_chatter'] });
    await denied('/api/providers/models', { provider: profile, secretRevision });
    await denied('/api/providers', { providers: [profile], secretRevision }, 'PUT');
    await denied('/api/config', { hash: config.hash, raw: next, secretRevision }, 'PUT');
    await denied('/api/onboarding/model', { hash: config.hash, model, secretRevision });
  }
  assert.equal((await f.call('/api/config')).hash, config.hash);
  assert.deepEqual((await f.call('/api/providers')).providers, []);
  assert.deepEqual(calls, []);
  await f.call('/api/config', { hash: config.hash, raw: next, secretRevision: fresh }, 'PUT');
  const edited = await f.call('/api/config');
  const unrelated = { ...edited.raw, identity: { name: 'new display name' } };
  await f.call('/api/config', { raw: unrelated, hash: edited.hash }, 'PUT');
  await f.call('/api/providers', { providers: [profile], secretRevision: fresh }, 'PUT');
  await f.call('/api/eval/run', { role: 'main', caseIds: ['silence_technical_chatter'], secretRevision: fresh });
  assert.deepEqual(calls, [messagesUrl]);
  calls.length = 0;
  const custom = { ...keyModel, api: 'openai-completions', baseUrl: 'http://127.0.0.1:19244/v1', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };
  writeFileSync(f.path, JSON.stringify({ ...unrelated, model: custom }));
  const c = f.credentials();
  c.set('DEEPSEEK_API_KEY', 'rotated', c.revision);
  const current = await f.call('/api/config');
  const selected = { ...current.raw, model: { ...custom, id: 'other' } };
  const keyProvider = { ...profile, name: custom.provider, baseUrl: custom.baseUrl, apiKeyEnv: custom.apiKeyEnv };
  for (const secretRevision of [undefined, fresh]) {
    await denied('/api/test/model', { model: custom, secretRevision });
    await denied('/api/probe/model', { model: custom, secretRevision });
    await denied('/api/eval/run', { role: 'main', secretRevision });
    await denied('/api/providers/models', { provider: keyProvider, secretRevision });
    await denied('/api/providers', { providers: [keyProvider], secretRevision }, 'PUT');
    await denied('/api/config', { raw: selected, hash: current.hash, secretRevision }, 'PUT');
  }
  assert.equal((await f.call('/api/config')).hash, current.hash);
  assert.deepEqual(calls, []);
  await f.call('/api/config', { raw: selected, hash: current.hash, secretRevision: f.credentials().revision }, 'PUT');
});

test('non-loopback management host cannot run an inherited DeepSeek account evaluation', async t => {
  const f = await web(t);
  f.login();
  const app = new TestWebUi(f.path, 'operator', TestWebUi.paths(f.path));
  // Accept the test Host at WebUI admission without binding a public port.
  const server = createServer((req, res) => void app.handle(req, res, 'management.test'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  deferCleanup(t, () => app.closeServer(server));
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async () => { hits++; return sse(''); });
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: (server.address() as { port: number }).port, path: '/api/eval/run', method: 'POST',
      headers: { host: 'management.test:8000', authorization: 'Bearer operator', 'content-type': 'application/json' } }, res => {
      res.resume(); resolve(res.statusCode!);
    });
    req.on('error', reject).end(JSON.stringify({ role: 'review', caseIds: ['silence_technical_chatter'], secretRevision: f.credentials().revision }));
  });
  assert.equal(status, 400);
  assert.equal(hits, 0);
});

for (const timing of ['before-exchange', 'during-exchange', 'same-process-key']) {
  test('old callback rejected across profile or model change: ' + timing, { timeout: 10000 }, async t => {
    const f = await web(t);
    const old = f.login('initial-account');
    const original = (await f.call('/api/config')).raw;
    writeFileSync(f.path, JSON.stringify({ ...original, review: { model: keyModel } }));
    const initial = readFileSync(f.file, 'utf8');
    const { server } = await startTestWebUi(t, f.path, 'operator');
    const second = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const gate = deferred(), entered = deferred();
    let state = '', exchanges = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/auth_init')) { state = JSON.parse(String(options.body)).state; return init(); }
      if (url.endsWith('/auth_cancel')) return envelope(null);
      assert.equal(url, PLATFORM + '/auth-api/v0/dsh/auth_exchange');
      exchanges++;
      entered.resolve();
      await gate.promise;
      return exchange();
    });
    const attempt = await f.start();
    const callback = (redirect: string) => f.local(redirect + '?code=sample&state=' + state, { redirect: 'manual' });
    const work = timing === 'before-exchange' ? undefined : callback(attempt.redirectUri);
    if (work) await entered.promise;
    const config = await f.call('/api/config');
    const switchKey = timing === 'same-process-key';
    const target = switchKey ? f.origin : second;
    const raw = switchKey ? { ...config.raw, model: keyModel }
      : { ...config.raw, database: 'other/profile.sqlite', socket: 'other/profile.sock' };
    const changed = await f.local(target + '/api/config', {
      method: 'PUT', headers: { authorization: 'Bearer operator', 'content-type': 'application/json', origin: target },
      body: JSON.stringify({ hash: config.hash, raw, ...(switchKey && { secretRevision: f.credentials().revision }) }),
    });
    gate.resolve();
    assert.equal(changed.status, 200);
    // A stale listener rejects the callback before exchange. An exchange
    // already in flight still checks the profile before saving the grant.
    assert.equal((await (work ?? callback(attempt.redirectUri))).status, work ? 400 : 409);
    assert.equal(exchanges, work ? 1 : 0);
    assert.equal(readFileSync(f.file, 'utf8'), initial);
    assert.equal(deepSeekStore(f.credentials().get).grant?.generation, old);
    if (switchKey) {
      assert.ok(['failed', 'cancelled'].includes((await f.call(prefix + 'status')).phase));
    } else {
      const stale = await f.call(prefix + 'status', undefined, 'GET', 409);
      assert.match(stale.error, /reopen WebUI/);
      await f.call(prefix + 'start', {}, 'POST', 409);
    }
    // Only the WebUI that committed the switch is bound to the new profile.
    const start = await f.local(target + prefix + 'start', {
      method: 'POST', headers: { authorization: 'Bearer operator', 'content-type': 'application/json', origin: target },
      body: JSON.stringify({ configHash: (await changed.json()).hash, secretRevision: f.credentials().revision }),
    });
    assert.equal(start.status, 200);
    const fresh = await start.json();
    assert.equal((await callback(fresh.redirectUri)).status, 302);
    assert.equal(deepSeekStore(f.credentials().get).grant?.token, token);
  });
}

for (const change of ['switch', 'logout-login', 'same-account', 'network']) {
  test('runtime protects unfinished paid events after 36s: ' + change, { timeout: 12000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = brainFixture(t);
    const marker = 'event-' + randomUUID();
    const input = event(f.store, marker);
    const release = deferred(), parsed = deferred();
    const calls: string[] = [];
    const rt = new LifeRuntime(f.cfg, f.store, f.brain);
    f.brain.agent.subscribe(e => {
      if (e.type === 'message_update' && e.assistantMessageEvent.type === 'toolcall_end') parsed.resolve();
    });
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/users/logout')) return envelope(null);
      assert.equal(url, messagesUrl);
      const auth = new Headers(options.headers).get('x-dsh-auth-token');
      calls.push(auth === token ? 'A' : 'B');
      assert.ok(String(options.body).includes(marker));
      if (change === 'network' && calls.length === 1) throw new Error('socket disconnected');
      if (calls.length > 1) return toolReply();
      const data = await toolReply().text();
      const split = data.indexOf('event: message_delta');
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(Buffer.from(data.slice(0, split)));
          await release.promise;
          if (controller.desiredSize !== null) {
            controller.enqueue(Buffer.from(data.slice(split)));
            controller.close();
          }
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    rt.start();
    try {
      if (change !== 'network') await parsed.promise;
      if (change === 'logout-login') await new DeepSeekLogins().logout(f.credential, 'en_US', f.credentials().revision);
      const switched = change === 'switch' || change === 'logout-login';
      if (switched) f.login('new-generation');
      release.resolve();
      await rt.idle();
      assert.deepEqual(calls, ['A']);
      t.mock.timers.tick(36_000);
      await rt.tick();
      await rt.idle();
      if (switched) {
        assert.deepEqual(calls, ['A']);
        assert.equal(f.sends(), 0);
        assert.equal(f.store.event(input.id)?.status, 'pending');
        assert.equal(f.store.settings().paused, true);
        assert.ok(f.store.logs().some(row => JSON.stringify(row).includes('deepseek_account_changed')));
        rt.control('resume');
        await rt.tick();
        await rt.idle();
        assert.deepEqual(calls, ['A', 'B']);
      } else {
        assert.equal(f.store.settings().paused, false);
        assert.deepEqual(calls, change === 'same-account' ? ['A'] : ['A', 'A']);
      }
      assert.equal(f.sends(), 1);
      assert.equal(f.store.event(input.id)?.status, 'processed');
    } finally { release.resolve(); await rt.stop(); }
  });
}

test('explicit environment setup cannot move an existing gateway binding to DeepSeek', async t => {
  const f = await web(t);
  process.env.DEEPSEEK_API_KEY = 'gateway-environment-key';
  deferCleanup(t, () => { delete process.env.DEEPSEEK_API_KEY; });
  const raw = (await f.call('/api/config')).raw;
  writeFileSync(f.path, JSON.stringify({ ...raw, model: { ...keyModel, baseUrl: 'http://127.0.0.1:2222/v1' } }));
  const config = await f.call('/api/config');
  const params = { model: keyModel, useEnvironment: true, secretRevision: f.credentials().revision, hash: config.hash };
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async () => { hits++; return summary(); });
  for (const route of ['/api/test/model', '/api/probe/model', '/api/onboarding/model']) await f.call(route, params, 'POST', 409);
  await f.call('/api/config', { ...params, raw: { ...raw, model: keyModel } }, 'PUT', 409);
  assert.equal((await f.call('/api/config')).hash, config.hash);
  assert.equal(hits, 0);
});

const officialProfile = { ...profile, name: keyModel.provider, apiKeyEnv: keyModel.apiKeyEnv };
const gatewayModel = { ...keyModel, provider: 'gateway', id: 'vision', api: 'openai-completions',
  baseUrl: 'http://127.0.0.1:20211/v1', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };

function captureKeyRequests(t: TestContext) {
  const calls: { url: string; authorization: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push({ url: String(url), authorization: new Headers(options.headers).get('authorization') });
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: model.id }] });
    if (String(url).endsWith('/user/balance')) return Response.json({ is_available: true, balance_infos: [] });
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'probe', type: 'function', function: { name: 'report_color', arguments: '{"color":"red"}' } }] };
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  return calls;
}

for (const existing of [false, true]) test('a saved official provider cannot reuse a new gateway key, prior key: ' + existing, async t => {
  const f = await web(t);
  const calls = captureKeyRequests(t);
  const initial = f.credentials();
  if (existing) {
    await f.call('/api/onboarding/model', { hash: (await f.call('/api/config')).hash, model: keyModel,
      apiKey: 'prior-official', secretRevision: initial.revision });
  } else initial.remove(keyModel.apiKeyEnv, initial.revision);
  await f.call('/api/providers', { providers: [officialProfile], secretRevision: f.credentials().revision }, 'PUT');
  await f.call('/api/onboarding/model', { hash: (await f.call('/api/config')).hash, model: gatewayModel,
    apiKey: 'gateway-only', secretRevision: f.credentials().revision });
  const { raw, hash } = await f.call('/api/config');
  const secretRevision = f.credentials().revision;
  assert.equal(raw.model.baseUrl, gatewayModel.baseUrl);
  assert.equal(f.credentials().get(keyModel.apiKeyEnv), 'gateway-only');
  const providerFile = join(f.dir, 'data/webui/providers.json');
  const snapshot = () => [f.path, f.file, providerFile].map(path => readFileSync(path, 'utf8'));
  const before = snapshot();
  const denied = async (path: string, data?: object, method = data ? 'POST' : 'GET') => {
    const result = await f.call(path, data && { ...data, secretRevision }, method, 409);
    assert.equal(result.code, 'credential_binding_mismatch');
    assert.equal(result.secretRevision, secretRevision);
  };
  await denied('/api/deepseek/balance?source=apiKey&secretRevision=' + secretRevision);
  await denied('/api/test/model', { model: keyModel });
  await denied('/api/providers/models', { provider: officialProfile });
  await denied('/api/probe/model', { model: keyModel });
  for (const route of ['/api/eval/model', '/api/eval/run']) {
    await denied(route, { model: keyModel, caseIds: ['silence_technical_chatter'] });
  }
  await denied('/api/onboarding/model', { model: keyModel, hash });
  await denied('/api/config', { raw: { ...raw, model: keyModel }, hash }, 'PUT');
  await denied('/api/providers', { providers: [officialProfile] }, 'PUT');
  await denied('/api/test/model', { model: gatewayModel });
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshot(), before);
  // A temporary key authorizes only this request. Removing the stale provider restores unique reuse.
  await f.call('/api/test/model', { model: keyModel, apiKey: 'temporary-official' });
  assert.deepEqual(snapshot(), before);
  await f.call('/api/providers', { providers: [], secretRevision }, 'PUT');
  await f.call('/api/test/model', { model: gatewayModel, secretRevision });
  assert.deepEqual(calls, [
    { url: API + '/chat/completions', authorization: 'Bearer temporary-official' },
    { url: gatewayModel.baseUrl + '/chat/completions', authorization: 'Bearer gateway-only' },
  ]);
});

test('official root and /v1 overrides infer the same protocol, while separately named gateway keys stay independent', async t => {
  const f = await web(t);
  const calls = captureKeyRequests(t);
  for (const baseUrl of [undefined, API + '/', API + '/v1']) {
    const selected = { ...keyModel, baseUrl };
    const provider = { ...officialProfile, baseUrl: baseUrl ?? API };
    const { hash } = await f.call('/api/config');
    const saved = await f.call('/api/onboarding/model', { hash, secretRevision: f.credentials().revision, model: selected, apiKey: 'official' });
    const secretRevision = saved.secrets.revision;
    await f.call('/api/providers/models', { provider, secretRevision });
    await f.call('/api/test/model', { model: selected, secretRevision });
    await f.call('/api/deepseek/balance?source=apiKey&secretRevision=' + secretRevision);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(c => c.url.startsWith(API + '/') && c.authorization === 'Bearer official'));
    calls.length = 0;
  }
  const provider = { ...officialProfile, baseUrl: API + '/v1' };
  await f.call('/api/providers', { providers: [provider], secretRevision: f.credentials().revision }, 'PUT');
  const gateway = { ...gatewayModel, apiKeyEnv: 'CUSTOM_GATEWAY_KEY' };
  await f.call('/api/onboarding/model', { hash: (await f.call('/api/config')).hash, model: gateway,
    apiKey: 'gateway', secretRevision: f.credentials().revision });
  const secretRevision = f.credentials().revision;
  await f.call('/api/providers/models', { provider, secretRevision });
  await f.call('/api/test/model', { model: gateway, secretRevision });
  assert.deepEqual(calls, [
    { url: API + '/v1/models', authorization: 'Bearer official' },
    { url: gateway.baseUrl + '/chat/completions', authorization: 'Bearer gateway' },
  ]);
});

for (const scenario of ['switch', 'logout', 'steady', 'network', 'queued']) {
  test('DeepSeek steering tracks only sent batches across checkpoints and restart: ' + scenario, { timeout: 15000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await web(t);
    f.login('first-grant');
    const cfg = config();
    cfg.database = TestWebUi.paths(f.path).database;
    cfg.credentialsFile = f.file;
    cfg.model = model;
    cfg.apps.qq_main!.tools = { allow: ['send_group_msg'], deny: [] };
    cfg.apps.gallery!.enabled = false;
    const marker = 'later-' + randomUUID();
    const calls: { account: string; later: boolean }[] = [];
    let sends = 0, reads = 0, state = '';
    const firstSent = deferred(), finishFirst = deferred(), parsed = deferred(), finishSecond = deferred();
    function open() {
      const store = new Store(cfg.database);
      let brain!: PiBrain;
      const tools = createTools(cfg, store, { execute: async () => ({ message_id: -(++sends) }) }, () => brain.thought);
      brain = new PiBrain(cfg, store, tools, undefined, undefined, undefined, f.credentials().get);
      brain.agent.subscribe(e => {
        if (e.type === 'tool_execution_end' && e.toolName === 'read_event' && !e.isError) reads++;
        if (calls.length === 2 && e.type === 'message_update' && e.assistantMessageEvent.type === 'toolcall_end') parsed.resolve();
      });
      return new LifeRuntime(cfg, store, brain);
    }
    let rt = open();
    const first = event(rt.store, 'first-' + randomUUID(), 100);
    const queue = async () => {
      const second = event(rt.store, marker, 200);
      await rt.tick();
      await rt['steering'];
      assert.equal(rt.store.event(second.id)?.status, 'processing');
      return second;
    };
    const switchAccount = async () => {
      const attempt = await f.start();
      const response = await f.local(attempt.redirectUri + '?code=next&state=' + state, { redirect: 'manual' });
      assert.equal(response.status, 302);
    };
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/auth_init')) { state = JSON.parse(String(options.body)).state; return init(); }
      if (url.endsWith('/auth_exchange')) return exchange();
      if (url.endsWith('/users/logout')) return envelope(null);
      assert.equal(url, messagesUrl);
      const auth = new Headers(options.headers).get('x-dsh-auth-token');
      calls.push({ account: auth === 'first-grant' ? 'A' : auth === token ? 'B' : 'unexpected', later: String(options.body).includes(marker) });
      if (calls.length === 1) {
        firstSent.resolve();
        await finishFirst.promise;
        return sse('read_event', { id: first.id });
      }
      if (calls.length > 2) return toolReply();
      const data = await toolReply().text();
      const split = data.indexOf('event: message_delta');
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(Buffer.from(data.slice(0, split)));
          await finishSecond.promise;
          if (controller.desiredSize === null) return;
          if (scenario === 'network') return controller.error(new Error('connection reset'));
          controller.enqueue(Buffer.from(data.slice(split)));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const switched = scenario === 'switch' || scenario === 'logout';
    const queued = scenario === 'queued';
    rt.start();
    try {
      await firstSent.promise;
      const arrived = queued ? undefined : await queue();
      finishFirst.resolve();
      await Promise.race([parsed.promise, rt.idle().then(() => assert.fail('Expected a second tool call'))]);
      const second = arrived ?? await queue();
      assert.deepEqual(calls, [{ account: 'A', later: false }, { account: 'A', later: !queued }]);
      assert.equal(reads, 1);
      if (scenario === 'switch' || queued) await switchAccount();
      if (scenario === 'logout') await f.call(prefix + 'logout', { secretRevision: f.credentials().revision });
      finishSecond.resolve();
      await rt.idle();
      if (scenario === 'logout') await switchAccount();
      assert.equal(rt.store.event(first.id)?.status, 'processed');
      assert.equal(rt.store.event(second.id)?.status, scenario === 'steady' ? 'processed' : 'pending');
      assert.equal(sends, scenario === 'steady' ? 1 : 0);
      assert.equal(rt.store.settings().paused, switched);
      const advance = async () => { t.mock.timers.tick(36_000); await rt.tick(); await rt.idle(); };
      await advance();
      if (switched) {
        const logs = rt.store.logs(100);
        const latest = logs.find(row => row.kind === 'observation_entered')?.data as { batchId: string };
        const stopped = logs.find(row => row.kind === 'thought_interrupted')?.data as { batchIds: string[] };
        assert.deepEqual(stopped.batchIds, [latest.batchId], 'only the later observation is uncommitted');
        assert.equal(calls.length, 2);
        assert.equal(sends, 0);
        await rt.stop();
        rt.store.close();
        rt = open();
        rt.start();
        await advance();
        assert.equal(rt.store.settings().paused, true);
        assert.equal(rt.store.event(first.id)?.status, 'processed');
        assert.equal(rt.store.event(second.id)?.status, 'pending');
        assert.equal(calls.length, 2);
        assert.equal(sends, 0);
        rt.control('resume');
        await advance();
      }
      await advance();
      assert.deepEqual(calls.slice(2), scenario === 'steady' ? [] : [{ account: scenario === 'network' ? 'A' : 'B', later: true }]);
      assert.equal(reads, 1);
      assert.equal(sends, 1);
      assert.equal(rt.store.event(second.id)?.status, 'processed');
      assert.equal(rt.store.pending(), 0);
    } finally {
      finishFirst.resolve();
      finishSecond.resolve();
      await rt.stop();
      rt.store.close();
    }
  });
}

test('path or protocol conflicts disable reuse until the conflicting provider is removed', async t => {
  const f = await web(t);
  const calls = captureKeyRequests(t);
  const alias = { ...officialProfile, name: 'alternate', id: 'other', baseUrl: 'https://API.DeepSeek.com:443/' };
  for (const conflict of [{ ...alias, baseUrl: API + '/v1' }, { ...alias, api: 'anthropic-messages' }]) {
    const creds = f.credentials();
    creds.remove(keyModel.apiKeyEnv, creds.revision);
    await f.call('/api/providers', { providers: [officialProfile, alias, { ...conflict, id: 'conflict' }] }, 'PUT');
    const current = f.credentials();
    current.set(keyModel.apiKeyEnv, key, current.revision);
    const secretRevision = f.credentials().revision;
    for (const route of ['/api/deepseek/balance?source=apiKey&secretRevision=' + secretRevision, '/api/test/model']) {
      const post = route.endsWith('/model');
      const result = await f.call(route, post ? { model: keyModel, secretRevision } : undefined, post ? 'POST' : 'GET', 409);
      assert.equal(result.code, 'credential_binding_mismatch');
    }
    assert.equal(calls.length, 0);
    await f.call('/api/providers', { providers: [officialProfile, alias], secretRevision }, 'PUT');
    await f.call('/api/providers/models', { provider: alias, secretRevision });
    assert.deepEqual(calls.splice(0), [{ url: alias.baseUrl.replace(/\/$/, '') + '/v1/models', authorization: 'Bearer ' + key }]);
  }
});

test('removing a conflicting role restores a retained target without authorizing a different one', async t => {
  const f = await web(t);
  const calls = captureKeyRequests(t);
  const raw = (await f.call('/api/config')).raw;
  writeFileSync(f.path, JSON.stringify({ ...raw, model: keyModel, review: { model: gatewayModel } }));
  const config = await f.call('/api/config');
  const secretRevision = f.credentials().revision;
  const conflict = await f.call('/api/test/model', { model: keyModel, secretRevision }, 'POST', 409);
  assert.equal(conflict.code, 'credential_binding_mismatch');
  const switched = await f.call('/api/config', { hash: config.hash, raw: { ...raw, model: gatewayModel }, secretRevision }, 'PUT', 409);
  assert.equal(switched.code, 'credential_binding_mismatch');
  assert.deepEqual(calls, []);
  await f.call('/api/config', { hash: config.hash, raw: { ...raw, model: keyModel }, secretRevision }, 'PUT');
  await f.call('/api/test/model', { model: keyModel, secretRevision });
  assert.deepEqual(calls, [{ url: API + '/chat/completions', authorization: 'Bearer ' + key }]);
});

test('a stalled Messages subscription aborts once and reports the model idle interval', { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.login();
  const backend = createModelBackend(model, f.credential, { modelIdleTimeoutMs: 300 });
  const context = normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: 1 }] });
  let calls = 0, signal: AbortSignal | null | undefined;
  const result = await backend.stream(backend.model, context, {
    fetch: async (_input, init) => {
      calls++;
      signal = init?.signal;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('event: message_start\ndata: ')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  }).result();
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage!, /model stopped sending data.*300 ms/i);
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(f.grant()?.status, 'ok');
});

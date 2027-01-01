import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../../src/config.js';
import { modelReadiness } from '../../src/model.js';
import { LOCAL_NO_AUTH } from '../../src/model-config.js';
import { Store } from '../../src/store.js';
import { classifyError, diagnoseError } from '../../src/webui/diagnostics.js';
import { localProbes } from '../../src/webui/providers.js';
import { LifeReader } from '../../src/webui/reader.js';
import { WebUi } from '../../src/webui/server.js';
import { normalizePricing } from '../../src/webui/workbench.js';
import { deferred } from '../helpers/runtime.js';
import { installStaticPackageApp } from '../helpers/packaged-apps.js';

const secret = 'private-model-credential';
const token = 'private-management-token';

async function setup(t: TestContext, managed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-setup-'));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'SETUP_TEST_KEY' };
  raw.identity.name = 'Private Name';
  raw.timeZone = 'Asia/Shanghai';
  raw.life.enabled = false;
  raw.limits.modelCallsPerDay = 10;
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Private persona text');
  const credentials = join(dir, 'credentials.json');
  writeFileSync(credentials, JSON.stringify({ version: 1, credentials: { SETUP_TEST_KEY: secret }, changes: [] }));
  const paths = WebUi.paths(path);
  const store = new Store(paths.database);
  const ui = new WebUi(path, token, paths, { managed });
  const server = await ui.listen('127.0.0.1', 0);
  t.after(async () => {
    await ui.closeAsync();
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const send = fetch;
  async function call(route: string, data?: unknown, authenticated = true, method = data ? 'POST' : 'GET') {
    const res = await send(base + route, {
      method,
      headers: { Authorization: authenticated ? 'Bearer ' + token : '', 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: res.status, body: await res.json() as any };
  }
  const put = (route: string, data: unknown) => call(route, data, true, 'PUT');
  return { call, put, path, store, raw, credentials };
}

test('model listing, testing, probing and saving cannot move a saved key between services', async t => {
  const original = process.env.CUSTOM_API_KEY;
  delete process.env.CUSTOM_API_KEY;
  t.after(() => { if (original !== undefined) process.env.CUSTOM_API_KEY = original; });
  const { call, put, path, raw, credentials } = await setup(t);
  const service = async () => {
    const headers: Array<string | undefined> = [];
    const server = createServer(async (req, res) => {
      headers.push(req.headers.authorization);
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'vision' }] }));
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const { tools, messages } = JSON.parse(body);
      const echo = tools?.some((tool: any) => tool.function.name === 'probe_echo')
        && !messages.some((message: any) => message.role === 'tool');
      const delta = echo ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_echo', type: 'function',
        function: { name: 'probe_echo', arguments: '{"word":"ok","items":[{"type":"text","text":"hi"}]}' } }] }
        : { role: 'assistant', content: 'OK' };
      const chunk = { choices: [{ index: 0, delta, finish_reason: echo ? 'tool_calls' : 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1', headers };
  };
  const a = await service(), b = await service();
  const saved = { provider: 'custom', api: 'openai-completions', baseUrl: b.baseUrl, apiKeyEnv: 'CUSTOM_API_KEY',
    id: 'vision', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };
  const local = { ...saved, provider: 'ollama-local', baseUrl: a.baseUrl, apiKeyEnv: LOCAL_NO_AUTH };
  const switched = { ...saved, baseUrl: a.baseUrl };
  const profile = (model: typeof saved) => ({ id: 'model', name: model.provider, api: model.api, baseUrl: model.baseUrl, apiKeyEnv: model.apiKeyEnv });
  writeFileSync(credentials, JSON.stringify({ version: 1, credentials: { CUSTOM_API_KEY: 'key-for-b' }, changes: [] }));
  writeFileSync(path, JSON.stringify({ ...raw, model: local, review: { model: saved } }));
  const secretRevision = (await call('/api/secrets')).body.revision;
  const checks = async (model: typeof saved, apiKey?: string) => {
    const revision = model.apiKeyEnv === LOCAL_NO_AUTH || apiKey ? undefined : secretRevision;
    const listing = await call('/api/providers/models', { provider: profile(model), apiKey, secretRevision: revision });
    const test = await call('/api/test/model', { model, apiKey, secretRevision: revision });
    const probe = await call('/api/probe/model', { model, apiKey, secretRevision: revision, checkMidConvoTools: false });
    if (listing.status === 200) assert.deepEqual(listing.body.models, ['vision']);
    if (test.status === 200) assert.equal(test.body.ok, true);
    if (probe.status === 200) assert.equal(probe.body.ok, true);
    return [listing.status, test.status, probe.status];
  };

  // Even a current credential revision cannot authorize a different target.
  const denied = await checks(switched);
  assert.deepEqual(a.headers, [], 'no mismatched request should reach A');
  assert.deepEqual(denied, [409, 409, 409]);
  assert.deepEqual(await checks(local), [200, 200, 200]);
  assert.ok(a.headers.length >= 3 && a.headers.every(header => header === undefined));
  assert.deepEqual(await checks(saved), [200, 200, 200]);
  assert.ok(b.headers.length >= 3 && b.headers.every(header => header === 'Bearer key-for-b'));
  b.headers.length = 0;
  assert.deepEqual(await checks({ ...saved, provider: 'another' }), [409, 409, 409]);
  assert.deepEqual(await checks({ ...saved, api: 'anthropic-messages' }), [409, 409, 409]);
  assert.deepEqual(b.headers, []);
  a.headers.length = 0;
  assert.deepEqual(await checks(switched, 'fresh-for-a'), [200, 200, 200]);
  assert.ok(a.headers.length >= 3 && a.headers.every(header => header === 'Bearer fresh-for-a'));
  const { hash, raw: current } = (await call('/api/config')).body;
  assert.equal((await call('/api/onboarding/model', { model: switched, hash, secretRevision })).status, 409);
  assert.equal((await call('/api/config/check', { raw: { ...current, model: switched } })).body.valid, false);
  assert.equal((await put('/api/config', { raw: { ...current, model: switched }, hash, secretRevision })).status, 409);
  assert.equal((await put('/api/providers', { providers: [profile(switched)], secretRevision })).status, 409);
  assert.deepEqual(loadConfig(path).model, local);
  assert.deepEqual(JSON.parse(readFileSync(credentials, 'utf8')).credentials, { CUSTOM_API_KEY: 'key-for-b' });

  // A leftover credential with no remaining endpoint binding is not reusable either.
  writeFileSync(path, JSON.stringify({ ...raw, model: local }));
  a.headers.length = 0;
  assert.deepEqual(await checks(switched), [409, 409, 409]);
  assert.deepEqual(a.headers, []);
  assert.equal((await put('/api/config', { raw: { ...raw, model: switched }, secretRevision, hash: (await call('/api/config')).body.hash })).status, 409);
});

test('App models are discovered offline, edit one instance and list only explicitly bound endpoints', async t => {
  const { path, raw, credentials, call, put } = await setup(t);
  raw.appsDirectory = 'installed';
  installStaticPackageApp(join(dirname(path), raw.appsDirectory), 'voice-tts');
  raw.apps = {
    drawing: false,
    first: { app: 'voice-tts', tokenEnv: 'VOICE_A', settings: { baseUrl: 'https://a.invalid/v1', model: 'a', voice: 'alloy' } },
    second: { app: 'voice-tts', settings: { baseUrl: 'https://b.invalid/v1', apiKeyEnv: 'VOICE_B', model: 'b' } },
    disabled: { app: 'voice-tts', enabled: false, tokenEnv: 'OFF', settings: { baseUrl: 'https://off.invalid/v1' } },
    implicit: { app: 'voice-tts', settings: { baseUrl: 'https://implicit.invalid/v1' } },
    defaults: { app: 'voice-tts', tokenEnv: 'DEFAULTS' },
  };
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(credentials, JSON.stringify({ version: 1, changes: [],
    credentials: { VOICE_A: 'synthetic-a', VOICE_B: 'synthetic-b', VOICE_TTS_API_KEY: 'synthetic-fallback' } }));
  const calls: [string, string | null][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([String(url), new Headers(init.headers).get('authorization')]);
    return Response.json({ data: [{ id: 'spoken' }] });
  });
  const initial = (await call('/api/config')).body;
  assert.equal(initial.error, null);
  assert.deepEqual(initial.appModels.map((item: any) => item.role), [
    'drawing', 'app:first:speech', 'app:second:speech', 'app:disabled:speech', 'app:implicit:speech', 'app:defaults:speech',
  ]);
  assert.equal(initial.appSettings.length, 5);
  assert.ok(!JSON.stringify(initial).includes('synthetic-'));
  assert.deepEqual((await call('/api/providers')).body.providers.map((p: any) => p.apiKeyEnv), ['VOICE_A', 'VOICE_B']);
  const secretRevision = (await call('/api/secrets')).body.revision;
  const next = structuredClone(raw);
  next.apps.second.settings.model = 'spoken';
  next.apps.second.settings.requestsPerDay = 9;
  const saved = await put('/api/config', { raw: next, hash: initial.hash, secretRevision });
  assert.equal(saved.status, 200, saved.body.error);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), next);
  assert.equal(loadConfig(path).apps.second!.settings.model, 'spoken');
  assert.equal(saved.body.effective.apps.first.settings.model, 'a');
  assert.equal(saved.body.effective.apps.second.settings.requestsPerDay, 9);
  assert.equal((await put('/api/config', { raw, hash: initial.hash, secretRevision })).status, 409);
  assert.deepEqual(calls, []);

  const list = async (instance: string, baseUrl: string, apiKeyEnv: string) => {
    const id = 'app:' + instance + ':speech';
    return call('/api/providers/models', { provider: { id, name: id, api: 'openai-completions', baseUrl, apiKeyEnv },
      configHash: saved.body.hash, secretRevision });
  };
  for (const [instance, url, key] of [
    ['first', 'https://b.invalid/v1', 'VOICE_B'],
    ['first', 'https://elsewhere.invalid/v1', 'VOICE_A'],
    ['disabled', 'https://off.invalid/v1', 'OFF'],
    ['implicit', 'https://implicit.invalid/v1', 'VOICE_TTS_API_KEY'],
    ['defaults', 'https://api.openai.com/v1', 'DEFAULTS'],
  ] as const) assert.equal((await list(instance, url, key)).status, 409);
  assert.deepEqual(calls, []);
  const listed = await list('second', 'https://b.invalid/v1', 'VOICE_B');
  assert.equal(listed.status, 200, listed.body.error);
  assert.deepEqual(listed.body.models, ['spoken']);
  assert.deepEqual(calls, [['https://b.invalid/v1/models', 'Bearer synthetic-b']]);
});

test('an existing review key conflict allows unrelated saves but cannot authorize new model uses', async t => {
  const { call, put, path, raw, credentials } = await setup(t);
  const review = { provider: 'gateway', api: 'anthropic-messages', baseUrl: 'https://gateway.example', apiKeyEnv: 'REVIEW_TEST_KEY',
    id: 'vision', input: ['text', 'image'], contextWindow: 262144, maxTokens: 8192 };
  const profile = { id: 'chat', name: review.provider, api: 'openai-completions', baseUrl: review.baseUrl + '/v1', apiKeyEnv: review.apiKeyEnv };
  assert.equal((await put('/api/providers', { providers: [profile] })).status, 200);
  const drawing = { app: 'drawing', enabled: true, tokenEnv: 'DRAW_TEST_KEY', settings: { baseUrl: 'https://drawing.example/v1', model: 'image' } };
  raw.review = { model: review };
  raw.compaction.model = raw.model;
  raw.apps.drawing = drawing;
  writeFileSync(path, JSON.stringify(raw));
  const keys = JSON.stringify({ version: 1, credentials: { REVIEW_TEST_KEY: secret }, changes: [] });
  writeFileSync(credentials, keys);
  const { revision: secretRevision } = (await call('/api/secrets')).body;
  const before = (await call('/api/config')).body;
  const next = { ...raw, apps: { ...raw.apps, drawing: { ...drawing, enabled: false } } };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Unexpected upstream request'); });
  const check = async (candidate: unknown) => (await call('/api/config/check', { raw: candidate })).body;
  const checked = await check(next);
  assert.equal(checked.valid, true, checked.error);
  const saved = await put('/api/config', { hash: before.hash, raw: next, secretRevision });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), next);

  const hash = saved.body.hash;
  writeFileSync(join(dirname(path), 'alternate.json'), keys);
  const embedding = { enabled: true, baseUrl: profile.baseUrl, apiKeyEnv: review.apiKeyEnv, model: 'embed' };
  for (const candidate of [
    { ...next, review: { model: { ...review, id: 'changed' } } },
    { ...next, review: { model: { ...review, baseUrl: 'https://other.example' } } },
    { ...next, compaction: { ...raw.compaction, model: review } },
    { ...next, compaction: {} }, // Review summaries would newly inherit the ambiguous key.
    { ...next, apps: { ...next.apps, drawing: { ...drawing, tokenEnv: review.apiKeyEnv } } },
    { ...next, embedding },
    { ...next, embedding: { rerank: { ...embedding, model: 'rerank' } } },
    { ...next, embedding: { searchRerank: { enabled: true, url: profile.baseUrl + '/rerank', apiKeyEnv: review.apiKeyEnv, model: 'search' } } },
    { ...next, credentialsFile: 'alternate.json' },
  ]) {
    assert.equal((await check(candidate)).valid, false);
    const denied = await put('/api/config', { hash, raw: candidate, secretRevision });
    assert.equal(denied.status, 409, denied.body.error);
    assert.equal(denied.body.code, 'credential_binding_mismatch');
  }
  assert.equal((await call('/api/test/model', { model: review, secretRevision })).status, 409);
  assert.equal((await call('/api/config')).body.hash, hash);
  assert.equal(readFileSync(credentials, 'utf8'), keys);
  assert.equal(requests, 0);
});

test('local discovery starts both loopback requests together, limits IDs and returns only environment booleans', async () => {
  const requests: string[] = [];
  const signals: AbortSignal[] = [];
  const pending = deferred<Response>();
  const probing = localProbes(async (url, init) => {
    requests.push(String(url));
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    signals.push(init!.signal!);
    if (requests.length === 1) return pending.promise;
    return Response.json({ data: [{ id: 'qwen' }, {}, { id: 'qwen' }, { id: '  ' }] });
  }, { DEEPSEEK_API_KEY: secret, OPENAI_API_KEY: '  ', UNKNOWN_SECRET: 'never shared' });
  assert.deepEqual(requests, ['http://127.0.0.1:11434/v1/models', 'http://127.0.0.1:1234/v1/models']);
  assert.ok(signals[0] instanceof AbortSignal && signals[0] === signals[1]);
  pending.resolve(Response.json({ data: Array.from({ length: 120 }, (_, i) => ({ id: 'model-' + i })) }));
  const data = await probing;
  assert.equal(data.probes[0]!.models.length, 100);
  assert.deepEqual(data.probes[1], { id: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1', reachable: true, models: ['qwen'] });
  assert.deepEqual(data.env, {
    DEEPSEEK_API_KEY: true, OPENAI_API_KEY: false, ANTHROPIC_API_KEY: false, GEMINI_API_KEY: false,
    OPENROUTER_API_KEY: false, MOONSHOT_API_KEY: false, DASHSCOPE_API_KEY: false, ZHIPU_API_KEY: false,
  });
  assert.ok(!JSON.stringify(data).includes(secret));
});

test('a hanging server times out without suppressing the healthy local server or receiving a cloud credential', async () => {
  let timedOut = false;
  const headers: string[][] = [];
  const result = await localProbes(async (url, options) => {
    headers.push([...new Headers(options?.headers).keys()]);
    if (String(url).includes(':1234')) return Response.json({ data: [{ id: 'local' }] });
    return new Promise<Response>((_, reject) => {
      const limit = setTimeout(() => reject(new Error('Probe did not abort within the deadline')), 2500);
      options!.signal!.addEventListener('abort', () => {
        clearTimeout(limit);
        timedOut = true;
        reject(options!.signal!.reason);
      });
    });
  }, { OPENAI_API_KEY: secret, LOCAL_API_KEY: secret, [LOCAL_NO_AUTH]: secret });
  assert.ok(timedOut);
  assert.deepEqual(headers, [[], []]);
  assert.equal(result.probes[0]!.reachable, false);
  assert.deepEqual(result.probes[1]!.models, ['local']);
});

test('HTTP and transport diagnostics classify input refusals and preserve unknown errors with scrubbed bounded detail', () => {
  for (const [category, cases] of Object.entries({
    auth: [{ status: 401, message: 'HTTP 500 timed out' }, 'HTTP 403 Forbidden'], quota_or_rate_limit: ['402: Payment required', 'API error (429): no credit'],
    not_found: ['HTTP 404'], server_error: [{ statusCode: 503 }, '500 Internal Server Error'],
    network: ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'fetch failed', 'UND_ERR_CONNECT_TIMEOUT', 'request timed out',
      new DOMException('Stopped', 'AbortError'), { cause: { code: 'ECONNRESET' } }],
    rejected: ['HTTP 400 invalid input', 'HTTP 422 timeout setting', 'HTTP 413', 'content_filter'],
    unknown: ['invalid model', 'vendor code 401', 'HTTP 400 context_length_exceeded'],
  })) {
    for (const input of cases) assert.equal(classifyError(input), category, String(input));
  }
  const info = diagnoseError('HTTP 429\nAuthorization: Bearer raw-access\n' + secret + ' user@example.com https://url.test/?token=hidden\n' + 'x'.repeat(900),
    [secret], { target: 'model' });
  assert.equal(info.upstreamStatus, 429);
  assert.ok(info.hint.en && info.hint.zh && info.rawDetail.length <= 600);
  assert.doesNotMatch(JSON.stringify(info), /raw-access|private-model|user@example|hidden/);
});

test('WebUI names the timed-out check without changing the runtime failure category', () => {
  for (const [target, label] of [['model', '模型测试'], ['models', '获取模型列表']] as const) {
    const failure = diagnoseError('The operation was aborted due to timeout', [], { target });
    assert.equal(failure.category, 'network');
    assert.match(failure.hint.zh, new RegExp(label + '超时'));
    assert.doesNotMatch(failure.hint.zh, /代理/);
    assert.match(diagnoseError('ECONNREFUSED', [], { target }).hint.zh, /网络连接/);
  }
  assert.match(diagnoseError('fetch failed', [], { target: 'review' }).hint.zh, /记忆复盘.*连接/);
  assert.match(diagnoseError('HTTP 400', [], { target: 'main' }).hint.zh, /主模型请求被拒绝/);
  assert.match(diagnoseError('TimeoutError', [], { target: 'service' }).hint.zh, /守护进程.*超时/);
});

test('custom keyless discovery, one real Pi tool and image request, save and startup readiness never use an API key', async t => {
  const { call, path, credentials } = await setup(t, true);
  const hits: { url: string; auth?: string; body: string }[] = [];
  let status = 200;
  const endpoint = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    hits.push({ url: req.url!, auth: req.headers.authorization, body });
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '60' });
      return res.end(JSON.stringify({ error: { message: 'denied ephemeral-value ' + secret } }));
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'test-vision' }] }));
    }
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_test', type: 'function', function: { name: 'probe_ok', arguments: '{}' } }] };
    const event = { id: 'test', object: 'chat.completion.chunk', model: 'test-vision', choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const baseUrl = 'http://127.0.0.1:' + (endpoint.address() as AddressInfo).port;
  const before = readFileSync(credentials, 'utf8');
  const provider = { id: 'test', name: 'vLLM', api: 'openai-completions', apiKeyEnv: LOCAL_NO_AUTH, baseUrl };
  const configHash = (await call('/api/config')).body.hash;
  const secretRevision = (await call('/api/secrets')).body.revision;
  const listing = await call('/api/providers/models', { provider, configHash, secretRevision });
  assert.deepEqual(listing.body, { models: ['test-vision'], baseUrl: baseUrl + '/v1' });
  const model = { provider: 'vLLM', id: 'test-vision', apiKeyEnv: LOCAL_NO_AUTH, api: provider.api,
    baseUrl, input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };
  const check = await call('/api/test/model', { model, requireVision: true, configHash, secretRevision });
  assert.equal(check.status, 200, JSON.stringify(check.body));
  assert.equal(check.body.ok, true);
  assert.equal(check.body.authOk, true);
  assert.equal(check.body.vision, 'accepted');
  assert.equal(check.body.toolCalling, 'verified');
  assert.equal(check.body.latencyMs, check.body.ms);
  assert.deepEqual(hits.map(hit => [hit.url, hit.auth]), [['/v1/models', undefined], ['/v1/chat/completions', undefined]]);
  assert.match(hits[1]!.body, /data:image\/png;base64,/);
  assert.match(hits[1]!.body, /probe_ok/);
  const saved = await call('/api/onboarding/model', { model, hash: configHash, secretRevision });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.config.raw.model.baseUrl, baseUrl + '/v1');
  assert.equal(readFileSync(credentials, 'utf8'), before);
  assert.deepEqual(modelReadiness(loadConfig(path), () => undefined).problems, []);
  assert.equal((await call('/api/overview')).body.onboarding.modelReady, true);
  assert.equal((await call('/api/test/model', { model: { ...model, input: ['text'] } })).status, 400);
  assert.equal(hits.length, 2);
  for (const code of [401, 429, 503]) {
    status = code;
    const result = await call('/api/test/model', { model: { ...model, apiKeyEnv: 'CUSTOM_TEST_KEY' }, apiKey: 'ephemeral-value' });
    assert.equal(result.status, 400);
    assert.equal(result.body.upstreamStatus, code);
    assert.equal(result.body.errorCategory, code === 401 ? 'auth' : code === 429 ? 'quota_or_rate_limit' : 'server_error');
    assert.equal(result.body.authOk, code === 401 ? false : null);
    assert.equal(result.body.billingMode, 'api');
    assert.ok(result.body.retryAt > Date.now());
    assert.doesNotMatch(JSON.stringify(result.body), /ephemeral-value|private-model-credential/);
  }
  assert.equal(hits.length, 5, 'no automatic retries');
  status = 401;
  const unavailable = await call('/api/providers/models', { provider });
  assert.equal(unavailable.status, 400);
  assert.equal(unavailable.body.errorCategory, 'auth');
  const full = await call('/api/probe/model', { model: { ...model, apiKeyEnv: 'CUSTOM_TEST_KEY' }, apiKey: 'ephemeral-value' });
  assert.equal(full.status, 200);
  assert.equal(full.body.ok, false);
  assert.equal(full.body.category, 'auth');
  assert.doesNotMatch(JSON.stringify(full.body), /ephemeral-value|private-model-credential/);
  const started = await call('/api/service', { action: 'start' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal((await call('/api/diagnostics/bundle')).body.daemon.ready, true);
});

test('environment reuse requires the original catalog route and never copies the key to disk', async t => {
  const original = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'synthetic-environment-key';
  t.after(() => {
    if (original === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = original;
  });
  const { call, credentials } = await setup(t);
  const before = readFileSync(credentials, 'utf8');
  const configHash = (await call('/api/config')).body.hash;
  const secretRevision = (await call('/api/secrets')).body.revision;
  const model = { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' };
  const request = { model, useEnvironment: true, secretRevision, configHash, hash: configHash };
  const hits: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    hits.push(String(url));
    if (String(url).includes('127.0.0.1')) throw new TypeError('fetch failed');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer synthetic-environment-key');
    return Response.json({ error: { message: 'synthetic-environment-key' } }, { status: 403 });
  });
  const setupData = (await call('/api/setup/local-probes')).body;
  assert.equal(setupData.env.DEEPSEEK_API_KEY, true);
  assert.equal(setupData.keylessApiKeyEnv, LOCAL_NO_AUTH);
  assert.ok(setupData.probes.every((p: any) => !p.reachable && !p.models.length));
  assert.doesNotMatch(JSON.stringify(setupData), /synthetic-environment-key/);
  const wrong = { ...request, model: { ...model, baseUrl: 'http://127.0.0.1:1234/v1' } };
  for (const route of ['/api/test/model', '/api/onboarding/model']) assert.equal((await call(route, wrong)).status, 409);
  assert.equal(hits.length, 2);
  const check = await call('/api/test/model', request);
  assert.equal(check.status, 400);
  assert.equal(check.body.upstreamStatus, 403);
  assert.equal(check.body.category, 'auth');
  assert.doesNotMatch(JSON.stringify(check.body), /synthetic-environment-key/);
  assert.equal(hits.length, 3);
  assert.equal((await call('/api/onboarding/model', request)).status, 200);
  assert.equal(readFileSync(credentials, 'utf8'), before);
});

test('budget splits mixed calls on the same model at configured midnight, preserving fractional catalog equivalents', async t => {
  const { path, store } = await setup(t);
  const reader = new LifeReader(WebUi.paths(path).database);
  const config = loadConfig(path);
  const pricing = normalizePricing({ currency: 'USD', models: { 'openai/gpt-4.1': { input: 2 } } });
  const now = Date.parse('2026-12-30T00:30:00+08:00');
  const midnight = now - 1_800_000;
  const day = 86_400_000;
  let next = 0;
  const add = (at: number, id: string, plan = false) => {
    const callId = 'call' + ++next;
    store.db.prepare('INSERT INTO calls VALUES (?, ?, ?)').run(callId, at, 'run');
    const info = { callId, model: id, provider: 'openai', billingMode: plan ? 'subscription' : undefined, status: 'success',
      usage: { input: 500000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.00000023 } } };
    store.db.prepare('INSERT INTO trace(at,kind,data) VALUES (?, ?, ?)').run(at, 'model_request_finished', JSON.stringify(info));
  };
  for (const at of [midnight - 1, midnight - 2 * day, midnight - 8 * day]) add(at, 'gpt-4.1');
  assert.equal(reader.budget(config, pricing, now).projectedMonthlyCost, null);
  add(midnight - 3 * day, 'gpt-4.1');
  add(midnight, 'gpt-4.1');
  add(midnight + 1, 'gpt-4.1', true);
  add(midnight + 2, 'catalog-only', true);
  add(midnight + 3, 'unpriced-api');
  assert.deepEqual(reader.budget(config, pricing, now), {
    modelCallsToday: 4, modelCallsPerDayLimit: 10, remainingCalls: 6, currency: 'USD',
    apiCostToday: 1, subscriptionEquivalentToday: 1.00000023, unpricedCallsToday: 1,
    activeDays: 3, projectedMonthlyCost: 30, projectedMonthlySubscriptionEquivalent: 0,
  });
  assert.equal(reader.budget(config, normalizePricing({ currency: 'CNY', models: {} }), now).subscriptionEquivalentToday, null);
  assert.equal(reader.budget(config, normalizePricing({ currency: 'USD', models: {} }), now).subscriptionEquivalentToday, 0.00000046);
});

test('overview identifies the automatic memory rerank timeout and its fallback', async t => {
  const { call, store } = await setup(t);
  store.log('recall_error', { stage: 'rerank', message: 'The operation was aborted due to timeout' });
  const [issue] = (await call('/api/overview')).body.runtimeErrors;
  assert.match(issue.hint.zh, /记忆重排超时.*回退.*向量召回/);
  assert.match(issue.hint.en, /memory reranking timed out.*vector recall/i);
  assert.equal(issue.stage, 'rerank');
  assert.equal(issue.safeDetail, 'The operation was aborted due to timeout');
});

test('overview distinguishes recall steps, only claims known fallbacks and never echoes arbitrary stages', async t => {
  const { call, store } = await setup(t);
  for (const [stage, label] of Object.entries({
    rerank: '自动记忆重排', search_rerank: '记忆搜索重排', search: '记忆语义搜索', describe: '记忆描述补全',
    message: '消息向量化', memory: '记忆向量化', historical: '历史记忆索引', gallery: '画廊索引',
  })) {
    store.log('recall_error', { stage, latencyMs: 3521, message: 'TimeoutError' });
    const [issue] = (await call('/api/overview')).body.runtimeErrors;
    assert.equal(issue.stage, stage);
    assert.ok(issue.hint.zh.startsWith(label + '超时'), issue.hint.zh);
    assert.equal(issue.latencyMs, 3521);
    if (stage === 'search_rerank') assert.match(issue.hint.zh, /原排序/);
    else if (stage === 'search') assert.match(issue.hint.zh, /关键词/);
    else if (stage !== 'rerank') assert.doesNotMatch(issue.hint.zh, /回退|原排序/);
  }
  store.log('recall_error', { stage: 'rerank', message: 'The rerank request failed: HTTP 503.' });
  const [failed] = (await call('/api/overview')).body.runtimeErrors;
  assert.match(failed.hint.zh, /自动记忆重排.*503.*向量召回/);
  assert.doesNotMatch(failed.hint.zh, /超时/);
  store.log('recall_error', { stage: 'private-stage', message: 'fetch failed', latencyMs: 'private-value' });
  const [other] = (await call('/api/overview')).body.runtimeErrors;
  assert.match(other.hint.zh, /记忆召回/);
  assert.doesNotMatch(JSON.stringify(other), /private-|向量召回/);
});

test('overview clears only the recovered step and preserves other errors through a burst of timeouts', async t => {
  const { call, store } = await setup(t);
  const stages = async () => (await call('/api/overview')).body.runtimeErrors.map((issue: any) => issue.stage);
  const fail = (stage: string) => store.log('recall_error', { stage, message: 'TimeoutError' });
  fail('describe');
  fail('search_rerank');
  for (let i = 0; i < 8; i++) fail('rerank');
  store.log('memory_recalled', { how: 'spontaneous' });
  assert.deepEqual(await stages(), ['rerank', 'search_rerank', 'describe']);
  store.log('recall_reranked', { candidates: 4, selected: 0, latencyMs: 500 });
  assert.deepEqual(await stages(), ['search_rerank', 'describe']);
  fail('rerank');
  store.log('search_reranked', { candidates: 2, firstChanged: false, latencyMs: 100 });
  assert.deepEqual(await stages(), ['rerank', 'describe']);
  store.log('recall_reranked', { candidates: 4, selected: 1, latencyMs: 300 });
  assert.deepEqual(await stages(), ['describe']);
  const history = (await call('/api/diagnostics/bundle')).body.recentErrors;
  assert.equal(history.length, 5);
  assert.doesNotMatch(JSON.stringify(history), /stage|latencyMs|TimeoutError/);
});

test('overview names the affected operation even when the underlying errors match', async t => {
  const { call, store } = await setup(t);
  for (const kind of ['thought_error', 'review_stopped', 'consolidation_stopped', 'runtime_error']) {
    store.log(kind, { message: 'The operation was aborted due to timeout' });
  }
  const errors = (await call('/api/overview')).body.runtimeErrors;
  assert.deepEqual(errors.map((issue: any) => issue.hint.zh),
    ['运行时操作超时。', '上下文压缩超时。', '记忆复盘超时。', '主模型请求超时。']);
  assert.match(errors[1].hint.en, /Context compaction timed out/);
  store.log('review_stopped', { message: 'HTTP 401 ' + secret });
  const [auth] = (await call('/api/overview')).body.runtimeErrors;
  assert.match(auth.hint.zh, /记忆复盘.*401/);
  assert.doesNotMatch(JSON.stringify(auth), /private-model/);
  store.log('chatgpt_unavailable', { billingMode: 'subscription' });
  assert.match((await call('/api/overview')).body.runtimeErrors[0].hint.zh, /ChatGPT 订阅.*不可用/);
});

test('overview keeps independent operations separate when a summary or a review finishes', async t => {
  const { call, store } = await setup(t);
  const targets = async () => (await call('/api/overview')).body.runtimeErrors.map((issue: any) => issue.target);
  store.log('review_stopped', { message: 'HTTP 503' });
  store.log('consolidation_stopped', { message: 'HTTP 503' });
  store.log('context_summary_completed', { owner: 'main', stopReason: 'error' });
  store.log('context_compacted', { owner: 'review' });
  store.log('context_compacted', { owner: 'main', setAside: 'No summary' });
  store.log('review_finished', { calls: 2 });
  assert.deepEqual(await targets(), ['compaction']);
  store.log('context_compacted', { owner: 'main' });
  assert.deepEqual(await targets(), []);
});

test('operator diagnostics export only selected IDs and categories, without service messages or identity data', async t => {
  const { call, store, path } = await setup(t);
  for (const route of ['/api/diagnostics/bundle', '/api/setup/local-probes']) assert.equal((await call(route, undefined, false)).status, 401);
  store.log('thought_error', { message: 'HTTP 401 ' + secret + ' ' + token + ' alice@example.com chat content Private Name' });
  store.log('review_stopped', { reason: 'task_cancelled', message: 'cancelled' });
  const overview = (await call('/api/overview')).body;
  assert.equal(overview.budget.modelCallsPerDayLimit, 10);
  assert.equal(overview.runtimeErrors.length, 1);
  assert.equal(overview.runtimeErrors[0].errorCategory, 'auth');
  assert.doesNotMatch(overview.runtimeErrors[0].rawDetail, /private-model|private-management|alice@example/);
  const diagnostic = await call('/api/diagnostics/bundle');
  assert.equal(diagnostic.status, 200);
  assert.equal(diagnostic.body.configValid, true);
  assert.equal(diagnostic.body.nodeVersion, process.version);
  assert.deepEqual(diagnostic.body.model, { provider: 'openai', id: 'gpt-4.1' });
  assert.ok(diagnostic.body.enabledAppIds.includes('gallery'));
  assert.ok(!diagnostic.body.enabledAppIds.includes('drawing'));
  assert.equal(diagnostic.body.daemon.running, false);
  assert.equal(diagnostic.body.recentErrors[0].errorCategory, 'auth');
  assert.doesNotMatch(JSON.stringify(diagnostic.body), /private|alice|content|persona|chat|credentials|\.sqlite|\.json|rawDetail/i);
  writeFileSync(path, '{ invalid JSON containing private details');
  const invalid = (await call('/api/diagnostics/bundle')).body;
  assert.equal(invalid.configValid, false);
  assert.equal(invalid.model, null);
  assert.doesNotMatch(JSON.stringify(invalid), /private|alice/i);
});

test('home paths, query values, authorization and nested chat payloads stay out of details, logs and the bundle', async t => {
  const { call, store, path } = await setup(t);
  const marker = 'DO_NOT_SHARE';
  const message = [
    'HTTP 503 /home/DO_NOT_SHARE/config.json',
    '/models?context=DO_NOT_SHARE',
    'Authorization: Bearer DO_NOT_SHARE',
    'HTTP 401 {"error":{"message":"DO_NOT_SHARE","request":{"messages":[{"content":"DO_NOT_SHARE"}]}}}',
  ].join('\n');
  writeFileSync(WebUi.paths(path).log, message);
  store.log('runtime_error', { message, body: { messages: [{ content: marker }] } });
  const error = (await call('/api/overview')).body.runtimeErrors[0];
  assert.equal(error.errorCategory, 'server_error');
  assert.ok(error.safeDetail.includes('HTTP 503'));
  assert.ok(!JSON.stringify(error).includes(marker));
  for (const route of ['/api/logs', '/api/diagnostics/bundle']) {
    const result = await call(route);
    assert.equal(result.status, 200);
    assert.doesNotMatch(JSON.stringify(result.body), /DO_NOT_SHARE|manifest|files|backupDir|snapshotDir|databaseBytes/);
  }
});

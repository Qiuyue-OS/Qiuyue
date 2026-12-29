import { evalModel } from '../src/eval.js';
import { probeModel } from '../src/probe.js';
import { inspectHealth } from '../src/health.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeContext } from '@earendil-works/pi-ai';
import { config, event, fixture } from './helpers.js';
import { runCli } from '../src/cli.js';
import { Credentials, createRedactionSecretSource, redactKnownValues } from '../src/credentials.js';
import { ACCOUNT, CHATGPT, RESOURCE, oauthStatus, readOAuth, updateOAuth, withFileLock } from '../src/oauth-store.js';
import { OpenAILogins, resolveAccessToken } from '../src/oauth-openai.js';
import { createModelBackend, modelReadiness } from '../src/model.js';
import { PiBrain } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { readModelUsage } from '../src/store/queries.js';
import { WebUi } from '../src/webui/server.js';
import { LifeReader } from '../src/webui/reader.js';
import { remoteModelEntries, testModel } from '../src/webui/providers.js';
import { EmbeddingClient } from '../src/embedding.js';
import { ImageClient } from '../src/apps/drawing/index.js';

const model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: CHATGPT };
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const client = 'oaiapp_123456789abcdefgh';
const realFetch = globalThis.fetch;
function callback(start: { authUrl: string; redirectUri: string }, first = true) {
  const state = new URL(start.authUrl).searchParams.get('state');
  return start.redirectUri + '?state=' + state + '&code=secret-code' + (first ? '&client_id=' + client : '');
}

async function mock(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-login-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ credentialsFile: 'private/custom.json', model }));
  const credentials = new Credentials({ file: join(dir, 'private/custom.json') }, {});
  const file = credentials.get.oauthFile!;
  const grants: URLSearchParams[] = [];
  const requests: { path: string; key?: string; body: string }[] = [];
  const state = { scope, invalid: false, rejected: 0, quota: '', retry: '', earliest: 0 };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/accounts/oauth/token') {
      grants.push(new URLSearchParams(body));
      if (state.invalid) { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
      const claims = { email: 'user@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } };
      return res.end(JSON.stringify({
        access_token: 'private-access-' + grants.length, refresh_token: 'private-refresh-' + grants.length,
        ...(grants.at(-1)?.get('grant_type') === 'authorization_code' ? { id_token: 'a.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.c' } : {}),
        scope: state.scope, expires_in: 3600, earliest_refresh_at: state.earliest,
      }));
    }
    requests.push({ path: req.url!, key: req.headers.authorization, body });
    if (state.rejected > 0) { state.rejected--; res.statusCode = 401; return res.end('{"error":{"message":"expired"}}'); }
    if (state.quota) {
      res.statusCode = 429;
      if (state.retry) res.setHeader('retry-after', state.retry);
      return res.end(JSON.stringify({ error: { code: state.quota, message: 'limit' } }));
    }
    if (req.url === '/v1/models') return res.end('{"data":[{"id":"gpt-4.1"}]}');
    if (req.url === '/v1/embeddings') return res.end('{"data":[{"embedding":[1,2]}]}');
    if (req.url === '/v1/images/generations') return res.end('{"data":[{"b64_json":"b2s="}]}');
    const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
    const events = [
      { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'OK' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { status: 'completed', id: 'resp_1', output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 10 } } } },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  t.mock.method(globalThis, 'fetch', (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    assert.ok(['https://auth.openai.com', 'https://api.openai.com'].includes(url.origin));
    return realFetch(base + url.pathname, init);
  });
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessions = new OpenAILogins();
  const login = async () => {
    const start = await sessions.start(file, 1455);
    return sessions.complete(file, callback(start), start.sessionId);
  };
  return { dir, configPath, file, credentials, sessions, grants, requests, login, state, base };
}

test('PKCE registration, single-use state, reauthorization, redaction and CLI status/logout', async t => {
  const { credentials, file, sessions, grants, configPath } = await mock(t);
  const cfg = config();
  const source = createRedactionSecretSource(() => cfg, credentials.paths, credentials);
  const start = await sessions.start(file, 1455);
  const auth = new URL(start.authUrl);
  assert.equal(auth.origin + auth.pathname, 'https://auth.openai.com/api/accounts/authorize');
  const params = auth.searchParams;
  assert.equal(params.get('client_id'), 'dynamic_agent_client');
  assert.equal(params.get('agent_name_hint'), 'Qiuyue OS');
  assert.match(params.get('ext_agent_host_id')!, /^urn:uuid:/);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('scope'), scope);
  await assert.rejects(sessions.complete(file, callback(start).replace('state=', 'state=x')), /state/);
  await assert.rejects(sessions.complete(file, callback(start), 'wrong'), /state/);
  await assert.rejects(sessions.complete(file, callback(start).replace('127.0.0.1', 'localhost')), /state/);
  const status = await sessions.complete(file, callback(start), start.sessionId);
  assert.equal(status.accountLabel, 'user@example.com');
  assert.equal(status.plan, 'plus');
  assert.equal(grants[0]?.get('client_id'), client);
  assert.equal(grants[0]?.get('resource'), RESOURCE);
  assert.equal(grants[0]?.get('redirect_uri'), start.redirectUri);
  assert.equal(createHash('sha256').update(grants[0]!.get('code_verifier')!).digest('base64url'), params.get('code_challenge'));
  await assert.rejects(sessions.complete(file, callback(start)), /state/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(file, '..')).mode & 0o777, 0o700);
  }
  assert.ok(!existsSync(credentials.paths.file));
  assert.equal(redactKnownValues('private-access-1 private-refresh-1', source()), '<REDACTED> <REDACTED>');
  const next = await sessions.start(file, 2345, '/auth/callback');
  const reused = new URL(next.authUrl).searchParams;
  assert.equal(reused.get('client_id'), client);
  assert.equal(reused.get('ext_agent_host_id'), params.get('ext_agent_host_id'));
  assert.ok(!reused.has('agent_name_hint'));
  assert.equal(next.redirectUri, 'http://127.0.0.1:2345/auth/openai/callback');
  await sessions.complete(file, callback(next, false));
  assert.equal(grants[1]?.get('client_id'), client);
  assert.equal(redactKnownValues('private-access-1 private-refresh-2', source()), '<REDACTED> <REDACTED>');
  const log: string[] = [];
  for (const action of ['status', 'logout']) await runCli(['auth', 'openai', action, '--config', configPath], { log: s => log.push(s) });
  assert.equal(JSON.parse(log[0]!).billingMode, 'subscription');
  assert.equal(JSON.parse(log[1]!).status, 'signed_out');
  assert.doesNotMatch(log.join('') + readFileSync(file, 'utf8'), /private-access|private-refresh|secret-code/);
});

test('missing direct grant is rejected, earliest refresh respected and invalid_grant is terminal', async t => {
  const { file, login, state, grants } = await mock(t);
  state.scope = 'openid';
  await assert.rejects(login(), /chatgpt.tokens.use.direct/);
  assert.equal(oauthStatus(file).status, 'signed_out');
  state.scope = scope;
  state.earliest = Math.floor(Date.now() / 1000) + 60;
  await login();
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.expiresAt = Date.now() + 90_000; });
  assert.equal(oauthStatus(file).earliestRefreshAt, state.earliest * 1000);
  assert.equal(await resolveAccessToken(file), 'private-access-2');
  state.invalid = true;
  await assert.rejects(resolveAccessToken(file, { force: true }), /Sign in again/);
  await assert.rejects(resolveAccessToken(file), /Sign in again/);
  assert.equal(grants.length, 3);
  assert.equal(oauthStatus(file).status, 'reauth_required');
});

test('live locks survive wall clock jumps, dead PID recovery and concurrent processes rotate only once', async t => {
  const { file, login, grants, base } = await mock(t);
  await login();
  const lock = file + '.lock';
  const live = JSON.stringify({ pid: process.pid, startedAt: Date.now() - 31_000, nonce: randomUUID() });
  writeFileSync(lock, live);
  let entered = false;
  const waiting = withFileLock(lock, () => { entered = true; });
  await new Promise(resolve => setTimeout(resolve, 175));
  assert.equal(entered, false);
  assert.equal(readFileSync(lock, 'utf8'), live);
  rmSync(lock);
  await waiting;
  assert.equal(entered, true);
  writeFileSync(lock, JSON.stringify({ pid: 2147483647, startedAt: Date.now(), nonce: randomUUID() }));
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.expiresAt = Date.now(); });
  const script = `
    import { resolveAccessToken } from './src/oauth-openai.ts';
    const request = fetch;
    globalThis.fetch = (url, init) => request(process.argv[2] + new URL(url).pathname, init);
    console.log(await resolveAccessToken(process.argv[1]));
  `;
  writeFileSync(lock, JSON.stringify({ pid: 2147483647, startedAt: Date.now(), nonce: randomUUID() }));
  const workers = Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, file, base]));
  const results = await Promise.all(workers);
  assert.deepEqual(results.map(r => r.stdout.trim()), Array(3).fill('private-access-2'));
  assert.equal(grants.length, 2);
  assert.equal(grants[1]!.get('refresh_token'), 'private-refresh-1');
  assert.equal(grants[1]!.get('client_id'), client);
  assert.equal(grants[1]!.has('agent_name_hint'), false);
  assert.equal(readOAuth(file).accounts[ACCOUNT]!.refreshToken, 'private-refresh-2');
});

test('OpenAI Responses strips unsupported settings, retries 401 once and preserves catalog costs', async t => {
  const { file, credentials, login, grants, requests, state } = await mock(t);
  const backend = createModelBackend(model, credentials.get);
  assert.equal(backend.model.provider, 'openai');
  assert.equal(backend.model.baseUrl, RESOURCE);
  assert.equal(backend.model.api, 'openai-responses');
  assert.ok(backend.model.cost.input > 0);
  assert.throws(() => createModelBackend({ ...model, baseUrl: 'https://example.invalid/v1' }, credentials.get), /ChatGPT/);
  await login();
  state.rejected = 1;
  const reply = await backend.stream(backend.model, normalizeContext({ messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] }), {
    maxTokens: 123, cacheRetention: 'long', sessionId: 'example', temperature: 0.5,
  }).result();
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.ok(reply.usage.cost.total > 0);
  assert.deepEqual(requests.map(r => r.key), ['Bearer private-access-1', 'Bearer private-access-2']);
  assert.equal(requests[0]?.path, '/v1/responses');
  assert.doesNotMatch(requests[0]!.body, /max_output_tokens|temperature|prompt_cache_retention|prompt_cache_options/);
  const tested = await testModel(model, 10_000, credentials.get);
  assert.equal(tested.billingMode, 'subscription');
  assert.equal(tested.text, 'OK');
  assert.ok(tested.usage.cost.total > 0);
  state.rejected = 2;
  await assert.rejects(testModel(model, 10_000, credentials.get), /Sign in again/);
  assert.equal(grants.length, 3);
  assert.equal(requests.length, 5);
  assert.equal(oauthStatus(file).status, 'reauth_required');
});

test('PiBrain, health, analytics and quota cooldown use the same subscription', async t => {
  const { file, credentials, login, requests, state, dir } = await mock(t);
  await login();
  const db = join(dir, 'life.db');
  const { cfg, store, tools } = fixture(undefined, new Store(db));
  cfg.model = model;
  cfg.credentialsFile = credentials.paths.file;
  assert.deepEqual(modelReadiness(cfg, credentials.get).problems, []);
  const brain = new PiBrain(cfg, store, tools, undefined, undefined, undefined, credentials.get);
  const runtime = new LifeRuntime(cfg, store, brain);
  t.after(async () => { await runtime.stop(); store.close(); });
  event(store);
  await brain.run(store.claim(10)!);
  assert.equal(readModelUsage(store.db, Date.now()).groups[0]?.billingMode, 'subscription');
  assert.equal(inspectHealth(cfg, store).billingMode, 'subscription');
  assert.equal(new LifeReader(db).health(cfg).billingMode, 'subscription');
  const report = new LifeReader(db).modelUsage();
  assert.equal(report.modelGroups[0]?.billingMode, 'subscription');
  assert.equal(report.topRequests[0]?.billingMode, 'subscription');
  assert.ok(report.cost && report.cost.total > 0);
  state.quota = 'subscription_sharing_usage_limit_exceeded';
  state.retry = '1200';
  event(store, 'logout');
  runtime.start();
  await runtime.idle();
  const status = oauthStatus(file);
  assert.equal(status.status, 'ok');
  assert.equal(runtime.inspectTasks().retryAfter, status.quotaUntil);
  assert.ok(status.quotaUntil! > Date.now() + 1_190_000);
  assert.equal(requests.length, 2);
  assert.ok(store.logs().some(row => row.kind === 'chatgpt_quota_cooldown'));
  await runtime.tick();
  await runtime.idle();
  assert.equal(requests.length, 2);
});

test('discovery, embedding and drawing pin the same account to the OpenAI origin', async t => {
  const { credentials, login, requests, state, file } = await mock(t);
  await login();
  const profile = { id: 'test', name: 'openai', baseUrl: RESOURCE, api: 'openai-responses' as const, apiKeyEnv: CHATGPT };
  assert.deepEqual(await remoteModelEntries(profile, fetch, credentials.get), [{ id: model.id }]);
  const embedding = { ...config().embedding, baseUrl: RESOURCE, apiKeyEnv: CHATGPT };
  await new EmbeddingClient(embedding, fetch, credentials.get).embed(['test']);
  const drawing = new ImageClient({ baseUrl: RESOURCE, apiKeyEnv: CHATGPT, model: 'image', timeoutMs: 2000 }, fetch, credentials.get);
  await drawing.paint('test');
  assert.deepEqual(requests.map(r => r.key), Array(3).fill('Bearer private-access-1'));
  await assert.rejects(new EmbeddingClient({ ...embedding, baseUrl: 'https://example.invalid' }, fetch, credentials.get).embed(['test']), /OpenAI/);
  state.quota = 'subscription_sharing_workplace_individual_usage_limit_exceeded';
  await assert.rejects(testModel(model, 10_000, credentials.get), /chatgpt.com\/settings\/usage/);
  assert.ok(oauthStatus(file).quotaUntil! > Date.now() + 890_000);
});

test('a 401 followed by invalid_grant surfaces the operator action and stops further network requests', async t => {
  const { login, state, credentials, requests, grants } = await mock(t);
  await login();
  state.rejected = 1;
  state.invalid = true;
  for (let i = 0; i < 2; i++) await assert.rejects(testModel(model, 10_000, credentials.get), /Sign in again/);
  assert.equal(requests.length, 1);
  assert.equal(grants.length, 2);
});

test('OAuth sessions expire after ten minutes and cannot replace a different registration', async t => {
  const { sessions, file, login, grants } = await mock(t);
  const pending = await sessions.start(file, 1455);
  await login();
  await assert.rejects(sessions.complete(file, callback(pending)), /changed/);
  const next = await sessions.start(file, 1455);
  await assert.rejects(sessions.complete(file, callback(next).replace(client, 'oaiapp_other')), /client ID/);
  const later = await sessions.start(file, 1455);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(600_001);
  await assert.rejects(sessions.complete(file, callback(later)), /expired/);
  assert.equal(grants.length, 1);
});

test('headless CLI login accepts a real loopback redirect on the selected port', async t => {
  const { configPath, file } = await mock(t);
  const temp = createServer();
  temp.listen(0, '127.0.0.1');
  await once(temp, 'listening');
  const port = (temp.address() as { port: number }).port;
  await new Promise<void>(resolve => temp.close(() => resolve()));
  let response: Promise<Response> | undefined;
  const log = (line: string) => {
    if (!line.includes('https://auth.openai.com/')) return;
    const authUrl = line.split('\n')[1]!;
    const redirectUri = new URL(authUrl).searchParams.get('redirect_uri')!;
    assert.equal(redirectUri, 'http://127.0.0.1:' + port + '/auth/callback');
    response = realFetch(callback({ authUrl, redirectUri }));
  };
  await runCli(['auth', 'openai', 'login', '--no-browser', '--port', String(port), '--config', configPath], { log });
  assert.equal((await response)?.status, 200);
  assert.equal(oauthStatus(file).status, 'ok');
});

test('probe and eval resolve a new token without restarting and keep subscription metadata', async t => {
  const { login, file, credentials, requests } = await mock(t);
  await login();
  const probe = await probeModel(model, { credential: credentials.get, checkMidConvoTools: false });
  assert.equal(probe.billingMode, 'subscription');
  assert.equal(probe.checks.basic.status, 'pass');
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.expiresAt = Date.now(); });
  const cfg = config();
  cfg.model = model;
  const report = await evalModel({ config: cfg, credential: credentials.get, caseIds: ['silence_chorus'] });
  assert.equal(report.billingMode, 'subscription');
  assert.equal(requests[0]?.key, 'Bearer private-access-1');
  assert.equal(requests.at(-1)?.key, 'Bearer private-access-2');
});

test('only operators start WebUI login, callback and manual completion are single-use', async t => {
  const { configPath, grants } = await mock(t);
  const app = new WebUi(configPath, 'operator', WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  t.after(() => { app.close(); server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const url = base + '/api/oauth/openai/';
  const call = (path: string, body?: unknown) => realFetch(url + path, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer operator', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await realFetch(url + 'start', { method: 'POST' })).status, 401);
  const start = await (await call('start', {})).json();
  assert.equal(start.redirectUri, base + '/auth/openai/callback');
  assert.equal(start.supportsManualPaste, true);
  assert.equal((await realFetch(callback(start))).status, 200);
  assert.equal((await realFetch(callback(start))).status, 400);
  const next = await (await call('start', {})).json();
  const paste = { sessionId: next.sessionId, redirectUrl: callback(next, false) };
  assert.equal((await call('complete', paste)).status, 200);
  assert.equal((await call('complete', paste)).status, 400);
  assert.equal(grants.length, 2);
  const status = await (await call('status')).text();
  assert.doesNotMatch(status, /private-|accessToken|refreshToken|secret-code/);
  assert.equal(JSON.parse(status).billingMode, 'subscription');
  assert.equal((await (await call('logout', {})).json()).status, 'signed_out');
});

test('unknown lock contents, loose permissions and reserved API key writes fail closed', async t => {
  const { file, credentials, login, sessions } = await mock(t);
  await login();
  const lock = file + '.lock';
  const unknown = JSON.stringify({ version: 1, credentials: {}, changes: [] });
  writeFileSync(lock, unknown);
  await assert.rejects(sessions.start(file, 1455), /lock file/);
  assert.equal(readFileSync(lock, 'utf8'), unknown);
  assert.throws(() => credentials.set(CHATGPT, 'ordinary', credentials.revision), /reserved/);
  if (process.platform !== 'win32') {
    const { chmodSync } = await import('node:fs');
    chmodSync(file, 0o644);
    assert.throws(() => readOAuth(file), /private/);
  }
});

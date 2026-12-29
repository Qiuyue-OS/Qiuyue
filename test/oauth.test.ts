import { createBackup } from '../src/backup.js';
import { handleControl } from '../src/control.js';
import { evalModel } from '../src/eval.js';
import { probeModel } from '../src/probe.js';
import { inspectHealth } from '../src/health.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { createHash, randomUUID, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeContext } from '@earendil-works/pi-ai';
import { config, event, fixture, deferred } from './helpers.js';
import { runCli } from '../src/cli.js';
import { Credentials, createRedactionSecretSource, redactKnownValues } from '../src/credentials.js';
import { ACCOUNT, CHATGPT, RESOURCE, logout, oauthStatus, readOAuth, updateOAuth, withFileLock } from '../src/oauth-store.js';
import { OpenAILogins, resolveAccessToken, captureSubscription, assertSubscription, subscriptionFetch } from '../src/oauth-openai.js';
import { createModelBackend, modelReadiness } from '../src/model.js';
import { PiBrain } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { readModelUsage } from '../src/store/queries.js';
import { WebUi } from '../src/webui/server.js';
import { LifeReader } from '../src/webui/reader.js';
import { remoteModelList, testModel } from '../src/webui/providers.js';
import { EmbeddingClient } from '../src/embedding.js';
import { ImageClient } from '../src/apps/drawing/index.js';

const model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: CHATGPT };
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const client = 'oaiapp_123456789abcdefgh';
const realFetch = globalThis.fetch;
const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
const nonces = new Map<string, string>();
function callback(start: { authUrl: string; redirectUri: string }, first = true) {
  const state = new URL(start.authUrl).searchParams.get('state');
  const code = 'secret-code-' + randomUUID();
  nonces.set(code, new URL(start.authUrl).searchParams.get('nonce')!);
  return start.redirectUri + '?state=' + state + '&code=' + code + (first ? '&client_id=' + client : '');
}

async function mock(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-login-'));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ credentialsFile: 'private/custom.json', model }));
  const credentials = new Credentials({ file: join(dir, 'private/custom.json') }, {});
  const file = credentials.get.oauthFile!;
  const grants: URLSearchParams[] = [];
  const requests: { path: string; key?: string; body: string }[] = [];
  const revoked: URLSearchParams[] = [];
  const state = {
    beforeJwks: async () => {}, jwksDown: false, bodyLost: false, scope, invalid: false, rejected: 0, quota: '', retry: '', earliest: 0,
    claims: {} as Record<string, unknown>, badSignature: false, badIssuer: false, revocationStatus: 200,
    errorCode: '', errorStatus: 400, refreshIdentity: false, echo: '', omitTokens: false, badClient: false,
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/openid-configuration') {
      const issuer = 'https://auth.openai.com';
      return res.end(JSON.stringify({ issuer: state.badIssuer ? 'https://example.invalid' : issuer, jwks_uri: issuer + '/jwks', revocation_endpoint: issuer + '/revoke' }));
    }
    if (req.url === '/jwks') await state.beforeJwks();
    if (req.url === '/jwks' && state.jwksDown) { res.statusCode = 503; return res.end('private-error'); }
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [{ ...signing.publicKey.export({ format: 'jwk' }), alg: 'RS256', kid: 'test' }] }));
    if (req.url === '/revoke') {
      revoked.push(new URLSearchParams(body));
      res.statusCode = state.revocationStatus;
      return res.end();
    }
    if (req.url === '/api/accounts/oauth/token') {
      grants.push(new URLSearchParams(body));
      if (state.invalid) { res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
      if (state.errorCode) {
        res.statusCode = state.errorStatus;
        return res.end(JSON.stringify({ error: { code: state.errorCode, message: body } }));
      }
      const fields = grants.at(-1)!;
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: 'https://auth.openai.com', sub: 'one', aud: fields.get('client_id')!, iat: now, exp: now + 3600,
        nonce: nonces.get(fields.get('code')!), email: 'user@example.com',
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' }, ...state.claims,
      };
      const token = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(signing.privateKey);
      return res.end(JSON.stringify({
        ...(!state.omitTokens && { access_token: 'private-access-' + grants.length, refresh_token: 'private-refresh-' + grants.length }),
        ...(state.badClient && { client_id: 'oaiapp_other' }), token_type: 'Bearer',
        ...(fields.get('grant_type') === 'authorization_code' || state.refreshIdentity ? { id_token: state.badSignature ? token + 'x' : token } : {}),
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
    if (req.url === '/v1/models') return res.end('{"models":[{"slug":"gpt-4.1","visibility":"list","display_name":"Example"}]}');
    if (state.echo) {
      const error = { message: req.headers.authorization, code: 'subscription_sharing_unsupported_capability', param: 'tools' };
      if (state.echo === 'http') { res.statusCode = 400; return res.end(JSON.stringify({ error })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end('event: response.failed\r\ndata: ' + JSON.stringify({ type: 'response.failed', response: { error } }) + '\r\n\r\n');
    }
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
    if (state.bodyLost && url.pathname.endsWith('/token')) {
      grants.push(new URLSearchParams(String(init.body)));
      return Promise.resolve(new Response(new ReadableStream({ start(c) { c.error(new Error('private-error')); } })));
    }
    if (state.errorCode === 'network') throw new Error('private-refresh-1');
    assert.equal(init.redirect, 'error');
    return realFetch(base + url.pathname, init);
  });
  cleanup.defer(async () => { server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const sessions = new OpenAILogins();
  const login = async () => {
    const start = await sessions.start(file, 1455);
    return sessions.complete(file, callback(start), start.sessionId);
  };
  return { dir, configPath, file, credentials, sessions, grants, requests, login, state, base, revoked, cleanup };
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

test('identity-only login is retained, earliest refresh respected and invalid_grant is terminal', async t => {
  const { file, login, state, grants } = await mock(t);
  state.scope = 'openid';
  state.omitTokens = true;
  assert.equal((await login()).status, 'plan_disabled');
  await assert.rejects(resolveAccessToken(file), /reconsent/);
  state.omitTokens = false;
  state.scope = scope;
  state.earliest = Math.floor(Date.now() / 1000) + 60;
  await login();
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.expiresAt = Date.now() + 90_000; });
  assert.equal(oauthStatus(file).earliestRefreshAt, state.earliest * 1000);
  assert.equal(await resolveAccessToken(file), 'private-access-2');
  await assert.rejects(resolveAccessToken(file, { force: true }), /not available/);
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.expiresAt = Date.now() - 1; });
  await assert.rejects(resolveAccessToken(file), /expired/);
  assert.equal(grants.length, 2);
  await updateOAuth(file, doc => { delete doc.accounts[ACCOUNT]!.earliestRefreshAt; });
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
  await assert.rejects(testModel(model, 10_000, credentials.get), /HTTP 401/);
  assert.equal(grants.length, 3);
  assert.equal(requests.length, 5);
  assert.equal(oauthStatus(file).status, 'ok');
  assert.equal(readOAuth(file).accounts[ACCOUNT]?.accessToken, 'private-access-3');
  // Only a failed refresh confirming unusable credentials requires another sign-in.
  state.invalid = true;
  state.rejected = 1;
  await assert.rejects(testModel(model, 10_000, credentials.get), /Sign in again/);
  assert.equal(grants.length, 4);
  assert.equal(requests.length, 6);
  assert.equal(oauthStatus(file).status, 'reauth_required');
});

test('PiBrain, health, analytics and quota cooldown use the same subscription', async t => {
  const { file, credentials, login, requests, state, dir, cleanup } = await mock(t);
  await login();
  const db = join(dir, 'life.db');
  const { cfg, store, tools } = fixture(undefined, new Store(db));
  cfg.model = model;
  cfg.credentialsFile = credentials.paths.file;
  assert.deepEqual(modelReadiness(cfg, credentials.get).problems, []);
  const brain = new PiBrain(cfg, store, tools, undefined, undefined, undefined, credentials.get);
  const runtime = new LifeRuntime(cfg, store, brain);
  cleanup.defer(() => store.close());
  cleanup.defer(() => runtime.stop());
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

test('direct subscription allows the model catalog but rejects embedding and drawing', async t => {
  const { credentials, login, requests, state, file } = await mock(t);
  await login();
  const catalog = await subscriptionFetch(credentials.get)(RESOURCE + '/models');
  assert.equal((await catalog.json()).models[0].slug, model.id);
  const listing = await remoteModelList({
    name: 'openai', id: 'test', api: 'openai-responses', baseUrl: RESOURCE, apiKeyEnv: CHATGPT,
  }, fetch, credentials.get);
  assert.deepEqual(listing, { billingMode: 'subscription', models: [model.id], modelEntries: [{ slug: model.id, display_name: 'Example' }] });
  assert.deepEqual(requests.map(r => r.path), ['/v1/models', '/v1/models']);
  const embedding = { ...config().embedding, baseUrl: RESOURCE, apiKeyEnv: CHATGPT };
  await assert.rejects(new EmbeddingClient(embedding, fetch, credentials.get).embed(['test']));
  const drawing = new ImageClient({ baseUrl: RESOURCE, apiKeyEnv: CHATGPT, model: 'image', timeoutMs: 2000 }, fetch, credentials.get);
  await assert.rejects(drawing.paint('test'));
  assert.deepEqual(requests.map(r => r.key), ['Bearer private-access-1', 'Bearer private-access-1']);
  await assert.rejects(new EmbeddingClient({ ...embedding, baseUrl: 'https://example.invalid' }, fetch, credentials.get).embed(['test']));
  state.quota = 'subscription_sharing_workplace_individual_usage_limit_exceeded';
  await assert.rejects(testModel(model, 10_000, credentials.get), /chatgpt.com\/settings\/usage/);
  assert.equal(oauthStatus(file).quotaUntil, undefined);
  assert.ok(oauthStatus(file).backoffUntil! > Date.now() + 890_000);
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
  const { configPath, grants, cleanup } = await mock(t);
  const app = new WebUi(configPath, 'operator', WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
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
    chmodSync(file, 0o644);
    assert.throws(() => readOAuth(file), /private/);
  }
});

test('invalid discovery, signature or claims cannot change the selected identity or generation', async t => {
  const { login, state, file } = await mock(t);
  await login();
  const prior = readFileSync(file, 'utf8');
  for (const claims of [
    { iss: 'https://example.invalid' }, { aud: 'other' }, { aud: [client, 'untrusted'] }, { azp: 'another' },
    { exp: 1 }, { iat: undefined }, { nonce: 'another' }, { nonce: undefined }, { sub: '' }, { sub: 'two' },
  ]) {
    state.claims = claims;
    await assert.rejects(login(), /verification|identity/);
    assert.ok(readFileSync(file, 'utf8') === prior);
  }
  state.claims = {};
  for (const field of ['badIssuer', 'badSignature', 'badClient'] as const) {
    state[field] = true;
    await assert.rejects(login(), /verification|Invalid ChatGPT/);
    assert.ok(readFileSync(file, 'utf8') === prior);
    state[field] = false;
  }
});

test('invalid code retains issued registration for a fresh attempt, cancellation never exchanges', async t => {
  const { file, state, sessions, grants } = await mock(t);
  for (const variant of ['cancel', 'dynamic', 'missing', 'duplicate']) {
    const attempt = await sessions.start(file, 1899);
    const url = callback(attempt, variant !== 'missing');
    const input = variant === 'cancel' ? url + '&error=access_denied'
      : variant === 'duplicate' ? url + '&client_id=' + client : url.replace(client, 'dynamic_agent_client');
    await assert.rejects(sessions.complete(file, input));
    await assert.rejects(sessions.complete(file, url));
  }
  assert.equal(grants.length, 0);
  state.invalid = true;
  const start = await sessions.start(file, 1899, '/auth/callback');
  await assert.rejects(sessions.complete(file, callback(start)), /code expired/);
  assert.equal(oauthStatus(file).registrationPending, true);
  assert.equal(oauthStatus(file).status, 'signed_out');
  state.invalid = false;
  const retry = await sessions.start(file, 1900);
  assert.equal(retry.redirectUri, 'http://127.0.0.1:1900/auth/callback');
  const params = new URL(retry.authUrl).searchParams;
  assert.equal(params.get('client_id'), client);
  for (const key of ['state', 'nonce', 'code_challenge']) assert.notEqual(params.get(key), new URL(start.authUrl).searchParams.get(key));
  assert.equal((await sessions.complete(file, callback(retry, false))).status, 'ok');
});

test('separate registrations can share a display email and be selected without overwriting another account', async t => {
  const { sessions, login, state, file, grants, credentials, revoked, configPath } = await mock(t);
  const one = await login();
  const bound = captureSubscription(credentials.get);
  const add = await sessions.start(file, 1455, '/auth/callback', { addAccount: true });
  assert.equal(new URL(add.authUrl).searchParams.get('client_id'), 'dynamic_agent_client');
  state.claims = { sub: 'two' };
  const two = await sessions.complete(file, callback(add).replace(client, 'oaiapp_new'));
  assert.equal(two.accounts.length, 2);
  assert.equal(two.accountLabel, one.accountLabel);
  assert.notEqual(two.accountId, one.accountId);
  assert.throws(() => assertSubscription(credentials.get, bound));
  const back = await sessions.start(file, 1455, '/auth/callback', { accountId: one.accountId });
  assert.equal(new URL(back.authUrl).searchParams.get('client_id'), client);
  assert.equal(new URL(back.redirectUri).pathname, '/auth/openai/callback');
  await assert.rejects(sessions.complete(file, callback(back, false)), /identity/);
  assert.equal(oauthStatus(file).accountId, two.accountId);
  state.claims = { sub: 'one' };
  const correct = await sessions.start(file, 1455, undefined, { accountId: one.accountId });
  await sessions.complete(file, callback(correct, false));
  assert.equal(oauthStatus(file).accountId, one.accountId);
  assert.equal(grants.at(-1)!.get('client_id'), client);
  assert.ok(readOAuth(file).saved[0]!.accessToken === 'private-access-2');
  const primary = captureSubscription(credentials.get);
  const waiting = await sessions.start(file, 1455, undefined, { accountId: two.accountId });
  await assert.rejects(logout(file, 'missing'));
  await runCli(['auth', 'openai', 'logout', '--config', configPath, '--account', two.accountId!], { log: () => {} });
  assert.equal(revoked[0]?.get('token'), 'private-refresh-2');
  assert.equal(revoked[0]?.get('client_id'), 'oaiapp_new');
  assertSubscription(credentials.get, primary);
  assert.equal(readOAuth(file).saved[0]!.status, 'signed_out');
  await assert.rejects(sessions.complete(file, callback(waiting, false)), /changed/);
});

test('downgrade on refresh and reauthorization blocks use until explicit plan consent', async t => {
  const { sessions, login, state, file, credentials, requests } = await mock(t);
  await login();
  state.scope = 'openid profile';
  const disabled = await login();
  assert.equal(disabled.planEnabled, false);
  assert.equal(disabled.status, 'plan_disabled');
  const cfg = config();
  cfg.model = model;
  assert.ok(modelReadiness(cfg, credentials.get).problems.some(item => item.includes('--reconsent')));
  const consent = await sessions.start(file, 1655, undefined, { reconsent: true });
  assert.equal(new URL(consent.authUrl).searchParams.get('prompt'), 'consent');
  assert.equal(new URL(consent.authUrl).searchParams.get('scope'), scope);
  state.scope = scope;
  await sessions.complete(file, callback(consent, false));
  state.scope = 'openid';
  await assert.rejects(resolveAccessToken(file, { force: true }));
  assert.equal(oauthStatus(file).status, 'plan_disabled');
  assert.ok(!readFileSync(file, 'utf8').includes('private-refresh-3'));
  assert.equal((await subscriptionFetch(credentials.get)(RESOURCE + '/models')).status, 401);
  await assert.rejects(testModel(model, 5000, credentials.get), /reconsent/);
  assert.equal(requests.length, 0);
});

test('terminal refresh codes erase tokens, infrastructure failures and invalid_client do not', async t => {
  const { login, state, grants, file } = await mock(t);
  await login();
  const before = readFileSync(file, 'utf8');
  state.errorCode = 'network';
  await assert.rejects(resolveAccessToken(file, { force: true }), /service unavailable/);
  assert.ok(readFileSync(file, 'utf8') === before);
  state.errorCode = 'invalid_client';
  state.errorStatus = 401;
  await assert.rejects(resolveAccessToken(file, { force: true }), /client configuration/);
  state.errorStatus = 503;
  state.errorCode = 'invalid_grant';
  await assert.rejects(resolveAccessToken(file, { force: true }), /503/);
  assert.ok(readFileSync(file, 'utf8') === before);
  state.errorStatus = 400;
  for (const code of ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
    'refresh_token_invalidated', 'refresh_token_reused']) {
    state.errorCode = '';
    await login();
    const n = grants.length;
    state.errorCode = code;
    await assert.rejects(resolveAccessToken(file, { force: true }), /Sign in again/);
    await assert.rejects(resolveAccessToken(file), /Sign in again/);
    assert.equal(grants.length, n + 1);
    assert.equal(oauthStatus(file).status, 'reauth_required');
    assert.ok(!/private-(access|refresh)/.test(readFileSync(file, 'utf8')));
  }
});

test('logout revokes latest token, preserves the mapping, reports an unconfirmed remote outcome', async t => {
  const { login, state, revoked, sessions, file, credentials } = await mock(t);
  const first = await login();
  const pending = await sessions.start(file, 1555);
  const session = captureSubscription(credentials.get);
  await resolveAccessToken(file, { force: true });
  assertSubscription(credentials.get, session);
  assert.equal((await logout(file)).revocation, 'confirmed');
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0]!.get('token_type_hint'), 'refresh_token');
  assert.equal(revoked[0]!.get('token'), 'private-refresh-2');
  assert.equal(revoked[0]!.get('client_id'), client);
  await assert.rejects(sessions.complete(file, callback(pending, false)), /changed/);
  assert.throws(() => assertSubscription(credentials.get, session));
  const next = await sessions.start(file, 1556, '/auth/callback');
  assert.equal(new URL(next.authUrl).searchParams.get('client_id'), client);
  assert.equal(new URL(next.authUrl).searchParams.get('ext_agent_host_id'), new URL(pending.authUrl).searchParams.get('ext_agent_host_id'));
  assert.equal(new URL(next.redirectUri).pathname, '/auth/openai/callback');
  assert.equal((await sessions.complete(file, callback(next, false))).accountId, first.accountId);
  state.revocationStatus = 503;
  const result = await logout(file);
  assert.equal(result.revocation, 'unconfirmed');
  assert.match(result.warning!, /Disconnect/);
  assert.equal(result.status, 'signed_out');
  assert.equal(revoked.length, 4);
  assert.ok(!/private-(access|refresh)/.test(readFileSync(file, 'utf8')));
  assert.equal((await logout(file)).revocation, 'not_needed');
});

test('late HTTP results never replay across logout and new sign-in or change the new registration', async t => {
  const { login, credentials, file, grants } = await mock(t);
  for (const status of [200, 401, 429]) {
    await login();
    let attempts = 0;
    const request = subscriptionFetch(credentials.get, async () => {
      attempts++;
      await logout(file);
      await login();
      return Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, { status });
    });
    const n = grants.length;
    assert.equal((await request(RESOURCE + '/models')).status, 401);
    assert.equal(attempts, 1);
    assert.equal(grants.length, n + 1);
    assert.equal(oauthStatus(file).quotaExceeded, false);
  }
});

test('same generation shares one 401 refresh and remembers a late quota across rotation', async t => {
  const { login, credentials, file, grants } = await mock(t);
  await login();
  const bound = captureSubscription(credentials.get);
  let sent = 0;
  const send = subscriptionFetch(credentials.get, async (_url, init) => {
    sent++;
    if (new Headers(init?.headers).get('authorization') === 'Bearer private-access-1') return new Response(null, { status: 401 });
    return Response.json({ models: [] });
  }, bound);
  const results = await Promise.all([send(RESOURCE + '/models'), send(RESOURCE + '/models')]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.equal(sent, 4);
  assert.equal(grants.length, 2);
  const late = subscriptionFetch(credentials.get, async () => {
    await resolveAccessToken(file, { force: true });
    return Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, { status: 429 });
  }, bound);
  assert.equal((await late(RESOURCE + '/models')).status, 429);
  assert.equal(oauthStatus(file).quotaExceeded, true);
  assert.equal(oauthStatus(file).quotaUntil, undefined);
  assert.equal((await send(RESOURCE + '/models')).status, 429);
  assert.equal(sent, 4);
});

test('exact subscription method and URL allowlist applies before any credential-bearing request', async t => {
  const { login, credentials, requests } = await mock(t);
  await login();
  const send = subscriptionFetch(credentials.get);
  for (const [path, method] of [['/models', 'POST'], ['/responses', 'GET'], ['/models?x=1', 'GET'],
    ['/responses/', 'POST'], ['/images/edits', 'POST'], ['/embeddings', 'POST'], ['/images/generations', 'POST']]) {
    await assert.rejects(send(RESOURCE + path, { method }), /separate API key/);
  }
  await assert.rejects(send('https://example.invalid/v1/models'), /separate API key/);
  assert.equal(requests.length, 0);
});

const created = 'data: {"type":"response.created","response":{"status":"in_progress"}}\n\n';
const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';

for (const contentType of [undefined, ' \t ']) test(`subscription SSE accepts a ${contentType ? 'blank' : 'missing'} Content-Type`, async t => {
  const { login, credentials } = await mock(t);
  await login();
  const text = '秋月🌙';
  const first = { type: 'response.output_text.delta', delta: text };
  const bytes = Buffer.from('\r\n: ping\r\n\r\nevent: ' + first.type + '\r\ndata: ' + JSON.stringify(first) + '\r\n\r\n' + completed);
  const body = new ReadableStream<Uint8Array>({ start(c) {
    for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
    c.close();
  } });
  const send = subscriptionFetch(credentials.get, async () =>
    new Response(body, { headers: contentType === undefined ? {} : { 'content-type': contentType } }));
  const result = await send(RESOURCE + '/responses', { method: 'POST' });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'text/event-stream');
  const data = (await result.text()).split('\n').filter(line => line.startsWith('data:'));
  assert.equal(data.length, 2);
  assert.ok(data[0] === 'data: ' + JSON.stringify(first) && data[1] === completed.trim());
  assert.equal(body.locked, false);
});

test('subscription SSE requires a complete Responses event and never overrides an explicit media type', async t => {
  const { login, credentials } = await mock(t);
  await login();
  const marker = randomUUID();
  const invalid = [
    '', '<html>' + marker, JSON.stringify({ type: 'response.completed' }), 'event: response.created\n\n', ': ping\n\n',
    'data: [DONE]\n\n', 'data: {}\n\n', 'data: []\n\n', 'data: null\n\n', 'data: ' + marker + '\n\n',
    'data: {"type":"response.created"}\n\n', 'data: {"type":"response.unrelated"}\n\n', completed.trimEnd() + '\n',
    completed.trimEnd() + '\r\n\r', 'data: {"type":"response.output_text.delta","delta":42}\n\n',
    'data:\n\n' + completed, 'data: {"type":"other"}\n\n' + completed, 'event: unrelated\n' + completed,
    '<html>\n\n' + completed, Buffer.concat([Buffer.from([58, 255, 10, 10]), Buffer.from(completed)]),
  ];
  for (const input of invalid) {
    const send = subscriptionFetch(credentials.get, async () =>
      new Response(Buffer.from(input), { headers: { 'x-request-id': marker, 'x-should-retry': 'true' } }));
    const result = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.equal(result.status, 502);
    assert.equal(result.headers.get('x-should-retry'), 'false');
    assert.ok(!result.headers.has('x-request-id') && !(await result.text()).includes(marker));
  }
  for (const type of ['application/json', 'text/plain', 'text/html', 'text/event-stream-extra']) {
    let reads = 0, cancels = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { reads++; c.enqueue(Buffer.from(completed)); c.close(); },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    const send = subscriptionFetch(credentials.get, async () => new Response(body, { headers: { 'content-type': type } }));
    const result = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.deepEqual([result.status, reads, cancels], [502, 0, 1]);
    assert.ok((await result.text()).includes('sse=content_type'));
  }
});

test('the first SSE data object must begin within 64 KiB of UTF-8 body bytes', async t => {
  const { login, credentials } = await mock(t);
  await login();
  const suffix = 'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'a'.repeat(128 * 1024) }) + '\n\n';
  for (const separator of ['\n', '\r\n', '\r']) for (const extra of ['', ' ']) {
    const head = (': 月\n\n' + created).replaceAll('\n', separator);
    const padded = ' '.repeat(64 * 1024 - Buffer.byteLength(head.slice(0, head.indexOf('{') + 1)));
    const body = Buffer.from(':' + padded + extra + head.slice(1) + suffix + completed);
    const send = subscriptionFetch(credentials.get, async () => new Response(body));
    const result = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.equal(result.status, extra ? 502 : 200);
    if (!extra) {
      const data = (await result.text()).split('\n').filter(line => line.startsWith('data:'));
      assert.ok(data.length === 3 && data[0] === created.trim() && data[1] === suffix.trim() && data[2] === completed.trim());
    }
  }
});

test('a prefix boundary can fall inside a data field name or a multibyte code point', async t => {
  const { login, credentials } = await mock(t);
  await login();
  for (const suffix of ['\r\nda', '月']) {
    const lead = 'data: {"response":{"instructions":"';
    const padding = 'x'.repeat(65536 - Buffer.byteLength(lead) - (suffix === '月' ? 1 : 6));
    const frame = lead + padding + (suffix === '月' ? '月' : '') + '",\r\ndata: "status":"in_progress"},"type":"response.in_progress"}\r\n\r\n';
    const send = subscriptionFetch(credentials.get, async () => new Response(Buffer.from(frame + completed)));
    const result = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.equal(result.status, 200);
    const data = (await result.text()).split('\n').filter(line => line.startsWith('data:'));
    assert.ok(data.length === 2 && JSON.parse(data[0]!.slice(5)).response.instructions === padding + (suffix === '月' ? '月' : ''));
  }
});

test('headerless SSE bounds the first complete event separately and only reports safe rejection categories', async t => {
  const { login, credentials } = await mock(t);
  await login();
  const marker = randomUUID();
  const frame = (size: number) => {
    const lead = 'data: {"response":{"instructions":"月';
    const end = '","status":"queued"},"type":"response.queued"}\r\n\r\n';
    return lead + 'x'.repeat(size - Buffer.byteLength(lead + end)) + end;
  };
  const limit = 2 * 1024 * 1024;
  for (const [input, reason] of [
    [frame(limit), ''], [frame(limit + 1), 'first_event_limit'],
    [':'.repeat(65536) + created, 'prefix_limit'], ['<html>' + marker + '\n\n', 'unrecognized'],
    ['data: {"type":"other"}\n\n', 'unrecognized'], ['data: {' + marker + '\n\n', 'parse_error'],
    [frame(100_000).trimEnd(), 'early_eof'], [frame(100_000).replace('queued', marker).replace('response.queued', marker), 'unrecognized'],
  ] as const) {
    let reads = 0, cancelled = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(c) {
        reads++;
        if (reads === 1) c.enqueue(Buffer.from(input + (reason ? '' : completed)));
        else c.close();
      },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    const send = subscriptionFetch(credentials.get, async () => new Response(source));
    const result = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.equal(result.status, reason ? 502 : 200);
    assert.equal(result.headers.get('x-should-retry'), 'false');
    const text = await result.text();
    if (reason) {
      assert.ok(text.includes('sse=' + reason) && text.includes('upstream=200 media=missing') && !text.includes(marker));
      if (reason.endsWith('_limit')) {
        assert.deepEqual([reads, cancelled], [1, 1]);
        assert.ok(text.includes('bytes=' + (reason === 'prefix_limit' ? 65536 : limit)));
      }
    } else {
      const data = text.split('\n').filter(line => line.startsWith('data:'));
      assert.ok(data.length === 2 && data[0] === input.trim() && data[1] === completed.trim());
    }
    assert.equal(source.locked, false);
  }
});

test('subscription SSE probes once, stays demand-driven and releases the upstream reader on cancellation', async t => {
  const { login, credentials } = await mock(t);
  await login();
  for (const type of [undefined, 'Text/Event-Stream; charset=utf-8']) {
    let reads = 0, cancels = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { reads++; c.enqueue(Buffer.from(created + completed)); },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    const send = subscriptionFetch(credentials.get, async () => new Response(body, { headers: type ? { 'content-type': type } : {} }));
    const result = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.equal(reads, type ? 0 : 1);
    const reader = result.body!.getReader();
    for (let i = 0; i < 2; i++) assert.equal((await reader.read()).done, false);
    assert.equal(reads, 1);
    await reader.cancel();
    assert.equal(cancels, 1);
    assert.equal(body.locked, false);
  }
});

for (const phase of ['probe', 'stream']) test(`subscription SSE handles abort and read errors during ${phase}`, async t => {
  const { login, credentials } = await mock(t);
  await login();
  for (const abort of [true, false]) {
    const stop = new AbortController(), reading = deferred();
    const marker = randomUUID();
    let cancels = 0, reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (phase === 'stream' && reads++ === 0) return c.enqueue(Buffer.from(created));
        reading.resolve();
        if (!abort) c.error(new Error(marker));
      },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    const send = subscriptionFetch(credentials.get, async () => new Response(body));
    const pending = send(RESOURCE + '/responses', { method: 'POST', signal: stop.signal });
    const outcome = pending.then(async reply => ({ status: reply.status, text: await reply.text() }))
      .catch((error: Error) => ({ status: error.name, text: error.message }));
    await reading.promise;
    if (abort) stop.abort(marker);
    const result = await outcome;
    assert.equal(result.status, phase === 'stream' ? 'Error' : abort ? 'AbortError' : 502);
    assert.ok(!result.text.includes(marker));
    if (!abort && phase === 'probe') assert.ok(result.text.includes('sse=read_error'));
    assert.equal(cancels, Number(abort));
    assert.equal(body.locked, false);
  }
});

test('subscription SSE rechecks the account before delivering the buffered event', async t => {
  const { login, credentials, file } = await mock(t);
  await login();
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Buffer.from(completed)); },
    cancel() { cancels++; },
  });
  const send = subscriptionFetch(credentials.get, async () => new Response(body));
  const reply = await send(RESOURCE + '/responses', { method: 'POST' });
  assert.equal(reply.status, 200);
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.accountId = randomUUID(); });
  await assert.rejects(reply.text(), /Invalid or interrupted ChatGPT stream/);
  assert.equal(cancels, 1);
  assert.equal(body.locked, false);
});

test('a headerless subscription stream rejects an echoed credential in the first or a later data event', async t => {
  const { login, credentials, file } = await mock(t);
  await login();
  const echo = readOAuth(file).accounts[ACCOUNT]!.accessToken!;
  const leaked = 'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: echo }) + '\n\n';
  for (const prefix of ['', created]) {
    const send = subscriptionFetch(credentials.get, async () => new Response(Buffer.from(prefix + leaked + completed)));
    const reply = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.equal(reply.status, prefix ? 200 : 502);
    if (prefix) await assert.rejects(reply.text(), error => !String(error).includes(echo));
    else assert.ok(!(await reply.text()).includes(echo));
  }
});

test('SSE failures use exact codes, distinguish local backoff, and reject stale streams', async t => {
  const { login, credentials, file } = await mock(t);
  await login();
  const code = 'subscription_sharing_usage_limit_exceeded';
  const failed = (value: string) => subscriptionFetch(credentials.get, async () => {
    const data = JSON.stringify({ type: 'response.failed', response: { error: { code: value, message: code } } });
    const stream = new ReadableStream({ start(controller) {
      const bytes = new TextEncoder().encode('data: ' + data + '\r\n\r\n');
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  })(RESOURCE + '/responses', { method: 'POST' });
  await (await failed('prefix_' + code)).text();
  assert.equal(oauthStatus(file).quotaExceeded, false);
  const late = await failed(code);
  await login();
  await assert.rejects(late.text());
  assert.equal(oauthStatus(file).quotaExceeded, false);
  assert.match(await (await failed(code)).text(), /usage limit reached/);
  const status = oauthStatus(file);
  assert.equal(status.status, 'ok');
  assert.equal(status.quotaUntil, undefined);
  assert.ok(status.backoffUntil! > Date.now());
});

test('occupied CLI port fails before printing an authorization URL', async t => {
  const { configPath, base } = await mock(t);
  const log: string[] = [];
  await assert.rejects(runCli(['auth', 'openai', 'login', '--no-browser', '--config', configPath, '--port', new URL(base).port],
    { log: text => log.push(text) }), /another --port/);
  assert.equal(log.length, 0);
});

for (const echo of ['http', 'sse']) test(`${echo} provider errors never forward the bearer into logs, WebUI or SQLite backups`, async t => {
  const { dir, credentials, configPath, login, state, requests, cleanup } = await mock(t);
  await login();
  state.echo = echo;
  const { cfg, store, tools } = fixture(undefined, new Store(join(dir, 'life.sqlite')));
  cfg.database = join(dir, 'life.sqlite');
  cfg.model = model;
  cfg.credentialsFile = credentials.paths.file;
  const secrets = createRedactionSecretSource(() => cfg, credentials.paths, credentials);
  const brain = new PiBrain(cfg, store, tools, undefined, undefined, undefined, credentials.get, 'main', undefined, secrets);
  const runtime = new LifeRuntime(cfg, store, brain);
  cleanup.defer(() => store.close());
  cleanup.defer(() => runtime.stop());
  event(store);
  runtime.start();
  await runtime.idle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.key, 'Bearer private-access-1');
  assert.ok(store.logs().some(row => row.kind === 'thought_error'));
  for (const command of ['status', 'logs']) {
    const result = handleControl(store, { args: [command] }, runtime, undefined, { config: cfg, redactionSecrets: secrets });
    assert.ok(!JSON.stringify(result).includes('private-access-'));
  }
  const { backupDir } = createBackup(configPath, cfg, join(dir, 'backups'), undefined, store);
  assert.ok(!readFileSync(join(backupDir, 'life.sqlite')).includes('private-access-'));
  const app = new WebUi(configPath, 'operator', WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const response = await realFetch('http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/test/model', {
    method: 'POST', headers: { authorization: 'Bearer operator', 'content-type': 'application/json' }, body: JSON.stringify({ model, secretRevision: credentials.revision }),
  });
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.ok(!body.includes('private-access-'));
  assert.match(body, /subscription_sharing_unsupported_capability/);
});

test('malformed profiles never select a sibling OAuth file and Limited Life cannot operate credentials', async t => {
  const { dir, configPath, login, file, cleanup } = await mock(t);
  await login();
  const app = new WebUi(configPath, 'operator', WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const access = app['lifeAccess'];

  const sibling = join(dir, 'credentials.oauth.json');
  const before = readFileSync(file, 'utf8');
  writeFileSync(sibling, before, { mode: 0o600 });
  writeFileSync(configPath, '{malformed-profile');
  for (const name of ['status', 'start', 'complete', 'logout', 'models']) {
    // An operator write revalidates (and clears) Life grants on a damaged profile.
    const invitation = access.issue('test', 'fixture');
    const cookie = 'qiuyue_life=' + access.redeem(invitation.code, 'test');
    const path = name === 'models' ? '/api/providers/models' : '/api/oauth/openai/' + name;
    const init = name === 'status' ? {} : { method: 'POST', body: JSON.stringify({ sessionId: 'x', redirectUrl: 'x' }) };
    const headers = { 'content-type': 'application/json' };
    assert.equal((await realFetch(base + path, { ...init, headers })).status, 401);
    assert.equal((await realFetch(base + path, { ...init, headers: { ...headers, cookie } })).status, 403);
    if (name !== 'models') {
      const denied = await realFetch(base + path, { ...init, headers: { ...headers, authorization: 'Bearer operator' } });
      assert.equal(denied.status, 400);
      assert.ok(!(await denied.text()).includes('malformed-profile'));
    }
  }
  await assert.rejects(runCli(['auth', 'openai', 'logout', '--config', configPath]), /Repair/);
  assert.ok(readFileSync(file, 'utf8') === before && readFileSync(sibling, 'utf8') === before);
});

test('legacy unsigned login is never used for inference, but can be revoked and reauthorized', async t => {
  const { sessions, credentials, file, revoked, requests } = await mock(t);
  const start = await sessions.start(file, 1555);
  const extAgentHostId = new URL(start.authUrl).searchParams.get('ext_agent_host_id');
  writeFileSync(file, JSON.stringify({
    version: 1, extAgentHostId,
    accounts: { [ACCOUNT]: {
      provider: 'openai', billingMode: 'subscription', extAgentHostId, clientId: client, callbackPath: '/auth/callback',
      accessToken: 'old-access', refreshToken: 'old-refresh', accountLabel: 'old-unverified-label',
      scopes: scope.split(' '), expiresAt: Date.now() + 3600_000, status: 'ok',
    } },
  }));
  assert.equal(oauthStatus(file).status, 'reauth_required');
  assert.equal(oauthStatus(file).accountLabel, undefined);
  assert.equal((await subscriptionFetch(credentials.get)(RESOURCE + '/models')).status, 401);
  await assert.rejects(testModel(model, 5000, credentials.get), /Sign in again/);
  assert.equal(requests.length, 0);
  assert.equal((await logout(file)).revocation, 'confirmed');
  assert.equal(revoked[0]?.get('token'), 'old-refresh');
  const retry = await sessions.start(file, 1655);
  assert.equal(new URL(retry.authUrl).searchParams.get('client_id'), client);
  assert.equal(new URL(retry.redirectUri).pathname, '/auth/callback');
  assert.equal((await sessions.complete(file, callback(retry, false))).status, 'ok');
});

test('quota and short rate limits expire independently and a new login clears the old cooldown', async t => {
  const { credentials, login, file, requests, state } = await mock(t);
  await login();
  state.retry = '15';
  state.quota = 'rate_limit_exceeded';
  const send = subscriptionFetch(credentials.get);
  assert.equal((await send(RESOURCE + '/models')).status, 429);
  const status = oauthStatus(file);
  assert.equal(status.quotaExceeded, false);
  assert.ok(status.rateLimitUntil! > Date.now());
  assert.equal((await send(RESOURCE + '/models')).status, 429);
  assert.equal(requests.length, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(16_000);
  state.quota = 'subscription_sharing_usage_limit_exceeded';
  assert.equal((await send(RESOURCE + '/models')).status, 429);
  assert.equal(requests.length, 2);
  assert.equal(oauthStatus(file).quotaExceeded, true);
  assert.ok(oauthStatus(file).quotaUntil! > Date.now());
  state.quota = '';
  await login();
  assert.equal(oauthStatus(file).retryAt, undefined);
  assert.equal((await send(RESOURCE + '/models')).status, 401);
  assert.equal((await subscriptionFetch(credentials.get)(RESOURCE + '/models')).status, 200);
  state.quota = 'subscription_sharing_usage_limit_exceeded';
  assert.equal((await subscriptionFetch(credentials.get)(RESOURCE + '/models')).status, 429);
  const out = await logout(file);
  assert.equal(out.quotaExceeded, false);
  assert.equal(out.retryAt, undefined);
});

test('refresh cannot switch the verified subject and terminal cleanup retains the registration', async t => {
  const { login, file, state } = await mock(t);
  const first = await login();
  state.refreshIdentity = true;
  state.claims = { sub: 'other' };
  await assert.rejects(resolveAccessToken(file, { force: true }), /Sign in again/);
  const status = oauthStatus(file);
  assert.equal(status.accountId, first.accountId);
  assert.equal(status.status, 'reauth_required');
  assert.ok(!readFileSync(file, 'utf8').includes('private-'));
});

test('missing or disconnected profiles cannot switch a configured WebUI or CLI to sibling credentials', async t => {
  const { sessions, login, configPath, dir, file, revoked, cleanup } = await mock(t);
  await login();
  const sibling = join(dir, 'credentials.oauth.json');
  const other = await sessions.start(sibling, 1555);
  await sessions.complete(sibling, callback(other).replace(client, 'oaiapp_sibling'));
  const app = new WebUi(configPath, 'operator', WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/oauth/openai/';
  const headers = { authorization: 'Bearer operator', 'content-type': 'application/json' };
  const current = await (await realFetch(base + 'status', { headers })).json();
  assert.equal(current.accountId, oauthStatus(file).accountId);
  rmSync(configPath);
  for (const disconnected of process.platform === 'win32' ? [false] : [false, true]) {
    if (disconnected) symlinkSync(join(dir, 'missing.json'), configPath);
    await assert.rejects(runCli(['auth', 'openai', 'logout', '--config', configPath]), /configuration/);
    assert.equal((await realFetch(base + 'status', { headers })).status, 400);
    assert.equal((await realFetch(base + 'logout', { method: 'POST', headers, body: '{}' })).status, 400);
    assert.equal(revoked.length, 0);
    for (const path of [file, sibling]) assert.equal(oauthStatus(path).status, 'ok');
  }
});

for (const outage of ['exchange', 'jwks']) test('new registration survives a ' + outage + ' outage without activating it', async t => {
  const { file, state, sessions, grants } = await mock(t);
  const first = await sessions.start(file, 1899, '/auth/callback');
  if (outage === 'exchange') { state.errorCode = 'unavailable'; state.errorStatus = 503; }
  else state.jwksDown = true;
  await assert.rejects(sessions.complete(file, callback(first)));
  assert.equal(oauthStatus(file).registrationPending, true);
  assert.equal(oauthStatus(file).status, 'signed_out');
  assert.ok(!readFileSync(file, 'utf8').includes('secret-code'));
  const fresh = new OpenAILogins();
  const retry = await fresh.start(file, 1900);
  assert.equal(retry.redirectUri, 'http://127.0.0.1:1900/auth/callback');
  assert.equal(new URL(retry.authUrl).searchParams.get('client_id'), client);
  assert.equal(grants.length, 1);
  state.errorCode = '';
  state.jwksDown = false;
  assert.equal((await fresh.complete(file, callback(retry, false))).status, 'ok');
  assert.notEqual(grants[0]?.get('code'), grants[1]?.get('code'));
});

test('body loss after accepted rotation retains evidence but never reuses or confirms the predecessor', async t => {
  const { login, state, credentials, file, grants } = await mock(t);
  await login();
  const original = captureSubscription(credentials.get);
  state.bodyLost = true;
  await assert.rejects(resolveAccessToken(file, { force: true }), /Invalid ChatGPT token response/);
  const status = oauthStatus(file);
  assert.equal(status.recovery, 'refresh_unknown');
  assert.equal(status.planEnabled, false);
  assert.equal(readOAuth(file).accounts[ACCOUNT]!.refreshToken, 'private-refresh-1');
  assert.throws(() => assertSubscription(credentials.get, original));
  state.bodyLost = false;
  await assert.rejects(resolveAccessToken(file));
  assert.equal(grants.length, 2);
  const result = await logout(file);
  assert.equal(result.revocation, 'unconfirmed');
  assert.match(result.warning!, /Disconnect/);
  assert.ok(!/private-|secret-code/.test(JSON.stringify(result) + readFileSync(file, 'utf8')));
});

for (const downgrade of [false, true]) test('JWKS interruption isolates the rotated grant and resumes only verification, downgrade=' + downgrade, async t => {
  const { login, file, credentials, configPath, grants, state, cleanup, revoked } = await mock(t);
  const initial = await login();
  const old = captureSubscription(credentials.get);
  state.refreshIdentity = state.jwksDown = true;
  if (downgrade) state.scope = 'openid';
  await assert.rejects(resolveAccessToken(file, { session: old, force: true }), /temporarily unavailable/);
  const status = oauthStatus(file);
  assert.equal(status.planEnabled, false);
  assert.equal(status.recovery, 'verification_pending');
  assert.throws(() => assertSubscription(credentials.get, old));
  await assert.rejects(resolveAccessToken(file, { session: old }));
  const pending = readOAuth(file).accounts[ACCOUNT]!;
  assert.equal(pending.accessToken, undefined);
  assert.equal(pending.refreshToken, 'private-refresh-2');
  const privateId = pending.pendingRefresh!.idToken;
  assert.ok(!JSON.stringify(status).includes(privateId));
  assert.equal(redactKnownValues(privateId, [...credentials.valuesForRedaction([])]), '<REDACTED>');
  state.jwksDown = false;
  if (downgrade) {
    const app = new WebUi(configPath, 'operator', WebUi.paths(configPath));
    const server = await app.listen('127.0.0.1', 0);
    cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
    const recovered = await realFetch('http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/oauth/openai/complete', {
      method: 'POST', headers: { authorization: 'Bearer operator', 'content-type': 'application/json' },
      body: JSON.stringify({ retryVerification: true, accountId: initial.accountId }),
    });
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).status, 'plan_disabled');
    await assert.rejects(resolveAccessToken(file), /reconsent/);
  } else {
    const output: string[] = [];
    await runCli(['auth', 'openai', 'login', '--config', configPath, '--no-browser'], { log: v => output.push(v) });
    assert.equal(JSON.parse(output[0]!).status, 'ok');
    assert.equal(await resolveAccessToken(file), 'private-access-2');
  }
  assert.throws(() => assertSubscription(credentials.get, old));
  assert.ok(!readFileSync(file, 'utf8').includes(privateId));
  assert.equal(grants.length, 2);
  assert.equal((await logout(file)).revocation, 'confirmed');
  assert.equal(revoked[0]?.get('token'), 'private-refresh-2');
});

test('logout during pending verification revokes the replacement even without JWKS', async t => {
  const { login, state, file, revoked } = await mock(t);
  await login();
  state.refreshIdentity = state.jwksDown = true;
  await assert.rejects(resolveAccessToken(file, { force: true }));
  assert.equal((await logout(file)).revocation, 'confirmed');
  assert.deepEqual(revoked.map(fields => fields.get('token')), ['private-refresh-2']);
  assert.equal(oauthStatus(file).recovery, undefined);
});

test('a crashed inactive-account logout must finish before the registration can be replaced', async t => {
  const { login, file, revoked, sessions } = await mock(t);
  const one = await login();
  const add = await sessions.start(file, 1455, undefined, { addAccount: true });
  const two = await sessions.complete(file, callback(add).replace(client, 'oaiapp_other'));
  const worker = `
    import { logout } from './src/oauth-store.ts';
    globalThis.fetch = async () => process.exit(0);
    await logout(process.argv[1], process.argv[2]);
    process.exit(1);
  `;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', worker, file, one.accountId!]);
  await assert.rejects(new OpenAILogins().start(file, 1455, undefined, { accountId: one.accountId }), /logout/);
  assert.equal(oauthStatus(file).accountId, two.accountId);
  assert.equal((await logout(file, one.accountId)).revocation, 'confirmed');
  assert.deepEqual(revoked.map(fields => fields.get('token')), ['private-refresh-1']);
});

test('process exit releases the guard and an interrupted private rename only cleans its own staged file', async t => {
  const { login, file } = await mock(t);
  await login();
  const unknown = file + '.' + randomUUID() + '.tmp';
  writeFileSync(unknown, 'unrelated data', { mode: 0o600 });
  const worker = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      if (args[1] === process.argv[1] && args[0].endsWith('.tmp')) process.exit(0);
      return rename(...args);
    };
    syncBuiltinESMExports();
    const { logout } = await import('./src/oauth-store.ts');
    globalThis.fetch = async () => { throw new Error('unexpected'); };
    await logout(process.argv[1]);
    process.exit(1);
  `;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', worker, file]);
  const staged = () => readdirSync(dirname(file)).filter(name => name.endsWith('.tmp'));
  assert.equal(staged().length, 2);
  assert.equal((await logout(file)).status, 'signed_out');
  assert.equal(staged().length, 1);
  assert.equal(readFileSync(unknown, 'utf8'), 'unrelated data');
});

test('first setup permits login and only explicit logout bound to that configuration path', async t => {
  const { configPath, dir, revoked } = await mock(t);
  rmSync(configPath);
  const output: string[] = [];
  let result: Promise<Response> | undefined;
  const log = (line: string) => {
    if (!line.includes('https://auth.openai.com/')) { output.push(line); return; }
    const authUrl = line.split('\n')[1]!;
    const redirectUri = new URL(authUrl).searchParams.get('redirect_uri')!;
    assert.equal(new URL(redirectUri).hostname, '127.0.0.1');
    result = realFetch(callback({ authUrl, redirectUri }), { redirect: 'error' });
  };
  await runCli(['auth', 'openai', 'login', '--port', '0', '--no-browser', '--config', configPath], { log });
  assert.equal((await result)?.status, 200);
  const { accountId } = JSON.parse(output[0]!);
  assert.ok(accountId);
  const args = ['auth', 'openai', 'logout', '--config'];
  await assert.rejects(runCli([...args, configPath], { log }), /configuration/);
  await assert.rejects(runCli([...args, join(dir, 'other.json'), '--account', accountId], { log }), /configuration/);
  assert.equal(revoked.length, 0);
  await runCli([...args, configPath, '--account', accountId], { log });
  assert.equal(JSON.parse(output.at(-1)!).revocation, 'confirmed');
  assert.equal(revoked.length, 1);
});

test('recovery rechecks the staged signature and never exchanges the previous refresh token', async t => {
  const { login, state, grants, file, credentials } = await mock(t);
  await login();
  state.refreshIdentity = state.badSignature = state.jwksDown = true;
  await assert.rejects(resolveAccessToken(file, { force: true }), /temporarily unavailable/);
  assert.equal(oauthStatus(file).recovery, 'verification_pending');
  state.jwksDown = state.badSignature = false;
  await assert.rejects(resolveAccessToken(file), /Sign in again/);
  assert.equal(grants.length, 2);
  assert.throws(() => captureSubscription(credentials.get));
  assert.equal(oauthStatus(file).recovery, undefined);
  assert.equal(oauthStatus(file).status, 'reauth_required');
});

test('exit while reading an accepted refresh body persists an unknown rotation across restart', async t => {
  const { login, file, credentials, grants } = await mock(t);
  await login();
  const bound = captureSubscription(credentials.get);
  const worker = `
    import { resolveAccessToken } from './src/oauth-openai.ts';
    globalThis.fetch = async () => ({ ok: true, json: () => process.exit(0) });
    await resolveAccessToken(process.argv[1], { force: true });
    process.exit(1);
  `;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', worker, file]);
  assert.equal(oauthStatus(file).recovery, 'refresh_unknown');
  assert.throws(() => assertSubscription(credentials.get, bound));
  await assert.rejects(resolveAccessToken(file));
  assert.equal(grants.length, 1);
  assert.equal((await logout(file)).revocation, 'unconfirmed');
});

// A real rotating grant with HTTP 200 and a signed replacement, parked exactly
// between the private verification checkpoint and publication of the result.
async function heldRotation(t: TestContext) {
  const f = await mock(t);
  await f.login();
  const session = captureSubscription(f.credentials.get);
  const entered = deferred(), release = deferred();
  f.state.refreshIdentity = true;
  f.state.beforeJwks = async () => { entered.resolve(); await release.promise; };
  f.cleanup.defer(() => release.resolve());
  const rotate = () => resolveAccessToken(f.file, { session, force: true });
  return { ...f, session, entered, release, rotate };
}

const drainReads = () => new Promise<void>(resolve => setImmediate(resolve));

for (const timing of ['during', 'after']) for (const status of [401, 429]) {
  test(`late catalog HTTP ${status} ${timing} signed renewal keeps one session and the original retry deadline`, async t => {
    const f = await heldRotation(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const started = deferred(), deliver = deferred();
    let attempts = 0;
    const send = subscriptionFetch(f.credentials.get, async (_url, init) => {
      attempts++;
      assert.ok(new Headers(init?.headers).get('authorization') === 'Bearer private-access-' + attempts);
      if (attempts > 1) return Response.json({ models: [] });
      started.resolve();
      await deliver.promise;
      const code = status === 401 ? 'subscription_sharing_invalid_user' : 'subscription_sharing_usage_limit_exceeded';
      return Response.json({ error: { code } }, { status, headers: { 'retry-after': '120' } });
    }, f.session);
    const pending = send(RESOURCE + '/models');
    await started.promise;
    const rotation = f.rotate();
    await f.entered.promise;
    assert.equal(oauthStatus(f.file).recovery, 'verification_pending');
    assert.throws(() => assertSubscription(f.credentials.get, f.session));
    if (timing === 'after') { f.release.resolve(); await rotation; }
    const receivedAt = Date.now();
    deliver.resolve();
    await drainReads();
    if (timing === 'during') t.mock.timers.tick(45_000);
    f.release.resolve();
    await rotation;
    const result = await pending;
    assert.equal(result.status, status === 401 ? 200 : 429);
    assert.equal(attempts, status === 401 ? 2 : 1);
    assert.equal(f.grants.length, 2);
    assert.equal(oauthStatus(f.file).quotaUntil, status === 429 ? receivedAt + 120_000 : undefined);
    assertSubscription(f.credentials.get, f.session);
  });
}

test('cancelling a late 401 while verification is pending does not retry or finish another grant', async t => {
  const f = await heldRotation(t);
  const started = deferred(), deliver = deferred(), cancelled = new AbortController();
  let calls = 0;
  const send = subscriptionFetch(f.credentials.get, async () => {
    calls++; started.resolve(); await deliver.promise;
    return new Response(null, { status: 401 });
  }, f.session);
  const pending = send(RESOURCE + '/models', { signal: cancelled.signal });
  await started.promise;
  const rotation = f.rotate();
  await f.entered.promise;
  deliver.resolve();
  await drainReads();
  cancelled.abort();
  try { await assert.rejects(pending, { name: 'AbortError' }); }
  finally { f.release.resolve(); await rotation; }
  assert.equal(calls, 1);
  assert.equal(f.grants.length, 2);
  assert.equal(oauthStatus(f.file).status, 'ok');
});

for (const header of [false, true]) for (const cause of ['same', 'downgrade', 'signature', 'outage'])
test(`SSE crossing a held rotation delivers only a verified same grant: ${cause}, SSE header=${header}`, async t => {
  const f = await heldRotation(t);
  const readerReady = deferred(), late = deferred();
  const upstream = new ReadableStream<Uint8Array>({
    async pull(c) {
      readerReady.resolve(); await late.promise;
      c.enqueue(Buffer.from(completed));
      c.close();
    },
  }, { highWaterMark: 0 });
  const send = subscriptionFetch(f.credentials.get, async () =>
    new Response(upstream, header ? { headers: { 'content-type': 'text/event-stream' } } : {}), f.session);
  const reading = send(RESOURCE + '/responses', { method: 'POST' })
    .then(reply => reply.text()).then(text => text.includes('response.completed'), () => false);
  await readerReady.promise;
  if (cause === 'downgrade') f.state.scope = 'openid';
  if (cause === 'signature') f.state.badSignature = true;
  if (cause === 'outage') f.state.jwksDown = true;
  const rotation = f.rotate().then(() => true, () => false);
  await f.entered.promise;
  late.resolve();
  await drainReads();
  f.release.resolve();
  assert.equal(await rotation, cause === 'same');
  assert.equal(await reading, cause === 'same');
  assert.equal(f.grants.length, 2);
  if (cause === 'same') assertSubscription(f.credentials.get, f.session);
  else assert.throws(() => assertSubscription(f.credentials.get, f.session));
});

for (const [status, code] of [
  [429, 'subscription_sharing_usage_limit_exceeded'],
  [403, 'subscription_sharing_user_not_eligible'],
  [400, 'subscription_sharing_unsupported_capability'],
  [200, 'subscription_sharing_unsupported_capability'],
  [200, 'subscription_sharing_usage_limit_exceeded'],
] as const) test(`a late ${status} ${code} during renewal stops the pending thought without another charge`, async t => {
  const f = await heldRotation(t);
  const { cfg, store, tools } = fixture();
  cfg.model = model;
  cfg.credentialsFile = f.credentials.paths.file;
  cfg.limits.tickMs = 90_000;
  const brain = new PiBrain(cfg, store, tools, undefined, undefined, undefined, f.credentials.get);
  const runtime = new LifeRuntime(cfg, store, brain);
  f.cleanup.defer(() => store.close());
  f.cleanup.defer(() => runtime.stop());
  const inFlight = deferred(), reply = deferred();
  const transport = globalThis.fetch;
  let calls = 0;
  const requestId = 'req_1234567890abcdef';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (!String(url).endsWith('/responses')) return transport(url, init);
    calls++;
    inFlight.resolve();
    await reply.promise;
    const headers = { 'retry-after': '120', 'x-request-id': requestId };
    const error = { code, param: 'model', message: 'do-not-repeat-provider-text' };
    if (status !== 200) return Response.json({ error }, { status, headers });
    return new Response('data: ' + JSON.stringify({ type: 'response.failed', response: { error } }) + '\n\n', {
      headers: { ...headers, 'content-type': 'text/event-stream' },
    });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  event(store);
  runtime.start();
  await inFlight.promise;
  const rotation = f.rotate();
  await f.entered.promise;
  const at = Date.now();
  reply.resolve();
  await drainReads();
  t.mock.timers.tick(15_000);
  f.release.resolve();
  await rotation;
  await runtime.idle();
  const quota = code === 'subscription_sharing_usage_limit_exceeded';
  if (quota) {
    assert.equal(oauthStatus(f.file).quotaUntil, at + 120_000);
    assert.equal(runtime.inspectTasks().retryAfter, at + 120_000);
  } else {
    assert.equal(brain.subscriptionRefusal('thinking'), code);
    const trace = JSON.stringify(store.logs());
    assert.ok(trace.includes(requestId) && !trace.includes('do-not-repeat-provider-text'));
  }
  t.mock.timers.tick(31_000);
  await runtime.tick(); await runtime.idle();
  assert.equal(store.pending(), 1);
  assert.equal(calls, 1);
  assert.equal(store.dailyCalls(), 1);
  assert.equal(f.grants.length, 2);
  assertSubscription(f.credentials.get, f.session);
});

test('an interrupted refresh body never releases an older successful result or retries the grant', async t => {
  const f = await heldRotation(t);
  const entered = deferred(), deliver = deferred(), accepted = deferred(), finish = deferred();
  const send = subscriptionFetch(f.credentials.get, async () => {
    entered.resolve(); await deliver.promise;
    return Response.json({ models: [{ slug: 'private-result' }] });
  }, f.session);
  const pending = send(RESOURCE + '/models');
  await entered.promise;
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, async json() { accepted.resolve(); await finish.promise; throw new Error('lost-body'); },
  }));
  const rotation = assert.rejects(f.rotate(), /Invalid ChatGPT token response/);
  await accepted.promise;
  assert.equal(oauthStatus(f.file).recovery, 'refresh_unknown');
  deliver.resolve(); await drainReads();
  finish.resolve(); await rotation;
  const result = await pending;
  assert.equal(result.status, 401);
  assert.doesNotMatch(await result.text(), /private-result|lost-body/);
  assert.throws(() => assertSubscription(f.credentials.get, f.session));
  assert.equal(oauthStatus(f.file).recovery, 'refresh_unknown');
});

test('an SSE error received after the body opens retains its deadline across verification', async t => {
  const f = await heldRotation(t);
  const reading = deferred(), deliver = deferred();
  const data = JSON.stringify({ type: 'error', code: 'subscription_sharing_usage_limit_exceeded', message: 'private-error' });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      reading.resolve(); await deliver.promise;
      controller.enqueue(new TextEncoder().encode('event: error\ndata: ' + data + '\n\n'));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const send = subscriptionFetch(f.credentials.get, async () => new Response(body, {
    headers: { 'content-type': 'text/event-stream', 'retry-after': '60' },
  }), f.session);
  const response = await send(RESOURCE + '/responses', { method: 'POST' });
  const contents = response.text();
  await reading.promise;
  const rotation = f.rotate();
  await f.entered.promise;
  t.mock.timers.tick(10_000);
  deliver.resolve();
  await drainReads();
  t.mock.timers.tick(10_000);
  f.release.resolve();
  await rotation;
  const events = await contents;
  assert.match(events, /subscription_sharing_usage_limit_exceeded/);
  assert.doesNotMatch(events, /private-error/);
  assert.equal(oauthStatus(f.file).quotaUntil, now + 60_000);
  assert.equal(f.grants.length, 2);
});

test('an elapsed Retry-After is not restarted when the writer publishes its verified grant', async t => {
  const f = await heldRotation(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const reading = deferred(), deliver = deferred();
  const send = subscriptionFetch(f.credentials.get, async () => {
    reading.resolve(); await deliver.promise;
    return Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded' } },
      { status: 429, headers: { 'retry-after': '2' } });
  }, f.session);
  const result = send(RESOURCE + '/models');
  await reading.promise;
  const rotation = f.rotate();
  await f.entered.promise;
  deliver.resolve();
  await drainReads();
  t.mock.timers.tick(3000);
  f.release.resolve();
  await rotation;
  assert.equal((await result).status, 429);
  assert.equal(oauthStatus(f.file).retryAt, undefined);
  assert.equal(oauthStatus(f.file).quotaExceeded, false);
});

test('a gate at the final Pi callback keeps a verified same-session refusal with the original diagnostic', async t => {
  const f = await heldRotation(t);
  const code = 'subscription_sharing_user_not_eligible';
  const id = 'req_0123456789abcdef';
  const backend = createModelBackend(model, f.credentials.get);
  const context = normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: Date.now() }] });
  let rotation: Promise<string> | undefined;
  let refused: string | undefined;
  const result = backend.stream(backend.model, context, {
    ...{ subscriptionSession: f.session, onSubscriptionRefused: (value: string) => { refused = value; } },
    fetch: async () => new Response('data: ' + JSON.stringify({
      type: 'response.failed', response: { status: 'failed', error: { code, message: 'private-prose' } },
    }) + '\n\n', { headers: { 'content-type': 'text/event-stream', 'x-request-id': id } }),
    async onProviderStreamEvent() {
      rotation = f.rotate();
      await f.entered.promise;
    },
  }).result();
  await f.entered.promise;
  await drainReads();
  assert.equal(refused, undefined);
  f.release.resolve();
  await rotation;
  const answer = await result;
  assert.equal(answer.stopReason, 'error');
  assert.equal(refused, code);
  assert.ok(answer.errorMessage?.includes(id));
  assert.doesNotMatch(answer.errorMessage!, /private-prose/);
  assert.equal(f.grants.length, 2);
});

test('redaction sees both grants when a same-session replacement reuses the inode and timestamps', async t => {
  const { login, credentials, file } = await mock(t);
  const cfg = config();
  cfg.model = { ...model, apiKeyEnv: 'MODEL_API_KEY' };
  cfg.credentialsFile = credentials.paths.file;
  const secrets = createRedactionSecretSource(() => cfg, credentials.paths, credentials);
  await login();
  const stamp = fs.statSync(file, { bigint: true });
  const inspect = fs.statSync;
  t.mock.method(fs, 'statSync', (path: fs.PathLike, options?: fs.StatSyncOptions) =>
    path === file && options?.bigint ? stamp : inspect(path, options));
  syncBuiltinESMExports();
  try {
    secrets();
    await resolveAccessToken(file, { force: true });
    const values = secrets();
    for (const grant of [1, 2]) for (const kind of ['access', 'refresh']) {
      assert.ok(values.includes(`private-${kind}-${grant}`), 'both old and rotated credentials must be filtered');
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

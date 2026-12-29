import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeContext } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { createModelBackend } from '../src/model.js';
import { Credentials } from '../src/credentials.js';
import { ACCOUNT, CHATGPT, DIRECT_SCOPE, RESOURCE, oauthStatus, updateOAuth } from '../src/oauth-store.js';
import { remoteModels, testModel } from '../src/webui/providers.js';
import { WebUi } from '../src/webui/server.js';
import { EmbeddingClient } from '../src/embedding.js';
import { ImageClient } from '../src/apps/drawing/index.js';
import { loadConfig } from '../src/config.js';
import { config, createTools, event, deferred } from './helpers.js';
import { PiBrain, contextIdentity } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { LifeReader } from '../src/webui/reader.js';
import { forReview } from '../src/tools.js';
import { evalModel, formatEvalMarkdown } from '../src/eval.js';
import { EvalHistoryStore } from '../src/webui/workbench.js';

const selected = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: CHATGPT };
const profile = { id: 'p', name: 'openai', api: 'openai-responses' as const, baseUrl: RESOURCE, apiKeyEnv: CHATGPT };
const listed = [
  { slug: 'z', display_name: 'Zed', visibility: 'list' },
  { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' },
  { slug: 'a', display_name: 'Zed', visibility: 'list' },
  { slug: 'other' }, null,
];

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'subscription-runtime-'));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const credentialsFile = join(dir, 'credentials.json');
  const credential = new Credentials({ file: credentialsFile }, { PAID: 'sk-synthetic', [CHATGPT]: 'sk-ignored' }).get;
  const file = credential.oauthFile!;
  const switchAccount = (label = 'first') => updateOAuth(file, doc => {
    doc.generation = randomUUID();
    doc.extAgentHostId ??= 'urn:uuid:' + randomUUID();
    doc.accounts[ACCOUNT] = {
      provider: 'openai', billingMode: 'subscription', clientId: 'oaiapp_' + label,
      accountId: label, callbackPath: '/auth/openai/callback', subject: label, issuer: 'https://auth.openai.com', nonce: randomUUID(),
      extAgentHostId: doc.extAgentHostId, accessToken: 'synthetic-' + label, refreshToken: 'synthetic-refresh',
      expiresAt: Date.now() + 3600_000, scopes: [DIRECT_SCOPE], updatedAt: Date.now(), status: 'ok',
    };
  });
  await switchAccount();
  return { dir, credentialsFile, credential, file, switchAccount, cleanup };
}

test('subscription picker uses visible slugs and display names in account order, ordinary API keeps sorted IDs', async t => {
  const { dir, credential, switchAccount, cleanup } = await setup(t);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: selected }));
  const app = new WebUi(path, 'test-operator', WebUi.paths(path));
  const server = await app.listen('127.0.0.1', 0);
  cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const port = (server.address() as { port: number }).port;
  const local = globalThis.fetch;
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(String(input), RESOURCE + '/models');
    assert.equal(init.method ?? 'GET', 'GET');
    const expected = count++ ? 'second' : 'first';
    assert.ok(new Headers(init.headers).get('authorization') === 'Bearer synthetic-' + expected);
    return Response.json({ models: expected === 'first' ? listed : [] });
  });
  const pick = async () => {
    const result = await local('http://127.0.0.1:' + port + '/api/providers/models', {
      method: 'POST', headers: { authorization: 'Bearer test-operator', 'content-type': 'application/json' },
      body: JSON.stringify({ provider: profile }),
    });
    assert.equal(result.status, 200);
    return result.json();
  };
  assert.deepEqual(await pick(), { billingMode: 'subscription', models: ['z', 'a'],
    modelEntries: [{ slug: 'z', display_name: 'Zed' }, { slug: 'a', display_name: 'Zed' }] });
  await switchAccount('second');
  assert.deepEqual(await pick(), { billingMode: 'subscription', models: [], modelEntries: [] });
  assert.equal(count, 2);
  const regular = async () => Response.json({ data: [{ id: 'z' }, { id: 'a' }] });
  await assert.rejects(remoteModels(profile, regular, credential), /model list/);
  assert.deepEqual(await remoteModels({ ...profile, apiKeyEnv: 'PAID' }, regular, credential), ['a', 'z']);
});

test('embedding, reranking and image routes reject subscription before credential lookup or transport', async t => {
  const { dir, credential } = await setup(t);
  const paths: string[] = [];
  const request: typeof fetch = async (url, init) => {
    paths.push(String(url));
    assert.ok(new Headers(init?.headers).get('authorization') === 'Bearer sk-synthetic');
    return Response.json({ data: [{ embedding: [1], b64_json: 'b2s=' }] });
  };
  const embedding = { ...config().embedding, enabled: true, baseUrl: RESOURCE, apiKeyEnv: CHATGPT, model: 'example' };
  const options = { images: [{ data: Buffer.from('test'), mimeType: 'image/png' }] };
  const image = new ImageClient(embedding, request, credential);
  await assert.rejects(new EmbeddingClient(embedding, request, credential).embed(['x']), /independent API key/);
  await assert.rejects(image.paint('x'), /independent API key/);
  await assert.rejects(image.paint('x', undefined, options), /independent API key/);
  assert.deepEqual(paths, []);
  const paid = { ...embedding, apiKeyEnv: 'PAID' };
  await new EmbeddingClient(paid, request, credential).embed(['x']);
  const regular = new ImageClient(paid, request, credential);
  await regular.paint('x');
  await regular.paint('x', undefined, options);
  assert.deepEqual(paths, ['/embeddings', '/images/generations', '/images/edits'].map(route => RESOURCE + route));
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), 'Example');
  for (const patch of [
    { embedding },
    { embedding: { ...paid, rerank: { enabled: true, model: 'example', apiKeyEnv: CHATGPT } } },
    { embedding: { ...paid, searchRerank: { enabled: true, url: RESOURCE + '/rerank', model: 'example', apiKeyEnv: CHATGPT } } },
    { apps: { drawing: { enabled: true, tokenEnv: CHATGPT, settings: { baseUrl: RESOURCE, model: 'example' } } } },
  ]) {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...raw, ...patch }));
    assert.throws(() => loadConfig(path), /independent API key/);
  }
});

function response(end = 'completed', code = '', tool = false) {
  const item = tool
    ? { type: 'function_call', id: 'fc_1', name: 'qq_main__send_group_msg', call_id: 'call_1',
      arguments: JSON.stringify({ group_id: 100, message: [{ type: 'text', data: { text: 'synthetic' } }] }) }
    : { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
  const events: Record<string, unknown>[] = [
    { type: 'response.created', response: { status: 'in_progress', id: 'resp_1', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', content: [], status: 'in_progress' } },
    tool ? { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments }
      : { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
  ];
  if (end !== 'eof') events.push({ type: 'response.' + end, response: {
    id: 'resp_1', status: end, output: [item],
    ...(end === 'failed' ? { error: { code, message: 'synthetic-private-echo' } } : {}),
    ...(end === 'incomplete' ? { incomplete_details: { reason: code } } : {}),
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 10 } },
  } });
  return new Response(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('Pi sends only Responses payloads with developer instructions and additional tools, paid requests keep sampling', async t => {
  const { credential } = await setup(t);
  const bodies: any[] = [];
  const request: typeof fetch = async (input, init) => {
    assert.equal(String(input), RESOURCE + '/responses');
    assert.equal(init?.method, 'POST');
    bodies.push(JSON.parse(String(init.body)));
    return response();
  };
  const context = normalizeContext({ systemPrompt: 'Test', messages: [{ role: 'user', content: 'Test', timestamp: Date.now() }],
    tools: [{ name: 'test', description: 'local', parameters: Type.Object({}) }] });
  for (const id of ['gpt-4.1', 'gpt-6.2-sol']) {
    const backend = createModelBackend({ ...selected, id }, credential);
    const result = await backend.stream(backend.model, context, { fetch: request, maxTokens: 123, temperature: 1 }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    const body = bodies.at(-1);
    assert.equal(body.model, id);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.ok(body.input.some((i: any) => i.type === 'additional_tools' && i.tools[0]?.name === 'test'));
    assert.ok(body.input.some((i: any) => i.role === 'developer' && i.content === 'Test'));
    assert.ok(!body.input.some((i: any) => i.role === 'system'));
    for (const field of ['tools', 'temperature', 'max_output_tokens', 'prompt_cache_retention']) assert.ok(!(field in body));
    const invalid = await backend.stream(backend.model, context, { fetch: request, onPayload: p => ({ ...p as object, store: true }) }).result();
    assert.equal(invalid.stopReason, 'error');
  }
  assert.equal(bodies.length, 2);
  for (const samplingParams of [{ temperature: 1 }, { model: 'other' }, { stream: false, store: true }]) {
    assert.throws(() => createModelBackend({ ...selected, samplingParams }, credential), /samplingParams/);
  }
  const regular = createModelBackend({ ...selected, apiKeyEnv: 'PAID', samplingParams: { temperature: 0.2 } }, credential);
  await regular.stream(regular.model, context, { fetch: request, maxTokens: 123 }).result();
  assert.equal(bodies.at(-1).temperature, 0.2);
  assert.equal(bodies.at(-1).max_output_tokens, 123);
});

test('only response.completed succeeds, errors do not echo supplier text and never replay a partial stream', async t => {
  const { credential, file } = await setup(t);
  let calls = 0;
  let next = () => response();
  t.mock.method(globalThis, 'fetch', async () => { calls++; return next(); });
  for (const [end, code] of [['incomplete', 'max_output_tokens'], ['eof', ''], ['failed', 'unauthorized']] as const) {
    next = () => response(end, code);
    const before = calls;
    await assert.rejects(testModel(selected, 5000, credential), error => {
      assert.doesNotMatch(String(error), /synthetic-private/);
      return true;
    });
    assert.equal(calls - before, 1);
  }
  next = () => Response.json({ error: { message: 'synthetic-private-echo' } }, { status: 400 });
  await assert.rejects(testModel(selected, 5000, credential), error => {
    assert.doesNotMatch(String(error), /synthetic-private/);
    assert.match(String(error), /400/);
    return true;
  });
  assert.equal(oauthStatus(file).status, 'ok');
});

test('custom subscription pricing uses the exact OpenAI slug independently of capability templates', async t => {
  const { credential } = await setup(t);
  t.mock.method(globalThis, 'fetch', async () => response());
  const custom = { ...selected, api: 'openai-responses' as const, baseUrl: RESOURCE,
    input: ['text' as const, 'image' as const], maxTokens: 8192, contextWindow: 128000, baseModel: 'openai/gpt-4.1-mini' };
  const known = await testModel(custom, 5000, credential);
  assert.equal(known.usage.cost.total, 0.000265);
  const unknown = await testModel({ ...custom, id: 'gpt-4.1-unpriced-example' }, 5000, credential);
  assert.equal(unknown.estimatedCost, null);
  assert.equal(unknown.billingMode, 'subscription');
});

async function brains(t: TestContext, paidReview = false, onSend?: () => Promise<void>) {
  const auth = await setup(t);
  const cfg = config();
  cfg.credentialsFile = auth.credentialsFile;
  cfg.database = join(auth.dir, 'life.sqlite');
  cfg.model = selected;
  cfg.review = { model: paidReview ? { ...selected, apiKeyEnv: 'PAID' } : selected };
  cfg.apps.qq_main!.tools = { allow: ['send_group_msg'], deny: [] };
  cfg.apps.gallery!.enabled = false;
  const store = new Store(cfg.database);
  auth.cleanup.defer(() => { if (store.db.isOpen) store.close(); });
  let sends = 0;
  const social = { execute: async () => { const message_id = -(++sends); await onSend?.(); return { message_id }; } };
  let main!: PiBrain, reviewer!: PiBrain;
  const tools = createTools(cfg, store, social, () => main.thought);
  main = new PiBrain(cfg, store, tools, undefined, undefined, undefined, auth.credential);
  reviewer = new PiBrain(cfg, store, forReview(createTools(cfg, store, social, () => reviewer.thought)), undefined, undefined, undefined, auth.credential, 'review');
  const run = async () => { event(store); await main.run(store.claim(20)!); };
  const review = () => reviewer.review({ batchId: 'r', events: [store.receive({
    key: randomUUID(), kind: 'memory_maintenance', text: 'Review', at: Date.now(), payload: {},
  }, true)!] });
  const report = () => new LifeReader(cfg.database).modelUsage();
  return { ...auth, cfg, store, main, reviewer, run, review, report, sends: () => sends, identity: contextIdentity(cfg, tools) };
}

test('changing the sign-in before an HTTP retry, result delivery or tool dispatch never uses the next account', async t => {
  const f = await brains(t);
  let calls = 0;
  let phase = '401';
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (phase !== 'tool') await f.switchAccount('other');
    if (phase === '401') { phase = 'tool'; return Response.json({}, { status: 401 }); }
    return response('completed', '', true);
  });
  await assert.rejects(f.run);
  assert.equal(calls, 1);
  phase = 'delivery';
  await assert.rejects(f.run);
  assert.equal(calls, 2);
  phase = 'tool';
  f.main.agent.subscribe(async e => { if (e.type === 'tool_execution_start') await f.switchAccount(); });
  await assert.rejects(f.run);
  assert.equal(f.sends(), 0);
  assert.equal(calls, 3);
});

test('incomplete tool calls never run or retry, and unavailable subscriptions spend no call budget', async t => {
  const f = await brains(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return response('incomplete', 'max_output_tokens', true); });
  await assert.rejects(f.run, /incomplete/);
  assert.equal(f.sends(), 0);
  const report = f.report();
  assert.equal(report.totals.success, 0);
  assert.equal(report.totals.errors, 1);
  assert.equal(report.cost?.total, 0.000265);
  await updateOAuth(f.file, doc => { doc.accounts[ACCOUNT]!.quotaUntil = Date.now() + 60_000; });
  await assert.rejects(f.run);
  await assert.rejects(f.review);
  await updateOAuth(f.file, doc => { doc.accounts = {}; doc.generation = randomUUID(); });
  await assert.rejects(f.run);
  assert.equal(calls, 1);
  assert.equal(f.store.dailyCalls(), 1);
});

test('a confirmed 401 retries once and a completed tool runs once, with one subscription charge', async t => {
  const f = await brains(t);
  let calls = 0, grants = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).endsWith('/oauth/token')) {
      grants++;
      return Response.json({ access_token: 'synthetic-replacement', refresh_token: 'synthetic-next', expires_in: 3600, scope: DIRECT_SCOPE });
    }
    if (++calls === 1) return Response.json({}, { status: 401 });
    return response('completed', '', true);
  });
  await f.run();
  assert.equal(f.sends(), 1);
  assert.equal(calls, 2);
  assert.equal(grants, 1);
  assert.equal(f.store.dailyCalls(), 1);
  const report = f.report();
  assert.equal(report.cost?.total, 0.000265);
  const rates = { input: 4, output: 16, cacheRead: 1, cacheWrite: 0 };
  const reader = new LifeReader(f.cfg.database);
  const priced = reader.modelUsage(Date.now(), { pricing: { currency: 'USD', models: { 'openai/gpt-4.1': rates } } });
  assert.equal(priced.cost?.total, 0.00053);
  assert.equal(reader.modelUsage(Date.now(), { pricing: { currency: 'CNY', models: {} } }).cost, null);
  assert.equal(report.topRequests[0]?.billingMode, 'subscription');
  assert.equal(report.modelGroups[0]?.success, 1);
});

test('a streamed quota failure pauses only that subscription, switching releases the pending thought', async t => {
  const f = await brains(t, true);
  let paid = 0, subscribed = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (new Headers(init.headers).get('authorization') === 'Bearer sk-synthetic') { paid++; return response(); }
    return ++subscribed === 1 ? response('failed', 'subscription_sharing_usage_limit_exceeded', true) : response();
  });
  const runtime = new LifeRuntime(f.cfg, f.store, f.main, f.reviewer);
  try {
    event(f.store);
    runtime.start();
    await runtime.idle();
    assert.equal(f.sends(), 0);
    const failed = f.report();
    assert.equal(failed.totals.errors, 1);
    assert.equal(failed.totals.success, 0);
    assert.equal(failed.totals.input, 90);
    assert.equal(failed.cost?.total, 0.000265);
    const pause = oauthStatus(f.file);
    assert.ok(pause.quotaExceeded && pause.backoffUntil! > Date.now() + 890_000);
    assert.equal(pause.quotaUntil, undefined);
    assert.equal(pause.rateLimitUntil, undefined);
    assert.equal(runtime.inspectTasks().retryAfter, pause.backoffUntil);
    assert.equal(pause.status, 'ok');
    f.cfg.memory.reflectionEveryEvents = 1;
    for (let i = 0; i < 4; i++) {
      const item = f.store.claim(10);
      if (item) f.store.acknowledge(item.batchId);
      event(f.store, 'next ' + i);
    }
    await runtime.tick();
    await runtime.idle();
    assert.equal(paid, 1);
    assert.equal(subscribed, 1);
    assert.equal(f.store.dailyCalls(), 2);
    assert.equal(f.report().modelGroups.find(g => g.owner === 'review')?.billingMode, undefined);
    await f.switchAccount('second');
    await runtime.tick();
    await runtime.idle();
    assert.equal(runtime.inspectTasks().retryAfter, null);
    assert.equal(subscribed, 2);
  } finally { await runtime.stop(); }
});

test('evaluation history keeps subscription attribution and a multi-run eval cannot switch accounts', async t => {
  const { credential, dir, switchAccount } = await setup(t);
  const cfg = config();
  cfg.model = selected;
  const options = { credential, config: cfg, caseIds: ['silence_chorus'] };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 2) await switchAccount('other');
    return response();
  });
  const report = await evalModel(options);
  const history = new EvalHistoryStore(join(dir, 'history.json'));
  history.record('main', report);
  assert.equal(history.list()[0]?.billingMode, 'subscription');
  assert.match(formatEvalMarkdown(report), /subscription/);
  await assert.rejects(evalModel({ ...options, runs: 2 }), /session changed/);
  assert.equal(calls, 2);
});

test('short rate limits and unavailable usage are transient and never mark the plan exhausted', async t => {
  const f = await setup(t);
  let code = 'rate_limit_exceeded';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (code === 'rate_limit_exceeded') return Response.json({ error: { code } }, { status: 429 });
    return response('failed', code);
  });
  await assert.rejects(testModel(selected, 5000, f.credential), /rate limited/);
  await assert.rejects(testModel(selected, 5000, f.credential), /temporarily paused/);
  assert.equal(calls, 1);
  assert.equal(oauthStatus(f.file).quotaExceeded, false);
  await f.switchAccount('second');
  code = 'subscription_sharing_usage_unavailable';
  await assert.rejects(testModel(selected, 5000, f.credential), /temporarily unavailable/);
  assert.equal(calls, 2);
  assert.equal(oauthStatus(f.file).quotaExceeded, false);
});

test('background compaction uses only its selected subscription and never retries a truncated stream', async t => {
  const f = await setup(t);
  const cfg = config();
  cfg.credentialsFile = f.credentialsFile;
  cfg.database = join(f.dir, 'compact.sqlite');
  cfg.model = { ...selected, apiKeyEnv: 'PAID' };
  cfg.compaction.model = { ...selected, id: 'gpt-4.1-mini' };
  cfg.compaction.contextTokens = 131072;
  cfg.limits.contextTokens = 64000;
  cfg.compaction.keepRecentTokens = 1500;
  cfg.compaction.summaryMaxTokens = 512;
  cfg.compaction.retries = 2;
  const store = new Store(cfg.database);
  f.cleanup.defer(() => store.close());
  let main!: PiBrain;
  const tools = createTools(cfg, store, { execute: async () => { throw new Error('Unexpected action'); } }, () => main.thought);
  main = new PiBrain(cfg, store, tools, undefined, undefined, undefined, f.credential);
  let summaries = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const summary = JSON.parse(String(init.body)).model === cfg.compaction.model?.id;
    const auth = new Headers(init.headers).get('authorization');
    assert.ok(auth === (summary ? 'Bearer synthetic-first' : 'Bearer sk-synthetic'));
    if (summary && ++summaries === 1) return response('incomplete', 'max_output_tokens');
    return response();
  });
  for (let i = 0; i < 5; i++) {
    event(store, 'context ' + i + ' repeat'.repeat(2000));
    await main.run(store.claim(20)!);
  }
  cfg.compaction.idleRatio = 0.001;
  await assert.rejects(main.consolidate(), /incomplete/);
  assert.equal(summaries, 1);
  await main.consolidate();
  assert.equal(summaries, 2);
  const report = new LifeReader(cfg.database).modelUsage();
  const group = report.modelGroups.find(item => item.purpose === 'compaction')!;
  assert.equal(group.billingMode, 'subscription');
  assert.equal(group.success, 1);
  assert.equal(group.errors, 1);
  assert.equal(group.estimatedCost, 0.000106);
  assert.equal(report.modelGroups.find(item => item.purpose === 'thought')?.billingMode, undefined);
  assert.equal(report.totals.calls, 7);
});

test('unpriced subscription slugs stay unknown and small catalog estimates survive aggregation', async t => {
  const f = await brains(t);
  for (const [model, total] of [['new-slug', 0], ['small', 0.0000001], ['small', 0.0000001]] as const) {
    f.store.log('model_request_finished', {
      callId: f.store.chargeCall(randomUUID(), null), owner: 'main', purpose: 'thought', provider: 'openai',
      api: 'openai-responses', model, billingMode: 'subscription', status: 'success',
      usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total } },
    });
  }
  const report = f.report();
  assert.equal(report.cost?.unpricedCalls, 1);
  assert.equal(report.cost?.total, 0.0000002);
  assert.equal(report.modelGroups.find(g => g.model === 'new-slug')?.estimatedCost, null);
  assert.equal(report.modelGroups.find(g => g.model === 'small')?.estimatedCost, 0.0000002);
  assert.equal(report.byPurpose.find(g => g.purpose === 'thought')?.estimatedCost, 0.0000002);
});

test('subscription requests retain the captured account across asynchronous payload transforms even when generation is unchanged', async t => {
  const f = await setup(t);
  const backend = createModelBackend(selected, f.credential);
  const context = normalizeContext({ messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] });
  let sends = 0;
  const reply = await backend.stream(backend.model, context, {
    async onPayload() {
      await updateOAuth(f.file, doc => { doc.accounts[ACCOUNT]!.accountId = 'different'; });
    },
    fetch: async () => { sends++; return response(); },
  }).result();
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage!, /session changed/);
  assert.equal(sends, 0);
});

test('a parallel limit blocks new calls but does not invalidate a completed result from the same registration', async t => {
  const f = await brains(t);
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    sent++;
    await updateOAuth(f.file, doc => { doc.accounts[ACCOUNT]!.quotaUntil = Date.now() + 60_000; });
    return response('completed', '', true);
  });
  await f.run();
  assert.equal(f.sends(), 1);
  assert.equal(f.report().totals.success, 1);
  await assert.rejects(f.review, /usage limit/);
  assert.equal(sent, 1);
  assert.equal(f.store.dailyCalls(), 1);
});

test('response failures publish only safe diagnostics, persist the provider hint and preserve measured counts', async t => {
  const f = await brains(t);
  const requestId = 'req_0123456789abcdef';
  const code = 'subscription_sharing_usage_limit_exceeded';
  const data = JSON.stringify({ type: 'response.failed', response: {
    error: { code, param: 'model', message: 'synthetic-first' },
    usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 10, extra: 'synthetic-first' },
      output_tokens: 10, output_tokens_details: { reasoning_tokens: 3 }, echo: 'synthetic-first' },
  } });
  t.mock.method(globalThis, 'fetch', async () => new Response('data: ' + data + '\r\n\r\n', {
    headers: { 'content-type': 'text/event-stream', 'retry-after': '120', 'x-request-id': requestId },
  }));
  await assert.rejects(f.run, error => {
    const diagnostic = String(error);
    assert.ok(diagnostic.includes(code) && diagnostic.includes('model') && diagnostic.includes(requestId));
    assert.ok(!diagnostic.includes('synthetic-first'));
    return true;
  });
  const status = oauthStatus(f.file);
  assert.ok(status.quotaExceeded && status.quotaUntil! > Date.now() + 115_000);
  assert.equal(status.retryAt, status.quotaUntil);
  assert.equal(status.backoffUntil, undefined);
  const report = f.report();
  assert.equal(report.totals.reasoning, 3);
  assert.equal(report.totals.errors, 1);
  assert.equal(report.cost?.total, 0.000265);
  assert.ok(!JSON.stringify(f.store.logs()).includes('synthetic-first'));
});

test('expired grants waiting on earliest refresh and identity-only registrations cannot use paid traffic or call budget', async t => {
  const f = await brains(t);
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async () => { sent++; return response(); });
  const until = Date.now() + 90_000;
  await updateOAuth(f.file, doc => {
    const a = doc.accounts[ACCOUNT]!;
    a.expiresAt = Date.now() - 1;
    a.earliestRefreshAt = until;
  });
  assert.equal(oauthStatus(f.file).retryAt, until);
  assert.equal(oauthStatus(f.file).quotaExceeded, false);
  await assert.rejects(f.run, /expired/);
  await updateOAuth(f.file, doc => {
    Object.assign(doc.accounts[ACCOUNT]!, { status: 'plan_disabled', scopes: ['openid'], accessToken: undefined });
  });
  await assert.rejects(f.run, /reconsent/);
  await assert.rejects(f.review, /reconsent/);
  await assert.rejects(remoteModels(profile, fetch, f.credential), /reconsent/);
  assert.equal(sent, 0);
  assert.equal(f.store.dailyCalls(), 0);
});

async function sendBatch(...texts: string[]) {
  const events = (await response('completed', '', true).text()).trim().split('\n\n')
    .map(record => JSON.parse(record.split('data: ')[1]!));
  const items = texts.map((text, index) => ({
    ...events[3].item, id: 'fc_' + index, call_id: 'call_' + index,
    arguments: JSON.stringify({ group_id: 100, message: [{ type: 'text', data: { text } }] }),
  }));
  const sequence = [events[0], ...items.flatMap((item, output_index) => [
    { ...events[1], output_index, item: { ...item, arguments: '', status: 'in_progress' } },
    { ...events[2], output_index, item_id: item.id, delta: item.arguments },
    { ...events[3], output_index, item },
  ]), { type: 'response.completed', response: { ...events[4].response, output: items } }];
  return new Response(sequence.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

for (const timing of ['switch', 'logout', 'downgrade', 'receipt', 'unknown', 'after-checkpoint']) {
  test('subscription interruption preserves a delivered observation and receipt across restart: ' + timing, async t => {
    const entered = deferred(), release = deferred();
    const f = await brains(t, false, async () => {
      entered.resolve();
      await release.promise;
      if (timing === 'unknown') throw new Error('Lost the response after dispatch');
    });
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => sendBatch('reply ' + ++calls));
    if (timing === 'receipt') f.main.agent.subscribe(async e => {
      if (e.type === 'tool_execution_end') {
        assert.equal(f.store.actions()[0]?.status, 'success');
        await f.switchAccount('second');
      }
    });
    const rt = new LifeRuntime(f.cfg, f.store, f.main);
    const first = event(f.store);
    rt.start();
    try {
      await entered.promise;
      if (timing === 'switch' || timing === 'unknown') await f.switchAccount('second');
      if (timing === 'logout' || timing === 'downgrade') {
        await updateOAuth(f.file, doc => {
          doc.generation = randomUUID();
          Object.assign(doc.accounts[ACCOUNT]!, { scopes: [], status: timing === 'logout' ? 'signed_out' : 'plan_disabled', accessToken: undefined });
        });
      }
      release.resolve();
      await rt.idle();
      if (timing === 'after-checkpoint') await f.switchAccount('second');
      assert.equal(f.store.event(first.id)?.status, 'processed');
      assert.equal(f.store.pending(), 0);
      const action = f.store.actions()[0]!;
      const outcome = timing === 'unknown' ? 'unknown' : 'success';
      assert.equal(action.status, outcome);
      const checkpoint = f.store.loadContext(f.identity)!;
      const receipt = checkpoint.messages.find(m => m.role === 'toolResult');
      assert.ok(receipt && JSON.stringify(receipt.content).includes(action.id));
      assert.match(JSON.stringify(receipt.content), new RegExp(outcome));
      await rt.tick();
      await rt.idle();
      assert.equal(f.sends(), 1);
      assert.equal(calls, 1);
    } finally { release.resolve(); await rt.stop(); }
    await f.switchAccount('fresh');
    f.store.close();
    const reopened = new Store(f.cfg.database);
    let next!: PiBrain;
    const tools = createTools(f.cfg, reopened, { execute: async () => { throw new Error('Unexpected action'); } }, () => next.thought);
    next = new PiBrain(f.cfg, reopened, tools, undefined, undefined, undefined, f.credential);
    const restarted = new LifeRuntime(f.cfg, reopened, next);
    try {
      restarted.start(); await restarted.idle();
      assert.equal(reopened.pending(), 0);
      assert.equal(reopened.actions().length, 1);
      assert.equal(reopened.actions()[0]?.status, timing === 'unknown' ? 'unknown' : 'success');
      assert.equal(calls, 1);
    } finally { await restarted.stop(); reopened.close(); }
  });
}

test('a stale multi-tool turn keeps only dispatched actions, leaving new steering pending for the new session', async t => {
  const entered = deferred(), release = deferred();
  const f = await brains(t, false, async () => { entered.resolve(); await release.promise; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? sendBatch('already delivered', 'never dispatch') : response());
  const rt = new LifeRuntime(f.cfg, f.store, f.main);
  const first = event(f.store, 'first');
  rt.start();
  try {
    await entered.promise;
    const later = event(f.store, 'later', 200);
    await rt.tick();
    await f.switchAccount('fresh');
    release.resolve();
    await rt.idle();
    assert.equal(f.sends(), 1);
    assert.equal(f.store.event(first.id)?.status, 'processed');
    assert.equal(f.store.event(later.id)?.status, 'pending');
    const saved = JSON.stringify(f.store.loadContext(f.identity)!.messages);
    assert.match(saved, /already delivered/);
    assert.doesNotMatch(saved, /never dispatch/);
    await rt.tick(); await rt.idle();
    assert.equal(calls, 2);
    assert.equal(f.store.pending(), 0);
    assert.equal(f.sends(), 1);
  } finally { release.resolve(); await rt.stop(); }
});

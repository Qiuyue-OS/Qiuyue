import { handleControl } from '../../src/control.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fauxAssistantMessage, fauxToolCall, normalizeContext } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import type { ModelConfig } from '../../src/model-config.js';
import { createModelBackend } from '../../src/model.js';
import { Credentials } from '../../src/credentials.js';
import { ACCOUNT, CHATGPT, DIRECT_SCOPE, RESOURCE, oauthStatus, updateOAuth } from '../../src/oauth-store.js';
import { subscriptionFetch } from '../../src/oauth-openai.js';
import { remoteModels, testModel } from '../../src/webui/providers.js';
import { WebUi } from '../../src/webui/server.js';
import { EmbeddingClient } from '../../src/embedding.js';
import { ImageClient } from '../../src/apps/drawing/index.js';
import { loadConfig } from '../../src/config.js';
import { config, createTools, event, deferred } from '../helpers/runtime.js';
import { PiBrain, contextIdentity } from '../../src/brain.js';
import { LifeRuntime } from '../../src/runtime.js';
import { Store } from '../../src/store.js';
import { LifeReader } from '../../src/webui/reader.js';
import { forReview } from '../../src/tools.js';
import { evalModel, formatEvalMarkdown } from '../../src/eval.js';
import { EvalHistoryStore } from '../../src/webui/workbench.js';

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
      body: JSON.stringify({ provider: profile, secretRevision: new Credentials({ file: join(dir, 'credentials.json') }).revision }),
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
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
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

function response(end = 'completed', code = '', tool: boolean | 'activity' = false, text = 'OK') {
  const item = tool
    ? { type: 'function_call', id: 'fc_1', name: tool === 'activity' ? 'set_activity' : 'chat_main__send_message', call_id: 'call_1',
      arguments: JSON.stringify(tool === 'activity' ? { activity: 'reading quietly' } : { group_id: 100, message: [{ type: 'text', data: { text: 'synthetic' } }] }) }
    : { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
  const events: Record<string, unknown>[] = [
    { type: 'response.created', response: { status: 'in_progress', id: 'resp_1', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', content: [], status: 'in_progress' } },
    tool ? { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments }
      : { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text },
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

test('Pi and OpenAI stream headerless subscription deltas before EOF and require completion', { timeout: 10_000 }, async t => {
  const { credential } = await setup(t);
  const backend = createModelBackend(selected, credential);
  const context = normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: 1 }] });
  for (const end of ['completed', 'incomplete', 'eof', 'failed', 'invalid']) {
    let calls = 0, done = 0, errors = 0, observed = 0, text = '';
    const marker = randomUUID(), delta = deferred();
    const stream = backend.stream(backend.model, context, {
      fetch: async (url, init) => {
        calls++;
        assert.ok(String(url) === RESOURCE + '/responses' && init?.method === 'POST');
        if (end === 'invalid') return new Response(Buffer.from('<html>' + marker));
        const upstream = response(end, end === 'incomplete' ? 'max_output_tokens' : 'subscription_sharing_unsupported_capability');
        if (end !== 'completed') return new Response(upstream.body);
        // Withhold the terminal events until Pi has delivered text to its caller.
        const data = await upstream.text();
        const split = data.indexOf('event: response.output_item.done');
        return new Response(new ReadableStream({ async start(c) {
          c.enqueue(Buffer.from(data.slice(0, split)));
          await delta.promise;
          c.enqueue(Buffer.from(data.slice(split)));
          c.close();
        } }));
      },
      onProviderStreamEvent() { observed++; },
    });
    for await (const event of stream) {
      if (event.type === 'text_delta') { text += event.delta; delta.resolve(); }
      if (event.type === 'done') done++;
      if (event.type === 'error') errors++;
    }
    const result = await stream.result();
    assert.deepEqual([calls, done, errors], end === 'completed' ? [1, 1, 0] : [1, 0, 1]);
    assert.equal(observed, end === 'invalid' ? 0 : end === 'eof' ? 4 : 5);
    if (end === 'completed') {
      assert.equal(result.stopReason, 'stop');
      assert.ok(text === 'OK' && result.content.length === 1 && result.content[0]?.type === 'text' && result.content[0].text === text);
      assert.equal(result.usage.totalTokens, 110);
    } else {
      assert.equal(result.stopReason, 'error');
      assert.equal(result.content.length, 0);
      const expected = { failed: 'subscription_sharing_unsupported_capability', incomplete: 'incomplete',
        eof: 'without response.completed', invalid: 'HTTP 502' }[end];
      assert.ok(expected && result.errorMessage?.includes(expected));
      if (end === 'invalid') assert.ok(result.errorMessage?.includes('sse=unrecognized'));
      assert.ok(!JSON.stringify(result).includes(marker) && !JSON.stringify(result).includes('synthetic-private'));
    }
  }
});

test('a resident thought can receive its tool declarations in a large headerless first event', async t => {
  const f = await setup(t);
  const cfg = config();
  cfg.credentialsFile = f.credentialsFile;
  cfg.database = join(f.dir, 'life.sqlite');
  cfg.model = { ...selected, api: 'openai-responses', baseUrl: RESOURCE, input: ['text', 'image'], contextWindow: 262144, maxTokens: 8192 };
  const store = new Store(cfg.database);
  f.cleanup.defer(() => store.close());
  let main!: PiBrain, calls = 0, actions = 0, large = false;
  const tools = createTools(cfg, store, { execute: async () => { actions++; throw new Error(); } }, () => main.thought);
  main = new PiBrain(cfg, store, tools, undefined, undefined, undefined, f.credential);
  let text = '', finishes = 0, executions = 0;
  main.agent.subscribe(e => {
    if (e.type === 'message_update' && e.assistantMessageEvent.type === 'text_delta') text += e.assistantMessageEvent.delta;
    if (e.type === 'message_end' && e.message.role === 'assistant' && e.message.stopReason === 'stop') finishes++;
    if (e.type === 'tool_execution_start') executions++;
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls++;
    assert.ok(String(url) === RESOURCE + '/responses' && init.method === 'POST');
    const { input } = JSON.parse(String(init.body));
    const declarations = input.find((item: { type: string }) => item.type === 'additional_tools').tools;
    assert.equal(declarations.length, tools.declared().length);
    // A Response can contain all tool schemas. Neither the event type nor the
    // response status is guaranteed to precede them in the serialized JSON.
    // Cross the stream boundary independently of the current number of installed tools.
    const instructions = 'x'.repeat(64 * 1024);
    const first = { response: { instructions, tools: declarations, status: 'in_progress', id: 'resp_1', output: [] }, type: 'response.created' };
    const frame = Buffer.from('data: ' + JSON.stringify(first) + '\r\n\r\n');
    large = frame.length > 64 * 1024;
    const rest = (await response().text()).split('\n\n').slice(1).join('\n\n');
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(frame.subarray(0, 65535));
      c.enqueue(Buffer.concat([frame.subarray(65535), Buffer.from(rest)]));
      c.close();
    } }));
  });
  for (let i = 0; i < 12; i++) event(store, 'x'.repeat(8192));
  const success = await main.run(store.claim(20)!).then(() => true, () => false);
  assert.deepEqual([large, calls, actions, executions], [true, 1, 0, 0]);
  assert.ok(success && text === 'OK');
  assert.equal(finishes, 1);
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
  cfg.apps.chat_main!.tools = { allow: ['send_message'], deny: [] };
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

const privateDetails = ['synthetic-bearer-token', 'private-account-id', '/home/private-operator/credentials.json', 'https://private.invalid/path?secret=private-query'];
const privateMessage = privateDetails.join(' ');
const transportError = (code: string) => Object.assign(new Error(privateMessage), { code });
const failedCancellation = (error: Error) => new Response(new ReadableStream({ cancel() { throw error; } }), { status: 401 });

test('subscription 503s expose only the stage and an allowlisted cause, including nested and aggregate errors', async t => {
  const { credential } = await setup(t);
  let fault: Error;
  let grants = 0;
  t.mock.method(globalThis, 'fetch', async () => { grants++; throw fault; });
  const cases = [
    ['timeout', new DOMException(privateMessage, 'TimeoutError')],
    ['timeout', transportError('UND_ERR_CONNECT_TIMEOUT')],
    ['timeout', transportError('ETIMEDOUT')],
    ['refused', transportError('ECONNREFUSED')],
    ['reset', transportError('ECONNRESET')],
    ['dns', transportError('EAI_AGAIN')],
    ['dns', transportError('ENOTFOUND')],
    ['tls', transportError('ERR_TLS_CERT_ALTNAME_INVALID')],
    ['tls', transportError('UNABLE_TO_VERIFY_LEAF_SIGNATURE')],
    ['proxy', transportError('UND_ERR_PRX_TLS')],
    ['proxy', transportError('UND_ERR_SOCKS5_AUTH_FAILED')],
    ['internal', Object.assign(transportError(privateMessage), { message: 'timeout ECONNRESET ' + privateMessage })],
  ] as const;
  for (const stage of ['token', 'connect', 'response']) for (const [cause, error] of cases) {
    const unknown = transportError(privateMessage);
    unknown.cause = unknown;
    fault = new TypeError(privateMessage, { cause: new AggregateError([unknown, new Error(privateMessage, { cause: error })], privateMessage) });
    grants = 0;
    let calls = 0;
    const send = subscriptionFetch(credential, async () => {
      calls++;
      if (stage === 'token') return new Response(null, { status: 401 });
      if (stage === 'response') return failedCancellation(fault);
      throw fault;
    });
    const reply = await send(RESOURCE + '/responses', { method: 'POST' });
    assert.deepEqual([calls, grants, reply.status, reply.headers.get('x-should-retry')], [1, Number(stage === 'token'), 503, 'false']);
    assert.deepEqual(await reply.json(), { error: {
      status: 503, code: 'chatgpt_request_failed', message: `ChatGPT service unavailable. Try again later. stage=${stage} cause=${cause}`,
    } });
  }
});

test('a lost token response keeps its cause and never repeats an accepted grant', async t => {
  const { credential, file } = await setup(t);
  let grants = 0, calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    grants++;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from('{"access_token":"')); },
      pull(controller) { controller.error(new TypeError(privateMessage, { cause: transportError('UND_ERR_SOCKET') })); },
    }));
  });
  const request = subscriptionFetch(credential, async () => { calls++; return new Response(null, { status: 401 }); });
  const reply = await request(RESOURCE + '/models');
  assert.equal(reply.status, 503);
  const text = await reply.text();
  assert.match(text, /stage=token cause=reset/);
  for (const secret of privateDetails) assert.ok(!text.includes(secret));
  assert.equal(oauthStatus(file).recovery, 'refresh_unknown');
  assert.equal((await subscriptionFetch(credential)(RESOURCE + '/models')).status, 401);
  assert.deepEqual([calls, grants], [1, 1]);
});

test('subscription grant, client, quota, session and caller cancellation keep their exact answers', async t => {
  const { credential, file, switchAccount } = await setup(t);
  const call = (send: typeof fetch) => send(RESOURCE + '/responses', { method: 'POST' });
  const expectFailure = async (reply: Response, status: number, code: string, message: string) => {
    assert.equal(reply.status, status);
    assert.equal(reply.headers.get('x-should-retry'), 'false');
    assert.deepEqual(await reply.json(), { error: { status, code, message } });
  };
  const stop = new AbortController();
  const cancel = subscriptionFetch(credential, async () => { stop.abort(privateMessage); throw transportError('ETIMEDOUT'); });
  await assert.rejects(cancel(RESOURCE + '/responses', { method: 'POST', signal: stop.signal }),
    { name: 'AbortError', message: 'ChatGPT request cancelled.' });
  const changed = subscriptionFetch(credential, async () => { await switchAccount('next'); return new Response(); });
  await expectFailure(await call(changed), 401, 'reauth_required', 'ChatGPT session changed. Start a new request.');
  const until = Date.now() + 60_000;
  await updateOAuth(file, doc => { doc.accounts[ACCOUNT]!.quotaUntil = until; });
  await expectFailure(await call(subscriptionFetch(credential)), 429, 'temporarily_unavailable',
    `ChatGPT subscription usage limit reached (retry after ${until}). See https://chatgpt.com/settings/usage`);
  await switchAccount();
  let code = 'invalid_client';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: code, error_description: privateMessage }, { status: 400 }));
  const denied = subscriptionFetch(credential, async () => new Response(null, { status: 401 }));
  await expectFailure(await call(denied), 400, 'invalid_client', 'Invalid ChatGPT client configuration.');
  code = 'invalid_grant';
  await expectFailure(await call(denied), 401, 'reauth_required', 'Sign in again with ChatGPT using qiuyue auth openai login.');
});

for (const [stage, cause, code] of [
  ['token', 'dns', 'ENOTFOUND'], ['connect', 'timeout', 'UND_ERR_CONNECT_TIMEOUT'], ['response', 'reset', 'ECONNRESET'],
] as const) test(`subscription ${stage} failure reaches thought_error and overview without provider text`, async t => {
  const f = await brains(t);
  const path = join(f.dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: selected, database: f.cfg.database, socket: 'test.sock' }));
  const app = new WebUi(path, 'test-operator', WebUi.paths(path));
  const server = await app.listen('127.0.0.1', 0);
  f.cleanup.defer(async () => { app.close(); server.closeAllConnections(); await server[Symbol.asyncDispose](); });
  const local = globalThis.fetch;
  if (stage === 'token') await updateOAuth(f.file, doc => { doc.accounts[ACCOUNT]!.expiresAt = Date.now() + 60_000; });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(String(url));
    const fault = new TypeError(privateMessage, { cause: transportError(code) });
    if (stage === 'response') return failedCancellation(fault);
    throw fault;
  });
  f.cfg.limits.tickMs = 100_000;
  const runtime = new LifeRuntime(f.cfg, f.store, f.main, f.reviewer);
  try {
    event(f.store);
    runtime.start();
    await runtime.idle();
    assert.equal(requests.length, 1);
    assert.ok(requests[0]!.endsWith(stage === 'token' ? '/oauth/token' : '/responses'));
    const trace = f.store.logs(100);
    const errors = trace.filter(row => row.kind === 'thought_error');
    assert.equal(errors.length, 1);
    const message = (errors[0]!.data as { message: string }).message;
    assert.ok(message.includes(`stage=${stage} cause=${cause}`) && message.includes('HTTP 503'), message);
    const port = (server.address() as { port: number }).port;
    const result = await local(`http://127.0.0.1:${port}/api/overview`, { headers: { authorization: 'Bearer test-operator' } });
    assert.equal(result.status, 200);
    const overview = await result.json();
    const diagnostic = overview.runtimeErrors[0];
    assert.equal(diagnostic.source, 'thought_error');
    assert.equal(diagnostic.safeDetail, message);
    assert.ok(['network', 'server_error'].includes(diagnostic.errorCategory));
    for (const secret of privateDetails) assert.ok(!JSON.stringify([trace, overview]).includes(secret));
  } finally { await runtime.stop(); }
});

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
    assert.equal(f.store.status().health.state, 'retrying');
    assert.equal(f.store.status().health.resumesAt, pause.backoffUntil);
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

for (const header of [false, true]) test(`response failures preserve safe diagnostics, cooldown and usage, SSE header=${header}`, async t => {
  const f = await brains(t);
  const requestId = 'req_0123456789abcdef';
  const code = 'subscription_sharing_usage_limit_exceeded';
  const data = JSON.stringify({ type: 'response.failed', response: {
    error: { code, param: 'model', message: 'synthetic-first' },
    usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 10, extra: 'synthetic-first' },
      output_tokens: 10, output_tokens_details: { reasoning_tokens: 3 }, echo: 'synthetic-first' },
  } });
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('data: ' + data + '\r\n\r\n'), {
    headers: { ...(header && { 'content-type': 'text/event-stream' }), 'retry-after': '120', 'x-request-id': requestId },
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

for (const [status, code] of [
  [403, 'subscription_sharing_user_not_eligible'],
  [400, 'subscription_sharing_unsupported_capability'],
  [503, 'subscription_sharing_usage_unavailable'],
] as const) {
  test(`automatic subscription recovery distinguishes HTTP ${status} without consuming unrelated budgets`, async t => {
    const f = await brains(t, true);
    f.cfg.limits.tickMs = 100_000;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    let attempts = 0, reviews = 0;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const key = new Headers(init.headers).get('authorization');
      if (key === 'Bearer sk-synthetic') { reviews++; return response(); }
      attempts++;
      if (key === 'Bearer synthetic-second' || (status === 503 && attempts > 1)) return response();
      return Response.json({ error: { code, message: 'synthetic-first', param: 'model' } }, { status });
    });
    const rt = new LifeRuntime(f.cfg, f.store, f.main, f.reviewer);
    try {
      const original = event(f.store);
      rt.start(); await rt.idle();
      for (let i = 0; i < 2; i++) {
        t.mock.timers.tick(31_000); await rt.tick(); await rt.idle();
      }
      assert.equal(attempts, status === 503 ? 2 : 1);
      assert.equal(f.store.dailyCalls(), attempts);
      assert.equal(f.store.event(original.id)?.status, status === 503 ? 'processed' : 'pending');
      assert.equal(oauthStatus(f.file).status, 'ok');
      if (status !== 503) {
        f.cfg.memory.reflectionEveryEvents = 1;
        f.store.setSetting('substantiveProcessedTotal', 4);
        await rt.tick(); await rt.idle();
        assert.equal(reviews, 1);
        await f.switchAccount('second');
        await rt.tick(); await rt.idle();
        assert.equal(attempts, 2);
        assert.equal(f.store.pending(), 0);
      }
    } finally { await rt.stop(); }
  });
}

for (const header of [false, true]) test(`SSE error and HTTP 503 retain safe provider diagnostics, SSE header=${header}`, async t => {
  const f = await setup(t);
  const id = 'req_aabbccdd11223344';
  const code = 'subscription_sharing_usage_unavailable';
  const detail = { code, param: 'tools', message: 'synthetic-first' };
  let stream = true;
  t.mock.method(globalThis, 'fetch', async () => stream
    ? new Response(Buffer.from('event: error\ndata: ' + JSON.stringify({ type: 'error', ...detail }) + '\n\n'), {
      headers: { ...(header && { 'content-type': 'text/event-stream' }), 'x-request-id': id },
    })
    : Response.json({ error: detail }, { status: 503, headers: { 'x-request-id': id } }));
  const verify = (error: unknown) => {
    const text = String(error);
    assert.ok(text.includes(code) && text.includes(id) && text.includes('tools'));
    if (!stream) assert.match(text, /503/);
    assert.doesNotMatch(text, /synthetic-first|without response.completed/);
    return true;
  };
  await assert.rejects(testModel(selected, 5000, f.credential), verify);
  stream = false;
  await assert.rejects(testModel(selected, 5000, f.credential), verify);
  await assert.rejects(remoteModels(profile, fetch, f.credential), verify);
});

test('subscription trial estimate follows configured prices and currency with explicit provenance', async t => {
  const f = await setup(t);
  t.mock.method(globalThis, 'fetch', async () => response());
  const rates = { input: 4, output: 16, cacheRead: 1, cacheWrite: 0 };
  const trial = (currency: string, models: Record<string, typeof rates>) =>
    testModel(selected, 5000, f.credential, { pricing: { currency, models } });
  const catalog = await trial('USD', {});
  assert.equal(catalog.estimatedCost, .000265);
  assert.equal(catalog.currency, 'USD');
  assert.equal(catalog.priceSource, 'catalog');
  const priced = await trial('USD', { 'openai/gpt-4.1': rates });
  assert.equal(priced.estimatedCost, .00053);
  assert.equal(priced.priceSource, 'configured');
  const missing = await trial('CNY', {});
  assert.equal(missing.estimatedCost, null);
  assert.equal(missing.currency, 'CNY');
  assert.equal(missing.priceSource, null);
});

for (const newer of [false, true]) test(`repeated 401 keeps the active grant and safe diagnostic, concurrent rotation=${newer}`, async t => {
  const f = await setup(t);
  const id = 'req_fedcba9876543210';
  let grants = 0, calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/oauth/token')) {
      grants++;
      return Response.json({ access_token: 'synthetic-rotation', refresh_token: 'synthetic-renewed', scope: DIRECT_SCOPE, expires_in: 3600 });
    }
    if (++calls === 2 && newer) await updateOAuth(f.file, doc => { doc.accounts[ACCOUNT]!.accessToken = 'synthetic-latest'; });
    if (calls > 2) {
      assert.ok(new Headers(init.headers).get('authorization') === 'Bearer synthetic-' + (newer ? 'latest' : 'rotation'));
      return response();
    }
    return Response.json({ error: { code: 'subscription_sharing_invalid_user', message: 'synthetic-rotation' } },
      { status: 401, headers: { 'x-request-id': id } });
  });
  await assert.rejects(testModel(selected, 5000, f.credential), error => {
    const text = String(error);
    assert.ok(text.includes('401') && text.includes(id) && text.includes('subscription_sharing_invalid_user'));
    assert.doesNotMatch(text, /sign in again|synthetic-/i);
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(oauthStatus(f.file).status, 'ok');
  assert.equal((await testModel(selected, 5000, f.credential)).stopReason, 'stop');
  assert.equal(grants, 1);
});

test('with the main plan paused, idle compaction still uses only its explicitly selected independent key', async t => {
  const f = await setup(t);
  const cfg = config();
  cfg.credentialsFile = f.credentialsFile;
  cfg.model = selected;
  cfg.limits.contextTokens = 64000;
  Object.assign(cfg.compaction, { idleAfterMs: 0, contextTokens: 131072, keepRecentTokens: 1500,
    summaryMaxTokens: 512, model: { ...selected, id: 'gpt-4.1-mini', apiKeyEnv: 'PAID' } });
  const store = new Store(':memory:');
  f.cleanup.defer(() => store.close());
  let main!: PiBrain;
  const tools = createTools(cfg, store, { execute: async () => { throw new Error('unexpected'); } }, () => main.thought);
  main = new PiBrain(cfg, store, tools, undefined, undefined, undefined, f.credential);
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (++attempts > 5) {
      assert.ok(new Headers(init.headers).get('authorization') === 'Bearer sk-synthetic');
      assert.equal(JSON.parse(String(init.body)).model, 'gpt-4.1-mini');
    }
    return response();
  });
  for (let i = 0; i < 5; i++) {
    event(store, 'context ' + i + ' repeat'.repeat(2000));
    await main.run(store.claim(20)!);
  }
  cfg.compaction.idleRatio = .001;
  await updateOAuth(f.file, doc => { doc.accounts[ACCOUNT]!.quotaUntil = Date.now() + 60_000; });
  const rt = new LifeRuntime(cfg, store, main);
  try {
    rt.start(); await rt.idle(); await rt.tick(); await rt.idle();
    assert.equal(attempts, 6);
    assert.ok(store.logs().some(log => log.kind === 'context_summary_completed'));
  } finally { await rt.stop(); }
});

test('a corrected model on restart consumes the original pending input after a structured SSE capability refusal', async t => {
  const f = await brains(t);
  let calls = 0;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls++;
    return JSON.parse(String(init.body)).model === selected.id
      ? response('failed', 'subscription_sharing_unsupported_capability') : response();
  });
  event(f.store);
  const first = new LifeRuntime(f.cfg, f.store, f.main);
  try {
    first.start(); await first.idle();
    t.mock.timers.tick(31_000); await first.tick(); await first.idle();
    assert.equal(calls, 1);
    assert.equal(f.store.pending(), 1);
  } finally { await first.stop(); }
  f.cfg.model = { ...selected, id: 'gpt-4.1-mini' };
  let brain!: PiBrain;
  const tools = createTools(f.cfg, f.store, { execute: async () => { throw new Error('unexpected'); } }, () => brain.thought);
  brain = new PiBrain(f.cfg, f.store, tools, undefined, undefined, undefined, f.credential);
  const restarted = new LifeRuntime(f.cfg, f.store, brain);
  try {
    restarted.start(); await restarted.idle();
    assert.equal(calls, 2);
    assert.equal(f.store.pending(), 0);
  } finally { await restarted.stop(); }
});

test('a verified same-session rotation at tool preparation authorizes exactly one delivery', async t => {
  const f = await brains(t);
  const entered = deferred(), release = deferred();
  let rotation: Promise<void> | undefined;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return response('completed', '', true); });
  f.main.agent.subscribe(async e => {
    if (e.type !== 'tool_execution_start') return;
    rotation = updateOAuth(f.file, async (doc, checkpoint) => {
      const a = doc.accounts[ACCOUNT]!;
      a.status = 'reauth_required'; a.refreshUnknown = true; a.scopes = [];
      delete a.accessToken;
      checkpoint(); entered.resolve();
      await release.promise;
      delete a.refreshUnknown;
      a.accessToken = 'synthetic-rotated'; a.scopes = [DIRECT_SCOPE]; a.status = 'ok';
    });
    await entered.promise;
  });
  const run = f.run();
  const result = run.then(() => 'completed', () => 'failed');
  await entered.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.sends(), 0);
  release.resolve();
  await rotation;
  assert.equal(await result, 'completed');
  assert.equal(f.sends(), 1);
  assert.equal(calls, 1);
  assert.equal(f.store.dailyCalls(), 1);
  assert.equal(f.store.pending(), 0);
});

test('a known refusal is not forgotten while its own registration is temporarily unverified', async t => {
  const f = await brains(t);
  const code = 'subscription_sharing_user_not_eligible';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ error: { code } }, { status: 403 }); });
  const runtime = new LifeRuntime(f.cfg, f.store, f.main);
  try {
    event(f.store); runtime.start(); await runtime.idle();
    assert.equal(f.main.subscriptionRefusal('thinking'), code);
    assert.equal(f.store.status().health.state, 'model_unavailable');
    assert.equal(f.store.status().health.resumesAt, null);
    await updateOAuth(f.file, (doc, checkpoint) => {
      const a = doc.accounts[ACCOUNT]!;
      a.status = 'reauth_required'; a.refreshUnknown = true; a.scopes = [];
      delete a.accessToken;
      checkpoint();
      f.main.subscriptionRefusal('thinking');
      delete a.refreshUnknown;
      a.accessToken = 'synthetic-rotated'; a.scopes = [DIRECT_SCOPE]; a.status = 'ok';
    });
    await runtime.tick(); await runtime.idle();
    assert.equal(f.main.subscriptionRefusal('thinking'), code);
    assert.equal(calls, 1);
  } finally { await runtime.stop(); }
});

for (const transition of ['logout', 'switch', 'reauthorize']) test(`a delivery waiting behind a private checkpoint rejects ${transition}`, async t => {
  const f = await setup(t);
  const sent = deferred(), reply = deferred(), locked = deferred(), release = deferred();
  let requests = 0;
  const listing = remoteModels(profile, async () => {
    requests++;
    sent.resolve();
    await reply.promise;
    return Response.json({ models: listed });
  }, f.credential);
  const rejected = assert.rejects(listing, /session changed/);
  await sent.promise;
  const writer = updateOAuth(f.file, async (doc, checkpoint) => {
    const a = doc.accounts[ACCOUNT]!;
    a.status = 'reauth_required'; a.refreshUnknown = true; a.scopes = [];
    delete a.accessToken;
    checkpoint(); locked.resolve();
    await release.promise;
    doc.generation = randomUUID();
    delete a.refreshUnknown;
    if (transition === 'logout') { a.status = 'signed_out'; delete a.refreshToken; return; }
    if (transition === 'switch') a.accountId = 'second';
    a.accessToken = 'synthetic-new-grant'; a.scopes = [DIRECT_SCOPE]; a.status = 'ok';
  });
  await locked.promise;
  reply.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  release.resolve();
  await writer;
  await rejected;
  assert.equal(requests, 1);
  assert.equal(oauthStatus(f.file).quotaExceeded, false);
});

test('a stalled subscription response preserves the model idle diagnostic and cancels the upstream body', { timeout: 5000 }, async t => {
  const { credential } = await setup(t);
  const backend = createModelBackend(selected, credential, { modelIdleTimeoutMs: 300 });
  const context = normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: 1 }] });
  let calls = 0, cancelled = false;
  const result = await backend.stream(backend.model, context, {
    fetch: async () => {
      calls++;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('event: response.created\ndata: ')); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  }).result();
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage!, /model stopped sending data.*300 ms/i);
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
});

async function astraFixture(t: TestContext) {
  const auth = await setup(t);
  const cfg = config();
  cfg.model = { ...selected, id: 'gpt-6.3-astra', thinkingLevel: 'low' };
  cfg.credentialsFile = auth.credentialsFile;
  cfg.database = join(auth.dir, 'astra.sqlite');
  cfg.limits.contextTokens = 64000;
  Object.assign(cfg.compaction, { keepRecentTokens: 800, summaryMaxTokens: 1024, idleRatio: .001 });
  let store = new Store(cfg.database);
  auth.cleanup.defer(() => store.close());
  let main: PiBrain;
  function open() {
    const tools = createTools(cfg, store, { execute: async () => { throw new Error('Unexpected action'); } }, () => main.thought);
    main = new PiBrain(cfg, store, tools, undefined, undefined, undefined, auth.credential);
  }
  open();
  const bodies: any[] = [];
  const replies: (() => Response | Promise<Response>)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (cfg.model.api === 'openai-completions') {
      assert.equal(String(url), 'https://other.example/v1/chat/completions');
      const override = replies.shift();
      if (override) return override();
      const data = { id: 'completion', object: 'chat.completion.chunk', model: cfg.model.id,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'portable summary' }, finish_reason: 'stop' }] };
      return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    assert.equal(String(url), RESOURCE + '/responses');
    const override = replies.shift();
    if (override) return override();
    return JSON.stringify(body.input.at(-1)).includes('Internal working context consolidation:')
      ? response('completed', '', false, 'Kept the unfinished conversation about rain.') : response();
  });
  async function think(text: string) {
    const input = event(store, text);
    await main.run(store.claim(10)!);
    return input;
  }
  async function cycle(label: string) {
    for (let i = 0; i < 4; i++) await think(label + '-' + i + ' details'.repeat(900));
    await main.consolidate();
  }
  return { ...auth, cfg, get store() { return store; }, get brain() { return main; }, bodies, replies, cycle, think,
    restart() { store.close(); store = new Store(cfg.database); open(); },
    saved() { return JSON.parse(String(store.db.prepare('SELECT data FROM working_context').get()?.data)); } };
}

const otherEndpoint: ModelConfig = { provider: 'other', id: 'another-model', api: 'openai-completions', apiKeyEnv: 'PAID',
  baseUrl: 'https://other.example/v1', contextWindow: 64000, maxTokens: 4096, input: ['text', 'image'], maxRetries: 0 };

for (const destination of ['restart', 'account', 'api-key', 'model', 'gateway'] as const) {
  test(`Astra writes one portable text summary and reuses it after ${destination}`, async t => {
    const f = await astraFixture(t);
    await f.cycle('old history');
    assert.equal(f.bodies.length, 5);
    const request = f.bodies.at(-1);
    assert.match(JSON.stringify(request.input.at(-1)), /Internal working context consolidation:/);
    assert.match(JSON.stringify(request.input), /old history-0/);
    const saved = f.saved();
    assert.equal(saved.native, undefined);
    assert.ok(saved.messageIds.some((id: string) => JSON.stringify(f.store.contextRecord(id)).includes('unfinished conversation about rain')));
    if (destination === 'account') await f.switchAccount('second');
    if (destination === 'api-key') f.cfg.model.apiKeyEnv = 'PAID';
    if (destination === 'model') f.cfg.model = selected;
    if (destination === 'gateway') f.cfg.model = otherEndpoint;
    f.restart();
    await f.think('new question');
    assert.equal(f.bodies.length, 6, 'switching does not require another summary call');
    const next = f.bodies.at(-1);
    const text = JSON.stringify(next.input ?? next.messages);
    assert.match(text, /unfinished conversation about rain/);
    assert.match(text, /Original record IDs: ctx:/);
    assert.match(text, /old history-3/);
    assert.match(text, /new question/);
    assert.doesNotMatch(text, /Internal working context consolidation:|Native continuity checkpoint/);
    assert.doesNotMatch(JSON.stringify(f.bodies), /"type":"compaction(?:_trigger)?"/);
    if (destination === 'restart') assert.ok(next.input.some((item: { type: string; tools?: unknown[] }) => item.type === 'additional_tools' && item.tools?.length));
  });
}

test('a stored 0.5.0 checkpoint restores local history in order without replaying actions or moving pending images', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'aW1hZ2U=' };
  const recordIds = store.archiveContext([
    { role: 'user', content: 'earliest exchange', timestamp: 1 },
    fauxAssistantMessage(fauxToolCall('send', { text: 'already sent' }, { id: 'call1' })),
    { role: 'toolResult', toolName: 'send', toolCallId: 'call1', isError: false, timestamp: 2,
      content: [{ type: 'text', text: 'receipt 42' }] },
    { role: 'user', content: 'later exchange', timestamp: 3 },
  ], ['source']);
  store.saveContext({
    identity: 'same', generation: store.settings().generation, sources: ['source'], sessionId: 'old-session',
    anchor: { header: 'old', tokens: 123, prefix: [] }, pendingInputs: [1, 2],
    messages: [
      { role: 'system', content: 'instructions', timestamp: 0 },
      { role: 'user', content: '[Native continuity checkpoint]', timestamp: 4 },
      { role: 'user', content: [image], timestamp: 5 },
    ],
  });
  const old = { index: 1, recordIds, item: { type: 'compaction', encrypted_content: 'private-ciphertext' } };
  store.db.prepare("UPDATE working_context SET data=json_set(data,'$.native',json(?))").run(JSON.stringify(old));
  store.db.prepare('UPDATE context_records SET at=0 WHERE id=?').run(recordIds[0]!);
  store.retain(90);
  const restored = store.loadContext('same')!;
  assert.match(JSON.stringify(restored.messages), /earliest exchange.*already sent.*receipt 42.*later exchange/);
  assert.ok(!restored.messages.some(item => item.role === 'toolResult' || item.role === 'assistant'));
  assert.deepEqual(restored.messages[restored.pendingInputs![1]!]!.content, [image]);
  assert.match(String(restored.messages[restored.pendingInputs![0]!]!.content), /Earlier records/);
  assert.equal(restored.anchor, undefined);
  assert.equal(restored.sessionId, undefined);
  assert.deepEqual(restored.sources, ['source']);
  assert.doesNotMatch(JSON.stringify(restored), /private-ciphertext|Native continuity checkpoint/);
  store.saveContext(restored);
  assert.deepEqual(store.loadContext('same')!.messages, restored.messages);
  assert.doesNotMatch(String(store.db.prepare('SELECT data FROM working_context').get()!.data), /private-ciphertext|"native"/);
});

for (const mode of ['HTTP', 'response.failed', 'response.incomplete'] as const) {
  test(`Astra text summary refusal via ${mode} does not expose the provider message or block the decision`, async t => {
    const f = await astraFixture(t);
    for (let i = 0; i < 4; i++) await f.think('old-' + i + ' content'.repeat(900));
    f.store.db.exec("UPDATE working_context SET data=json_set(data,'$.anchor.tokens',64000)");
    f.cfg.limits.maxTurnsPerRun = 2;
    f.cfg.compaction.contextTokens = 131072;
    f.restart();
    f.replies.push(() => mode === 'HTTP'
      ? Response.json({ error: { code: 'content_filter', message: 'synthetic-private-echo' } }, { status: 400 })
      : response(mode === 'response.failed' ? 'failed' : 'incomplete', 'content_filter'));
    const event = await f.think('new observation');
    assert.equal(f.store.event(event.id)?.status, 'processed');
    assert.equal(f.bodies.length, 6);
    assert.match(JSON.stringify(f.bodies[5]), /the provider refused it/);
    assert.equal(f.brain.subscriptionRefusal('compaction'), undefined);
    const logs = f.store.logs(200);
    assert.equal(logs.filter(row => row.kind === 'context_summary_refused').length, 1);
    assert.doesNotMatch(JSON.stringify(logs), /synthetic-private-echo/);
  });
}

test('a failed Astra text summary leaves the previous context intact', async t => {
  const f = await astraFixture(t);
  for (let i = 0; i < 4; i++) await f.think('old-' + i + ' content'.repeat(900));
  f.store.db.exec("UPDATE working_context SET data=json_set(data,'$.anchor.tokens',64000)");
  f.cfg.compaction.contextTokens = 131072;
  f.restart();
  const saved = f.saved();
  f.replies.push(() => Response.json({ error: { message: 'unavailable' } }, { status: 503 }));
  await assert.rejects(f.think('new observation'), /^Error: The continuity summary was not generated completely: /);
  assert.equal(f.bodies.length, 5);
  assert.deepEqual(f.saved(), saved);
});

test('foreground Astra compaction keeps the current observation outside the text summary', async t => {
  const f = await astraFixture(t);
  for (let i = 0; i < 4; i++) await f.think('old-' + i + ' content'.repeat(900));
  f.store.db.exec("UPDATE working_context SET data=json_set(data,'$.anchor.tokens',64000)");
  f.cfg.compaction.contextTokens = 131072;
  f.restart();
  await f.think('new observation');
  assert.equal(f.bodies.length, 6);
  assert.match(JSON.stringify(f.bodies[4].input.at(-1)), /Internal working context consolidation:/);
  assert.match(JSON.stringify(f.bodies[5]), /unfinished conversation about rain/);
  assert.match(JSON.stringify(f.bodies[5]), /new observation/);
});

test('retiring a memory invalidates in-flight text compaction without erasing the archive', async t => {
  const f = await astraFixture(t);
  const source = await f.think('private history');
  for (let i = 0; i < 3; i++) await f.think('history-' + i + ' details'.repeat(900));
  const entered = deferred(), release = deferred();
  f.replies.push(async () => { entered.resolve(); await release.promise; return response('completed', '', false, 'Snapshot of the past'); });
  const result = assert.rejects(f.brain.consolidate(), /state changed/);
  await entered.promise;
  const checkpoint = f.saved();
  const note = f.store.writeMemory({ kind: 'note', title: 'Old note', content: 'Old judgment', importance: 4, sources: [source.id] }, false);
  handleControl(f.store, { args: ['memory', 'retire', note.id] });
  release.resolve();
  await result;
  assert.deepEqual(f.saved(), checkpoint);
  assert.equal(f.store.event(source.id)?.text, 'private history');
  assert.equal(f.store.memory(note.id)?.active, false);
  await f.think('after retirement');
  assert.doesNotMatch(JSON.stringify(f.bodies.at(-1)), /Snapshot of the past/);
});

test('Astra idle compaction preserves observations that arrived while the summary was in flight', async t => {
  const f = await astraFixture(t);
  for (let i = 0; i < 4; i++) await f.think('prior-' + i + ' details'.repeat(900));
  const entered = deferred(), release = deferred();
  f.replies.push(async () => { entered.resolve(); await release.promise; return response('completed', '', false, 'Snapshot of the past'); });
  const work = f.brain.consolidate();
  await entered.promise;
  try {
    await f.think('concurrent event');
    assert.doesNotMatch(JSON.stringify(f.bodies.at(-1)), /Snapshot of the past/);
  } finally { release.resolve(); await work; }
  f.restart();
  await f.think('after idle');
  const request = f.bodies.at(-1);
  assert.match(JSON.stringify(request.input), /Snapshot of the past/);
  assert.match(JSON.stringify(request), /concurrent event/);
  assert.match(JSON.stringify(request), /after idle/);
});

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
import { config } from './helpers.js';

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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentialsFile = join(dir, 'credentials.json');
  const credential = new Credentials({ file: credentialsFile }, { PAID: 'sk-synthetic', [CHATGPT]: 'sk-ignored' }).get;
  const file = credential.oauthFile!;
  const switchAccount = (label = 'first') => updateOAuth(file, doc => {
    doc.generation = randomUUID();
    doc.accounts[ACCOUNT] = {
      provider: 'openai', billingMode: 'subscription', clientId: 'oaiapp_' + label,
      extAgentHostId: 'urn:uuid:' + randomUUID(), accessToken: 'synthetic-' + label, refreshToken: 'synthetic-refresh',
      expiresAt: Date.now() + 3600_000, scopes: [DIRECT_SCOPE], updatedAt: Date.now(), status: 'ok',
    };
  });
  await switchAccount();
  return { dir, credentialsFile, credential, file, switchAccount };
}

test('subscription picker uses visible slugs and display names in account order, ordinary API keeps sorted IDs', async t => {
  const { dir, credential, switchAccount } = await setup(t);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: selected }));
  const app = new WebUi(path, 'test-operator', WebUi.paths(path));
  const server = await app.listen('127.0.0.1', 0);
  t.after(() => { app.close(); server.closeAllConnections(); server.close(); });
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

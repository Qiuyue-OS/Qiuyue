import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { createInitialSystemMessage, fauxAssistantMessage as answer, normalizeContext } from '@earendil-works/pi-ai';
import { addsToolsInPlace, createModelBackend, loadsToolsOnDemand, modelReadiness, resolveModel, type ModelConfig } from '../../src/model.js';
import { midConvoFlagsForApi } from '../../src/model-config.js';
import { ACCOUNT, CHATGPT, DIRECT_SCOPE, PLAN_DISABLED, REAUTH, RESOURCE, updateOAuth } from '../../src/oauth-store.js';
import { PiBrain } from '../../src/brain.js';
import { Store } from '../../src/store.js';
import { config, createTools, event, fixture } from '../helpers/runtime.js';
import { Credentials, credentialPaths } from '../../src/credentials.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const custom: ModelConfig = {
  provider: 'test-gateway', id: 'private-vision-model', apiKeyEnv: 'QIUYUE_TEST_MODEL_KEY',
  api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', input: ['text', 'image'],
  contextWindow: 131072, maxTokens: 8192,
  compat: { maxTokensField: 'max_tokens', supportsStore: false, supportsDeveloperRole: false },
};

test('built-in models retain catalog metadata and support endpoint overrides', () => {
  const builtin = builtinModels().getModels('openai').find(model => model.input.includes('image'))!;
  const cfg = { provider: builtin.provider, id: builtin.id, apiKeyEnv: 'MODEL_API_KEY' };
  assert.deepEqual(resolveModel(cfg), builtin);
  assert.deepEqual(resolveModel({ ...cfg, baseUrl: 'https://gateway.example/v1' }), { ...builtin, baseUrl: 'https://gateway.example/v1' });
  assert.throws(() => resolveModel({ ...cfg, id: 'missing-model' }), /not in the Pi model catalog/);
  assert.throws(() => resolveModel({ ...custom, input: ['text'] }), /Image understanding/);
});

test('custom model uses the declared capabilities without a catalog entry', () => {
  const model = resolveModel(custom);
  assert.equal(model.id, custom.id);
  assert.equal(model.provider, custom.provider);
  assert.equal(model.api, custom.api);
  assert.deepEqual(model.input, ['text', 'image']);
  assert.equal(model.contextWindow, 131072);
  assert.equal(model.maxTokens, 8192);
  assert.deepEqual(model.compat, custom.compat);
});

test('sampling overrides reach the selected transport and respect thinking restrictions', async () => {
  const payload = async (api: ModelConfig['api'], samplingParams?: ModelConfig['samplingParams'], thinking = false) => {
    const { model, stream } = createModelBackend({ ...custom, api, compat: undefined, samplingParams, reasoning: thinking }, () => 'test');
    let body: any;
    await stream(model, { messages: [{ role: 'user', content: 'Hello', timestamp: 1 }] }, {
      reasoning: thinking ? 'medium' : undefined,
      onPayload: data => { body = data; throw new Error('captured before dispatch'); },
    }).result();
    assert.ok(body, api);
    return body;
  };
  const params = { temperature: 0, top_p: 0.85, frequency_penalty: 0.25, presence_penalty: -0.4, top_k: 40 };
  const chat = await payload('openai-completions', params);
  for (const [key, value] of Object.entries(params)) assert.equal(chat[key], value);
  assert.equal((await payload('openai-completions')).temperature, undefined);
  assert.equal((await payload('openai-responses', { top_p: 0.9 })).top_p, 0.9);
  assert.equal((await payload('google-generative-ai', { temperature: 0 })).config.temperature, 0);
  assert.equal((await payload('google-interactions', { temperature: 0.7 })).generation_config.temperature, 0.7);
  assert.equal((await payload('anthropic-messages', { temperature: 0.3 })).temperature, 0.3);
  assert.equal((await payload('anthropic-messages', { temperature: 0.3 }, true)).temperature, undefined);
});

test('request headers, sampling and thinking budgets override only the requested fields', async () => {
  const context = { messages: [{ role: 'user' as const, content: 'Hello', timestamp: 1 }] };
  const chat = createModelBackend({ ...custom, headers: { 'x-tenant': 'a', 'x-trace': 'configured' },
    samplingParams: { top_p: 0.8, temperature: 0.5 } }, () => 'configured');
  const sent: unknown[] = [];
  const capture: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    sent.push({ headers: Object.fromEntries(request.headers), body: await request.json() });
    return Response.json({ error: { message: 'captured' } }, { status: 401 });
  };
  await chat.stream(chat.model, context, { fetch: capture, headers: { 'x-trace': 'request' }, apiKey: 'caller', samplingParams: { temperature: 0 } }).result();
  await chat.stream(chat.model, context, { fetch: capture }).result();
  assert.partialDeepStrictEqual(sent, [
    { headers: { authorization: 'Bearer caller', 'x-tenant': 'a', 'x-trace': 'request' }, body: { temperature: 0, top_p: 0.8 } },
    { headers: { authorization: 'Bearer configured', 'x-tenant': 'a', 'x-trace': 'configured' }, body: { temperature: 0.5, top_p: 0.8 } },
  ]);

  const { model, stream } = createModelBackend({ ...custom, api: 'anthropic-messages', compat: undefined, reasoning: true,
    thinkingBudgets: { low: 1536, high: 4000 } }, () => 'test');
  assert.throws(() => stream(model, context, { maxTokens: 1024, reasoning: 'low' }), /more than 1024/);
  for (const [reasoning, expected] of [['low', 1536], ['high', 2048]] as const) {
    let payload: unknown;
    await stream(model, context, { maxTokens: 4096, reasoning, thinkingBudgets: { high: 2048 },
      onPayload: data => { payload = data; throw new Error('captured'); } }).result();
    assert.partialDeepStrictEqual(payload, { max_tokens: 4096, thinking: { budget_tokens: expected } });
  }
});

async function accountReader(t: TestContext, status: 'ok' | 'plan_disabled') {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-model-account-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reader = new Credentials({ file: join(dir, 'credentials.json') }, { [custom.apiKeyEnv]: 'sk-test' }).get;
  await updateOAuth(reader.oauthFile!, doc => {
    doc.generation = 'current';
    doc.extAgentHostId = 'urn:uuid:12345678-1234-1234-1234-123456789012';
    doc.accounts[ACCOUNT] = { accountId: 'one', billingMode: 'subscription', provider: 'openai', clientId: 'oaiapp_test',
      extAgentHostId: doc.extAgentHostId, callbackPath: '/auth/openai/callback', issuer: 'https://auth.openai.com',
      subject: 'one', nonce: 'nonce', status, updatedAt: Date.now(), scopes: status === 'ok' ? [DIRECT_SCOPE] : [],
      ...(status === 'ok' && { accessToken: 'synthetic', refreshToken: 'test', expiresAt: Date.now() + 3_600_000 }) };
    doc.pi = { 'github-copilot': { generation: 'copilot', credential: {
      type: 'oauth', access: 'synthetic', refresh: 'test', expires: Date.now() + 3_600_000, availableModelIds: ['gemini-4-carbon'],
    } } };
  });
  return reader;
}

test('readiness snapshots the ChatGPT plan per call and checks Copilot access per model', async t => {
  const reader = await accountReader(t, 'plan_disabled');
  const cfg = config();
  cfg.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: CHATGPT };
  cfg.review = { model: { ...cfg.model, id: 'gpt-4.1-mini' } };
  let reads = 0;
  const credential = Object.defineProperty(() => assert.fail('subscription must not read an API key'), 'oauthFile', {
    get() { return ++reads === 1 ? reader.oauthFile : undefined; },
  });
  assert.deepEqual(modelReadiness(cfg, credential).problems, [PLAN_DISABLED]);
  assert.deepEqual(modelReadiness(cfg, credential).problems, [REAUTH]);

  cfg.model = { provider: 'github-copilot', id: 'gemini-4-carbon', apiKeyEnv: 'GITHUB_COPILOT_OAUTH' };
  cfg.review = { model: { ...cfg.model, id: 'gemini-4-neon' } };
  assert.deepEqual(modelReadiness(cfg, reader).problems, ['Sign in with GitHub Copilot and choose an available model.']);
  cfg.review = undefined;
  assert.deepEqual(modelReadiness(cfg, reader).problems, []);
});

test('Responses tool search can add tools in place on paid routes, never on a ChatGPT subscription', async t => {
  const cfg = config();
  const paid: ModelConfig = { ...custom, provider: 'openai', id: 'gpt-4.1', api: 'openai-responses', baseUrl: RESOURCE,
    deferredTools: 'in-place-only', compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true } };
  cfg.model = paid;
  assert.equal(loadsToolsOnDemand(cfg, 'main'), true);
  assert.equal(addsToolsInPlace(resolveModel({ ...paid, compat: { supportsToolSearch: true } })), false);
  cfg.model = { ...paid, apiKeyEnv: CHATGPT };
  assert.equal(loadsToolsOnDemand(cfg, 'main'), false);
  assert.equal(addsToolsInPlace(resolveModel({ ...cfg.model, compat: midConvoFlagsForApi('openai-responses') })), true);

  const credential = await accountReader(t, 'ok');
  const tool = { name: 'rare', description: 'Rare', parameters: { type: 'object', properties: {} } };
  const context = normalizeContext({ messages: [
    createInitialSystemMessage('Persona', [])!, { role: 'user', content: 'find a tool', timestamp: 1 },
    { role: 'system', content: '', toolsAdded: [tool], timestamp: 2 }, { role: 'user', content: 'use it', timestamp: 3 },
  ] });
  for (const selected of [paid, cfg.model]) {
    const { model, stream } = createModelBackend(selected, credential);
    let payload: unknown;
    await stream(model, context, { onPayload: data => { payload = data; throw new Error('captured'); } }).result();
    if (selected === paid) assert.partialDeepStrictEqual(payload, { input: [{ type: 'tool_search_output', tools: [{ name: 'rare' }] }] });
    else {
      assert.partialDeepStrictEqual(payload, { tools: [{ name: 'rare' }] });
      assert.doesNotMatch(JSON.stringify(payload), /tool_search_/);
    }
  }
});

test('the configured thinking level reaches every model turn and needs a reasoning model', async () => {
  assert.throws(() => resolveModel({ ...custom, thinkingLevel: 'deep' as never }), /model.thinkingLevel/);
  assert.throws(() => resolveModel({ ...custom, thinkingLevel: 'medium' }), /reasoning model/);
  assert.equal(resolveModel({ ...custom, reasoning: true, thinkingLevel: 'medium' }).reasoning, true);
  for (const thinkingLevel of [undefined, 'off', 'medium'] as const) {
    const f = fixture(); f.cfg.model.thinkingLevel = thinkingLevel;
    const brain = f.restart(); let reasoning: unknown = 'unset';
    try {
      f.faux.setResponses([(_context, options) => { reasoning = options?.reasoning; return answer('Quiet'); }]);
      event(f.store, 'Hello'); await brain.run(f.store.claim(10)!);
      assert.equal(reasoning, thinkingLevel === 'medium' ? 'medium' : undefined);
    } finally { f.store.close(); }
  }
});

test('custom gateway handles real Pi tool cycles and preserves the remote model name and credentials', async () => {
  const requests: { path?: string; authorization?: string; body: any }[] = [];
  await using server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({ path: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    const calls = [
      { name: 'find_tools', arguments: '{"names":["qq_main__send_custom_face"]}' },
      { name: 'set_activity', arguments: '{"activity":"Gateway integration"}' },
    ];
    const next = calls[requests.length - 1];
    const chunk = {
      id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: custom.id,
      choices: [{ index: 0, delta: next
        ? { role: 'assistant', tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: next }] }
        : { role: 'assistant', content: 'Received' }, finish_reason: next ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const cfg = config();
  cfg.model = { ...custom, baseUrl: `http://127.0.0.1:${address.port}/v1` };
  const oldKey = process.env[custom.apiKeyEnv]; process.env[custom.apiKeyEnv] = 'gateway-test-key';
  const store = new Store(':memory:');
  let brain: PiBrain;
  const tools = createTools(cfg, store, { execute: async () => { throw new Error('No external action expected'); } }, () => brain.thought);
  try {
    brain = new PiBrain(cfg, store, tools);
    event(store, 'Record the current activity');
    await brain.run(store.claim(10)!);
    assert.equal(store.settings().activity, 'Gateway integration');
    assert.equal(store.pending(), 0);
    assert.equal(store.dailyCalls(), 3);
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.path, '/v1/chat/completions');
      assert.equal(request.authorization, 'Bearer gateway-test-key');
      assert.equal(request.body.model, custom.id);
      assert.equal(request.body.max_tokens, 8192);
      assert.ok(request.body.tools.some((tool: any) => tool.function.name === 'set_activity'));
      assert.ok(request.body.tools.some((tool: any) => tool.function.name === "qq_main__send_custom_face"));
      // Universal deferred tools (ADR-0023): seldom-used tools stay out of the declaration until requested.
      assert.equal(request.body.tools.length, tools.declared().length);
      assert.ok(request.body.tools.length < tools.current().length);
      assert.ok(request.body.tools.some((tool: any) => tool.function.name === 'search_drawings'));
      assert.deepEqual(request.body.tools, requests[0]!.body.tools);
    }
    assert.ok(requests[1]!.body.messages.some((message: any) => message.role === 'tool' && message.tool_call_id === 'call-1'));
  } finally {
    if (oldKey === undefined) delete process.env[custom.apiKeyEnv]; else process.env[custom.apiKeyEnv] = oldKey;
    store.close(); server.closeAllConnections();
  }
});

test('explicit API selects the transport even when the provider name is arbitrary or matches a built-in', async () => {
  for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages'] as const) {
    const { model, stream } = createModelBackend({ ...custom, provider: 'openai', api, compat: undefined, baseUrl: api === 'anthropic-messages' ? 'http://127.0.0.1:1' : custom.baseUrl });
    let target: URL | undefined;
    const result = await stream(model, { messages: [{ role: 'user', content: 'Connection test', timestamp: 1 }] }, {
      apiKey: 'explicit-test-key', maxTokens: 16,
      fetch: async (input, init) => {
        target = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
        assert.equal(api === 'anthropic-messages' ? headers.get('x-api-key') : headers.get('authorization'), api === 'anthropic-messages' ? 'explicit-test-key' : 'Bearer explicit-test-key');
        return new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'expected test rejection' } }), { status: 401, headers: { 'content-type': 'application/json' } });
      },
    }).result();
    assert.equal(target?.pathname, api === 'openai-completions' ? '/v1/chat/completions' : api === 'openai-responses' ? '/v1/responses' : '/v1/messages');
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage!, /expected test rejection/);
  }
});

test('catalog and custom models both use the configured file credential without environment exports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-model-credential-'));
  try {
    const paths = credentialPaths(join(dir, 'config.json'));
    const empty = new Credentials(paths, {});
    empty.set('FILE_MODEL_KEY', 'file-model-test-secret', empty.revision);
    const credentials = new Credentials(paths, {});
    const catalog = builtinModels().getModels('openai').find(model => model.input.includes('image') && model.api === 'openai-responses')!;
    // A custom route may reuse a built-in provider and model ID without replacing either.
    const gateway = createModelBackend({ ...custom, provider: catalog.provider, id: catalog.id, apiKeyEnv: 'FILE_MODEL_KEY' }, credentials.get);
    const builtin = createModelBackend({ provider: catalog.provider, id: catalog.id, apiKeyEnv: 'FILE_MODEL_KEY' }, credentials.get);
    assert.deepEqual(builtin.model, catalog);
    for (const { model, stream } of [gateway, builtin]) {
      let authorization: string | null = null;
      await stream(model, { messages: [{ role: 'user', content: 'test', timestamp: 1 }] }, {
        maxTokens: 16,
        fetch: async (input, init) => {
          authorization = new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization');
          return new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'expected test rejection' } }), { status: 401, headers: { 'content-type': 'application/json' } });
        },
      }).result();
      assert.equal(authorization, 'Bearer file-model-test-secret');
      assert.equal(process.env.FILE_MODEL_KEY, undefined);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('model config, catalog resolution, and transport modules operate independently', async () => {
  const { compatKeysForApi, filterCompatForApi, modelBudget, modelUse } = await import('../../src/model-config.js');
  const { resolveModelWithInfo } = await import('../../src/model-catalog.js');
  assert.ok(compatKeysForApi('openai-completions').includes('maxTokensField'));
  assert.deepEqual(filterCompatForApi('openai-completions', { maxTokensField: 'max_tokens', bogus: true }), { maxTokensField: 'max_tokens' });
  const cfg = config();
  const use = modelUse(cfg, 'main');
  assert.equal(use.thinkingSource, 'model');
  const resolved = resolveModelWithInfo({ ...custom, baseModel: 'openai/gpt-4o' });
  assert.equal(resolved.inheritedFrom, 'openai/gpt-4o');
  assert.equal(modelBudget(resolved.model, 65536, 8192, 2048).budget, 65536 - 8192 - 2048);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupPricing } from '../../src/webui/pricing-lookup.js';
import type { ProviderProfile } from '../../src/webui/providers.js';

const gateway: ProviderProfile = { id: 'gateway-id', name: 'gateway', api: 'openai-completions', baseUrl: 'https://proxy.example/v1', apiKeyEnv: 'GATEWAY_KEY' };
const catalogUrl = 'https://openrouter.ai/api/v1/models';

test('pricing batches use the configured endpoint for each model and only request each listing once', async () => {
  const requests: [string, Headers][] = [];
  const raw = {
    model: { ...gateway, provider: gateway.name, id: 'one' },
    review: { model: { provider: gateway.name, id: 'two', api: 'anthropic-messages', baseUrl: 'https://other.example/v1', apiKeyEnv: 'OTHER_KEY' } },
  };
  const result = await lookupPricing(['gateway/one', 'gateway/two', 'gateway/three', 'gateway/one'], raw, [gateway], name => name + '-secret', async (url, init) => {
    requests.push([String(url), new Headers(init?.headers)]);
    if (String(url).includes('other.example')) return Response.json({ data: [{
      id: 'two', model_info: { input_cost_per_token: 0.000004, output_cost_per_token: 0.00002, cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6 },
    }] });
    return Response.json({ data: [
      { id: 'one', pricing: { prompt: '0.0000015', completion: '7.5e-6', input_cache_read: '0', input_cache_write: '0.000000083333333333' } },
      { id: 'three', pricing: { prompt: 0, completion: 0 } },
    ] });
  });
  assert.deepEqual(requests.map(([url]) => url), ['https://proxy.example/v1/models', 'https://other.example/v1/models']);
  assert.equal(requests[0]![1].get('authorization'), 'Bearer GATEWAY_KEY-secret');
  assert.equal(requests[1]![1].get('x-api-key'), 'OTHER_KEY-secret');
  assert.deepEqual(result, { currency: 'USD', results: [
    { key: 'gateway/one', source: 'provider', modelId: 'one', rate: { input: 1.5, output: 7.5, cacheRead: 0, cacheWrite: 0.083333 } },
    { key: 'gateway/two', source: 'provider', modelId: 'two', rate: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
    { key: 'gateway/three', source: 'provider', modelId: 'three', rate: { input: 0, output: 0 } },
  ] });
});

test('missing prices fall back to one anonymous catalog download and preserve the local usage keys', async () => {
  const requests: [string, RequestInit | undefined][] = [];
  const keys = ['gateway/gemini-4-hydrogen', 'gateway/claude-opus-5-5', 'gateway/anthropic/claude-opus-5.5', 'claude-opus-5-5', 'gateway/unknown'];
  const { results } = await lookupPricing(keys, {}, [gateway], () => 'private-key', async (url, init) => {
    requests.push([String(url), init]);
    if (url !== catalogUrl) return Response.json({ data: [{ id: 'gemini-4-hydrogen' }, { id: 'claude-opus-5-5', pricing: { prompt: null, completion: '0' } }] });
    return Response.json({ data: [
      { id: 'google/gemini-4-hydrogen:batch', pricing: { prompt: '0.00000075', completion: '0.00000375' } },
      { id: 'google/gemini-4-hydrogen', pricing: { prompt: '0.0000015', completion: '0.0000075' } },
      { id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000004', completion: '0.00002' } },
    ] });
  });
  assert.deepEqual(requests.map(([url]) => url), ['https://proxy.example/v1/models', catalogUrl]);
  for (const [, init] of requests) assert.equal(init?.redirect, 'error');
  assert.deepEqual([...new Headers(requests[1]![1]?.headers).keys()], []);
  assert.equal(requests[1]![1]?.body, undefined);
  assert.deepEqual(results[0], { key: keys[0], source: 'openrouter', modelId: 'google/gemini-4-hydrogen', rate: { input: 1.5, output: 7.5 } });
  for (const index of [1, 2, 3]) {
    assert.deepEqual(results[index], { key: keys[index], source: 'openrouter', modelId: 'anthropic/claude-opus-5.5', rate: { input: 4, output: 20 } });
  }
  assert.deepEqual(results[4], { key: keys[4], error: 'not_found' });
});

test('pricing refuses ambiguous, partial, invalid and non-USD rates without guessing a model variant', async () => {
  const pricing = { prompt: '0.000002', completion: '0.000006' };
  const invalid = [null, '', ' ', false, 'Infinity', 'NaN', '0x10', -1, 2, {}];
  const keys = ['shared', 'vendor/shared', 'model', 'partial', 'other-currency', ...invalid.map((_, i) => 'bad-' + i)];
  const { results } = await lookupPricing(keys, {}, [], () => undefined, async () => Response.json({ data: [
    { id: 'vendor/shared', pricing }, { id: 'another/shared', pricing },
    { id: 'vendor/model-mini', pricing }, { id: 'vendor/model:free', pricing },
    { id: 'vendor/partial', pricing: { prompt: '0' } },
    { id: 'vendor/other-currency', pricing: { ...pricing, currency: 'EUR' } },
    ...invalid.map((value, i) => ({ id: 'vendor/bad-' + i, pricing: { ...pricing, prompt: value } })),
  ] }));
  assert.deepEqual(results[0], { key: 'shared', error: 'ambiguous' });
  assert.deepEqual(results[1], { key: 'vendor/shared', source: 'openrouter', modelId: 'vendor/shared', rate: { input: 2, output: 6 } });
  assert.deepEqual(results.slice(2), keys.slice(2).map(key => ({ key, error: 'not_found' })));
});

test('provider and catalog failures are isolated, with no upstream errors or credentials in the preview', async () => {
  const other = { ...gateway, name: 'other', baseUrl: 'https://other.example/v1' };
  const { results } = await lookupPricing(['gateway/a', 'other/b'], {}, [gateway, other], () => 'private-key', async url => {
    if (url === catalogUrl) return new Response('private-key', { status: 503 });
    if (url === 'https://proxy.example/v1/models') throw new Error('private-key');
    return Response.json({ data: [{ id: 'b', pricing: { prompt: 1e-6, completion: 2e-6 } }] });
  });
  assert.deepEqual(results, [
    { key: 'gateway/a', error: 'unavailable' },
    { key: 'other/b', source: 'provider', modelId: 'b', rate: { input: 1, output: 2 } },
  ]);
});

test('invalid pricing batches are rejected before any network request', async () => {
  let requests = 0;
  for (const input of [undefined, [], 'a', [null], [2], [' '], ['provider/'], ['x'.repeat(201)], Array(101).fill('a')]) {
    await assert.rejects(lookupPricing(input, {}, [], () => undefined, async () => { requests++; return Response.json({}); }), /model names/);
  }
  assert.equal(requests, 0);
});

test('built-in model pricing prefers its explicit gateway and key even without a configured API', async () => {
  const requests: unknown[] = [];
  const raw = { model: { provider: 'openai', id: 'gpt-4o', baseUrl: 'https://gateway.example/v1', apiKeyEnv: 'CUSTOM_KEY' } };
  const profile = { ...gateway, name: 'openai' };
  const { results } = await lookupPricing(['openai/gpt-4o'], raw, [profile], name => name + '-secret', async (url, init) => {
    requests.push([String(url), new Headers(init?.headers).get('authorization')]);
    return Response.json({ data: [{ id: 'gpt-4o', pricing: { prompt: 0.000002, completion: 0.000008 } }] });
  });
  assert.deepEqual(requests, [['https://gateway.example/v1/models', 'Bearer CUSTOM_KEY-secret']]);
  assert.deepEqual(results, [{ key: 'openai/gpt-4o', source: 'provider', modelId: 'gpt-4o', rate: { input: 2, output: 8 } }]);
});

test('pricing normalizes any Claude family and legacy 3.x minor versions without mangling 8-digit dates or float tails', async () => {
  const keys = [
    'anthropic/claude-fable-5-1',
    'anthropic/claude-3-5-sonnet',
    'anthropic/claude-sonnet-4-20250514',
    'anthropic/claude-sonnet-4-20250515',
  ];
  const { results } = await lookupPricing(keys, {}, [], () => undefined, async () => Response.json({ data: [
    { id: 'anthropic/claude-fable-5.1', pricing: { prompt: '0.00000057', completion: '0.0000029' } },
    { id: 'anthropic/claude-3.5-sonnet', pricing: { prompt: '0.000003', completion: '0.000015' } },
    { id: 'anthropic/claude-sonnet-4-20250514', pricing: { prompt: '0.000003', completion: '0.000015' } },
    { id: 'anthropic/claude-sonnet-4.20250515', pricing: { prompt: '0.000003', completion: '0.000015' } },
  ] }));
  assert.deepEqual(results, [
    { key: 'anthropic/claude-fable-5-1', source: 'openrouter', modelId: 'anthropic/claude-fable-5.1', rate: { input: 0.57, output: 2.9 } },
    { key: 'anthropic/claude-3-5-sonnet', source: 'openrouter', modelId: 'anthropic/claude-3.5-sonnet', rate: { input: 3, output: 15 } },
    { key: 'anthropic/claude-sonnet-4-20250514', source: 'openrouter', modelId: 'anthropic/claude-sonnet-4-20250514', rate: { input: 3, output: 15 } },
    { key: 'anthropic/claude-sonnet-4-20250515', error: 'not_found' },
  ]);
});

test('pricing lookup resolves DeepSeek V4.1 Flash via provider/model or bare model ID', async () => {
  const pricing = { prompt: '0.00000013', completion: '0.00000059', input_cache_read: '0.000000002' };
  const { results } = await lookupPricing(
    ['deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
    {},
    [],
    () => undefined,
    async () => Response.json({ data: [
      { id: 'deepseek/deepseek-v4.1-flash', pricing },
      { id: 'deepseek/deepseek-v4.1-flash:batch', pricing: { prompt: '0.00000005', completion: '0.00000015' } },
      { id: 'deepseek/deepseek-v4.1-flash-1214', pricing: { prompt: '0.000000013', completion: '0.00000021' } },
    ] }),
  );
  assert.deepEqual(results, [
    { key: 'deepseek/deepseek-v4.1-flash', source: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash', rate: { input: 0.13, output: 0.59, cacheRead: 0.002 } },
    { key: 'deepseek-v4.1-flash', source: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash', rate: { input: 0.13, output: 0.59, cacheRead: 0.002 } },
  ]);
});

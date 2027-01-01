import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { oauthFile, updateOAuth } from '../../src/oauth-store.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';

const prefix = '/api/oauth/pi/';
const copilot = prefix + 'github-copilot/';
const vision = builtinModels().getModels('github-copilot').filter(item => item.input.includes('image') && item.contextWindow >= 128_000);
const model = { provider: 'github-copilot', id: vision[0]!.id, apiKeyEnv: 'GITHUB_COPILOT_OAUTH' };
const denied = { ...model, id: vision[1]!.id };

async function web(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-web-pi-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Test');
  const client = globalThis.fetch;
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provider request'); });
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  const { server } = await startTestWebUi(t, path, 'operator');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function call(route: string, body?: object, status = 200, method = body ? 'POST' : 'GET') {
    const response = await client(origin + route, {
      method, headers: { authorization: 'Bearer operator', origin, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    assert.doesNotMatch(text, /private-(?:access|refresh|inline|configuration)/);
    assert.equal(response.status, status, `${route}: ${text.slice(0, 200)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return JSON.parse(text);
  }
  const grant = () => updateOAuth(oauthFile(join(dir, raw.credentialsFile)), doc => {
    doc.extAgentHostId = 'urn:uuid:' + randomUUID();
    doc.pi = { 'github-copilot': { generation: randomUUID(), credential: {
      type: 'oauth', access: 'private-access', refresh: 'private-refresh', expires: Date.now() + 3_600_000, availableModelIds: [model.id],
    } } };
  });
  const { hash } = await call('/api/config');
  const { revision: secretRevision } = await call('/api/secrets');
  return { path, raw, call, grant, hash, secretRevision };
}

test('Pi login routes reject malformed requests and never fall back to a sibling account during configuration repair', async t => {
  const { call, path, grant } = await web(t);
  for (const provider of ['github-copilot', 'xai', 'kimi-coding']) {
    assert.deepEqual(await call(prefix + provider + '/status'), { status: 'signed_out', models: [] });
  }
  await call(prefix + 'openai/start', {}, 400);
  await call(copilot + 'start', { baseUrl: 'https://invalid.example' }, 400);
  await call(copilot + 'status?sessionId=a&sessionId=b', undefined, 400);
  await call(copilot + 'cancel', {}, 400);
  await call(copilot + 'cancel', { sessionId: 123 }, 400);
  await call(copilot + 'logout', { sessionId: 'not-used' }, 400);
  await grant();
  assert.deepEqual(await call(copilot + 'cancel', { sessionId: 'old-attempt' }), { status: 'expired', models: [] });
  assert.equal((await call(copilot + 'status')).status, 'signed_in');
  writeFileSync(path, '{"private-configuration":');
  await call(copilot + 'status', undefined, 400);
  await call(copilot + 'logout', {}, 400);
});

test('only an account-listed model can be saved; logout refreshes readiness without changing API keys or blocking unrelated edits', async t => {
  const { call, grant, raw, hash, secretRevision } = await web(t);
  const setup = { model, hash, secretRevision };
  await call('/api/onboarding/model', setup, 400);
  await grant();
  const state = await call(copilot + 'status');
  assert.deepEqual(state.models.map((entry: { id: string }) => entry.id), [model.id]);
  assert.equal(state.models[0].baseUrl, undefined);
  assert.equal(state.models[0].headers, undefined);
  await call('/api/onboarding/model', { ...setup, apiKey: 'private-inline' }, 400);
  await call('/api/config', { raw: { ...raw, model: denied }, hash, secretRevision }, 400, 'PUT');
  const saved = await call('/api/onboarding/model', setup);
  assert.deepEqual(saved.config.raw.model, model);
  assert.equal(saved.secrets.revision, secretRevision);
  assert.ok(!saved.secrets.entries.some((item: { name: string }) => item.name === model.apiKeyEnv));
  const ready = await call('/api/overview');
  assert.equal(ready.onboarding.modelReady, true);
  assert.equal(ready.context.models.uses[0].billingMode, 'subscription');
  assert.deepEqual(await call(copilot + 'logout', {}), { status: 'signed_out', models: [] });
  const out = await call('/api/overview');
  assert.equal(out.onboarding.modelReady, false);
  assert.ok(out.context.models.problems.length > 0);
  const edit = { hash: saved.config.hash, secretRevision, raw: { ...saved.config.raw, uiLanguage: 'zh' } };
  await call('/api/config', { ...edit, raw: { ...edit.raw, review: { model } } }, 400, 'PUT');
  await call('/api/config', edit, 200, 'PUT');
});

test('a Pi account cannot authorize a saved endpoint, inline key, stale request or off-catalog call', async t => {
  const { call, grant, hash: configHash, secretRevision } = await web(t);
  await grant();
  const provider = { id: 'gateway', name: 'gateway', apiKeyEnv: model.apiKeyEnv, api: 'openai-completions', baseUrl: 'https://invalid.example' };
  await call('/api/providers', { providers: [provider], secretRevision }, 400, 'PUT');
  await call('/api/providers/models', { provider, configHash, secretRevision }, 400);
  await call('/api/test/embedding', { embedding: provider }, 400);
  for (const path of ['/api/test/model', '/api/probe/model', '/api/eval/run']) {
    const body = { configHash, secretRevision, model };
    await call(path, { ...body, apiKey: 'private-inline' }, 400);
    await call(path, { ...body, model: { ...model, baseUrl: provider.baseUrl } }, 400);
    await call(path, { ...body, configHash: 'old' }, 409);
    await call(path, { ...body, secretRevision: 'old' }, 409);
    const result = await call(path, { ...body, model: denied }, 400);
    assert.match(result.error, /GitHub Copilot/);
    if (path !== '/api/eval/run') {
      assert.equal(result.billingMode, 'subscription');
      assert.equal(result.provider, model.provider);
      assert.doesNotMatch(JSON.stringify(result), /ChatGPT/);
    }
  }
});

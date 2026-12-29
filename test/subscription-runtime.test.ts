import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Credentials } from '../src/credentials.js';
import { ACCOUNT, CHATGPT, DIRECT_SCOPE, RESOURCE, updateOAuth } from '../src/oauth-store.js';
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

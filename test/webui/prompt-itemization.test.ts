import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { runtimeMessage } from '../../src/brain-observation.js';
import { AppHost } from '../../src/app-host.js';
import { AppManager } from '../../src/app-manager.js';
import { AppRegistry } from '../../src/app-registry.js';
import { loadConfig } from '../../src/config.js';
import { estimatedContextTokens, estimateTokens, foldImages, IMAGE_TOKENS, messageTokens, SUMMARY_PREFIX, textTokens, TokenMeter } from '../../src/context.js';
import { mediaTokens } from '../../src/media.js';
import { itemizeSystemPrompt, itemizeWorkingContext } from '../../src/prompt-itemization.js';
import { systemInstructions } from '../../src/prompts.js';
import { Store } from '../../src/store.js';
import { WebUi } from '../../src/webui/server.js';
import { html, setLang } from '../../src/webui/public/lib.js';
import { PromptWorkspace } from '../../src/webui/public/pages/prompt.js';
import { handleControl, serveControl } from '../../src/control.js';
import { installStaticPackageApp } from '../helpers/packaged-apps.js';

const activities = [
  { plugin: 'garden', activity: '看花', tools: ['visit'], instructions: 'Read {{persona}} literally.' },
  { plugin: 'garden', activity: 'Plant', tools: ['plant'], instructions: '春天播种。'.repeat(100) },
];
const directory = [{ name: 'water', summary: 'Water a flower' }];
const template = 'Hello {{persona}}!<!-- allow-fiction --> F<!-- /allow-fiction -->\n<!-- current-context -->\nEnd.  ';
const sum = (rows: { tokens: number }[]) => rows.reduce((total, row) => total + row.tokens, 0);

test('prompt sections preserve literal substitutions, separators, app ordering and whole-text token rounding', () => {
  const config = { persona: '小月 $&🌿', systemPrompt: template, life: { allowFiction: false } };
  const result = itemizeSystemPrompt(config, activities, directory, ['Mind the garden'], 4000);
  const { blocks, text } = result;
  assert.equal(text, systemInstructions(config, activities, directory, ['Mind the garden']));
  assert.ok(text.startsWith('Hello 小月 $&🌿!\nEnd.\n\n## Platform Notes\n- Mind the garden\n\nOnline activity'));
  assert.ok(text.includes('\n\n### 看花 (garden)\nAvailable tools: visit\nRead {{persona}} literally.\n\n### Plant (garden)'));
  assert.ok(text.endsWith('- water: Water a flower'));
  assert.equal(blocks[0]!.content, 'Hello !\nEnd.');
  assert.equal(blocks[1]!.content, config.persona);
  assert.deepEqual(blocks.filter(row => row.category === 'activity').map(row => row.label), ['garden · 看花', 'garden · Plant']);
  assert.equal(new Set(blocks.map(row => row.id)).size, blocks.length);
  assert.equal(result.totalChars, text.length);
  assert.equal(result.totalChars, blocks.reduce((n, row) => n + row.chars, 0));
  assert.equal(sum(blocks), textTokens(text));
  assert.equal(result.totalTokens, sum(blocks));
  assert.ok(Math.abs(blocks.reduce((n, row) => n + row.share, 0) - 1) < 1e-10);
  assert.equal(result.budgetShare, sum(blocks) / 4000);
  assert.equal(itemizeSystemPrompt({ ...config, life: { allowFiction: true } }).text, 'Hello 小月 $&🌿! F\nEnd.');
  assert.equal(itemizeSystemPrompt({ ...config, systemPrompt: 'unfinished' }).text, 'unfinished');
});

const secret = 'configured-private-value';
const bearer = 'operator-login-credential';
const tool = { name: 'read', description: 'Look it up', parameters: { type: 'object', properties: {} } };
const system: AgentMessage = { role: 'system', content: 'Instructions ' + secret, toolsAdded: [tool], timestamp: 1 };
const media = { type: 'media' as const, mimeType: 'audio/ogg', seconds: 12, data: 'AUDIO_BLOB' };
const observation: AgentMessage = {
  role: 'observation', batchId: 'batch', eventIds: [], lifeOnly: false, timestamp: 5,
  content: [{ type: 'text', text: 'Chat record ' + secret }, { type: 'image', mimeType: 'image/png', data: 'IMAGE_BLOB' }, media],
};
const snapshot = runtimeMessage({
  format: 'snapshot', myHabits: [{ id: 'h1', text: '品茶' }], practices: [], impressions: [], impressionIndex: [],
  recalled: [{ id: 'r1', text: secret }], pursuits: [], activeCommitmentsAndPlans: [], recentEvents: [],
  actualActions: [{ args: { password: 'HIDDEN_PASSWORD' } }], extra: { token: 'HIDDEN_TOKEN' },
});
const delta = runtimeMessage({
  format: 'delta', now: 'now', recalled: { removedIds: ['r1'], upsert: [] },
  myHabits: { removedIds: [], upsert: [{ id: 'h2', text: 'read' }] },
});
const messages: AgentMessage[] = [
  system, { role: 'user', content: SUMMARY_PREFIX + '\nYesterday ' + bearer, timestamp: 2 }, snapshot, delta, observation,
  ...foldImages([observation]).messages,
  fauxAssistantMessage(fauxToolCall('read', { apiKey: 'HIDDEN_KEY', query: secret, dataBase64: 'IMAGE_BLOB' })),
  { role: 'toolResult', toolCallId: 't', toolName: 'read', timestamp: 7, isError: false, content: [
    { type: 'text', text: '{"headers":[["Authorization","HIDDEN_HEADER"]],"url":"data:image/png;base64,INLINE_BLOB"}' },
    { type: 'text', text: 'Authorization: Bearer HIDDEN_AUTH\n' + secret },
    { type: 'text', text: 'sk-HIDDEN_UNCONFIGURED base64://INLINE_BLOB' },
  ] },
  { role: 'system', content: '', toolsRemoved: [{ name: 'read' }], toolsAdded: [{ ...tool, name: 'write' }], timestamp: 8 },
  fauxAssistantMessage('A short private note'),
];
const unsafe = /configured-private|operator-login|HIDDEN_|_BLOB/;

test('Working Context accounts for saved state, tools and media without repricing folded text or exposing payloads', () => {
  const result = itemizeWorkingContext({ messages, generation: 2, updatedAt: 100 }, { secrets: [secret, bearer], contextBudget: 10000 });
  const cost = (id: string) => result.categories.find(row => row.id === id)!;
  assert.equal(result.basis, 'estimate');
  assert.equal(result.tokens, estimatedContextTokens(messages));
  assert.equal(sum(result.categories), result.tokens);
  assert.equal(cost('tools').tokens, estimateTokens([{ ...tool, name: 'write' }]));
  assert.equal(cost('summary').tokens, messageTokens(messages[1]!));
  const runtime = cost('runtime_data');
  assert.deepEqual(runtime.formats, { snapshot: 1, delta: 1 });
  assert.equal(runtime.tokens, messageTokens(snapshot) + messageTokens(delta));
  assert.equal(sum(runtime.detail!), runtime.tokens);
  assert.equal(runtime.detail!.find(row => row.id === 'myHabits')!.count, 2);
  assert.equal(runtime.detail!.find(row => row.id === 'recentEvents')!.count, 1);
  assert.equal(runtime.detail!.length, 10);
  assert.equal(cost('images').tokens, IMAGE_TOKENS);
  assert.equal(cost('media').tokens, mediaTokens(media));
  assert.equal(cost('observations').tokens, messageTokens(observation) + messageTokens(messages[5]!) - IMAGE_TOKENS - mediaTokens(media));
  assert.equal(cost('results').tokens, messageTokens(messages[7]!));
  assert.equal(cost('notes').count, 1);
  assert.equal(cost('calls').count, 1);
  assert.match(result.items[4]!.preview, /\[image ~2000 tok\].*\[media audio\/ogg ~392 tok\]/s);
  assert.match(result.items[5]!.preview, /Folded/);
  assert.doesNotMatch(JSON.stringify(result), unsafe);
});

test('inspector keeps only bounded recent excerpts, in order, and ignores a stale meter', () => {
  const response = fauxAssistantMessage('Note');
  response.usage.input = 800;
  const meter = new TokenMeter();
  meter.observe([system], response, 'old');
  const checkpoint = { generation: 2, updatedAt: 100, anchor: meter.anchor, route: 'new',
    messages: [system, response, ...Array.from({ length: 50 }, (_, index): AgentMessage =>
      ({ role: 'user', content: index + ' ' + '中文🌿 '.repeat(500), timestamp: index }))] };
  const result = itemizeWorkingContext(checkpoint, { secrets: [secret] });
  assert.equal(result.basis, 'estimate');
  assert.equal(result.tokens, estimatedContextTokens(checkpoint.messages));
  assert.equal(result.items.length, 40);
  assert.equal(result.items[0]!.index, 13);
  assert.ok(result.items.at(-1)!.preview.startsWith('49 '));
  assert.ok(result.items.every(item => item.preview.length <= 500 && !/[\uD800-\uDFFF]/u.test(item.preview)));
  assert.equal(result.utilizationPct, null);
});

test('WebUI uses static catalogs offline and live tool summaries on the socket, then reads only current saved references', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-webui-'));
  const configPath = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  config.model.id = 'gpt-4o';
  config.apps.discord_main = { app: 'discord', enabled: true, accountId: '1234567890123456789', tokenEnv: 'DISCORD_BOT_TOKEN', tools: { allow: '*', deny: ['bulkDeleteMessages'] }, settings: {} };
  installStaticPackageApp(join(dir, 'apps'), 'discord'); // index.mjs throws if imported.
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(dir, config.personaFile), 'Qiuyue');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: secret }, changes: [] }));
  const paths = WebUi.paths(configPath);
  const app = new WebUi(configPath, bearer, paths);
  const server = await app.listen('127.0.0.1', 0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (path: string, body?: object) => {
    const response = await fetch(base + path, { headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    const value = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(value.error));
    assert.doesNotMatch(JSON.stringify(value), unsafe);
    return value;
  };
  let store: Store | undefined;
  let control: Awaited<ReturnType<typeof serveControl>> | undefined;
  t.after(async () => {
    app.close(); server.closeAllConnections(); server.close();
    control?.closeClients(); control?.close(); store?.close();
    rmSync(dir, { force: true, recursive: true });
  });

  const endpoint = '/api/context/breakdown';
  assert.equal((await fetch(base + endpoint)).status, 401);
  assert.equal((await request(endpoint)).available, false);
  const offline = await request('/api/prompt/preview', { template });
  assert.equal(offline.pluginSource, 'builtin');
  assert.ok(offline.deferredTools.some((item: any) => item.name.startsWith('discord_main__')));
  assert.ok(!offline.deferredTools.some((item: any) => item.name.endsWith('__bulkDeleteMessages')));
  assert.ok(offline.text.includes(offline.deferredTools[0].name));
  assert.equal(offline.chars, offline.text.length);
  assert.equal(offline.tokens, textTokens(offline.text));
  assert.equal(offline.budget.contextBudget, 128000);
  assert.equal(existsSync(paths.database), false);

  store = new Store(paths.database);
  assert.equal((await request(endpoint)).available, false);
  const host = new AppHost();
  t.mock.method(host, 'platformNotes', () => ['Live notes ' + secret]);
  const manager = new AppManager({ config: loadConfig(configPath), host, registry: new AppRegistry(), store });
  manager.connect({ maintain: (_, change) => change() }, undefined, () => activities,
    () => [...directory, { name: 'dig', summary: 'Use ' + secret + ' sk-HIDDEN_KEY' }]);
  control = await serveControl(paths.socket, request => handleControl(store!, request, undefined, manager), undefined, { configPath, database: paths.database });
  const live = await request('/api/prompt/preview', { template });
  assert.equal(live.pluginSource, 'running');
  assert.deepEqual(live.activities, activities);
  assert.ok(live.text.includes('Live notes'));
  assert.ok(live.text.includes('- water: Water a flower'));
  assert.equal(live.deferredTools.length, 2);
  assert.equal(sum(live.blocks), live.tokens);

  const generation = store.settings().generation;
  const response = fauxAssistantMessage('Note ' + secret);
  response.usage = { ...response.usage, input: 600, cacheRead: 100, output: 20 };
  const meter = new TokenMeter();
  const requestMessages = [...messages.slice(0, 4), observation, ...messages.slice(6)];
  store.saveContext({ identity: 'test', generation, sources: [], messages: requestMessages });
  const persisted = store.loadContext('test')!.messages;
  meter.observe(persisted, response, 'route');
  const saved = [...persisted, response, delta, delta];
  store.saveContext({ identity: 'test', generation, sources: [], messages: saved, anchor: meter.anchor, route: 'route' });
  const context = await request(endpoint);
  assert.ok(context.available && context.updatedAt > 0);
  assert.equal(context.messageCount, saved.length);
  assert.equal(context.generation, generation);
  assert.equal(context.basis, 'usage');
  assert.equal(context.measuredTokens, 720);
  assert.equal(context.estimatedTokens, 2 * messageTokens(delta));
  assert.equal(context.utilizationPct, context.tokens / 128000 * 100);
  assert.equal(sum(context.categories), estimatedContextTokens(saved));
  assert.match(context.items[4].preview, /Folded.*audio/);
  assert.equal(context.items.at(-1).format, 'delta');
  assert.deepEqual((await request(endpoint + '?summary=1')).items, []);
  store.bumpGeneration();
  assert.equal((await request(endpoint)).available, false);
});

test('prompt workspace expands sections, translates context costs and clears forgotten excerpts', async t => {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, { document, window });
  t.after(() => {
    render(null, root);
    setLang('en');
    for (const key of ['document', 'window']) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const prompt = itemizeSystemPrompt({ persona: '月', systemPrompt: template, life: { allowFiction: false } }, activities, directory, [], 4000);
  let restored = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/prompt') return Response.json({ builtin: template });
    if (url === '/api/prompt/preview') return Response.json({ ...prompt, chars: prompt.totalChars, tokens: prompt.totalTokens });
    if (url === '/api/context/breakdown') return Response.json(restored ? { available: false }
      : itemizeWorkingContext({ messages, generation: 2, updatedAt: 100 }, { secrets: [secret, bearer], contextBudget: 10000 }));
    return Response.json([]);
  });
  const show = async () => {
    const overview = { databaseId: restored ? 'restored' : 'original' };
    await act(() => { render(html`<${PromptWorkspace} overview=${overview} />`, root); });
    await act(() => setImmediate());
  };
  const click = async (selector: string) => {
    await act(() => { root.querySelector<HTMLElement>(selector)!.click(); });
    await act(() => setImmediate());
  };
  await show();
  await click('.segmented button:nth-child(2)');
  assert.equal(root.querySelectorAll('.token-stack span').length, prompt.blocks.length);
  await click('.token-breakdown tbody tr:nth-child(2) button');
  assert.equal(root.querySelector('.token-breakdown pre')?.textContent, '月');
  setLang('zh');
  await click('.segmented button:nth-child(3)');
  assert.match(root.textContent!, /实时工作上下文分析/);
  assert.match(root.querySelector('.token-breakdown')!.textContent!, /唤醒的记忆/);
  assert.match(root.querySelector('.context-items')!.textContent!, /A short private note/);
  restored = true;
  await show();
  assert.doesNotMatch(root.textContent!, /A short private note/);
});

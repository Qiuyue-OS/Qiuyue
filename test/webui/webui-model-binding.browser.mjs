// Run with node_modules/.bin/tsx and the same Playwright setup as webui-setup.browser.mjs.
// Both endpoints are test-owned. Only B has a key. No cloud provider calls.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeInstallation } from '../../src/init.ts';
import { WebUi } from '../../src/webui/server.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
delete process.env.CUSTOM_API_KEY;
const token = randomUUID();
const api = 'openai-completions';

async function endpoint() {
  const hits = [];
  const server = createServer(async (req, res) => {
    const hit = { url: req.url, auth: req.headers.authorization != null, matches: req.headers.authorization === 'Bearer ' + token };
    hits.push(hit);
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'vision' }] }));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    hit.temperature = payload.temperature;
    hit.frequencyPenalty = payload.frequency_penalty;
    const name = payload.tools?.[0]?.function?.name;
    const call = name === 'probe_ok' || name === 'probe_echo';
    const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'check', type: 'function',
      function: { name, arguments: '{"word":"ok","items":[]}' } }] } : { role: 'assistant', content: 'OK' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, hits, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' };
}

async function run(width, a, b) {
  const dir = mkdtempSync(join(tmpdir(), 'model-binding-'));
  const file = join(dir, 'config.json');
  await initializeInstallation({ configPath: file, lang: 'en', installLocalChat: false });
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const local = { provider: 'local-server', api, id: 'vision', baseUrl: a.baseUrl, apiKeyEnv: 'QIUYUE_LOCAL_NO_AUTH',
    input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };
  writeFileSync(file, JSON.stringify({ ...read(), model: local }));
  const operator = randomUUID();
  const ui = new WebUi(file, operator, WebUi.paths(file));
  const server = await ui.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height: width === 375 ? 812 : 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let checkingConflict = false;
  page.on('console', message => {
    if (message.type() === 'error' && !(checkingConflict && /Failed to load resource:.*409/.test(message.text()))) errors.push(message.text());
  });
  const action = name => page.getByRole('button', { name, exact: true });
  const custom = action('Custom');
  const address = page.locator('[id="field-model.baseUrl"]');
  const id = page.locator('#model-models-id');
  const checks = [['List', '/api/providers/models'], ['Send a test request', '/api/test/model'], ['Probe capabilities', '/api/probe/model']];
  const perform = async label => {
    const route = checks.find(([name]) => name === label)[1];
    const response = page.waitForResponse(result => result.url() === base + route);
    await action(label).click();
    const result = await response;
    assert.equal(result.status(), 200, route);
    const body = await result.json();
    if (label === 'List') assert.deepEqual(body.models, ['vision']);
    else assert.equal(body.ok, true, route);
    await page.locator('.model-editor:visible button.primary:enabled').waitFor();
  };
  const assertBlocked = async () => {
    for (const [label] of checks) assert.ok(await action(label).isDisabled(), label);
    assert.ok(await action('Review and save…').isDisabled());
  };
  const proof = async stage => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.ok(!(await page.locator('body').innerText()).includes(token));
    if (process.env.PROOF_DIR) await page.screenshot({ path: join(process.env.PROOF_DIR, width + '-' + stage + '.png') });
  };
  try {
    assert.ok((await context.request.post(base + '/login', { form: { token: operator } })).ok());
    const profile = { id: 'service-b', name: 'custom', api, apiKeyEnv: 'CUSTOM_API_KEY', baseUrl: b.baseUrl };
    assert.ok((await context.request.put(base + '/api/providers', { data: { providers: [profile] } })).ok());
    const { revision } = await (await context.request.get(base + '/api/secrets')).json();
    assert.ok((await context.request.put(base + '/api/secrets', { data: { revision, name: profile.apiKeyEnv, value: token } })).ok());
    await page.goto(base + '/#/models/main');
    await page.locator('#model-models option[value="vision"]').waitFor({ state: 'attached' });
    await perform('Send a test request');
    await perform('Probe capabilities');
    await custom.click();
    await id.fill('vision');
    // On the vulnerable revision these controls dispatch B's key to A.
    for (const [label] of checks) if (await action(label).isEnabled()) await perform(label);
    console.log(width, 'after switch: A requests', a.hits.length, 'with Authorization', a.hits.filter(hit => hit.auth).length);
    assert.equal(a.hits.filter(hit => hit.auth).length, 0);
    assert.equal(await address.inputValue(), '');
    await assertBlocked();
    await action('Discard').click();
    assert.equal(await page.locator('#model-models-base').inputValue(), a.baseUrl);
    await custom.click();
    await address.fill(a.baseUrl);
    await id.fill('vision');
    await assertBlocked();
    await page.locator('.model-editor:visible .advanced-model summary').click();
    await page.locator('[id="field-model.apiKeyEnv"]').fill('CUSTOM_API_KEY');
    await assertBlocked();
    await proof('unbound');
    await address.fill(b.baseUrl);
    await assertBlocked();
    assert.equal(b.hits.length, 0);
    await page.getByRole('combobox', { name: 'Fill from provider', exact: true }).selectOption('service-b');
    assert.equal(await address.inputValue(), b.baseUrl);
    for (const [label] of checks) await perform(label);
    assert.ok(b.hits.some(hit => hit.url === '/v1/models'));
    assert.ok(b.hits.filter(hit => hit.url === '/v1/chat/completions').length > 2);
    assert.ok(b.hits.every(hit => hit.matches));
    await address.fill(a.baseUrl);
    await assertBlocked();
    await page.getByRole('combobox', { name: 'Fill from provider', exact: true }).selectOption('service-b');
    // A single fill() won't catch a controlled input losing the decimal point on each keystroke.
    await page.locator('[id="field-model.samplingParams.temperature"]').pressSequentially('0.75');
    await page.locator('[id="field-model.samplingParams.frequency_penalty"]').pressSequentially('-0.05');
    await action('Review and save…').click();
    await action('Save').click();
    await page.locator('.savebar').waitFor({ state: 'hidden' });
    assert.equal(read().model.baseUrl, b.baseUrl);
    assert.equal(read().model.apiKeyEnv, 'CUSTOM_API_KEY');
    assert.deepEqual(read().model.samplingParams, { temperature: 0.75, frequency_penalty: -0.05 });
    await page.reload();
    await perform('Send a test request');
    assert.equal(b.hits.at(-1).temperature, 0.75);
    assert.equal(b.hits.at(-1).frequencyPenalty, -0.05);
    await proof('bound');
    await id.fill('vision-draft');
    // A second operator removes B while the first page still has its saved binding.
    const { revision: secretRevision } = await (await context.request.get(base + '/api/secrets')).json();
    const { raw, hash } = await (await context.request.get(base + '/api/config')).json();
    assert.ok((await context.request.put(base + '/api/config', { data: { hash, secretRevision, raw: { ...raw, model: local } } })).ok());
    assert.ok((await context.request.put(base + '/api/providers', { data: { providers: [], secretRevision } })).ok());
    const before = [a.hits.length, b.hits.length];
    checkingConflict = true;
    // The first 409 blocks every stale control. Check the two remaining
    // server guards directly with the same previously reviewed target.
    const response = page.waitForResponse(res => res.url() === base + '/api/providers/models');
    await action('List').click();
    assert.equal((await response).status(), 409);
    await page.locator('.revision-notice button:enabled').waitFor();
    assert.equal(await page.locator('.model-editor:visible .model-check').count(), 0);
    for (const [label] of checks) assert.ok(await action(label).isDisabled());
    for (const [, route] of checks.slice(1)) {
      const stale = await context.request.post(base + route, {
        data: { model: raw.model, requireVision: true, configHash: hash, secretRevision },
      });
      assert.equal(stale.status(), 409, route);
    }
    await page.locator('.revision-notice button').click();
    assert.equal(await id.inputValue(), 'vision-draft');
    assert.equal(await address.inputValue(), b.baseUrl);
    await assertBlocked();
    await proof('conflict');
    assert.deepEqual([a.hits.length, b.hits.length], before);
    assert.ok(b.hits.every(hit => hit.matches));
    assert.equal(a.hits.filter(hit => hit.auth).length, 0);
    assert.deepEqual(errors, []);
    console.log('PASS', width, 'A', a.hits.length, 'requests, 0 Authorization. B', b.hits.length,
      'requests, all matched after selection. 3 stale checks returned 409 with no traffic to A or B.');
  } finally {
    await context.close();
    await ui.closeAsync();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  for (const width of [1366, 375]) {
    const a = await endpoint(), b = await endpoint();
    try { await run(width, a, b); }
    finally { for (const item of [a, b]) { item.server.closeAllConnections(); item.server.close(); } }
  }
} finally { await browser.close(); }

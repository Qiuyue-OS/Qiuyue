// Run with Node after npm run build. Only test-owned loopback servers and
// synthetic accounts are used. Both tabs exercise the real management API.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Credentials, credentialPaths } from '../dist/credentials.js';
import { deepSeekStore, DEEPSEEK, PLATFORM } from '../dist/deepseek-store.js';
import { messagesUrl } from '../dist/deepseek-http.js';
import { WebUi } from '../dist/webui/server.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
delete process.env.DEEPSEEK_API_KEY;
const local = globalThis.fetch;
const key = 'DEEPSEEK_API_KEY';
const direct = { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: key };
const account = { ...direct, apiKeyEnv: DEEPSEEK };
const api = 'openai-completions';
const envelope = biz_data => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
const stream = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
function messages() {
  const data = [
    { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: direct.id, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call', name: 'report_color', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"color":"red"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return stream(data.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''));
}

async function gateway(expected) {
  const hits = [];
  const server = createServer(async (req, res) => {
    hits.push(req.headers.authorization === 'Bearer ' + expected);
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'vision' }] }));
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    const echo = tools?.some(t => t.function?.name === 'probe_echo') && !messages.some(m => m.role === 'tool');
    const delta = echo ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function',
      function: { name: 'probe_echo', arguments: '{"word":"ok","items":[{"type":"text","text":"hi"}]}' } }] }
      : { role: 'assistant', content: 'OK' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: echo ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, hits, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' };
}

async function run(lang, width) {
  const pick = (en, zh) => lang === 'zh' ? zh : en;
  const temp = mkdtempDisposableSync(join(tmpdir(), 'b4-tabs-'));
  const file = join(temp.path, 'config.json');
  const operator = randomUUID(), keyA = randomUUID(), keyB = randomUUID(), a = randomUUID(), b = randomUUID();
  const first = await gateway(keyA), second = await gateway(keyA);
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url)));
  raw.uiLanguage = lang;
  raw.model = { ...direct, baseUrl: first.baseUrl };
  const write = () => writeFileSync(file, JSON.stringify(raw));
  write();
  writeFileSync(join(temp.path, raw.personaFile), 'Fixture');
  const credentials = () => new Credentials(credentialPaths(file), {});
  credentials().set(key, keyA, credentials().revision);
  deepSeekStore(credentials().get).save({ issuer: PLATFORM, deviceId: randomUUID(), generation: randomUUID(), token: a, status: 'ok' });
  const web = new WebUi(file, operator, WebUi.paths(file));
  const server = await web.listen('127.0.0.1', 0);
  const root = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ locale: lang, viewport: { width, height: width === 375 ? 832 : 930 } });
  const get = async path => (await context.request.get(root + path)).json();
  const send = (path, data, method = 'POST') => context.request.fetch(root + path, { method, data });
  const errors = [], privateValues = [a, b, keyA, keyB, operator, '/dsh/authorize', '/oauth/callback'];
  const counts = { conflicts: 0, keyWallet: 0, keyCalls: 0, aCalls: 0, bCalls: 0 };
  let init, expire = false;
  const unsafe = text => privateValues.some(v => text.includes(v));
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    const headers = new Headers(options?.headers);
    if ([first, second].some(g => url.startsWith(g.baseUrl))) return local(input, options);
    if (['http://127.0.0.1:11434/v1/models', 'http://127.0.0.1:1234/v1/models'].includes(url)) {
      assert.ok(!headers.has('authorization'));
      return Response.json({ data: [] });
    }
    if (url.endsWith('/auth_init')) {
      init = JSON.parse(options.body);
      privateValues.push(init.state);
      return envelope({ authorize_id: 'approval', authorize_url: PLATFORM + '/dsh/authorize?id=approval', expires_in: 60 });
    }
    if (url.endsWith('/auth_exchange')) return envelope({ token: b, authorized_url: PLATFORM + '/dsh/authorized?id=approval', user: { email: 'test@invalid' } });
    if (url.endsWith('/logout')) return envelope(null);
    if (url.endsWith('/get_user_summary')) {
      if (expire) return Response.json({}, { status: 401 });
      const balance = headers.get('x-dsh-auth-token') === a ? '811.22' : '933.44';
      return envelope({ normal_wallets: [{ currency: 'CNY', balance }], bonus_wallets: [] });
    }
    if (url.endsWith('/user/balance')) {
      counts.keyWallet++;
      const amount = headers.get('authorization') === 'Bearer ' + keyA ? '55.11' : '66.22';
      return Response.json({ is_available: true, balance_infos: [{ currency: 'USD', topped_up_balance: amount, granted_balance: '0', total_balance: amount }] });
    }
    if (url === messagesUrl) {
      if (headers.get('x-dsh-auth-token') === a) counts.aCalls++;
      else counts.bCalls++;
      return messages();
    }
    if (url.endsWith('/chat/completions')) {
      counts.keyCalls++;
      assert.ok(headers.get('authorization') === 'Bearer ' + keyB);
      const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'report_color', arguments: '{"color":"red"}' } }] };
      return stream('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
    }
    errors.push('unexpected upstream');
    throw new Error('Unexpected upstream');
  };
  const shot = async (page, name) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    const check = await page.evaluate(() => {
      const close = document.querySelector('[role=dialog] header button.icon');
      const r = close?.getBoundingClientRect();
      return { width: document.documentElement.scrollWidth - innerWidth,
        clear: !r || close.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        text: JSON.stringify([document.body.innerHTML, location.href, localStorage, sessionStorage, history.state]) };
    });
    assert.ok(check.width <= 1 && check.clear && !unsafe(check.text), name);
    if (process.env.PROOF_DIR) await page.screenshot({ path: join(process.env.PROOF_DIR, [lang, width, name].join('-') + '.png'), fullPage: true });
  };
  let walletRequests = 0;
  const newTab = async (path = '/#/models') => {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('request', req => { if (req.url().includes('/api/deepseek/balance?source=apiKey')) walletRequests++; });
    page.on('pageerror', () => errors.push('page error'));
    page.on('console', m => {
      if (unsafe(m.text()) || m.type() === 'error' && !/Failed to load resource:.*(409|422)/.test(m.text())) errors.push('console');
    });
    await page.goto(root + path);
    return page;
  };
  const btn = (page, en, zh) => page.getByRole('button', { name: pick(en, zh), exact: true });
  const test = page => btn(page, 'Send a test request', '发送测试请求');
  const method = page => btn(page, 'Sign in with DeepSeek', 'DeepSeek 登录');
  const keyButton = page => btn(page, 'Use DeepSeek API key', '改用 DeepSeek API Key');
  const amount = (page, value) => page.locator('.deepseek-currency').getByText(value, { exact: true }).first().waitFor();
  const confirm = page => page.locator('.modal-foot button.primary');
  const review = page => btn(page, 'Review and save…', '检查并保存…');
  const reset = page => page.locator('.revision-notice button:enabled');
  const clear = async page => {
    await reset(page).waitFor();
    assert.equal(await page.locator('.model-check,.deepseek-currency,[role=dialog]').count(), 0);
  };
  const check409 = async (response, expected) => {
    assert.equal(response.status(), 409);
    const data = await response.json();
    assert.ok(['secret_revision_mismatch', 'credential_binding_mismatch', 'config_changed', 'session_changed'].includes(data.code));
    if (expected) assert.equal(data.code, expected);
    counts.conflicts++;
  };
  try {
    assert.ok((await context.request.post(root + '/login', { form: { token: operator } })).ok());
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === root) return route.continue();
      errors.push('unexpected origin');
      return route.abort();
    });
    await context.addInitScript(() => {
      window.open = (url, target, flags) => {
        window.handoff = url === 'https://platform.deepseek.com/dsh/authorize?id=approval' && target === '_blank' && flags === 'noopener,noreferrer';
        return null;
      };
    });
    // Setup can be revisited in the same profile. The shortcut removes the
    // override in the draft, so it must also drop the old credential.
    const wizard = await newTab();
    await wizard.evaluate(() => { sessionStorage.setItem('qiuyue_wizard_step', '2'); });
    await wizard.goto(root + '/');
    await wizard.reload();
    await btn(wizard, 'Sign in with DeepSeek', 'DeepSeek 登录').click();
    await amount(wizard, '811.22');
    await keyButton(wizard).click();
    await btn(wizard, 'Test connection', '测试连接').click();
    await wizard.locator('#wizard-api-key-error').waitFor();
    await shot(wizard, 'wizard-unbound');
    await wizard.close();
    const page = await newTab();
    const address = page.locator('[id="field-model.baseUrl"]');
    await address.fill('');
    await delay(350);
    await page.locator('#model-models-provider').selectOption('openai');
    await page.locator('#model-models-provider').selectOption('deepseek');
    await delay(350);
    assert.equal(counts.keyWallet, 0);
    assert.ok(await test(page).isDisabled());
    await method(page).click();
    await amount(page, '811.22');
    await keyButton(page).click();
    await page.locator('.endpoint-choices:visible').getByRole('button', { name: pick('Custom', '自定义接口') }).click();
    await address.fill(second.baseUrl);
    await page.locator('.model-editor:visible .advanced-model summary').click();
    await page.locator('[id="field-model.apiKeyEnv"]').fill(key);
    for (const button of [test(page), review(page), btn(page, 'List', '获取列表'), btn(page, 'Probe capabilities', '探测能力')]) {
      assert.ok(await button.isDisabled());
    }
    await shot(page, 'blocked');
    const { hash } = await get('/api/config');
    const versions = { configHash: hash, secretRevision: credentials().revision };
    const custom = { ...direct, api, baseUrl: second.baseUrl, id: 'vision', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 };
    const profile = { id: 'ds', name: 'deepseek', api, baseUrl: second.baseUrl, apiKeyEnv: key };
    await check409(await context.request.get(root + '/api/deepseek/balance?source=apiKey&secretRevision=' + versions.secretRevision));
    await check409(await send('/api/providers/models', { provider: profile, providerId: 'deepseek', ...versions }));
    await check409(await send('/api/providers', { providers: [profile], ...versions }, 'PUT'));
    for (const path of ['test/model', 'probe/model', 'eval/run', 'eval/model']) {
      await check409(await send('/api/' + path, { model: custom, ...versions }));
    }
    await check409(await send('/api/config', { raw: { ...raw, model: custom }, hash, secretRevision: versions.secretRevision }, 'PUT'));
    assert.deepEqual([counts.keyWallet, counts.keyCalls, first.hits.length, second.hits.length], [0, 0, 0, 0]);
    await page.close();

    // Retain the official provider, then change the role to a gateway using
    // the same key. Neither destination may borrow the ambiguous credential.
    raw.model = direct;
    write();
    const rev = credentials().revision;
    const official = { ...profile, baseUrl: 'https://api.deepseek.com' };
    assert.ok((await send('/api/providers', { providers: [official], secretRevision: rev }, 'PUT')).ok());
    raw.model = { ...custom, baseUrl: first.baseUrl };
    write();
    const ambiguous = await newTab();
    const conflict = pick('This key has conflicting endpoints.', '此密钥绑定了多个接口');
    await ambiguous.getByText(conflict).first().waitFor();
    for (const button of [test(ambiguous), btn(ambiguous, 'List', '获取列表'), btn(ambiguous, 'Probe capabilities', '探测能力')]) {
      assert.ok(await button.isDisabled());
    }
    await btn(ambiguous, 'Online services', '其他在线服务').click();
    await ambiguous.locator('#model-models-provider option[value=deepseek]').waitFor({ state: 'attached' });
    assert.equal(await ambiguous.locator('#model-models-provider').inputValue(), 'deepseek');
    await ambiguous.locator('#model-models-id').selectOption(direct.id);
    assert.ok(await test(ambiguous).isDisabled() && await review(ambiguous).isDisabled());
    await shot(ambiguous, 'shared-key');
    const setup = await newTab();
    await setup.evaluate(() => sessionStorage.setItem('qiuyue_wizard_step', '2'));
    await setup.goto(root + '/');
    await setup.reload();
    await setup.locator('#wizard-key-hint').filter({ hasText: conflict }).waitFor();
    assert.ok(await btn(setup, 'Fetch models', '获取模型列表').isDisabled());
    await btn(setup, 'Sign in with DeepSeek', 'DeepSeek 登录').click();
    await keyButton(setup).click();
    const next = btn(setup, 'Save & continue', '保存并继续');
    assert.ok(await next.isDisabled() && await btn(setup, 'Test connection', '测试连接').isDisabled());
    await shot(setup, 'wizard-shared-key');
    await setup.locator('#wizard-api-key').fill('temporary');
    assert.ok(await next.isEnabled());
    assert.equal(walletRequests, 0);
    await setup.close();
    await ambiguous.close();

    const current = await get('/api/config');
    const revision = { configHash: current.hash, secretRevision: rev };
    const mismatch = 'credential_binding_mismatch';
    await check409(await context.request.get(root + '/api/deepseek/balance?source=apiKey&secretRevision=' + rev), mismatch);
    await check409(await send('/api/providers/models', { provider: official, ...revision }), mismatch);
    await check409(await send('/api/test/model', { model: direct, ...revision }), mismatch);
    await check409(await send('/api/probe/model', { model: raw.model, ...revision }), mismatch);
    await check409(await send('/api/onboarding/model', { model: direct, hash: current.hash, secretRevision: rev }), mismatch);
    assert.equal((await get('/api/config')).hash, current.hash);
    assert.deepEqual([counts.keyWallet, counts.keyCalls, first.hits.length, second.hits.length], [0, 0, 0, 0]);
    assert.ok((await send('/api/providers', { providers: [], secretRevision: rev }, 'PUT')).ok());
    const bound = await newTab();
    await btn(bound, 'List', '获取列表').click();
    await bound.locator('#model-models option[value=vision]').waitFor({ state: 'attached' });
    await test(bound).click();
    await bound.locator('.model-check').waitFor();
    assert.ok(first.hits.length >= 2 && first.hits.every(Boolean));
    await bound.close();
    raw.model = direct;
    write();
    assert.ok((await send('/api/providers', { providers: [official], secretRevision: rev }, 'PUT')).ok());
    const provider = await newTab('/#/models/providers');
    await btn(provider, 'Edit', '编辑').click();
    const compat = provider.locator('[role=dialog] textarea');
    await compat.fill('{"supportsDeveloperRole":false}');
    const evaluator = await newTab('/#/workbench/eval');
    const execute = evaluator.getByRole('button', { name: lang === 'zh' ? /^运行 [1-9]/ : /^Run [1-9]/ });
    await execute.waitFor();
    const probe = await newTab();
    await method(probe).click();
    await amount(probe, '811.22');
    const one = await newTab(), two = await newTab();
    await amount(one, '55.11');
    for (const tab of [one, two]) {
      await method(tab).click();
      await amount(tab, '811.22');
    }
    await test(one).click();
    await one.locator('.model-check').waitFor();
    assert.equal(counts.aCalls, 1);
    assert.ok(await one.locator('.savebar').isHidden());
    await btn(one, 'Use this model', '使用此模型').click();
    await review(one).click();
    await confirm(one).waitFor();
    const prior = await get('/api/config');
    await btn(two, 'Switch account ↗', '切换账号 ↗').click();
    await two.waitForFunction(() => window.handoff);
    const callback = await local(init.redirect_uri + '?code=example&state=' + init.state, { redirect: 'manual' });
    assert.equal(callback.status, 302);
    await amount(two, '933.44');
    const saving = one.waitForResponse(r => r.url() === root + '/api/config' && r.request().method() === 'PUT');
    await confirm(one).click();
    const stale = await saving;
    assert.equal(stale.request().postDataJSON().secretRevision, rev);
    await check409(stale);
    await clear(one);
    assert.equal((await get('/api/config')).hash, prior.hash);
    assert.equal(await method(one).getAttribute('aria-pressed'), 'true');
    await shot(one, 'stale-account');
    for (const op of ['eval/run', 'eval/model', 'probe/model']) {
      await check409(await send('/api/' + op, { role: 'main', model: account, configHash: prior.hash, secretRevision: rev }));
    }
    // Exercise the actual buttons as well as the direct server guards.
    for (const [tab, action, path] of [
      [provider, btn(provider, 'Save provider', '保存供应商'), '/api/providers'],
      [evaluator, execute, '/api/eval/run'],
      [probe, btn(probe, 'Probe capabilities', '探测能力'), '/api/probe/model'],
    ]) {
      const next = tab.waitForResponse(res => res.url() === root + path && res.request().method() !== 'GET');
      await action.click();
      const response = await next;
      await check409(response);
      const body = response.request().postDataJSON();
      assert.equal(body.secretRevision, rev);
      if (tab !== provider) assert.equal(body.configHash, prior.hash);
      await clear(tab);
      if (tab === provider) {
        await reset(provider).click();
        assert.equal(await compat.inputValue(), '{"supportsDeveloperRole":false}');
        assert.equal((await get('/api/providers')).providers[0].compat, undefined);
      }
      await tab.close();
    }
    const staleAccountHits = counts.bCalls + counts.keyCalls;
    assert.equal(staleAccountHits, 0);
    await reset(one).click();
    await amount(one, '933.44');
    assert.equal(await one.locator('.model-check').count(), 0);
    assert.equal((await get('/api/config')).hash, prior.hash);
    await review(one).click();
    await confirm(one).click();
    await confirm(one).waitFor({ state: 'hidden' });
    assert.equal((await get('/api/config')).raw.model.apiKeyEnv, DEEPSEEK);
    await two.reload();
    for (const tab of [one, two]) {
      await keyButton(tab).click();
      await amount(tab, '55.11');
    }
    await btn(two, 'Replace key', '更换密钥').click();
    await two.locator('[role=dialog] input[type=password]').fill(keyB);
    await confirm(two).click();
    await amount(two, '66.22');
    const before = counts.keyWallet;
    const testing = one.waitForResponse(r => r.url() === root + '/api/test/model');
    await test(one).click();
    await check409(await testing);
    await clear(one);
    const staleKeyHits = counts.keyCalls + counts.keyWallet - before;
    assert.equal(staleKeyHits, 0);
    await shot(one, 'stale-key');
    await reset(one).click();
    await amount(one, '66.22');
    await test(one).click();
    await one.locator('.model-check').waitFor();
    assert.equal(counts.keyCalls, 1);
    await method(one).click();
    await amount(one, '933.44');
    await test(one).click();
    await one.locator('.model-check').waitFor();
    expire = true;
    const refresh = one.waitForResponse(r => r.url().includes('/api/deepseek/balance'));
    await btn(one, 'Refresh', '刷新').click();
    assert.equal((await refresh).status(), 422);
    await clear(one);
    await one.getByText(pick('Sign in again.', '请重新登录。'), { exact: true }).waitFor();
    await shot(one, 'reauth');
    await reset(one).click();
    await delay(300);
    assert.equal(await one.locator('.revision-notice,.model-check,.deepseek-currency').count(), 0);
    assert.ok(await test(one).isDisabled());
    expire = false;
    deepSeekStore(credentials().get).save({ issuer: PLATFORM, deviceId: randomUUID(), generation: randomUUID(), token: a, status: 'ok' });
    await one.reload();
    await two.reload();
    await amount(one, '811.22');
    await test(one).click();
    await one.locator('.model-check').waitFor();
    await btn(two, 'Sign out', '退出登录').click();
    await two.getByText(pick('Signed out.', '已退出登录。'), { exact: true }).waitFor();
    await one.evaluate(visibility => {
      if (visibility) document.dispatchEvent(new Event('visibilitychange'));
      else window.dispatchEvent(new Event('focus'));
    }, width === 375);
    await clear(one);
    assert.ok(await test(one).isDisabled());
    await shot(one, 'signed-out');
    assert.deepEqual(errors, []);
    console.log('PASS', lang, width, JSON.stringify({ ...counts, staleAccountHits, staleKeyHits, gatewayHits: first.hits.length, otherHits: second.hits.length }));
  } finally {
    globalThis.fetch = local;
    await context.close();
    await web.closeAsync();
    for (const item of [server, first.server, second.server]) { item.closeAllConnections(); item.close(); }
    temp.remove();
  }
}

try {
  for (const lang of ['en', 'zh']) for (const width of [1366, 375]) await run(lang, width);
} finally { await browser.close(); }

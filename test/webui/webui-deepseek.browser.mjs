// Run with node_modules/.bin/tsx, Playwright and a loopback-only fixture. No provider
// traffic, installed profile, model service, or real browser hand-off.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { registerAssets } from '../../src/webui/routes/assets.ts';
import { Routes } from '../../src/webui/routes/registry.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const output = process.env.PROOF_DIR;
if (output) await mkdir(output, { recursive: true });
const unsafe = /fixture-(?:key|session|state|token)|\/dsh\/authorize/;
const keyModel = { provider: 'deepseek', id: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY' };
const oauthModel = { ...keyModel, apiKeyEnv: 'DEEPSEEK_PLATFORM_OAUTH' };
const other = { provider: 'openai', id: 'example', apiKeyEnv: 'OTHER_KEY' };
const auth = '/api/oauth/deepseek/';
const assets = new Routes();
registerAssets(assets);

function mock(lang) {
  const state = {
    hash: 'h', revision: 1, status: 'signed_out', attempt: null, phase: 'succeeded', revocation: 'confirmed',
    raw: { uiLanguage: lang, model: keyModel, review: { model: other }, embedding: { enabled: false } },
    calls: [], tests: [], saves: [], starts: 0, polls: [], errors: [], balanceMode: 'normal',
  };
  const secrets = () => ({ revision: 'r' + state.revision, entries: [{ name: keyModel.apiKeyEnv, set: true, writable: true, usedBy: [] }] });
  const status = () => ({ status: state.status, billingMode: 'prepaid', apiKeySet: true, attempt: state.attempt });
  const config = () => ({ hash: state.hash, raw: state.raw, effective: state.raw });
  function finish(phase) {
    state.attempt.phase = phase;
    if (phase === 'succeeded') { state.status = 'ok'; state.revision++; }
    return status();
  }
  async function api(path, method, body) {
    if (path.startsWith('/api/deepseek/balance?')) {
      const query = new URL(path, 'http://localhost').searchParams;
      assert.equal(query.get('secretRevision'), secrets().revision);
      if (query.get('source') === 'apiKey') {
        assert.equal(query.get('apiKeyEnv'), keyModel.apiKeyEnv);
        assert.equal(query.get('provider'), 'deepseek');
        assert.equal(query.get('api'), 'openai-completions');
      }
      path = path.split('&')[0];
    }
    state.calls.push(path);
    if (body?.secretRevision) assert.equal(body.secretRevision, secrets().revision);
    if (body?.configHash || body?.hash) assert.equal(body.configHash || body.hash, state.hash);
    switch (path) {
      case '/api/overview': return { lang, daemon: { running: false, changed: [] }, config: { valid: true, hash: state.hash },
        onboarding: { configExists: true, modelReady: Boolean(state.saves.length), personaExists: true } };
      case '/api/persona/starters': return { starters: [] };
      case '/api/life/welcome': return { phase: 'unavailable' };
      case '/api/setup/local-probes': return { env: {}, probes: [] };
      case '/api/providers': return { providers: [{ id: 'ds', name: 'deepseek', api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com', apiKeyEnv: keyModel.apiKeyEnv }] };
      case '/api/catalog': return { providers: ['deepseek', 'openai'], visionProviders: [
        { id: 'deepseek', name: 'DeepSeek', apiKeyEnv: keyModel.apiKeyEnv, defaultModel: keyModel.id, baseUrl: 'https://api.deepseek.com' },
        { id: 'openai', name: 'OpenAI', apiKeyEnv: 'OPENAI_API_KEY', defaultModel: 'example' },
      ] };
      case '/api/catalog?provider=deepseek': return { models: [{ id: 'text-only', input: ['text'] }, { id: keyModel.id, input: ['text', 'image'] }] };
      case '/api/catalog?provider=openai': return { models: [{ id: 'example', input: ['text', 'image'] }] };
      case '/api/secrets':
        if (method === 'PUT') {
          assert.equal(body.name, keyModel.apiKeyEnv);
          assert.equal(body.revision, secrets().revision);
          assert.ok(body.value === 'fixture-key');
          state.revision++;
        }
        return secrets();
      case '/api/config/check': return { valid: true };
      case '/api/config':
        if (method === 'PUT') {
          assert.deepEqual(Object.keys(body).sort(), ['hash', 'raw', 'secretRevision']);
          state.saves.push(body);
          state.raw = body.raw;
          state.hash += 'x';
        }
        return config();
      case '/api/models/resolve': {
        const { model, review } = body.raw;
        return { main: { compaction: model }, review: { thinking: review.model, compaction: review.model },
          readiness: { problems: [], uses: [] } };
      }
      case auth + 'start': {
        assert.equal(method, 'POST');
        assert.deepEqual(body, { configHash: state.hash, secretRevision: secrets().revision });
        state.starts++;
        state.started = Date.now();
        const sessionId = 'fixture-session-' + state.starts;
        state.attempt = { sessionId, phase: 'waiting', expiresAt: Date.now() + 60_000 };
        return { ...state.attempt, authUrl: 'https://platform.deepseek.com/dsh/authorize?state=fixture-state', redirectUri: 'http://localhost:4400/oauth/callback' };
      }
      case auth + 'status':
        if (state.attempt?.phase === 'waiting') {
          state.polls.push(Date.now() - state.started);
          return finish(state.phase);
        }
        return status();
      case auth + 'cancel':
        assert.equal(method, 'POST');
        assert.ok(body.sessionId === state.attempt.sessionId);
        return finish(state.phase);
      case auth + 'logout':
        assert.equal(method, 'POST');
        assert.deepEqual(body, { secretRevision: secrets().revision });
        state.revision++;
        state.status = 'signed_out';
        state.attempt = null;
        return { status: state.status, revocation: state.revocation };
      case '/api/deepseek/balance?source=oauth':
        if (state.balanceMode === 'broken') return { error: 'fixture-token' };
        if (state.balanceMode === 'slow') {
          await delay(700);
          return { source: 'oauth', balances: [{ currency: 'CNY', topUp: '777.77', bonus: '1', total: null }] };
        }
        return { source: 'oauth', isAvailable: null, balances: [
          { currency: 'CNY', topUp: '8.20', bonus: '1.00', total: null },
          { currency: 'USD', topUp: '0E-16', bonus: '0.123456789123456789', total: null },
        ] };
      case '/api/deepseek/balance?source=apiKey':
        return { source: 'apiKey', isAvailable: false, balances: [{ currency: 'USD', topUp: '3.21', bonus: '2.00', total: '5.21' }] };
      case '/api/test/model':
        assert.equal(method, 'POST');
        state.tests.push(body);
        return { ok: true, toolsProbed: true, toolCalling: 'verified', visionProbed: true, ms: 17, stopReason: 'stop', text: 'ok' };
      case '/api/onboarding/model':
        assert.equal(method, 'POST');
        state.saves.push(body);
        state.raw.model = body.model;
        state.hash += 'x';
        return { config: config(), secrets: secrets() };
      default: throw new Error('Unexpected route ' + path);
    }
  }
  const server = createServer(async (req, res) => {
    try {
      const path = req.url;
      if (path === '/api/live') { res.writeHead(204); return res.end(); }
      if (path.startsWith('/api/')) {
        let body = '';
        for await (const part of req) body += part;
        const result = await api(path, req.method, body ? JSON.parse(body) : undefined);
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(result));
      }
      const url = new URL(path, 'http://localhost');
      const asset = assets.match(req.method, url.pathname);
      assert.equal(asset?.route.kind, 'response', path);
      await asset.route.handler({ url, params: asset.params, request: req, response: res });
    } catch (error) {
      state.errors.push(error);
      res.writeHead(500);
      res.end('{}');
    }
  });
  return { server, state };
}

async function run(browser, lang, width, theme) {
  const { server, state } = mock(lang);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height: width === 375 ? 832 : 930 }, colorScheme: theme, locale: lang });
  await context.route('**/*', route => {
    const url = route.request().url();
    if (new URL(url).origin === base && !unsafe.test(url)) return route.continue();
    state.errors.push(new Error('Unexpected external or sensitive URL'));
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror', error => state.errors.push(error));
  page.on('console', msg => {
    if (msg.type() === 'error' || unsafe.test(msg.text())) state.errors.push(new Error('Unexpected console output'));
  });
  await page.addInitScript(() => {
    window.opens = 0;
    window.insecure = 0;
    window.open = (url, target, flags) => {
      if (url === 'https://platform.deepseek.com/dsh/authorize?state=fixture-state' && target === '_blank' && flags === 'noopener,noreferrer') window.opens++;
      else window.insecure++;
      return null;
    };
    const send = window.fetch;
    window.fetch = (path, init) => {
      if (/^\/api\/(oauth\/deepseek|deepseek\/balance)/.test(path)
        && (init.cache !== 'no-store' || init.redirect !== 'error' || init.mode !== 'same-origin')) window.insecure++;
      return send(path, init);
    };
  });
  const pick = (en, zh) => lang === 'zh' ? zh : en;
  const button = (en, zh) => page.getByRole('button', { name: pick(en, zh), exact: true });
  const panel = page.locator('.deepseek-panel:visible');
  const wait = (en, zh) => panel.getByText(pick(en, zh), { exact: true }).waitFor();
  const method = button('Sign in with DeepSeek', 'DeepSeek 登录');
  const key = button('Use DeepSeek API key', '改用 DeepSeek API Key');
  const test = button('Test connection', '测试连接');
  const refresh = button('Refresh', '刷新');
  const cancel = button('Cancel sign-in', '取消登录');
  const capture = async name => {
    if (!name.includes('dialog')) await page.evaluate(() => window.scrollTo(0, 0));
    const check = await page.evaluate(() => {
      const close = document.querySelector('[role=dialog] header button.icon');
      const rect = close?.getBoundingClientRect();
      return {
        clear: !close || close.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
        width: document.documentElement.scrollWidth - innerWidth, theme: document.documentElement.dataset.theme,
        panel: [...document.querySelectorAll('.deepseek-panel, .deepseek-currency')].every(el => el.scrollWidth <= el.clientWidth + 1),
        text: JSON.stringify([document.body.innerHTML, localStorage, sessionStorage, history.state, location.href]),
        insecure: window.insecure,
      };
    });
    assert.equal(check.theme, theme);
    assert.ok(check.width <= 1 && check.panel && check.clear, 'Geometry ' + name);
    assert.ok(!unsafe.test(check.text) && !check.insecure, 'Privacy ' + name);
    if (output) await page.screenshot({ path: join(output, [lang, width, theme, name].join('-') + '.png'), fullPage: !name.includes('dialog'), animations: 'disabled' });
  };
  try {
    await page.goto(base);
    await wait('5.21', '5.21');
    await wait('API key unavailable.', 'API Key 暂不可用。');
    await capture('wizard-key');
    const input = page.locator('#wizard-api-key');
    await input.fill('fixture-key');
    assert.equal(await panel.locator('.deepseek-balance').count(), 0);
    await method.click();
    await button('Continue in browser ↗', '在浏览器中登录 ↗').click();
    await cancel.waitFor();
    await capture('waiting');
    await wait('Sign-in successful.', '登录成功。');
    await wait('8.20', '8.20');
    assert.equal(await page.evaluate(() => window.opens), 1);
    assert.ok(state.polls[0] >= 1900 && state.polls[0] < 4000);
    assert.deepEqual(state.calls.filter(p => p.startsWith(auth) || p === '/api/secrets' || p.includes('source=oauth')).slice(-4),
      [auth + 'start', auth + 'status', '/api/secrets', '/api/deepseek/balance?source=oauth']);
    const rows = await panel.locator('.deepseek-currency').allTextContents();
    assert.equal(rows.length, 2);
    assert.ok(rows[0].includes('CNY') && rows[0].includes('8.20') && rows[0].includes('1.00'));
    assert.ok(rows[1].includes('USD') && rows[1].includes('0.123456789123456789'));
    assert.deepEqual(await panel.locator('.deepseek-currency b').allTextContents(), ['8.20', '1.00', '0', '0.123456789123456789']);
    assert.equal(state.saves.length, 0);
    await test.click();
    await page.locator('.wizard-progress.ok').waitFor();
    assert.deepEqual(state.tests.at(-1), { model: oauthModel, requireVision: true, configHash: 'h', secretRevision: 'r2' });
    await capture('wizard-oauth');
    const change = button('Switch account ↗', '切换账号 ↗');
    if (lang === 'zh' && width === 375 && theme === 'dark') {
      const polls = state.calls.filter(p => p === auth + 'status').length;
      await delay(2150);
      assert.equal(state.calls.filter(p => p === auth + 'status').length, polls);
      for (const [phase, notice] of [['failed', '本次登录失败。'], ['expired', '本次登录已过期。'], ['cancelled', '本次登录已取消。']]) {
        state.phase = phase;
        await change.click();
        await cancel.waitFor();
        assert.equal(await panel.locator('.deepseek-balance').count(), 0);
        assert.equal(await page.locator('.wizard-progress.ok').count(), 0);
        if (phase === 'cancelled') await cancel.click();
        await wait('', notice);
        await wait('', '原账号余额');
        assert.ok(!(await panel.innerText()).includes('登录成功'));
        assert.equal(state.status, 'ok');
        await capture(phase);
      }
      state.phase = 'succeeded';
      await change.click();
      await cancel.click();
      await wait('Sign-in successful.', '登录成功。');
      assert.equal(state.revision, 3);
      await wait('8.20', '8.20');
    }
    state.balanceMode = 'broken';
    await refresh.click();
    await wait('Could not load the balance.', '余额查询失败。');
    assert.equal(await panel.locator('.deepseek-currency').count(), 0);
    await capture('error');
    state.balanceMode = 'normal';
    await button('Retry', '重试').click();
    await wait('8.20', '8.20');
    state.balanceMode = 'slow';
    const slow = page.waitForRequest(req => req.url().includes('source=oauth'));
    await refresh.click();
    await slow;
    await key.click();
    assert.ok(await input.inputValue() === 'fixture-key');
    await test.click();
    await page.locator('.wizard-progress.ok').waitFor();
    assert.ok(state.tests.at(-1).apiKey === 'fixture-key');
    await input.fill('');
    await wait('5.21', '5.21');
    await delay(760);
    assert.ok(!(await panel.innerText()).includes('777.77'));
    state.balanceMode = 'normal';
    await method.click();
    await wait('8.20', '8.20');
    assert.equal(state.saves.length, 0);
    await button('Save & continue', '保存并继续').click();
    await page.locator('.wizard-summary').waitFor();
    assert.deepEqual(state.saves[0], { model: oauthModel, hash: 'h', secretRevision: 'r' + state.revision });
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(base + '/#/models');
    await page.reload();
    await wait('8.20', '8.20');
    const catalog = button('Online services', '其他在线服务');
    assert.equal(await method.getAttribute('aria-pressed'), 'true');
    assert.ok(await catalog.isHidden());
    await button('Send a test request', '发送测试请求').click();
    await page.locator('.model-editor:visible .note.ok').waitFor();
    assert.deepEqual(state.tests.at(-1), { model: oauthModel, requireVision: true, configHash: 'hx', secretRevision: 'r' + state.revision });
    await capture('models-oauth');
    state.revocation = theme === 'dark' ? 'unconfirmed' : 'confirmed';
    await button('Sign out', '退出登录').click();
    if (theme === 'dark') await wait('Signed out locally. Remote revocation is unconfirmed.', '已在本机退出，远端授权撤销尚未确认。');
    else await wait('Signed out.', '已退出登录。');
    assert.equal(await page.locator('.model-editor:visible .note.ok,.deepseek-balance').count(), 0);
    assert.equal(state.calls.slice(state.calls.lastIndexOf(auth + 'logout') + 1).find(path => path === '/api/secrets' || path.includes('balance')), '/api/secrets');
    await capture('logout');
    await key.click();
    await wait('5.21', '5.21');
    assert.equal(await catalog.getAttribute('aria-pressed'), 'true');
    await button('Replace key', '更换密钥').click();
    await page.getByRole('dialog').waitFor();
    await capture('key-dialog');
    await page.locator('[role=dialog] input[type=password]').fill('fixture-key');
    await page.locator('.modal-foot .primary').click();
    await wait('5.21', '5.21');
    await capture('models-key');
    const save = async () => {
      await button('Review and save…', '检查并保存…').click();
      await page.getByRole('dialog').waitFor();
      await capture('save-dialog');
      await page.locator('.modal-foot .primary').click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
    };
    await save();
    assert.deepEqual(state.saves.at(-1).raw.model, keyModel);
    await method.click();
    await button('Continue in browser ↗', '在浏览器中登录 ↗').click();
    await cancel.click();
    await wait('Sign-in successful.', '登录成功。');
    await wait('8.20', '8.20');
    assert.equal(state.saves.length, 2);
    assert.ok(await page.locator('.savebar').isHidden());
    await button('Use this model', '使用此模型').click();
    await save();
    assert.deepEqual(state.saves.at(-1).raw, { model: oauthModel, uiLanguage: lang, review: { model: other }, embedding: { enabled: false } });
    const tab = async (en, zh) => {
      const name = pick(en, zh);
      await page.getByRole('tab', { name, exact: true }).click();
      await page.getByRole('tab', { name, exact: true, selected: true }).waitFor();
    };
    await tab('Review', '记忆复盘');
    await page.locator('#review-model-models-provider').selectOption('deepseek');
    await method.click();
    await page.locator('#review-model-models-id option[value=deepseek-flash]').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#review-model-models-id').inputValue(), keyModel.id);
    state.phase = 'cancelled';
    await change.click();
    await cancel.waitFor();
    await button('Custom endpoint', '自定义接口').click();
    assert.equal(await catalog.getAttribute('aria-pressed'), 'true');
    await page.locator('#review-model-models-provider').selectOption('openai');
    await cancel.click();
    await cancel.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#review-model-models-key').inputValue(), 'OPENAI_API_KEY');
    await tab('Compaction', '上下文压缩');
    const independent = page.getByRole('checkbox', { name: pick('Configure independently', '独立配置') });
    await independent.check();
    await wait('8.20', '8.20');
    await key.click();
    await independent.uncheck();
    await tab('Primary', '主模型');
    await wait('8.20', '8.20');
    assert.equal(state.saves.length, 3);
    assert.equal(await page.evaluate(() => window.insecure), 0);
    assert.deepEqual(state.errors, []);
    console.log('Passed', lang, width, theme, { starts: state.starts, pollsMs: state.polls, tests: state.tests.length, saves: state.saves.length });
  } catch (error) {
    console.error(lang, width, theme, state.calls.slice(-10), state.errors);
    throw error;
  } finally {
    await context.close();
    server.closeAllConnections();
    server.close();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
try {
  for (const lang of ['en', 'zh']) {
    for (const width of [1366, 375]) await Promise.all(['light', 'dark'].map(theme => run(browser, lang, width, theme)));
  }
} finally { await browser.close(); }

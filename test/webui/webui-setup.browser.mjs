// Optional integration exercise. Run with node_modules/.bin/tsx, an isolated HOME,
// Playwright and Chromium. Bind only test-owned model listeners on loopback.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeInstallation } from '../../src/init.ts';
import { WebUi } from '../../src/webui/server.ts';
import { Store } from '../../src/store.ts';
import { mixedPricing } from './webui-chatgpt-usage.ts';
import { assertIconAligned } from './webui-icon-alignment.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const proof = process.env.PROOF_DIR;
const keyless = 'QIUYUE_LOCAL_NO_AUTH';
const servers = [];
const hits = [];
const forbidden = /fixture-secret|private-log-line|probe_ok|secret-action-id|Bearer |[?&]code=/;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });

async function listen(port) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    hits.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'vision-' + port }] }));
    }
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_test', type: 'function',
      function: { name: 'probe_ok', arguments: '{}' } }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return 'http://127.0.0.1:' + server.address().port;
}

async function run(lang, width, theme, local) {
  if (theme === 'dark') process.env.DEEPSEEK_API_KEY = 'fixture-secret';
  else delete process.env.DEEPSEEK_API_KEY;
  const name = [lang, width, theme].join('-');
  const dir = mkdtempSync(join(tmpdir(), 'webui-setup-'));
  const file = join(dir, 'config.json');
  const config = () => JSON.parse(readFileSync(file, 'utf8'));
  await initializeInstallation({ configPath: file, lang, installLocalChat: true });
  const raw = config();
  raw.life.enabled = false;
  raw.limits.modelCallsPerDay = 12;
  writeFileSync(file, JSON.stringify(raw));
  const secrets = join(dir, 'credentials.json');
  const before = readFileSync(secrets, 'utf8');
  const paths = WebUi.paths(file);
  const store = new Store(paths.database, false);
  for (const id of ['api', 'subscription']) {
    const at = Date.now();
    store.db.prepare('INSERT INTO calls VALUES (?, ?, ?)').run(id, at, 'example');
    store.log('model_request_finished', { callId: id, model: 'gpt-4.1', provider: 'openai', status: 'success',
      billingMode: id, usage: { input: id === 'api' ? 500000 : 250000, output: 0, cacheWrite: 0, cacheRead: 0 } });
  }
  store.log('review_stopped', { message: 'HTTP 401 private-log-line secret-action-id' });
  store.close();
  const operator = randomUUID();
  const app = new WebUi(file, operator, paths, { managed: true });
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height: width === 375 ? 812 : 900 }, colorScheme: theme, locale: lang });
  const page = await context.newPage();
  const errors = [], requests = [];
  const pick = (en, zh) => lang === 'en' ? en : zh;
  const button = (en, zh) => page.getByRole('button', { name: pick(en, zh), exact: true });
  const count = path => requests.filter(req => req.url() === base + path).length;
  page.setDefaultTimeout(15_000);
  page.on('console', msg => { if (msg.type() === 'error' || forbidden.test(msg.text())) errors.push(msg.text()); });
  page.on('pageerror', err => errors.push(err.message));
  page.on('response', response => { if (response.status() >= 400) errors.push(new URL(response.url()).pathname); });
  page.on('request', req => requests.push(req));
  const inspect = async stage => {
    await page.evaluate(() => document.fonts.ready);
    const state = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      text: JSON.stringify([document.body.innerText, sessionStorage, localStorage]),
      theme: document.documentElement.dataset.theme,
    }));
    assert.ok(state.overflow <= 1, name + ' overflow ' + stage + ' ' + state.overflow);
    assert.equal(state.theme, theme);
    assert.doesNotMatch(state.text, forbidden);
    assert.ok(!state.text.includes(operator));
    if (proof) await page.screenshot({ path: join(proof, name + '-' + stage + '.png'), animations: 'disabled' });
  };
  try {
    assert.ok((await context.request.post(base + '/login', { form: { token: operator } })).ok());
    assert.ok((await context.request.put(base + '/api/pricing', { data: mixedPricing })).ok());
    await page.goto(base + '/');
    const deepseek = button('Sign in with DeepSeek', 'DeepSeek 登录');
    const plan = button('Sign in with ChatGPT', 'ChatGPT 登录');
    const custom = page.locator('.model-choices').getByRole('button', { name: pick('Custom endpoint', '自定义接口'), exact: true });
    const routes = page.locator('#wizard-routes');
    await page.locator('.model-choices button:enabled').first().waitFor();
    assert.equal(await page.locator('.model-choices button').count(), 6);
    await deepseek.click();
    assert.ok(await routes.isHidden());
    await button('Continue in browser ↗', '在浏览器中登录 ↗').waitFor();
    assert.equal(count('/api/oauth/deepseek/start'), 0);
    const menuTop = () => custom.evaluate(el => el.getBoundingClientRect().top + window.scrollY);
    const top = await menuTop();
    await button('Use DeepSeek API key', '改用 DeepSeek API Key').click();
    await page.locator('#wizard-model-id option[value=deepseek-flash]').waitFor({ state: 'attached' });
    if (theme === 'dark') await page.getByText(pick('Using environment key', '已使用环境变量中的密钥')).waitFor();
    else await page.locator('#wizard-api-key').waitFor();
    assert.equal(await page.locator('#wizard-model-id').inputValue(), 'deepseek-flash');
    assert.match(await page.locator('#wizard-model-id').textContent(), /DeepSeek V4.1 Flash/);
    await assertIconAligned(page.locator('.meeting-privacy'));
    await inspect('deepseek');
    assert.equal(await custom.getAttribute('aria-expanded'), 'true');
    assert.equal(await button('Online services', '其他在线服务').getAttribute('aria-pressed'), 'true');
    await button('OpenAI', 'OpenAI').click();
    await page.locator('#wizard-api-key').waitFor();
    await plan.click();
    await page.locator('.chatgpt-panel').waitFor();
    assert.equal(await plan.count(), 1);
    assert.ok(await routes.isHidden());
    await custom.click();
    assert.equal(await routes.locator('.endpoint-choices button:visible').count(), 3);
    await page.locator('#wizard-base-url').waitFor();
    assert.ok(await page.locator('#wizard-providers').isHidden());
    assert.ok(Math.abs(await menuTop() - top) <= 1);
    await inspect('wizard-custom');
    await button('Online services', '其他在线服务').click();
    assert.ok(await page.locator('#wizard-providers').isVisible());
    await inspect('wizard-online');
    await routes.getByRole('button', { name: pick('Custom', '自定义接口'), exact: true }).click();
    assert.ok(await page.locator('#wizard-providers').isHidden());
    await button('Local models', '本地模型').click();
    assert.equal(await custom.getAttribute('aria-pressed'), 'true');
    assert.ok(await page.locator('#wizard-providers').isHidden());
    await custom.click();
    assert.equal(await button('Local models', '本地模型').getAttribute('aria-pressed'), 'true');
    const options = page.locator('.server-options button');
    await page.waitForFunction(() => document.querySelectorAll('.server-options small').length === 3
      && [...document.querySelectorAll('.server-options small')].slice(0, 2).every(el => el.innerText.includes('· 1')));
    await button('Rescan', '重新探测').click();
    await options.nth(1).click();
    await page.locator('#wizard-remote-models option[value="vision-1234"]').waitFor({ state: 'attached' });
    await inspect('local');
    await options.nth(2).click();
    await page.locator('#wizard-base-url').fill(local + '/v1/models');
    await page.locator('#wizard-remote-models option[value="vision-0"]').waitFor({ state: 'attached' });
    await page.locator('#wizard-model-id').fill('vision-0');
    const result = page.waitForResponse(res => res.url() === base + '/api/test/model');
    await button('Test connection', '测试连接').click();
    const data = await (await result).json();
    assert.equal(data.vision, 'accepted');
    assert.equal(data.toolCalling, 'verified');
    await page.locator('.model-check').waitFor();
    await page.waitForFunction(() => document.querySelector('.model-check').getBoundingClientRect().bottom
      <= document.querySelector('.wizard-foot').getBoundingClientRect().top + 1);
    await inspect('tested');
    await button('Save & continue', '保存并继续').click();
    await page.locator('.meeting[data-step="3"]').waitFor();
    assert.equal(config().model.apiKeyEnv, keyless);
    assert.equal(config().model.baseUrl, local + '/v1');
    assert.equal(before, readFileSync(secrets, 'utf8'));
    await button('Wake up & start chatting', '启动并开始聊天').click();
    await page.waitForURL(base + '/#/now', { timeout: 45_000 });
    await page.locator('.now-page .local-chat-composer').waitFor();
    await page.goto(base + '/#/overview');
    await page.locator('.today-costs').waitFor();
    const overview = await (await context.request.get(base + '/api/overview')).json();
    assert.ok(overview.onboarding.modelReady && overview.daemon.running && overview.status.ready);
    assert.equal(overview.budget.remainingCalls, 10);
    const totals = page.locator('.today-costs strong');
    assert.deepEqual(await totals.allTextContents(), ['$2.00', '$1.00']);
    await page.locator('.attention-list .model-issue a[href="#/models/credentials"]').waitFor();
    await page.locator('.model-issue summary').click({ trial: true });
    await inspect('overview');
    assert.equal(count('/api/diagnostics/bundle'), 0);
    const copy = button('Copy redacted diagnostics', '复制脱敏诊断');
    if (theme === 'light') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    else await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error(); } } }));
    await copy.click();
    await page.locator('.overview-tools [role=status]:not(:empty)').waitFor();
    const text = theme === 'light' ? await page.evaluate(() => navigator.clipboard.readText()) : await page.locator('.overview-tools textarea').inputValue();
    assert.doesNotMatch(text, forbidden);
    assert.equal(JSON.parse(text).model.id, 'vision-0');
    assert.equal(count('/api/diagnostics/bundle'), 1);
    const backup = page.waitForResponse(res => res.url() === base + '/api/backup');
    await button('Backup now', '立即备份').click();
    const receipt = await (await backup).json();
    assert.ok(receipt.manifest?.createdAt);
    await page.locator('.overview-tools [role=status] div').waitFor();
    assert.equal(await page.locator('.overview-tools a').count(), 0);
    assert.equal(count('/api/backup'), 1);
    assert.equal(count('/api/backups'), 0);
    await inspect('backed-up');
    if (await page.locator('.nav-trigger').isVisible()) await page.locator('.nav-trigger').click();
    await page.getByRole('link', { name: pick('Backup & restore', '备份与恢复') }).click();
    await page.locator('.backups-panel .snapshot-row').first().waitFor();
    assert.equal(new URL(page.url()).hash, '#/backups');
    await page.goto(base + '/#/models/main');
    const endpoints = page.locator('.model-editor:visible .endpoint-choices');
    const manual = endpoints.getByRole('button', { name: pick('Custom', '自定义接口'), exact: true });
    assert.equal(await custom.getAttribute('aria-expanded'), 'true');
    assert.equal(await button('Local models', '本地模型').getAttribute('aria-pressed'), 'true');
    await custom.click();
    assert.equal(await button('Local models', '本地模型').getAttribute('aria-pressed'), 'true');
    for (const source of [manual, button('Online services', '其他在线服务'), button('Local models', '本地模型'), plan, deepseek, custom, manual]) {
      await source.click();
      assert.ok(await page.locator('.savebar').isHidden());
    }
    const credentialHint = page.locator('#model-models-key option:checked');
    assert.equal(await credentialHint.innerText(), pick('Enter the base URL first', '请先填写接口地址'));
    await page.locator('[id="field-model.baseUrl"]').fill('https://gateway.example/v1');
    assert.equal(await credentialHint.innerText(), pick('No matching credentials', '暂无匹配的凭据'));
    await inspect('editor-custom');
    await button('Enter a new credential name', '填写新凭据名称').click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'field-model.apiKeyEnv');
    await custom.focus();
    for (const provider of ['kimi-coding', 'xai', 'github-copilot']) {
      await page.keyboard.press('ArrowLeft');
      await page.locator(`.model-choices button[value="${provider}"][aria-pressed=true]:focus`).waitFor();
      await button('Get device code', '获取设备码').waitFor();
      assert.equal(count(`/api/oauth/pi/${provider}/start`), 0);
    }
    await page.keyboard.press('ArrowLeft');
    await page.locator('.chatgpt-panel').waitFor();
    assert.equal(await plan.getAttribute('aria-pressed'), 'true');
    assert.ok(await endpoints.isHidden());
    await deepseek.click();
    await button('Continue in browser ↗', '在浏览器中登录 ↗').waitFor();
    await page.locator('#model-models-id option[value=deepseek-flash]').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#model-models-id').inputValue(), 'deepseek-flash');
    assert.equal(count('/api/oauth/deepseek/start'), 0);
    assert.equal(await page.locator('.chatgpt-panel:visible').count(), 0);
    assert.ok(await endpoints.isHidden());
    await inspect('editor-deepseek-login');
    await custom.click();
    assert.equal(await manual.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('[id="field-model.baseUrl"]').inputValue(), 'https://gateway.example/v1');
    await button('Online services', '其他在线服务').click();
    await page.locator('#model-models-provider').selectOption('deepseek');
    await page.locator('#model-models-id option[value=deepseek-flash]').waitFor({ state: 'attached' });
    // Only the dark fixture has the catalog's environment key. The saved
    // primary route is still the keyless local server at this point.
    const test = button('Send a test request', '发送测试请求');
    if (theme === 'dark') await test.click({ trial: true });
    else assert.ok(await test.isDisabled());
    assert.equal(await page.locator('#model-models-id').inputValue(), 'deepseek-flash');
    await inspect('editor');
    await button('Local models', '本地模型').click();
    await page.locator('.server-options button').nth(2).click();
    await page.locator('#model-models-base').fill(local);
    await page.locator('#model-models option[value="vision-0"]').waitFor({ state: 'attached' });
    await page.locator('#model-models-id').fill('vision-0');
    await button('Send a test request', '发送测试请求').click();
    await page.locator('.model-check').waitFor();
    await inspect('editor-local');
    // Independent roles start from the saved local model. Their menu and draft
    // must not switch the primary connection or leave a preview open.
    await page.reload();
    for (const tab of ['review', 'compaction']) {
      await page.goto(base + '/#/models/' + tab);
      const independent = page.getByRole('checkbox', { name: pick('Configure independently', '独立配置') });
      await independent.check();
      const address = page.locator('#' + tab + '-model-models-base');
      assert.equal(await address.inputValue(), local + '/v1');
      await plan.click();
      assert.ok(await endpoints.isHidden());
      await custom.click();
      assert.equal(await address.inputValue(), local + '/v1');
      await manual.click();
      assert.equal(await page.locator('[id="field-' + tab + '.model.baseUrl"]').inputValue(), '');
      await independent.uncheck();
    }
    await page.goto(base + '/#/models/main');
    assert.equal(await page.locator('#model-models-base').inputValue(), local + '/v1');
    assert.ok(await page.locator('.savebar').isHidden());
    for (const req of requests) {
      if (!['/api/providers/models', '/api/test/model', '/api/onboarding/model'].includes(new URL(req.url()).pathname)) continue;
      const payload = req.postDataJSON();
      assert.equal((payload.provider ?? payload.model).apiKeyEnv, keyless);
      assert.ok(!('apiKey' in payload));
    }
    assert.deepEqual(errors, []);
    console.log('PASS', name, 'calls left', overview.budget.remainingCalls, 'tests', count('/api/test/model'),
      'backups', count('/api/backup'), 'clipboard', theme === 'light' ? 'copied' : 'fallback');
  } catch (error) {
    console.error(name, errors, page.url(), (await page.locator('body').innerText()).slice(-700));
    if (proof) await page.screenshot({ path: join(proof, 'failed.png') });
    throw error;
  } finally {
    await context.close();
    await app.closeAsync();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  await listen(11434);
  await listen(1234);
  const local = await listen(0);
  for (const lang of ['en', 'zh']) for (const width of [1366, 375]) for (const theme of ['light', 'dark']) {
    await run(lang, width, theme, local);
  }
  assert.ok(hits.every(hit => !hit.auth));
  const checks = hits.filter(hit => hit.url === '/v1/chat/completions');
  assert.equal(checks.length, 16);
  assert.ok(checks.every(hit => hit.body.includes('data:image/png') && hit.body.includes('probe_ok')));
  console.log('PASS 8 layouts, no page or console errors, no overflow or credential leaks. Model requests:', checks.length);
} finally {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  await browser.close();
}

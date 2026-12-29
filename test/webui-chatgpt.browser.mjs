// Optional browser regression. Use an isolated HOME and a local Playwright
// installation. No provider requests, browser hand-offs or live profiles.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeInstallation } from '../src/init.ts';
import { WebUi } from '../src/webui/server.ts';
import { ACCOUNT, CHATGPT, DIRECT_SCOPE, RESOURCE, updateOAuth } from '../src/oauth-store.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const count = { starts: 0, opens: 0, directories: 0, tests: 0, saves: 0, review: 0, compaction: 0, overflow: 0, leaks: 0, errors: 0 };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
const output = process.env.PROOF_DIR;
const unsafe = /accounts\/authorize|[?&](state|code)=|fixture-(access|refresh|nonce)|auth\/(openai\/)?callback/;
const group = { owner: 'main', purpose: 'thought', provider: 'openai', model: 'gpt-4.1', calls: 1, measuredCalls: 1,
  totalTokens: 1500, success: 1, input: 900, cacheRead: 300, cacheWrite: 0, output: 300, cacheHitRate: .25, estimatedCost: .012, reasoning: null };
const plan = { ...group, billingMode: 'subscription', estimatedCost: .00000025 };
const usage = { currency: 'USD', total: 2, totals: { ...group, calls: 2, totalTokens: 3000, errors: 0, aborted: 0, success: 2 },
  cost: { total: .01200025, currency: 'USD', coveredCalls: 2 }, cacheHealth: { overallRate: .25 },
  groups: [plan, group], modelGroups: [plan, group], topRequests: [plan, group].map((row, index) => ({ ...row, at: Date.UTC(2026, 11, 28), callId: index })),
  byPurpose: [group], series: [{ ...plan, bucket: '2026-12-28', label: '12-28' }] };

// Only the server's model listing is allowed to reach fetch. Return a local
// synthetic response at the provider boundary, keeping session checks intact.
globalThis.fetch = async (url, options) => {
  if (String(url) !== RESOURCE + '/models' || options.method !== 'GET') {
    count.errors++;
    throw new Error('Unexpected outbound request');
  }
  count.directories++;
  return Response.json({ models: [
    { visibility: 'list', slug: 'gpt-4.1', display_name: 'GPT-4.1' },
    { visibility: 'list', slug: 'custom-model', display_name: 'Preview Model' },
  ] });
};
async function run(lang, width, theme) {
  const dir = mkdtempSync(join(tmpdir(), 'webui-plan-'));
  const file = join(dir, 'config.json');
  const config = () => JSON.parse(readFileSync(file, 'utf8'));
  await initializeInstallation({ configPath: file, lang, installLocalChat: false });
  writeFileSync(file, JSON.stringify({ ...config(), model: { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'OPENAI_API_KEY' } }));
  const operator = randomUUID();
  const app = new WebUi(file, operator, WebUi.paths(file));
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 850 : 960 }, colorScheme: theme, locale: lang });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pick = (en, zh) => lang === 'zh' ? zh : en;
  const btn = (en, zh) => page.getByRole('button', { name: pick(en, zh), exact: true });
  const capture = async name => {
    await page.evaluate(() => document.fonts.ready);
    const state = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      theme: document.documentElement.dataset.theme,
      text: JSON.stringify([document.body.innerText, localStorage, sessionStorage, location.href, history.state]),
    }));
    if (state.overflow > 1) count.overflow++;
    assert.ok(state.overflow <= 1, 'Horizontal overflow in ' + name + ' at ' + width + 'px');
    assert.equal(state.theme, theme);
    assert.ok(!unsafe.test(state.text), 'Private data in UI or browser storage');
    if (output && (lang === 'zh' && (width < 600) === (theme === 'dark') || lang === 'en' && (width < 600) !== (theme === 'dark'))) {
      await page.screenshot({ path: join(output, [lang, width, theme, name].join('-') + '.png'), fullPage: true, animations: 'disabled' });
    }
  };
  let scenario;
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== base) { count.errors++; return route.abort(); }
      if (unsafe.test(url.href)) count.leaks++;
      const p = url.pathname;
      if (p === '/api/model-usage') return route.fulfill({ json: usage });
      if (p === '/api/test/model') {
        const request = route.request().postDataJSON();
        if (request.model.apiKeyEnv !== CHATGPT || 'apiKey' in request) count.errors++;
        count.tests++;
        return route.fulfill({ json: { ...plan, currency: 'USD', priceSource: 'catalog', stopReason: 'stop', ms: 130, usage: { cost: { total: 9999 } } } });
      }
      if (p === '/api/oauth/openai/start') count.starts++;
      if (p === '/api/onboarding/model') count.saves++;
      if (p === '/api/oauth/openai/status' && scenario) {
        if (scenario === 'fault') return route.fulfill({ status: 400, json: { error: 'synthetic' } });
        const result = await route.fetch();
        const data = await result.json();
        if (scenario === 'recovery') {
          const pending = { status: 'reauth_required', planEnabled: false, recovery: 'verification_pending' };
          Object.assign(data, pending);
          Object.assign(data.accounts[0], pending);
        } else Object.assign(data, { quotaExceeded: true, retryAt: Date.now() + 600_000 });
        return route.fulfill({ json: data });
      }
      return route.continue();
    });
    await page.addInitScript(() => {
      window.open = url => {
        const link = new URL(url);
        if (link.origin === 'https://auth.openai.com' && link.pathname === '/api/accounts/authorize') {
          window.invocations = (window.invocations ?? 0) + 1;
        } else if (url !== 'https://chatgpt.com/settings/usage') throw new Error('Unexpected destination');
        return null;
      };
    });
    page.on('pageerror', () => count.errors++);
    page.on('console', msg => { if (unsafe.test(msg.text())) count.leaks++; });
    const login = await context.request.post(base + '/login', { form: { token: operator } });
    assert.ok(login.ok());
    await page.goto(base + '/');
    const method = btn('Sign in with ChatGPT', '使用 ChatGPT 订阅登录');
    await page.locator('.plan-method button:enabled').first().waitFor();
    await method.press('Enter');
    const start = btn('Continue with ChatGPT', '使用 ChatGPT 继续');
    await start.waitFor();
    await capture('setup-login');
    await start.evaluate(button => { button.click(); button.click(); });
    const cancel = btn('Stop waiting here', '停止本页等待');
    await cancel.waitFor();
    await page.waitForFunction(() => window.invocations === 1);
    count.opens += await page.evaluate(() => window.invocations);
    await btn('Paste return address manually', '手动粘贴返回地址').press('Enter');
    assert.ok(await page.locator('.plan-paste input').evaluate(input => input === document.activeElement));
    await cancel.press('Enter');
    await start.waitFor();
    assert.equal(await page.locator('.plan-paste input').count(), 0);
    await page.goto(base + '/#/models');
    await page.reload();
    await method.press('Enter');
    await start.waitFor();
    await capture('models-login');
    await updateOAuth(join(dir, 'credentials.oauth.json'), doc => {
      doc.generation = randomUUID();
      const account = { provider: 'openai', billingMode: 'subscription', status: 'ok',
        accountLabel: 'Demo Workspace · ' + 'example'.repeat(6), plan: 'Plus',
        callbackPath: '/auth/openai/callback', issuer: 'https://auth.openai.com', subject: 'demo', nonce: 'fixture-nonce',
        accessToken: 'fixture-access', refreshToken: 'fixture-refresh', scopes: [DIRECT_SCOPE],
        extAgentHostId: doc.extAgentHostId, updatedAt: Date.now(), expiresAt: Date.now() + 3600_000 };
      doc.accounts[ACCOUNT] = { ...account, accountId: 'example-a', clientId: 'oaiapp_examplea' };
      doc.saved = [{ ...account, accountId: 'example-b', clientId: 'oaiapp_exampleb' }];
    });
    const refresh = btn('Refresh status', '刷新状态');
    await refresh.press('Enter');
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.ok(await page.locator('.plan-status').evaluate(element => element === document.activeElement));
    const picker = page.locator('#model-models-id');
    await picker.selectOption('gpt-4.1');
    await btn('Send a test request', '发送测试请求').press('Enter');
    await page.locator('.plan-estimate').waitFor();
    assert.ok(!(await page.locator('.plan-estimate').innerText()).includes('9999'));
    await capture('models-ready');
    scenario = 'recovery';
    await refresh.click();
    await btn('Retry identity verification', '重试身份验证').waitFor();
    await capture('recovery');
    scenario = 'limit';
    await refresh.click();
    await page.locator('.chatgpt-panel .note button.primary').waitFor();
    await capture('limit');
    scenario = 'fault';
    await refresh.click();
    await page.locator('.chatgpt-panel [role=alert] a').waitFor();
    assert.ok(await btn('Send a test request', '发送测试请求').isDisabled());
    await capture('repair');
    scenario = null;
    await refresh.click();
    await picker.selectOption('gpt-4.1');
    assert.equal(await page.getByRole('dialog').count(), 0);
    const save = async () => {
      await page.locator('.savebar button.primary').click();
      const confirm = page.locator('.modal-foot button.primary');
      await confirm.waitFor();
      assert.ok(await confirm.isEnabled(), 'Role draft must pass server validation');
      await confirm.click();
      await page.locator('.savebar').waitFor({ state: 'hidden' });
    };
    await save();
    assert.deepEqual(config().model, { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: CHATGPT });
    for (const tab of ['review', 'compaction']) {
      await page.goto(base + '/#/models/' + tab);
      const independent = page.getByRole('checkbox', { name: pick('Configure independently', '独立配置') });
      await independent.check();
      await page.locator('#' + tab + '-model-models-id').selectOption('custom-model');
      if (tab === 'compaction') {
        // The summary input window must cover both contexts, including the 256k primary model.
        await page.locator('.advanced-model:visible summary').click();
        await page.locator('[id="field-compaction.model.contextWindow"]').fill('262144');
      }
      await save();
      const model = config()[tab].model;
      assert.ok(model.apiKeyEnv === CHATGPT && model.api === 'openai-responses' && model.id === 'custom-model');
      count[tab]++;
    }
    await page.goto(base + '/#/analytics');
    await page.locator('.plan-summary').waitFor();
    await page.locator('.toast').last().waitFor({ state: 'hidden' });
    await capture('usage');
    await page.evaluate(() => { sessionStorage.setItem('qiuyue_wizard_step', '2'); });
    await page.goto(base + '/');
    await page.reload();
    const wizard = page.locator('#wizard-model-id');
    await wizard.selectOption('gpt-4.1');
    await capture('setup-ready');
    await btn('Save & continue', '保存并继续').click();
    await page.locator('.meeting[data-step="3"]').waitFor();
    assert.equal(config().model.apiKeyEnv, CHATGPT);
    assert.equal(await page.getByRole('dialog').count(), 0);
    console.log('Passed', lang, width, theme);
  } finally {
    await context.close();
    await app.closeAsync();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  for (const lang of ['en', 'zh']) for (const width of [1366, 375]) for (const theme of ['light', 'dark']) await run(lang, width, theme);
  assert.deepEqual({ ...count, directories: 0 }, { starts: 8, opens: 8, tests: 8, saves: 8, directories: 0, review: 8, compaction: 8, overflow: 0, leaks: 0, errors: 0 });
  assert.ok(count.directories > 0);
} finally {
  console.log('Offline request counts', count);
  await browser.close();
}

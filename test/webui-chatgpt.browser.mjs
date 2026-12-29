// Optional browser regression. Use an isolated HOME and a local Playwright
// installation. No provider requests, browser hand-offs or live profiles.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeInstallation } from '../src/init.ts';
import { WebUi } from '../src/webui/server.ts';
import { contrastRatio } from '../src/webui/public/theme.js';
import { assertMixedUsage, mixedPricing, seedMixedUsage } from './webui-chatgpt-usage.ts';
import { ACCOUNT, CHATGPT, DIRECT_SCOPE, RESOURCE, updateOAuth } from '../src/oauth-store.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const count = { starts: 0, opens: 0, directories: 0, tests: 0, saves: 0, review: 0, compaction: 0, usageReports: 0, usageLinks: 0, overflow: 0, leaks: 0, errors: 0 };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
const output = process.env.PROOF_DIR;
const unsafe = /accounts\/authorize|[?&](state|code)=|fixture-(access|refresh|nonce)|auth\/(openai\/)?callback/;
const contrast = {};
async function checkText(locator, label) {
  await locator.waitFor();
  const [ink, surface] = await locator.evaluate(element => {
    const hex = color => '#' + color.match(/\d+/g).slice(0, 3).map(n => Number(n).toString(16).padStart(2, '0')).join('');
    let parent = element;
    while (parent && getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement;
    return [hex(getComputedStyle(element).color), hex(getComputedStyle(parent).backgroundColor)];
  });
  const ratio = contrastRatio(ink, surface);
  contrast[label] = Math.min(contrast[label] ?? Infinity, ratio);
  assert.ok(ratio >= 4.5, label + ' text contrast ' + ratio.toFixed(2));
}

// Only the server's model listing is allowed to reach fetch. Return a local
// synthetic response at the provider boundary, keeping session checks intact.
globalThis.fetch = async (url, options) => {
  if (/^http:\/\/127\.0\.0\.1:(11434|1234)\/v1\/models$/.test(String(url))) {
    assert.ok(!new Headers(options?.headers).has('authorization'));
    return Response.json({ data: [] });
  }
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
async function run(lang, width, theme, partial = false) {
  const dir = mkdtempSync(join(tmpdir(), 'webui-plan-'));
  const file = join(dir, 'config.json');
  const config = () => JSON.parse(readFileSync(file, 'utf8'));
  await initializeInstallation({ configPath: file, lang, installLocalChat: false });
  writeFileSync(file, JSON.stringify({ ...config(), model: { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'OPENAI_API_KEY' } }));
  const operator = randomUUID();
  const paths = WebUi.paths(file);
  seedMixedUsage(paths.database, Date.now(), partial ? 'unknown' : 'gpt-4.1');
  const app = new WebUi(file, operator, paths);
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
      await page.screenshot({ path: join(output, [lang, width, theme, name].join('-') + '.png'), fullPage: name !== 'notice', animations: 'disabled' });
    }
  };
  let scenario;
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== base) { count.errors++; return route.abort(); }
      if (unsafe.test(url.href)) count.leaks++;
      const p = url.pathname;
      if (partial && (p.startsWith('/api/oauth/') || [ '/api/providers/models', '/api/test/model', '/api/probe/model' ].includes(p))) {
        count.errors++;
        return route.abort();
      }
      if (p === '/api/test/model') {
        const request = route.request().postDataJSON();
        if (request.model.apiKeyEnv !== CHATGPT || 'apiKey' in request) count.errors++;
        count.tests++;
        return route.fulfill({ json: { billingMode: 'subscription', estimatedCost: .00000025, currency: 'USD', priceSource: 'catalog', stopReason: 'stop', ms: 130, usage: { cost: { total: 9999 } } } });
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
        } else if (url === 'https://chatgpt.com/settings/usage') window.usageLinks = (window.usageLinks ?? 0) + 1;
        else throw new Error('Unexpected destination');
        return null;
      };
    });
    page.on('pageerror', () => count.errors++);
    page.on('console', msg => { if (unsafe.test(msg.text())) count.leaks++; });
    const login = await context.request.post(base + '/login', { form: { token: operator } });
    assert.ok(login.ok());
    const pricing = partial ? { ...mixedPricing, currency: 'CNY' } : mixedPricing;
    const priced = await context.request.put(base + '/api/pricing', { data: pricing });
    assert.ok(priced.ok());
    if (partial) {
      const report = page.waitForResponse(response => response.url() === base + '/api/model-usage?window=7d');
      await page.goto(base + '/#/analytics');
      const data = await (await report).json();
      count.usageReports++;
      assert.deepEqual(data.cost, { currency: 'CNY', total: .006, coveredCalls: 1, unpricedCalls: 1 });
      assert.equal(data.modelGroups.find(row => row.billingMode)?.estimatedCost, null);
      assert.equal(data.byPurpose[0].estimatedCost, .006);
      assert.equal(data.byPurpose[0].totalTokens, 3000);
      for (const selector of ['.plan-summary', '.purpose-tile .plan-estimate']) {
        const text = await page.locator(selector).innerText();
        assert.ok(text.includes(pick('ChatGPT plan usage excluded', '未计入金额')));
        assert.doesNotMatch(text, /include ChatGPT|Includes ChatGPT|含订阅额度|含 ChatGPT/);
      }
      assert.equal(await page.locator('.stats .stat-value').nth(1).innerText(), '¥0.0060');
      assert.ok((await page.locator('.purpose-tile').first().innerText()).includes('¥0.0060'));
      assert.equal(await page.locator('.plan-usage').count(), 2);
      for (const table of await page.locator('.plan-usage').all()) {
        assert.equal(await table.locator('tbody tr').count(), 2);
        assert.deepEqual(await table.locator('tbody td:last-child').allTextContents(), ['¥0.0060', '—']);
        assert.equal(await table.locator('tbody tr').last().locator('.plan-estimate').count(), 1);
      }
      if (output && lang === 'zh' && width === 1366 && theme === 'light') {
        writeFileSync(join(output, 'usage-partial-7d.json'), JSON.stringify(data, null, 2) + '\n');
      }
      await capture('usage-partial');
      console.log('Passed partial pricing', lang, width, theme);
      return;
    }
    await page.goto(base + '/');
    const method = btn('Sign in with ChatGPT', '使用 ChatGPT 订阅登录');
    await page.locator('.plan-method button:enabled').first().waitFor();
    await method.press('Enter');
    const start = btn('Continue with ChatGPT', '使用 ChatGPT 继续');
    await start.waitFor();
    assert.equal(await page.locator('.meeting').evaluate(el => getComputedStyle(el).colorScheme), 'light');
    await checkText(method, 'setup method');
    await checkText(start, 'setup continue');
    await checkText(page.locator('.plan-status strong'), 'setup status');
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
    await checkText(start, 'models continue');
    await capture('models-login');
    // Exercise the once-only notice from both entry points under both system preferences.
    const inSetup = width === 375;
    if (inSetup) {
      await page.goto(base + '/');
      await page.reload();
      await page.locator('.plan-method button:enabled').first().waitFor();
      await method.press('Enter');
      await start.waitFor();
    }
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
    const modal = page.getByRole('dialog');
    await modal.waitFor();
    assert.equal(await modal.getAttribute('aria-modal'), 'true');
    for (const selector of ['h2', 'p', 'button.link', 'button.primary']) {
      await checkText(modal.locator(selector), (inSetup ? 'setup' : 'models') + ' notice ' + selector);
    }
    await modal.locator('.modal-foot button.primary').focus();
    await page.keyboard.press('Tab');
    assert.ok(await modal.locator('header button').evaluate(node => node === document.activeElement));
    await capture('notice');
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.ok(await page.locator('.plan-status').evaluate(element => element === document.activeElement));
    if (inSetup) {
      await page.goto(base + '/#/models');
      await page.reload();
      await method.press('Enter');
    }
    const picker = page.locator('#model-models-id');
    await picker.selectOption('gpt-4.1');
    await btn('Send a test request', '发送测试请求').press('Enter');
    await page.locator('.plan-estimate').waitFor();
    assert.ok(!(await page.locator('.plan-estimate').innerText()).includes('9999'));
    assert.ok((await page.locator('.plan-roles:visible').innerText()).includes(pick('Selected for', '保存后重启生效')));
    await capture('models-ready');
    scenario = 'recovery';
    await refresh.click();
    await btn('Retry identity verification', '重试身份验证').waitFor();
    await capture('recovery');
    scenario = 'limit';
    await refresh.click();
    await page.locator('.chatgpt-panel .note button.primary').waitFor();
    const limit = page.locator('.chatgpt-panel .note');
    if (lang === 'en') assert.match(await limit.innerText(), /reached\. Try after /);
    await limit.locator('button.primary').press('Enter');
    assert.equal(await page.evaluate(() => window.usageLinks), 1);
    count.usageLinks++;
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
    const report = page.waitForResponse(response => response.url() === base + '/api/model-usage?window=7d');
    await page.goto(base + '/#/analytics');
    const data = await (await report).json();
    assertMixedUsage(data);
    count.usageReports++;
    if (output && lang === 'zh' && width === 1366 && theme === 'light') {
      writeFileSync(join(output, 'usage-7d.json'), JSON.stringify(data, null, 2) + '\n');
    }
    await page.locator('.plan-summary').waitFor();
    await page.locator('.toast').last().waitFor({ state: 'hidden' });
    const tile = page.locator('.purpose-tile').first();
    const stats = await page.locator('.stats').innerText();
    assert.match(stats, /3\.00K[\s\S]*1\.80K[\s\S]*600[\s\S]*600[\s\S]*\$0\.012/);
    assert.equal(await page.locator('.plan-usage').count(), 2);
    for (const table of await page.locator('.plan-usage').all()) {
      assert.equal(await table.locator('tbody tr').count(), 2);
      assert.equal(await table.locator('tbody td .plan-estimate').count(), 1);
      assert.deepEqual(await table.locator('tbody td:last-child').allTextContents(), ['$0.0060', '$0.0060']);
    }
    assert.match(await tile.innerText(), /100%[\s\S]*3\.00K[\s\S]*2 (calls|次)[\s\S]*25\.0%[\s\S]*\$0\.012/);
    assert.ok((await tile.locator('.plan-estimate').innerText()).includes(pick('API-equivalent', 'API 等价估算')));
    const active = page.locator('.chart-col').filter({ hasText: pick('1 call,', '1 次,') });
    assert.equal(await active.count(), 2);
    for (const point of await active.all()) assert.match(await point.locator('title').textContent(), /1,500 tokens, \$0\.0060/);
    const chart = page.locator('.chart-card').first();
    const graphic = chart.locator('.svg-chart');
    await active.first().hover();
    const detail = chart.locator('#usage-point');
    const points = data.series.filter(point => point.calls);
    assert.ok((await detail.innerText()).includes(points[0].bucket));
    await graphic.focus();
    await page.keyboard.press('End');
    assert.ok((await detail.innerText()).includes(points[1].bucket));
    if (lang === 'en') assert.match(await detail.innerText(), /1 call ·/);
    await btn('Cost', '费用').press('Enter');
    assert.equal(await chart.locator('rect.bar-cost[height="174"]').count(), 2);
    await btn('Tokens', 'Tokens').press('Enter');
    const usageLink = page.locator('.plan-summary button');
    await checkText(usageLink, 'usage link');
    await usageLink.press('Enter');
    assert.equal(await page.evaluate(() => window.usageLinks), 2);
    count.usageLinks++;
    // Return the sticky workbench header to the top before a full-page capture.
    await page.evaluate(() => { window.scrollTo({ top: 0, behavior: 'instant' }); });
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
  for (const lang of ['en', 'zh']) for (const width of [1366, 375]) for (const theme of ['light', 'dark']) {
    await run(lang, width, theme, true);
    await run(lang, width, theme);
  }
  assert.deepEqual({ ...count, directories: 0 }, { starts: 8, opens: 8, tests: 8, saves: 8, directories: 0, review: 8, compaction: 8, usageReports: 16, usageLinks: 16, overflow: 0, leaks: 0, errors: 0 });
  assert.ok(count.directories > 0);
} finally {
  console.log('Offline request counts', count);
  console.log('Minimum text contrast', Object.fromEntries(Object.entries(contrast).map(([label, n]) => [label, Number(n.toFixed(2))])));
  await browser.close();
}

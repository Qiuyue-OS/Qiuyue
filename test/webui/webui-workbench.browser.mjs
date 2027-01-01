// Run with tsx, PLAYWRIGHT_MODULE and CHROMIUM_PATH. Optional PROOF_DIR and AXE_PATH.
// Real control, live stream and WebUI with synthetic activity, model failures and saved eval reports.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.ts';
import { handleControl, serveControl } from '../../src/control.ts';
import { Monitor } from '../../src/monitor.ts';
import { Store } from '../../src/store.ts';
import { WebUi } from '../../src/webui/server.ts';
import { installStaticPackageApp } from '../helpers/packaged-apps.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const proof = process.env.PROOF_DIR;
if (proof) mkdirSync(proof, { recursive: true });

async function assertStacked(first, second) {
  const a = await first.boundingBox(), b = await second.boundingBox();
  assert.ok(a && b && b.y >= a.y + a.height && Math.abs(a.width - b.width) < 1, JSON.stringify({ a, b }));
}

async function run(width, height, colorScheme) {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-'));
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url)));
  installStaticPackageApp(join(dir, 'apps'), 'local-chat');
  raw.apps = { local_main: { app: 'local-chat', accountId: 'main', enabled: true } };
  raw.uiLanguage = 'zh';
  raw.identity.name = '小满';
  raw.model.id = 'gpt-4.1-mini';
  raw.limits.modelCallsPerDay = 2;
  writeFileSync(configPath, JSON.stringify(raw));
  writeFileSync(join(dir, raw.credentialsFile), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: randomUUID() }, changes: [] }));
  writeFileSync(join(dir, raw.personaFile), '# 小满');
  const config = loadConfig(configPath);
  const store = new Store(config.database, true, config.timeZone);
  const now = Date.now();
  for (let day = 0; day < 30; day++) {
    const at = now - day * 86_400_000;
    const info = { callId: 'call-' + day, owner: 'main', purpose: 'thought', provider: raw.model.provider, model: raw.model.id };
    const usage = { input: 4200 + day * 300, cacheRead: 6400 + (day % 3) * 6400, cacheWrite: 0, output: 1200 };
    store.db.prepare('INSERT INTO calls(id, at, run_id) VALUES (?, ?, ?)').run(info.callId, at, 'run-' + day);
    store.db.prepare('INSERT INTO trace(at, kind, data) VALUES (?, ?, ?)').run(at, 'model_request_finished',
      JSON.stringify({ ...info, status: 'success', finishedAt: at, usage }));
  }
  const monitor = new Monitor(config, store);
  const control = await serveControl(config.socket, request => handleControl(store, request, undefined, undefined,
    { configPath, config }), monitor, { configPath, database: config.database });
  const token = randomUUID();
  const ui = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await ui.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, locale: 'zh-CN' });
  const errors = [];
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) { errors.push('Unexpected external request'); return route.abort(); }
    if (url.pathname === '/api/setup/local-probes') return route.fulfill({ json: { env: {} } });
    return route.continue();
  });
  if (process.env.AXE_PATH) await page.addInitScript({ path: process.env.AXE_PATH });
  const capture = async name => {
    const id = [width, colorScheme, name].join('-');
    assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
    // The desktop shell reserves a scrollbar gutter inside the viewport.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.offsetWidth), 0, id);
    if (proof) await page.screenshot({ path: join(proof, id + '.png'), fullPage: name === 'analytics', animations: 'disabled' });
    const violations = process.env.AXE_PATH ? await page.evaluate(async () => {
      const result = await window.axe.run(document);
      return result.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target.join(' ')) }));
    }) : [];
    console.log(id, 'axe', process.env.AXE_PATH ? JSON.stringify(violations) : 'skipped');
    assert.ok(!violations.some(v => v.id === 'scrollable-region-focusable'));
    assert.deepEqual(errors, []);
  };
  try {
    assert.ok((await context.request.post(base + '/login', { form: { token } })).ok());
    assert.ok((await context.request.put(base + '/api/pricing', { data: { currency: 'USD', models: {
      [raw.model.provider + '/' + raw.model.id]: { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 5 },
    } } })).ok());
    await page.goto(base + '/#/overview');
    await page.locator('.service-name .badge.ok').waitFor();
    const midnight = new Date().setHours(24, 0, 0, 0);
    for (const [state, category, resumesAt, tone] of [
      ['ok', null, null, 'ok'], ['retrying', 'rejected', now + 300_000, 'warn'],
      ['model_unavailable', 'auth', null, 'bad'], ['budget_exhausted', null, midnight, 'warn'],
    ]) {
      if (state === 'budget_exhausted') store.chargeCall('daily-limit', 2);
      store.publishHealth(now, state, category, resumesAt);
      const poll = page.waitForResponse(base + '/api/overview');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await poll;
      await page.locator('.service-name .badge.' + tone).waitFor();
      const top = page.locator('.connection-state');
      assert.equal(await top.getAttribute('data-runtime-tone'), tone);
      assert.equal((await top.innerText()).trim(), await page.locator('.runtime-label').innerText());
      assert.equal(await page.locator('.attention-item').count(), state === 'ok' ? 0 : 1);
      await capture('overview-' + state);
      // Moving from the name to the status must still reach any separate action.
      const home = page.locator('.panel-identity').getByRole('link', { name: /小满.*此刻/ });
      assert.equal(await home.count(), 1);
      await home.locator('.identity-name').hover();
      await top.click({ trial: true });
    }
    store.publishHealth(now, 'ok');
    const event = store.receive({ key: 'fixture', kind: 'message', at: now, text: '周日的读书会改到下午两点，图书馆见。', payload: {},
      source: { platform: 'local', accountId: 'main', conversation: 'local:main:group:book', conversationType: 'group',
        conversationName: '周末读书会', actor: 'local:user:lin', actorName: '小林', messageId: 'm1', own: false, addressed: true, attention: 'normal' } });
    const quarantine = () => {
      for (let i = 0; i < 2; i++) store.failObservations(new Set([store.claim(1).batchId]), 'rejected', Date.now());
    };
    quarantine();
    await page.locator('.attention-item a[href="#/workbench/health/quarantine"]').click();
    const row = page.locator('.quarantine .compact-list-item');
    await row.waitFor();
    assert.match(await row.innerText(), /周末读书会/);
    assert.equal(await page.locator('.alert-banner .primary').innerText(), '查看消息');
    await page.locator('.alert-banner .ghost:enabled').waitFor();
    await capture('diagnostics');
    const checks = page.locator('.health-checks');
    const toggleAll = page.locator('.health-check-title button');
    await toggleAll.click();
    await checks.locator('.receipts .receipt-lookup').waitFor();
    assert.equal(await checks.locator('.health-fold:not([open])').count(), 0);
    const indexSections = checks.locator('.index-health .health-fold-body > .card');
    await assertStacked(indexSections.first(), indexSections.last());
    assert.equal(await toggleAll.innerText(), '全部收起');
    const tasks = checks.locator('.tasks > summary');
    await tasks.press('Space');
    await toggleAll.filter({ hasText: '全部展开' }).waitFor();
    assert.equal(await tasks.evaluate(el => getComputedStyle(el).listStyleType), 'none');
    await toggleAll.click();
    await toggleAll.click();
    assert.equal(await checks.locator('.health-fold[open]').count(), 0);
    await page.locator('.alert-banner .primary').click();
    await row.waitFor();
    await row.getByText('重试').click();
    await row.waitFor({ state: 'detached' });
    assert.equal(store.event(event.id).status, 'pending');
    quarantine();
    await page.locator('.alert-banner button').getByText('重新检查').click();
    await row.getByText('忽略').click();
    await page.locator('.confirm-choice .danger').click();
    await row.waitFor({ state: 'detached' });
    assert.equal(store.event(event.id).status, 'dismissed');
    const notice = page.locator('.toast.ok', { hasText: '已忽略这条消息' });
    await notice.locator('.toast-mark[aria-hidden="true"]').waitFor();
    assert.ok(await notice.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const belowNav = rect.top >= document.querySelector('.topbar').getBoundingClientRect().bottom;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return belowNav && rect.left >= 0 && rect.right <= innerWidth && hit && !el.contains(hit);
    }), 'Passive feedback stays below navigation and lets clicks through');
    await capture('notifications');

    // Reproduce a high-occupancy scope and an old but intentionally held group message.
    const held = store.receive({ ...event, key: 'night', source: { ...event.source, addressed: false } });
    store.db.prepare('UPDATE events SET received_at=? WHERE id=?').run(now - 600_000, held.id);
    store.schedule('Breakfast', 'life', now + 3_600_000, [], true);
    store.writeMemory({ kind: 'practice', scope: 'global', title: 'Practice', content: 'a'.repeat(config.development.scopeChars),
      importance: 5, sources: [held.id] }, false);
    const check = async (tone, reason) => {
      const response = page.waitForResponse(base + '/api/health');
      await page.locator('.alert-banner button').getByText('重新检查').click();
      await response;
      await page.locator('.alert-banner.' + tone).filter({ hasText: reason }).waitFor();
    };
    await check('ok', '休息中');
    assert.equal(await page.locator('.alert-banner .primary').innerText(), '重新检查');
    assert.match(await page.locator('.health-panel .stats').innerText(), /95%/);
    await capture('resting');
    store.publishHealth(Date.now(), 'model_unavailable', 'auth');
    await check('error', '模型不可用');
    assert.equal(await page.locator('.alert-banner .primary').getAttribute('href'), '#/models/credentials');
    store.publishHealth(Date.now(), 'ok');
    store.setSetting('lifeEnabled', false);
    await check('error', '队列');
    assert.equal(await page.locator('.alert-banner .primary').innerText(), '查看队列');
    await capture('stalled');

    await page.goto(base + '/#/persona/file');
    const versions = page.getByRole('button', { name: '刷新历史版本' });
    await versions.waitFor();
    await assertStacked(page.locator('.editor-surface'), page.locator('.card').filter({ has: versions }));

    // One short history entry must not leave an empty column next to a long report.
    const results = Array.from({ length: 28 }, (_, i) => ({
      id: 'silence_case_' + i, category: 'restraint', passed: i !== 4, ms: 2500,
      ...(i === 4 ? { failure: 'Expected silence.', replies: ['Hello!'] } : { notes: ['Left the conversation uninterrupted.'] }),
    }));
    const report = { provider: 'openai', id: 'fixture', billingMode: 'subscription', ms: 88000,
      total: 28, passed: 27, failed: 1, score: 27 / 28, ok: false, results };
    ui.evalHistory.record('main', report);
    await page.goto(base + '/#/workbench/eval');
    const runs = page.locator('.eval-run-list');
    const details = page.locator('.eval-results-list');
    await details.locator('.eval-reply').waitFor();
    await assertStacked(runs, details);
    assert.equal(await details.locator('.eval-res-item').count(), 28);
    await capture('eval');
    await page.getByRole('button', { name: '选择模型与配置' }).click();
    const editor = page.locator('.eval-model-dialog');
    await editor.locator('#eval-model-id option[value="gpt-4.1"]').waitFor({ state: 'attached' });
    assert.equal(await editor.locator('#eval-model-id').inputValue(), raw.model.id);
    await editor.locator('#eval-model-id + .choice-open').click();
    await editor.locator('.choice-popup:popover-open').getByRole('button', { name: 'gpt-4.1', exact: true }).click();
    await editor.locator('summary').click();
    await editor.locator('[id="field-model.maxRetries"]').fill('1');
    await capture('eval-model');
    await editor.getByRole('button', { name: '用于评测' }).click();
    await page.getByRole('button', { name: '记忆复盘用例' }).click();
    await page.locator('.eval-model').getByText('openai/gpt-4.1', { exact: true }).waitFor();
    await page.getByRole('button', { name: '恢复默认' }).click();
    await page.locator('.eval-model').getByText('openai/gpt-4.1-mini', { exact: true }).waitFor();
    await page.getByRole('button', { name: '主思考用例' }).click();
    assert.deepEqual(JSON.parse(readFileSync(configPath)), raw);
    for (let i = 0; i < 10; i++) ui.evalHistory.record('main', { ...report, id: 'model-' + i });
    await page.locator('.card').filter({ has: runs }).getByText('刷新').click();
    await runs.getByText('openai/model-9', { exact: false }).waitFor();
    assert.ok(await runs.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight < innerHeight / 2));
    await runs.getByText('对比', { exact: true }).last().click();
    await page.locator('.eval-comparison').waitFor();
    await capture('eval-compare');
    await page.getByText('退出对比').click();
    await runs.getByText('openai/model-0').click();
    await page.locator('.card').filter({ has: details }).locator('.card-subtitle', { hasText: 'openai/model-0' }).waitFor();

    const resolved = page.waitForResponse(base + '/api/models/resolve');
    await page.goto(base + '/#/models/main');
    await resolved;
    await page.locator('.toast').first().waitFor({ state: 'hidden' });
    const sections = page.getByRole('tablist', { name: '页面分区' });
    const tabs = page.locator('.model-tabs');
    assert.deepEqual(await sections.locator('[role=tab] > span:first-child').allTextContents(), ['模型配置', '供应商', '凭据']);
    assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['主模型', '记忆复盘', '上下文压缩', '向量检索', '画图模型']);
    assert.ok(await tabs.locator('.tabs').evaluate(el => el.scrollWidth <= el.clientWidth));
    await capture('models');
    const model = page.locator('#model-models-id');
    const picker = page.locator('#model-models-id + .choice-open');
    await model.locator('option[value="gpt-4.1-mini"]').waitFor({ state: 'attached' });
    assert.equal(await model.evaluate(el => getComputedStyle(el).appearance), 'none');
    await picker.click();
    const popup = page.locator('.choice-popup:popover-open');
    const query = popup.getByRole('searchbox');
    await query.waitFor();
    await page.keyboard.type('no-model-matches');
    await popup.getByRole('status').waitFor();
    await query.fill('4.1-mini');
    await popup.getByRole('button', { name: 'gpt-4.1-mini', exact: true }).waitFor();
    await capture('model-picker');
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'detached' });
    assert.ok(await picker.evaluate(el => document.activeElement === el));
    assert.equal(await model.inputValue(), 'gpt-4.1-mini');
    const active = tabs.locator('[aria-selected=true]');
    await active.focus();
    for (const [key, title] of [['End', '画图模型'], ['ArrowLeft', '向量检索'], ['Home', '主模型']]) {
      await page.keyboard.press(key);
      await tabs.locator('[aria-selected=true]', { hasText: title }).waitFor();
      assert.ok(await active.evaluate(el => {
        const rect = el.getBoundingClientRect(), bar = el.parentElement.getBoundingClientRect();
        return document.activeElement === el && rect.left >= bar.left - 1 && rect.right <= bar.right + 1;
      }), title);
      if (key === 'End' && width === 1440) {
        await page.setViewportSize({ width: 320, height: 844 });
        await tabs.locator('button.icon:enabled').waitFor();
        await page.waitForFunction(() => {
          const bar = document.querySelector('.model-tabs .tabs');
          return bar.querySelector('.active').getBoundingClientRect().right <= bar.getBoundingClientRect().right + 1;
        });
        await page.setViewportSize({ width, height });
        await tabs.locator('button.icon').first().waitFor({ state: 'detached' });
      }
    }
    if (width < 500) {
      await page.setViewportSize({ width: 320, height });
      await tabs.getByRole('button', { name: '向右滚动标签' }).click();
      await tabs.locator('button.icon:enabled').first().waitFor();
      assert.ok(await tabs.locator('.tabs').evaluate(el => el.scrollLeft > 0));
      await tabs.getByRole('button', { name: '向左滚动标签' }).click();
      await page.setViewportSize({ width, height });
      await tabs.locator('button.icon').first().waitFor({ state: 'detached' });
    }

    await tabs.getByRole('tab', { name: '记忆复盘' }).click();
    const windowSize = page.locator('[id="field-review.limits.contextTokens"]');
    await windowSize.waitFor();
    await capture('models-review');
    await windowSize.fill('64000');
    await sections.getByRole('tab', { name: '模型配置' }).press('ArrowRight');
    await page.getByRole('button', { name: '添加供应商' }).waitFor();
    assert.equal(await tabs.count(), 0);
    await sections.getByRole('tab', { name: '凭据' }).click();
    await page.getByRole('button', { name: '添加凭据' }).waitFor();
    assert.equal(await tabs.count(), 0);
    await sections.getByRole('tab', { name: '模型配置' }).click();
    await page.waitForURL(base + '/#/models/review');
    await tabs.getByRole('tab', { name: '记忆复盘', selected: true }).waitFor();
    assert.equal(await windowSize.inputValue(), '64000');
    await page.locator('.savebar').getByRole('button', { name: '放弃' }).click();

    await page.goto(base + '/#/analytics');
    const checkAxes = async () => {
      await page.locator('.chart-axis').first().waitFor();
      const bounds = await page.locator('.svg-chart').evaluateAll(charts => charts.map(svg => {
        const labels = [...svg.querySelectorAll('text')];
        const rects = labels.map(label => label.getBoundingClientRect());
        const frame = svg.getBoundingClientRect();
        return {
          size: Math.min(...labels.map(label => parseFloat(getComputedStyle(label).fontSize) * label.getScreenCTM().a)),
          overlaps: rects.some((r, i) => rects.slice(i + 1).some(s => r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top)),
          clipped: rects.some(r => r.left < frame.left || r.right > frame.right),
        };
      }));
      assert.equal(bounds.length, 2);
      assert.ok(bounds.every(b => b.size >= 11 && !b.overlaps && !b.clipped), JSON.stringify(bounds));
      console.log(width, colorScheme, 'chart bounds', JSON.stringify(bounds));
    };
    await checkAxes();
    assert.equal(await page.locator('.table-wrap[role=region][tabindex="0"][aria-label]:visible').count(), 2);
    await capture('analytics');
    if (width < 500) {
      const table = page.locator('.table-wrap:visible').first();
      await table.focus();
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => [...document.querySelectorAll('.table-wrap')].some(el => el.scrollLeft > 0));
    }
    await page.getByRole('button', { name: '30 天' }).click();
    await page.locator('.chart-col').nth(29).waitFor();
    await checkAxes();
    await page.locator('.chart-card button').getByText('费用').click();
    await checkAxes();

    // Drive the visible controls as well as their native keyboard path.
    await page.goto(base + '/#/config/identity');
    const language = page.locator('#field-uiLanguage');
    await language.waitFor();
    await page.locator('.choice-segments:has(#field-uiLanguage) > span').filter({ hasText: 'English' }).click();
    assert.equal(await language.inputValue(), 'en');
    await language.press('ArrowRight');
    assert.equal(await language.inputValue(), 'zh');
    await page.goto(base + '/#/models/main');
    await model.locator('option[value="gpt-4.1"]').waitFor({ state: 'attached' });
    await picker.click();
    await query.fill('gpt-4.1');
    await query.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await model.inputValue(), 'gpt-4.1');
    assert.deepEqual(errors, []);
  } finally {
    if (errors.length) console.error(errors);
    await context.close();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
    await ui.closeAsync();
    control.closeClients();
    await control[Symbol.asyncDispose]();
    monitor.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    for (const scheme of ['light', 'dark']) await run(width, height, scheme);
  }
} finally { await browser.close(); }

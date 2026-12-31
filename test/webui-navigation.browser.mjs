// Run with tsx, PLAYWRIGHT_MODULE and CHROMIUM_PATH. CONTENT_ONLY=1 also runs on the old menu.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { WebUi } from '../src/webui/server.ts';
import { installStaticMockQqApp } from './mock-qq-app.ts';
import { installStaticPackageApp } from './packaged-apps.ts';
import { assertIconAligned } from './webui-icon-alignment.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const dir = mkdtempSync(join(tmpdir(), 'nav-'));
const configPath = join(dir, 'config.json');
const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url)));
installStaticPackageApp(join(dir, 'apps'), 'local-chat');
installStaticMockQqApp(join(dir, 'apps'));
raw.apps = { desk: { app: 'local-chat', accountId: 'main', enabled: true } };
raw.policies.conversations['local:other:group:music'] = 'observe-only';
raw.socket = 's';
raw.identity.name = 'Robin';
raw.model.id = 'gpt-4.1-mini';
writeFileSync(configPath, JSON.stringify(raw));
writeFileSync(join(dir, raw.credentialsFile), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: randomUUID() }, changes: [] }));
writeFileSync(join(dir, raw.personaFile), 'Robin loves reading.');
const config = loadConfig(configPath);
const store = new Store(config.database, true, config.timeZone);
const now = Date.now();
for (let i = 0; i < 4; i++) {
  const at = now - (i + 1) * 3600000;
  const event = store.receive({
    key: 'event-' + i, kind: 'message', at, text: 'Reading together ' + i, payload: {},
    source: { platform: 'local', accountId: 'main', conversation: 'local:main:group:book', conversationType: 'group',
      conversationName: 'Book club', actor: 'local:user:lin', actorName: 'Lin', messageId: 'm' + i, own: false, addressed: true, attention: 'normal' },
  }, true);
  store.writeMemory({ kind: 'note', tags: ['diary'], title: 'Library visit ' + i, content: 'Reading by the window.', sources: [event.id], importance: 5 }, false);
  const info = { callId: 'call-' + i, owner: 'main', purpose: 'thought', provider: raw.model.provider, model: raw.model.id };
  const usage = { input: 4000 + i * 300, cacheRead: 6400, cacheWrite: 0, output: 1200 };
  store.db.prepare('INSERT INTO calls(id, at, run_id) VALUES (?, ?, ?)').run(info.callId, at, 'run-' + i);
  store.db.prepare('INSERT INTO trace(at, kind, data) VALUES (?, ?, ?)').run(at, 'model_request_finished',
    JSON.stringify({ ...info, status: 'success', finishedAt: at, usage }));
}
const operator = randomUUID();
const ui = new WebUi(configPath, operator, WebUi.paths(configPath), { desktop: true });
const server = await ui.listen('127.0.0.1', 0);
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, ignoreDefaultArgs: ['--hide-scrollbars'] });
const errors = [];
async function open(width, height, colorScheme, lang = 'en', { pendingRestart = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, locale: lang });
  assert.ok((await context.request.post(base + '/login', { form: { token: operator } })).ok());
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) { errors.push('Unexpected external request'); return route.abort(); }
    if (url.pathname === '/api/overview' && (lang !== 'en' || pendingRestart)) {
      const response = await route.fetch();
      const overview = await response.json();
      if (pendingRestart) {
        Object.assign(overview.daemon, { running: true, changed: ['config'] });
        overview.status = { ...overview.status, ready: true };
      }
      return route.fulfill({ json: { ...overview, lang } });
    }
    if (url.pathname === '/api/desktop/updates') return route.fulfill({ json: { updateAvailable: false } });
    if (url.pathname === '/api/setup/local-probes') return route.fulfill({ json: { env: {} } });
    return route.continue();
  });
  await page.goto(base + '/#/overview');
  await page.locator('.overview-head').waitFor();
  return page;
}

const appsEntry = '#/apps/library';
const highlighted = id => ['apps', 'devices', 'participation'].includes(id) ? appsEntry : '#/' + id;
const headings = {
  now: 'Life chronicle', overview: 'Overview', conversations: 'Conversations', chronicle: 'Life chronicle', memories: 'Memories',
  gallery: 'Gallery', apps: 'Apps', participation: 'Group participation', models: 'Models & credentials',
  persona: 'Persona & prompt', config: 'Configuration', devices: 'Linked browsers', analytics: 'Usage & cost', workbench: 'Health & evaluation', backups: 'Backup & restore',
};
const tabs = {
  now: { recent: 'Recent', today: 'Today', yesterday: 'Yesterday', timeline: 'All activity' },
  overview: { now: 'Status', logs: 'Logs & trace' },
  memories: { diary: 'Diary timeline', people: 'People & impressions', habits: 'Habits & practices', all: 'All memories' },
  apps: { active: 'Apps & accounts', catalog: 'App marketplace', library: 'Quick launch' },
  models: { main: 'Models', providers: 'Providers', credentials: 'Credentials' },
  persona: { file: 'Core persona', prompt: 'Behavior' },
  analytics: { trends: 'Usage & cache trends', pricing: 'Pricing rates' },
  workbench: { health: 'Health diagnostics', eval: 'Evaluation & history', replay: 'Replay drafts & export' },
};
const modelRoles = { review: 'Review', compaction: 'Compaction', embedding: 'Embeddings', drawing: 'Drawing' };
const configSections = {
  identity: 'Identity & language', life: 'Autonomous life', policies: 'Conversation policies', desktop: 'Desktop',
  limits: 'Pace and limits', budgets: 'Context & memory budgets', fading: 'Memory fading', webui: 'WebUI & apps runtime', files: 'File paths',
};
const promptViews = { edit: 'Preferences', preview: 'Final prompt preview', context: 'Working Context', history: 'Versions' };

async function checkSections(page, id) {
  assert.equal(await page.locator('.page-sections').count(), 0, id);
  assert.equal(await page.locator('a[href="/life"],a[href="#/access"]').count(), 0, id);
}

async function contextualLinks(width, lang) {
  const page = await open(width, 812, 'dark', lang);
  const content = page.locator('main');
  const visit = async route => {
    await page.goto(base + '/#/' + route);
    await content.locator('h1').waitFor();
  };
  const metric = async path => {
    await visit('overview');
    await content.locator(`.overview-metrics a[href="#/${path}"]`).click();
    await page.waitForURL(base + '/#/' + path);
  };
  assert.equal(await content.locator('.service-meta a, .overview-tools a, .today-costs a[href="#/analytics"]').count(), 0);
  const usage = page.waitForResponse(res => res.url().endsWith('/api/model-usage?window=today'));
  await metric('analytics/trends/today');
  assert.equal((await (await usage).json()).window, 'today');
  await content.locator('.segmented button:first-child[aria-pressed=true]').first().waitFor();
  await content.getByRole('tab', { name: lang === 'zh' ? /计费单价/ : /Pricing rates/ }).click();
  await page.waitForURL(base + '/#/analytics/pricing/today');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await metric('overview/logs/actions');
  await content.locator('.feed-filters button:last-child[aria-pressed=true]').waitFor();
  assert.equal(await content.locator('a[href="#/workbench/replay"]').count(), 0);
  const backupRequests = [];
  page.on('request', r => { if (r.url().endsWith('/api/backups')) backupRequests.push(r); });
  await metric('workbench/health/tasks');
  await content.locator('.tasks[open] > summary:focus').waitFor();
  await visit('workbench/health/receipts');
  await content.locator('.receipts[open] .receipt-lookup').waitFor();
  assert.equal(backupRequests.length, 0);
  await visit('backups');
  await content.locator('.backups-panel .health-empty').waitFor();
  assert.equal(backupRequests.length, 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await visit('models/review');
  await content.locator('a[href="#/workbench/eval/review"]').click();
  await content.getByRole('button', { name: lang === 'zh' ? '记忆复盘用例' : 'Review cases', pressed: true }).waitFor();
  await visit('models/drawing');
  const drawing = content.locator('a[href="#/apps/catalog/drawing"]');
  await drawing.waitFor();
  assert.equal(await content.locator('a[href^="#/workbench/eval"]').count(), 0);
  await drawing.click();
  await page.waitForFunction(() => document.querySelector('main input[type=search]')?.value === 'drawing');
  await visit('models/credentials');
  await content.getByRole('tab', { name: lang === 'zh' ? /凭据/ : /Credentials/, selected: true }).waitFor();
  assert.equal(await content.locator('a[href^="#/workbench/eval"]').count(), 0);
  await page.route('**/api/apps', async route => {
    const data = await (await route.fetch()).json();
    const pending = data.instances.slice(0, 2);
    data.daemonRunning = true;
    data.running = { ready: true, restartRequired: pending.map(app => app.instanceId) };
    for (const app of pending) Object.assign(app, { pending: true, restartRequired: true });
    data.inspected = { credentials: { problems: ['Missing key A', 'Missing key B'] } };
    await route.fulfill({ json: data });
  });
  await visit('apps');
  await content.locator('.app-card').nth(1).waitFor();
  assert.equal(await content.locator('a[href="#/overview"]:visible').count(), 1);
  assert.equal(await content.locator('a[href="#/models/credentials"]').count(), 1);
  await visit('persona/prompt');
  await content.locator('[role=tab][aria-selected=true]').first().waitFor();
  assert.equal(await content.locator('a[href="#/memories/habits"]').count(), 0);
  await page.context().close();
}

async function visitAll() {
  const page = await open(1440, 900, 'light');
  const contentOnly = process.env.CONTENT_ONLY === '1';
  let dailyFrame;
  const routes = [
    ...Object.keys(headings), ...Object.entries(tabs).flatMap(([id, choices]) => Object.keys(choices).map(tab => id + '/' + tab)),
    ...Object.keys(modelRoles).map(role => 'models/' + role),
    ...Object.keys(configSections).map(section => 'config/' + section), 'config/locale', 'config/raw',
    ...Object.keys(promptViews).map(view => 'persona/prompt/' + view),
    'conversations/local', 'conversations/thread', 'chronicle/2026-05-10', 'participation/local/desk',
    'library', 'apps/view:desk', 'prompt', 'plugins', 'plugins/catalog', 'plugins/view:desk', 'unknown', 'persona/unknown',
  ];
  for (const route of routes) {
    const canonical = route.replace(/^library$/, 'apps/library').replace(/^plugins/, 'apps');
    const [id, tab, detail] = canonical.replace(/^prompt$/, 'persona/prompt').replace(/^unknown$/, 'overview').split('/');
    const expected = contentOnly && id === 'chronicle' ? 'A day with Robin' : headings[id];
    await page.goto(base + '/#/' + route);
    await page.getByRole('heading', { level: 1, name: expected, exact: true }).waitFor();
    assert.equal(await page.locator('main h1').count(), 1, route);
    const selectedTab = id === 'config' ? tab === 'raw' ? 'Raw JSON' : 'Settings'
      : tabs[id] && (tabs[id][tab] || Object.values(tabs[id])[0]);
    if (selectedTab) {
      const strip = page.getByRole('tablist').first();
      await strip.getByRole('tab', { name: selectedTab, selected: true }).waitFor();
      assert.equal(await strip.locator('[aria-selected=true]').count(), 1, route);
    }
    if (id === 'models') {
      const roles = page.getByRole('tablist', { name: 'Model roles' });
      if (selectedTab === 'Models') {
        await roles.getByRole('tab', { name: modelRoles[tab] ?? 'Primary', selected: true }).waitFor();
      } else assert.equal(await roles.count(), 0, route);
    }
    if (id === 'config' && tab !== 'raw') {
      assert.equal(await page.locator('.toc [aria-pressed=true]').innerText(), configSections[tab] ?? configSections.identity, route);
    }
    if (id === 'persona' && tab === 'prompt') {
      assert.equal(await page.locator('[aria-label="Prompt views"] .active').innerText(), promptViews[detail] ?? promptViews.edit, route);
    }
    if (id === 'chronicle' && tab) await page.locator('.chron-picker summary').filter({ hasText: tab }).waitFor();
    if (id === 'conversations' && tab === 'local') await page.locator('.conversation-row[aria-pressed=true] .pinned').waitFor();
    if (tab === 'view:desk') await page.getByRole('dialog').waitFor();
    assert.equal(new URL(page.url()).hash, '#/' + canonical, route);
    if (!contentOnly) {
      if (route === 'workbench') await assertIconAligned(page.locator('.health-panel .alert-banner'));
      if (route === 'chronicle') {
        await page.locator('.chron-toolbar button.primary').click();
        await assertIconAligned(page.locator('.chron-export .note'));
        await page.keyboard.press('Escape');
      }
      if (route === id && highlighted(id) !== appsEntry) {
        const current = page.locator('.primary-nav [aria-current]');
        await assertIconAligned(current);
        assert.ok(await current.evaluate(async link => {
          const item = link.querySelector('.nav-item');
          const icon = item.querySelector('.ui-icon');
          await Promise.all(item.getAnimations().map(animation => animation.finished));
          return icon.getBoundingClientRect().width > 0 && getComputedStyle(icon).color === getComputedStyle(link).color
            && getComputedStyle(item).backgroundColor !== 'rgba(0, 0, 0, 0)' && item.offsetHeight < link.offsetHeight;
        }), `${route} should highlight the icon and label inside the full-height link`);
      }
      if (['now', 'conversations', 'chronicle', 'gallery', 'memories'].includes(route)) {
        const { x, y, width } = await page.locator('main > :is(.now-page, .conversation-layout, h1, .page-head)').boundingBox();
        dailyFrame ??= { x, y, width };
        assert.deepEqual({ x, y, width }, dailyFrame, route);
        if (id === 'chronicle') {
          const body = await page.locator('.chronicle').boundingBox();
          assert.deepEqual([body.x, body.width], [x, width], 'Chronicle content aligns with its heading');
        }
      }
      const active = page.locator('.topbar [aria-current=page]');
      assert.equal(await active.getAttribute('href'), highlighted(id), route);
      await checkSections(page, id);
      await page.waitForFunction(title => document.title.startsWith(title + ' · '), id === 'models' ? 'Models & keys' : id === 'now' ? 'Now' : expected);
    }
    console.log(route, expected, selectedTab ?? '');
  }
  console.log('Passed', routes.length, 'addresses');
  await page.context().close();
}

async function checkTitleMenu(page) {
  assert.equal(await page.locator('.topbar .nav-trigger, .topbar nav').count(), 0);
  const trigger = await page.locator('main h1 .nav-trigger').boundingBox();
  const menu = await page.locator('main .primary-nav').boundingBox();
  const bar = await page.locator('.topbar').boundingBox();
  assert.ok(trigger && menu && bar);
  assert.ok(trigger.y >= bar.y + bar.height);
  assert.ok(Math.abs(menu.x - trigger.x) < 2, 'menu starts at the left edge of the title');
  assert.ok(menu.y >= trigger.y + trigger.height && menu.y - trigger.y - trigger.height < 12, 'menu opens under the title');
  assert.ok(menu.x + menu.width <= page.viewportSize().width);
}

async function keyboard(lang, mobile) {
  const page = await open(mobile ? 390 : 1440, mobile ? 844 : 900, 'light', lang);
  const text = (en, zh) => lang === 'zh' ? zh : en;
  const nav = page.locator('.primary-nav');
  const trigger = page.locator('.nav-trigger');
  const keys = page.keyboard;
  const tabTo = async (locator, backwards = false) => {
    await locator.waitFor();
    for (let i = 0; i < 28; i++) {
      if (await locator.evaluate(node => document.activeElement === node)) return;
      await keys.press(backwards ? 'Shift+Tab' : 'Tab');
    }
    assert.fail('Did not reach ' + locator);
  };
  const go = async (link, path, name, backwards = false) => {
    const [id] = path.split('/');
    await tabTo(link, backwards);
    await keys.press('Enter');
    await page.waitForURL(base + '/#/' + path);
    await page.locator('main h1[tabindex="-1"]:focus').waitFor();
    assert.equal(await page.locator('main h1').innerText(), name);
    assert.equal(await page.evaluate(() => scrollY), 0);
    assert.equal(await page.locator('.topbar .area-link[aria-current=page], .primary-nav [aria-current=page]').getAttribute('href'), highlighted(id));
    await checkSections(page, id);
  };
  assert.equal(await page.locator('h1:focus').count(), 0, 'first load');
  if (mobile) {
    assert.equal(await nav.isVisible(), false);
    await tabTo(trigger);
    await keys.press('Enter');
    await nav.waitFor();
    await keys.press('Tab');
    assert.equal(await nav.locator('a:focus').getAttribute('href'), '#/overview');
    await keys.press('Escape');
    assert.ok(await trigger.evaluate(node => document.activeElement === node));
    await keys.press('Space');
    await nav.waitFor();
    await page.evaluate(() => {
      window.returnedToMenu = false;
      document.querySelector('.nav-trigger').addEventListener('focus', () => { window.returnedToMenu = true; });
    });
  }
  const verifySize = async () => {
    assert.equal(await nav.getByRole('link').count(), 7);
    assert.equal(await nav.locator('a[href^="#/apps"]').count(), 0);
    assert.equal(await page.locator('.side').count(), 0);
    const header = await page.locator('.topbar').evaluate(node => {
      const rect = selector => node.querySelector(selector).getBoundingClientRect();
      const slot = node.querySelector('.nav-slot')?.getBoundingClientRect();
      return {
        height: node.offsetHeight,
        fits: rect('.identity-name').width > 0 && rect('.resident-state').right <= (slot ?? rect('.topbar-right')).left
          && (!slot || slot.right <= rect('.topbar-right').left) && rect('.topbar-right').right <= node.getBoundingClientRect().right,
      };
    });
    assert.deepEqual(header, { height: mobile ? 58 : 64, fits: true }, lang + ' ' + page.viewportSize().width);
    if (mobile) await checkTitleMenu(page);
    const size = await nav.evaluate(node => ({
      height: node.clientHeight, content: node.scrollHeight,
      last: node.querySelector('a[href="#/backups"]').getBoundingClientRect().bottom,
    }));
    assert.equal(size.height, size.content);
    assert.ok(size.last <= page.viewportSize().height);
    assert.ok(await page.locator('.management-footer a[href="#/config/desktop"]').isVisible());
  };
  await verifySize();
  for (const width of mobile ? [320, 390] : [981, 1181, 1366]) {
    await page.setViewportSize({ width, height: 768 });
    await verifySize();
  }
  const apps = text('Apps', '应用');
  await go(page.locator(`.area-link[href="${appsEntry}"]`), 'apps/library', apps, true);
  await page.locator('.empty-box').waitFor();
  assert.equal(await page.locator('main h1:focus').count(), 1, 'async loading preserves focus');
  const tabs = page.locator('.apps-head .tabs');
  await tabTo(tabs.getByRole('tab', { name: text('Quick launch', '快捷打开'), selected: true }));
  await keys.press('ArrowRight');
  await page.waitForURL(base + '/#/apps');
  await page.locator('.apps-filters').waitFor();
  await keys.press('ArrowRight');
  await page.waitForURL(base + '/#/apps/catalog');
  await tabs.getByRole('tab', { name: text('App marketplace', '应用市场'), selected: true }).waitFor();
  await page.locator('.app-template-card').first().waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await keys.press('ArrowLeft');
  await page.waitForURL(base + '/#/apps');
  await tabs.locator('[aria-selected=true]:focus').waitFor();
  if (mobile) {
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => window.returnedToMenu), false);
  }
  const participation = text('Group participation', '群聊参与');
  const heading = text('Group participation', '在群里，怎么参与？');
  const config = text('Configuration', '运行配置');
  await go(page.locator('.app-card a[href="#/devices"]'), 'devices', text('Linked browsers', '浏览器配对'));
  await go(page.locator('.chat-devices .page-head-actions a[href="#/apps"]'), 'apps', apps);
  const picker = page.locator('.participation-target select');
  const choices = () => picker.evaluate(select => [...select.options].map(option => option.value).filter(Boolean));
  await go(page.locator('.app-card').getByRole('link', { name: participation }), 'participation/local/desk', heading);
  await assertIconAligned(page.locator('.participation-disclosure'));
  assert.deepEqual(await choices(), ['local:main:group:book']);
  await go(page.locator('.participation-disclosure a'), 'config/policies', config);
  await go(page.locator('.config-results').getByRole('link', { name: participation }), 'participation', heading);
  assert.deepEqual(await choices(), ['local:main:group:book', 'local:other:group:music']);
  await go(page.locator('.mode-switch'), 'overview', text('Overview', '运行总览'), true);
  if (mobile) {
    await tabTo(trigger);
    await keys.press('Enter');
  }
  await go(nav.getByRole('link', { name: config, exact: true }), 'config', config, !mobile);
  assert.equal(await page.locator('.page-sections').count(), 0);
  await tabTo(page.getByRole('tab', { name: text('Settings', '配置项'), exact: true }));
  await keys.press('ArrowRight');
  await page.waitForURL(base + '/#/config/raw');
  await page.locator('.tabs [aria-selected=true]:focus').waitFor();
  await page.context().close();
}

async function modesAndFocus() {
  const page = await open(1440, 900, 'dark');
  const toggle = page.locator('.mode-switch');
  const topbar = page.locator('.topbar');
  const daily = page.locator('.daily-nav');
  const management = page.locator('.management-nav');
  await page.evaluate(() => {
    window.navTransitions = [];
    document.addEventListener('transitionrun', event => {
      if (event.target.matches('.nav-links') && event.propertyName === 'opacity') window.navTransitions.push(event.target.className);
    });
  });
  await toggle.click();
  await page.waitForURL(base + '/#/now');
  await page.waitForFunction(() => window.navTransitions.length === 2);
  assert.ok(await management.evaluate(nav => nav.inert));
  assert.equal(await topbar.getByRole('navigation').getByRole('link').count(), 5);
  await daily.locator('a[href="#/memories"]').click();
  await page.locator('main h1:focus').waitFor();
  assert.equal(await page.locator('main h1').evaluate(node => getComputedStyle(node).outlineStyle), 'none');
  await daily.locator('a[href="#/gallery"]').focus();
  await page.keyboard.press('Enter');
  await page.locator('main h1:focus').waitFor();
  assert.equal(await daily.locator('[aria-current]').getAttribute('href'), '#/gallery');
  await page.goto(base + '/#/memories/people');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await toggle.click();
  await page.waitForURL(base + '/#/overview');
  await page.locator('.overview-head').waitFor();
  assert.ok(await daily.evaluate(nav => nav.inert));
  assert.equal(await management.evaluate(nav => nav.getAnimations().length), 0);
  await management.locator('[href="#/models"]').click();
  await page.locator('[aria-label="Model roles"]').waitFor();
  await toggle.click();
  await page.waitForURL(base + '/#/memories/people');
  await page.locator('.theme-trigger').click();
  await page.goto(base + '/#/config');
  await page.locator('.config-layout').waitFor();
  assert.ok(await page.getByRole('dialog').evaluate(node => node.contains(document.activeElement)));
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.locator('.nav-trigger');
  await trigger.click();
  await page.mouse.click(8, 170); // Outside the title dropdown.
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await toggle.click();
  await page.waitForURL(base + '/#/memories/people');
  await trigger.click();
  await checkTitleMenu(page);
  assert.equal(await page.locator('.primary-nav').getByRole('link').count(), 5);
  await daily.locator('[href="#/memories"]').click();
  await page.waitForURL(base + '/#/memories');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await trigger.click();
  await daily.locator('[href="#/memories"]').click();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await trigger.click();
  await daily.locator('[href="#/conversations"]').click();
  await page.locator('.conversation-filters h1 .nav-trigger').click();
  await checkTitleMenu(page);
  await page.setViewportSize({ width: 1181, height: 844 });
  await page.locator('.topbar .daily-nav').waitFor();
  assert.equal(await trigger.count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.nav-trigger[aria-expanded=false]').waitFor();
  await page.goto(base + '/#/gallery');
  await page.locator('main h1:focus').waitFor();
  await page.goto(base + '/#/conversations/local');
  await page.locator('.thread-head h1:focus').waitFor();
  await page.reload();
  await page.locator('.thread-head h1').waitFor();
  assert.equal(await page.locator('h1:focus').count(), 0, 'loading a deep link directly does not move focus');
  await page.context().close();
}

async function pendingRestartLayout(lang) {
  const page = await open(1181, 800, 'dark', lang, { pendingRestart: true });
  await page.locator('.restart-badge').waitFor();
  await page.locator('.live-notice').waitFor();
  for (const section of ['management', 'daily']) {
    if (section === 'daily') await page.locator('.mode-switch').click();
    await page.locator(`.${section}-nav:not([aria-hidden])`).waitFor();
    for (const width of [981, 1081, 1181, 1280, 1401]) {
      await page.setViewportSize({ width, height: 800 });
      const fits = await page.locator('.topbar').evaluate(bar => {
        const labels = bar.querySelectorAll('.identity-name, .connection-state > span:last-child');
        const rect = selector => bar.querySelector(selector).getBoundingClientRect();
        return [...labels].every(label => label.clientWidth > 0 && label.clientWidth >= label.scrollWidth)
          && bar.scrollWidth <= bar.clientWidth
          && rect('.live-notice').right <= rect('.nav-slot').left && rect('.nav-slot').right <= rect('.topbar-right').left;
      });
      assert.ok(fits, `${lang} ${section} at ${width}px with pending restart and live notice`);
    }
  }
  await page.context().close();
}

async function checkSwitch(row, name) {
  const input = row.getByRole('checkbox', { name, exact: true });
  const before = await input.isChecked();
  await row.getByText(name, { exact: true }).click();
  assert.equal(await input.isChecked(), before, name + ' caption');
  await row.click();
  assert.equal(await input.isChecked(), before, name + ' row');
  await row.locator('.slider').click();
  assert.equal(await input.isChecked(), !before, name + ' slider');
  await input.press('Space');
  assert.equal(await input.isChecked(), before, name + ' keyboard');
}

async function switchTargets() {
  const page = await open(1440, 900, 'dark');
  await page.goto(base + '/#/config/desktop');
  await checkSwitch(page.locator('.desktop-switches .switch').first(), 'Start the runtime service when Qiuyue OS opens');
  await page.goto(base + '/#/models/drawing');
  await checkSwitch(page.locator('.field-bool:has(#drawing-app-enabled)'), 'Enabled');
  await page.goto(base + '/#/models/main');
  await page.locator('.endpoint-choices button[value=custom]:visible').click();
  await page.locator('.advanced-model:visible > summary').click();
  const reasoning = page.locator('.field-bool:has([id="field-model.reasoning"])');
  await checkSwitch(reasoning, 'Reasoning model');
  const reset = reasoning.getByRole('button', { name: 'Reset Reasoning model' });
  await reset.click();
  assert.equal(await reset.count(), 0);
  await page.context().close();
}

async function drafts() {
  const page = await open(1440, 900, 'light');
  const testDraft = async (path, field, link) => {
    const url = base + '/#/' + path;
    assert.equal(page.url(), url);
    const active = page.locator('.topbar [aria-current=page]');
    const highlight = await active.getAttribute('href');
    const draft = 'unsaved-value';
    await field.fill(draft);
    await link.click();
    const confirm = page.locator('.confirm-choice');
    await confirm.waitFor();
    assert.equal(await confirm.count(), 1);
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await page.waitForURL(url);
    assert.equal(await active.getAttribute('href'), highlight);
    assert.equal(await field.inputValue(), draft);
    assert.equal(await confirm.count(), 0);
    await link.click();
    await confirm.getByRole('button', { name: 'Discard and leave' }).click();
    await page.locator('main h1:focus').waitFor();
    assert.equal(await confirm.count(), 0);
    console.log(path, 'cancelled with draft, then discarded once');
  };
  await page.locator(`.area-link[href="${appsEntry}"]`).click();
  await page.getByRole('tab', { name: 'Apps & accounts' }).click();
  const search = page.getByRole('searchbox', { name: 'Search apps or accounts' });
  await search.fill('unmatched account');
  await page.locator('.empty-box a[href="#/apps/catalog"]').click();
  await page.locator('.app-template-card').first().waitFor();
  assert.equal(await page.getByRole('searchbox', { name: 'Search apps', exact: true }).inputValue(), '');
  await page.goBack();
  await page.locator('.app-card').first().waitFor();
  assert.equal(await search.inputValue(), '');
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Add instance', exact: true }).click();
  await dialog.locator('.app-picker-tile').filter({ hasText: 'snowluma' }).click();
  const features = dialog.getByRole('group', { name: 'QQ Companion Features' });
  const { inset, gap } = await features.evaluate(group => {
    const title = group.querySelector('legend').getBoundingClientRect();
    const firstField = group.querySelector('.field').getBoundingClientRect();
    return { inset: title.top - group.getBoundingClientRect().top, gap: firstField.top - title.bottom };
  });
  assert.ok(inset > 0 && gap > 0, 'Settings group title must clear the top border and the first field');
  await checkSwitch(dialog.locator('.field-bool:has(#add-enabled)'), 'Enable immediately');
  await checkSwitch(features.locator('.field-bool').filter({ hasText: 'Stickers' }), 'Stickers');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.locator('.app-card').filter({ hasText: 'Local Chat' }).getByText('Configure', { exact: true }).click();
  const room = dialog.getByRole('textbox', { name: 'Default Room ID' });
  await room.fill('draft-room');
  await page.goBack();
  await page.locator('.confirm-choice').getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL(base + '/#/apps');
  assert.equal(await room.inputValue(), 'draft-room');
  await testDraft('apps', room, dialog.getByRole('link', { name: 'Group participation' }));
  const picker = page.locator('.participation-target select');
  const manual = page.getByLabel('Exact conversation reference');
  await picker.focus();
  await picker.selectOption('');
  await manual.waitFor();
  const outlineBottom = await picker.evaluate(select => {
    const style = getComputedStyle(select);
    return select.getBoundingClientRect().bottom + parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
  });
  assert.ok((await manual.boundingBox()).y > outlineBottom, 'Manual input must clear the conversation picker’s focus outline');
  await testDraft('participation/local/desk', manual, page.locator('header a[href="#/apps"]'));
  await page.goto(base + '/#/config');
  await testDraft('config', page.getByLabel('Display name', { exact: true }), page.locator(`.area-link[href="${appsEntry}"]`));
  await page.getByRole('tab', { name: 'Apps & accounts' }).click();
  await page.locator('.app-card a[href="#/devices"]').click();
  await page.waitForURL(base + '/#/devices');
  await testDraft('devices', page.getByLabel('Device name', { exact: true }), page.locator('.chat-devices a[href="#/apps"]'));
  await page.context().close();
}

// Use the real device grant, cookie, static allowlist and private history.
// The two contexts never share an operator cookie.
async function linkBrowser() {
  const page = await open(1280, 800, 'light');
  await page.goto(base + '/#/apps');
  await page.getByRole('link', { name: 'Link browser' }).click();
  await page.getByLabel('Device name').fill('Tablet');
  await page.getByRole('button', { name: 'Create a one-time code' }).click();
  const code = await page.locator('.pair-code').innerText();
  assert.equal(await page.locator('.chat-devices code').last().innerText(), base + '/chat');
  const linked = await browser.newContext({ viewport: { width: 380, height: 560 } });
  const chat = await linked.newPage();
  chat.setDefaultTimeout(6500);
  chat.on('pageerror', e => errors.push(e.message));
  await linked.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) { errors.push('Unexpected external request'); return route.abort(); }
    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/life') errors.push('Unexpected read ' + url.pathname);
    return route.continue();
  });
  await chat.goto(base + '/chat');
  await chat.locator('#pair-code').fill(code);
  await chat.locator('.login-submit').click();
  await chat.locator('.life-chat textarea').waitFor();
  assert.equal(chat.url(), base + '/chat');
  assert.equal(await chat.locator('nav, .topbar, .life-pin, a[href^="/#"]').count(), 0);
  assert.equal((await linked.request.get(base + '/api/overview')).status(), 403);
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click({ timeout: 8500 });
  await chat.locator('#pair-code').waitFor({ timeout: 11000 });
  assert.equal(await chat.locator('.life-chat').count(), 0);
  await linked.close();
  await page.context().close();
}

// Feed a synthetic story with a source outside the recent message window.
async function sharedWorks() {
  const page = await open(1200, 800, 'dark');
  const drawing = { id: 'art', at: now, from: 'resident', text: 'Night sky',
    media: [{ kind: 'drawing', url: '/app/life/day.webp' }] };
  const source = { id: 'origin', at: now - 50000, from: 'me', text: 'Our window',
    media: [{ kind: 'image', url: '/app/life/room.webp' }] };
  await page.route(base + '/api/life', route => route.fulfill({ json: {
    name: 'Robin', messages: [drawing], stories: [{ id: drawing.id, title: 'By the window', entries: [source, drawing] }],
  } }));
  await page.goto(base + '/#/gallery');
  await page.getByRole('link', { name: 'Shared works' }).click();
  await page.getByTitle('View the story').click();
  assert.equal(await page.getByTitle('View source').count(), 2);
  await page.getByTitle('View source').first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Our window').waitFor();
  assert.deepEqual(await dialog.locator('img').evaluateAll(images => images.map(img => img.getAttribute('src'))), ['/app/life/room.webp']);
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Open private chat' }).click();
  await page.locator('.conversation-thread[data-primary-chat]').waitFor();
  await page.goto(base + '/#/chronicle');
  await page.getByRole('button', { name: 'Past seven days' }).click();
  await page.locator('.life-week time').first().waitFor();
  await page.keyboard.press('Escape');
  await page.context().close();
}

async function privateAlerts() {
  const page = await open(1100, 780, 'light');
  await page.evaluate(() => {
    window.notices = [];
    window.Notification = class {
      static permission = 'granted';
      static requestPermission() { return 'granted'; }
      constructor(title, options) { window.notices.push({ title, options, banner: this }); }
      close() {}
    };
  });
  let replies = 1;
  let viewKey = 'first';
  const alerts = base + '/api/life?alerts=1';
  let polls = 0;
  await page.route(url => url.href === alerts, route => {
    polls++;
    return route.fulfill({ json: {
      viewKey, configured: true, operator: true, messages: Array.from({ length: replies }, (_, at) => ({
        id: 'private-' + at, at, from: 'resident',
      })),
    } });
  });
  const trigger = page.getByRole('button', { name: 'Message alerts', exact: true });
  await trigger.click();
  assert.equal(polls, 0);
  const toggle = page.getByRole('switch', { name: 'Private message alerts' });
  await Promise.all([page.waitForResponse(alerts), toggle.click()]);
  assert.equal(await page.evaluate(() => window.notices.length), 0);
  await page.goto(base + '/#/gallery');
  await page.locator('.gallery-filters').waitFor();
  const refresh = async () => {
    replies++;
    await Promise.all([page.waitForResponse(alerts), page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))]);
  };
  await refresh();
  await page.waitForFunction(() => window.notices.length === 1);
  assert.deepEqual(await page.evaluate(() => window.notices[0].options), {
    body: 'New private message', tag: 'qiuyue-life', renotify: false,
  });
  await page.evaluate(() => window.notices[0].banner.onclick());
  await page.waitForURL(base + '/#/conversations/local');
  await page.locator('.conversation-thread[data-primary-chat] .thread-stream').waitFor();
  await refresh();
  viewKey = 'another';
  await refresh();
  await page.locator('.life-tool[data-alerts=false]').waitFor();
  assert.equal(await page.evaluate(() => window.notices.length), 1);
  await page.context().close();
}

try {
  await privateAlerts();
  await linkBrowser();
  await sharedWorks();
  await visitAll();
  await contextualLinks(1440, 'en');
  await contextualLinks(375, 'zh');
  if (process.env.CONTENT_ONLY !== '1') {
    for (const lang of ['en', 'zh']) await pendingRestartLayout(lang);
    for (const lang of ['en', 'zh']) for (const mobile of [false, true]) await keyboard(lang, mobile);
    await switchTargets();
    await drafts();
    await modesAndFocus();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.closeAllConnections();
  await server[Symbol.asyncDispose]();
  await ui.closeAsync();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

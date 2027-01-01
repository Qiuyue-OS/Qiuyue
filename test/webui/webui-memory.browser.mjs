// Run with node --import tsx test/webui/webui-memory.browser.mjs. Set PLAYWRIGHT_MODULE and CHROMIUM_PATH as needed.
// Synthetic state only. Use the real WebUI, control socket and Store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.ts';
import { handleControl, serveControl } from '../../src/control.ts';
import { Monitor } from '../../src/monitor.ts';
import { Store } from '../../src/store.ts';
import { WebUi } from '../../src/webui/server.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

async function run(width, height, lang, columns) {
  const txt = (en, zh) => lang === 'zh' ? zh : en;
  const dir = mkdtempSync(join(tmpdir(), 'memory-ui-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(join(dir, 'persona.md'), 'Synthetic fixture');
  writeFileSync(configPath, JSON.stringify({
    uiLanguage: lang, timeZone: 'Pacific/Kiritimati', database: 'data/life.sqlite', socket: 'data/control.sock', personaFile: 'persona.md',
    appsDirectory: 'apps', appsDataDirectory: 'data/apps', credentialsFile: 'credentials.json',
    model: { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'MODEL_API_KEY' },
    apps: { gallery: false, drawing: false },
  }));
  const config = loadConfig(configPath);
  const store = new Store(config.database);
  const monitor = new Monitor(config, store);
  const commands = [];
  const control = await serveControl(config.socket, request => {
    if (request.args[0] === 'memory') commands.push(request.args[1]);
    return handleControl(store, request, undefined, undefined, { config, configPath });
  }, monitor, { configPath, database: config.database });
  const token = randomUUID();
  const app = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ timezoneId: 'Pacific/Honolulu', viewport: { width, height }, hasTouch: true, isMobile: width === 375 });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const dialog = page.getByRole('dialog');
  const card = title => page.locator('.mem-card, .habit-entry, .diary-card').filter({ hasText: title });
  const button = (container, name) => container.getByRole('button', { name, exact: true });
  const confirm = async () => {
    const save = dialog.locator('.modal-foot .primary');
    await save.waitFor();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
  };
  try {
    const source = store.receive({ key: randomUUID(), kind: 'app:notes:read', at: Date.now(), text: 'History', payload: {} }, true);
    const entry = (kind, title) => store.writeMemory({ kind, title, content: title, importance: 5, sources: [source.id] }, false);
    const note = entry('note', txt('A spring walk', '春天散步'));
    const practice = entry('practice', txt('Make a list', '列个清单'));
    assert.ok((await context.request.post(base + '/login', { form: { token } })).ok());
    await page.goto(base + '/#/memories/all');
    const row = card(note.title);
    await row.waitFor();
    assert.equal(await button(row, txt('Forget', '删除')).count(), 0);
    await button(row, txt('Weaken', '淡化')).click();
    await confirm();
    await button(row, txt('Provenance & diffs', '溯源与版本')).click();
    await dialog.getByText(txt('Faint', '模糊'), { exact: true }).waitFor();
    await button(dialog, txt('Retire…', '停用…')).click();
    await confirm();
    await row.waitFor({ state: 'hidden' });
    await button(page, txt('Historical', '历史')).click();
    await button(row, txt('Restore', '恢复')).click();
    await confirm();
    await row.waitFor({ state: 'hidden' });
    await button(page, txt('Active', '生效中')).click();
    await button(row, txt('Correct', '修正')).click();
    const correction = txt('A winter walk', '冬天散步');
    await dialog.locator('textarea').fill(correction);
    await confirm();
    await card(correction).waitFor();
    assert.ok(!store.memory(note.id).active && !store.memory(note.id).retired);
    await button(page, txt('Historical', '历史')).click();
    await row.waitFor();
    assert.equal(await button(row, txt('Restore', '恢复')).count(), 0);

    const actor = 'telegram:user:42';
    const chatEvents = [];
    for (let i = 0; i < 9; i++) {
      chatEvents.push(store.receive({
        key: randomUUID(), kind: 'message', at: Date.now() - i * 60000, text: txt(`Message ${i}`, `消息 ${i}`), payload: {},
        source: { platform: 'telegram', accountId: '1', instance: 'tg', conversation: i === 1 ? 'telegram:1:group:3' : 'telegram:1:group:2', conversationType: 'group',
          conversationName: txt('Garden', '花园'), actor, actorName: txt('Lin', '小林'), own: false, addressed: false, attention: 'normal' },
      }, true));
    }
    // Identically named chats must still filter by canonical scope. The browser and
    // profile are a calendar day apart, even around midnight.
    const room = 'conversation:telegram:1:group:2';
    const prior = store.writeMemory({ kind: 'habit', title: txt('Short replies', '接话一句就够'),
      content: txt('Reply to every line.', '每句都回。'), importance: 5, sources: [chatEvents[0].id] }, false);
    const current = store.writeMemory({ ...prior, content: txt('Pick one line.', '只挑一句。'), supersedes: prior.id }, false);
    // Enough global habits to push even the first practice below the fold on desktop.
    const globals = [current, practice, ...Array.from({ length: 24 }, (_, i) => entry('habit', txt(`Habit ${i}`, `习惯 ${i}`)))];
    const localHabit = store.writeMemory({ kind: 'habit', scope: room, title: txt('Check the leaves', '先看叶子'),
      content: txt('Look at the leaves first.', '认花先看叶子。'), importance: 5, sources: [chatEvents[0].id] }, false);
    const local = store.writeMemory({ kind: 'practice', scope: room, title: txt('Seeds', '种子'),
      content: txt('Swap seeds.', '交换种子。'), importance: 5, sources: [chatEvents[0].id] }, false);
    const other = store.writeMemory({ kind: 'practice', scope: 'conversation:telegram:1:group:3', title: txt('Tea', '茶会'),
      content: txt('Bring tea.', '自带茶水。'), importance: 5, sources: [chatEvents[1].id] }, false);
    const impression = store.writeMemory({ kind: 'impression', scope: 'person:' + actor, title: txt('Herbs', '香草'),
      content: txt('Grows herbs.', '爱种香草。'), importance: 5, sources: [chatEvents[0].id] }, false);
    const reads = [];
    page.on('request', req => { if (req.url().startsWith(base + '/api/development')) reads.push(req.url()); });
    await page.goto(base + '/#/persona');
    await page.locator('.persona-editor').waitFor();
    assert.equal(await page.getByRole('tab').count(), 2);
    assert.deepEqual(reads, []);
    const habits = page.locator('.habit-entry');
    const loaded = page.waitForResponse(res => res.url().startsWith(base + '/api/development'));
    await page.locator('a[href="#/memories/habits"]').click();
    const all = [...globals, localHabit, local, other];
    assert.deepEqual((await (await loaded).json()).map(e => e.id).sort(), all.map(e => e.id).sort());
    await card(current.title).waitFor();
    assert.equal(await habits.count(), all.length);
    assert.equal(await card(impression.title).count(), 0);
    assert.equal(await page.locator('.habit-entry[open]').count(), 0);
    const picker = page.locator('.habit-filters select');
    assert.equal(new Set(await picker.locator('option').allTextContents()).size, 4);
    await picker.selectOption('global');
    assert.equal(await habits.count(), globals.length);
    await page.locator('.habit-filters .choice-open').click();
    await page.locator('.habit-filters .choice-list button').filter({ hasText: room }).click();
    await card(local.title).waitFor();
    const visibleTitles = () => page.locator('.habit-entry:visible > summary strong').allTextContents();
    assert.deepEqual(await visibleTitles(), [localHabit.title, local.title]);
    assert.ok(await card(local.title).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    assert.equal(await card(other.title).count(), 0);
    const fold = page.locator('.habit-globals > summary');
    assert.ok((await fold.innerText()).includes(txt('25 habits · 1 practice', '25 条习惯 · 1 条惯例')));
    await fold.click();
    assert.equal((await visibleTitles()).length, globals.length + 2);
    await picker.selectOption(other.scope);
    assert.deepEqual(await visibleTitles(), [other.title]);
    assert.ok(await card(other.title).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    const search = page.locator('.habit-filters input[type=search]');
    await search.fill(other.content);
    assert.equal(await fold.count(), 0);
    await search.fill(current.content);
    assert.deepEqual(await visibleTitles(), [current.title]);
    assert.ok((await fold.innerText()).includes(txt('1 habit', '1 条习惯')));
    await fold.click();
    await search.fill(practice.title);
    assert.deepEqual(await visibleTitles(), [practice.title]);
    assert.ok(await search.evaluate(el => document.activeElement === el));
    await search.fill('');
    assert.deepEqual(await visibleTitles(), [other.title]);
    await fold.click();
    await card(current.title).locator('summary').click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await button(card(current.title), txt('Provenance & diffs', '溯源与版本')).click();
    await dialog.locator('.version-diff').waitFor();
    await page.keyboard.press('Escape');
    await card(current.title).locator('a[href^="#/chronicle/"]').click();
    const change = page.locator('.chron-growth:focus');
    await change.waitFor();
    assert.ok((await change.locator('.chron-before').innerText()).includes(prior.content));
    assert.ok((await change.locator('.chron-prose').innerText()).includes(current.content));
    await change.locator('a[href^="#/memories/habits/"]').click();
    await card(current.title).locator('.habit-body').waitFor();
    await search.fill('no such habit');
    await page.locator('.empty-box').waitFor();
    await search.fill(current.title);
    await card(current.title).waitFor();
    assert.ok(await search.evaluate(el => document.activeElement === el));
    await search.fill('');

    await page.goto(base + '/#/memories/habits');
    await card(practice.title).locator('summary').click();
    await button(card(practice.title), txt('Retire', '停用')).click();
    await confirm();
    await card(practice.title).waitFor({ state: 'hidden' });
    assert.equal(store.memory(practice.id).retired, true);
    assert.equal(store.event(source.id).text, 'History');
    assert.deepEqual(commands, ['weaken', 'retire', 'restore', 'correct', 'retire']);

    // A short related-memory list must not leave an empty column beside a long conversation.
    store.writeMemory({ kind: 'experience', title: note.title, content: note.title, importance: 5, subjects: [actor], sources: [source.id] }, false);
    await page.goto(base + '/#/memories/people');
    const activity = page.locator('.people-detail-panel .card:has(.person-message)');
    await activity.waitFor();
    const related = await page.locator('.people-detail-panel .card:has(.person-memory)').boundingBox();
    const recent = await activity.boundingBox();
    assert.ok(recent.y >= related.y + related.height, 'Recent activity follows related memories');
    assert.equal(recent.width, (await page.locator('.people-detail-panel').boundingBox()).width);
    const list = activity.locator('.compact-list');
    const messages = await list.locator('.compact-list-item').evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()));
    assert.equal(messages.length, 9);
    assert.equal(new Set(messages.map(item => item.top)).size, Math.ceil(messages.length / columns));
    assert.equal(messages.at(-1).width, (await list.boundingBox()).width, 'An unpaired message fills the row');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ width, height, lang, browser: browser.version(), commands, errors }));
  } catch (error) {
    console.error({ width, height, lang, commands, errors, text: (await page.locator('body').innerText()).slice(-1200) });
    throw error;
  } finally {
    await context.close();
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    control.closeClients();
    await new Promise(resolve => control.close(resolve));
    monitor.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  for (const [width, height, columns] of [[1366, 850, 2], [375, 667, 1]]) {
    for (const lang of ['en', 'zh']) await run(width, height, lang, columns);
  }
} finally { await browser.close(); }

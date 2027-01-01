// Run with node --import tsx, PLAYWRIGHT_MODULE and CHROMIUM_PATH.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DrawingLibrary } from '../../src/apps/gallery/store.ts';
import { loadConfig, resolveDrawingsDirectory } from '../../src/config.ts';
import { Store } from '../../src/store.ts';
import { TestWebUi } from '../helpers/webui-server.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const dir = mkdtempSync(join(tmpdir(), 'gallery-ui-'));
const configPath = join(dir, 'config.json');
writeFileSync(join(dir, 'persona.md'), 'Gallery test');
writeFileSync(configPath, JSON.stringify({
  uiLanguage: 'zh', database: 'data/life.sqlite', socket: 'data/control.sock', personaFile: 'persona.md',
  model: { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'MODEL_API_KEY' },
}));
const config = loadConfig(configPath);
const store = new Store(config.database);
const token = randomUUID();
const ui = new TestWebUi(configPath, token, TestWebUi.paths(configPath));
const server = await ui.listen('127.0.0.1', 0);
const base = 'http://127.0.0.1:' + server.address().port;

try {
  const library = new DrawingLibrary(store.db, resolveDrawingsDirectory(config));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const now = Date.now();
  for (let i = 1; i <= 66; i++) {
    await library.save('drawing:' + randomUUID(), png, 'png', {
      prompt: (i <= 48 ? 'Lake ' : 'Hill ') + i, model: 'test', createdAt: now - i, sources: [],
    });
  }

  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  assert.ok((await page.request.post(base + '/login', { form: { token } })).ok());
  const picker = page.getByRole('combobox', { name: '每页作品数' });
  const pager = page.locator('.gallery-pagination');
  const change = async size => {
    await page.getByRole('button', { name: '更换每页作品数' }).click();
    await page.getByRole('button', { name: '每页 ' + size + ' 件' }).click();
  };
  const check = async (size, count, first, pages) => {
    await page.waitForFunction(([n, text]) => document.querySelectorAll('.gallery-card').length === n
      && document.querySelector('.gallery-card p')?.textContent === text, [count, first]);
    assert.equal(await picker.inputValue(), String(size));
    assert.deepEqual(await pager.locator('span').allTextContents(), pages ? [pages] : []);
  };
  await page.goto(base + '/#/gallery');
  await check(24, 24, 'Lake 1', '1 / 3');

  const collection = page.locator('.gallery-filters .choice-segments');
  const outline = () => collection.evaluate(el => getComputedStyle(el).outlineStyle);
  await collection.locator('span').filter({ hasText: '已归档' }).click();
  assert.equal(await outline(), 'none');
  await page.getByText('没有找到匹配的作品').waitFor();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await collection.locator('.selected').textContent(), '收藏');
  assert.equal(await outline(), 'solid');
  await collection.locator('span').filter({ hasText: '未归档' }).click();
  assert.equal(await outline(), 'none');
  await page.getByRole('searchbox', { name: '搜索作品' }).press('Tab');
  assert.equal(await outline(), 'solid');
  await check(24, 24, 'Lake 1', '1 / 3');

  await pager.getByText('下一页').click();
  await check(24, 24, 'Lake 25', '2 / 3');
  await change(48);
  await check(48, 48, 'Lake 1', '1 / 2');
  await pager.getByText('下一页').click();
  await check(48, 18, 'Hill 49', '2 / 2');
  assert.ok(await pager.getByText('下一页').isDisabled());
  await pager.getByText('上一页').click();
  await check(48, 48, 'Lake 1', '1 / 2');
  await page.reload();
  await check(48, 48, 'Lake 1', '1 / 2');
  await page.setViewportSize({ width: 375, height: 800 });
  await change(96);
  await check(96, 66, 'Lake 1');
  await page.getByRole('searchbox', { name: '搜索作品' }).fill('Lake');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await check(96, 48, 'Lake 1');
  await change(12);
  await check(12, 12, 'Lake 1', '1 / 4');
  assert.ok(await page.locator('.gallery-result-count').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await ui.closeServer(server);
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

// Run after npm run build with PLAYWRIGHT_MODULE and CHROMIUM_PATH if needed.
// Only synthetic data. Requests go through WebUi, its control socket and Store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Drawings } from '../dist/apps/drawing/index.js';
import { DrawingLibrary } from '../dist/apps/gallery/store.js';
import { loadConfig, resolveDrawingsDirectory } from '../dist/config.js';
import { handleControl, serveControl } from '../dist/control.js';
import { Monitor } from '../dist/monitor.js';
import { Store } from '../dist/store.js';
import { drawingCleanupPending, ownDrawing, retryDrawingCleanup } from '../dist/store/drawing-files.js';
import { WebUi } from '../dist/webui/server.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const evidence = process.env.EVIDENCE;
if (evidence) mkdirSync(join(evidence, 'screenshots'), { recursive: true });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWP4/eMzQcQwqohhEAYBAAyyoXAZ6dyqAAAAAElFTkSuQmCC', 'base64');
const drawingId = () => 'drawing:' + randomUUID();

async function run(width, height, lang) {
  const txt = (en, zh) => lang === 'zh' ? zh : en;
  const dir = mkdtempSync(join(tmpdir(), 'forget-ui-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(join(dir, 'persona.md'), 'Synthetic fixture');
  writeFileSync(configPath, JSON.stringify({
    uiLanguage: lang, database: 'data/life.sqlite', socket: 'data/control.sock', personaFile: 'persona.md',
    appsDirectory: 'apps', appsDataDirectory: 'data/apps', credentialsFile: 'credentials.json',
    model: { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'MODEL_API_KEY' },
    apps: { gallery: false, drawing: false },
  }));
  const config = loadConfig(configPath);
  const store = new Store(config.database);
  const gallery = new DrawingLibrary(store.db, resolveDrawingsDirectory(config, dir));
  gallery.initialize();
  const monitor = new Monitor(config, store);
  // Delay delivery only. The real Monitor and handleControl produce every packet and reply.
  let gate;
  const display = {
    subscribe: (cursor, listener) => monitor.subscribe(cursor, async packet => {
      if (gate && packet.type === 'snapshot' && packet.items.some(item =>
        item.title === 'memory_forgotten' && item.text.includes(gate.id))) {
        gate.snapshot = true;
        if (gate.order !== 'sse') await gate.live.promise;
      }
      return listener(packet);
    }),
  };
  const control = await serveControl(config.socket, async req => {
    const result = handleControl(store, req, undefined, undefined, { config, configPath });
    if (result?.fileCleanupPending && gate && gate.order !== 'http') await gate.receipt.promise;
    return result;
  }, display, { configPath, database: config.database });
  const token = randomUUID();
  const app = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width === 375 });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [], requests = [], conflicts = [], checks = [], gestures = [], receipts = [];
  const cdp = await context.newCDPSession(page);
  await page.addInitScript(() => {
    window.inputs = [];
    for (const type of ['pointerdown', 'keydown', 'click']) {
      document.addEventListener(type, event => {
        if (event.isTrusted) window.inputs.push({
          type, time: event.timeStamp, repeat: event.repeat, backdrop: event.target.matches('.modal-back'),
          changed: !!document.querySelector('.forget-dialog [role=alert]'),
        });
      }, true);
    }
  });
  const isForget = url => url.startsWith(base + '/api/memory/') && url.endsWith('/forget');
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    if (isForget(message.location().url) && /Failed to load resource.*409/.test(message.text())) conflicts.push(message.text());
    else errors.push(message.text());
  });
  page.on('request', req => { if (isForget(req.url())) requests.push(req.postDataJSON()); });
  page.on('dialog', async native => { errors.push('Unexpected native dialog'); await native.dismiss(); });
  const dialog = page.getByRole('dialog');
  const confirm = dialog.locator('.modal-foot .danger');
  const close = dialog.locator('.card-head button.icon');
  const check = async name => {
    assert.equal(await dialog.count(), 1);
    assert.equal(await page.locator('.toast.ok:visible').count(), 0);
    const metrics = await close.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const nodes = [document.documentElement, ...document.querySelectorAll('.forget-dialog, .forget-dialog .modal, .forget-dialog .modal-body, .forget-dialog .modal-foot')];
      return {
        overflow: nodes.map(el => el.scrollWidth - el.clientWidth),
        reachable: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button,
      };
    });
    assert.ok(metrics.overflow.every(n => n === 0), JSON.stringify(metrics));
    assert.ok(metrics.reachable);
    checks.push({ name, ...metrics });
    if (evidence) await page.screenshot({ path: join(evidence, 'screenshots', lang + '-' + width + 'x' + height + '-' + name + '.png') });
  };
  const save = async (root, parent) => {
    const id = drawingId();
    await gallery.save(id, png, 'png', {
      prompt: 'unlisted prompt', createdAt: Date.now(), model: 'fixture', sources: gallery.sources(root ? [root.id] : []),
      ...(parent && { references: [{ drawingId: parent }] }),
    });
    return id;
  };
  const job = (root, id = drawingId()) => {
    ownDrawing(store.db, id, gallery.dir);
    const key = 'app:drawing:drawingsUnderWay';
    store.setSetting(key, { ...store.setting(key), [id]: { prompt: 'unlisted prompt', sources: [root.id], startedAt: 1, context: [] } });
  };
  const card = root => page.locator('article.mem-card, article.dev').filter({ hasText: root.title });
  const post = async (root, action, body, status = 200) => {
    const url = base + '/api/memory/' + encodeURIComponent(root.id) + '/forget';
    const response = page.waitForResponse(r => r.url() === url);
    await action();
    const result = await response;
    assert.equal(result.status(), status);
    const req = result.request();
    assert.equal(req.method(), 'POST');
    assert.equal(req.headers()['content-type'], 'application/json');
    assert.equal((await req.allHeaders()).origin, base);
    assert.deepEqual(req.postDataJSON(), body);
    return result.json();
  };
  const open = async root => {
    const preview = await post(root, () => card(root).locator('button.danger').click(), {});
    await dialog.locator('.forget-list').waitFor();
    assert.equal(await dialog.locator('.forget-list li').count(), preview.affectedIds.length);
    assert.doesNotMatch(await dialog.innerText(), /unlisted prompt/);
    return preview;
  };
  const submit = async (root, preview, status = 200, action = () => confirm.press('Enter')) => {
    const result = await post(root, action, {
      yes: true, planVersion: preview.planVersion, deleteDrawings: preview.hasDrawings,
    }, status);
    if (status === 409) {
      assert.equal(result.code, 'FORGET_PLAN_CHANGED');
      await dialog.locator('[role=alert]').waitFor();
    } else {
      assert.deepEqual(result.forgotten, preview.affectedIds);
      assert.equal(store.memory(root.id), undefined);
      await card(root).waitFor({ state: 'detached' });
      if (!result.fileCleanupPending) await dialog.waitFor({ state: 'detached' });
    }
    return result;
  };
  const expand = async plan => {
    await dialog.locator('summary').press('Enter');
    const ids = dialog.locator('.tech-field code');
    await ids.first().waitFor();
    const { active, archived, deleted } = plan.drawings;
    assert.deepEqual(await ids.allTextContents(), [...active, ...archived, ...deleted, ...plan.pendingDrawingTasks, ...plan.affectedIds]);
    await ids.last().scrollIntoViewIfNeeded();
  };

  const center = async () => {
    const rect = await confirm.boundingBox();
    return [rect.x + rect.width / 2, rect.y + rect.height / 2];
  };
  const tap = async (x, y) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const filesOf = id => [
    join(gallery.dir, id.slice(8) + '.png'),
    join(gallery.dir, 'thumbnails', id.slice(8) + '.webp'),
  ];

  async function testConflict({ change, input, root, parent, count = 2 }) {
    const before = requests.length;
    const paint = Promise.withResolvers();
    const draws = new Drawings(store, { model: 'fixture', paint: () => paint.promise }, gallery.dir);
    const start = () => draws.start('Synthetic sketch', [root.sources[0]]).drawingId;
    let art = change === 'task' ? start() : null;
    const initial = await open(root);
    assert.equal(initial.drawings.total, parent ? 1 : 0);
    assert.deepEqual(initial.pendingDrawingTasks, art ? [art] : []);
    if (parent) {
      assert.ok((await dialog.innerText()).includes(txt('Also permanently delete the original and thumbnail of this drawing.', '同时永久删除这 1 幅画作的原图和缩略图')));
      assert.equal(await confirm.textContent(), txt('Forget and permanently delete 1 drawing', '遗忘并永久删除 1 幅画作'));
      if (input === 'mouse') await check('one-drawing');
    }
    await expand(initial);
    const original = await dialog.elementHandle();
    if (parent) art = await save(null, parent);
    else {
      art ??= start();
      paint.resolve(png);
      await draws.idle();
    }
    await draws.stop();

    const ids = parent ? [parent, art] : [art];
    const snapshot = () => ({
      seq: store.setting('forgetSeq'), root: store.memory(root.id), works: ids.map(id => gallery.get(id)),
      files: ids.flatMap(filesOf).map(file => readFileSync(file)),
    });
    const unchanged = snapshot();
    assert.ok(unchanged.root && unchanged.works.every(Boolean) && unchanged.files.every(file => file.length));
    const [x, y] = await center();
    await page.evaluate(() => { window.inputs = []; });
    const { preview } = await submit(root, initial, 409, async () => {
      if (input === 'mouse') return page.mouse.dblclick(x, y, { delay: 60 });
      if (input === 'touch') {
        for (let i = 0; i < count; i++) {
          const at = performance.now();
          await tap(x, y);
          if (i + 1 < count) await page.waitForTimeout(Math.max(0, 145 - (performance.now() - at)));
        }
      } else {
        await confirm.focus();
        await page.keyboard.down('Enter');
        await page.waitForTimeout(125);
        await page.keyboard.down('Enter');
      }
    });
    const presses = (await page.evaluate(() => window.inputs)).filter(e => e.type === (input === 'key' ? 'keydown' : 'pointerdown'));
    assert.equal(presses.length, count);
    assert.ok(presses[1].changed, 'the second press must cross the real 409');
    if (input === 'key') assert.ok(presses[1].repeat);
    assert.notEqual(preview.planVersion, initial.planVersion);
    assert.deepEqual(preview.drawings.active.toSorted(), ids.toSorted());
    assert.equal(preview.pendingDrawingTasks.length, 0);
    assert.equal(await original.evaluate(el => el === document.querySelector('[role=dialog]')), true);
    assert.equal(await dialog.locator('details[open]').count(), 0);
    assert.equal(await dialog.locator('[role=alert]').innerText(), txt('The scope changed or permanent deletion needs confirmation. Review the updated list.', '范围已变化或需确认永久删图，请重新核对'));
    assert.equal(await dialog.locator('[role=alert]').evaluate(el => document.activeElement === el), true);
    assert.equal(await confirm.isDisabled(), true);
    await check(count > 2 ? 'continuous-taps' : change + '-' + input + '-cooldown');
    await dialog.locator('.modal-foot .danger:enabled').waitFor();
    if (input === 'key') {
      // Hold Enter through the unlock, including a repeat delivered on the button itself.
      await confirm.focus();
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
    }
    assert.equal(await confirm.textContent(), txt('Forget and permanently delete ' + (parent ? '2 drawings' : '1 drawing'),
      '遗忘并永久删除 ' + ids.length + ' 幅画作'));
    if (input === 'mouse') await check(change + '-review');
    await expand(preview);
    assert.equal(requests.length, before + 2);
    assert.deepEqual(snapshot(), unchanged);
    await submit(root, preview, 200, async () => {
      if (input === 'touch') return tap(...await center());
      if (input === 'mouse') return confirm.click();
      await confirm.press('Enter');
    });
    assert.equal(requests.length, before + 3);
    assert.equal(store.setting('forgetSeq'), unchanged.seq + 1);
    assert.ok(ids.every(id => !gallery.get(id) && filesOf(id).every(file => !existsSync(file))));
    gestures.push({ change, input, count, intervalMs: Math.round(presses[1].time - presses[0].time), preserved: true });
  }

  async function testReceipt(root, id, order) {
    // Reload to align the poll fixture with the actual five-second overview timer.
    await page.reload();
    const before = requests.length;
    const initial = await open(root);
    await expand(initial);
    const original = await dialog.elementHandle();
    const [x, y] = await center();
    const seq = store.setting('forgetSeq');
    if (order === 'poll') await page.waitForTimeout(3400);
    const poll = order === 'poll' && page.waitForResponse(r => r.url() === base + '/api/overview');
    gate = { order, id: root.id, live: Promise.withResolvers(), receipt: Promise.withResolvers() };
    const message = dialog.getByText(txt('Database cleared. File cleanup pending.', '库已清理，文件待清理'), { exact: true });
    await page.evaluate(() => { window.inputs = []; });
    chmodSync(gallery.dir, 0o500);
    const [result] = await Promise.all([
      submit(root, initial, 200, () => page.mouse.dblclick(x, y, { delay: 60 })),
      (async () => {
        if (poll) assert.equal((await (await poll).json()).forgetRevision.forgetSeq, seq + 1);
        if (order !== 'http') {
          await card(root).waitFor({ state: 'detached' });
          await dialog.getByText(txt('Forgetting…', '删除中…'), { exact: true }).waitFor();
          assert.equal(await dialog.locator('.forget-list, .modal-foot .danger').count(), 0);
          if (order === 'sse') await page.waitForFunction(() => window.inputs.some(e => e.type === 'click' && e.backdrop));
          gate.receipt.resolve();
        }
        await message.waitFor();
        assert.ok(gate.snapshot);
        gate.live.resolve();
      })(),
    ]);
    assert.equal(result.fileCleanupPending, true);
    assert.ok(drawingCleanupPending(store.db) && existsSync(filesOf(id)[0]));
    await page.waitForTimeout(200);
    const backdrop = await page.evaluate(() => window.inputs.some(e => e.type === 'click' && e.backdrop));
    if (order !== 'poll') assert.ok(backdrop);
    assert.equal(requests.length, before + 2);
    assert.equal(store.setting('forgetSeq'), seq + 1);
    assert.ok(await original.evaluate(el => el === document.querySelector('[role=dialog]')));
    assert.ok(await message.isVisible());
    assert.equal(await confirm.count(), 0);
    assert.doesNotMatch(await dialog.innerText(), /Retry|Forgot |已删除|重试/);
    await check('cleanup-' + order);
    await close.press('Enter');
    await dialog.waitFor({ state: 'detached' });
    gate = null;
    chmodSync(gallery.dir, 0o700);
    retryDrawingCleanup(store.db);
    assert.equal(drawingCleanupPending(store.db), false);
    assert.ok(filesOf(id).every(file => !existsSync(file)));
    receipts.push({ order, backdrop, pending: true, confirmations: 1 });
  }
  try {
    const note = (title, kind = 'note', count = 1) => {
      const sources = Array.from({ length: count }, () => store.receive({
        key: randomUUID(), kind: 'app:notes:read', at: Date.now(), text: title, payload: {},
      }, true).id);
      return store.writeMemory({ kind, title, content: title, sources, importance: 5 }, false);
    };
    const plain = note(txt('After the rain', '雨后')), mixed = note(txt('Harbor studies', '雾港习作'));
    const tasks = note(txt('Unfinished sketch', '未完成的草稿'));
    const gone = note(txt('Tide chart', '潮汐表'));
    const first = await save(mixed), second = await save(mixed), third = await save(mixed);
    gallery.update(second, { archived: true });
    gallery.delete(third, 1);
    store.setSetting('app:drawing:drawingsUnderWay', {});
    job(mixed, first);
    job(mixed);
    job(tasks);
    const cases = [];
    for (const change of ['zero', 'task', 'edit']) {
      for (const input of ['mouse', 'touch', 'key']) {
        // Long previews keep both versions at the original coordinates, even on desktop.
        const root = note(txt('Blue hour', '蓝调时刻') + ' ' + (cases.length + 1) + '.', 'note', 8);
        const parent = change === 'edit' ? await save(root) : null;
        cases.push({ change, input, root, parent });
      }
    }

    // Chromium cycles click.detail back to 1 on a long series of taps.
    cases.push({ change: 'task', input: 'touch', root: note('Watercolor', 'note', 8), count: 10 });

    assert.ok((await context.request.post(base + '/login', { form: { token } })).ok());
    await page.goto(base + '/#/memories/all');
    const simple = await open(plain);
    assert.equal(simple.hasDrawings, false);
    assert.equal(await dialog.locator('.forget-drawings').count(), 0);
    assert.equal(await confirm.innerText(), txt('Forget all affected', '确认全部删除'));
    await close.focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await confirm.evaluate(el => document.activeElement === el), true);
    await page.keyboard.press('Tab');
    assert.equal(await close.evaluate(el => document.activeElement === el), true);
    await check('plain');
    await submit(plain, simple);

    const grouped = await open(mixed);
    assert.deepEqual(grouped.drawings, { active: [first], archived: [second], deleted: [third], total: 3 });
    assert.ok(grouped.pendingDrawingTasks.includes(first));
    assert.equal(grouped.pendingDrawingTasks.length, 2);
    assert.deepEqual(await dialog.locator('.forget-drawings .row span').allTextContents(),
      txt(['Drawings 3', 'Active 1', 'Archived 1', 'Soft-deleted 1'], ['共 3 幅', '活跃 1', '归档 1', '已软删残留 1']));
    assert.ok((await dialog.innerText()).includes(txt('Also permanently delete the originals and thumbnails of these 3 drawings.', '同时永久删除这 3 幅画作的原图和缩略图')));
    assert.ok((await dialog.innerText()).includes(txt('Also cancel 2 drawing tasks.', '同时取消 2 个绘图任务')));
    assert.equal(await confirm.textContent(), txt('Forget and permanently delete 3 drawings', '遗忘并永久删除 3 幅画作'));
    await check('mixed');
    await expand(grouped);
    await check('full-ids');
    await dialog.locator('.tech-field').first().scrollIntoViewIfNeeded();
    await check('drawing-ids');
    await submit(mixed, grouped);
    for (const id of [first, second, third]) assert.equal(existsSync(join(gallery.dir, id.slice(8) + '.png')), false);

    const taskOnly = await open(tasks);
    assert.equal(taskOnly.drawings.total, 0);
    assert.equal(taskOnly.pendingDrawingTasks.length, 1);
    assert.ok((await dialog.innerText()).includes(txt('Also cancel 1 drawing task.', '同时取消 1 个绘图任务')));
    assert.ok((await dialog.innerText()).includes(txt('Unfinished image files will be removed.', '清理未完成的图片文件')));
    assert.equal(await confirm.textContent(), txt('Forget and cancel 1 drawing task', '遗忘并取消 1 个绘图任务'));
    await check('task-only');
    await submit(tasks, taskOnly);

    for (const item of cases) await testConflict(item);
    await page.reload();
    const stale = await open(gone);
    // A concurrent writer removes the root before the next overview poll.
    const other = new Store(config.database);
    try { other.forget(gone.id); } finally { other.close(); }
    const missing = await submit(gone, stale, 409);
    assert.equal(missing.preview, undefined);
    await page.waitForTimeout(850);
    assert.equal(await confirm.isDisabled(), true);
    assert.match(await dialog.innerText(), txt(/Close and reopen/, /关闭.*重新打开.*核对/));
    await check('missing');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    for (const order of ['http', 'sse', 'poll']) {
      const root = note(txt('Quiet waterfront', '静静的岸边'), 'note', 8);
      await testReceipt(root, await save(root), order);
    }
    const practice = note(txt('Drawing from life', '写生练习'), 'practice');
    await page.goto(base + '/#/persona/development');
    await card(practice).getByRole('button', { name: txt('Provenance', '溯源'), exact: true }).click();
    const fromDetail = await post(practice, () => dialog.locator('.modal-foot .danger').click(), {});
    await dialog.locator('.forget-list').waitFor();
    await check('development');
    await submit(practice, fromDetail);
    await page.getByText(txt('Nothing matches this filter.', '当前筛选下没有内容。'), { exact: true }).waitFor();
    assert.equal(requests.length, 46);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ width, height, lang, browser: browser.version(), requests: requests.length, gestures, receipts, checks, errors, conflicts }));
  } catch (error) {
    console.error({ width, height, lang, requests: requests.length, errors, conflicts, gestures, receipts, text: (await page.locator('body').innerText()).slice(-1200) });
    if (evidence) await page.screenshot({ path: join(evidence, 'failure.png') });
    throw error;
  } finally {
    gate?.live.resolve();
    gate?.receipt.resolve();
    if (gate) chmodSync(gallery.dir, 0o700);
    await context.close();
    app.close();
    server.closeAllConnections();
    server.close();
    control.closeClients();
    await new Promise(resolve => control.close(resolve));
    monitor.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  for (const [width, height] of [[1366, 850], [375, 667], [375, 812]]) {
    for (const lang of ['en', 'zh']) await run(width, height, lang);
  }
} finally { await browser.close(); }

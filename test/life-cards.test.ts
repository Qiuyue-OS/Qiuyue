import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createLocalChatRegistration } from '../packages/local-chat/index.js';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createDrawingRegistration } from '../src/apps/drawing/index.js';
import { createGalleryRegistration } from '../src/apps/gallery/index.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { loadConfig } from '../src/config.js';
import type { EnvironmentEvent } from '../src/domain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { RuntimePresence, weekMs } from '../src/store/runtime-presence.js';
import { ToolRuntime } from '../src/tool-runtime.js';
import { createTools } from '../src/tools.js';
import { LifeReader } from '../src/webui/reader.js';
import { WebUi } from '../src/webui/server.js';
import { deferCleanup } from './cleanup.js';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { DatabaseSync } from 'node:sqlite';
import { SemanticRecall } from '../src/recall.js';
import { createBackup } from '../src/backup.js';
import { embeddingConfig, topics } from './embedding-helpers.js';
import { fixture as brainFixture, event as nextEvent, config as testConfig } from './helpers.js';
import { installStaticPackageApp } from './packaged-apps.js';

const minute = 60_000;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWP4/eMzQcQwqohhEAYBAAyyoXAZ6dyqAAAAAElFTkSuQmCC', 'base64');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'life-cards-'));
  const file = join(dir, 'life.sqlite');
  const store = new Store(file, true);
  const gallery = new DrawingLibrary(store.db, join(dir, 'drawings'));
  const reader = new LifeReader(file, { timeZone: 'America/New_York' });
  deferCleanup(t, () => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const source = store.receive({ key: 'wake', kind: 'wake', at: Date.now(), text: 'private wake', payload: { wakeKind: 'life', freeTime: true } }, true)!;
  const note = (title: string, content: string, evidence = source.id) =>
    store.writeMemory({ title, content, kind: 'note', sources: [evidence], importance: 5 }, false);
  return { dir, file, store, reader, gallery, source, note };
}

async function webFixture(t: TestContext) {
  const f = fixture(t);
  const { dir, file, store, gallery } = f;
  const config = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  installStaticPackageApp(join(dir, 'apps'), 'local-chat');
  writeFileSync(config, JSON.stringify({ ...raw, database: file, identity: { name: 'River' }, apps: {
    local_main: { app: 'local-chat', accountId: 'desk' },
    drawing: { app: 'drawing', enabled: true, settings: { dir: gallery.dir, model: 'test', baseUrl: 'http://127.0.0.1:1' } },
    gallery: true,
  } }));
  writeFileSync(join(dir, 'persona.md'), 'Watercolours.');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { KEY: 'hidden-value' }, changes: [] }));
  store.bindPlatformAccount('old', { platform: 'chat', accountId: 'old-account' });
  const ui = new WebUi(config, 'cards-test-token', WebUi.paths(config));
  const server = await ui.listen('127.0.0.1', 0);
  deferCleanup(t, () => { ui.close(); server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = (path: string) => fetch(origin + path, { headers: { Authorization: 'Bearer cards-test-token' } });
  const diary = (id: string) => request('/api/life/share-card?kind=diary&id=' + encodeURIComponent(id));
  const since = Date.now() - minute;
  const cards = async () => {
    const week = await request('/api/life/share-card?kind=week');
    const away = await request('/api/life/away-summary?since=' + since);
    assert.equal(week.status, 200);
    assert.equal(away.status, 200);
    return { week: await week.json(), away: await away.json() };
  };
  return { ...f, config: loadConfig(config), origin, request, diary, cards };
}

test('away summaries and share cards use independent persisted work and hide chats, credentials, paths and account IDs', async t => {
  const { store, gallery, source, note, origin, request } = await webFixture(t);
  const oldId = await fetch(origin + '/api/persona/export-card-png', {
    method: 'POST', headers: { Authorization: 'Bearer cards-test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ creatorNotes: 'old-account' }),
  });
  assert.equal(oldId.status, 400);
  assert.doesNotMatch(await oldId.text(), /old-account/);
  const get = async (path: string) => {
    const response = await request('/api/life/' + path);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    assert.doesNotMatch(JSON.stringify(value), /private|chat-marker|old-account|secret-marker|hidden-value|cards-test-token|99887766|\/home\/|invented|archived|gone-page|unpublished/i);
    return value;
  };
  const since = Date.now() - 2 * minute;
  const privateMessage = store.receive({
    kind: 'message', key: 'chat', at: Date.now(), text: 'chat-marker', payload: {},
    source: { platform: 'chat', instance: 'old', accountId: 'old-account', conversation: 'chat:old-account:private:99887766',
      conversationType: 'private', own: false, actor: 'chat:user:99887766', messageId: 'a', addressed: true, attention: 'normal' },
  })!;
  const privateNote = note('private title', 'chat-marker', privateMessage.id);
  note('private secondhand', 'chat-marker', privateNote.id);
  const old = store.receive({ key: 'old', kind: 'wake', at: since - 1, text: '', payload: {} })!;
  const forgotten = note('gone-page', 'gone-page', old.id);
  legacyV04(store).forget(forgotten.id);
  store.writeMemory({ kind: 'note', title: 'invented', content: 'invented', importance: 4, fictional: true, sources: [] }, true);
  store.updatePursuit({ title: 'private', progress: 'chat-marker', fictional: false }, [privateMessage.id], false);
  store.updatePursuit({ title: 'invented', progress: 'invented', fictional: true }, [], true);
  const work = async (title: string, refs = false) => {
    const id = 'drawing:' + crypto.randomUUID();
    await gallery.save(id, png, 'png', { createdAt: Date.now(), model: 'fixture', prompt: 'private prompt', sources: gallery.sources([source.id]),
      references: refs ? [{ eventId: privateMessage.id, index: 0 }] : [] });
    gallery.update(id, { title, note: 'private drawing note', archived: title === 'archived' });
    return id;
  };
  await work('archived');
  await work('private photo', true);
  const thought = { generation: store.settings().generation, lifeOnly: false, sources: new Set<string>(), triggers: new Set<string>() };
  const tools = new ToolRuntime(testConfig(), store, () => thought);
  const pageData = { offset: 0, totalChars: 12, title: 'private research', text: 'private body', url: 'https://private.test' };
  tools.record('app:web-reader:reading', pageData);
  const empty = await get('away-summary?since=' + since);
  assert.equal(empty.hasHighlights, false);
  assert.deepEqual(empty.highlights, []);
  assert.equal((await request('/api/life/share-card?kind=diary&id=' + privateNote.id)).status, 404);
  assert.equal((await request('/api/life/share-card?kind=diary&id=' + forgotten.id)).status, 404);
  const id = await work('Gold hidden-value');
  const art = store.receive({ key: 'paint', kind: 'drawing', text: 'private prompt', payload: { drawingId: id, origin: 'self' }, at: Date.now() })!;
  const diary = note('Dusk old-account', 'Amber light\nhidden-value\ncards-test-token\napi_key=secret-marker\nchat:user:99887766\n/home/pat/notes', art.id);
  const pursuit = store.updatePursuit({ title: 'Watercolour', progress: 'Sketched a tree', fictional: false }, [source.id], false);
  const reflection = store.writeMemory({ kind: 'understanding', title: 'Patience', content: 'Layer dry colours', importance: 8, sources: [source.id] }, false);
  thought.lifeOnly = true;
  const reading = tools.record('app:web-reader:reading', { ...pageData, title: 'Pigments' });
  tools.record('app:web-reader:reading', { ...pageData, offset: 4 });
  const away = await get('away-summary?since=' + since);
  assert.equal(away.hasHighlights, true);
  assert.equal(away.awayMs, away.now - since);
  assert.deepEqual(new Set(away.highlights.map((item: { id: string }) => item.id)), new Set([diary.id, id, pursuit.id, reflection.id, reading.sourceId]));
  const url = '/api/gallery/' + encodeURIComponent(id) + '/image?thumbnail=only';
  assert.equal(away.highlights.find((item: { kind: string }) => item.kind === 'drawing').url, url);
  assert.equal((await request(url)).status, 200);
  const page = await get('share-card?kind=diary&id=' + encodeURIComponent(diary.id));
  assert.equal(page.name, 'River');
  assert.match(page.title, /Dusk/);
  assert.match(page.body, /Amber light/);
  assert.equal(page.drawingUrl, url);
  const week = await get('share-card?kind=week');
  assert.equal(week.diaryCount, 1);
  assert.equal(week.drawingCount, 1);
  assert.deepEqual(week.themes, ['Watercolour']);
  assert.match(week.featuredDiaries[0].excerpt, /Amber light/);
  assert.deepEqual(week.drawingUrls, [url]);
  const thumbnail = join(gallery.dir, 'thumbnails', id.slice('drawing:'.length) + '.webp');
  writeFileSync(thumbnail, '');
  assert.equal((await get('share-card?kind=week')).drawingCount, 0);
  assert.equal((await get('share-card?kind=diary&id=' + diary.id)).drawingUrl, null);
  rmSync(thumbnail);
  assert.equal((await request(url)).status, 404);
  assert.deepEqual((await get('share-card?kind=week')).drawingUrls, []);
  assert.equal((await request('/api/life/away-summary?since=invalid')).status, 400);
  assert.equal((await request('/api/life/share-card?kind=diary')).status, 400);
  assert.equal((await request('/api/life/share-card?kind=chat')).status, 400);
});

async function drawingFixture(t: TestContext) {
  const f = await webFixture(t);
  const { config, gallery, store } = f;
  const host = new AppHost();
  const thought = { generation: store.settings().generation, lifeOnly: false, sources: new Set<string>(), triggers: new Set<string>() };
  const registry = new AppRegistry({ builtins: [
    createLocalChatRegistration(),
    createDrawingRegistration({ store, painter: { model: 'test', paint: async () => png } }),
    createGalleryRegistration({ store, defaultDir: gallery.dir, isDrawingEnabled: () => true }),
  ] });
  const manager = new AppManager({ store, host, config, registry });
  await manager.start();
  deferCleanup(t, () => manager.stop());
  const tools = createTools(config, store, () => thought, undefined, host);
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.current().find(entry => entry.name === name)!;
    const result = await tool.execute(crypto.randomUUID(), args);
    const block = result.content[0]!;
    assert.equal(block.type, 'text');
    return JSON.parse(block.text);
  };
  const observe = (event: EnvironmentEvent) => {
    thought.triggers = new Set([event.id]);
    thought.sources = new Set([event.id]);
    thought.lifeOnly = event.kind === 'wake' && event.payload.wakeKind === 'life';
  };
  const claim = (kind: string) => {
    const batch = store.claim(20)!;
    assert.deepEqual(batch.events.map(e => e.kind), [kind]);
    store.acknowledge(batch.batchId);
    const event = batch.events[0]!;
    observe(event);
    return event;
  };
  const draw = async (prompt: string, images?: ({ drawingId: string } | { event: string; index: number })[]) => {
    const triggers = [...thought.triggers];
    const { drawingId } = await call('imagen', { prompt, ...(images ? { images } : {}) });
    await host.installed().find(app => app.instanceId === 'drawing')!.idle();
    const event = claim('app:drawing:drawing');
    const data = event.payload.data as { drawingId: string; sources: string[] };
    assert.equal(data.drawingId, drawingId);
    assert.deepEqual(data.sources, [...new Set([...triggers, ...(images ?? []).flatMap(image => 'event' in image ? [image.event] : [])])]);
    assert.ok(gallery.available(gallery.get(drawingId)!, true));
    return { event, drawingId };
  };
  const remember = async (title: string) => {
    const { id } = await call('remember', { title, kind: 'note', content: title });
    assert.deepEqual(new Set(store.memory(id)!.sources), thought.triggers);
    return id as string;
  };
  return { ...f, host, thought, observe, call, claim, draw, remember };
}

async function expectExcluded(f: Awaited<ReturnType<typeof webFixture>>, ids: string[]) {
  for (const id of ids) assert.equal((await f.diary(id)).status, 404, id);
  const { week, away } = await f.cards();
  assert.equal(week.diaryCount, 0);
  assert.equal(week.drawingCount, 0);
  assert.deepEqual(week.themes, []);
  assert.deepEqual(week.featuredDiaries, []);
  assert.deepEqual(week.drawingUrls, []);
  assert.equal(away.hasHighlights, false);
  assert.deepEqual(away.highlights, []);
  assert.doesNotMatch(JSON.stringify({ week, away }), /雾港 H7/);
}

test('explicit forget removes separate drawing batches, notes, pursuits and edits through restart and backup', async t => {
  const f = await drawingFixture(t);
  const { host, claim, draw, remember, call, store, source } = f;
  const marker = '雾港 H7';
  host.manage('local_main', 'send', { text: '请画一盏蓝灯，写上「' + marker + '」。' });
  const message = claim('message');
  const first = await draw(message.text);
  const diary = await remember(marker);
  const mixed = store.writeMemory({ kind: 'note', title: marker, content: marker, importance: 5, sources: [source.id, first.event.id] }, false);
  await call('update_pursuit', { title: marker, progress: 'blue', fictional: false });
  const second = await draw('A second lamp');
  const followUp = await remember('Lamp series');
  const ids = [diary, mixed.id, followUp];
  await expectExcluded(f, ids);
  f.observe(source);
  const edit = await draw('Edit lamp', [{ drawingId: first.drawingId }]);
  ids.push(await remember('Edited lamp'));
  const vector = new Float32Array([1, 0, 0, 0, 0]);
  store.saveMemoryVectors(diary, 'topics', [{ line: marker, vector }]);
  store.noteRecalled('deliberate', [{ id: diary }]);
  store.markRevisited([diary]);
  f.gallery.saveVector(f.gallery.get(first.drawingId)!, 'topics', vector);
  store.log('recall_error', { memoryId: diary, message: marker });
  const fts = 'SELECT id FROM memories_fts WHERE memories_fts MATCH ?';
  assert.ok(store.db.prepare(fts).get('"' + marker + '"'));
  const preview = legacyV04(store).forgetPreview(message.id);
  assert.equal(preview.drawings.total, 3);
  assert.throws(() => legacyV04(store).forget(message.id), /preview/);
  assert.deepEqual(legacyV04(store).forget(message.id, { planVersion: preview.planVersion, deleteDrawings: true }), preview.affectedIds);
  assert.equal(store.event(message.id), undefined);
  for (const id of ids) assert.equal(store.memory(id), undefined);
  for (const work of [first, second, edit]) {
    assert.equal(store.event(work.event.id), undefined);
    assert.equal(f.gallery.get(work.drawingId), undefined);
    assert.equal((await f.request('/api/gallery/' + encodeURIComponent(work.drawingId) + '/image')).status, 404);
  }
  assert.ok(store.event(source.id));
  assert.deepEqual(store.pursuits(), []);
  assert.throws(() => f.note('Later note', marker, first.event.id), /deleted/);
  await expectExcluded(f, ids);
  const clean = (db: DatabaseSync) => {
    for (const table of ['events', 'memories', 'memories_fts', 'memory_vectors', 'memory_recalls', 'memory_revisits',
      'gallery_drawings', 'gallery_vectors', 'trace', 'context_records', 'working_context', 'settings', 'pursuits', 'actions']) {
      const rows = db.prepare('SELECT * FROM ' + table).all();
      assert.ok(!JSON.stringify(rows).includes(marker), table);
      if (!['events', 'settings', 'trace'].includes(table)) assert.equal(rows.length, 0, table);
    }
    assert.equal(db.prepare(fts).get('"' + marker + '"'), undefined);
  };
  clean(store.db);
  const backup = createBackup(join(f.dir, 'config.json'), f.config, join(f.dir, 'test-backup'), undefined, store);
  const copy = new DatabaseSync(join(backup.backupDir, 'life.sqlite'), { readOnly: true });
  try { clean(copy); } finally { copy.close(); }
  const reopened = new Store(f.file, true);
  const recall = new SemanticRecall(embeddingConfig(), reopened, topics());
  try {
    clean(reopened.db);
    assert.deepEqual(reopened.search(marker, 10, [], true), []);
    assert.equal(f.reader.memory(diary), undefined);
    recall.start();
    assert.deepEqual(await recall.search(marker, 10, [], true), []);
    const brain = brainFixture(undefined, reopened);
    nextEvent(reopened, 'What is new?');
    let checked = false;
    brain.faux.setResponses([context => {
      assert.ok(!JSON.stringify(context.messages).includes(marker));
      checked = true;
      return fauxAssistantMessage('Quiet');
    }]);
    await brain.brain.run(reopened.claim(10)!);
    assert.ok(checked);
  } finally { await recall.stop(); reopened.close(); }
});

test('the full drawing receipt can veto a gallery entry whose 20 saved sources omit the chat trigger', async t => {
  const f = await drawingFixture(t);
  f.host.manage('local_main', 'send', { text: '雾港 H7' });
  const message = f.claim('message');
  const wakes = Array.from({ length: 20 }, (_, i) => f.store.receive({
    key: 'free-' + i, kind: 'wake', text: '', at: Date.now(), payload: { wakeKind: 'life', freeTime: true },
  }, true)!.id);
  f.thought.triggers = new Set([...wakes, message.id]);
  const { drawingId } = await f.draw('Lamp');
  assert.deepEqual(f.gallery.get(drawingId)!.sources.map(source => source.id), wakes);
  const id = await f.remember('Lamp');
  await expectExcluded(f, [id]);
  assert.deepEqual(f.gallery.get(drawingId)!.sourceIds, [...wakes, message.id]);
  f.store.db.prepare('DELETE FROM events WHERE id=?').run(f.store.memory(id)!.sources[0]!);
  await expectExcluded(f, [id]);
  const { planVersion } = legacyV04(f.store).forgetPreview(message.id);
  legacyV04(f.store).forget(message.id, { planVersion, deleteDrawings: true });
  assert.equal(f.gallery.get(drawingId), undefined);
  for (const wake of wakes) assert.ok(f.store.event(wake));
  await expectExcluded(f, [id]);
});

test('a chat commitment or chat-sourced life plan cannot make a drawing or journal independent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await drawingFixture(t);
  const { host, claim, call, draw, remember, store } = f;
  host.manage('local_main', 'send', { text: 'Draw a blue light later' });
  const message = claim('message');
  const ids: string[] = [];
  for (const kind of ['commitment', 'life']) {
    f.observe(message);
    const plan = await call('schedule_activity', { kind, title: 'Lamp', at: new Date(Date.now() + 2 * minute).toISOString() });
    t.mock.timers.tick(2 * minute);
    store.enqueueDue();
    const wake = claim('wake');
    assert.equal(wake.payload.wakeId, plan.id);
    ids.push(await remember('Due'));
    await draw('A light');
    ids.push(await remember('Painted'));
  }
  await expectExcluded(f, ids);
});

test('real opening, free-time and scheduled life wakes support independent work without featuring the plans', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-30T02:00:00Z') });
  const f = await drawingFixture(t);
  const { store, config, thought, call, draw, remember, claim, observe, diary, cards } = f;
  config.limits.debounceMs = 0;
  config.limits.tickMs = 60_000;
  const wakes: EnvironmentEvent[] = [];
  const runtime = new LifeRuntime(config, store, {
    streaming: true, thought,
    run: async batch => { wakes.push(...batch.events); store.acknowledge(batch.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {},
    abort() {}, cancelCompaction: () => false, cancelThought() {},
  });
  try {
    runtime.start();
    await runtime.idle();
    assert.match(String(wakes[0]?.payload.wakeId), /^w:/);
    await expectExcluded(f, []);
    observe(wakes[0]!);
    await call('remember', { kind: 'understanding', title: 'Light', content: 'Study the edges', importance: 8 });
    t.mock.timers.tick(2 * 60 * minute);
    await runtime.tick();
    await runtime.idle();
    assert.equal(wakes[1]?.payload.freeTime, true);
  } finally { await runtime.stop(); }
  observe(wakes[1]!);
  const free = await remember('Shoreline');
  const plan = await call('schedule_activity', { kind: 'life', title: 'Study dawn', at: new Date(Date.now() + 2 * minute).toISOString() });
  t.mock.timers.tick(2 * minute);
  store.enqueueDue();
  const scheduled = claim('wake');
  assert.equal(scheduled.payload.wakeId, plan.id);
  await call('update_pursuit', { title: 'Watercolour', progress: 'First wash', fictional: false });
  const { drawingId } = await draw('Dawn');
  thought.triggers.add(scheduled.id);
  const dawn = await remember('Painted dawn');
  store.finishWake(plan.id, 'done');
  const first = await diary(free), second = await diary(dawn);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await first.json()).drawingUrl, null);
  const url = '/api/gallery/' + encodeURIComponent(drawingId) + '/image?thumbnail=only';
  assert.equal((await second.json()).drawingUrl, url);
  const { week, away } = await cards();
  assert.equal(week.diaryCount, 2);
  assert.equal(week.drawingCount, 1);
  assert.deepEqual(week.themes, ['Watercolour']);
  assert.deepEqual(week.drawingUrls, [url]);
  assert.deepEqual(away.highlights.map((h: { kind: string }) => h.kind).sort(), ['diary', 'diary', 'drawing', 'pursuit', 'reflection']);
  store.db.prepare('DELETE FROM wakes WHERE id=?').run(plan.id);
  assert.equal((await diary(dawn)).status, 404);
  const remaining = await cards();
  assert.equal(remaining.week.diaryCount, 1);
  assert.deepEqual(remaining.week.themes, []);
  assert.equal(remaining.week.drawingCount, 0);
});

test('unverified reading, mixed embedded evidence, cycles and missing sources stay out of cards', async t => {
  const f = await drawingFixture(t);
  const { store, gallery, source, note, thought } = f;
  f.host.manage('local_main', 'send', { text: 'Please read this article.' });
  f.claim('message');
  const tools = new ToolRuntime(f.config, store, () => thought);
  const page = { title: 'Study of blue', offset: 0, totalChars: 12, text: 'article body' };
  const read = () => tools.record('app:web-reader:reading', page).sourceId;
  const social = read();
  assert.equal(store.event(social)!.payload.lifeOnly, undefined);
  const rejected = note('Requested page', 'Requested', social);
  store.updatePursuit({ title: 'Requested', progress: 'Started', fictional: false }, [social], false);
  store.updatePursuit({ title: 'Unverified', progress: 'Started', fictional: false }, [], false);
  const mixed = store.receive({ key: 'derived', kind: 'app:feed:item', text: '', at: Date.now(),
    payload: { data: { sources: [source.id, { eventId: social }] } } }, true)!;
  const embedded = note('Mixed', 'Mixed', mixed.id);
  const loop = store.receive({ key: 'loop', kind: 'wake', text: '', at: Date.now(), payload: { wakeKind: 'life', freeTime: true } }, true)!;
  const cycle = note('Cycle', 'Cycle', loop.id);
  store.linkEventSources(loop.id, [cycle.id]);
  f.observe(source);
  const derived = read();
  store.linkEventDerivations(derived, [social]);
  for (const sources of [[], [{ id: 'e:missing' }], [{ id: mixed.id }]]) {
    await gallery.save('drawing:' + crypto.randomUUID(), png, 'png', { createdAt: Date.now(), model: 'fixture', prompt: 'blue', sources });
  }
  await expectExcluded(f, [rejected.id, embedded.id, cycle.id]);
  const autonomous = read();
  const independent = note('Pigments', 'Indigo', autonomous);
  // More rejected records than either projection's limit must not crowd out
  // the earlier independent note or inflate the week count.
  for (let i = 0; i < 7; i++) note('Chat reading ' + i, 'Requested', social);
  assert.equal((await f.diary(independent.id)).status, 200);
  const { week, away } = await f.cards();
  assert.equal(week.diaryCount, 1);
  assert.deepEqual(away.highlights.map((h: { id: string }) => h.id).sort(), [independent.id, autonomous].sort());
});

test('week includes seven civil days across a DST change and away uses an open lower bound and closed upper bound', t => {
  const start = Date.parse('2026-03-05T05:00:00Z');
  const now = Date.parse('2026-03-12T03:59:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start - 1 });
  const { note, reader } = fixture(t);
  note('Old', 'Old');
  t.mock.timers.tick(1);
  note('First', 'First');
  t.mock.timers.tick(now - start);
  note('Recent', 'Recent');
  t.mock.timers.tick(1);
  note('Future', 'Future');
  const week = reader.lifeCard({ kind: 'week' }, [], now);
  assert.ok(week && 'kind' in week && week.kind === 'week');
  assert.equal(week.startDate, '2026-03-05');
  assert.equal(week.endDate, '2026-03-11');
  assert.deepEqual(week.featuredDiaries.map(d => d.title), ['Recent', 'First']);
  const away = reader.lifeCard({ kind: 'away', since: start }, [], now);
  assert.ok(away?.highlights);
  assert.deepEqual(away.highlights.map(h => h.title), ['Recent']);
  for (let i = 0; i < 8; i++) note('Note ' + i, 'Details');
  const capped = reader.lifeCard({ kind: 'away', since: 0 }, [], now + 1);
  assert.ok(capped && 'highlights' in capped);
  assert.equal(capped.awayMs, weekMs);
  assert.equal(capped.highlights.length, 6);
  const future = reader.lifeCard({ kind: 'away', since: now + 20 }, [], now);
  assert.ok(future && 'highlights' in future);
  assert.equal(future.awayMs, 0);
  assert.equal(future.hasHighlights, false);
});

test('a quiet active runtime is online, while pauses, suspend and shutdown leave measured gaps', t => {
  const { reader, store } = fixture(t);
  const start = Date.now();
  const presence = new RuntimePresence();
  const read = (at: number) => {
    const card = reader.lifeCard({ kind: 'away', since: start }, [], start + at * minute);
    assert.ok(card && 'highlights' in card);
    assert.equal(card.hasHighlights, false);
    return card.downtimeNote;
  };
  assert.deepEqual(read(60), { pausedOrOffline: true, offlineApproxMs: 60 * minute });
  for (let i = 0; i <= 30; i += 5) presence.observe(store, start + i * minute, true);
  assert.equal(read(30), null);
  presence.observe(store, start + 32 * minute, false);
  presence.observe(store, start + 95 * minute, true);
  presence.observe(store, start + 100 * minute, true);
  assert.deepEqual(read(100), { pausedOrOffline: true, offlineApproxMs: 63 * minute });
  presence.observe(store, start + 180 * minute, true);
  assert.deepEqual(read(180), { pausedOrOffline: true, offlineApproxMs: 143 * minute });
});

test('four new drawings retain parent identity after the first receipt expires, including an event edit', async t => {
  const f = await drawingFixture(t);
  const { store, host, draw, remember, source, observe, gallery, reader } = f;
  const marker = '雾港 H7';
  host.manage('local_main', 'send', { text: marker });
  const root = f.claim('message');
  const direct = await remember(marker);
  const first = await draw(marker);
  const triggered = await draw('triggered');
  const diaries = [direct, await remember(marker)];
  observe(source);
  const independent = await remember('unrelated');
  const byEvent = await draw('by event', [{ event: first.event.id, index: 0 }]);
  diaries.push(await remember(marker));
  observe(source);
  const byId = await draw('by id', [{ drawingId: first.drawingId }]);
  diaries.push(await remember(marker));
  const works = [first, triggered, byEvent, byId].map(work => work.drawingId);
  assert.equal(legacyV04(store).forgetPreview(root.id).drawings.total, 4);
  store.retain(90, Date.now() + 91 * 86_400_000);
  assert.equal(store.event(first.event.id), undefined);
  assert.ok(store.event(root.id));
  for (const id of works) assert.ok(gallery.image(id));
  const plan = legacyV04(store).forgetPreview(root.id);
  assert.deepEqual(new Set(plan.drawings.active), new Set(works));
  legacyV04(store).forget(root.id, { planVersion: plan.planVersion, deleteDrawings: true });
  for (const id of works) {
    assert.equal(gallery.get(id), undefined);
    assert.equal((await f.request('/api/gallery/' + encodeURIComponent(id) + '/image')).status, 404);
  }
  for (const id of diaries) assert.equal(store.memory(id), undefined);
  assert.ok(store.memory(independent) && store.event(source.id));
  assert.equal(store.db.prepare('SELECT id FROM memories_fts WHERE memories_fts MATCH ?').get('"' + marker + '"'), undefined);
  assert.ok(!JSON.stringify([reader.chronicle(), reader.exportChronicle({ format: 'markdown' }), reader.exportChronicle({ format: 'html' })]).includes(marker));
});

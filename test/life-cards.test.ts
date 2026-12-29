import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { Store } from '../src/store.js';
import { RuntimePresence, weekMs } from '../src/store/runtime-presence.js';
import { ToolRuntime } from '../src/tool-runtime.js';
import { config as testConfig } from './helpers.js';
import { LifeReader } from '../src/webui/reader.js';
import { WebUi } from '../src/webui/server.js';

const minute = 60_000;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWP4/eMzQcQwqohhEAYBAAyyoXAZ6dyqAAAAAElFTkSuQmCC', 'base64');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'life-cards-'));
  const file = join(dir, 'life.sqlite');
  const store = new Store(file, true);
  const gallery = new DrawingLibrary(store.db, join(dir, 'drawings'));
  const reader = new LifeReader(file, { timeZone: 'America/New_York' });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const source = store.receive({ key: 'wake', kind: 'wake', at: Date.now(), text: 'private wake', payload: { wakeKind: 'life' } })!;
  const note = (title: string, content: string, evidence = source.id) =>
    store.writeMemory({ title, content, kind: 'note', sources: [evidence], importance: 5 }, false);
  return { dir, file, store, reader, gallery, source, note };
}

test('away summaries and share cards use independent persisted work and hide chats, credentials, paths and account IDs', async t => {
  const { dir, file, store, gallery, source, note } = fixture(t);
  const config = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(config, JSON.stringify({ ...raw, database: file, identity: { name: 'River' }, apps: {} }));
  writeFileSync(join(dir, 'persona.md'), 'Watercolours.');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { KEY: 'hidden-value' }, changes: [] }));
  store.bindPlatformAccount('old', { platform: 'chat', accountId: 'old-account' });
  const ui = new WebUi(config, 'cards-test-token', WebUi.paths(config));
  const server = await ui.listen('127.0.0.1', 0);
  t.after(() => { ui.close(); server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const oldId = await fetch(origin + '/api/persona/export-card-png', {
    method: 'POST', headers: { Authorization: 'Bearer cards-test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ creatorNotes: 'old-account' }),
  });
  assert.equal(oldId.status, 400);
  assert.doesNotMatch(await oldId.text(), /old-account/);
  const request = (path: string) => fetch(origin + path, { headers: { Authorization: 'Bearer cards-test-token' } });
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
  store.forget(forgotten.id);
  store.writeMemory({ kind: 'note', title: 'invented', content: 'invented', importance: 4, fictional: true, sources: [] }, true);
  store.updatePursuit({ title: 'private', progress: 'chat-marker', fictional: false }, [privateMessage.id], false);
  store.updatePursuit({ title: 'invented', progress: 'invented', fictional: true }, [], true);
  const work = async (title: string, refs = false) => {
    const id = 'drawing:' + crypto.randomUUID();
    await gallery.save(id, png, 'png', { createdAt: Date.now(), model: 'fixture', prompt: 'private prompt', sources: [],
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
  rmSync(join(gallery.dir, 'thumbnails', id.slice('drawing:'.length) + '.webp'));
  assert.equal((await request(url)).status, 404);
  assert.deepEqual((await get('share-card?kind=week')).drawingUrls, []);
  assert.equal((await request('/api/life/away-summary?since=invalid')).status, 400);
  assert.equal((await request('/api/life/share-card?kind=diary')).status, 400);
  assert.equal((await request('/api/life/share-card?kind=chat')).status, 400);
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

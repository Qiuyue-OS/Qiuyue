import { legacyV04 } from './legacy-v04/store.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { createBackup, restoreBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { OPENING_LIFE_WAKES } from '../src/domain.js';
import { Store } from '../src/store.js';
import { inspectChronicleMedia } from '../src/webui/chronicle-media.js';
import { html } from '../src/webui/public/lib.js';
import { ChroniclePage } from '../src/webui/public/pages/chronicle.js';
import { LifeReader } from '../src/webui/reader.js';
import { deferCleanup } from './cleanup.js';
import { deferred } from './helpers.js';
import { startTestWebUi, TestWebUi } from './webui-server.js';

const day = '2026-07-02';
const timeZone = 'Asia/Shanghai';
const midnight = Date.parse(day + 'T00:00:00+08:00');
const halfPast = midnight + 30 * 60_000;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAJCAIAAACJ2loDAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWOQ2rOaIGIYVcRATBAAAG2Gom0NCguDAAAAAElFTkSuQmCC', 'base64');
const chat = 'chat:987654321:group:1122334455';
const actor = 'chat:user:2244668800';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'life-chronicle-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'life.sqlite');
  const store = new Store(database, true, timeZone);
  deferCleanup(t, () => { if (store.db.isOpen) store.close(); });
  const reader = new LifeReader(database, { identity: { name: 'Luna' }, uiLanguage: 'zh', timeZone });
  const library = new DrawingLibrary(store.db, join(dir, 'art'));
  const message = (at: number, text = 'A private message', own = false, conversation = chat) => store.receive({
    key: randomUUID(), kind: 'message', at, text, payload: {},
    source: { platform: 'chat', accountId: '987654321', instance: 'chat_main', conversation, conversationType: 'group',
      conversationName: 'Private Circle', actor, actorName: 'Reader One', messageId: randomUUID(), own, addressed: false, attention: 'normal' },
  }, true)!;
  const drawing = async (at: number) => {
    const id = `drawing:${randomUUID()}`;
    await library.save(id, png, 'png', { prompt: 'Private prompt', model: 'test', createdAt: at, sources: [] });
    return library.update(id, { title: 'Evening light', description: 'Clouds over the river', tags: ['sky'], archived: true });
  };
  return { dir, database, store, reader, library, message, drawing };
}

function mountChronicle(t: TestContext, request: (url: string, options: RequestInit) => Response | Promise<Response>, manualFrames = false) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const mount = document.querySelector('main')!;
  const root = document.body;
  const frames = new Map<number, () => void>();
  let id = 0;
  const globals = { document, window, addEventListener() {}, removeEventListener() {}, ...manualFrames && {
    requestAnimationFrame(callback: () => void) { frames.set(++id, callback); return id; },
    cancelAnimationFrame(frame: number) { frames.delete(frame); },
  } };
  const frame = async () => {
    const pending = [...frames.values()];
    frames.clear();
    await act(() => pending.forEach(callback => callback()));
    await act(() => setImmediate());
  };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  t.mock.method(globalThis, 'fetch', request);
  deferCleanup(t, () => {
    render(null, mount);
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const show = async (live: unknown = {}, overview: unknown = {}, subtab = day) => {
    await act(() => { render(html`<${ChroniclePage} subtab=${subtab} live=${live} overview=${overview} />`, mount); });
    await act(() => setImmediate());
    // The index only starts after the report commits.
    await act(() => setImmediate());
  };
  const click = async (selector: string) => {
    const button = root.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    await act(() => { button.click(); });
    await act(() => setImmediate());
  };
  return { root, mount, window, show, click, frame, frames };
}

test('legacy fiction and flagged episodes share one experience filter without turning new episodes into diary entries', t => {
  const { store, reader } = fixture(t);
  const input = { kind: 'experience' as const, title: 'Cloud', content: 'x'.repeat(700), importance: 5, sources: [], fictional: true };
  const old = store.writeMemory(input, true);
  store.db.prepare("UPDATE memories SET kind='fiction', fictional=0 WHERE id=?").run(old.id);
  const episode = store.writeMemory({ ...input, title: 'Mountain' }, true);
  const note = store.writeMemory({ ...input, kind: 'note', title: 'Reflection' }, true);
  assert.equal(store.memory(old.id)?.fictional, true);
  assert.equal(reader.memory(old.id)?.memory.kind, 'experience');
  assert.equal(reader.memory(old.id)?.memory.content, input.content);
  assert.deepEqual(reader.counts(), { experience: 2, note: 1 });
  const episodes = reader.memories({ kind: 'experience', fictional: 'fiction' });
  assert.deepEqual(episodes.items.map(item => item.id), [episode.id, old.id]);
  assert.deepEqual(episodes.countsByKind, reader.counts());
  assert.equal(reader.memories({ fictional: 'real' }).total, 0);
  assert.equal(reader.memories({ kind: 'fiction' }).total, 2);
  assert.deepEqual(reader.diary().items.map(item => item.id), [note.id]);
  assert.equal(store.revisitPending(600), false);
  assert.deepEqual(store.revisitDue(2, 600, Date.now() + 172_800_000), []);
  assert.throws(() => store.writeMemory({ ...input, fictional: false, sources: [old.id] }, false), /Fictional daily life is disabled/);
  assert.equal(store.db.prepare('SELECT kind FROM memories WHERE id=?').get(old.id)?.kind, 'fiction');
});

test('memory details classify old and new fictional sources alike', t => {
  const { store, reader } = fixture(t);
  const input = { kind: 'experience' as const, title: 'Hill', content: 'Walking', importance: 5, sources: [], fictional: true };
  const old = store.writeMemory(input, true);
  store.db.prepare("UPDATE memories SET kind='fiction', fictional=0 WHERE id=?").run(old.id);
  const newer = store.writeMemory({ ...input, title: 'Beach' }, true);
  const note = store.writeMemory({ ...input, kind: 'note', fictional: false, sources: [old.id, newer.id] }, true);
  const detail = reader.memory(note.id)!;
  assert.equal(detail.sources.length, 2);
  for (const row of detail.sources) {
    assert.equal(row.kind, 'experience');
    assert.ok('fictional' in row && row.fictional);
  }
  assert.equal(reader.memory(old.id)!.dependents[0]!.fictional, true);
});

test('the Shanghai calendar includes midnight through the last millisecond, counts cards and respects fiction filters', async t => {
  const { reader, store, message, drawing } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const yesterday = message(midnight - 1);
  message(midnight);
  const event = message(halfPast);
  const wake = store.receive({ key: 'free', kind: 'wake', text: 'Time to explore', at: halfPast, payload: { wakeKind: 'life', freeTime: true } })!;
  store.setActivity('Listening to rain', [wake.id]);
  store.receive({ key: 'commitment', kind: 'wake', text: 'Other plan', at: halfPast, payload: { wakeKind: 'commitment' } });
  store.receive({ key: 'online', kind: 'app:feed:reading', source: event.source!, text: 'private JSON', at: halfPast, payload: { result: {
    item: { title: 'A look at the sky', url: 'https://example.test/read?q=ok' }, content: 'Private article body' } } });
  store.receive({ key: 'workspace', kind: 'app:workspace:read', text: 'private JSON', at: halfPast,
    payload: { result: { path: 'notes/rain.md', text: 'Private workspace contents' } } });
  store.receive({ key: 'unsafe', kind: 'app:bird:post', text: 'post', at: midnight + 86_400_000 - 1,
    payload: { data: { title: 'Last post', url: 'javascript:alert(1)' } } });
  store.receive({ key: 'tomorrow', kind: 'app:bird:post', text: 'A new day', at: midnight + 86_400_000, payload: {} });
  const work = await drawing(halfPast);
  store.receive({ key: 'generated', kind: 'app:drawing:drawing', text: 'Private prompt', at: halfPast, payload: { data: { drawingId: work.id } } });
  store.receive({ key: 'renamed', kind: 'app:studio:drawing', text: 'Private prompt', at: halfPast, payload: { app: 'drawing', data: { drawingId: work.id } } });
  store.schedule('Wake at half past', 'life', halfPast, [], true, { keywords: ['rain'], people: [actor], conversations: [chat] });
  store.receive({ key: 'catch-up', kind: 'rest_backlog', text: 'Backlog', at: halfPast,
    payload: { since: midnight - 30 * 60_000, until: halfPast, chats: [{ messages: 5, notices: 1 }, { messages: 7, notices: 0 }] } });
  store.writeMemory({ kind: 'note', title: 'Diary', content: 'Real note', importance: 4, sources: [yesterday.id] }, true);
  store.writeMemory({ kind: 'note', title: 'Imagined note', content: 'A walk on the moon', importance: 4, sources: [], fictional: true }, true);
  // Older chronicle days included fiction rows among their diary cards.
  const old = store.writeMemory({ kind: 'experience', fictional: true, title: 'Imagined scene', content: 'An island of clouds', importance: 5, sources: [] }, true);
  store.db.prepare("UPDATE memories SET kind='fiction' WHERE id=?").run(old.id);
  store.writeMemory({ kind: 'habit', title: 'Habit', content: 'Use shorter answers', importance: 5, sources: [event.id] }, true);
  store.updatePursuit({ title: 'Play a song', progress: 'Verse one', fictional: false }, [], true);
  store.updatePursuit({ title: 'Imagined pursuit', progress: 'Magic', fictional: true }, [], true);

  const report = reader.chronicle();
  assert.equal(report.today, day);
  assert.equal(report.summary.day, day);
  assert.equal(report.summary.timeZone, 'Asia/Shanghai');
  assert.equal(report.summary.identityName, 'Luna');
  assert.equal(report.summary.activePursuits.length, 2);
  assert.deepEqual(report.summary.stats, { socialConversations: 1, repliesSent: 0, silentThoughts: null, onlineReads: 3, drawingsCreated: 1,
    diaryEntries: 3, growthUpdates: 1, restHoursEstimate: 0.5 });
  const items = report.items;
  assert.deepEqual([...new Set(items.map(item => item.kind))].sort(), ['diary', 'drawing', 'growth', 'life_wake', 'online', 'pursuit', 'rest', 'social']);
  assert.ok(items.every((item, i) => typeof item.fictional === 'boolean' && (!i || item.at >= items[i - 1]!.at)));
  assert.equal(items[0]!.at, midnight);
  assert.equal(items.at(-1)!.at, midnight + 86_400_000 - 1);
  assert.equal(items.filter(item => item.fictional).length, 3);
  assert.doesNotMatch(JSON.stringify(report), /A new day|Other plan|Private (?:prompt|article|workspace|message)/);
  assert.ok(items.some(item => item.kind === 'drawing' && item.available && item.tags[0] === 'sky' && item.thumbnailUrl.endsWith('/image?thumbnail=true')));
  assert.ok(items.some(item => item.kind === 'life_wake' && item.freeTime && item.activity === 'Listening to rain'));
  assert.ok(items.some(item => item.kind === 'rest' && item.phase === 'plan' && item.watch?.keywords?.[0] === 'rain'));
  assert.ok(items.some(item => item.kind === 'rest' && item.phase === 'backlog' && !item.observed && item.conversations === 2 && item.messages === 12 && item.notices === 1));
  assert.ok(items.some(item => item.kind === 'online' && item.platform === 'feed' && item.url === 'https://example.test/read?q=ok'));
  assert.ok(items.some(item => item.kind === 'online' && item.title === 'Last post' && !item.url));
  assert.equal(reader.chronicle({ day: '2026-07-01' }).summary.stats.restHoursEstimate, 0.5);
  const actual = reader.chronicle({ day, includeFiction: false, includeSocial: false });
  assert.equal(actual.summary.activePursuits.length, 1);
  assert.equal(actual.summary.stats.diaryEntries, 1);
  assert.equal(actual.summary.stats.socialConversations, 0);
  assert.equal(actual.summary.stats.onlineReads, 3);
  assert.ok(actual.items.every(item => !item.fictional && item.kind !== 'social'));
  assert.doesNotMatch(JSON.stringify(actual), /Imagined/);
  assert.deepEqual(reader.chronicleDays(2).map(entry => entry.day), ['2026-07-03', day]);
  assert.deepEqual(reader.chronicleDays()[1], { day, totalItems: items.length, diaryCount: 3, drawingCount: 1, growthCount: 1, lifeWakeCount: 1, socialCount: 2 });
});

test('civil dates include a DST gap, both repeated hours and a non-hour offset', t => {
  const { database, store } = fixture(t);
  const add = (time: string) => store.receive({ key: time, kind: 'app:rss:item', at: Date.parse(time), text: time, payload: {} });
  for (const at of ['2026-03-08T04:59:59.999Z', '2026-03-08T05:00:00Z', '2026-03-09T03:59:59.999Z', '2026-03-09T04:00:00Z',
    '2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z', '2026-11-02T04:59:59.999Z', '2026-11-02T05:00:00Z']) add(at);
  const reader = new LifeReader(database, { timeZone: 'America/New_York' });
  assert.equal(reader.chronicle({ day: '2026-03-08' }).items.length, 2);
  assert.equal(reader.chronicle({ day: '2026-11-01' }).items.length, 3);
  for (const entry of reader.chronicleDays()) assert.equal(entry.totalItems, reader.chronicle({ day: entry.day }).items.length);
  add('2026-07-01T18:14:59.999Z');
  add('2026-07-01T18:15:00Z');
  assert.equal(new LifeReader(database, { timeZone: 'Asia/Kathmandu' }).chronicle({ day }).items.length, 1);
  for (const invalid of ['2026-02-29', '2026-07-32', '2026-7-2', '', '2026-01-01\nbad']) assert.throws(() => reader.chronicle({ day: invalid }), /date/);
});

test('social windows start at the first interaction in each conversation and only count confirmed replies', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  message(halfPast - 60_000);
  message(halfPast);
  message(halfPast, 'Echo of own message', true);
  message(halfPast, 'Different group', false, 'chat:987654321:group:222');
  message(halfPast + 14 * 60_000);
  for (const [kind, status] of [['chat__send_message', 'success'], ['chat__add_reaction', 'success'], ['chat__sendMessage', 'unknown'], ['chat__createMessage', 'failed']] as const) {
    const action = store.beginAction(kind, kind, {}, [], [], null, chat).action;
    store.finishAction(action.id, status, {});
  }
  const report = reader.chronicle({ day });
  const cards = report.items.filter(item => item.kind === 'social');
  assert.equal(cards.length, 3);
  assert.equal(cards[0]!.messages, 2);
  assert.equal(cards[0]!.otherActions, 1);
  assert.equal(cards[0]!.unconfirmed, 1);
  assert.equal(cards[0]!.repliesSent, 1);
  assert.equal(report.summary.stats.repliesSent, 1);
  assert.equal(report.summary.stats.socialConversations, 2);
  assert.equal(reader.chronicleDays()[0]?.socialCount, 3);
});

test('the date picker merges indexed streams through the last requested day, including sparse days and tied timestamps', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  message(midnight - 40 * 86_400_000);
  message(midnight - 1);
  for (const [index, minutes] of [0, 14, 15, 22, 29, 44, 44].entries()) {
    const event = message(midnight + minutes * 60_000);
    store.db.prepare('UPDATE events SET status=? WHERE id=?').run(['pending', 'processing', 'processed'][index % 3]!, event.id);
  }
  const action = store.beginAction('reply', 'chat__send_message', {}, [], [], null, chat).action;
  store.finishAction(action.id, 'unknown', {});
  store.receive({ key: 'future', kind: 'app:rss:read', at: midnight + 10 * 86_400_000, text: 'Later', payload: {} });
  message(midnight + 11 * 86_400_000, 'Own', true);

  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const days = reader.chronicleDays(2);
  prepare.mock.restore();
  assert.deepEqual(days.map(entry => entry.day), ['2026-07-12', day]);
  assert.equal(days[1]!.socialCount, 3);
  for (const entry of reader.chronicleDays()) assert.equal(entry.totalItems, reader.chronicle({ day: entry.day }).items.length);
  assert.deepEqual(days, reader.chronicleDays().slice(0, 2));
  const plans = prepare.mock.calls.flatMap(({ arguments: [sql] }) =>
    store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row.detail)));
  assert.doesNotMatch(plans.join('\n'), /^SCAN events\b/m);
});

test('the picker reads bounded forward ranges once, including sparse and cross-day rest backlogs', t => {
  const { store, reader, message } = fixture(t);
  const oneDay = 86_400_000;
  message(midnight - 100 * oneDay);
  message(midnight - 35 * oneDay, 'Own', true);
  for (const minutes of [0, 14, 16, 30]) message(midnight + minutes * 60_000);
  const at = halfPast - 11 * oneDay;
  store.receive({ key: 'catch-up', kind: 'rest_backlog', text: '', at,
    payload: { since: at - 2 * 3_600_000, until: at, chats: [] } }, true);
  message(midnight + 40 * oneDay, 'Own', true);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const days = reader.chronicleDays(4);
  prepare.mock.restore();
  assert.deepEqual(days.map(item => item.day), [day, '2026-06-21', '2026-06-20', '2026-03-24']);
  for (const entry of days) assert.equal(reader.chronicle({ day: entry.day }).items.length, entry.totalItems);
  for (let limit = 1; limit <= 4; limit++) assert.deepEqual(reader.chronicleDays(limit), days.slice(0, limit));
  const plans = prepare.mock.calls.flatMap(({ arguments: [sql] }) =>
    store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row.detail)));
  assert.doesNotMatch(plans.join('\n'), /USING INDEX event_conversation /);
  assert.ok(plans.some(line => line.includes('events_pending (status=? AND at>? AND at<?)')));
});

test('only the first chronicle request scans the archive, then the covering index supplies candidates', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const rest = store.schedule('Sleep', 'life', halfPast + 3_600_000, [], true);
  const archive = (message: object) => store.db.prepare('INSERT INTO context_records VALUES (?,?,?,?)')
    .run(randomUUID(), halfPast, JSON.stringify(message), '[]');
  archive({ role: 'observation', content: [{ type: 'image', data: 'x'.repeat(256 * 1024) }] });
  // Legacy archives can have different key order and a result before its paired call.
  archive({ toolName: 'finish_activity', role: 'toolResult', isError: false, toolCallId: 'call', content: [{ text: '[]' }] });
  archive({ content: [{ type: 'toolCall', name: 'finish_activity', id: 'call', arguments: { id: rest.id } }], role: 'assistant' });
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const days = reader.chronicleDays();
  const items = reader.chronicle().items;
  prepare.mock.restore();
  assert.equal(days[0]!.totalItems, items.length);
  assert.ok(items.some(item => item.kind === 'rest' && item.endAt === halfPast));
  const plans = prepare.mock.calls.flatMap(({ arguments: [sql] }) =>
    store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row.detail)));
  assert.equal(plans.filter(line => line === 'SCAN context_records').length, 1);
  assert.ok(plans.some(line => line.startsWith('SCAN context_records USING COVERING INDEX')));
});

test('the picker and quiet days need no repeated activity reads, but a wake still resolves its current sources', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  store.schedule('Sleep', 'life', halfPast, [], true);
  const wake = store.receive({ key: 'wake', kind: 'wake', at: midnight - 500, text: 'Reading', payload: { wakeKind: 'life' } })!;
  const [id] = store.archiveContext([{ role: 'toolResult', toolName: 'set_activity', toolCallId: 'read',
    timestamp: halfPast, isError: false, content: [{ type: 'text', text: '{"activity":"Story"}' }] }], [wake.id]);
  const days = reader.chronicleDays();
  const reads = t.mock.method(StatementSync.prototype, 'all');
  assert.deepEqual(reader.chronicleDays(), days);
  reader.chronicle({ day });
  reads.mock.restore();
  assert.ok(!reads.mock.calls.some(call => call.result?.some(row => row.id === id)));
  const previous = () => reader.chronicle({ day: '2026-07-01' }).items.find(item => item.kind === 'life_wake');
  assert.equal(previous()?.activity, 'Story');
  store.db.prepare("UPDATE context_records SET source_ids='[]' WHERE id=?").run(id!);
  assert.equal(previous()?.activity, undefined);
});

test('a cold day preview serves verified entries before archive inspection and a warm read includes later changes', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  message(halfPast);
  store.writeMemory({ kind: 'note', fictional: true, title: 'Dream', content: 'Rain', importance: 3, sources: [] }, true);
  const rest = store.schedule('Sleep', 'life', halfPast + 3_600_000, [], true);
  store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)
    INSERT INTO context_records SELECT 'ctx:'||printf('%064d',i),i,'{"role":"user","content":[]}','[]' FROM n`);
  store.archiveContext([{ role: 'toolResult', toolName: 'schedule_activity', toolCallId: 'rest', timestamp: midnight - 1,
    isError: false, content: [{ type: 'text', text: JSON.stringify(rest) }] }], []);
  store.receive({ key: 'backlog', kind: 'rest_backlog', at: halfPast, text: '', payload: { since: midnight, until: halfPast, chats: [] } });
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const preview = reader.chroniclePreview({ day, includeFiction: false });
  prepare.mock.restore();
  assert.equal(preview.partial, true);
  assert.deepEqual(preview.items.map(item => item.kind), ['rest', 'social']);
  assert.equal(preview.summary.stats.restHoursEstimate, null);
  assert.ok(!prepare.mock.calls.some(call => call.arguments[0].includes('octet_length(message)')));
  const full = reader.chronicle({ day, includeFiction: false });
  assert.ok(full.items.some(item => item.kind === 'rest' && item.phase === 'plan' && item.startAt === midnight - 1));
  assert.deepEqual(reader.chroniclePreview({ day, includeFiction: false }), full);
  const later = store.receive({ key: 'later', kind: 'wake', at: halfPast, text: 'Read', payload: { wakeKind: 'life' } })!;
  store.archiveContext([{ role: 'toolResult', toolName: 'set_activity', toolCallId: 'reading', timestamp: halfPast,
    isError: false, content: [{ type: 'text', text: '{"activity":"Reading"}' }] }], [later.id]);
  const next = reader.chroniclePreview({ day });
  assert.ok(next.items.some(item => item.kind === 'life_wake' && item.activity === 'Reading'));
  legacyV04(store).forget(later.id);
  assert.ok(!reader.chroniclePreview({ day }).items.some(item => item.kind === 'life_wake'));
});

test('an old finished pursuit alone does not defer a day with no rest plan or life wake', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 3_600_000 });
  const pursuit = store.updatePursuit({ title: 'Notes', progress: 'Done', fictional: false }, [], false);
  store.finishPursuit(pursuit.id, 'done');
  store.db.prepare('INSERT INTO context_records(rowid,id,at,message,source_ids) VALUES (2000,?,?,?,?)')
    .run('old', midnight - 3_600_000, '{"role":"user","content":[]}', '[]');
  t.mock.timers.setTime(halfPast);
  message(halfPast);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const preview = reader.chroniclePreview({ day });
  prepare.mock.restore();
  assert.equal(preview.partial, undefined);
  assert.ok(!prepare.mock.calls.some(call => call.arguments[0].includes('octet_length(message)')));
  assert.deepEqual(preview, reader.chronicle({ day }));
});

test('the authenticated chronicle preview stays responsive during a full read and becomes complete afterwards', async t => {
  const { dir, database, store, message } = fixture(t);
  message(halfPast);
  store.schedule('Sleep', 'life', halfPast, [], true);
  store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500)
    INSERT INTO context_records SELECT 'ctx:'||printf('%064d',i),i,'{"role":"user","content":[]}','[]' FROM n`);
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ database, timeZone: 'Asia/Shanghai' }));
  const token = randomUUID();
  const { server } = await startTestWebUi(t, config, token);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const get = (suffix: string, auth = true) => fetch(`http://127.0.0.1:${address.port}/api/chronicle${suffix}`,
    { headers: auth ? { Authorization: `Bearer ${token}` } : {} });
  const path = `?day=${day}&includeFiction=false`;
  assert.equal((await get(path + '&preview=true', false)).status, 401);
  assert.equal((await get(path + '&preview=bad')).status, 400);
  const preview = await (await get(path + '&preview=true')).json();
  assert.equal(preview.partial, true);
  assert.deepEqual(preview.items.map((item: { kind: string }) => item.kind), ['social']);
  const full = await (await get(path)).json();
  assert.equal(full.partial, undefined);
  assert.equal(full.items.length, 2);
  assert.deepEqual(await (await get(path + '&preview=true')).json(), full);
  assert.equal((await (await get('/days?limit=1')).json())[0].totalItems, 2);
});

test('the picker can skip old images on subsequent reads without hiding large or late activity results', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const wake = store.receive({ key: 'wake', kind: 'wake', at: halfPast, text: 'Life', payload: { wakeKind: 'life' } })!;
  store.schedule('Rest', 'life', halfPast + 3_600_000, [], true);
  const data = 'x'.repeat(128 * 1024);
  const insert = store.db.prepare('INSERT INTO context_records VALUES (?,?,?,?)');
  const mediaId = 'ctx:' + 'a'.repeat(64);
  insert.run(mediaId, halfPast, JSON.stringify({ role: 'toolResult', toolCallId: 'image', toolName: 'view_event_image',
    content: [{ type: 'image', data }] }), '[]');
  const activity = (text: string) => JSON.stringify({ role: 'toolResult', content: [{ type: 'text', text: JSON.stringify({ activity: text, data }) }],
    toolName: 'set_activity', isError: false });
  insert.run('ctx:' + 'b'.repeat(64), halfPast, activity('Earlier'), JSON.stringify([wake.id]));
  reader.chronicleDays();
  const reads = t.mock.method(StatementSync.prototype, 'all');
  const card = reader.chronicle().items.find(item => item.kind === 'life_wake');
  reads.mock.restore();
  assert.ok(card?.kind === 'life_wake' && card.activity === 'Earlier');
  assert.ok(reads.mock.calls.some(call => call.arguments.some(value => value === JSON.stringify([mediaId]))));
  insert.run('ctx:' + 'c'.repeat(64), midnight + 86_400_000, activity('Later'), JSON.stringify([wake.id]));
  const updated = reader.chronicle().items.find(item => item.kind === 'life_wake');
  assert.ok(updated?.kind === 'life_wake' && updated.activity === 'Later');
  legacyV04(store).forget(wake.id);
  assert.ok(!reader.chronicle().items.some(item => item.kind === 'life_wake'));
});

test('large archive hints require matching content IDs and fail open without a Python reader', t => {
  const { database, store } = fixture(t);
  const media = 'ctx:' + 'a'.repeat(64), result = 'ctx:' + 'b'.repeat(64), other = 'ctx:' + 'c'.repeat(64);
  const insert = store.db.prepare('INSERT INTO context_records VALUES (?,?,?,?)');
  // Leave both new rows in the WAL. A reader of just the main file would miss them.
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const image = insert.run(media, halfPast, JSON.stringify({ role: 'observation', content: [{ type: 'image', data: 'x'.repeat(128 * 1024) }] }), '[]');
  const tool = insert.run(result, halfPast, JSON.stringify({ role: 'toolResult', toolName: 'set_activity', content: [] }), '[]');
  const rows: [number, string][] = [[Number(image.lastInsertRowid), other], [Number(tool.lastInsertRowid), result], [Number(image.lastInsertRowid), media]];
  const ids = new Set<string>();
  const python = process.env.QIUYUE_SQLITE_PYTHON;
  try {
    process.env.QIUYUE_SQLITE_PYTHON = join(dirname(database), 'missing-python');
    inspectChronicleMedia(database, rows, ids);
    assert.equal(ids.size, 0);
  } finally {
    if (python === undefined) delete process.env.QIUYUE_SQLITE_PYTHON;
    else process.env.QIUYUE_SQLITE_PYTHON = python;
  }
  inspectChronicleMedia(database, rows, ids);
  assert.ok(!ids.has(other) && !ids.has(result));
  if (python && process.platform === 'linux') assert.deepEqual([...ids], [media]);
});

test('a large list of remaining plans still closes a cross-midnight rest at the successful finish time', t => {
  const { reader, store } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 3_600_000 });
  const rest = store.schedule('Sleep', 'life', halfPast + 3_600_000, [], true);
  const result = (toolName: string, value: unknown) => store.archiveContext([{
    role: 'toolResult', toolCallId: toolName, toolName, isError: false, timestamp: Date.now(),
    content: [{ type: 'text', text: JSON.stringify(value) }],
  }], []);
  result('schedule_activity', rest);
  for (let i = 0; i < 50; i++) store.schedule('文'.repeat(950), 'life', halfPast + 60_000 + i);
  t.mock.timers.setTime(halfPast);
  store.finishWake(rest.id, 'done');
  store.db.prepare('INSERT INTO context_records VALUES (?,?,?,?)').run(randomUUID(), halfPast, JSON.stringify({
    role: 'assistant', content: [{ type: 'toolCall', name: 'finish_activity', id: 'finish_activity', arguments: { id: rest.id } }],
  }), '[]');
  assert.ok(Buffer.byteLength(JSON.stringify(store.wakes())) > 128 * 1024);
  result('finish_activity', store.wakes());
  t.mock.timers.setTime(halfPast + 2 * 3_600_000);
  assert.equal(reader.chronicleDays().length, 2);
  for (const [date, hours] of [['2026-07-01', 1], [day, 0.5]] as const) {
    const report = reader.chronicle({ day: date });
    assert.equal(report.summary.stats.restHoursEstimate, hours);
    assert.ok(report.items.some(item => item.kind === 'rest' && item.endAt === halfPast));
  }
});

test('successful cross-app shares and message receipts count as replies only once in the target conversation', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const conversation = 'local:default:private:main';
  const record = (kind: string, status: 'success' | 'unknown' | 'failed' | 'pending', result: unknown) => {
    const action = store.beginAction(randomUUID(), kind, { id: randomUUID() }, [], [], null, conversation).action;
    store.finishAction(action.id, status, result);
  };
  record('app:rss_main:share', 'success', { conversation, ok: true, message_id: 'article' });
  record('app:yt_main:share', 'success', { conversation, ok: true, message_id: 'video' });
  record('app:yt_main:share', 'unknown', { message_id: 'uncertain' });
  record('app:rss_main:share', 'failed', { ok: false });
  assert.equal(reader.chronicle({ day }).summary.stats.repliesSent, 2);
  record('app:feed:recommend', 'success', { messageId: 'recommendation' });
  record('app:feed:publish', 'success', { ok: true, conversation });
  record('cap:chat:messaging.sendCard', 'success', { ok: true });
  record('chat__add_reaction', 'success', { ok: true });
  record('chat__edit_message', 'success', { message_id: 'article' });
  record('app:feed:share', 'pending', {});
  const report = reader.chronicle({ day });
  const [card] = report.items;
  assert.ok(card?.kind === 'social' && card.conversation === conversation);
  assert.equal(card.repliesSent, 5);
  assert.equal(card.otherActions, 2);
  assert.equal(card.unconfirmed, 2);
  assert.equal(report.summary.stats.repliesSent, 5);
  assert.match(reader.exportChronicle({ day }).body, /已发出 5 条回复/);
});

test('excluding social counts keeps rest periods without backlog chats, messages or notices in JSON and exports', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  store.receive({ key: 'catch-up', kind: 'rest_backlog', text: 'Private Circle', at: halfPast,
    payload: { since: midnight, until: halfPast, chats: [
      { conversation: chat, conversationName: 'Private Circle', messages: 5, notices: 2 }, { messages: 4, notices: 1 },
    ] } }, true);
  const report = reader.chronicle({ day, includeSocial: false });
  assert.equal(report.summary.stats.restHoursEstimate, 0.5);
  const [item] = report.items;
  assert.ok(item?.kind === 'rest' && item.phase === 'backlog' && item.observed);
  assert.equal(item.startAt, midnight);
  assert.equal(item.endAt, halfPast);
  assert.doesNotMatch(JSON.stringify(report), /"conversations"|"messages"|"notices"|Private Circle|1122334455/);
  for (const format of ['html', 'markdown'] as const) {
    assert.match(reader.exportChronicle({ day, format }).body, /2 个群的 9 条消息/);
    const { body } = reader.exportChronicle({ day, format, includeSocial: false, anonymize: false });
    assert.match(body, /00:00 – 00:30/);
    assert.doesNotMatch(body, /个群|条消息|条通知|Private Circle|1122334455|undefined/);
  }
});

test('backlog-only days offer the social export switch and render a filtered rest period without counts', async t => {
  const { store, reader } = fixture(t);
  store.receive({ key: 'catch-up', kind: 'rest_backlog', text: '', at: halfPast,
    payload: { since: midnight, until: halfPast, chats: [{ messages: 4 }, { messages: 5 }] } });
  let includeSocial = true;
  const { root, window, show, click } = mountChronicle(t, url => Response.json(
    url.startsWith('/api/chronicle/days') ? reader.chronicleDays() : reader.chronicle({ day, includeSocial })));
  await show();
  assert.match(root.querySelector('.chron-rest')!.textContent!, /9 messages in 2 chats/);
  await click('.chron-toolbar .primary');
  const toggle = root.querySelector<HTMLInputElement>('.chron-export input[type="checkbox"]');
  assert.ok(toggle);
  await act(() => {
    toggle.checked = false;
    toggle.dispatchEvent(new window.Event('change'));
  });
  assert.match(root.querySelector('.modal-foot a')!.getAttribute('href')!, /includeSocial=false/);
  await click('.modal .icon');
  includeSocial = false;
  await click('[aria-label="Refresh entries"]');
  const rest = root.querySelector('.chron-rest')!.textContent!;
  assert.match(rest, /00:00 – 00:30/);
  assert.doesNotMatch(rest, /undefined|messages|chats|notices/i);
});

test('watch catch-ups do not end rest or double-count it, and pursuit history never borrows future progress', t => {
  const { store, reader } = fixture(t);
  const start = midnight - 3_600_000;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const archive = (message: Record<string, unknown>) => store.db.prepare('INSERT INTO context_records VALUES (?,?,?,?)')
    .run(randomUUID(), Date.now(), JSON.stringify(message), '[]');
  const result = (toolName: string, value: unknown) => store.archiveContext([{ role: 'toolResult', toolName, toolCallId: toolName, timestamp: Date.now(),
    isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] }], []);
  const rest = store.schedule('Morning plan', 'life', midnight + 6 * 3_600_000, [], true, { keywords: ['song'] });
  result('schedule_activity', rest);
  const pursuit = store.updatePursuit({ title: 'Study', progress: 'Page one', fictional: false }, [], false);
  result('update_pursuit', pursuit);
  for (const hour of [1, 2]) store.receive({ key: `watch-${hour}`, kind: 'rest_backlog', at: midnight + hour * 3_600_000, text: '',
    payload: { since: start + 250, until: midnight + hour * 3_600_000, chats: [{ conversation: chat, messages: 5 }] } }, true);
  t.mock.timers.setTime(midnight + 3 * 3_600_000);
  store.finishWake(rest.id, 'done');
  archive({ role: 'assistant', content: [{ type: 'toolCall', id: 'finish_activity', name: 'finish_activity', arguments: { id: rest.id } }] });
  result('finish_activity', []);
  result('update_pursuit', store.updatePursuit({ ...pursuit, progress: 'Page two' }, [], false));
  t.mock.timers.setTime(midnight + 86_400_000);
  store.finishPursuit(pursuit.id, 'done');
  const before = reader.chronicle({ day: '2026-07-01' }), during = reader.chronicle({ day });
  assert.equal(before.summary.stats.restHoursEstimate, 1);
  assert.equal(during.summary.stats.restHoursEstimate, 3);
  assert.equal(before.items.filter(item => item.kind === 'rest').length, 1);
  assert.equal(during.items.filter(item => item.kind === 'rest' && item.phase === 'backlog' && item.observed).length, 2);
  assert.equal(before.summary.activePursuits[0]?.progress, 'Page one');
  assert.equal(during.summary.activePursuits[0]?.progress, 'Page two');
  assert.doesNotMatch(JSON.stringify(before), /Page two/);
  assert.ok(during.items.some(item => item.kind === 'pursuit' && item.change === 'updated'));
  assert.ok(reader.chronicle().items.some(item => item.kind === 'pursuit' && item.status === 'finished'));
  assert.equal(reader.chronicle().summary.activePursuits.length, 0);
  for (const entry of reader.chronicleDays()) assert.equal(entry.totalItems, reader.chronicle({ day: entry.day }).items.length);
});

test('the first wake the program schedules reads as the start of her days, not as its instruction', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  store.schedule(OPENING_LIFE_WAKES.firstStart, 'life', halfPast);
  store.schedule('Practise the second verse', 'life', halfPast);
  store.enqueueDue(halfPast);
  const wakes = reader.chronicle({ day }).items.filter(item => item.kind === 'life_wake');
  assert.deepEqual(wakes.map(item => [item.title, item.kind === 'life_wake' && item.opening]).sort(), [['', true], ['Practise the second verse', undefined]]);
  const { body } = reader.exportChronicle({ day });
  assert.match(body, /开始过自己的日子/);
  assert.doesNotMatch(body, /schedule your next activity/);
});

test('activity belongs to the source wake even when archived on the following day', t => {
  const { store, reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: midnight });
  const wake = store.receive({ key: 'late', kind: 'wake', at: midnight - 60_000, text: 'Stargazing', payload: { wakeKind: 'life' } })!;
  store.archiveContext([{
    role: 'toolResult', toolName: 'set_activity', toolCallId: 'look', timestamp: midnight - 500, isError: false,
    content: [{ type: 'text', text: '{"activity":"Identifying constellations"}' }],
  }, {
    role: 'toolResult', toolName: 'set_activity', toolCallId: 'error', timestamp: midnight - 200, isError: true,
    content: [{ type: 'text', text: '{"activity":"A failed change"}' }],
  }], [wake.id]);
  const [card] = reader.chronicle({ day: '2026-07-01' }).items;
  assert.ok(card?.kind === 'life_wake' && card.activity === 'Identifying constellations');
  assert.deepEqual(reader.chronicle({ day }).items, []);
  legacyV04(store).forget(wake.id);
  assert.deepEqual(reader.chronicleDays(), []);
});

test('growth follows external evidence through revisions, and forgetting removes every dependent card and export', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const evidence = message(halfPast, 'External evidence: the blue cup');
  const own = message(halfPast, 'This is not external evidence', true);
  const source = store.writeMemory({ kind: 'experience', title: 'Blue', content: 'Remember the blue cup', importance: 7, sources: [evidence.id, own.id] }, true);
  const first = store.writeMemory({ kind: 'habit', title: 'Blue habit', content: 'Reach for the blue cup', importance: 6, sources: [source.id] }, true);
  const revised = store.writeMemory({ kind: 'habit', title: 'Change', content: 'Wash the blue cup first', importance: 6, sources: [source.id], supersedes: first.id }, true);
  store.writeMemory({ kind: 'impression', title: 'A friend', scope: `person:${actor}`, content: 'Likes the blue cup', importance: 5, sources: [source.id] }, true);
  store.writeMemory({ kind: 'practice', title: 'Cups', content: 'Use the blue cup', importance: 5, sources: [source.id] }, true);
  store.writeMemory({ kind: 'note', title: 'A diary entry', content: 'My blue cup', importance: 5, sources: [source.id] }, true);
  store.retireMemory(revised.id);
  const action = store.beginAction('answer', 'chat__send_message', { text: 'The blue cup' }, [evidence.id], [], null, chat).action;
  store.finishAction(action.id, 'success', { message_id: '1' });

  const growth = reader.chronicle({ day }).items.filter(item => item.kind === 'growth');
  assert.equal(growth.length, 5);
  assert.ok(growth.some(item => item.change === 'retired' && item.memoryId === revised.id));
  const change = growth.find(item => item.change === 'revised')!;
  assert.equal(change.previous, first.content);
  assert.equal(change.supersedes, first.id);
  assert.deepEqual(change.sourcePreviews.map(source => source.id), [evidence.id]);
  assert.match(change.sourcePreviews[0]!.text, /External evidence/);
  assert.match(reader.exportChronicle({ day }).body, /blue cup/);
  assert.doesNotMatch(reader.exportChronicle({ day }).body, /External evidence/);
  legacyV04(store).forget(evidence.id);
  assert.equal(reader.chronicle({ day }).items.length, 0);
  assert.deepEqual(reader.chronicleDays(), []);
  for (const format of ['html', 'markdown'] as const) assert.doesNotMatch(reader.exportChronicle({ day, format }).body, /blue cup|A diary entry|Blue habit/);
  const note = store.writeMemory({ kind: 'note', fictional: true, title: 'Forgotten star', content: 'Pale lilac', importance: 4, sources: [] }, true);
  legacyV04(store).forget(note.id);
  assert.doesNotMatch(JSON.stringify(reader.chronicle({ day })), /Forgotten star/);
  assert.doesNotMatch(reader.exportChronicle({ day }).body, /Pale lilac/);
});

test('linked impression budgets reflect fading while history retains every retirement and restore', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const peer = 'other:user:123';
  store.linkPersons(actor, peer);
  const source = message(halfPast, 'Conversation');
  const entry = (ref: string, title: string, importance: number) => store.writeMemory({
    title, importance, kind: 'impression', content: title, scope: `person:${ref}`, sources: [source.id],
  }, false);
  const home = entry(actor, 'Old favorite', 5);
  const linked = entry(peer, 'A more important preference', 8);
  const profile = () => reader.personDetail(actor, { personChars: 10 })!;
  assert.deepEqual(profile().impressionIndex.map(item => item.id), [home.id]);
  assert.equal(profile().personCharsUsed, linked.content.length);
  const initial = reader.memoryRevision();
  store.weakenMemory(home.id);
  store.weakenMemory(home.id);
  assert.notEqual(reader.memoryRevision(), initial);
  assert.equal(reader.memory(home.id)?.recallDetail, 'dormant');
  assert.equal(profile().impressions[0]!.id, home.id);
  assert.equal(profile().impressions[0]!.inView, false);
  assert.deepEqual(profile().impressionIndex, []);
  const person = reader.people({ personChars: 10 }).people.find(item => item.personRef === actor)!;
  assert.equal(person.foldedCount, 0);
  assert.equal(person.inViewCount, 0);
  store.retireMemory(home.id);
  assert.equal(profile().historicalImpressions[0]!.retired, true);
  store.restoreMemory(home.id);
  store.retireMemory(home.id);
  const changes = reader.chronicle({ day }).items.filter(item => item.kind === 'growth' && item.memoryId === home.id);
  assert.equal(new Set(changes.map(item => item.id)).size, 4);
  assert.ok(changes.some(item => item.kind === 'growth' && item.change === 'restored'));
  assert.ok(store.event(source.id));
});

const emptyReport = {
  today: day, lifeEnabled: true, items: [],
  summary: { day, timeZone: 'Asia/Shanghai', identityName: 'Luna', activePursuits: [],
    stats: { onlineReads: 0, drawingsCreated: 0, diaryEntries: 0, growthUpdates: 0, socialConversations: 0, repliesSent: 0 } },
};

test('the server chooses today once, the preview paints before completion and the index follows independently', async t => {
  const report = { ...emptyReport, items: [{ id: 'note', kind: 'diary', at: halfPast, title: 'A page' }],
    summary: { ...emptyReport.summary, stats: { ...emptyReport.summary.stats, diaryEntries: 1 } } };
  const urls: string[] = [];
  const { root, show, click, frame } = mountChronicle(t, url => {
    urls.push(url);
    if (url.includes('/days')) return Response.json([{ day, totalItems: 1 }]);
    if (url.includes('preview=true')) return Response.json({ ...report, partial: true, items: [
      ...report.items, { id: 'rest', kind: 'rest', phase: 'interval', at: halfPast },
    ] });
    return Response.json({ ...report, today: '2026-07-03', partial: false });
  }, true);
  await show({}, {}, '');
  const query = '/api/chronicle?includeFiction=true&includeSocial=true';
  assert.deepEqual(urls, [query + '&preview=true']);
  const entry = root.querySelector('.chron-diary');
  assert.ok(entry);
  assert.match(root.textContent!, /Loading the rest/);
  assert.equal(root.querySelector('.chron-rest, .chron-stats, .chron-hours, .chron-section h2 span'), null);
  assert.ok(root.querySelector('.chron-toolbar .primary[disabled]'));
  await click('.chron-filters button:last-child');
  await click('.chron-section button');
  await frame();
  assert.equal(urls.length, 1);
  await frame();
  assert.deepEqual(urls, [query + '&preview=true', query + '&day=' + day]);
  assert.ok(root.querySelector('.chron-stats'));
  assert.ok(root.querySelector('.chron-toolbar .primary:not([disabled])'));
  assert.ok(root.querySelector('.chron-filters button:last-child[aria-pressed=true]'));
  assert.match(root.textContent!, /Newest first/);
  assert.equal(root.querySelectorAll('.chron-diary').length, 1);
  assert.equal(root.querySelector('.chron-diary'), entry);
  await frame();
  assert.equal(urls.length, 2);
  await frame();
  assert.deepEqual(urls, [query + '&preview=true', query + '&day=' + day, '/api/chronicle/days?limit=60']);
  assert.ok(root.querySelector('.chron-days'));
});

test('an empty preview is inconclusive, completion and index failures retry separately', async t => {
  const reads = { preview: 0, full: 0, days: 0 };
  const failure = () => Response.json({ error: 'Offline' }, { status: 503 });
  const { root, show, click, frame } = mountChronicle(t, url => {
    if (url.includes('/days')) return ++reads.days === 1 ? failure() : Response.json([]);
    if (url.includes('preview=true')) { reads.preview++; return Response.json({ ...emptyReport, partial: true }); }
    return ++reads.full === 1 ? failure() : Response.json(emptyReport);
  }, true);
  await show();
  assert.doesNotMatch(root.textContent!, /quiet day|No entries|Autonomous life/);
  await frame();
  await frame();
  assert.match(root.textContent!, /Could not load the rest/);
  assert.equal(root.querySelector('.chron-stats, .empty-state'), null);
  await frame();
  await frame();
  assert.match(root.querySelector('.chron-dropdown')!.textContent!, /Offline/);
  assert.deepEqual(reads, { preview: 1, full: 1, days: 1 });
  await click('.chron-hero button');
  await frame();
  await frame();
  assert.match(root.textContent!, /A quiet day/);
  assert.ok(root.querySelector('.chron-stats'));
  assert.deepEqual(reads, { preview: 1, full: 2, days: 1 });
  await click('.chron-dropdown button');
  await frame();
  await frame();
  assert.deepEqual(reads, { preview: 1, full: 2, days: 2 });
  assert.equal(root.querySelector('[role=alert]'), null);
});

test('changing fiction cancels completion and a failed replacement retains only its own preview', async t => {
  const delayed = deferred<Response>();
  const urls: string[] = [];
  const { root, show, window } = mountChronicle(t, url => {
    urls.push(url);
    if (url.includes('/days')) return Response.json([{ day, totalItems: 42 }]);
    const fiction = url.includes('includeFiction=true');
    if (!url.includes('preview=true')) return fiction ? delayed.promise : Response.json({}, { status: 503 });
    return Response.json({ ...emptyReport, partial: true,
      items: [{ id: 'one', kind: 'diary', at: halfPast, title: fiction ? 'Old note' : 'New note' }] });
  });
  await show();
  assert.match(root.textContent!, /Old note/);
  const toggle = root.querySelector<HTMLInputElement>('.chron-filters input')!;
  await act(() => {
    toggle.checked = false;
    toggle.dispatchEvent(new window.Event('change'));
  });
  await act(() => setImmediate());
  await act(() => setImmediate());
  await act(async () => { delayed.resolve(Response.json(emptyReport)); await setImmediate(); });
  assert.match(root.textContent!, /New note/);
  assert.match(root.textContent!, /Could not load the rest/);
  assert.doesNotMatch(root.textContent!, /Old note|42 entries|A quiet day/);
  assert.ok(root.querySelector('.chron-toolbar .primary[disabled]'));
  assert.equal(root.querySelector('.chron-stats'), null);
  const query = '/api/chronicle?includeFiction=false&includeSocial=true&day=' + day;
  assert.deepEqual(urls.slice(2), [query + '&preview=true', query, '/api/chronicle/days?limit=60']);
});

test('only an explicit partial starts a second read, and an ordinary error never replays it', async t => {
  const urls: string[] = [];
  const { show, root, click } = mountChronicle(t, url => {
    urls.push(url);
    if (url.includes('/days')) return Response.json([]);
    if (urls.length === 1) return Response.json({ error: 'Denied' }, { status: 403 });
    return Response.json(urls.length === 3 ? emptyReport : { ...emptyReport, partial: false });
  });
  await show();
  assert.match(root.textContent!, /Denied/);
  const query = '/api/chronicle?includeFiction=true&includeSocial=true&day=' + day + '&preview=true';
  const index = '/api/chronicle/days?limit=60';
  assert.deepEqual(urls, [query, index]);
  await click('.error-card button');
  assert.ok(root.querySelector('.chron-stats'));
  assert.deepEqual(urls, [query, index, query]);
  await click('[aria-label="Refresh entries"]');
  assert.deepEqual(urls, [query, index, query, query, index]);
});

test('navigation cancels queued work and forget or restore discards previews and late completions', async t => {
  const urls: string[] = [];
  const delayed = deferred<Response>();
  let pending: AbortSignal | undefined;
  const { show, root, mount, frame, frames } = mountChronicle(t, (url, { signal }) => {
    urls.push(url);
    const target = new URL(url, 'http://localhost').searchParams.get('day')!;
    if (!url.includes('preview=true')) {
      pending = signal!;
      return delayed.promise;
    }
    return Response.json({ ...emptyReport, summary: { ...emptyReport.summary, day: target }, partial: urls.length !== 4,
      items: [{ id: 'one', kind: 'diary', at: halfPast, title: 'Note ' + urls.length }] });
  }, true);
  const overview = { forgetRevision: { dbId: 'a', forgetSeq: 0 } };
  await show({}, overview);
  await frame();
  await show({}, overview, '2026-07-03');
  assert.equal(frames.size, 1);
  await frame();
  await frame();
  assert.ok(pending && !pending.aborted);
  assert.match(root.textContent!, /Note 2/);
  const forgotten = { items: [{ type: 'system', title: 'memory_forgotten', id: 'trace:4' }] };
  await show(forgotten, overview, '2026-07-03');
  assert.ok(pending.aborted);
  assert.doesNotMatch(root.textContent!, /Note 2/);
  await act(async () => { delayed.resolve(Response.json({ ...emptyReport, summary: { ...emptyReport.summary, day: '2026-07-03' } })); await setImmediate(); });
  assert.match(root.textContent!, /Note 4/);
  await frame();
  await show(forgotten, { forgetRevision: { dbId: 'b', forgetSeq: 0 } });
  assert.doesNotMatch(root.textContent!, /Note 4/);
  await frame();
  await act(() => render(null, mount));
  assert.equal(frames.size, 0);
  assert.deepEqual(urls.map(url => url.split('&day=')[1]), [day + '&preview=true', '2026-07-03&preview=true', '2026-07-03',
    '2026-07-03&preview=true', day + '&preview=true']);
});

test('a mounted chronicle drops open details, dates and late responses across successive forgets', async t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const habit = store.writeMemory({ kind: 'habit', title: 'Private habit', content: 'Source-dependent detail',
    importance: 5, sources: [message(halfPast).id] }, true);
  const note = store.writeMemory({ kind: 'note', fictional: true, title: 'Private story', content: 'A second entry', importance: 5, sources: [] }, true);
  const delayed = deferred();
  const reads = { days: 0, report: 0 };
  const pending: AbortSignal[] = [];
  const { root, show, click } = mountChronicle(t, async (url, { signal }) => {
    if (url.startsWith('/api/memory/')) return Response.json(reader.memory(habit.id));
    const index = url.startsWith('/api/chronicle/days');
    const response = Response.json(index ? reader.chronicleDays() : reader.chronicle({ day }));
    if (++reads[index ? 'days' : 'report'] === 2 && !index) {
      if (signal) pending.push(signal);
      await delayed.promise;
    }
    return response;
  });
  const overview = { status: store.settings(), counts: reader.counts(), forgetRevision: reader.forgetRevision() };
  const live = { connected: true, items: [{ id: 'trace:1', type: 'system', title: 'ready' }] };
  await show(live, overview);
  assert.match(root.textContent!, /Private story/);
  assert.ok(root.querySelector('.chron-days'));
  await click('.chron-growth button');
  assert.match(root.querySelector('[role="dialog"]')!.textContent!, /Private habit/);

  legacyV04(store).forget(habit.id);
  const forgotten = { connected: true, items: [...live.items, { id: 'trace:2', type: 'system', title: 'memory_forgotten' }] };
  await show(forgotten, overview);
  assert.deepEqual(reads, { days: 1, report: 2 });
  assert.deepEqual(pending.map(signal => signal.aborted), [false]);
  assert.equal(root.querySelector('.chron-days, [role="dialog"]'), null);
  assert.doesNotMatch(root.textContent!, /Private habit|Private story|Source-dependent detail/);

  // Only the overview sees the next forget. The previous report still contains the story.
  legacyV04(store).forget(note.id);
  const updated = { ...overview, status: store.settings(), forgetRevision: reader.forgetRevision() };
  await show(forgotten, updated);
  assert.deepEqual(reads, { days: 2, report: 3 });
  assert.deepEqual(pending.map(signal => signal.aborted), [true]);
  assert.match(root.textContent!, /A quiet day/);
  await act(async () => { delayed.resolve(); await setImmediate(); });
  assert.doesNotMatch(root.textContent!, /Private habit|Private story|Source-dependent detail|AbortError|aborted/i);
  assert.equal(root.querySelector('.chron-days, [role="dialog"]'), null);
  await show({ ...forgotten, items: [...forgotten.items, { id: 'event', type: 'environment' }] }, updated);
  assert.deepEqual(reads, { days: 2, report: 3 }, 'ordinary live updates do not reload the page');
});

test('refreshing a mounted chronicle aborts outstanding reads even when the selected day stays the same', async t => {
  const { reader } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const pending: AbortSignal[] = [];
  const { root, window, show } = mountChronicle(t, async (url, { signal }) => {
    assert.ok(signal);
    pending.push(signal);
    if (pending.length === 1 || pending.length === 3) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return Response.json(url.startsWith('/api/chronicle/days') ? reader.chronicleDays() : reader.chronicle({ day }));
  });
  await show();
  assert.deepEqual(pending.map(signal => signal.aborted), [false]);
  const resume = () => act(async () => {
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    await setImmediate();
  });
  await resume();
  await act(() => setImmediate());
  assert.deepEqual(pending.map(signal => signal.aborted), [true, false, false]);
  await resume();
  await act(() => setImmediate());
  assert.deepEqual(pending.map(signal => signal.aborted), [true, false, true, false, false]);
  assert.match(root.textContent!, /A quiet day/);
  assert.doesNotMatch(root.textContent!, /AbortError|aborted/i);
});

test('a mounted chronicle resets both counters after restore and removes the next forgotten title immediately', async t => {
  const { dir, reader, store } = fixture(t);
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), 'Test persona');
  writeFileSync(configPath, JSON.stringify({ ...raw, database: 'life.sqlite', timeZone }));
  const config = loadConfig(configPath);
  const article = (title: string) => store.receive({ key: title, at: halfPast, kind: 'app:rss:reading', text: '',
    payload: { result: { title } } }, true)!;
  const target = article('Restored private article');
  const { backupDir } = createBackup(configPath, config, join(dir, 'snapshots'), undefined, store);
  for (let i = 0; i < 4; i++) legacyV04(store).forget(article('temporary ' + i).id);
  article('Post-snapshot article');
  store.close();
  const reads = { days: 0, report: 0 };
  const delayed = deferred();
  const { root, show } = mountChronicle(t, async url => {
    const index = url.startsWith('/api/chronicle/days');
    const response = Response.json(index ? reader.chronicleDays() : reader.chronicle({ day }));
    if (++reads[index ? 'days' : 'report'] === 3) await delayed.promise;
    return response;
  });
  const overview = () => ({ forgetRevision: reader.forgetRevision() });
  const original = overview();
  const oldLive = { items: [{ id: 'trace:' + original.forgetRevision.lastForgetTraceId, type: 'system', title: 'memory_forgotten' }] };
  assert.equal(original.forgetRevision.forgetSeq, 4);
  await show(oldLive, original);
  assert.match(root.textContent!, /Post-snapshot article/);
  assert.deepEqual(reads, { days: 1, report: 1 });

  restoreBackup(backupDir, configPath);
  const restored = overview();
  assert.notEqual(restored.forgetRevision.dbId, original.forgetRevision.dbId);
  assert.equal(restored.forgetRevision.forgetSeq, 0);
  assert.equal(restored.forgetRevision.lastForgetTraceId, 0);
  await show(oldLive, restored);
  assert.doesNotMatch(root.textContent!, /Post-snapshot article/);
  assert.match(root.textContent!, /Restored private article/);
  await show(oldLive, restored);
  assert.deepEqual(reads, { days: 2, report: 2 }, 'a retained live snapshot belongs to the earlier database');

  const priorWriter = new Store(config.database);
  try { legacyV04(priorWriter).forget(target.id); } finally { priorWriter.close(); }
  const after = overview();
  assert.equal(after.forgetRevision.forgetSeq, 1);
  assert.ok(after.forgetRevision.lastForgetTraceId < original.forgetRevision.lastForgetTraceId);
  await show({}, after);
  assert.deepEqual(reads, { days: 2, report: 3 });
  assert.doesNotMatch(root.textContent!, /Restored private article/);
  assert.equal(root.querySelector('.chron-days'), null);
  await act(async () => { delayed.resolve(); await setImmediate(); });
  assert.match(root.textContent!, /A quiet day/);
  assert.deepEqual(reads, { days: 3, report: 3 });
});

test('a mounted offline chronicle sees a legacy deletion of a single reading event through the overview', async t => {
  const { dir, database, store } = fixture(t);
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), 'Test persona');
  writeFileSync(configPath, JSON.stringify({ ...raw, database, timeZone }));
  const config = loadConfig(configPath);
  const event = store.receive({ key: 'reading', at: halfPast, kind: 'app:rss:reading', text: '',
    payload: { result: { title: 'Private article' } } }, true)!;
  store.close();
  const token = 'offline-reading-token';
  const { server } = await startTestWebUi(t, configPath, token);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const http = fetch;
  const get = (path: string) => http(`http://127.0.0.1:${address.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const overview = async () => {
    const response = await get('/api/overview');
    assert.equal(response.status, 200);
    return await response.json() as { status: unknown; counts: unknown; forgetRevision: ReturnType<LifeReader['forgetRevision']> };
  };
  const reads = { days: 0, report: 0 };
  const { root, show } = mountChronicle(t, url => {
    reads[url.startsWith('/api/chronicle/days') ? 'days' : 'report']++;
    return get(url);
  });
  const live = { connected: false, items: [] };
  const before = await overview();
  assert.equal(before.status, null);
  await show(live, before);
  await t.waitFor(() => assert.match(root.textContent!, /Private article/));
  const priorWriter = new Store(config.database);
  try { legacyV04(priorWriter).forget(event.id); } finally { priorWriter.close(); }
  const after = await overview();
  assert.equal(after.status, null);
  assert.deepEqual(after.counts, before.counts);
  await show(live, after);
  assert.doesNotMatch(root.textContent!, /Private article/);
  assert.equal(reads.report, 2);
  assert.equal(after.forgetRevision.dbId, before.forgetRevision.dbId);
  assert.equal(after.forgetRevision.forgetSeq, before.forgetRevision.forgetSeq + 1);
  assert.ok(after.forgetRevision.lastForgetTraceId > before.forgetRevision.lastForgetTraceId);
  await t.waitFor(() => assert.match(root.textContent!, /A quiet day/));
  await t.waitFor(() => assert.equal(reads.days, 2));
  await show(live, before);
  await show(live, after);
  assert.deepEqual(reads, { days: 2, report: 2 }, 'a late overview cannot roll back the revision');
});

test('HTML and Markdown share deterministic anonymous labels, omit IDs, credentials and links, and escape untrusted prose', async t => {
  const { reader, store, message, drawing, library } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const event = message(halfPast, 'Private direct evidence');
  const work = await drawing(halfPast);
  const text = [
    `${chat} and ${actor}, 1122334455 and 2244668800. Reader One and Private Circle.`,
    'qq:987654321:group:123456789 qq:user:33445566 discord:bot:channel:abcdef telegram:user:778899 qqbot:me:private:abc',
    'https://example.test/page?secret=URL_TOKEN#private', 'https://name:password@example.test/a', 'docs/notes?code=URL_TOKEN',
    'api_key=secret_value', 'Cookie: session=first; id=second', 'Authorization: Bearer SENSITIVE', 'sk-live-synthetic-token',
    '{"accessToken":"HIDDEN"}', `sourceId: ${event.id}`, `random ${randomUUID()}`,
    '<script>alert(1)</script>', '<img src=x onerror="alert(2)">', '[spoof](javascript:alert(3))',
  ].join('\n');
  store.writeMemory({ kind: 'note', title: 'My journal', content: text, importance: 6, sources: [event.id] }, true);
  store.writeMemory({ kind: 'note', fictional: true, title: 'Daydream', content: 'On the moon', importance: 6, sources: [] }, true);
  store.receive({ key: 'unsafe-url', kind: 'app:web-reader:reading', at: halfPast, text: '',
    payload: { result: { title: 'Flowers', url: 'https://username:secret@example.test/a' } } });
  store.receive({ key: 'link', kind: 'app:web-reader:reading', at: halfPast, text: '',
    payload: { result: { title: 'Garden', url: 'https://example.test/a?auth=URL_TOKEN' } } });
  assert.ok(reader.chronicle().items.some(item => item.kind === 'online' && item.title === 'Flowers' && !item.url));
  const { body: html } = reader.exportChronicle({ day });
  const { body: markdown } = reader.exportChronicle({ day, format: 'markdown', anonymize: true });
  for (const value of [html, markdown]) {
    assert.doesNotMatch(value, /987654321|1122334455|2244668800|123456789|33445566|778899|Reader One|Private Circle|Private direct evidence/);
    assert.doesNotMatch(value, /(?:qq|discord|telegram|qqbot|chat):|sourceId|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-/i);
    assert.doesNotMatch(value, /api.?key|secret_value|cookie|session=first|id=second|Authorization|bearer|SENSITIVE|sk-live|HIDDEN|URL_TOKEN|example\.test/i);
    assert.doesNotMatch(value, /<script|<img src=x|Private prompt/);
    assert.match(value, /&lt;script&gt;/);
    assert.match(value, /群聊 A and 朋友 #1, 群聊 A and 朋友 #1/);
    assert.match(value, /web-reader · 阅读/);
    assert.match(value, /虚构日常/);
    assert.match(value, /真实经历/);
  }
  assert.doesNotMatch(markdown, /\[spoof\]\(javascript:/);
  assert.equal(reader.exportChronicle({ day, format: 'html', anonymize: true }).body, html);
  const { document } = parseHTML(html);
  assert.equal(document.querySelectorAll('script,iframe,link,[src],[href]').length, 0);
  assert.match(document.body.textContent!, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(reader.exportChronicle({ day, includeFiction: false }).body, /Daydream|On the moon|虚构日常/);
  const images = reader.exportChronicle({ day, includeImages: true }).body;
  assert.match(images, /src="data:image\/webp;base64,/);
  assert.doesNotMatch(images, /\/api\/gallery/);
  library.delete(work.id, work.revision);
  assert.doesNotMatch(reader.exportChronicle({ day, includeImages: true }).body, /Evening light|data:image/);
  assert.equal(reader.chronicle().summary.stats.drawingsCreated, 0);
});

test('journals remove Fetch, rawHeaders and HAR values while keeping ordinary prose about cookies and tokens', t => {
  const { store, reader, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const prose = 'I ate a cookie and found a token in my coat.';
  const node = 'HTTP: ' + JSON.stringify({ message: JSON.stringify({ rawHeaders: ['Cookie', 'sid=hiddenNested', 'X-Trace', 'VisibleTrace'] }) });
  const fetch = 'Fetch: ' + JSON.stringify(JSON.stringify([['Authorization', 'custom hiddenDouble']]));
  const content = [
    prose, '[["Cookie","sid=hiddenFetch; csrf=hiddenCsrf"],["Host","VisibleHost"]]',
    node, node.slice(0, node.indexOf('hiddenNested') + 'hiddenNested'.length), fetch, fetch.slice(0, -5),
    '{"headers":[{"name":"X-Trace","value":"VisiblePair"},{"value":"hiddenReverse","comment":"cut',
    '{"rawHeaders":["Authorization","custom hiddenAuth","Set-Cookie","sid=hiddenNode"]}',
    '[{"value":"sid=hiddenHar","name":"Cookie"},{"key":"Cookie","val":"sid=hiddenVal"}]',
    '[{"name":"Cookie","comment":"VisibleNote {detail}","value":"sid=hiddenOther"}]',
    '[{"name":"Cook\\u0069e","value":"sid=hiddenEscaped"}]',
    'Fetch: [["Cookie","sid=hiddenFirst',
    'Failure: [["Cookie","sid=hiddenPartial',
  ].join('\n');
  store.writeMemory({ kind: 'note', title: 'Journal', content, importance: 4, sources: [message(halfPast).id] }, true);
  for (const format of ['html', 'markdown'] as const) for (const anonymize of [true, false]) {
    const { body } = reader.exportChronicle({ day, format, anonymize, secrets: ['Cookie'] });
    assert.ok(!body.includes('hidden'), `${format}, anonymize=${anonymize} exposed a header`);
    assert.ok(body.includes(prose));
    assert.match(body, /VisibleHost/);
    assert.match(body, /VisibleNote/);
    assert.match(body, /VisibleTrace/);
    assert.match(body, /VisiblePair/);
  }
});

test('short IDs and names that overlap canonical references are replaced once', t => {
  const { reader, store } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const source = { platform: 'qq', accountId: '9', instance: 'chat_main', conversation: 'qq:9:group:33',
    conversationName: 'qq', conversationType: 'group', actor: 'qq:user:1', actorName: 'user', own: false, addressed: false, attention: 'normal' } as const;
  const event = store.receive({ key: 'group', kind: 'message', source, at: halfPast, text: 'Hello', payload: {} }, true)!;
  store.writeMemory({ kind: 'note', title: 'Notes', importance: 4, sources: [event.id],
    content: 'user / qq:user:1 / 1. qq / qq:9:group:33 / 33. qq:user:1. Also 72 and telegram:user:72.' }, true);
  for (const format of ['html', 'markdown'] as const) {
    const { body } = reader.exportChronicle({ day, format, includeSocial: false });
    assert.match(body, /朋友 #1 \/ 朋友 #1 \/ 朋友 #1\. 群聊 A \/ 群聊 A \/ 群聊 A\. 朋友 #1\./);
    assert.match(body, /Also 朋友 #2 and 朋友 #2\./);
    assert.doesNotMatch(body, /qq:|user:|group:|朋友 #朋友/);
  }
});

test('anonymous journals match Latin names at word boundaries and keep unspaced Chinese names and full references', t => {
  const { store, database } = fixture(t);
  const reader = new LifeReader(database, { timeZone });
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const sources = [['Alice', 'Li'], ['Bob', '小明'], ['Cam', 'Éva']].map(([id, actorName]) => store.receive({
    key: 'local-' + id, kind: 'message', text: 'Hi', at: halfPast, payload: {},
    source: { platform: 'local', accountId: 'user', instance: 'local_main', conversation: 'local:user:group:main',
      conversationName: 'main', conversationType: 'group', actor: 'local:user:' + id, actorName, own: false, addressed: false, attention: 'normal' },
  }, true)!.id);
  store.writeMemory({ kind: 'note', title: 'Journal', importance: 4, sources, content: [
    'Today we remain outside the main hall to maintain a small library.',
    'Li said @Li, list it in main. Meet at #main.',
    '和Li聊天，和小明一起。Éva met Évaluation. _Li Li2 ١Li éLi Lié.',
    'local:user:group:SunlitRoom local:user:Alice:hello',
  ].join('\n') }, true);
  for (const format of ['html', 'markdown'] as const) {
    const { body } = reader.exportChronicle({ day, format, anonymize: true, includeSocial: false });
    assert.match(body, /Today we remain outside the Group A hall to maintain a small library\./);
    assert.match(body, /Friend #1 said @Friend #1, list it in Group A\. Meet at #Group A\./);
    assert.match(body, /和Friend #1聊天，和Friend #2一起。Friend #3 met Évaluation\./);
    assert.match(body, /_Li Li2 ١Li éLi Lié\./);
    assert.match(body, /Group B Friend #1:hello/);
    assert.doesNotMatch(body, /local:|SunlitRoom|小明/);
  }
});

test('an account named user does not split an unseen conversation into a person and a room name', t => {
  const { reader, store, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  store.writeMemory({ kind: 'note', title: 'Journal', importance: 4, sources: [message(midnight - 1).id],
    content: 'In local:user:group:SunlitRoom with qq:user:12345. Again conversation:local:user:group:SunlitRoom.' }, true);
  for (const format of ['html', 'markdown'] as const) {
    const { body } = reader.exportChronicle({ day, format });
    assert.doesNotMatch(body, /SunlitRoom|12345|local:|qq:/);
    assert.match(body, /In 群聊 A with 朋友 #1\. Again 群聊 A\./);
  }
});

test('anonymous journals distinguish conversations from people followed by a colon and prose', t => {
  const { database, store, message } = fixture(t);
  const reader = new LifeReader(database, { timeZone });
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  store.writeMemory({ kind: 'note', title: 'Journal', importance: 4, sources: [message(midnight - 1).id],
    content: 'local:user:group:SunlitRoom local:user:Amber:收到 local:user:Alice:hello local:user:Amber:again' }, true);
  for (const format of ['html', 'markdown'] as const) {
    const { body } = reader.exportChronicle({ day, format });
    assert.doesNotMatch(body, /SunlitRoom|Amber|Alice|local:/);
    assert.match(body, /Group A Friend #1:收到 Friend #2:hello Friend #1:again/);
  }
});

test('only opt-in thumbnails fit in the aggregate 4 MiB data URI budget', async t => {
  const { reader, drawing, library } = fixture(t);
  const works = await Promise.all([drawing(halfPast), drawing(halfPast + 1), drawing(halfPast + 2)]);
  // Give the first two thumbnails a combined encoded size above the budget.
  for (const work of works.slice(0, 2)) {
    const path = join(library.dir, 'thumbnails', `${work.id.slice(8)}.webp`);
    writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.alloc(1_700_000)]));
  }
  const { body } = reader.exportChronicle({ day, includeImages: true });
  const images = body.match(/data:image\/webp;base64,[^"]+/g) ?? [];
  assert.equal(images.length, 2);
  assert.ok(images.join('').length <= 4 * 1024 * 1024);
  assert.doesNotMatch(reader.exportChronicle({ day, format: 'markdown', includeImages: true }).body, /data:image/);
});

test('inline previews reject linked files, linked thumbnail directories and a linked gallery root', async t => {
  const { dir, reader, drawing, library } = fixture(t);
  const work = await drawing(halfPast);
  const thumbnails = join(library.dir, 'thumbnails');
  const file = join(thumbnails, `${work.id.slice(8)}.webp`);
  const outside = join(dir, 'other.webp');
  const render = () => reader.exportChronicle({ day, includeImages: true }).body;
  const preview = readFileSync(file);
  assert.ok(render().includes(`data:image/webp;base64,${preview.toString('base64')}`));
  renameSync(file, outside);
  symlinkSync(outside, file);
  assert.doesNotMatch(render(), /data:image/);
  rmSync(file);
  renameSync(outside, file);
  const other = join(dir, 'outside');
  renameSync(thumbnails, other);
  symlinkSync(other, thumbnails, 'dir');
  assert.doesNotMatch(render(), /data:image/);
  rmSync(thumbnails);
  renameSync(other, thumbnails);
  linkSync(file, outside);
  assert.doesNotMatch(render(), /data:image/);
  rmSync(outside);
  renameSync(library.dir, other);
  symlinkSync(other, library.dir, 'dir');
  const body = render();
  assert.doesNotMatch(body, /data:image/);
  assert.match(body, /Evening light/);
});

test('a thumbnail replaced after inspection cannot supply different bytes to the export', async t => {
  const { dir, reader, drawing, library } = fixture(t);
  const work = await drawing(halfPast);
  const file = join(library.dir, 'thumbnails', `${work.id.slice(8)}.webp`);
  const replacement = join(dir, 'replacement.webp');
  writeFileSync(replacement, Buffer.concat([readFileSync(file), Buffer.from('unrelated image data')]));
  const inspect = fs.lstatSync;
  let swapped = false;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const result = inspect(path, options);
    if (path === file && !swapped) {
      swapped = true;
      renameSync(replacement, file);
    }
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { body } = reader.exportChronicle({ day, includeImages: true });
  assert.ok(swapped);
  assert.doesNotMatch(body, /data:image/);
  assert.match(body, /Evening light/);
});

test('thumbnail inspection distinguishes 64-bit NTFS-style inodes that collide in IEEE-754 Number', async t => {
  const { reader, drawing, library } = fixture(t);
  const work = await drawing(halfPast);
  const file = join(library.dir, 'thumbnails', `${work.id.slice(8)}.webp`);
  const beforeIno = 0x0040_0000_0001_2344n;
  const afterIno = 0x0040_0000_0001_2345n;
  assert.notEqual(beforeIno, afterIno);
  assert.equal(Number(beforeIno), Number(afterIno));
  const realLstat = fs.lstatSync;
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  const realClose = fs.closeSync;
  const withIno = <T extends fs.Stats | fs.BigIntStats>(stat: T, ino: bigint, bigint?: boolean): T =>
    Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: bigint ? ino : Number(ino) });
  let targetFd: number | undefined;
  let fstatIno = afterIno;
  let inspected = 0;
  let checkedFd = 0;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const result = realLstat(path, options);
    if (result && path === file) {
      inspected++;
      return withIno(result, beforeIno, options?.bigint);
    }
    return result;
  });
  t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = realOpen(path, flags, mode);
    if (path === file) targetFd = fd;
    return fd;
  });
  t.mock.method(fs, 'fstatSync', (fd: number, options?: fs.StatOptions) => {
    const result = realFstat(fd, options);
    if (fd === targetFd) {
      checkedFd++;
      return withIno(result, fstatIno, options?.bigint);
    }
    return result;
  });
  t.mock.method(fs, 'closeSync', (fd: number) => {
    if (fd === targetFd) targetFd = undefined;
    realClose(fd);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const rejected = reader.exportChronicle({ day, includeImages: true }).body;
  assert.equal(inspected, 1);
  assert.equal(checkedFd, 1);
  assert.doesNotMatch(rejected, /data:image/);
  assert.match(rejected, /Evening light/);

  fstatIno = beforeIno;
  const accepted = reader.exportChronicle({ day, includeImages: true }).body;
  assert.equal(inspected, 2);
  assert.equal(checkedFd, 3);
  assert.match(accepted, /data:image\/webp;base64,/);
});

test('a missing thumbnail never exposes the original WebP in a shareable document', async t => {
  const { reader, drawing, library } = fixture(t);
  const first = await drawing(halfPast);
  const bytes = readFileSync(join(library.dir, 'thumbnails', `${first.id.slice(8)}.webp`));
  library.delete(first.id, first.revision);
  const id = `drawing:${randomUUID()}`;
  await library.save(id, bytes, 'webp', { prompt: 'Never share the original', model: 'test', createdAt: halfPast, sources: [] });
  rmSync(join(library.dir, 'thumbnails', `${id.slice(8)}.webp`));
  assert.ok(library.image(id, true));
  assert.equal(reader.chronicle({ day }).summary.stats.drawingsCreated, 1);
  assert.doesNotMatch(reader.exportChronicle({ day, includeImages: true }).body, /data:image|Never share the original/);
});

test('authenticated exports redact bare session, overridden file and short credentials even without anonymization', async t => {
  const { dir, database, store, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const token = 'temporarySession83';
  const env = { WEBUI_TOKEN: 'privateAccess52', MODEL_API_KEY: 'privateAccess52LongerKey', CHRONICLE_REVIEW_KEY: 'reviewValue91',
    CHRONICLE_APP_KEY: 'appValue72', CHRONICLE_APP_COOKIE: 'offlineCookie42', CHRONICLE_DISABLED: '' };
  const previous = process.env;
  process.env = { ...previous, ...env };
  t.after(() => { process.env = previous; });
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ database, timeZone, identity: { name: `Nova ${token}` },
    model: { apiKeyEnv: 'MODEL_API_KEY' }, review: { model: { apiKeyEnv: 'CHRONICLE_REVIEW_KEY' } },
    apps: { offline: { tokenEnv: 'CHRONICLE_APP_KEY', settings: { cookieEnv: 'CHRONICLE_APP_COOKIE' } } } }));
  const event = message(halfPast);
  store.receive({ key: 'offline', kind: 'app:offline:reading', at: halfPast, text: '',
    payload: { result: { title: `Article ${env.CHRONICLE_APP_COOKIE}` } } });
  store.writeMemory({ kind: 'note', title: `Journal ${env.CHRONICLE_REVIEW_KEY}`, importance: 6, sources: [event.id],
    content: `Today ${env.WEBUI_TOKEN} ${env.MODEL_API_KEY} ${token} cookieValue<&>37 ${env.CHRONICLE_APP_KEY}
Stored oldFileValue82 disabledValue94 (k9.+) Ax9qL ember remember the embers` }, true);
  const { server } = await startTestWebUi(t, configPath, token);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: {
    SAVED_COOKIE: 'cookieValue<&>37', SHORT: 'Today', MODEL_API_KEY: 'oldFileValue82', CHRONICLE_DISABLED: 'disabledValue94',
    SHORT_PIN: 'Ax9qL', SHORT_SYMBOLS: 'k9.+', SHORT_WORD: 'ember',
  }, changes: [] }));
  for (const format of ['html', 'markdown']) for (const flag of ['', '&anonymize=true', '&anonymize=false']) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/chronicle/export?day=${day}&format=${format}${flag}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!/temporarySession83|privateAccess52|LongerKey|reviewValue91|cookieValue|appValue72|offlineCookie42/.test(body), `${format}${flag} leaked a credential`);
    assert.match(body, /Nova &lt;REDACTED&gt;/);
    assert.match(body, /Article &lt;REDACTED&gt;/);
    assert.match(body, /Journal &lt;REDACTED&gt;/);
    assert.match(body, /Today(?: &lt;REDACTED&gt;){5}/);
    assert.doesNotMatch(body, /oldFileValue82|disabledValue94|k9\.\+|Ax9qL|\bember\b/);
    assert.match(body, /Stored (?:&lt;REDACTED&gt; ){2}\(&lt;REDACTED&gt;\) (?:&lt;REDACTED&gt; ){2}remember the embers/);
  }
});

for (const token of ['Z', 'A7', 'That']) test(`authenticated exports hide a standalone ${token.length}-character session token even if ordinary credentials would keep it`, async t => {
  const { dir, database, store, message } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ database, timeZone: 'Asia/Shanghai', identity: { name: `Nova ${token}` } }));
  store.writeMemory({ kind: 'note', title: 'A day outside', importance: 6, sources: [message(halfPast).id],
    content: `Standalone ${token} (${token})\ntoken=${token}\nToday the weather was fine and a${token}b stayed intact.` }, true);
  const { server } = await startTestWebUi(t, configPath, token);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const format of ['html', 'markdown']) for (const anonymize of [true, false]) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/chronicle/export?day=${day}&format=${format}&anonymize=${anonymize}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!new RegExp(`\\b${token}\\b`).test(body), `${format}, anonymize=${anonymize} leaked a session token`);
    assert.match(body, /Nova &lt;REDACTED&gt;/);
    assert.match(body, /Standalone &lt;REDACTED&gt; \(&lt;REDACTED&gt;\)/);
    assert.ok(body.includes(`Today the weather was fine and a${token}b stayed intact`));
  }
});

test('authenticated offline GETs use fresh settings, static gallery files and a read-only life database', async t => {
  const { dir, database, store, message, drawing } = fixture(t);
  const work = await drawing(halfPast);
  message(halfPast);
  store.close();
  const configPath = join(dir, 'config.json');
  const config = { database, identity: { name: 'Nova' }, timeZone: 'Asia/Shanghai', apps: { trap: { enabled: true } } };
  writeFileSync(configPath, JSON.stringify(config));
  const appDir = join(dir, 'apps', 'trap');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'index.mjs'), `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(dir, 'executed'))}, 'executed')`);
  const before = readFileSync(database);
  const timestamp = statSync(database).mtimeMs;
  const token = 'chronicle-synthetic-token';
  const web = new TestWebUi(configPath, token, TestWebUi.paths(configPath));
  const server = await web.listen('127.0.0.1', 0);
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const root = `http://127.0.0.1:${address.port}`;
    const get = (path: string) => fetch(root + path, { headers: { Authorization: `Bearer ${token}` } });
    for (const path of ['/api/chronicle', '/api/chronicle/days', '/api/chronicle/export']) {
      assert.equal((await fetch(root + path)).status, 401);
    }
    const index = await get('/api/chronicle/days?limit=1');
    assert.equal(index.status, 200);
    assert.deepEqual(await index.json(), [{ day, totalItems: 2, socialCount: 1, drawingCount: 1, diaryCount: 0, lifeWakeCount: 0, growthCount: 0 }]);
    const response = await get(`/api/chronicle?day=${day}&includeFiction=false&includeSocial=false`);
    assert.equal(response.status, 200);
    const report = await response.json() as ReturnType<LifeReader['chronicle']>;
    assert.equal(report.items.length, 1);
    assert.equal(report.summary.identityName, 'Nova');
    assert.equal(report.summary.timeZone, 'Asia/Shanghai');
    assert.equal(report.items[0]?.kind, 'drawing');
    assert.equal((await get(report.items[0]!.thumbnailUrl)).status, 200);
    const page = await get(`/api/chronicle/export?day=${day}&includeImages=true`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('content-disposition'), `attachment; filename="qiuyue-chronicle-${day}.html"`);
    assert.match(page.headers.get('content-type')!, /^text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    assert.match(html, /Actual Experience/);
    assert.match(html, /data:image\/webp;base64,/);
    assert.doesNotMatch(html, /Private Circle|987654321|1122334455|Private prompt/);
    const md = await get(`/api/chronicle/export?day=${day}&format=markdown&anonymize=true`);
    assert.equal(md.headers.get('content-disposition'), `attachment; filename="qiuyue-chronicle-${day}.md"`);
    assert.match(md.headers.get('content-type')!, /^text\/markdown/);
    assert.match(await md.text(), /# Nova · Life Chronicle/);
    assert.ok(!html.includes(work.id));
    for (const path of ['/days?limit=-1', '?day=2026-02-31', '/export?day=now', '/export?format=txt', '/export?anonymize=typo']) {
      assert.equal((await get(`/api/chronicle${path}`)).status, 400);
    }
    writeFileSync(configPath, JSON.stringify({ ...config, timeZone: 'America/Los_Angeles' }));
    assert.equal(((await (await get(`/api/chronicle?day=${day}`)).json()) as { items: unknown[] }).items.length, 0);
    assert.equal(existsSync(join(dir, 'executed')), false);
    assert.deepEqual(readFileSync(database), before);
    assert.equal(statSync(database).mtimeMs, timestamp);
  } finally {
    await web.closeServer(server);
  }
});

test('an empty installation can browse and export without creating a database', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chronicle-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'missing.sqlite');
  const reader = new LifeReader(path);
  assert.deepEqual(reader.forgetRevision(), { dbId: '', forgetSeq: 0, lastForgetTraceId: 0 });
  assert.deepEqual(new LifeReader(':memory:').forgetRevision(), reader.forgetRevision());
  assert.deepEqual(reader.chronicleDays(), []);
  assert.deepEqual(reader.chronicle({ day }).items, []);
  assert.match(reader.exportChronicle({ day }).body, /A quiet day/);
  assert.equal(existsSync(path), false);
});

test('chronicle drawing previews open an in-page lightbox instead of target=_blank and activity feed external image links use desktop openExternalUrl', async t => {
  const { reader, store, drawing } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: halfPast });
  const work = await drawing(halfPast);
  store.receive({ key: 'gen-lightbox', kind: 'app:drawing:drawing', text: 'prompt', at: halfPast, payload: { data: { drawingId: work.id } } });

  const { root, mount, show, click, window } = mountChronicle(t, url => {
    if (url.startsWith('/api/chronicle/days')) return Response.json(reader.chronicleDays());
    return Response.json(reader.chronicle({ day }));
  });
  await show();
  assert.equal(root.querySelector('.chron-art a[target="_blank"]'), null, 'chronicle drawing must not use target=_blank');
  await click('.chron-art-preview');
  assert.ok(root.querySelector('.feed-lightbox img')?.getAttribute('src')?.includes('/api/gallery/'));
  assert.ok(root.querySelector('.feed-lightbox a[download]'));

  // ActivityFeed external chat image lightbox routes through Tauri IPC open_external_url on desktop
  const invoked: Array<{ cmd: string; args: unknown }> = [];
  (window as any).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: unknown) => {
      invoked.push({ cmd, args });
      return null;
    },
  };
  const { ActivityFeed } = await import('../src/webui/public/activity-feed.js' as any);
  await act(() => {
    render(html`<${ActivityFeed} items=${[{
      id: 'ext-img-1',
      at: halfPast,
      type: 'environment',
      title: 'Message',
      sender: 'Lin',
      state: 'processed',
      message: { direction: 'incoming', parts: [{ kind: 'image', url: 'https://cdn.example.com/photo.png', text: 'Photo' }] },
    }]} />`, mount);
  });
  await act(() => setImmediate());
  await click('.feed-picture');
  assert.equal(root.querySelector('.feed-lightbox a[target="_blank"]'), null, 'activity feed lightbox must not use raw target=_blank');
  await click('.feed-lightbox .modal-foot button.link');
  assert.deepEqual(invoked, [{ cmd: 'open_external_url', args: { url: 'https://cdn.example.com/photo.png' } }]);
});

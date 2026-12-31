import { legacyV04 } from './legacy-v04/store.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stageDrawingOriginal } from './drawing-recovery.js';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Store } from '../src/store.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { GalleryRecall } from '../src/apps/gallery/index.js';
import { Drawings } from '../src/apps/drawing/index.js';
import { LifeReader } from '../src/webui/reader.js';
import { loadConfig, resolveDrawingsDirectory } from '../src/config.js';
import { createBackup, restoreBackup } from '../src/backup.js';
import { handleControl, requestControl, serveControl } from '../src/control.js';
import { runCli } from '../src/cli.js';
import { deferred, event, toPublishedInboundEvent } from './helpers.js';
import { drawingCleanupPending, recordDrawingFile, retryDrawingCleanup } from '../src/store/drawing-files.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWP4/eMzQcQwqohhEAYBAAyyoXAZ6dyqAAAAAElFTkSuQmCC', 'base64');
const drawing = () => 'drawing:' + crypto.randomUUID();
const marker = '雾港 H7';
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
function setup(t: TestContext, nested = false) {
  const dir = mkdtempSync(join(tmpdir(), 'forget-drawings-'));
  const path = join(dir, 'config.json');
  writeFileSync(join(dir, 'persona.md'), 'Synthetic life');
  writeFileSync(path, JSON.stringify({
    personaFile: 'persona.md', database: 'data/life.sqlite', socket: 'data/control.sock',
    appsDirectory: 'apps', appsDataDirectory: 'data/apps', credentialsFile: 'credentials.json',
    model: { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'MODEL_API_KEY' },
    apps: { gallery: false, drawing: false },
  }));
  const config = loadConfig(path);
  const store = new Store(config.database, true);
  const gallery = new DrawingLibrary(store.db, nested ? join(dir, "root", "images") : resolveDrawingsDirectory(config, dir));
  gallery.initialize();
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const save = async (sources: string[], parent?: string, prompt = marker) => {
    const id = drawing();
    await gallery.save(id, png, 'png', {
      prompt, model: 'test', createdAt: Date.now(), sources: gallery.sources(sources),
      ...(parent ? { references: [{ drawingId: parent }] } : {}),
    });
    return id;
  };
  const file = (id: string) => join(gallery.dir, id.slice(8) + '.png');
  const thumb = (id: string) => join(gallery.dir, 'thumbnails', id.slice(8) + '.webp');
  const confirm = (root: string) => ({ planVersion: legacyV04(store).forgetPreview(root).planVersion, deleteDrawings: true });
  const note = (...sources: string[]) => store.writeMemory({ kind: 'note', title: marker, content: marker, importance: 5, sources }, false);
  const receipt = (kind: string, payload: Record<string, unknown>, key: string = crypto.randomUUID()) =>
    store.receive({ key, kind, text: marker, payload, at: Date.now() }, true)!;
  return { dir, path, config, store, gallery, save, file, thumb, confirm, note, receipt };
}

function legacyDrawingCleanup(database: string, root: string) {
  const store = new Store(database);
  try {
    const writer = legacyV04(store);
    const preview = writer.forgetPreview(root);
    writer.forget(root, { planVersion: preview.planVersion, deleteDrawings: true });
    return { preview, pending: drawingCleanupPending(store.db) };
  } finally { store.close(); }
}

test('memory controls leave receipts, unfinished work, drawings and their original sources intact', async t => {
  const { store, gallery, save, receipt, file } = setup(t);
  const source = event(store, marker);
  const memory = store.writeMemory({ kind: 'experience', title: marker, content: source.text, sources: [source.id], importance: 5 }, false);
  const art = await save([memory.id]);
  const original = hash(file(art));
  const delivered = receipt('drawing', { origin: 'self', drawingId: art }, art);
  const unfinished = { [drawing()]: { sources: [memory.id], prompt: marker } };
  store.setSetting('drawingsUnderWay', unfinished);
  for (const command of ['weaken', 'retire', 'restore', 'correct']) {
    handleControl(store, { args: ['memory', command, memory.id, ...(command === 'correct' ? ['Revised'] : [])] });
    assert.ok(store.event(source.id) && store.event(delivered.id) && store.memory(memory.id));
    assert.ok(gallery.get(art));
    assert.equal(hash(file(art)), original);
    assert.deepEqual(store.setting('drawingsUnderWay'), unfinished);
    assert.equal(drawingCleanupPending(store.db), false);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tombstones').get()!.n, 0);
  }
});

test('mixed sources remove the work and its edits, never the parent, sibling, bystander or same-chat control', async t => {
  const { store, gallery, save, file, thumb, confirm, receipt, note } = setup(t);
  const a = event(store, marker), b = event(store, 'same actor');
  const parent = await save([b.id], undefined, 'parent');
  const sibling = await save([b.id], parent, 'other');
  const hashes = [parent, sibling].map(id => hash(file(id)));
  const independent = note(b.id);
  const unrelated = store.updatePursuit({ title: 'keep', progress: 'keep', fictional: false }, [b.id], true);
  const original = await save([a.id, b.id], parent);
  const edit = await save([b.id], original);
  const residue = await save([b.id], edit);
  gallery.update(edit, { archived: true });
  gallery.delete(residue, 1);
  const old = receipt('drawing', { origin: 'self', drawingId: original }, original);
  const app = receipt('app:gallery:drawing', { data: { drawingId: edit } }, 'app:gallery:event:' + edit);
  const follow = note(old.id, app.id, b.id);
  const derived = note(follow.id);
  const pursuit = store.updatePursuit({ title: marker, progress: marker, fictional: false }, [b.id, derived.id], true);
  const failed = drawing();
  const failure = receipt('app:drawing:drawing', { origin: 'self', sources: [a.id], data: { drawingId: failed, sources: [b.id], error: 'paint refusal detail' } });
  store.log('app_log', { message: 'Painter returned paint refusal detail' });
  const failedNote = note(failure.id);
  const spoof = receipt('app:unrelated:drawing', { data: { drawingId: parent, sources: [a.id] } });
  const plan = legacyV04(store).forgetPreview(a.id);
  assert.deepEqual(plan.drawings, { active: [original], archived: [edit], deleted: [residue], total: 3 });
  assert.ok(!legacyV04(store).forgetPlan(app.id).includes(original));
  for (const id of [follow.id, derived.id, pursuit.id, failedNote.id, failure.id]) assert.ok(plan.affectedIds.includes(id));
  legacyV04(store).forget(a.id, confirm(a.id));
  assert.ok(store.event(b.id) && store.event(spoof.id) && store.memory(independent.id));
  assert.doesNotMatch(JSON.stringify(store.logs()), /paint refusal detail/);
  assert.deepEqual(store.pursuits(), [unrelated]);
  assert.deepEqual([parent, sibling].map(id => hash(file(id))), hashes);
  for (const id of [original, edit, residue]) {
    assert.equal(gallery.get(id), undefined);
    assert.ok(!existsSync(file(id)) && !existsSync(thumb(id)));
  }
});

test('wake bridges survive missing source links and the in-view budget never resets across a drawing or memory', async t => {
  const { store, save, note, receipt, confirm } = setup(t);
  const a = event(store, marker);
  const plan = store.schedule(marker, 'commitment', Date.now() - 10, [a.id]);
  store.enqueueDue();
  const due = String(store.db.prepare('SELECT id FROM events WHERE source_key=?').get(plan.id)!.id);
  store.finishWake(plan.id, 'done');
  store.db.prepare('DELETE FROM sources WHERE owner_id=?').run(due);
  assert.ok(legacyV04(store).forgetPlan(due).includes(plan.id));
  assert.ok(!legacyV04(store).forgetPlan(due).includes(a.id));
  const work = await save([due]);
  const result = receipt('app:drawing:drawing', { data: { drawingId: work, sources: [due] } });
  const diary = note(result.id);
  const next = store.schedule('second', 'life', Date.now() - 5, [diary.id]);
  const alsoDirect = store.schedule('direct', 'life', Date.now() + 5000, [diary.id, a.id]);
  store.enqueueDue();
  const nextDue = String(store.db.prepare('SELECT id FROM events WHERE source_key=?').get(next.id)!.id);
  const later = note(nextDue);
  const direct = note(diary.id, a.id);
  const strong = store.schedule('stronger arrival', 'life', Date.now() + 5000, [direct.id]);
  const gone = legacyV04(store).forget(a.id, confirm(a.id));
  for (const id of [plan.id, due, work, result.id, diary.id, strong.id, alsoDirect.id]) assert.ok(gone.includes(id), id);
  assert.deepEqual(store.wakes().map(w => w.id), [next.id]);
  assert.ok(store.event(nextDue) && store.memory(later.id));
});

test('only explicit program copies and structured media are redacted, preserving unknown outcomes and replay protection', async t => {
  const { store, save, receipt, note, confirm } = setup(t);
  const source = event(store, marker);
  const art = await save([source.id]);
  const memory = note(source.id);
  const correction = receipt('operator_correction', { supersedes: memory.id });
  const revision = receipt('memory_revision', { withdrawn: [{ id: memory.id, title: marker }] });
  const review = receipt('memory_maintenance', { revisit: [memory.id] });
  const child = note(review.id);
  const shared = store.beginAction('shared', 'send', { media: [art], caption: marker }, []).action;
  store.finishAction(shared.id, 'unknown', { message: marker });
  const linked = store.beginAction('linked', 'send', { text: marker }, []).action;
  store.linkEventSources(linked.id, [source.id]);
  const sent = store.beginAction('receipt', 'send', { text: 'caption' }, []).action;
  store.finishAction(sent.id, 'unknown', { media: [{ ref: art }], caption: marker });
  store.resolveUnknownAction({ actionId: sent.id, status: 'success', reasonCode: 'confirmed_remote_effect', evidence: marker, operator: 'cli' });
  const mention = store.beginAction('mention', 'send', { text: art }, []).action;
  store.log('app_log', { message: 'Copied ' + marker });
  store.log('recall_error', { memoryId: memory.id, message: 'private diagnostic' });
  store.log('app_log', { message: 'keep this message' });
  store.log('thought_xray', { title: marker });
  const gone = legacyV04(store).forget(source.id, confirm(source.id));
  for (const id of [child.id, review.id, correction.id, revision.id]) assert.ok(gone.includes(id));
  for (const id of [shared.id, linked.id, sent.id]) assert.deepEqual(store.actionById(id)?.result, { redacted: true });
  assert.equal(store.actionById(shared.id)?.status, 'unknown');
  assert.equal(store.beginAction('retry', 'send', shared.args, []).fresh, false);
  assert.deepEqual(store.actionById(mention.id)?.args, { text: art });
  assert.doesNotMatch(JSON.stringify(store.logs()), /雾港 H7|private diagnostic/);
  assert.match(JSON.stringify(store.logs()), /keep this message/);
  assert.equal(store.db.prepare('SELECT evidence FROM action_resolutions').get()!.evidence, '[redacted]');
});

test('a changed work revision, pending job or local rewrite scope invalidates authorization without touching the root', async t => {
  const { store, gallery, save, confirm, file } = setup(t);
  const a = event(store, marker);
  const first = await save([a.id]);
  const original = confirm(a.id);
  assert.throws(() => legacyV04(store).forget(a.id, { planVersion: original.planVersion }), /preview/);
  assert.throws(() => legacyV04(store).forget(a.id, { deleteDrawings: true }), /preview/);
  gallery.update(first, { title: 'changed' });
  assert.throws(() => legacyV04(store).forget(a.id, original), /preview/);
  const beforeJob = confirm(a.id);
  const pending = drawing(), keep = drawing();
  const job = { prompt: marker, sources: [a.id], startedAt: 1, context: [] };
  for (const key of ['app:drawing:drawingsUnderWay', 'drawingsUnderWay']) store.setSetting(key, { [pending]: job, [keep]: { ...job, sources: [], prompt: 'keep' } });
  assert.throws(() => legacyV04(store).forget(a.id, beforeJob), /preview/);
  assert.deepEqual(legacyV04(store).forgetPreview(a.id).pendingDrawingTasks, [pending]);
  const beforeAction = confirm(a.id);
  store.beginAction('new', 'text', { text: marker }, [a.id]);
  assert.throws(() => legacyV04(store).forget(a.id, beforeAction), /preview/);
  assert.ok(store.event(a.id) && existsSync(file(first)));
  assert.equal(store.setting('forgetSeq', 0), 0);
  const valid = confirm(a.id);
  event(store, 'unrelated');
  legacyV04(store).forget(a.id, valid);
  for (const key of ['app:drawing:drawingsUnderWay', 'drawingsUnderWay']) assert.deepEqual(Object.keys(store.setting<object>(key)), [keep]);
});

for (const phase of ['statement', 'commit']) test(`forget rolls back on ${phase} failure before any filesystem work or notification`, async t => {
  const { store, save, note, confirm, file, thumb, gallery } = setup(t);
  const a = event(store, marker), diary = note(a.id);
  const art = await save([a.id]);
  const db = store.db;
  if (phase === 'commit') db.exec(`CREATE TABLE late_failure (id TEXT REFERENCES events(id) DEFERRABLE INITIALLY DEFERRED);
    INSERT INTO late_failure SELECT id FROM events`);
  else db.exec("CREATE TRIGGER fail_forget BEFORE INSERT ON trace WHEN new.kind='memory_forgotten' BEGIN SELECT RAISE(ABORT,'SQL failure'); END");
  let notices = 0;
  store.subscribe(() => notices++);
  const version = confirm(a.id);
  assert.throws(() => legacyV04(store).forget(a.id, version), phase === 'commit' ? /FOREIGN KEY/ : /SQL failure/);
  assert.ok(store.event(a.id) && store.memory(diary.id) && gallery.get(art));
  assert.ok(db.prepare('SELECT 1 FROM memories_fts WHERE id=?').get(diary.id));
  assert.equal(store.setting('forgetSeq', 0), 0);
  assert.equal(store.settings().generation, 0);
  assert.equal(notices, 0);
  assert.ok(existsSync(file(art)) && existsSync(thumb(art)));
  assert.equal(drawingCleanupPending(db), false);
  assert.equal(db.prepare('SELECT 1 FROM tombstones').get(), undefined);
});

test('a failed unlink revokes access and blocks all backups until an offline command retries with Gallery disabled', async t => {
  const { dir, store, gallery, config, path, save, file, thumb } = setup(t);
  const before = createBackup(path, config, join(dir, 'before'));
  const root = event(store, marker);
  const art = await save([root.id]);
  const temp = file(art) + '.' + crypto.randomUUID() + '.tmp';
  writeFileSync(temp, png);
  // This legacy queue already has a proof for the orphan and the original.
  recordDrawingFile(store.db, art, temp, png, basename(temp));
  const preview = legacyV04(store).forgetPreview(root.id);
  const original = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (name: string) => {
    if (name === file(art)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original(name);
  });
  syncBuiltinESMExports();
  try {
    legacyV04(store).forget(root.id, { planVersion: preview.planVersion, deleteDrawings: true });
    assert.equal(drawingCleanupPending(store.db), true);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(gallery.image(art), undefined);
  assert.equal(new LifeReader(config.database).drawingImage(gallery.dir, art), undefined);
  assert.equal(store.event(root.id), undefined);
  assert.ok(existsSync(file(art)) && drawingCleanupPending(store.db));
  store.setSetting('appsForgetCleanupSeq', store.setting('forgetSeq'));
  assert.throws(() => createBackup(path, config, join(dir, 'hot'), undefined, store), /drawing forget cleanup/);
  store.close();
  assert.throws(() => createBackup(path, config, join(dir, 'cold')), /drawing forget cleanup/);
  assert.throws(() => restoreBackup(before.backupDir, path), /drawing forget cleanup/);
  await requestControl(config, { args: ['status'] }, path);
  for (const name of [file(art), thumb(art), temp]) assert.equal(existsSync(name), false);
  await requestControl(config, { args: ['status'] }, path);
  assert.ok(createBackup(path, config, join(dir, 'clean')).backupDir);
});

test('an untrusted symlink is never followed, including on retry', async t => {
  const { store, file, save, confirm, dir } = setup(t);
  const a = event(store, marker), id = await save([a.id]);
  const outside = join(dir, 'unrelated');
  writeFileSync(outside, 'keep');
  rmSync(file(id));
  symlinkSync(outside, file(id));
  legacyV04(store).forget(a.id, confirm(a.id));
  retryDrawingCleanup(store.db);
  assert.ok(drawingCleanupPending(store.db));
  assert.equal(readFileSync(outside, 'utf8'), 'keep');
  assert.ok(fs.lstatSync(file(id)).isSymbolicLink());
  rmSync(file(id));
  retryDrawingCleanup(store.db);
  assert.equal(drawingCleanupPending(store.db), false);
});

test('late generation, preview, recovery and embedding cannot resurrect forgotten work', async t => {
  const { store, gallery, file, thumb, confirm, save } = setup(t);
  const job = deferred<Buffer>(), embedding = deferred<Float32Array[]>();
  let signal: AbortSignal | undefined;
  const drawings = new Drawings(store, { model: 'delayed', paint: async (_, s) => { signal = s; return job.promise; } }, gallery.dir);
  const a = event(store, marker);
  const task = drawings.start(marker, [a.id]).drawingId;
  assert.deepEqual(legacyV04(store).forgetPreview(a.id).pendingDrawingTasks, [task]);
  assert.throws(() => legacyV04(store).forget(a.id), /preview/);
  const old = store.setting<any>('drawingsUnderWay');
  const art = await save([a.id]);
  const recall = new GalleryRecall(gallery, { model: 'delayed', embed: async () => embedding.promise, queries: () => [] }, store, 0.5);
  recall.index();
  const inPreview = drawing();
  const preview = gallery.save(inPreview, png, 'png', { createdAt: Date.now(), model: 'fake', prompt: marker, sources: [{ id: a.id }] });
  assert.ok(existsSync(file(inPreview)));
  legacyV04(store).forget(a.id, confirm(a.id));
  assert.ok(signal?.aborted);
  job.resolve(png);
  embedding.resolve([new Float32Array([1, 0])]);
  await Promise.all([drawings.idle(), recall.idle(), preview]);
  store.setSetting('drawingsUnderWay', old);
  await drawings.recover();
  await drawings.recover();
  assert.deepEqual(store.setting('drawingsUnderWay'), {});
  for (const id of [task, art, inPreview]) {
    assert.equal(gallery.get(id), undefined);
    assert.equal(existsSync(file(id)) || existsSync(thumb(id)), false);
    assert.equal(store.db.prepare('SELECT 1 FROM events WHERE source_key=?').get(id), undefined);
    assert.equal(store.db.prepare('SELECT 1 FROM gallery_vectors WHERE drawing_id=?').get(id), undefined);
    for (const key of [id, 'app:drawing:event:' + id, 'app:gallery:event:' + id]) {
      assert.equal(store.receive({ key, kind: 'drawing', text: marker, payload: { drawingId: id }, at: Date.now() }), undefined);
    }
  }
  await recall.stop();
  await drawings.stop();
});

for (const online of [false, true]) test(`CLI ${online ? 'online' : 'offline'} rejects obsolete forget commands without modifying messages or drawings`, async t => {
  const { store, config, path, save, file } = setup(t);
  const root = event(store, marker), id = await save([root.id]);
  const plain = event(store, 'ordinary');
  const server = online ? await serveControl(config.socket, req => handleControl(store, req, undefined, undefined, { config, configPath: path }),
    undefined, { configPath: path, database: config.database }) : undefined;
  if (!online) store.close();
  const run = (which: string, ...args: string[]) => runCli(['memory', 'forget', which, '--config', path, ...args], { log: () => {} });
  try {
    await assert.rejects(run(root.id), /memory retire/);
    await assert.rejects(run(root.id, '--yes'), /memory retire/);
    await assert.rejects(run(root.id, '--yes', '--delete-drawings', '--plan-version', 'old'));
    await assert.rejects(run(plain.id, '--yes'), /memory retire/);
    assert.ok(existsSync(file(id)));
    const check = online ? store : new Store(config.database);
    try {
      assert.ok(check.event(root.id) && check.event(plain.id));
      assert.equal(drawingCleanupPending(check.db), false);
      assert.equal(check.setting('forgetSeq', 0), 0);
    } finally { if (!online) check.close(); }
  } finally { server?.closeClients(); server?.close(); }
});

test('legacy receipts combine valid siblings and all trigger IDs without guessing conflicting work identity', async t => {
  const { store, gallery, save, receipt, note, confirm } = setup(t);
  const a = event(store, marker), b = event(store, 'other');
  const old = await save([b.id]);
  const keep = await save([b.id], undefined, 'keep');
  store.db.prepare("UPDATE gallery_drawings SET data=json_remove(data,'$.sourceIds') WHERE id=?").run(old);
  const first = receipt('app:drawing:drawing', {
    origin: 'self', data: { drawingId: old, sources: [null, {}, ...Array(20).fill(b.id), { eventId: a.id, person: 'person' }] },
  }, 'app:drawing:event:' + old);
  const dependent = note(first.id);
  const unrelated = receipt('drawing', { drawingId: keep, data: { drawingId: old, sources: [a.id] } });
  const conflict = receipt('app:drawing:drawing', { data: { drawingId: keep, sources: [a.id] } }, 'app:drawing:event:' + drawing());
  const id = drawing();
  const data = { createdAt: Date.now(), prompt: marker, model: 'fixture', sources: [{ id: a.id }] };
  const interrupted = new Drawings(store, { model: 'unused', paint: async () => png }, gallery.dir);
  store.setSetting('drawingsUnderWay', { [id]: { ...data, startedAt: 1, sources: [a.id], context: data.sources } });
  stageDrawingOriginal(store, gallery.dir, id, png);
  const recovery = interrupted.recover();
  const after = drawing();
  store.setSetting('drawingsUnderWay', { ...store.setting<object>('drawingsUnderWay'), [after]: { startedAt: 2, sources: [b.id], prompt: 'keep' } });
  const affected = legacyV04(store).forget(a.id, confirm(a.id));
  await recovery;
  await interrupted.stop();
  assert.ok(affected.includes(dependent.id) && affected.includes(old) && affected.includes(id));
  assert.ok(gallery.get(keep) && store.event(b.id) && store.event(unrelated.id) && store.event(conflict.id));
  assert.deepEqual(Object.keys(store.setting<object>('drawingsUnderWay')), [after]);
  assert.equal(gallery.get(id), undefined);
  assert.equal(store.db.prepare('SELECT id FROM events WHERE source_key=?').get(id), undefined);
});

test('even identical IDs cannot authorize another database or profile', async t => {
  const { store, save, path, config, dir } = setup(t);
  const source = event(store, marker);
  await save([source.id]);
  const args = ['memory', 'forget', source.id];
  const ctx = { config, configPath: path };
  const plan = legacyV04(store).forgetPreview(source.id);
  const request = { args, yes: true, deleteDrawings: true, planVersion: plan.planVersion };
  assert.throws(() => handleControl(store, request, undefined, undefined, ctx), /memory retire/);
  assert.throws(() => handleControl(store, request, undefined, undefined, { config, configPath: path + '-new' }));
  const otherPath = join(dir, 'other.sqlite');
  store.db.prepare('VACUUM INTO ?').run(otherPath);
  const other = new Store(otherPath);
  try {
    assert.throws(() => handleControl(other, request, undefined, undefined, ctx));
    assert.ok(other.event(source.id) && store.event(source.id));
  } finally { other.close(); }
});

test('a replacement directory with the same filenames cannot receive a queued unlink', async t => {
  const { store, gallery, save, file, confirm } = setup(t);
  const a = event(store, marker);
  const id = await save([a.id]);
  const original = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (path: string) => {
    if (path === file(id)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original(path);
  });
  syncBuiltinESMExports();
  try { legacyV04(store).forget(a.id, confirm(a.id)); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  const previous = gallery.dir + '-old';
  fs.renameSync(gallery.dir, previous);
  fs.mkdirSync(gallery.dir);
  writeFileSync(file(id), 'independent');
  retryDrawingCleanup(store.db);
  assert.ok(drawingCleanupPending(store.db));
  assert.equal(readFileSync(file(id), 'utf8'), 'independent');
  fs.renameSync(gallery.dir, gallery.dir + '-replacement');
  fs.renameSync(previous, gallery.dir);
  retryDrawingCleanup(store.db);
  assert.equal(existsSync(file(id)), false);
  assert.equal(drawingCleanupPending(store.db), false);
});

test('a pending drawing cleanup in the captured SQLite file alone blocks snapshot publication', t => {
  const { store, dir, path, config } = setup(t);
  const dest = join(dir, 'snapshots');
  const write = fs.writeFileSync;
  let injected = false;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    if (!injected && typeof args[0] === 'string' && args[0].startsWith(dest) && args[0].endsWith('config.json')) {
      injected = true;
      const captured = new DatabaseSync(join(args[0], '..', 'life.sqlite'));
      try { captured.exec("INSERT INTO settings VALUES ('drawingForgetCleanup','[{}]')"); }
      finally { captured.close(); }
    }
    return write(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => createBackup(path, config, dest, undefined, store), /drawing forget cleanup/);
    assert.ok(injected);
    assert.equal(drawingCleanupPending(store.db), false);
    assert.deepEqual(fs.readdirSync(dest), []);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('an activity revision belongs to the cited instance, not a later activity with the same title', async t => {
  const { store, note, receipt, save, confirm, file } = setup(t);
  const b = event(store, 'independent'), original = note(b.id);
  store.setActivity('Reading', [original.id]);
  const revise = (id: string) => {
    handleControl(store, { args: ['memory', 'correct', id, 'corrected'] });
    return String(store.db.prepare("SELECT id FROM events WHERE kind='memory_revision' ORDER BY rowid DESC LIMIT 1").get()!.id);
  };
  const old = revise(original.id);
  const oldArt = await save([old]);
  const oldDiary = note(receipt('drawing', { drawingId: oldArt }).id);
  const legacy = receipt('memory_revision', { cites: [{ id: 'state:activity', title: 'Reading' }] });
  store.setActivity('Sleeping', []);
  const a = event(store, 'new'), current = note(a.id);
  store.setActivity('Reading', [a.id]);
  const gone = legacyV04(store).forget(a.id);
  assert.deepEqual(new Set(gone), new Set([a.id, current.id, 'state:activity']));
  assert.ok(store.event(old) && store.event(legacy.id) && store.memory(oldDiary.id) && existsSync(file(oldArt)));
  assert.ok(legacyV04(store).forgetPreview(b.id).drawings.active.includes(oldArt));

  const x = event(store, 'same activity source');
  const y = note(event(store, 'unrelated revision').id);
  store.setActivity('Reading', [x.id, y.id]);
  const linked = revise(y.id);
  const work = await save([linked]);
  const taken = legacyV04(store).forget(x.id, confirm(x.id));
  assert.ok(taken.includes(linked) && taken.includes(work));
  assert.ok(store.memory(y.id) && existsSync(file(oldArt)));
});

test('directory changes cannot transfer work ownership to an unrelated directory with identical names', async t => {
  const { store, save, file, thumb, dir, config, path } = setup(t);
  const a = event(store, marker);
  const work = await save([a.id]);
  const alternate = join(dir, 'gallery-B');
  const other = new DrawingLibrary(store.db, alternate);
  fs.mkdirSync(join(alternate, 'thumbnails'), { recursive: true });
  other.initialize();
  const unrelated = [join(alternate, work.slice(8) + '.png'), join(alternate, 'thumbnails', work.slice(8) + '.webp')];
  for (const name of unrelated) writeFileSync(name, 'different work');
  store.close();
  const cfg = { ...config, apps: { ...config.apps, gallery: { ...config.apps.gallery!, settings: { dir: alternate } } } };
  assert.equal(legacyDrawingCleanup(cfg.database, a.id).pending, false);
  assert.ok(!existsSync(file(work)) && !existsSync(thumb(work)));
  for (const name of unrelated) assert.equal(readFileSync(name, 'utf8'), 'different work');
  assert.equal(createBackup(path, config, join(dir, 'after')).manifest.drawings.count, 0);
});

test('restoring a snapshot rebinds each verified copy before any Gallery startup, never the source files', async t => {
  const { store, config, path, save, file, thumb, dir } = setup(t);
  const a = event(store, marker);
  const work = await save([a.id]);
  const saved = createBackup(path, config, join(dir, 'saved'), undefined, store);
  const destination = join(dir, 'migrated', 'config.json');
  const restored = restoreBackup(saved.backupDir, destination);
  const out = loadConfig(destination);
  const copy = join(restored.drawings.targetDir, work.slice(8) + '.png');
  const preview = join(restored.drawings.targetDir, 'thumbnails', work.slice(8) + '.webp');
  assert.ok(existsSync(copy) && existsSync(preview));
  assert.equal(legacyDrawingCleanup(out.database, a.id).pending, false);
  assert.ok(!existsSync(copy) && !existsSync(preview));
  assert.ok(existsSync(file(work)) && existsSync(thumb(work)));
  assert.equal(createBackup(destination, out, join(dir, 'new-backup')).manifest.drawings.count, 0);
});

const deniedOperations = {
  0: [fs.constants.X_OK, 'lstatSync'],
  [0o300]: [fs.constants.R_OK, 'readdirSync'],
  [0o500]: [fs.constants.W_OK, 'unlinkSync'],
} as const;

// Exercise real POSIX permissions when enforced. Windows and privileged users
// may retain access, so deny just the corresponding operation on the fixture.
async function withDrawingPermissions(
  t: TestContext, dir: string, mode: keyof typeof deniedOperations | 0o700, child: string, run: () => void | Promise<void>,
) {
  using cleanup = new DisposableStack();
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, mode);
    cleanup.defer(() => fs.chmodSync(dir, 0o700));
  }
  if (mode === 0o700) return await run();
  const [access, method] = deniedOperations[mode];
  if (process.platform !== 'win32') {
    try { fs.accessSync(dir, access); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
      return await run();
    }
  }
  const target = method === 'readdirSync' ? dir : child;
  const original = fs[method];
  let denied = false;
  const mock = t.mock.method(fs, method, (...args: unknown[]) => {
    if (args[0] === target) {
      denied = true;
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    return Reflect.apply(original, fs, args);
  });
  cleanup.defer(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  await run();
  assert.ok(denied, `expected ${method} to be denied`);
}

for (const variant of ['root link', 'inaccessible parent', 'thumbnail folder', 'original file'] as const) {
  test(`cleanup protects a replacement ${variant} until the approved files return`, async t => {
    const { store, config, path, save, file, thumb, dir, gallery, confirm } = setup(t, variant === 'inaccessible parent');
    const a = event(store, marker), work = await save([a.id]);
    const root = gallery.dir;
    const parent = join(dir, 'data');
    const moved = join(dir, 'temporarily-moved');
    const target = variant === 'thumbnail folder' ? join(root, 'thumbnails') : variant === 'original file' ? file(work) : root;
    const replace = () => {
      fs.renameSync(target, moved);
      if (target !== file(work)) fs.mkdirSync(target);
    };
    const forget = () => {
      legacyV04(store).forget(a.id, confirm(a.id));
      assert.ok(drawingCleanupPending(store.db));
    };
    if (variant === 'root link') {
      fs.renameSync(root, moved);
      symlinkSync(moved, root, 'dir');
      forget();
    } else if (variant === 'inaccessible parent') {
      await withDrawingPermissions(t, join(dir, 'root'), 0, root, forget);
    } else await withDrawingPermissions(t, root, 0o500, file(work), forget);
    if (variant === 'root link') { fs.unlinkSync(root); fs.mkdirSync(root); }
    else replace();
    const replacement = variant === 'thumbnail folder' ? thumb(work) : file(work);
    writeFileSync(replacement, 'different bytes');
    store.close();
    await requestControl(config, { args: ['status'] }, path);
    assert.equal(readFileSync(replacement, 'utf8'), 'different bytes');
    assert.throws(() => createBackup(path, config, join(dir, 'blocked')), /drawing forget cleanup/);
    fs.renameSync(target, join(parent, 'replacement'));
    fs.renameSync(moved, target);
    await requestControl(config, { args: ['status'] }, path);
    assert.ok(!existsSync(file(work)) && !existsSync(thumb(work)));
    assert.ok(createBackup(path, config, join(dir, 'allowed')).backupDir);
  });
}

test('unproven legacy catalog ownership never adopts a same-named file or acknowledges cleanup', async t => {
  const { store, save, confirm, file, config, path } = setup(t);
  const a = event(store, marker), id = await save([a.id]);
  store.db.exec('DROP TABLE drawing_owners');
  legacyV04(store).forget(a.id, confirm(a.id));
  retryDrawingCleanup(store.db);
  assert.ok(drawingCleanupPending(store.db) && existsSync(file(id)));
  assert.throws(() => createBackup(path, config), /drawing forget cleanup/);
});

for (const recover of [false, true]) for (const mode of [0o300, 0o500, 0o700] as const) test(`interrupted drawing under ${mode.toString(8)} must remove its temporary file ${recover ? 'after app recovery' : 'on direct forget'}`, async t => {
  const { store, dir, config, path, gallery } = setup(t);
  const root = event(store, marker);
  store.close();
  // Exit between the actual temporary write and rename. No finally block can rescue it.
  const crashed = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { Store } from './src/store.ts';
    import { Drawings } from './src/apps/drawing/index.ts';
    const [database, dir, source, png] = process.argv.slice(1);
    const store = new Store(database);
    fs.renameSync = () => process.exit(73);
    syncBuiltinESMExports();
    const worker = new Drawings(store, { model: 'fake', paint: async () => Buffer.from(png, 'base64') }, dir);
    worker.start('interrupted', [source]);
    await worker.idle();
  `, config.database, gallery.dir, root.id, png.toString('base64')], { encoding: 'utf8' });
  assert.equal(crashed.status, 73, crashed.stderr);
  const names = fs.readdirSync(gallery.dir);
  assert.equal(names.length, 1);
  const temp = join(gallery.dir, names[0]!);
  assert.deepEqual(readFileSync(temp), png);
  const task = 'drawing:' + names[0]!.slice(0, 36);
  if (recover) {
    const restarted = new Store(config.database);
    const painter = new Drawings(restarted, { model: 'fixture', paint: async () => assert.fail('unexpected dispatch') }, gallery.dir);
    try {
      const before = legacyV04(restarted).forgetPreview(root.id);
      assert.ok(before.pendingDrawingTasks.includes(task));
      await painter.recover();
      assert.equal(painter.library.get(task), undefined);
      assert.deepEqual(restarted.setting('drawingsUnderWay'), {});
      assert.throws(() => legacyV04(restarted).forget(root.id, { planVersion: before.planVersion, deleteDrawings: true }), /preview/);
      assert.throws(() => legacyV04(restarted).forget(root.id), /preview/);
      assert.deepEqual(readFileSync(temp), png);
    } finally { await painter.stop(); restarted.close(); }
  }
  await withDrawingPermissions(t, gallery.dir, mode, temp, async () => {
    const { preview, pending } = legacyDrawingCleanup(config.database, root.id);
    assert.equal(preview.hasDrawings, true);
    assert.deepEqual(preview.pendingDrawingTasks, recover ? [] : [task]);
    assert.deepEqual(preview.drawings.deleted, recover ? [task] : []);
    assert.equal(pending, mode !== 0o700);
    if (mode !== 0o700) {
      assert.ok(existsSync(temp));
      assert.throws(() => createBackup(path, config), /drawing forget cleanup/);
    }
  });
  await requestControl(config, { args: ['status'] }, path);
  assert.equal(existsSync(temp), false);
  assert.equal(createBackup(path, config, join(dir, 'clean')).manifest.drawings.count, 0);
});

test('echo closure requires a successful scoped send and carries the original one-step budget', async t => {
  const { store, note, save, confirm } = setup(t);
  const root = event(store, marker);
  const art = await save([root.id]);
  const room = 'discord:123:channel:abc';
  const send = (key: string, status: 'success' | 'unknown' | 'failed', sources: string[], kind = 'discord_main__createMessage') => {
    const action = store.beginAction(key, kind, { content: marker + key }, sources, [], null, room, true).action;
    store.finishAction(action.id, status, { id: key, content: marker });
    return action;
  };
  const echo = (messageId: string, chat = 'abc', accountId = '123', instance = 'discord_main', own = true) =>
    store.receive(toPublishedInboundEvent({
      key: crypto.randomUUID(), kind: 'message', own, text: messageId, conversation: { type: 'channel', id: chat }, messageId,
    }, { platform: 'discord', accountId }, instance), true)!;
  const first = store.schedule('task', 'commitment', Date.now() - 1, [root.id]);
  store.enqueueDue();
  const wake = String(store.db.prepare('SELECT id FROM events WHERE source_key=?').get(first.id)!.id);
  send('first', 'success', [wake]);
  const mine = echo('first');
  const copy = note(mine.id);
  const reviewed = send('second', 'unknown', [copy.id]);
  store.resolveUnknownAction({ actionId: reviewed.id, status: 'success', reasonCode: 'confirmed_remote_effect', operator: 'cli', evidence: marker });
  const other = echo('second');
  const downstream = note(other.id);
  const keepPlan = store.schedule('no further propagation', 'life', Date.now() + 5000, [downstream.id]);
  send('no-receipt', 'unknown', [root.id]);
  send('failed', 'failed', [root.id]);
  send('lookup', 'success', [root.id], 'discord_main__getMessage');
  const kept = [echo('first', 'def'), echo('first', 'abc', '456'), echo('first', 'abc', '123', 'different'),
    echo('first', 'abc', '123', 'discord_main', false), echo('no-receipt'), echo('failed'), echo('lookup')];
  const actions = [];
  for (const field of ['files', 'media_ref', 'file_image', 'file_data']) {
    const args = { [field]: field === 'files' ? [art] : art, caption: marker };
    const action = store.beginAction(field, 'upload', args, []).action;
    store.finishAction(action.id, 'failed', { message: marker });
    actions.push(action);
  }
  const audit = store.beginAction('audited', 'send', { text: marker }, []).action;
  store.finishAction(audit.id, 'unknown', { files: [art] });
  store.resolveUnknownAction({ actionId: audit.id, status: 'success', reasonCode: 'confirmed_remote_effect', operator: 'cli', evidence: marker });
  const text = store.beginAction('text', 'send', { content: art }, []).action;
  const taken = legacyV04(store).forget(root.id, confirm(root.id));
  for (const id of [mine.id, other.id, copy.id, downstream.id]) assert.ok(taken.includes(id), id);
  assert.ok(!taken.includes(keepPlan.id));
  for (const item of kept) assert.ok(store.event(item.id), item.text);
  for (const action of [...actions, audit]) assert.deepEqual(store.actionById(action.id)?.result, { redacted: true });
  assert.equal(store.actionById(text.id)?.args.content, art);
  assert.equal(store.actionById(reviewed.id)?.status, 'success');
  assert.equal(store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(reviewed.id)!.evidence, '[redacted]');
});

test('restoring only an unfinished drawing does not bind the job to its old installation', async t => {
  const { store, dir, config, path, gallery, file } = setup(t);
  const root = event(store, 'delayed work');
  const blocked = deferred<Buffer>();
  const painter = new Drawings(store, { model: 'fixture', paint: () => blocked.promise }, gallery.dir);
  const task = painter.start('unfinished', [root.id]);
  const saved = createBackup(path, config, join(dir, 'job-backup'), undefined, store);
  assert.equal(saved.manifest.drawings.count, 0);
  blocked.resolve(png);
  await painter.idle();
  await painter.stop();
  assert.ok(existsSync(file(task.drawingId)));
  const destination = join(dir, 'independent-copy', 'config.json');
  restoreBackup(saved.backupDir, destination);
  const copy = loadConfig(destination);
  const { preview, pending } = legacyDrawingCleanup(copy.database, root.id);
  assert.deepEqual(preview.pendingDrawingTasks, [task.drawingId]);
  assert.equal(pending, false);
  assert.ok(existsSync(file(task.drawingId)));
  assert.equal(createBackup(destination, copy, join(dir, 'empty-copy')).manifest.drawings.count, 0);
});

for (const variant of ['post', 'post-replaced', 'post-replaced-denied', 'post-empty-B', 'legacy-B', 'same-inode', 'same-bytes'] as const) {
  test(`interrupted catalog recovery checks the original proof without rewriting the file (${variant})`, async t => {
    const { store, config, path, dir, gallery, file, confirm } = setup(t);
    const root = event(store, marker);
    const id = drawing(), original = file(id);
    const backup = createBackup(path, config, join(dir, 'before'));
    store.setSetting('drawingsUnderWay', {
      [id]: { startedAt: 1, model: 'original', prompt: marker, sources: [root.id], context: gallery.sources([root.id]) },
    });
    stageDrawingOriginal(store, gallery.dir, id, png);
    const proof = () => store.db.prepare('SELECT data FROM drawing_owners WHERE id=?').get(id)?.data;
    const initial = proof();
    const held = join(dir, 'held');
    const switched = variant.endsWith('-B');
    const directory = switched ? join(dir, 'B') : gallery.dir;
    const candidate = join(directory, id.slice(8) + '.png');
    const replacement = Buffer.from(png);
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 1;
    if (switched) fs.mkdirSync(directory);
    if (variant === 'legacy-B') {
      store.db.exec('DROP TABLE drawing_owners');
      writeFileSync(candidate, replacement);
    } else if (variant.startsWith('post-replaced') || variant === 'same-bytes') {
      fs.renameSync(original, held);
      writeFileSync(original, variant === 'same-bytes' ? png : replacement);
    } else if (variant === 'same-inode') writeFileSync(original, replacement);
    const checked = existsSync(candidate) ? { ino: fs.statSync(candidate).ino, hash: hash(candidate) } : undefined;
    const painter = new Drawings(store, { model: 'fixture', paint: async () => assert.fail('unexpected dispatch') }, directory);
    try {
      await painter.recover();
      await painter.recover();
      assert.deepEqual(store.setting('drawingsUnderWay'), {});
      if (checked) {
        assert.equal(fs.statSync(candidate).ino, checked.ino);
        assert.equal(hash(candidate), checked.hash);
      } else assert.ok(!existsSync(candidate));
      const successful = variant === 'post';
      assert.equal(!!painter.library.get(id), successful);
      if (successful) {
        assert.deepEqual(JSON.parse(String(proof())).files[id.slice(8) + '.png'], JSON.parse(String(initial)).files[id.slice(8) + '.png']);
      } else assert.equal(proof(), variant === 'legacy-B' ? undefined : initial);
      const plan = legacyV04(store).forgetPreview(root.id);
      assert.equal(plan.hasDrawings, true);
      assert.equal(plan.drawings.total, 1);
      assert.deepEqual(plan.pendingDrawingTasks, []);
      assert.deepEqual(successful ? plan.drawings.active : plan.drawings.deleted, [id]);
      assert.throws(() => legacyV04(store).forget(root.id), /preview/);
      if (variant === 'post-replaced-denied') fs.chmodSync(directory, 0o500);
      const pending = !successful && variant !== 'post-empty-B';
      try {
        legacyV04(store).forget(root.id, confirm(root.id));
        assert.equal(drawingCleanupPending(store.db), pending);
      } finally { fs.chmodSync(directory, 0o700); }
      assert.ok(!store.event(root.id));
      if (pending) {
        retryDrawingCleanup(store.db);
        assert.ok(drawingCleanupPending(store.db));
        assert.equal(fs.statSync(candidate).ino, checked!.ino);
        assert.equal(hash(candidate), checked!.hash);
        assert.throws(() => createBackup(path, config, join(dir, 'hot'), undefined, store), /drawing forget cleanup/);
        assert.throws(() => createBackup(path, config, join(dir, 'cold')), /drawing forget cleanup/);
        assert.throws(() => restoreBackup(backup.backupDir, path), /drawing forget cleanup/);
        if (variant === 'legacy-B') {
          assert.equal(proof(), undefined);
          assert.deepEqual(readFileSync(original), png);
          return;
        }
        if (variant === 'same-inode') writeFileSync(original, png);
        else {
          fs.renameSync(original, join(dir, 'substitute'));
          fs.renameSync(held, original);
        }
        retryDrawingCleanup(store.db);
        retryDrawingCleanup(store.db);
      }
      assert.equal(drawingCleanupPending(store.db), false);
      assert.equal(existsSync(original), false);
      assert.equal(createBackup(path, config, join(dir, 'clean'), undefined, store).manifest.drawings.count, 0);
    } finally { await painter.stop(); }
  });
}

test('owner-only remnants and interrupted task evidence outlive different recovery records', async t => {
  const { store, save, confirm, file, receipt, gallery } = setup(t);
  const root = event(store, marker), byOwner = await save([root.id]), untracked = drawing();
  store.db.prepare('DELETE FROM gallery_drawings WHERE id=?').run(byOwner);
  receipt('drawing', { drawingId: byOwner, sources: [root.id] }, byOwner);
  receipt('drawing', { drawingId: untracked, sources: [root.id] }, untracked);
  writeFileSync(file(untracked), png);
  const interrupted = drawing();
  store.setSetting('drawingsUnderWay', {
    [interrupted]: { startedAt: 1, model: 'original', prompt: marker, sources: [root.id], context: gallery.sources([root.id]) },
  });
  stageDrawingOriginal(store, gallery.dir, interrupted, png);
  const otherDir = join(gallery.dir, 'empty');
  fs.mkdirSync(otherDir);
  const painter = new Drawings(store, { model: 'test', paint: async () => png }, otherDir);
  try { await painter.recover(); } finally { await painter.stop(); }
  store.db.prepare('DELETE FROM events WHERE source_key=?').run(interrupted);
  assert.deepEqual(new Set(legacyV04(store).forgetPreview(root.id).drawings.deleted), new Set([byOwner, interrupted]));
  legacyV04(store).forget(root.id, confirm(root.id));
  assert.equal(existsSync(file(byOwner)), false);
  assert.equal(existsSync(file(interrupted)), false);
  assert.deepEqual(readFileSync(file(untracked)), png);
  assert.equal(drawingCleanupPending(store.db), false);
});

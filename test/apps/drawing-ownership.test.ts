import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Store } from '../../src/store.js';
import { DrawingLibrary } from '../../src/apps/gallery/store.js';
import { Drawings } from '../../src/apps/drawing/index.js';
import { loadConfig, resolveDrawingsDirectory } from '../../src/config.js';
import { createBackup, restoreBackup } from '../../src/backup.js';
import { handleControl } from '../../src/control.js';
import { drawingParents } from '../../src/store/drawing-provenance.js';
import { drawingHooks, stageDrawingOriginal } from '../helpers/drawing-recovery.js';
import { deferred, event } from '../helpers/runtime.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWP4/eMzQcQwqohhEAYBAAyyoXAZ6dyqAAAAAElFTkSuQmCC', 'base64');
const drawing = () => 'drawing:' + crypto.randomUUID();
const marker = '雾港 H7';
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'drawing-ownership-'));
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
  const gallery = new DrawingLibrary(store.db, resolveDrawingsDirectory(config, dir));
  gallery.initialize();
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const save = async (sources: string[]) => {
    const id = drawing();
    await gallery.save(id, png, 'png', { prompt: marker, model: 'test', createdAt: Date.now(), sources: gallery.sources(sources) });
    return id;
  };
  const file = (id: string) => join(gallery.dir, id.slice(8) + '.png');
  const thumb = (id: string) => join(gallery.dir, 'thumbnails', id.slice(8) + '.webp');
  const receipt = (kind: string, payload: Record<string, unknown>, key: string = crypto.randomUUID()) =>
    store.receive({ key, kind, text: marker, payload, at: Date.now() }, true)!;
  return { dir, path, config, store, gallery, save, file, thumb, receipt };
}

test('memory controls leave receipts, unfinished work, drawings and their original sources intact', async t => {
  const { store, gallery, save, receipt, file } = setup(t);
  const source = event(store, marker);
  const memory = store.writeMemory({ kind: 'experience', title: marker, content: source.text, sources: [source.id], importance: 5 }, false);
  const art = await save([memory.id]);
  const original = hash(file(art));
  const delivered = receipt('app:drawing:drawing', { origin: 'self', data: { drawingId: art } }, 'app:drawing:event:' + art);
  const job = deferred<Buffer>();
  const painter = new Drawings(store, { model: 'delayed', paint: () => job.promise }, gallery.dir, drawingHooks(store));
  const { drawingId } = painter.start(marker, [memory.id]);
  const unfinished = store.setting('app:drawing:drawingsUnderWay');
  for (const command of ['weaken', 'retire', 'restore', 'correct']) {
    handleControl(store, { args: ['memory', command, memory.id, ...(command === 'correct' ? ['Revised'] : [])] });
    assert.ok(store.event(source.id) && store.event(delivered.id) && store.memory(memory.id));
    assert.ok(gallery.get(art));
    assert.equal(hash(file(art)), original);
    assert.deepEqual(store.setting('app:drawing:drawingsUnderWay'), unfinished);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tombstones').get()!.n, 0);
  }
  job.resolve(png);
  await painter.idle();
  await painter.stop();
  assert.ok(gallery.get(drawingId)?.sourceIds?.includes(memory.id));
  assert.deepEqual(readFileSync(file(drawingId)), png);
});

test('a Gallery deletion while the preview is generated leaves the work deleted', async t => {
  const { gallery, file, thumb } = setup(t);
  const id = drawing();
  const preview = gallery.save(id, png, 'png', { createdAt: Date.now(), model: 'fake', prompt: marker, sources: [] });
  assert.ok(existsSync(file(id)));
  gallery.delete(id, 1);
  await preview;
  assert.ok(gallery.get(id)?.deletedAt);
  assert.equal(existsSync(file(id)) || existsSync(thumb(id)), false);
});

test('drawing lineage skips receipts whose work identity conflicts', async t => {
  const { store, save, receipt } = setup(t);
  const source = event(store, marker);
  const work = await save([source.id]), other = await save([source.id]);
  const sound = receipt('app:drawing:drawing', { origin: 'self', data: { drawingId: work } }, 'app:drawing:event:' + work);
  const mismatched = receipt('drawing', { drawingId: other, data: { drawingId: work } });
  const foreignKey = receipt('app:drawing:drawing', { data: { drawingId: other } }, 'app:drawing:event:' + drawing());
  assert.deepEqual(drawingParents(store.db, [mismatched.id, foreignKey.id, sound.id]), [work]);
});

test('recovery keeps a job started while it was running', async t => {
  const { store, gallery } = setup(t);
  const source = event(store, marker);
  const id = drawing(), later = drawing();
  const painter = new Drawings(store, { model: 'unused', paint: async () => png }, gallery.dir, drawingHooks(store));
  store.setSetting('app:drawing:drawingsUnderWay', {
    [id]: { startedAt: 1, prompt: marker, model: 'fixture', sources: [source.id], context: gallery.sources([source.id]) },
  });
  stageDrawingOriginal(store, gallery.dir, id, png);
  const recovery = painter.recover();
  store.setSetting('app:drawing:drawingsUnderWay', { ...store.setting<object>('app:drawing:drawingsUnderWay'), [later]: { startedAt: 2, sources: [source.id], prompt: 'keep' } });
  await recovery;
  await painter.stop();
  assert.ok(gallery.get(id));
  assert.deepEqual(Object.keys(store.setting<object>('app:drawing:drawingsUnderWay')), [later]);
});

test('directory changes cannot transfer work ownership to an unrelated directory with identical names', async t => {
  const { store, save, file, thumb, dir, gallery } = setup(t);
  const a = event(store, marker);
  const work = await save([a.id]);
  const alternate = join(dir, 'gallery-B');
  const other = new DrawingLibrary(store.db, alternate);
  fs.mkdirSync(join(alternate, 'thumbnails'), { recursive: true });
  const unrelated = [join(alternate, work.slice(8) + '.png'), join(alternate, 'thumbnails', work.slice(8) + '.webp')];
  for (const name of unrelated) writeFileSync(name, 'different work');
  other.delete(work, other.get(work)!.revision);
  for (const name of unrelated) assert.equal(readFileSync(name, 'utf8'), 'different work');
  assert.ok(existsSync(file(work)) && existsSync(thumb(work)));
  gallery.recoverDeletions();
  assert.equal(existsSync(file(work)) || existsSync(thumb(work)), false);
});

test('restoring a snapshot rebinds each verified copy before any Gallery startup, never the source files', async t => {
  const { store, config, path, save, file, thumb, dir } = setup(t);
  const a = event(store, marker);
  const work = await save([a.id]);
  const saved = createBackup(path, config, join(dir, 'saved'), undefined, store);
  const destination = join(dir, 'migrated', 'config.json');
  const restored = restoreBackup(saved.backupDir, destination);
  const copy = join(restored.drawings.targetDir, work.slice(8) + '.png');
  const preview = join(restored.drawings.targetDir, 'thumbnails', work.slice(8) + '.webp');
  assert.ok(existsSync(copy) && existsSync(preview));
  const migrated = new Store(loadConfig(destination).database);
  try {
    const library = new DrawingLibrary(migrated.db, restored.drawings.targetDir);
    library.delete(work, library.get(work)!.revision);
  } finally { migrated.close(); }
  assert.ok(!existsSync(copy) && !existsSync(preview));
  assert.ok(existsSync(file(work)) && existsSync(thumb(work)));
});

test('restoring only an unfinished drawing does not bind the job to its old installation', async t => {
  const { store, dir, config, path, gallery, file } = setup(t);
  const root = event(store, 'delayed work');
  const blocked = deferred<Buffer>();
  const painter = new Drawings(store, { model: 'fixture', paint: () => blocked.promise }, gallery.dir, drawingHooks(store));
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
  const db = new DatabaseSync(copy.database, { readOnly: true });
  try {
    const owner = JSON.parse(String(db.prepare('SELECT data FROM drawing_owners WHERE id=?').get(task.drawingId)!.data));
    assert.equal(owner.directory, resolveDrawingsDirectory(copy, dirname(destination)));
    assert.deepEqual(owner.files, {});
  } finally { db.close(); }
  assert.ok(existsSync(file(task.drawingId)));
});

for (const variant of ['post', 'post-replaced', 'post-empty-B', 'unproven-B', 'same-inode', 'same-bytes'] as const) {
  test(`interrupted catalog recovery checks the original proof without rewriting the file (${variant})`, async t => {
    const { store, dir, gallery, file } = setup(t);
    const root = event(store, marker);
    const id = drawing(), original = file(id);
    store.setSetting('app:drawing:drawingsUnderWay', {
      [id]: { startedAt: 1, model: 'original', prompt: marker, sources: [root.id], context: gallery.sources([root.id]) },
    });
    stageDrawingOriginal(store, gallery.dir, id, png);
    const proof = () => store.db.prepare('SELECT data FROM drawing_owners WHERE id=?').get(id)?.data;
    const initial = proof();
    const switched = variant.endsWith('-B');
    const directory = switched ? join(dir, 'B') : gallery.dir;
    const candidate = join(directory, id.slice(8) + '.png');
    const replacement = Buffer.from(png);
    replacement[replacement.length - 1] = replacement[replacement.length - 1]! ^ 1;
    if (switched) fs.mkdirSync(directory);
    if (variant === 'unproven-B') {
      // A recorded task with no file identity proof never adopts a same-named file.
      store.db.exec('DROP TABLE drawing_owners');
      writeFileSync(candidate, replacement);
    } else if (variant === 'post-replaced' || variant === 'same-bytes') {
      fs.renameSync(original, join(dir, 'held'));
      writeFileSync(original, variant === 'same-bytes' ? png : replacement);
    } else if (variant === 'same-inode') writeFileSync(original, replacement);
    const checked = existsSync(candidate) ? { ino: fs.statSync(candidate).ino, hash: hash(candidate) } : undefined;
    const painter = new Drawings(store, { model: 'fixture', paint: async () => assert.fail('unexpected dispatch') }, directory, drawingHooks(store));
    try {
      await painter.recover();
      await painter.recover();
      assert.deepEqual(store.setting('app:drawing:drawingsUnderWay'), {});
      if (checked) {
        assert.equal(fs.statSync(candidate).ino, checked.ino);
        assert.equal(hash(candidate), checked.hash);
      } else assert.ok(!existsSync(candidate));
      const successful = variant === 'post';
      assert.equal(!!painter.library.get(id), successful);
      if (successful) {
        assert.deepEqual(JSON.parse(String(proof())).files[id.slice(8) + '.png'], JSON.parse(String(initial)).files[id.slice(8) + '.png']);
      } else assert.equal(proof(), variant === 'unproven-B' ? undefined : initial);
    } finally { await painter.stop(); }
  });
}

test('an exit between writing and renaming a drawing leaves nothing for recovery to adopt', async t => {
  const { store, config, gallery } = setup(t);
  const root = event(store, marker);
  store.close();
  // Exit between the actual temporary write and rename. No finally block can rescue it.
  const crashed = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { Store } from './src/store.ts';
    import { Drawings } from './src/apps/drawing/index.ts';
    import { drawingHooks } from './test/helpers/drawing-recovery.ts';
    const [database, dir, source, png] = process.argv.slice(1);
    const store = new Store(database);
    fs.renameSync = () => process.exit(73);
    syncBuiltinESMExports();
    const worker = new Drawings(store, { model: 'fake', paint: async () => Buffer.from(png, 'base64') }, dir, drawingHooks(store));
    worker.start('interrupted', [source]);
    await worker.idle();
  `, config.database, gallery.dir, root.id, png.toString('base64')], { encoding: 'utf8' });
  assert.equal(crashed.status, 73, crashed.stderr);
  const names = fs.readdirSync(gallery.dir);
  assert.equal(names.length, 1);
  const temp = join(gallery.dir, names[0]!);
  assert.deepEqual(readFileSync(temp), png);
  const task = 'drawing:' + names[0]!.slice(0, 36);
  const restarted = new Store(config.database);
  const painter = new Drawings(restarted, { model: 'fixture', paint: async () => assert.fail('unexpected dispatch') }, gallery.dir, drawingHooks(restarted));
  try {
    assert.ok(restarted.setting<Record<string, unknown>>('app:drawing:drawingsUnderWay')[task]);
    await painter.recover();
    assert.equal(painter.library.get(task), undefined);
    assert.deepEqual(restarted.setting('app:drawing:drawingsUnderWay'), {});
    assert.deepEqual(readFileSync(temp), png);
  } finally { await painter.stop(); restarted.close(); }
});

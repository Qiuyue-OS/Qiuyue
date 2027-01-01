import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineApp, validateAppManifest, type AppContext } from '../../src/app-sdk.js';
import { AppHost } from '../../src/app-host.js';
import { createBackup, restoreBackup } from '../../src/backup.js';
import { loadConfig, resolveDrawingsDirectory } from '../../src/config.js';
import { projectActionDisplay } from '../../src/display-message.js';
import { DrawingLibrary } from '../../src/apps/gallery/store.js';
import { Store } from '../../src/store.js';
import { ToolRuntime } from '../../src/tool-runtime.js';
import { event, makeTestAppInstance } from '../helpers/runtime.js';
import { startTestWebUi } from '../helpers/webui-server.js';
import { deferCleanup } from '../helpers/cleanup.js';

const preview = { id: 'cards', kind: 'postcard', title: { en: 'Postcards', zh: '明信片' } };
const manifest = {
  id: 'studio', apiVersion: 3 as const, traits: { multiInstance: true },
  contributes: { collections: [preview, { ...preview, id: 'drafts', kind: 'draft' }] },
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const media = { data: png, mimeType: 'image/png' };

test('collection declarations cannot pick another owner, an arbitrary path or an ambiguous resource kind', () => {
  assert.deepEqual(validateAppManifest(manifest).contributes, manifest.contributes);
  for (const collections of [
    [preview, { ...preview, id: 'another' }], [preview, { ...preview, kind: 'two' }],
    [{ ...preview, kind: 'other:kind' }], [{ ...preview, id: '../name' }], [{ ...preview, path: 'data' }],
    [{ ...preview, owner: 'different' }], [{ ...preview, title: { en: 'incomplete' } }],
  ]) assert.throws(() => validateAppManifest({ ...manifest, contributes: { collections } }), /collections/);
});

test('work metadata, originals, sources and actual uses survive offline backup and restore, scoped to the declaring instance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'app-works-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.apps = { studio_a: { app: 'studio' }, studio_b: { app: 'studio' } };
  const pkg = join(dir, 'apps', 'studio');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'app.json'), JSON.stringify(manifest));
  writeFileSync(join(pkg, 'index.mjs'), 'throw new Error("Offline access must not run the App.");');
  writeFileSync(join(dir, raw.personaFile), 'Test.');
  writeFileSync(file, JSON.stringify(raw));
  const config = loadConfig(file);
  const store = new Store(config.database);
  const host = new AppHost();
  const contexts = new Map<string, AppContext>();
  const studio = defineApp({ ...manifest, setup(ctx) {
    contexts.set(ctx.instanceId, ctx);
    ctx.tool({ name: 'create', description: 'Compose', parameters: { type: 'object' },
      execute: (args, call) => call.resources!.begin(args.kind, { state: 'private job' }) });
  } });
  const publisher = defineApp({ id: 'publisher', apiVersion: 3, setup(ctx) {
    ctx.resources!.fields(['picture']);
    ctx.catalog({
      version: '1', actions: [{ name: 'post', readOnly: false, inputSchema: { type: 'object' } }],
      async execute() { return { ok: true }; },
    });
  } });
  const trigger = event(store, 'private source');
  const thought = { generation: store.settings().generation, lifeOnly: false, sources: new Set<string>(), triggers: new Set([trigger.id]) };
  const runtime = new ToolRuntime(config, store, () => thought, host);
  const run = (name: string, args: Record<string, unknown>) =>
    host.bind(runtime)([]).find(tool => tool.name === name)!.execute(crypto.randomUUID(), args);
  let id = '', spoof = '', other = '', art = '', backup = '';
  try {
    host.install([
      ...['studio_a', 'studio_b'].map(instanceId => makeTestAppInstance(studio, { instanceId, store, host })),
      makeTestAppInstance(publisher, { store, host }),
    ]);
    const a = contexts.get('studio_a')!.resources!, b = contexts.get('studio_b')!.resources!;
    const create = async (kind = 'postcard') => {
      await run('studio_a__create', { kind });
      return a.pending().at(-1)!.id;
    };
    id = await create();
    assert.equal(b.finish(id, { text: 'foreign', work: { title: 'foreign' } }), false);
    assert.throws(() => a.finish(id, { text: 'bad', work: { title: ' ' } }), /title/);
    assert.equal(a.pending()[0]!.id, id);
    assert.ok(a.finish(id, { text: 'private receipt', data: 'private payload', media, work: { title: 'Sun', description: 'Lake' } }));
    assert.equal(a.finish(id, { text: 'late', work: { title: 'duplicate' } }), false);
    assert.equal(b.list('postcard').total, 0);
    assert.throws(() => a.list('unlisted'), /collection/);
    const privateId = await create();
    assert.ok(a.finish(privateId, { text: 'uncatalogued', media }));
    assert.equal(host.mediaPreviewUrl(privateId), undefined);
    const undeclared = await create('private');
    assert.throws(() => a.finish(undeclared, { text: 'test', work: { title: 'hidden' } }), /collection/);
    assert.ok(a.finish(undeclared, { text: 'private' }));
    spoof = await create();
    assert.ok(a.finish(spoof, { text: 'spoof', media: { ...media, data: Buffer.from('html') }, work: { title: 'No preview' } }));
    other = await create('draft');
    assert.ok(a.finish(other, { text: 'note', media: { data: Buffer.from('RIFF....WAVE'), mimeType: 'audio/x-wav' },
      work: { title: 'A draft' } }));
    assert.equal(a.list('draft').items[0]?.preview, 'audio');
    assert.equal(a.list('postcard', { limit: 1 }).nextOffset, 1);
    assert.equal(a.list('postcard', { limit: 1, offset: 1 }).items[0]?.id, id);
    assert.equal(a.list('postcard', { query: 'lake' }).items[0]?.preview, 'image');
    assert.equal(a.list('postcard').total, 2);
    assert.doesNotMatch(JSON.stringify(a.list('postcard')), /origins|private|uses/);
    await run('post', { picture: id });
    assert.equal(a.uses(id)[0]?.status, 'success');
    assert.equal(host.mediaPreviewUrl(spoof), undefined);
    assert.equal(host.get('studio_b')!.mediaPreviewUrl(id), undefined);
    const action = store.actionById(a.uses(id)[0]!.actionId)!;
    const projected = projectActionDisplay(action, [{
      projectAction: () => ({ activity: { media: [
        { kind: 'image', text: 'postcard', url: id },
        { kind: 'record', text: 'audio', url: other },
      ] } }),
    }], ref => host.mediaPreviewUrl(ref));
    assert.deepEqual(projected.activity?.media?.map(part => part.url), [
      '/api/collections/studio_a/cards/' + encodeURIComponent(id) + '/media',
      '/api/collections/studio_a/drafts/' + encodeURIComponent(other) + '/media',
    ]);
    const library = new DrawingLibrary(store.db, resolveDrawingsDirectory(config));
    art = 'drawing:' + crypto.randomUUID();
    await library.save(art, png, 'png', { prompt: 'scene', model: 'image', createdAt: Date.now(), sources: [{ id: trigger.id }] });
    backup = createBackup(file, config, join(dir, 'snapshots'), undefined, store).backupDir;
    store.db.prepare('DELETE FROM app_resources WHERE id=?').run(id);
    assert.equal(a.list('postcard').total, 1);
    assert.equal(store.db.prepare('SELECT id FROM app_resource_works WHERE id=?').get(id), undefined);
  } finally { await host.stop(); store.close(); }

  restoreBackup(backup, file, { preBackupDir: join(dir, 'before') });
  raw.apps.studio_a.enabled = false;
  writeFileSync(file, JSON.stringify(raw));
  const token = 'collection-test-operator-credential';
  const { server } = await startTestWebUi(t, file, token);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const call = (path: string) => fetch(base + path, { headers: { Authorization: 'Bearer ' + token } });
  const prefix = '/api/collections/studio_a/cards';
  const expected = prefix + '/' + encodeURIComponent(id) + '/media';
  assert.equal((await fetch(base + expected)).status, 401);
  const overview = await (await call('/api/overview')).json();
  assert.ok(overview.appCollections.some((entry: any) => entry.instanceId === 'studio_a' && entry.id === 'cards'));
  assert.equal((await call(prefix + '?limit=-1')).status, 400);
  const page = await (await call(prefix)).json();
  assert.equal(page.total, 2);
  assert.doesNotMatch(JSON.stringify(page), /private|uncatalogued|A draft/);
  const work = page.items.find((entry: any) => entry.id === id);
  assert.deepEqual(work.origins, [trigger.id]);
  assert.equal(work.uses[0].status, 'success');
  const image = await call(expected);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  for (const path of [expected.replace('studio_a', 'studio_b'), expected.replace('cards', 'drafts'),
    expected.replace(encodeURIComponent(id), spoof), prefix + '/' + other + '/media', prefix + '/' + art + '/media']) {
    assert.equal((await call(path)).status, 404);
  }
  const sound = await fetch(base + '/api/collections/studio_a/drafts/' + other + '/media',
    { headers: { Authorization: 'Bearer ' + token, Range: 'bytes=0-3' } });
  assert.equal(sound.status, 206);
  assert.equal(sound.headers.get('content-type'), 'audio/wav');
  assert.equal(await sound.text(), 'RIFF');
  const artPage = await (await call('/api/collections/gallery/works')).json();
  assert.equal(artPage.items[0].id, art);
  assert.deepEqual(artPage.items[0].origins, [trigger.id]);
  assert.equal((await call('/api/collections/gallery/works/' + art + '/media')).status, 200);
});

import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineApp, type AppCall, type AppContext, type AppImageReference } from '../src/app-sdk.js';
import { AppHost } from '../src/app-host.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { contextRecordId, extractPendingImages, foldImages, persistableMessage, rehydratePendingImages } from '../src/context.js';
import { config, event, makeTestAppInstance } from './helpers.js';

const media = { data: Buffer.from('media from a synthetic provider'), mimeType: 'audio/ogg', filename: 'clip.ogg' };
const parameters = { type: 'object' };

function tools(store: Store, host: AppHost, ...triggers: string[]) {
  const thought: ThoughtContext = {
    generation: store.settings().generation, lifeOnly: false, sources: new Set(), triggers: new Set(triggers),
  };
  const runtime = new ToolRuntime(config(), store, () => thought, host);
  const run = (name: string, args: Record<string, unknown> = {}) =>
    host.bind(runtime)([]).find(entry => entry.name === name)!.execute(crypto.randomUUID(), args);
  return { run, thought };
}

test('App resource jobs keep their media through memory changes and respect legacy deletions after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-resource-'));
  const file = join(dir, 'life.sqlite');
  let store = new Store(file);
  let maker!: AppContext;
  let receiver!: AppContext;
  let received: Record<string, unknown> | undefined;
  const producer = defineApp({
    id: 'composer', apiVersion: 3,
    setup(ctx) {
      maker = ctx;
      ctx.tool({ name: 'compose', description: 'Compose', parameters, execute: (args, call) => {
        return call.resources!.begin('clip', { state: { draft: 'draft' }, eventIds: args.refs, parents: args.parents });
      } });
    },
  });
  const mount = () => {
    const host = new AppHost();
    host.install([
      makeTestAppInstance(producer, { store, host }),
      makeTestAppInstance(defineApp({
        id: 'publisher', apiVersion: 3,
        setup(ctx) {
          receiver = ctx;
          ctx.resources!.fields(['tracks.*.clip']);
          ctx.catalog({
            version: '1', actions: [{ name: 'post', readOnly: false, inputSchema: parameters }],
            async execute(_name, args) { received = args; return { ok: true }; },
          });
        },
      }), { store, host }),
    ]);
    return host;
  };
  let host = mount();
  const original = event(store, 'original');
  const other = event(store, 'unrelated');
  const first = tools(store, host, original.id);
  try {
    await first.run('compose', { refs: [other.id] });
    const job = maker.resources!.pending()[0]!;
    assert.match(job.id, /^resource:/);
    assert.deepEqual(job.state, { draft: 'draft' });
    assert.ok(first.thought.sources.has(other.id));
    await host.stop();
    store.close();
    store = new Store(file);
    host = mount();
    const { run } = tools(store, host);
    assert.deepEqual(maker.resources!.pending(), [job]);
    assert.equal(receiver.resources!.finish(job.id, { text: 'foreign completion' }), false);
    assert.equal(maker.resources!.finish(job.id, { text: 'finished', media }), true);
    assert.equal(maker.resources!.finish(job.id, { text: 'replay' }), false);
    assert.deepEqual(maker.resources!.read(job.id), media);
    assert.equal(receiver.resources!.read(job.id), undefined);
    assert.deepEqual(maker.resources!.pending(), []);
    await run('compose', { parents: [job.id] });
    const child = maker.resources!.pending()[0]!;
    const receipt = store.db.prepare("SELECT id FROM events WHERE kind='app:composer:clip'").get()!;
    await run('post', { text: job.id, tracks: [{ clip: job.id }] });
    assert.deepEqual(received, { text: job.id, tracks: [{ clip: 'base64://' + media.data.toString('base64') }] });
    const uses = maker.resources!.uses(job.id);
    assert.equal(uses.length, 1);
    assert.equal(uses[0]!.status, 'success');
    const sent = store.actionById(uses[0]!.actionId)!;
    assert.deepEqual(sent.args, { text: job.id, tracks: [{ clip: job.id }] });

    // New memory changes leave App-owned media, pending edits and receipts available.
    const entry = store.writeMemory({ kind: 'note', title: 'Project', content: 'Remember the clip', importance: 5, sources: [original.id] }, false);
    store.weakenMemory(entry.id);
    store.retireMemory(entry.id);
    assert.deepEqual(maker.resources!.read(job.id), media);
    assert.deepEqual(maker.resources!.pending(), [child]);
    assert.ok(store.event(original.id) && store.event(String(receipt.id)));
    assert.deepEqual(store.actionById(sent.id), sent);
    await host.stop();
    store.close();
    store = new Store(file);
    assert.deepEqual(new Set(legacyV04(store).forget(original.id)), new Set([original.id, entry.id, job.id, child.id, String(receipt.id)]));
    assert.ok(store.event(other.id));
    assert.deepEqual(store.actionById(sent.id)!.result, { redacted: true });
    host = mount();
    assert.deepEqual(maker.resources!.pending(), []);
    assert.equal(maker.resources!.read(job.id), undefined);
    assert.equal(maker.resources!.finish(child.id, { text: 'late', media }), false);
    assert.equal(store.db.prepare('SELECT count(*) n FROM app_resources').get()?.n, 0);
  } finally {
    await host.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subscriptions are scoped by producer and event kind, stop with the instance and respect history policy', async () => {
  const store = new Store(':memory:');
  const host = new AppHost();
  const seen: string[] = [];
  const setup = (ctx: AppContext) => {
    ctx.resources!.watch({ appId: 'camera', instanceId: 'north', kind: 'photo' }, e => seen.push(e.text));
    ctx.images(e => [{ label: e.text, load: () => undefined }]);
  };
  try {
    for (const history of ['self', 'none'] as const) {
      assert.throws(() => makeTestAppInstance(defineApp({ id: 'denied', apiVersion: 3, setup, permissions: { history } }), { store, host }), /Permission denied/);
    }
    const viewer = makeTestAppInstance(defineApp({ id: 'viewer', apiVersion: 3, setup }), { store, host });
    host.install([viewer]);
    const insert = (text: string, instance = 'north', kind = 'photo', app = 'camera') =>
      store.receive({ key: crypto.randomUUID(), kind: `app:${instance}:${kind}`, text, at: Date.now(), payload: { app, instance } })!;
    assert.equal(host.images(insert('frame')).length, 1);
    assert.equal(host.images(insert('wrong producer', 'south')).length, 0);
    assert.equal(host.images(insert('wrong kind', 'north', 'recording')).length, 0);
    assert.equal(host.images(insert('mismatch', 'north', 'photo', 'audio')).length, 0);
    await viewer.stop();
    insert('late');
    assert.deepEqual(seen, ['frame']);
  } finally {
    await host.stop();
    store.close();
  }
});

test('prepared images check source availability after the call and read-only calls cannot reserve jobs', async () => {
  const store = new Store(':memory:');
  const host = new AppHost();
  let reference!: AppImageReference;
  let captured!: AppCall;
  const origin = event(store);
  host.install([makeTestAppInstance(defineApp({
    id: 'preview', apiVersion: 3,
    setup(ctx) {
      ctx.images(e => [{ label: e.text, load: () => ({ data: Buffer.from('pic'), mimeType: 'image/png' }) }]);
      ctx.tool({ name: 'inspect', readOnly: true, parameters, description: 'Inspect an event', execute: (_args, call) => {
        captured = call;
        assert.throws(() => call.resources!.begin('document'), /read-only/i);
        assert.throws(() => call.resources!.sources([origin.id, 'e:missing']), /does not exist/);
        reference = call.resources!.image({ id: origin.id, index: 0 });
      } });
    },
  }), { store, host })]);
  try {
    const { run, thought } = tools(store, host);
    await run('inspect');
    assert.throws(() => captured.resources!.sources([]), /ended/);
    assert.equal(thought.sources.size, 0);
    assert.equal((await reference.load()).data.toString(), 'pic');
    legacyV04(store).forget(origin.id);
    await assert.rejects(reference.load(), /does not exist/);
  } finally {
    await host.stop();
    store.close();
  }
});

test('the same viewer hint survives context archival, pending-image recovery and folding', async () => {
  const store = new Store(':memory:');
  const host = new AppHost();
  host.install([makeTestAppInstance(defineApp({
    id: 'preview', apiVersion: 3,
    setup(ctx) {
      ctx.imageViewer!(label => label === 'panel' ? 'show_panel with id abc' : undefined);
      ctx.tool({ name: 'show_panel', readOnly: true, parameters, description: 'Show a panel', execute: (_args, call) => {
        call.attachImageData('panel', { data: Buffer.from('hello'), mimeType: 'image/png' });
      } });
    },
  }), { store, host })]);
  try {
    const { run } = tools(store, host);
    const result = await run('show_panel');
    const live = { ...result, role: 'toolResult' as const, toolCallId: 'id', toolName: 'show_panel', timestamp: 0, isError: false };
    const saved = persistableMessage(live);
    assert.match(JSON.stringify(saved), /show_panel with id abc/);
    assert.equal(contextRecordId(live), contextRecordId(saved));
    const restored = rehydratePendingImages([saved], extractPendingImages([live], 1_000_000));
    assert.equal(contextRecordId(restored[0]!), contextRecordId(saved));
    assert.equal(contextRecordId(foldImages(restored).messages[0]!), contextRecordId(saved));
  } finally {
    await host.stop();
    store.close();
  }
});

test('declared custom media fields associate a gallery work with an action without treating ordinary arguments as media', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-gallery-slot-'));
  const store = new Store(':memory:');
  const host = new AppHost();
  const gallery = new DrawingLibrary(store.db, dir);
  const origin = event(store);
  const id = 'drawing:' + crypto.randomUUID();
  try {
    await gallery.save(id, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=', 'base64'),
      'png', { createdAt: Date.now(), model: 'sample', prompt: 'demo', sources: [{ id: origin.id }] });
    host.install([makeTestAppInstance(defineApp({
      id: 'museum', apiVersion: 3,
      setup(ctx) {
        ctx.resources!.fields(['illustration']);
        ctx.tool({ name: 'label', description: 'Label', parameters, execute: (args, call) =>
          call.action('label', args, async () => ({ ok: true })) });
      },
    }), { store, host })]);
    const { run } = tools(store, host);
    await run('label', { illustration: id });
    await run('label', { text: id, photo: id });
    const [used] = gallery.usage(id);
    assert.equal(gallery.usage(id).length, 1);
    assert.equal(used?.status, 'success');
    const mention = store.actions().find(action => action.args.photo === id)!;
    const preview = legacyV04(store).forgetPreview(origin.id);
    assert.equal(preview.hasDrawings, true);
    legacyV04(store).forget(origin.id, { planVersion: preview.planVersion, deleteDrawings: true });
    assert.deepEqual(store.actionById(used!.id)!.result, { redacted: true });
    assert.deepEqual(store.actionById(mention.id)!.result, { ok: true });
  } finally {
    await host.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

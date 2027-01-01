import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAppManifest, type AppContext } from '@qiuyue-os/app-sdk';
import { AppHost } from '../../src/app-host.js';
import { Monitor, type DisplayPacket } from '../../src/monitor.js';
import { Store } from '../../src/store.js';
import { createWebReaderApp } from '../../src/apps/web-reader/index.js';
import { createWebSearchApp } from '../../src/apps/web-search/index.js';
import { config, deferred, makeTestAppInstance } from '../helpers/runtime.js';

test('activity signals and text details accept only bounded inert descriptors', () => {
  const validate = (contributes: unknown) => validateAppManifest({ id: 'notes', apiVersion: 3, contributes });
  const view = { id: 'entries', title: 'Entries', layout: 'list', manageCommand: 'view', detail: { kind: 'text', manageCommand: 'read' } };
  const signal = { id: 'draft', kind: 'writing', operation: 'save_note', job: 'publish' };
  const manifest = validate({ activities: [signal], views: [view] });
  assert.deepEqual(manifest.contributes?.activities, [signal]);
  assert.deepEqual(manifest.views, [view]);
  for (const changed of [
    { kind: 'any private string' }, { operation: 'read card' }, { job: '' }, { job: undefined, operation: undefined },
    { key: 'app:other:jobs' }, { title: 'private' }, { id: '../home' },
  ]) assert.throws(() => validate({ activities: [{ ...signal, ...changed }] }), /activities/);
  assert.throws(() => validate({ activities: [signal, { ...signal, id: 'another' }] }), /unique/);
  for (const changed of [
    { kind: 'html' }, { manageCommand: 'write' }, { path: 'data/db' }, { manageCommand: 'read_external' },
  ]) assert.throws(() => validate({ views: [{ ...view, detail: { ...view.detail, ...changed } }] }), /detail/);
  assert.throws(() => validate({ views: [{ ...view, layout: 'audio' }] }), /detail/);
});

test('active App operations and named background jobs supply coarse presence through the live monitor', async () => {
  const store = new Store(':memory:');
  const host = new AppHost();
  const monitor = new Monitor(config(), store, 20, undefined, { appActivity: tool => host.appActivity(tool) });
  host.activityChanged = () => monitor.activityChanged();
  const gate = deferred();
  try {
    let context!: AppContext;
    const instance = makeTestAppInstance({
      id: 'studio', apiVersion: 3, traits: { multiInstance: true },
      contributes: { activities: [
        { id: 'listen', kind: 'listening', operation: 'sample' },
        { id: 'speech', kind: 'speaking', job: 'generation' },
      ] },
      setup(ctx) {
        context = ctx;
        ctx.tool({ name: 'sample', description: 'Sample', parameters: { type: 'object', properties: {} }, execute: () => ({}) });
      },
    }, { store, instanceId: 'music_room' });
    host.install([instance, makeTestAppInstance(createWebReaderApp(), { store }), makeTestAppInstance(createWebSearchApp(), { store })]);
    assert.equal(host.appActivity('read_webpage'), 'reading');
    assert.equal(host.appActivity('search_web'), 'searching');
    assert.equal(host.appActivity('unrelated__sample'), undefined);
    assert.equal(host.appActivity('sample'), undefined);

    monitor.startRun('presence', { batchId: 'demo', events: [] });
    monitor.agentEvent({ type: 'tool_execution_start', toolCallId: 'one', toolName: 'music_room__sample', args: {} });
    assert.equal(monitor.snapshot().status.appActivity, 'listening');
    monitor.agentEvent({ type: 'tool_execution_end', toolCallId: 'one', toolName: 'music_room__sample', isError: false, result: { content: [] } });
    assert.equal(monitor.snapshot().status.appActivity, undefined);
    const packets: DisplayPacket[] = [];
    monitor.subscribe(undefined, packet => packets.push(packet));
    context.background(() => gate.promise, 'unrelated');
    assert.equal(monitor.snapshot().status.appActivity, undefined);
    context.background(() => gate.promise, 'generation');
    monitor.flush();
    assert.equal(monitor.snapshot().status.appActivity, 'speaking');
    gate.resolve();
    await instance.idle();
    monitor.flush();
    assert.equal(monitor.snapshot().status.appActivity, undefined);
    assert.deepEqual(packets.flatMap(packet => packet.type === 'event' && packet.change.type === 'status'
      ? [packet.change.status.appActivity] : []), ['speaking', undefined]);
  } finally {
    gate.resolve();
    await host.stop();
    monitor.close();
    store.close();
  }
});

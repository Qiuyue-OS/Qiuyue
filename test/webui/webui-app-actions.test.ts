import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppHost } from '../../src/app-host.js';
import { AppManager } from '../../src/app-manager.js';
import { AppRegistry } from '../../src/app-registry.js';
import { loadConfig } from '../../src/config.js';
import { handleControl, serveControl } from '../../src/control.js';
import { Store } from '../../src/store.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';

test('App actions pin the operator confirmation to the static and running declaration and instance settings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'app-actions-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.apps = {
    first: { app: 'notes', enabled: true, settings: { shelf: 'a' } },
    second: { app: 'notes', enabled: true, settings: { shelf: 'b' } },
  };
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Test.');
  const pkg = join(dir, 'apps', 'notes');
  mkdirSync(pkg, { recursive: true });
  const title = { en: 'Save note', zh: '保存笔记' };
  const confirm = { en: 'Save?', zh: '保存吗？' };
  const save = { id: 'save', title, confirm, command: 'action_save' };
  const manifest = {
    apiVersion: 3, id: 'notes', traits: { multiInstance: true },
    contributes: {
      actions: [save, { ...save, id: 'fail', command: 'action_fail' }, { ...save, id: 'missing', command: 'action_missing' }],
      views: [{ id: 'notes', title: 'Notes', layout: 'list', manageCommand: 'view' }],
    },
  };
  const writeManifest = () => writeFileSync(join(pkg, 'app.json'), JSON.stringify(manifest));
  writeManifest();
  const module = join(pkg, 'index.mjs');
  writeFileSync(module, 'throw new Error("The WebUI must never load this code.");');
  const token = 'app-action-operator-test-0123456789';
  const { server } = await startTestWebUi(t, path, token);
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  async function readBinding() {
    const apps = await (await fetch(base + '/api/apps', { headers })).json();
    const first = apps.instances.find((item: any) => item.instanceId === 'first');
    assert.equal(first.views[0].id, 'notes');
    assert.ok(first.actionRevision);
    return { hash: apps.configHash, revision: first.actionRevision };
  }
  const invoke = async (id: string, body: unknown, instance = 'first') => {
    const res = await fetch(base + '/api/apps/' + instance + '/actions/' + id, {
      method: 'POST', body: JSON.stringify(body), headers,
    });
    return { status: res.status, data: await res.json() };
  };
  const binding = await readBinding();
  assert.equal((await invoke('save', binding)).status, 503);

  writeFileSync(module, `export default {
    apiVersion: 3, id: 'notes',
    setup(ctx) {
      ctx.manage('view', () => ({ items: [], total: ctx.storage.get('count', 0) }));
      ctx.manage('action_save', async args => {
        if (Object.keys(args).length) throw new Error('Unexpected arguments.');
        ctx.storage.set('count', ctx.storage.get('count', 0) + 1);
        return { private: 'secret', nonJSON: 42n };
      });
      ctx.manage('action_other', () => ctx.storage.set('count', 99));
      ctx.manage('action_fail', async () => { throw new Error('secret'); });
      ctx.manage(() => ctx.storage.set('count', 100));
    }
  };`);
  const config = loadConfig(path);
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const registry = new AppRegistry({ appsDirectory: config.appsDirectory });
  const manager = new AppManager({ config, registry, host: new AppHost(), store });
  deferCleanup(t, () => manager.stop());
  await manager.start();
  const control = await serveControl(config.socket, req => handleControl(store, req, undefined, manager, { configPath: path, config }));
  deferCleanup(t, () => control[Symbol.asyncDispose]());

  assert.deepEqual(await invoke('save', binding), { status: 200, data: { ok: true } });
  const view = await (await fetch(base + '/api/apps/first/view/notes', { headers })).json();
  assert.equal(view.data.total, 1);
  assert.equal((await invoke('action_other', binding)).status, 404);
  assert.equal((await invoke('save', { ...binding, command: 'action_other' })).status, 400);
  assert.equal((await invoke('save?command=action_other', binding)).status, 400);
  assert.equal((await invoke('save', { hash: binding.hash })).status, 400);
  assert.equal((await invoke('missing', binding)).status, 409);
  const failure = await invoke('fail', binding);
  assert.equal(failure.status, 502);
  assert.doesNotMatch(JSON.stringify(failure), /secret/);

  // Same action ID but a different command. Neither a stale page nor a fresh
  // page talking to the old running App may invoke the replacement.
  save.command = 'action_other';
  writeManifest();
  assert.equal((await invoke('save', binding)).status, 409);
  assert.equal((await invoke('save', await readBinding())).status, 409);
  save.command = 'action_save';
  writeManifest();
  raw.apps.first.settings.shelf = 'c';
  writeFileSync(path, JSON.stringify(raw));
  assert.equal((await invoke('save', binding)).status, 409);
  assert.equal((await invoke('save', await readBinding())).status, 409);
  assert.equal((await invoke('save', await readBinding(), 'second')).status, 200);
  raw.apps.first.enabled = false;
  writeFileSync(path, JSON.stringify(raw));
  assert.equal((await invoke('save', await readBinding())).status, 409);
  assert.equal(store.setting('app:first:count', 0), 1);
  assert.equal(store.setting('app:second:count', 0), 1);
});

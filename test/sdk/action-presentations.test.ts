import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppHost, createAppInstance } from '../../src/app-host.js';
import { validateAppManifest } from '../../src/app-sdk.js';
import { loadConfig } from '../../src/config.js';
import { Monitor, toolExecution } from '../../src/monitor.js';
import { Store } from '../../src/store.js';
import { recentActionPresentations } from '../../src/store/action-presentations.js';
import { deferCleanup } from '../helpers/cleanup.js';
import { startTestWebUi } from '../helpers/webui-server.js';

const title = { en: 'React to post', zh: '回应动态' };
const app = { id: 'forum', apiVersion: 3, traits: { multiInstance: true },
  management: { label: { en: 'Forum', zh: '论坛' } },
  contributes: { operations: [{ id: 'react', title }] } };

test('operation descriptors use native names and share one validated, bilingual label map', () => {
  const manifest = validateAppManifest(app);
  assert.deepEqual(manifest.management?.operations, { react: title });
  assert.deepEqual(validateAppManifest(manifest), manifest);
  assert.throws(() => validateAppManifest({ ...app, management: { operations: { react: { ...title, en: 'Repost' } } } }), /conflicts/);
  for (const bad of [{ id: 'react' }, { id: 'a/b', title }, { id: 'constructor', title }, { id: 'react', title, url: '/' }]) {
    assert.throws(() => validateAppManifest({ ...app, contributes: { operations: [bad] } }));
  }
  const operations = Array.from({ length: 512 }, (_, i) => ({ id: '_reactToPost' + i, title }));
  assert.equal(validateAppManifest({ ...app, contributes: { operations } }).contributes?.operations?.length, 512);
  assert.throws(() => validateAppManifest({ ...app, contributes: { operations: [...operations, { id: 'more', title }] } }));
});

test('operator action presentation survives a cold restart without App code and follows the real receipt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qy-present-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.apps = {};
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Synthetic.');
  const cfg = loadConfig(path);
  const store = new Store(cfg.database);
  deferCleanup(t, () => store.close());
  const host = new AppHost();
  const instance = await createAppInstance({
    instanceId: 'one', directory: dir, dataDirectory: join(dir, 'data', 'one'), store, settings: {}, host,
    credential: () => undefined,
    definition: {
      ...validateAppManifest(app),
      setup(ctx) {
        ctx.display({
          action(operation, args) {
            if (operation === 'throw') throw new Error('broken projection');
            if (operation === 'send') return { message: { direction: 'outgoing',
              parts: [{ kind: 'text', text: 'Hello chat' }, { kind: 'image', text: 'photo', url: 'https://private.invalid/signed' }] } };
            if (operation === 'react') return {
              activity: { target: 'Post 42', summary: String(args.caption),
                media: [{ kind: 'image', text: 'photo', url: 'file:///hidden.png' }] },
            };
          },
        });
      },
    },
  });
  await instance.start();
  host.install([instance]);
  deferCleanup(t, () => host.stop());
  const keys = ['demo-value'];
  const monitor = new Monitor(cfg, store, 2000, () => undefined, { operation: name => host.operationPresentation(name) }, () => keys);
  monitor.startRun('run:one', { batchId: 'batch:one', events: [] });
  const args = { caption: '👍 demo-value', internal: 'private-argument' };
  monitor.agentEvent({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'one__react', args });
  const { action } = toolExecution.run({ runId: 'run:one', callId: 'c1' },
    () => store.beginAction('k', 'one__react', args, []));
  store.finishAction(action.id, 'unknown', { private: 'private-result' });
  const live = monitor.snapshot().items.find(row => row.id === action.id)!;
  assert.equal(live.toolCallId, 'c1');
  assert.equal(live.operationTitle?.zh, '回应动态 · 论坛');
  assert.equal(live.activity?.target, 'Post 42');
  assert.equal(live.state, 'unknown');
  assert.ok(!JSON.stringify(live).includes('demo-value'));
  assert.equal(live.activity?.media?.[0]?.url, undefined);
  const send = store.beginAction('m', 'one__send', {}, []).action;
  store.finishAction(send.id, 'success', {});
  const relay = store.beginAction('via', 'one__relay', { private: 'wrapper-args' }, [], [], null,
    'demo:primary:private:thread', true, {
      instance: 'delivery', account: { platform: 'demo', accountId: 'primary' }, effect: 'send',
      content: { body: ['From the normalized message'], cards: [{ title: 'Title', target: 'https://private.invalid' }] },
    }).action;
  store.finishAction(relay.id, 'success', {});
  const broken = store.beginAction('b', 'one__throw', {}, []).action;
  store.finishAction(broken.id, 'failed', {});
  assert.equal(monitor.snapshot().items.find(row => row.id === broken.id)?.state, 'failed');
  monitor.close();
  await host.stop();
  const cold = new Monitor(cfg, store, 2000, () => undefined, undefined, () => keys);
  deferCleanup(t, () => cold.close());
  const history = cold.snapshot().items;
  assert.equal(history.find(row => row.id === send.id)?.message?.parts[0]?.text, 'Hello chat');
  assert.deepEqual(history.find(row => row.id === relay.id)?.message?.parts, [
    { kind: 'text', text: 'From the normalized message' }, { kind: 'card', text: 'Title' },
  ]);
  assert.equal(history.find(row => row.id === action.id)?.activity?.target, 'Post 42');
  assert.equal(history.find(row => row.id === action.id)?.toolCallId, 'c1');
  const persisted = JSON.stringify(store.db.prepare('SELECT data FROM action_presentations').all());
  assert.doesNotMatch(persisted, /demo-value|private-argument|private-result|signed|hidden.png|wrapper-args|private.invalid/);

  const token = 'test-only-operator-token-12345';
  const { server } = await startTestWebUi(t, path, token);
  const call = async (params: string) => {
    const res = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/events/recent?' + params,
      { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await call('limit=12')).actions, undefined);
  const offline = (await call('limit=12&actions=1')).actions;
  assert.equal(offline.find((a: any) => a.id === action.id)?.state, 'unknown');
  assert.doesNotMatch(JSON.stringify(offline), /private-argument|private-result|signed/);
  assert.doesNotMatch(JSON.stringify(recentActionPresentations(store.db, 12, ['Post 42'])), /Post 42/);
  store.db.prepare("UPDATE actions SET result='{\"redacted\":true}' WHERE id=?").run(action.id);
  store.db.prepare('DELETE FROM actions WHERE id=?').run(send.id);
  store.db.prepare("UPDATE actions SET args='{}' WHERE id=?").run(relay.id);
  assert.deepEqual(recentActionPresentations(store.db, 12, []).map(a => a.id), [broken.id]);
});

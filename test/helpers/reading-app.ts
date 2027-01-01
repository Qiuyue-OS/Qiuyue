import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../../src/app-host.js';
import { AppManager } from '../../src/app-manager.js';
import { AppRegistry } from '../../src/app-registry.js';
import { Store } from '../../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../../src/tool-runtime.js';
import type { publicFetch } from '../../src/web.js';
import { dropEvents } from './runtime.js';
import { installPackagedApp, makeAppTestConfig } from './packaged-apps.js';

export async function openReadingApp(t: TestContext, fetchUrl: typeof publicFetch, options: {
  app: string; instanceId: string; settings: Record<string, unknown>; chat?: boolean;
  credential?: (name: string) => string | undefined; tokenEnv?: string;
}) {
  const { app, instanceId, settings, chat, credential, tokenEnv } = options;
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-reading-'));
  const appsDirectory = join(dir, 'apps');
  const cfg = makeAppTestConfig({
    appsDirectory, appsDataDirectory: join(dir, 'data'),
    apps: {
      [instanceId]: { app, enabled: true, tokenEnv, settings },
      ...(chat ? { local_main: { app: 'local-chat', accountId: 'default' } } : {}),
    },
  });
  cfg.policies.conversations['local:default:private:silent'] = { mode: 'observe-only' };
  await installPackagedApp(appsDirectory, app);
  if (chat) await installPackagedApp(appsDirectory, 'local-chat');
  function open() {
    const store = new Store(join(dir, 'life.sqlite'));
    const host = new AppHost();
    const registry = new AppRegistry({ appsDirectory });
    const manager = new AppManager({ config: cfg, registry, host, store, fetchUrl, credential: credential ?? (() => undefined) });
    const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
    const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
    const tools = host.bind(runtime);
    async function run(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
      const tool = tools([]).find(tool => tool.name === (name.includes('__') ? name : `${instanceId}__${name}`));
      assert.ok(tool, JSON.stringify(manager.status().apps));
      const result = await tool.execute('test', args, signal);
      return JSON.parse((result.content[0] as { text: string }).text);
    }
    return { run, registry, manager, store, host, runtime, thought, cfg };
  }
  const h = {
    ...open(),
    async restartWithout(...sources: string[]) {
      await h.manager.stop();
      dropEvents(h.store, ...sources);
      h.store.close();
      Object.assign(h, open());
      await h.manager.start();
    },
  };
  t.after(async () => {
    await h.manager.stop();
    if (h.store.db.isOpen) h.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await h.manager.start();
  return h;
}

export async function checkHistoryShare(
  h: Awaited<ReturnType<typeof openReadingApp>>, sourceId: string, eventKind: string, expected: string,
) {
  const now = Date.now();
  for (let i = 1; i <= 35; i++) {
    h.store.receive({ key: 'other-' + i, kind: 'other', at: now + i, text: 'Unrelated', payload: {} }, true);
  }
  h.thought.sources = new Set(h.store.recent(30).map(event => event.id));
  assert.ok(!h.thought.sources.has(sourceId));
  const [entry] = (await h.run('history')).items;
  assert.equal(entry.sourceId, sourceId);
  const sent = await h.run('share', { id: entry.id, conversation: 'local:default:private:main' });
  const action = h.store.actionById(sent.actionId)!;
  const list = async () => (await h.run('local_main__list_messages', { room_id: 'main' })).result;
  const view = () => h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any;
  assert.equal(action.status, 'success');
  assert.ok(h.thought.sources.has(sourceId));
  assert.equal(h.store.event(sent.sourceId)?.kind, eventKind);
  assert.equal((await list()).messages[0].text, expected);
  assert.equal(view().items[0].title, expected);
  assert.ok(action.sources.includes(sourceId));
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveDefaultGalleryDirectory } from '../src/config.js';
import { WebUi } from '../src/webui/server.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import type { WorkspaceStore } from '../src/apps/workspace/index.js';
import { LifeRuntime, type KernelAppJobSummary } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { handleControl, serveControl } from '../src/control.js';

const token = 'webui-os-test-token-0123456789';
const packagesDir = fileURLToPath(new URL('../packages/', import.meta.url));

type CallFn = (
  path: string,
  init?: { method?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; body: any }>;

function installStaticPkg(dir: string, appId: string, poison = true) {
  const dest = join(dir, 'apps', appId);
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(packagesDir, appId, 'app.json'), join(dest, 'app.json'));
  copyFileSync(join(packagesDir, appId, 'catalog.json'), join(dest, 'catalog.json'));
  if (poison) {
    writeFileSync(
      join(dest, 'index.mjs'),
      `throw new Error("ADR-0020 violation: WebUI must never execute ${appId}/index.mjs");\n`,
    );
  }
}

function installSyntheticLocalChat(dir: string, mode: 'runnable' | 'poison' = 'runnable') {
  const dest = join(dir, 'apps/local-chat');
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'app.json'), JSON.stringify({
    id: 'local-chat',
    apiVersion: 3,
    name: 'Local Chat',
    version: '1.0.0',
    description: 'Direct local social chat without external chat platforms.',
    category: 'chat',
    defaultEnabled: false,
    defaultInstancePrefix: 'local',
    traits: {
      multiInstance: true,
      reload: 'hot',
      essential: false,
      account: {
        platform: 'local',
        accountIdPattern: '^[a-zA-Z0-9_-]{1,32}$',
        required: true,
        tokenOptional: true,
      },
    },
    provides: ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice'],
    views: [
      {
        id: 'messages',
        title: 'Local Chat',
        titleZh: '本地对话',
        description: 'Direct local social conversations (ADR-0003).',
        descriptionZh: '本地直接社交对话记录（ADR-0003）。',
        layout: 'list',
        manageCommand: 'view',
      },
    ],
    defaults: { defaultRoom: 'main', defaultSenderName: 'Operator' },
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        defaultRoom: { type: 'string' },
        defaultSenderName: { type: 'string' },
      },
    },
  }, null, 2));

  if (mode === 'poison') {
    writeFileSync(join(dest, 'index.mjs'), 'throw new Error("ADR-0020: must not execute local-chat");\n');
    return;
  }

  writeFileSync(join(dest, 'index.mjs'), `export default {
    id: 'local-chat',
    apiVersion: 3,
    setup(ctx) {
      let seq = 0;
      const getMessages = () => ctx.storage.get('messages', []) ?? [];
      ctx.manage('send', args => {
        const text = String(args.text ?? '').trim();
        const roomId = String(args.roomId ?? ctx.settings.defaultRoom ?? 'main');
        const senderId = String(args.senderId ?? 'owner');
        const senderName = String(args.senderName ?? ctx.settings.defaultSenderName ?? 'User');
        const msg = {
          id: 'lc-' + (++seq),
          roomId,
          senderId,
          senderName,
          text,
          extraKeys: Object.keys(args).sort(),
          createdAt: Date.now(),
        };
        const list = getMessages();
        list.unshift(msg);
        ctx.storage.set('messages', list);
        return { ok: true, messageId: msg.id, roomId, senderId, senderName, receivedArgs: args };
      });
      ctx.manage('view', args => {
        const roomId = typeof args.roomId === 'string' && args.roomId ? args.roomId : undefined;
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const filtered = getMessages().filter(m => {
          if (roomId && m.roomId !== roomId) return false;
          if (query && !m.text.toLowerCase().includes(query) && !m.senderName.toLowerCase().includes(query)) return false;
          return true;
        });
        return {
          items: filtered.slice(offset, offset + limit).map(m => ({
            id: m.id,
            title: m.senderName + ': ' + m.text,
            subtitle: 'room ' + m.roomId,
            meta: 'sender:' + m.senderId,
            createdAt: m.createdAt,
          })),
          total: filtered.length,
          roomId: roomId ?? 'main',
          echoArgs: args,
        };
      });
      ctx.manage('secret_admin', () => {
        ctx.storage.set('secret_called', true);
        return { pwned: true };
      });
    },
  };\n`);
}

function installSyntheticBridgeApp(dir: string) {
  const dest = join(dir, 'apps/mcp-bridge');
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'app.json'), JSON.stringify({
    id: 'mcp-bridge',
    apiVersion: 3,
    name: 'MCP Bridge',
    version: '1.0.0',
    description: 'Governed MCP bridge over HTTP or stdio.',
    category: 'bridge',
    defaultEnabled: false,
    defaultInstancePrefix: 'mcp',
    traits: { multiInstance: true, reload: 'hot', essential: false },
    permissions: {
      network: ['api.example.com', 'loopback'],
      history: 'none',
      peerCapabilities: [],
      credentials: ['MCP_API_KEY'],
    },
    views: [
      {
        id: 'tools',
        title: 'MCP Tools & Calls',
        titleZh: 'MCP 工具与调用',
        description: 'Cached remote MCP tools.',
        descriptionZh: '缓存的远端 MCP 工具。',
        layout: 'list',
        manageCommand: 'view',
      },
    ],
    defaults: { transport: 'http' },
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { transport: { type: 'string', enum: ['http', 'stdio'] } },
    },
  }, null, 2));
  writeFileSync(join(dest, 'index.mjs'), 'throw new Error("ADR-0020: WebUI must never import mcp-bridge/index.mjs");\n');
}

async function withOsWebUi(
  work: (ctx: { call: CallFn; dir: string; port: number; configPath: string; paths: ReturnType<typeof WebUi.paths> }) => Promise<void>,
  setup?: (dir: string, base: Record<string, any>) => Record<string, any>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-os-'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue, a thoughtful digital life.\n');
  const finalConfig = setup ? setup(dir, base) : base;
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(finalConfig, null, 2) + '\n');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({
    version: 1,
    credentials: { MODEL_API_KEY: 'sk-test-secret-do-not-leak-0001' },
    changes: [],
  }));
  const paths = WebUi.paths(configPath);
  const app = new WebUi(configPath, token, paths);
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call: CallFn = async (path, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text */ }
    return { status: response.status, body };
  };
  try {
    await work({ call, dir, port, configPath, paths });
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('GET /api/apps exposes static provides, requires, permissions, and views without executing external code (ADR-0020)', () => withOsWebUi(async ({ call }) => {
  const res = await call('/api/apps');
  assert.equal(res.status, 200);

  const wsTpl = res.body.templates.find((t: any) => t.id === 'workspace');
  assert.ok(wsTpl);
  assert.equal(wsTpl.category, 'workspace');
  assert.deepEqual(wsTpl.provides, []);
  assert.deepEqual(wsTpl.requires, []);
  assert.equal(wsTpl.permissions, null);
  assert.equal(wsTpl.views.length, 1);
  assert.equal(wsTpl.views[0].id, 'files');
  assert.equal(wsTpl.views[0].manageCommand, 'view');

  const discordTpl = res.body.templates.find((t: any) => t.id === 'discord');
  assert.ok(discordTpl.provides.includes('messaging.sendText'));
  assert.ok(discordTpl.provides.includes('messaging.sendLink'));

  const biliTpl = res.body.templates.find((t: any) => t.id === 'bilibili');
  assert.deepEqual(biliTpl.requires, ['messaging.sendLink']);
  assert.equal(biliTpl.views[0].id, 'history');
  assert.equal(biliTpl.views[0].layout, 'cards');

  const bridgeTpl = res.body.templates.find((t: any) => t.id === 'mcp-bridge');
  assert.equal(bridgeTpl.category, 'bridge');
  assert.deepEqual(bridgeTpl.permissions, {
    network: ['api.example.com', 'loopback'],
    history: 'none',
    peerCapabilities: [],
    credentials: ['MCP_API_KEY'],
  });
  assert.equal(bridgeTpl.views[0].id, 'tools');

  // Instances expose the same static metadata
  const wsInst = res.body.instances.find((i: any) => i.instanceId === 'workspace');
  assert.equal(wsInst.views[0].id, 'files');

  const bridgeInst = res.body.instances.find((i: any) => i.instanceId === 'mcp_main');
  assert.equal(bridgeInst.category, 'bridge');
  assert.equal(bridgeInst.permissions.history, 'none');
  assert.deepEqual(bridgeInst.permissions.network, ['api.example.com', 'loopback']);
  assert.equal(bridgeInst.views[0].id, 'tools');

  const biliInst = res.body.instances.find((i: any) => i.instanceId === 'bili_main');
  assert.deepEqual(biliInst.requires, ['messaging.sendLink']);
  assert.equal(biliInst.views[0].id, 'history');
}, (dir, base) => {
  installStaticPkg(dir, 'discord', true);
  installStaticPkg(dir, 'bilibili', true);
  installSyntheticBridgeApp(dir);
  installSyntheticLocalChat(dir, 'poison');
  base.apps.bili_main = { app: 'bilibili', enabled: true };
  base.apps.mcp_main = { app: 'mcp-bridge', enabled: true, settings: { transport: 'http' } };
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  return base;
}));

test('GET /api/apps/:instanceId/view/:viewId validates static views, rejects non-manifest commands, handles offline 503 and live data', () => withOsWebUi(async ({ call, configPath }) => {
  // 1. Offline checks (zero external code executed, ADR-0020)
  assert.equal((await call('/api/apps/workspace/view/files', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/apps/unknown_inst/view/files')).status, 404);
  assert.equal((await call('/api/apps/workspace/view/nonexistent')).status, 404);
  // Non-manifest command name in viewId (workspace supports manage('read'), NOT declared as a view) -> 404
  assert.equal((await call('/api/apps/workspace/view/read')).status, 404);
  // Explicit command/manageCommand query override rejected -> 400
  assert.equal((await call('/api/apps/workspace/view/files?command=read')).status, 400);
  assert.equal((await call('/api/apps/workspace/view/files?manageCommand=delete')).status, 400);
  // Invalid IDs & pagination bounds -> 400
  assert.equal((await call('/api/apps/bad__id/view/files')).status, 400);
  assert.equal((await call('/api/apps/workspace/view/BAD_VIEW')).status, 400);
  assert.equal((await call('/api/apps/workspace/view/files?limit=0')).status, 400);
  assert.equal((await call('/api/apps/workspace/view/files?limit=999')).status, 400);
  assert.equal((await call('/api/apps/workspace/view/files?offset=-1')).status, 400);

  // Valid view while daemon is offline -> 503 with bilingual message
  const offline = await call('/api/apps/workspace/view/files');
  assert.equal(offline.status, 503);
  assert.match(offline.body.error, /offline/i);
  assert.match(offline.body.error, /常驻进程/);

  // 2. Start live daemon with workspace + runnable local-chat
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const host = new AppHost();
  let wsStore: WorkspaceStore | undefined;
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({
      store,
      host,
      embedding: cfg.embedding,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
      timeZone: cfg.timeZone,
      actionsPerHour: cfg.limits.actionsPerHour,
      onWorkspaceReady: s => { wsStore = s; },
    }),
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, cancelCompaction: () => false, cancelThought: () => {}, abort: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({ config: cfg, registry, host, store });
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager, {
    config: cfg,
    configPath,
    appJobs: () => manager.listJobs(),
    appHealth: () => manager.appHealth(),
  }));

  try {
    await manager.start();
    assert.ok(wsStore, 'workspace store started');
    wsStore.write('notes/rain.md', '# Rainy Evening\nListening to rain by the window.\n');
    wsStore.write('drafts/tea.md', '# Oolong Tea Notes\nWarm roast.\n');

    // Valid view query with search + limit + offset
    const wsRes = await call('/api/apps/workspace/view/files?query=rain&limit=10&offset=0');
    assert.equal(wsRes.status, 200);
    assert.equal(wsRes.body.instanceId, 'workspace');
    assert.equal(wsRes.body.appId, 'workspace');
    assert.equal(wsRes.body.view.id, 'files');
    assert.equal(wsRes.body.view.layout, 'list');
    assert.equal(wsRes.body.data.total, 1);
    assert.equal(wsRes.body.data.items[0].id, 'notes/rain.md');
    assert.equal(wsRes.body.data.items[0].title, 'Rainy Evening');

    // Non-manifest command `secret_admin` on live local_main MUST be rejected (404 / 400) and never executed
    assert.equal((await call('/api/apps/local_main/view/secret_admin')).status, 404);
    assert.equal((await call('/api/apps/local_main/view/messages?command=secret_admin')).status, 400);
    assert.equal((await call('/api/apps/local_main/view/messages?manageCommand=secret_admin')).status, 400);

    // Valid query params forwarded cleanly to local-chat manage('view')
    const lcView = await call('/api/apps/local_main/view/messages?roomId=study&query=hello&limit=25&offset=0&id=lc-1');
    assert.equal(lcView.status, 200);
    assert.equal(lcView.body.appId, 'local-chat');
    assert.deepEqual(lcView.body.data.echoArgs, {
      query: 'hello',
      limit: 25,
      offset: 0,
      id: 'lc-1',
      roomId: 'study',
    });
  } finally {
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}, (dir, base) => {
  installSyntheticLocalChat(dir, 'runnable');
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  return base;
}));

test('POST /api/apps/:instanceId/local-chat enforces auth/origin/app type/enabled state and forwards social messages (ADR-0003)', () => withOsWebUi(async ({ call, configPath }) => {
  // 1. Auth, Origin, Content-Type enforcement
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'Hi' }, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'Hi' }, headers: { Origin: 'http://attacker.example' } })).status, 403);
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'Hi' }, headers: { 'Content-Type': 'text/plain' } })).status, 415);

  // 2. Rejects unknown, non-local-chat, and disabled instances
  assert.equal((await call('/api/apps/missing_inst/local-chat', { method: 'POST', body: { text: 'Hi' } })).status, 404);
  assert.equal((await call('/api/apps/workspace/local-chat', { method: 'POST', body: { text: 'Hi' } })).status, 400);
  assert.equal((await call('/api/apps/local_off/local-chat', { method: 'POST', body: { text: 'Hi' } })).status, 409);

  // 3. Payload validation
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: {} })).status, 400);
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: '   ' } })).status, 400);
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'a'.repeat(4001) } })).status, 400);
  assert.equal((await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'Hi', roomId: 'bad\nroom' } })).status, 400);

  // 4. Offline daemon -> 503 bilingual message
  const offline = await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'Hello offline' } });
  assert.equal(offline.status, 503);
  assert.match(offline.body.error, /offline/i);
  assert.match(offline.body.error, /常驻进程/);

  // 5. Live daemon -> forwards validated social payload and strips unknown properties
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const host = new AppHost();
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({ store, host, defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg) }),
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, cancelCompaction: () => false, cancelThought: () => {}, abort: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({ config: cfg, registry, host, store });
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager));

  try {
    await manager.start();
    const sent = await call('/api/apps/local_main/local-chat', {
      method: 'POST',
      body: {
        text: 'Good evening, how is the rain?',
        roomId: 'tea_room',
        senderId: 'alice',
        senderName: 'Alice',
        controlOverride: 'pause', // unexpected field must be stripped
      },
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.ok, true);
    assert.equal(sent.body.roomId, 'tea_room');
    assert.equal(sent.body.senderId, 'alice');
    assert.equal(sent.body.senderName, 'Alice');
    assert.deepEqual(sent.body.receivedArgs, {
      text: 'Good evening, how is the rain?',
      roomId: 'tea_room',
      senderId: 'alice',
      senderName: 'Alice',
    });

    // View reflects the newly sent local chat message
    const viewed = await call('/api/apps/local_main/view/messages?roomId=tea_room');
    assert.equal(viewed.status, 200);
    assert.equal(viewed.body.data.total, 1);
    assert.match(viewed.body.data.items[0].title, /Good evening, how is the rain/);
  } finally {
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}, (dir, base) => {
  installSyntheticLocalChat(dir, 'runnable');
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  base.apps.local_off = { app: 'local-chat', enabled: false, accountId: 'off' };
  return base;
}));

test('GET /api/tasks, POST /api/tasks/cancel, and GET /api/health support offline fallback, validation, and live kernel/app diagnostics', () => withOsWebUi(async ({ call, configPath, paths }) => {
  // Seed SQLite with paused state, pending rest wake, and pending events (before daemon starts)
  {
    const seed = new Store(paths.database, true);
    try {
      seed.setSetting('paused', true);
      seed.setSetting('restingSince', Date.now() - 60_000);
      seed.schedule('Wake after rain', 'life', Date.now() + 300_000, [], true);
      seed.receive({
        key: 'ev:1',
        kind: 'message',
        at: Date.now(),
        text: 'Hi',
        source: {
          platform: 'local',
          accountId: 'main',
          instance: 'local_main',
          conversation: 'local:main:private:main',
          conversationType: 'private',
          actor: 'local:user:owner',
          actorName: 'Owner',
          messageId: '1',
          own: false,
          addressed: true,
          attention: 'normal',
        },
        payload: {},
      }, false);
    } finally {
      seed.close();
    }
  }

  // 1. Offline GET /api/tasks reads SQLite strictly read-only
  const offlineTasks = await call('/api/tasks');
  assert.equal(offlineTasks.status, 200);
  assert.equal(offlineTasks.body.running, false);
  assert.equal(offlineTasks.body.paused, true);
  assert.equal(offlineTasks.body.lifeEnabled, true);
  assert.equal(offlineTasks.body.rest.resting, true);
  assert.equal(offlineTasks.body.rest.nextWake?.title, 'Wake after rain');
  assert.equal(offlineTasks.body.queue.waking, 1);
  assert.deepEqual(offlineTasks.body.appJobs, []);

  // 2. POST /api/tasks/cancel validates enum, auth, CSRF, and offline 409
  assert.equal((await call('/api/tasks/cancel', { method: 'POST', body: { target: 'thought' }, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/tasks/cancel', { method: 'POST', body: { target: 'thought' }, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('/api/tasks/cancel', { method: 'POST', body: { target: 'thought' }, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await call('/api/tasks/cancel', { method: 'POST', body: {} })).status, 400);
  assert.equal((await call('/api/tasks/cancel', { method: 'POST', body: { target: 'shutdown' } })).status, 400);
  assert.equal((await call('/api/tasks/cancel', { method: 'POST', body: { target: 'thought' } })).status, 409);

  // 3. Live daemon with active thought, appJobs, and appHealth
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const host = new AppHost();
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({ store, host, defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg) }),
  });

  let thoughtAborted = false;
  let resolveThought!: () => void;
  const thoughtPromise = new Promise<void>(r => { resolveThought = r; });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const brain = {
    thought,
    streaming: true,
    run: async () => { await thoughtPromise; },
    review: async () => {},
    steer: async () => false,
    consolidate: async () => {},
    cancelCompaction: () => false,
    cancelThought: () => { thoughtAborted = true; resolveThought(); },
    abort: () => { thoughtAborted = true; resolveThought(); },
  };
  store.setSetting('paused', false);
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({ config: cfg, registry, host, store });
  const sampleJobs: KernelAppJobSummary[] = [
    {
      instanceId: 'local_main',
      appId: 'local-chat',
      kind: 'every',
      label: 'heartbeat',
      running: false,
      runs: 5,
      failures: 1,
      lastStartedAt: Date.now() - 5000,
      lastFinishedAt: Date.now() - 4000,
      lastError: 'Transient poll timeout',
    },
  ];
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager, {
    config: cfg,
    configPath,
    appJobs: () => sampleJobs,
    appHealth: () => manager.appHealth(),
  }));

  try {
    await manager.start();
    // Manually mark runtime running & trigger a thought via tick()
    (runtime as any).started = true;
    (runtime as any).activeThought = { startedAt: Date.now() - 2000, cancelled: false };
    (runtime as any).work = thoughtPromise;

    const liveTasks = await call('/api/tasks');
    assert.equal(liveTasks.status, 200);
    assert.equal(liveTasks.body.running, true);
    assert.equal(liveTasks.body.thought.active, true);
    assert.equal(liveTasks.body.thought.streaming, true);
    assert.equal(liveTasks.body.appJobs.length, 1);
    assert.equal(liveTasks.body.appJobs[0].lastError, 'Transient poll timeout');

    // Cancel active thought
    const cancelled = await call('/api/tasks/cancel', { method: 'POST', body: { target: 'thought' } });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.body, { target: 'thought', cancelled: true });
    assert.equal(thoughtAborted, true);

    // Cancel idle review -> cancelled: false
    const idleCancel = await call('/api/tasks/cancel', { method: 'POST', body: { target: 'review' } });
    assert.equal(idleCancel.status, 200);
    assert.deepEqual(idleCancel.body, { target: 'review', cancelled: false });

    // GET /api/health merges live `apps` health summary
    const health = await call('/api/health');
    assert.equal(health.status, 200);
    assert.ok(health.body.apps, 'live GET /api/health includes apps summary');
    assert.ok(health.body.apps.running >= 2);
    assert.ok(health.body.apps.items.some((item: any) => item.instanceId === 'workspace' && item.state === 'running'));
  } finally {
    resolveThought();
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}, (dir, base) => {
  installSyntheticLocalChat(dir, 'runnable');
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  return base;
}));

test('AppsPage, WorkbenchPage, and Overview render OS categories, capability/permission chips, declarative views, local-chat composer, kernel tasks, Snapshot v2, and embodiment phase', () => withOsWebUi(async ({ configPath, port }) => {
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const host = new AppHost();
  let wsStore: WorkspaceStore | undefined;
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({
      store,
      host,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
      onWorkspaceReady: s => { wsStore = s; },
    }),
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, cancelCompaction: () => false, cancelThought: () => {}, abort: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({ config: cfg, registry, host, store });
  const sampleJobs: KernelAppJobSummary[] = [
    {
      instanceId: 'local_main',
      appId: 'local-chat',
      kind: 'background',
      label: 'sync',
      running: true,
      runs: 3,
      failures: 0,
      lastStartedAt: Date.now() - 1000,
    },
  ];
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager, {
    config: cfg,
    configPath,
    appJobs: () => sampleJobs,
    appHealth: () => manager.appHealth(),
  }));

  const { parseHTML } = await import('linkedom');
  const { render } = await import('preact');
  const prevGlobals = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    location: (globalThis as any).location,
    fetch: globalThis.fetch,
    addEventListener: (globalThis as any).addEventListener,
    removeEventListener: (globalThis as any).removeEventListener,
    history: (globalThis as any).history,
  };
  const baseFetch = globalThis.fetch;
  const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  (globalThis as any).window = window;
  (globalThis as any).document = document;
  (globalThis as any).location = { hash: '#/apps', reload() {} };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).addEventListener = () => {};
  (globalThis as any).removeEventListener = () => {};
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
    return baseFetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
  }) as typeof fetch;

  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(predicate(), `Timed out waiting for: ${label}\nHTML: ${document.getElementById('root')?.innerHTML.slice(0, 800)}`);
  };

  try {
    await manager.start();
    (runtime as any).started = true;
    wsStore!.write('notes/diary.md', '# Quiet Evening\nWriting notes in workspace.\n');

    const lib = await import('../src/webui/public/lib.js' as any);
    const { AppsPage } = await import('../src/webui/public/pages/apps.js' as any);
    const { WorkbenchPage } = await import('../src/webui/public/pages/workbench.js' as any);
    const { Overview } = await import('../src/webui/public/pages/overview.js' as any);
    const mountRoot = document.getElementById('root')!;
    const root = document.body;

    for (const lang of ['en', 'zh'] as const) {
      lib.setLang(lang);

      // 1. AppsPage: 8 OS categories, capability/permission badges, declarative View modal, local-chat ADR-0003 composer
      render(lib.html`<${AppsPage} />`, mountRoot);
      await waitUntil(() => root.innerHTML.includes('local_main'), `${lang}: AppsPage loaded`);

      for (const expectedCat of lang === 'zh'
        ? ['工作区', '具身', '感知', '桥接']
        : ['Workspace', 'Embodiment', 'Sense', 'Bridge']) {
        assert.ok(root.innerHTML.includes(expectedCat), `${lang}: category ${expectedCat} rendered`);
      }

      // Capability & permission audit chips are tucked inside the Configure modal.
      const cfgLabel = lang === 'zh' ? '配置' : 'Configure';
      const lcCardForCfg = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('local_main')) as any;
      assert.ok(lcCardForCfg, `${lang}: local_main card found`);
      const lcCfgBtn = [...lcCardForCfg.querySelectorAll('button')].find((b: any) => b.textContent.includes(cfgLabel)) as any;
      assert.ok(lcCfgBtn, `${lang}: local_main Configure button found`);
      lcCfgBtn.click();
      await waitUntil(() => root.innerHTML.includes('messaging.sendText'), `${lang}: provides capability chip rendered in Configure modal`);
      (root.querySelector('.modal button[aria-label]') as any)?.click();
      await waitUntil(() => !root.querySelector('.modal'), `${lang}: local_main Configure modal closed`);

      const senseCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('sense_main')) as any;
      if (senseCard) {
        const senseCfgBtn = [...senseCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(cfgLabel)) as any;
        senseCfgBtn?.click();
        await waitUntil(() => root.innerHTML.includes('api.example.com'), `${lang}: network permission chip rendered in Configure modal`);
        (root.querySelector('.modal button[aria-label]') as any)?.click();
        await waitUntil(() => !root.querySelector('.modal'), `${lang}: sense_main Configure modal closed`);
      }

      // Open declarative View modal on workspace
      const viewLabel = lang === 'zh' ? '查看内容' : 'View';
      const wsCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('workspace')) as any;
      assert.ok(wsCard, `${lang}: workspace card found`);
      const wsViewBtn = [...wsCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(viewLabel)) as any;
      assert.ok(wsViewBtn, `${lang}: workspace View button found`);
      wsViewBtn.click();
      await waitUntil(() => root.innerHTML.includes('Quiet Evening'), `${lang}: workspace file rendered in declarative view modal`);

      // Close workspace view modal, open local_main view modal + verify clean local-chat composer (no ADR-0003 badge)
      (root.querySelector('.modal button[aria-label]') as any)?.click();
      await waitUntil(() => !root.querySelector('.modal'), `${lang}: workspace view modal closed`);

      const lcOpenLabel = lang === 'zh' ? '打开' : 'Open';
      const lcCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('local_main')) as any;
      const lcViewBtn = [...lcCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(lcOpenLabel)) as any;
      assert.ok(lcViewBtn, `${lang}: local_main Open button found`);
      lcViewBtn.click();
      await waitUntil(() => Boolean(root.querySelector('.local-chat-composer')), `${lang}: local-chat composer rendered`);
      assert.ok(!root.innerHTML.includes('ADR-'), `${lang}: zero user-visible ADR codes in modal`);
      // Both starter room pills (main and lounge) and collapsed dual-room walkthrough render immediately.
      const pillTexts = [...root.querySelectorAll('.kind-pill')].map((el: any) => el.textContent.trim());
      assert.ok(pillTexts.includes('main') && pillTexts.includes('lounge'), `${lang}: starter two-room pills rendered`);
      assert.ok(root.querySelector('.local-chat-guide'), `${lang}: dual-room walkthrough rendered`);

      // Compose and send a local social message via the modal composer -> refreshes declarative view!
      const msgBox = root.querySelector('.local-chat-composer textarea') as any;
      assert.ok(msgBox, `${lang}: local chat textarea found`);
      const testMsg = `Hello from ${lang} composer`;
      msgBox.value = testMsg;
      msgBox.dispatchEvent(new window.Event('input', { bubbles: true }));
      const sendBtnLabel = lang === 'zh' ? '发送消息' : 'Send message';
      await waitUntil(() => {
        const btn = [...root.querySelectorAll('.local-chat-composer button')].find((b: any) => b.textContent.includes(sendBtnLabel)) as any;
        return Boolean(btn && !btn.disabled);
      }, `${lang}: Send message button enabled`);
      const sendBtn = [...root.querySelectorAll('.local-chat-composer button')].find((b: any) => b.textContent.includes(sendBtnLabel)) as any;
      sendBtn.click();
      await waitUntil(() => root.innerHTML.includes(testMsg), `${lang}: sent local-chat message rendered in view`);

      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: AppsPage unmounted`);

      // 2. WorkbenchPage Health tab: Kernel Tasks (with active task Cancel modal), App Runtime Health, and Life Snapshot v2 backup result
      let cancelResolved = false;
      (runtime as any).activeThought = { startedAt: Date.now() - 1500, cancelled: false };
      (runtime as any).work = new Promise<void>(resolve => {
        brain.cancelThought = brain.abort = () => {
          cancelResolved = true;
          (runtime as any).activeThought = undefined;
          (runtime as any).work = undefined;
          resolve();
        };
      });

      render(lib.html`<${WorkbenchPage} overview=${{ daemon: { running: true } }} subtab="health" />`, mountRoot);
      await waitUntil(
        () => Boolean(root.querySelector('.kernel-task-tile.is-active'))
          && root.innerHTML.includes(lang === 'zh' ? '应用运行健康状态' : 'App runtime health'),
        `${lang}: Workbench health rendered kernel tasks & app runtime health`,
      );
      assert.ok(root.innerHTML.includes('local_main'), `${lang}: app job & app health item rendered`);

      // Click Cancel on active thought tile -> confirm via modal -> calls POST /api/tasks/cancel
      const cancelLabel = lang === 'zh' ? '取消' : 'Cancel';
      const thoughtTile = root.querySelector('.kernel-task-tile.is-active') as any;
      assert.ok(thoughtTile, `${lang}: active thought tile rendered`);
      const cancelTaskBtn = [...thoughtTile.querySelectorAll('button')].find((b: any) => b.textContent.includes(cancelLabel) && !b.disabled) as any;
      assert.ok(cancelTaskBtn, `${lang}: enabled Cancel button on active thought`);
      cancelTaskBtn.click();
      const confirmCancelLabel = lang === 'zh' ? '确认取消' : 'Confirm cancel';
      await waitUntil(() => root.innerHTML.includes(confirmCancelLabel), `${lang}: task cancel confirmation modal opened`);
      const confirmCancelBtn = [...root.querySelectorAll('.modal button')].find((b: any) => b.textContent.includes(confirmCancelLabel)) as any;
      confirmCancelBtn.click();
      await waitUntil(() => cancelResolved && !root.querySelector('.modal'), `${lang}: active thought cancelled via modal`);

      // Trigger Hot Backup modal and create a real Life Snapshot v2 backup!
      const backupBtnLabel = lang === 'zh' ? '在线热备份' : 'Hot backup';
      const openBackupBtn = [...root.querySelectorAll('button')].find((b: any) => b.textContent.includes(backupBtnLabel)) as any;
      assert.ok(openBackupBtn, `${lang}: Hot backup button found`);
      openBackupBtn.click();
      const createBackupLabel = lang === 'zh' ? '立即创建热备份' : 'Create backup now';
      await waitUntil(() => root.innerHTML.includes(createBackupLabel), `${lang}: Hot backup modal opened`);
      const confirmBackupBtn = [...root.querySelectorAll('.modal button')].find((b: any) => b.textContent.includes(createBackupLabel)) as any;
      confirmBackupBtn.click();
      await waitUntil(
        () => root.innerHTML.includes('Snapshot v2') || root.innerHTML.includes('快照 v2'),
        `${lang}: Life Snapshot v2 backup result rendered`,
      );
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: WorkbenchPage unmounted`);

      // 3. Overview: Embodiment / Kernel Phase badge
      const nowAt = Date.now();
      render(
        lib.html`<${Overview}
          overview=${{
            config: { valid: true },
            daemon: { running: true, pid: process.pid, startedAt: nowAt - 10_000, changed: [] },
            service: null,
            live: { connected: true, message: '' },
            status: { paused: false, lifeEnabled: true, wakes: [], pursuits: [], actions: [] },
            busy: [],
            activity: { reviewing: undefined, lastTrace: undefined },
            counts: { experience: 2 },
            context: { continues: true },
            job: null,
          }}
          live=${{
            connected: true,
            message: '',
            status: { paused: false, lifeEnabled: true, phase: 'Thinking', modelCallsToday: 1, actionsThisHour: 0, pendingEvents: 0 },
            items: [{
              id: 'embodiment:state',
              at: nowAt,
              type: 'system',
              kind: 'embodiment',
              eventKind: 'embodiment',
              title: 'embodiment',
              text: JSON.stringify({ phase: 'thinking' }),
              quiet: true,
              state: 'thinking',
              embodiment: { phase: 'thinking', activity: '', resting: false, paused: false, lifeEnabled: true, at: nowAt },
            }],
          }}
          refresh=${() => {}} />`,
        mountRoot,
      );
      const phaseExpected = lang === 'zh' ? '运行中 · 思考中' : 'Running · Thinking';
      await waitUntil(() => root.innerHTML.includes(phaseExpected), `${lang}: Overview embodiment phase badge rendered`);
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: Overview unmounted`);

      // 4. Overview: First-run onboarding card, Local chat shortcut, and explicit silent reply-status strip
      render(
        lib.html`<${Overview}
          overview=${{
            config: { valid: true },
            configPath: 'config.json',
            daemon: { running: true, pid: process.pid, startedAt: nowAt - 10_000, changed: [] },
            service: null,
            live: { connected: true, message: '' },
            status: { paused: false, lifeEnabled: false, wakes: [], pursuits: [], actions: [] },
            busy: [],
            activity: { reviewing: undefined, lastTrace: undefined },
            counts: {},
            context: { continues: true },
            onboarding: {
              configExists: true,
              configValid: true,
              personaExists: true,
              credentialsExists: true,
              modelConfigured: true,
              modelKeyEnv: 'MODEL_API_KEY',
              modelKeySet: true,
              modelReady: true,
              modelProblem: null,
              localChatInstalled: true,
              localChatError: null,
              localChatInstances: [{ instanceId: 'local_main', enabled: true, accountId: 'main', defaultRoom: 'main', defaultSenderName: 'User' }],
              localChatViews: [{ id: 'messages', title: 'Messages', titleZh: '对话记录', layout: 'list' }],
              hasEnabledLocalChat: true,
              hasEnabledChat: true,
              hasEvents: false,
              ready: true,
            },
            job: null,
          }}
          live=${{
            connected: true,
            message: '',
            status: {
              paused: false,
              lifeEnabled: false,
              phase: 'Idle',
              modelCallsToday: 1,
              actionsThisHour: 0,
              pendingEvents: 0,
              lastRun: { id: 'r-quiet', at: nowAt - 1000, state: 'done', actionCount: 0 },
            },
            items: [],
          }}
          refresh=${() => {}} />`,
        mountRoot,
      );
      await waitUntil(
        () => Boolean(root.querySelector('.onboarding-card'))
          && Boolean(root.querySelector('.hero-shortcut-primary'))
          && root.innerHTML.includes(lang === 'zh' ? '本次选择不回复' : 'Chose not to reply'),
        `${lang}: Overview rendered onboarding card, local-chat shortcut, and silent status strip`,
      );
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: Overview onboarding unmounted`);
    }
  } finally {
    try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
    (globalThis as any).window = prevGlobals.window;
    (globalThis as any).document = prevGlobals.document;
    (globalThis as any).location = prevGlobals.location;
    globalThis.fetch = prevGlobals.fetch;
    (globalThis as any).addEventListener = prevGlobals.addEventListener;
    (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
    (globalThis as any).history = prevGlobals.history;
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}, (dir, base) => {
  installSyntheticLocalChat(dir, 'runnable');
  installSyntheticBridgeApp(dir);
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  base.apps.mcp_main = { app: 'mcp-bridge', enabled: false, settings: { transport: 'http' } };
  return base;
}));

test('GET /api/apps/:instanceId/view/:viewId enforces read-only manageCommand and --read-only, checks live appId on view/local-chat, and GET /api/health merges deduplicated live warnings', () => withOsWebUi(async ({ call, paths }) => {
  const recordedRequests: string[][] = [];
  const controlServer = await serveControl(paths.socket, req => {
    recordedRequests.push([...req.args]);
    if (req.args[0] === 'apps' && req.args[1] === 'manage') {
      const rest = req.args.slice(2);
      while (rest[0] === '--read-only' || rest[0] === '--expect-app') {
        const flag = rest.shift();
        if (flag === '--expect-app') {
          const expectedApp = rest.shift();
          const instIdx = rest[0] === '--read-only' ? 1 : 0;
          const targetInst = rest[instIdx];
          if (targetInst === 'slot_a' && expectedApp !== 'other-app') {
            throw new Error(`App instance "slot_a" is running as "other-app", which does not match expected app "${expectedApp}". Reload or restart the daemon before retrying.`);
          }
          if (targetInst === 'missing_inst') {
            throw new Error(`App instance "missing_inst" is unavailable for management.`);
          }
        }
      }
      return { items: [], total: 0, echoedArgs: req.args };
    }
    if (req.args[0] === 'health') {
      return {
        ok: false,
        checkedAt: new Date().toISOString(),
        apps: {
          total: 2,
          running: 1,
          failed: 1,
          restartRequired: 0,
          items: [
            { instanceId: 'local_main', appId: 'local-chat', state: 'running', reload: 'hot', restartRequired: false, essential: false, failures: 0, error: null },
            { instanceId: 'broken_inst', appId: 'other-app', state: 'failed', reload: 'hot', restartRequired: false, essential: false, failures: 1, error: 'boom' },
          ],
        },
        warnings: [
          'App instance broken_inst (other-app) is in failed state: boom.',
          'App instance broken_inst (other-app) is in failed state: boom.',
          'App instance broken_inst (other-app) recorded 1 background job failure(s).',
        ],
      };
    }
    throw new Error(`Unexpected control request: ${req.args.join(' ')}`);
  });

  try {
    // 1. Non-read-only manifest manageCommands are rejected with HTTP 400 and never reach the daemon
    for (const [inst, viewId] of [
      ['bad_send', 'evil_send'],
      ['bad_update', 'evil_update'],
      ['bad_delete', 'evil_delete'],
    ] as const) {
      const res = await call(`/api/apps/${inst}/view/${viewId}`);
      assert.equal(res.status, 400, `expected 400 for ${inst}/${viewId}, got ${res.status}: ${JSON.stringify(res.body)}`);
    }
    assert.deepEqual(recordedRequests, []);

    // 2. Allowed read-only manifest manageCommands forward --read-only and --expect-app atomically
    const viewRes = await call('/api/apps/local_main/view/messages?roomId=study&limit=10');
    assert.equal(viewRes.status, 200);
    assert.deepEqual(viewRes.body.data.echoedArgs, [
      'apps',
      'manage',
      '--read-only',
      '--expect-app',
      'local-chat',
      'local_main',
      'view',
      JSON.stringify({ limit: 10, roomId: 'study' }),
    ]);

    for (const [viewId, cmd] of [
      ['items', 'view_items-1'],
      ['detail', 'read_entry'],
    ] as const) {
      const res = await call(`/api/apps/ro_main/view/${viewId}`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data.echoedArgs, ['apps', 'manage', '--read-only', '--expect-app', 'ro-views', 'ro_main', cmd, '{}']);
    }

    // 3. Rebound instance appId mismatch returns 409 in a single atomic `apps manage --expect-app` call
    recordedRequests.length = 0;
    const reboundView = await call('/api/apps/slot_a/view/messages');
    assert.equal(reboundView.status, 409);
    assert.match(reboundView.body.error, /other-app/);
    assert.match(reboundView.body.error, /local-chat/);
    assert.match(reboundView.body.error, /常驻进程/);
    assert.equal(recordedRequests.length, 1);

    recordedRequests.length = 0;
    const reboundSend = await call('/api/apps/slot_a/local-chat', { method: 'POST', body: { text: 'hello' } });
    assert.equal(reboundSend.status, 409);
    assert.match(reboundSend.body.error, /other-app/);
    assert.match(reboundSend.body.error, /local-chat/);
    assert.match(reboundSend.body.error, /常驻进程/);
    assert.equal(recordedRequests.length, 1);

    // 4. POST /api/apps/:instanceId/local-chat forwards --expect-app without --read-only
    recordedRequests.length = 0;
    const okSend = await call('/api/apps/local_main/local-chat', { method: 'POST', body: { text: 'hello' } });
    assert.equal(okSend.status, 200);
    assert.deepEqual(okSend.body.echoedArgs, ['apps', 'manage', '--expect-app', 'local-chat', 'local_main', 'send', JSON.stringify({ text: 'hello' })]);

    // 5. GET /api/health merges deduplicated liveHealth.warnings alongside liveHealth.apps
    const health = await call('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'warn');
    assert.equal(health.body.apps.failed, 1);
    assert.deepEqual(health.body.warnings, [
      'App instance broken_inst (other-app) is in failed state: boom.',
      'App instance broken_inst (other-app) recorded 1 background job failure(s).',
    ]);
  } finally {
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
  }
}, (dir, base) => {
  installSyntheticLocalChat(dir, 'poison');
  const writeViewApp = (id: string, views: { id: string; title: string; layout: string; manageCommand: string }[]) => {
    const dest = join(dir, 'apps', id);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'app.json'), JSON.stringify({
      id,
      apiVersion: 3,
      traits: { multiInstance: true, reload: 'hot', essential: false },
      views,
    }, null, 2));
    writeFileSync(join(dest, 'index.mjs'), `throw new Error("ADR-0020: must not execute ${id}");\n`);
  };
  writeViewApp('bad-send-app', [{ id: 'evil_send', title: 'Send', layout: 'list', manageCommand: 'send' }]);
  writeViewApp('bad-update-app', [{ id: 'evil_update', title: 'Update', layout: 'list', manageCommand: 'update' }]);
  writeViewApp('bad-delete-app', [{ id: 'evil_delete', title: 'Delete', layout: 'list', manageCommand: 'delete' }]);
  writeViewApp('ro-views', [
    { id: 'items', title: 'Items', layout: 'list', manageCommand: 'view_items-1' },
    { id: 'detail', title: 'Detail', layout: 'list', manageCommand: 'read_entry' },
  ]);
  writeViewApp('other-app', [{ id: 'items', title: 'Items', layout: 'list', manageCommand: 'view' }]);
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  base.apps.slot_a = { app: 'local-chat', enabled: true, accountId: 'slot' };
  base.apps.ro_main = { app: 'ro-views', enabled: true };
  base.apps.bad_send = { app: 'bad-send-app', enabled: true };
  base.apps.bad_update = { app: 'bad-update-app', enabled: true };
  base.apps.bad_delete = { app: 'bad-delete-app', enabled: true };
  return base;
}));

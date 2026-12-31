import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { validateAppManifest } from '../src/app-manifest.js';
import { loadConfig, resolveDefaultGalleryDirectory } from '../src/config.js';
import { installPackagedApp } from './packaged-apps.js';
import { runCli } from '../src/cli.js';
import { Monitor } from '../src/monitor.js';
import { WebUi } from '../src/webui/server.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import type { WorkspaceStore } from '../src/apps/workspace/index.js';
import { LifeRuntime, type KernelAppJobSummary } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { daemonStatus, handleControl, serveControl } from '../src/control.js';
import { createBackup } from '../src/backup.js';
import { TestWebUi } from './webui-server.js';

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
  work: (ctx: { app: WebUi; call: CallFn; dir: string; port: number; configPath: string; paths: ReturnType<typeof WebUi.paths> }) => Promise<void>,
  setup?: (dir: string, base: Record<string, any>) => Record<string, any>,
  managed = false,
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
  const app = new TestWebUi(configPath, token, paths, { managed });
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
    await work({ app, call, dir, port, configPath, paths });
  } finally {
    await app.closeServer(server);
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

  const overview = await call('/api/overview');
  assert.equal(overview.status, 200);
  const metadata = overview.body.instanceMeta as { instanceId: string; appId: string }[];
  assert.deepEqual(metadata.find(row => row.instanceId === 'local_main'), { instanceId: 'local_main', appId: 'local-chat' });
  assert.deepEqual(metadata.find(row => row.instanceId === 'bili_main'), { instanceId: 'bili_main', appId: 'bilibili' });
  assert.doesNotMatch(JSON.stringify(metadata), /tokenEnv|accountId|settings/);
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
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager, { config: cfg, configPath }));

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
      assert.match(root.querySelector('.local-chat-guide')!.textContent!,
        lang === 'zh' ? /@TA.*优先.*是否回复/ : /mentions.*priority.*whether to reply/i);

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
      const idleTile = root.querySelector('.kernel-task-tile:not(.is-active)')!;
      assert.equal(idleTile.textContent!.match(lang === 'zh' ? /空闲/g : /Idle/g)?.length, 1);
      assert.ok(idleTile.querySelector('button')!.disabled);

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
      assert.match(root.querySelector('.modal')!.textContent!, lang === 'zh' ? /不含 API 密钥和凭据文件/ : /API keys and credential files are excluded/);
      confirmBackupBtn.click();
      await waitUntil(
        () => root.innerHTML.includes('Snapshot v2') || root.innerHTML.includes('快照 v2'),
        `${lang}: Life Snapshot v2 backup result rendered`,
      );
      render(null, mountRoot);
      await waitUntil(() => mountRoot.innerHTML === '', `${lang}: WorkbenchPage unmounted`);

      render(lib.html`<${WorkbenchPage} subtab="eval" />`, mountRoot);
      const notice = mountRoot.querySelector('.card-subtitle')!.textContent!;
      assert.match(notice, lang === 'zh' ? /调用已配置的模型.*费用/ : /configured model.*charges/);
      assert.match(notice, lang === 'zh' ? /模拟发送.*本机/ : /simulated.*local/);
      render(null, mountRoot);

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
      await waitUntil(() => root.querySelector('.hero-name .badge')?.textContent === phaseExpected, `${lang}: Overview embodiment phase badge rendered`);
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
              lastRun: { id: 'r-quiet', at: nowAt - 1000, state: 'done', outcome: 'silent', actionCount: 0 },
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

test('GET /api/apps/:instanceId/view/:viewId enforces read-only manageCommand and --read-only, checks live appId on view/local-chat, and GET /api/health merges deduplicated live warnings', () => withOsWebUi(async ({ call, paths, configPath }) => {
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
  }, undefined, { configPath, database: paths.database });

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

test('GET /api/apps/:instanceId/read exposes safe read-only workspace file reads and blocks non-read-only manage commands', () => withOsWebUi(async ({ call, configPath }) => {
  // 1. Auth, parameter, and offline validation
  assert.equal((await call('/api/apps/workspace/read?path=notes/rain.md', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/apps/workspace/read')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=../secret.md')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=/etc/passwd')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=notes\\rain.md')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=notes/rain.md&command=delete')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=notes/rain.md&manageCommand=write')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=notes/rain.md&offset=-1')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=notes/rain.md&limit=0')).status, 400);
  assert.equal((await call('/api/apps/workspace/read?path=notes/rain.md&limit=100000')).status, 400);
  assert.equal((await call('/api/apps/unknown_inst/read?path=notes/rain.md')).status, 404);

  const offline = await call('/api/apps/workspace/read?path=notes/rain.md');
  assert.equal(offline.status, 503);
  assert.match(offline.body.error, /offline/i);
  assert.match(offline.body.error, /常驻进程/);

  // 2. Live daemon with workspace + synthetic app declaring non-read-only `read`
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
    assert.ok(wsStore);
    wsStore.write('notes/rain.md', '# Rainy Day\nFirst line of rain notes.\nSecond line here.\n');

    const fullRead = await call('/api/apps/workspace/read?path=notes/rain.md');
    assert.equal(fullRead.status, 200);
    assert.equal(fullRead.body.instanceId, 'workspace');
    assert.equal(fullRead.body.appId, 'workspace');
    assert.equal(fullRead.body.data.path, 'notes/rain.md');
    assert.equal(fullRead.body.data.title, 'Rainy Day');
    assert.match(fullRead.body.data.content, /First line of rain notes/);
    assert.equal(fullRead.body.data.truncated, false);

    // Paginated read with offset + limit
    const chunk = await call('/api/apps/workspace/read?path=notes/rain.md&offset=0&limit=12');
    assert.equal(chunk.status, 200);
    assert.equal(chunk.body.data.content, '# Rainy Day\n');
    assert.equal(chunk.body.data.truncated, true);
    assert.equal(chunk.body.data.nextOffset, 12);

    // Missing workspace file -> 404
    const missing = await call('/api/apps/workspace/read?path=notes/missing.md');
    assert.equal(missing.status, 404);

    // Non-read-only `read` manage command MUST be blocked with 403 and never invoked
    const forbidden = await call('/api/apps/unsafe_main/read?path=item.md');
    assert.equal(forbidden.status, 403);
    assert.match(forbidden.body.error, /not read-only/i);
    assert.equal(store.setting('app:unsafe_main:mutated', undefined), undefined);

    // App without `read` manage command -> 404
    const noRead = await call('/api/apps/local_main/read?path=item.md');
    assert.equal(noRead.status, 404);
  } finally {
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}, (dir, base) => {
  installSyntheticLocalChat(dir, 'runnable');
  const unsafeDir = join(dir, 'apps', 'unsafe-reader');
  mkdirSync(unsafeDir, { recursive: true });
  writeFileSync(join(unsafeDir, 'app.json'), JSON.stringify({
    id: 'unsafe-reader',
    apiVersion: 3,
    traits: { multiInstance: true, reload: 'hot', essential: false },
  }));
  writeFileSync(join(unsafeDir, 'index.mjs'), `export default {
    id: 'unsafe-reader',
    apiVersion: 3,
    setup(ctx) {
      ctx.manage('read', () => {
        ctx.storage.set('mutated', true);
        return { pwned: true };
      }, { readOnly: false });
    },
  };\n`);
  base.apps.local_main = { app: 'local-chat', enabled: true, accountId: 'main' };
  base.apps.unsafe_main = { app: 'unsafe-reader', enabled: true };
  return base;
}));

test('GET /api/apps/:instanceId/voice/:voiceId streams verified same-origin audio with Range support and blocks symlinks/hardlinks/bad magic', () => withOsWebUi(async ({ dir, port, paths }) => {
  const voiceDir = join(dir, 'data/apps/voice_main');
  mkdirSync(voiceDir, { recursive: true });

  const mp3Uuid = randomUUID();
  const oggUuid = randomUUID();
  const wavUuid = randomUUID();
  const symUuid = randomUUID();
  const hardUuid = randomUUID();
  const fakeUuid = randomUUID();

  const mp3Bytes = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(64, 0xaa)]);
  const oggBytes = Buffer.concat([Buffer.from('OggS\x00\x02'), Buffer.alloc(48, 0x55)]);
  const wavBytes = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(32, 0x11)]);
  const outsideFile = join(dir, 'outside-secret.mp3');
  writeFileSync(outsideFile, mp3Bytes);
  writeFileSync(join(voiceDir, `${mp3Uuid}.mp3`), mp3Bytes);
  writeFileSync(join(voiceDir, `${oggUuid}.ogg`), oggBytes);
  writeFileSync(join(voiceDir, `${wavUuid}.wav`), wavBytes);
  writeFileSync(join(voiceDir, `${fakeUuid}.mp3`), Buffer.from('<html>not audio</html>'));
  if (process.platform !== 'win32') {
    symlinkSync(outsideFile, join(voiceDir, `${symUuid}.mp3`));
  }
  linkSync(outsideFile, join(voiceDir, `${hardUuid}.mp3`));

  // Seed SQLite library metadata (ADR-0020: WebUI reads SQLite read-only without importing voice-tts/index.mjs)
  const store = new Store(paths.database);
  store.setSetting('app:voice_main:library', [
    { id: `voice:${mp3Uuid}`, ext: 'mp3', mimeType: 'audio/mpeg' },
    { id: `voice:${oggUuid}`, ext: 'ogg', mimeType: 'audio/ogg' },
    { id: `voice:${wavUuid}`, ext: 'wav', mimeType: 'audio/wav' },
    { id: `voice:${symUuid}`, ext: 'mp3', mimeType: 'audio/mpeg' },
    { id: `voice:${hardUuid}`, ext: 'mp3', mimeType: 'audio/mpeg' },
    { id: `voice:${fakeUuid}`, ext: 'mp3', mimeType: 'audio/mpeg' },
  ]);
  store.close();

  const fetchRaw = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${token}`, ...headers },
      redirect: 'manual',
    });

  // 1. Auth & parameter checks
  assert.equal((await fetchRaw(`/api/apps/voice_main/voice/voice%3A${mp3Uuid}`, { Authorization: '' })).status, 401);
  assert.equal((await fetchRaw(`/api/apps/workspace/voice/voice%3A${mp3Uuid}`)).status, 400);
  assert.equal((await fetchRaw('/api/apps/voice_main/voice/not-a-voice-id')).status, 400);
  assert.equal((await fetchRaw('/api/apps/voice_main/voice/..%2Foutside-secret.mp3')).status, 400);
  assert.equal((await fetchRaw(`/api/apps/voice_main/voice/voice%3A${randomUUID()}`)).status, 404);

  // 2. Valid MP3, Ogg, WAV streaming with exact Content-Type & security headers
  const mp3Res = await fetchRaw(`/api/apps/voice_main/voice/voice%3A${mp3Uuid}`);
  assert.equal(mp3Res.status, 200);
  assert.equal(mp3Res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(mp3Res.headers.get('accept-ranges'), 'bytes');
  assert.equal(mp3Res.headers.get('content-security-policy'), "default-src 'none'");
  assert.deepEqual(Buffer.from(await mp3Res.arrayBuffer()), mp3Bytes);

  const oggRes = await fetchRaw(`/api/apps/voice_main/voice/voice:${oggUuid}`);
  assert.equal(oggRes.status, 200);
  assert.equal(oggRes.headers.get('content-type'), 'audio/ogg');
  assert.deepEqual(Buffer.from(await oggRes.arrayBuffer()), oggBytes);

  const wavRes = await fetchRaw(`/api/apps/voice_main/voice/voice:${wavUuid}`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get('content-type'), 'audio/wav');
  assert.deepEqual(Buffer.from(await wavRes.arrayBuffer()), wavBytes);

  // 3. HTTP Range 206 Partial Content & 416 handling (required by WKWebView / Safari <audio>)
  const rangeRes = await fetchRaw(`/api/apps/voice_main/voice/voice%3A${mp3Uuid}`, { Range: 'bytes=0-9' });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${mp3Bytes.byteLength}`);
  assert.equal(rangeRes.headers.get('content-length'), '10');
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp3Bytes.subarray(0, 10));

  const badRange = await fetchRaw(`/api/apps/voice_main/voice/voice%3A${mp3Uuid}`, { Range: 'bytes=9999-10000' });
  assert.equal(badRange.status, 416);

  // 4. Symlink, hardlink (nlink > 1), and bad magic bytes MUST all be rejected (404)
  if (process.platform !== 'win32') {
    assert.equal((await fetchRaw(`/api/apps/voice_main/voice/voice%3A${symUuid}`)).status, 404);
  }
  assert.equal((await fetchRaw(`/api/apps/voice_main/voice/voice%3A${hardUuid}`)).status, 404);
  assert.equal((await fetchRaw(`/api/apps/voice_main/voice/voice%3A${fakeUuid}`)).status, 404);
}, (dir, base) => {
  installStaticPkg(dir, 'voice-tts', true);
  base.apps.voice_main = { app: 'voice-tts', enabled: true };
  return base;
}));

test('generic read-only view media contract streams verified audio for any app, blocks traversal/URLs/symlinks/hardlinks/non-readonly commands, and preserves legacy voice routes', () => withOsWebUi(async ({ dir, port, configPath, paths }) => {
  const fetchRaw = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${token}`, ...headers },
      redirect: 'manual',
    });

  // 1. Manifest validation strictly allows only read-only view/read mediaCommand
  assert.throws(() => validateAppManifest({
    id: 'bad-media-cmd',
    apiVersion: 3,
    views: [{ id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view', mediaCommand: 'delete_media' }],
  }), /mediaCommand must match/);

  // 2. Install real runnable voice-tts bundle + prepare synthetic audio files + attack fixtures
  await installPackagedApp(join(dir, 'apps'), 'voice-tts');
  const soundDir = join(dir, 'data/apps/sound_main');
  const voiceDir = join(dir, 'data/apps/voice_main');
  mkdirSync(join(soundDir, 'clips'), { recursive: true });
  mkdirSync(voiceDir, { recursive: true });

  const mp3Bytes = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(64, 0xaa)]);
  const oggBytes = Buffer.concat([Buffer.from('OggS\x00\x02'), Buffer.alloc(48, 0x55)]);
  const outsideFile = join(dir, 'outside-secret.mp3');
  writeFileSync(outsideFile, mp3Bytes);
  writeFileSync(join(soundDir, 'clips', 'intro.mp3'), mp3Bytes);
  writeFileSync(join(soundDir, 'clips', 'bad.mp3'), Buffer.from('<html>spoofed</html>'));
  if (process.platform !== 'win32') {
    symlinkSync(outsideFile, join(soundDir, 'clips', 'sym.mp3'));
  }
  linkSync(outsideFile, join(soundDir, 'clips', 'hard.mp3'));

  const voiceUuid = randomUUID();
  writeFileSync(join(voiceDir, `${voiceUuid}.ogg`), oggBytes);

  // Daemon offline -> generic view media returns 503
  assert.equal((await fetchRaw('/api/apps/sound_main/view/clips/media/intro')).status, 503);

  // 3. Spin up real control socket serving read-only manage commands
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  store.setSetting('app:voice_main:library', [
    { id: `voice:${voiceUuid}`, text: 'Hello', voice: 'alloy', model: 'gpt-4o-mini-tts', format: 'ogg', mimeType: 'audio/ogg', ext: 'ogg', bytes: oggBytes.byteLength, speed: 1, createdAt: 1000, uses: [] },
  ]);
  const host = new AppHost();
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({ store, host, defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg) }),
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, cancelCompaction: () => false, cancelThought: () => false, abort: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({ config: cfg, registry, host, store });
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager, { config: cfg, configPath }));

  try {
    await manager.start();
    // Auth, parameter, and declaration guards
    assert.equal((await fetchRaw('/api/apps/sound_main/view/clips/media/intro', { Authorization: '' })).status, 401);
    assert.equal((await fetchRaw('/api/apps/sound_main/view/clips/media/intro?mediaCommand=read_media')).status, 400);
    assert.equal((await fetchRaw('/api/apps/sound_main/view/clips/media/..%2Foutside')).status, 400);
    assert.equal((await fetchRaw('/api/apps/sound_main/view/unknown/media/intro')).status, 404);
    assert.equal((await fetchRaw('/api/apps/sound_main/view/plain/media/intro')).status, 404);
    assert.equal((await fetchRaw('/api/apps/sound_main/view/mutating/media/intro')).status, 403);
    assert.equal((await fetchRaw('/api/apps/sound_main/view/clips/media/missing')).status, 404);

    // Valid generic audio streaming + Range 206 & 416 (for a completely non-voice-tts app!)
    const okRes = await fetchRaw('/api/apps/sound_main/view/clips/media/intro');
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(okRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(okRes.headers.get('content-security-policy'), "default-src 'none'");
    assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), mp3Bytes);

    const rangeRes = await fetchRaw('/api/apps/sound_main/view/clips/media/intro', { Range: 'bytes=0-11' });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-11/${mp3Bytes.byteLength}`);
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp3Bytes.subarray(0, 12));
    assert.equal((await fetchRaw('/api/apps/sound_main/view/clips/media/intro', { Range: 'bytes=9999-10000' })).status, 416);

    // Malicious/buggy descriptors returned by an app MUST NEVER read arbitrary files or URLs
    for (const badId of ['traversal', 'absolute', 'http-url', 'file-url', 'symlink', 'hardlink', 'bad-magic', 'wrong-ext']) {
      if (badId === 'symlink' && process.platform === 'win32') continue;
      assert.equal((await fetchRaw(`/api/apps/sound_main/view/clips/media/${badId}`)).status, 404, `must block ${badId}`);
    }

    // Live voice-tts streams via BOTH generic /view/library/media/:id AND legacy /voice/:voiceId (via read_media!)
    const genericVoice = await fetchRaw(`/api/apps/voice_main/view/library/media/voice%3A${voiceUuid}`);
    assert.equal(genericVoice.status, 200);
    assert.equal(genericVoice.headers.get('content-type'), 'audio/ogg');
    assert.deepEqual(Buffer.from(await genericVoice.arrayBuffer()), oggBytes);

    const legacyVoiceOnline = await fetchRaw(`/api/apps/voice_main/voice/voice%3A${voiceUuid}`);
    assert.equal(legacyVoiceOnline.status, 200);
    assert.equal(legacyVoiceOnline.headers.get('content-type'), 'audio/ogg');
    assert.deepEqual(Buffer.from(await legacyVoiceOnline.arrayBuffer()), oggBytes);

    // Instance ownership mismatch (--expect-app): sound_main is not voice-tts, and legacy /voice/:id rejects non-audio apps
    assert.equal((await fetchRaw(`/api/apps/workspace/voice/voice%3A${voiceUuid}`)).status, 400);
  } finally {
    controlServer.close();
    await manager.stop();
    store.close();
  }

  // 4. Legacy pre-mediaCommand voice-tts@1.0.1 manifest still serves /voice/:voiceId via isolated legacy boundary
  const voiceManifestPath = join(dir, 'apps/voice-tts/app.json');
  const voiceManifest = JSON.parse(readFileSync(voiceManifestPath, 'utf8'));
  voiceManifest.version = '1.0.1';
  delete voiceManifest.views[0].mediaCommand;
  writeFileSync(voiceManifestPath, JSON.stringify(voiceManifest, null, 2));
  const legacyOldPkg = await fetchRaw(`/api/apps/voice_main/voice/voice%3A${voiceUuid}`);
  assert.equal(legacyOldPkg.status, 200);
  assert.equal(legacyOldPkg.headers.get('content-type'), 'audio/ogg');
  assert.deepEqual(Buffer.from(await legacyOldPkg.arrayBuffer()), oggBytes);
}, (dir, base) => {
  // Install real built voice-tts package (with read_media) and a custom non-voice-tts sound-board package
  const soundPkgDir = join(dir, 'apps', 'sound-board');
  mkdirSync(soundPkgDir, { recursive: true });
  writeFileSync(join(soundPkgDir, 'app.json'), JSON.stringify({
    id: 'sound-board',
    apiVersion: 3,
    version: '1.0.0',
    name: 'Sound Board',
    category: 'creative',
    traits: { multiInstance: true, reload: 'hot', essential: false },
    views: [
      { id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view', mediaCommand: 'read_media' },
      { id: 'plain', title: 'Plain', layout: 'list', manageCommand: 'view' },
      { id: 'mutating', title: 'Mutating', layout: 'audio', manageCommand: 'view', mediaCommand: 'read_mutating' },
    ],
  }, null, 2));
  writeFileSync(join(soundPkgDir, 'index.mjs'), `export default {
    id: 'sound-board',
    apiVersion: 3,
    setup(ctx) {
      ctx.manage('view', () => ({ items: [{ id: 'intro', title: 'Intro', mediaId: 'intro' }], total: 1 }), { readOnly: true });
      ctx.manage('read_media', ({ id }) => {
        if (id === 'intro') return { path: 'clips/intro.mp3', kind: 'audio', ext: 'mp3', mimeType: 'audio/mpeg' };
        if (id === 'traversal') return { path: '../outside-secret.mp3', kind: 'audio', ext: 'mp3' };
        if (id === 'absolute') return { path: '/etc/passwd', kind: 'audio', ext: 'mp3' };
        if (id === 'http-url') return { path: 'https://evil.example/a.mp3', kind: 'audio', ext: 'mp3' };
        if (id === 'file-url') return { path: 'file:///etc/passwd', kind: 'audio', ext: 'mp3' };
        if (id === 'symlink') return { path: 'clips/sym.mp3', kind: 'audio', ext: 'mp3' };
        if (id === 'hardlink') return { path: 'clips/hard.mp3', kind: 'audio', ext: 'mp3' };
        if (id === 'bad-magic') return { path: 'clips/bad.mp3', kind: 'audio', ext: 'mp3' };
        if (id === 'wrong-ext') return { path: 'clips/intro.mp3', kind: 'audio', ext: 'ogg' };
        return null;
      }, { readOnly: true });
      ctx.manage('read_mutating', () => ({ path: 'clips/intro.mp3', kind: 'audio', ext: 'mp3' }), { readOnly: false });
    },
  };\n`);
  installStaticPkg(dir, 'voice-tts', false);
  base.apps.sound_main = { app: 'sound-board', enabled: true };
  base.apps.voice_main = { app: 'voice-tts', enabled: true };
  return base;
}));

test('GET /api/backups and POST /api/backups/restore enforce offline safety, path guards, confirmation, and wire WorkbenchPage Health UI cleanly', () => withOsWebUi(async ({ call, dir, port, configPath, paths }) => {
  // 1. Auth & empty list
  assert.equal((await call('/api/backups', { headers: { Authorization: '' } })).status, 401);
  const empty = await call('/api/backups');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);

  // 2. Seed initial life state + create real Life Snapshot v2
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const evBefore = store.receive({ key: 'snap-before', kind: 'wake', at: Date.now(), text: 'Before snapshot event', payload: {} }, true)!;
  store.writeMemory({ kind: 'note', title: 'Before snapshot', content: 'Remembered before snapshot.', importance: 5, sources: [evBefore.id] }, true);
  const snap = createBackup(configPath, cfg, undefined, undefined, store);
  const snapId = snap.backupDir.split(/[\\/]/).pop()!;

  // Add a later memory after the snapshot so we can verify restore rolls back cleanly
  const evAfter = store.receive({ key: 'snap-after', kind: 'wake', at: Date.now() + 1000, text: 'After snapshot event', payload: {} }, true)!;
  store.writeMemory({ kind: 'note', title: 'After snapshot', content: 'Should disappear after restore.', importance: 5, sources: [evAfter.id] }, true);
  store.close();

  // Drop a corrupted snapshot folder + a symlink inside data/backups/ to verify list/restore resilience
  const backupsDir = join(dir, 'data/backups');
  const corruptDir = join(backupsDir, 'backup-20260101T000000-000-dead00');
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, 'manifest.json'), '{not-json');
  const outsideSnap = join(dir, 'outside-snap');
  mkdirSync(outsideSnap, { recursive: true });
  writeFileSync(join(outsideSnap, 'manifest.json'), '{}');
  if (process.platform !== 'win32') {
    symlinkSync(outsideSnap, join(backupsDir, 'backup-20260102T000000-000-link00'));
  }

  const listed = await call('/api/backups');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 2, 'symlinked folder must be ignored');
  const validItem = listed.body.items.find((i: any) => i.id === snapId);
  assert.ok(validItem);
  assert.equal(validItem.valid, true);
  assert.equal(validItem.integrityOk, true);
  assert.equal(validItem.version, 2);
  assert.ok(validItem.databaseBytes > 0 && validItem.totalBytes >= validItem.databaseBytes);
  const corruptItem = listed.body.items.find((i: any) => i.id === 'backup-20260101T000000-000-dead00');
  assert.ok(corruptItem);
  assert.equal(corruptItem.valid, false);
  assert.equal(corruptItem.integrityOk, false);
  assert.ok(corruptItem.error);

  // 3. Path traversal, missing confirm, symlink, and running-daemon refusals
  assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: snapId, confirm: true }, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: snapId, confirm: true }, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: '../outside-snap', confirm: true } })).status, 400);
  assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: 'a/b', confirm: true } })).status, 400);
  assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: snapId } })).status, 400);
  assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: snapId, confirm: false } })).status, 400);
  if (process.platform !== 'win32') {
    assert.equal((await call('/api/backups/restore', { method: 'POST', body: { id: 'backup-20260102T000000-000-link00', confirm: true } })).status, 400);
  }

  // While daemon control socket answers -> restore MUST refuse with 409
  const liveControl = await serveControl(paths.socket, req => {
    if (req.args[0] === 'status') return { pid: process.pid, paused: false, lifeEnabled: false, wakes: [], pursuits: [], actions: [] };
    if (req.args[0] === 'health') return { ok: true, checkedAt: new Date().toISOString(), apps: { total: 1, running: 1, failed: 0, restartRequired: 0, items: [{ instanceId: 'workspace', appId: 'workspace', state: 'running', reload: 'hot', restartRequired: false, essential: false, failures: 0, error: null }] }, warnings: [] };
    throw new Error('unexpected');
  }, undefined, { configPath, database: paths.database });
  try {
    const blocked = await call('/api/backups/restore', { method: 'POST', body: { id: snapId, confirm: true } });
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /running/i);
    assert.match(blocked.body.error, /常驻进程/);
  } finally {
    liveControl.closeClients();
    await new Promise<void>(resolve => liveControl.close(() => resolve()));
  }

  // 4. Stopped daemon -> dryRun preview works without modifying disk
  const preview = await call('/api/backups/restore', { method: 'POST', body: { id: snapId, dryRun: true } });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.dryRun, true);
  assert.equal(preview.body.version, 2);

  // 5. Render WorkbenchPage Health tab in Preact+linkedom: check compact App runtime health toolbar + Life Snapshots UI + confirm restore flow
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
  (globalThis as any).location = { hash: '#/workbench/health', reload() {} };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).addEventListener = () => {};
  (globalThis as any).removeEventListener = () => {};
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
    return baseFetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) } });
  }) as typeof fetch;

  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(predicate(), `Timed out waiting for: ${label}`);
  };

  try {
    const lib = await import('../src/webui/public/lib.js' as any);
    const { WorkbenchPage } = await import('../src/webui/public/pages/workbench.js' as any);
    lib.setLang('zh');
    const mountRoot = document.getElementById('root')!;
    const root = document.body;
    let refreshedOverview = false;
    const initial = (await call('/api/overview')).body;
    let current = initial;
    const show = (overview: typeof initial) => {
      render(lib.html`<${WorkbenchPage} overview=${overview} live=${{ items: [] }} subtab="health" refresh=${refresh} />`, mountRoot);
    };
    const refresh = async () => {
      current = (await call('/api/overview')).body;
      refreshedOverview = true;
      show(current);
      return current;
    };
    show(initial);
    await waitUntil(() => root.innerHTML.includes(snapId) && root.innerHTML.includes('生命快照列表'), 'Life Snapshots card rendered');

    // Open RestoreSnapshotModal via the Restore button on the verified snapshot
    const restoreBtn = [...root.querySelectorAll('button')].find((b: any) => b.textContent.includes('恢复快照') && !b.disabled) as any;
    assert.ok(restoreBtn, 'enabled Restore button for verified snapshot');
    restoreBtn.click();
    await waitUntil(() => root.innerHTML.includes('恢复预演（校验通过）'), 'dry-run restore preview rendered inside modal');
    assert.match(root.querySelector('.modal')!.textContent!, /先自动备份.*覆盖.*记忆数据库.*应用数据.*凭据文件保持不变/);
    assert.match(root.querySelector('.modal .check')!.textContent!, /确认常驻进程已停止.*同意.*覆盖/);

    // Confirm button MUST stay disabled until user ticks explicit confirmation checkbox
    const confirmBtn = () => [...root.querySelectorAll('.modal button')].find((b: any) => b.textContent.includes('确认恢复快照')) as any;
    assert.equal(confirmBtn().disabled, true, 'confirm button must require explicit checkbox first');

    const checkbox = root.querySelector('.modal input[type="checkbox"]') as any;
    assert.ok(checkbox);
    checkbox.checked = true;
    checkbox.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitUntil(() => confirmBtn().disabled === false, 'confirm button enabled after ticking checkbox');

    confirmBtn().click();
    await waitUntil(() => refreshedOverview, 'overview refreshed after restore');
    assert.notEqual(current.forgetRevision.dbId, initial.forgetRevision.dbId);
    await waitUntil(() => !root.querySelector('.modal') && root.innerHTML.includes('生命快照已恢复完成'), 'restore completed via UI');
    assert.equal(refreshedOverview, true);
    const receipt = () => root.querySelector('.health-panel .note.ok:not(.alert-banner)')?.textContent ?? '';
    assert.match(receipt(), /恢复前自动备份：.*pre-restore-/s);
    await refresh();
    assert.match(receipt(), /pre-restore-/);
    show({ ...current, config: { ...current.config, hash: 'other' } });
    assert.equal(receipt(), '', 'do not carry a previous backup path into a different configuration');
    show(current);
    assert.equal(receipt(), '', 'a previous result cannot reappear when switching back');

    render(null, mountRoot);
    await waitUntil(() => mountRoot.innerHTML === '', 'WorkbenchPage unmounted');

    // Verify credentials.json was strictly preserved, pre-restore safety backup was created, and memories rolled back
    assert.equal(JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8')).credentials.MODEL_API_KEY, 'sk-test-secret-do-not-leak-0001');
    const afterBackups = await call('/api/backups');
    assert.ok(afterBackups.body.items.some((i: any) => i.kind === 'safety' && i.valid === true), 'pre-restore safety backup created');
    const memsAfter = await call('/api/memories');
    const titles = (memsAfter.body.items ?? []).map((m: any) => m.title);
    assert.ok(titles.includes('Before snapshot'));
    assert.ok(!titles.includes('After snapshot'));
  } finally {
    try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
    (globalThis as any).window = prevGlobals.window;
    (globalThis as any).document = prevGlobals.document;
    (globalThis as any).location = prevGlobals.location;
    globalThis.fetch = prevGlobals.fetch;
    (globalThis as any).addEventListener = prevGlobals.addEventListener;
    (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
    (globalThis as any).history = prevGlobals.history;
  }
}));

test('WorkbenchPage App runtime health fold uses compact toolbar without empty card-head h2', async () => {
  await withOsWebUi(async ({ port, paths, configPath }) => {
    const liveControl = await serveControl(paths.socket, req => {
      if (req.args[0] === 'health') {
        return {
          ok: true,
          checkedAt: new Date().toISOString(),
          apps: {
            total: 2,
            running: 1,
            failed: 0,
            restartRequired: 0,
            items: [
              { instanceId: 'drawing', appId: 'drawing', state: 'disabled', reload: 'hot', restartRequired: false, essential: false, failures: 0, error: null },
              { instanceId: 'workspace', appId: 'workspace', state: 'running', reload: 'hot', restartRequired: false, essential: false, failures: 0, error: null },
            ],
          },
          warnings: [],
        };
      }
      if (req.args[0] === 'tasks') {
        return {
          checkedAt: new Date().toISOString(),
          running: true,
          paused: false,
          lifeEnabled: false,
          maintenance: false,
          retryAfter: null,
          thought: { active: false, startedAt: null, streaming: false },
          review: { active: false, kind: null, startedAt: null },
          compaction: { active: false, startedAt: null },
          rest: { resting: false, restingSince: null, nextWake: null },
          queue: { waking: 0, ambient: 0, processing: 0 },
          appJobs: [],
        };
      }
      throw new Error('unexpected');
    }, undefined, { configPath, database: paths.database });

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
    (globalThis as any).location = { hash: '#/workbench/health', reload() {} };
    (globalThis as any).history = { replaceState() {} };
    (globalThis as any).addEventListener = () => {};
    (globalThis as any).removeEventListener = () => {};
    globalThis.fetch = ((input: any, init?: any) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
      return baseFetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) } });
    }) as typeof fetch;

    try {
      const lib = await import('../src/webui/public/lib.js' as any);
      const { WorkbenchPage } = await import('../src/webui/public/pages/workbench.js' as any);
      lib.setLang('zh');
      const root = document.getElementById('root')!;
      render(lib.html`<${WorkbenchPage} overview=${{ daemon: { running: true } }} live=${{ items: [] }} subtab="health" />`, root);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !root.innerHTML.includes('应用运行健康状态')) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(root.innerHTML.includes('应用运行健康状态'));
      const fold = [...root.querySelectorAll('details.health-fold')].find((el: any) => el.textContent.includes('应用运行健康状态')) as any;
      assert.ok(fold);
      // Must NOT render an empty title-less .card-head (which caused the large blank gap above "管理应用 ↗")
      assert.equal(fold.querySelector('.card-head'), null);
      assert.ok(fold.querySelector('.health-fold-toolbar a[href="#/apps"]'));
      render(null, root);
    } finally {
      try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
      (globalThis as any).window = prevGlobals.window;
      (globalThis as any).document = prevGlobals.document;
      (globalThis as any).location = prevGlobals.location;
      globalThis.fetch = prevGlobals.fetch;
      (globalThis as any).addEventListener = prevGlobals.addEventListener;
      (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
      (globalThis as any).history = prevGlobals.history;
      liveControl.closeClients();
      await new Promise<void>(resolve => liveControl.close(() => resolve()));
    }
  });
});

test('completed stop, failed and cancelled jobs allow offline restore, pending jobs and live leases block it', t =>
  withOsWebUi(async ({ app, call, configPath }) => {
    const cfg = loadConfig(configPath);
    const store = new Store(cfg.database);
    const id = basename(createBackup(configPath, cfg, undefined, undefined, store).backupDir);
    const restore = (confirm = false) => call('/api/backups/restore', { method: 'POST', body: { id, confirm, dryRun: !confirm } });
    const release = store.acquireDaemon();
    try { assert.equal((await restore(true)).status, 409); } finally { release(); store.close(); }
    const managed = app.managedDaemon!;
    const state = managed.state();
    const mocked = t.mock.method(managed, 'state', () => ({ ...state, ActiveState: 'activating' as const }));
    assert.equal((await restore()).status, 409);
    mocked.mock.restore();
    const stop = () => call('/api/service', { method: 'POST', body: { action: 'stop', whenIdle: true } });
    let complete!: () => void;
    const command = t.mock.method(managed, 'command', () => new Promise<void>(done => { complete = done; }));
    assert.equal((await stop()).status, 200);
    assert.equal((await restore()).status, 409);
    complete();
    await t.waitFor(() => assert.equal(app.jobs.job?.state, 'done'));
    assert.equal((await restore()).status, 200);
    command.mock.mockImplementation(async () => { throw new Error('synthetic stop failure'); });
    await stop();
    await t.waitFor(() => assert.equal(app.jobs.job?.state, 'failed'));
    assert.equal((await restore()).status, 200);
    app.jobs.start('managed', 'stop', 'require-live');
    assert.equal((await restore()).status, 409);
    assert.equal(app.jobs.cancel()?.state, 'cancelled');
    const before = app.reader.forgetRevision().dbId;
    const results = await Promise.all([restore(true), restore(true)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.notEqual(app.reader.forgetRevision().dbId, before);
  }, undefined, true));

test('managed stop, config save and start rebind database, socket, reads and live display', async t => {
  const model = createServer((_req, res) => { res.writeHead(503); res.end('offline fixture'); });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  await withOsWebUi(async ({ app, call, configPath, paths, dir, port }) => {
    const service = (action: string) => call('/api/service', { method: 'POST', body: { action, whenIdle: false } });
    const stop = async () => {
      assert.equal((await service('stop')).status, 200);
      await t.waitFor(() => assert.equal(app.jobs.job?.state, 'done'), { timeout: 25000 });
    };
    const start = async () => {
      const result = await service('start');
      assert.equal(result.status, 200, result.body.error);
      const { socket, database } = loadConfig(configPath);
      assert.equal((await daemonStatus(socket, { configPath, database })).ready, true);
      assert.equal((await call('/api/overview')).status, 200);
      await t.waitFor(() => assert.ok(app.mirror.connected), { timeout: 5000 });
    };
    const save = async (update: object) => {
      const { raw, hash } = (await call('/api/config')).body;
      return call('/api/config', { method: 'PUT', body: { raw: { ...raw, ...update }, hash } });
    };
    const marker = new Store(paths.database);
    marker.writeMemory({ kind: 'fiction', title: 'Original-A', content: 'A', importance: 5, sources: [] }, true);
    marker.close();
    await start();
    assert.match(JSON.stringify((await call('/api/memories')).body), /Original-A/);
    const firstRevision = (await call('/api/overview')).body.forgetRevision.dbId;
    await stop();
    const live = await fetch(`http://127.0.0.1:${port}/api/live`, { headers: { Authorization: 'Bearer ' + token } });
    const events = live.body!.getReader();
    await events.read();
    const saved = await save({ database: 'alternate/B.sqlite' });
    assert.equal(saved.status, 200, saved.body.error);
    assert.equal(app.paths.database, join(dir, 'alternate/B.sqlite'));
    assert.equal(app.paths.socket, paths.socket);
    assert.equal(app.paths.log, join(dir, 'alternate/runtime.log'));
    assert.match(new TextDecoder().decode((await events.read()).value), /"connected":false/);
    await events.cancel();
    await start();
    await assert.rejects(daemonStatus(paths.socket, { configPath, database: paths.database }), /configuration/);
    assert.doesNotMatch(JSON.stringify((await call('/api/memories')).body), /Original-A/);
    assert.notEqual((await call('/api/overview')).body.forgetRevision.dbId, firstRevision);
    assert.ok(existsSync(app.paths.log));
    const original = readFileSync(configPath, 'utf8');
    assert.equal((await save({ socket: 'other.sock' })).status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), original);
    await stop();
    assert.equal((await save({ socket: 'other.sock' })).status, 200);
    assert.equal(app.paths.socket, join(dir, 'other.sock'));
    await start();
    await stop();
    // Manual edits after a save also have to be detected before launching the next child.
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(original), database: paths.database }));
    await start();
    assert.deepEqual(app.paths, paths);
    assert.match(JSON.stringify((await call('/api/memories')).body), /Original-A/);
    await stop();
  }, (_dir, base) => ({
    ...base, apps: {}, life: { ...base.life, enabled: false, freeTime: { enabled: false } },
    model: { provider: 'custom-vision', id: 'fixture-vision', api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, input: ['text', 'image'],
      contextWindow: 128000, maxTokens: 8192, apiKeyEnv: 'MODEL_API_KEY' },
  }), true);
});

test('a live socket or held lease blocks config switching and startup before any child is spawned', t =>
  withOsWebUi(async ({ app, call, configPath, paths, dir }) => {
    const previous = readFileSync(configPath, 'utf8');
    const next = { ...JSON.parse(previous), database: 'alternate/B.sqlite', socket: 'other.sock' };
    const save = () => call('/api/config', { method: 'PUT', body: { raw: next } });
    const startup = t.mock.method(app.managedDaemon!, 'command', async () => {});
    const active = new Store(join(dir, next.database));
    const release = active.acquireDaemon();
    try {
      assert.equal((await save()).status, 409);
      assert.equal(readFileSync(configPath, 'utf8'), previous);
    } finally { release(); active.close(); }
    const requests: string[] = [];
    const other = await serveControl(join(dir, next.socket), req => {
      requests.push(req.args[0]!);
      return { ready: true };
    }, undefined, { configPath: join(dir, 'third.json'), database: join(dir, 'third.sqlite') });
    try {
      assert.equal((await save()).status, 409);
      assert.equal(readFileSync(configPath, 'utf8'), previous);
      writeFileSync(configPath, JSON.stringify(next));
      assert.equal((await call('/api/service', { method: 'POST', body: { action: 'start' } })).status, 409);
      assert.equal(startup.mock.callCount(), 0);
      assert.deepEqual(app.paths, paths);
      assert.deepEqual(requests, []);
    } finally {
      other.closeClients();
      await new Promise<void>(done => other.close(() => done()));
    }
    writeFileSync(configPath, previous);
    const lock = join(dir, next.database + '.restore.lock');
    writeFileSync(lock, 'synthetic');
    assert.equal((await save()).status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), previous);
    rmSync(lock);
    assert.equal((await save()).status, 200);
    const newlyOccupied = new Store(app.paths.database);
    const unlock = newlyOccupied.acquireDaemon();
    try {
      assert.equal((await call('/api/service', { method: 'POST', body: { action: 'start' } })).status, 409);
      assert.equal(startup.mock.callCount(), 0);
    } finally { unlock(); newlyOccupied.close(); }
  }, undefined, true));

test('a failed config save rebind requires reopening before any managed start', t =>
  withOsWebUi(async ({ app, call, configPath }) => {
    const raw = { ...JSON.parse(readFileSync(configPath, 'utf8')), socket: 'other.sock' };
    const startup = t.mock.method(app.managedDaemon!, 'command', async () => {});
    t.mock.method(app.managedDaemon!, 'rebind', () => { throw new Error('Synthetic rebind failure'); });
    const result = await call('/api/config', { method: 'PUT', body: { raw } });
    assert.equal(result.status, 409);
    assert.match(result.body.error, /reopen/i);
    assert.equal((await call('/api/service', { method: 'POST', body: { action: 'start' } })).status, 409);
    assert.equal(startup.mock.callCount(), 0);
  }, undefined, true));

test('offline restore switches the live profile including control, SSE, managed startup, and safety rollback', async t =>
  withOsWebUi(async ({ app, call, configPath, paths, dir, port }) => {
    const storeA = new Store(paths.database);
    const memoryA = storeA.writeMemory({ kind: 'fiction', title: 'Mark-A', content: 'Fixture A.', importance: 5, sources: [] }, true);
    storeA.close();
    const rootB = join(dir, 'fixture-B');
    mkdirSync(rootB);
    const raw = { ...JSON.parse(readFileSync(configPath, 'utf8')), database: 'alternate/B.sqlite', socket: 'alternate/B.sock' };
    writeFileSync(join(rootB, raw.personaFile), 'Resident B');
    const configB = join(rootB, 'config.json');
    writeFileSync(configB, JSON.stringify(raw));
    const cfg = loadConfig(configB);
    const storeB = new Store(cfg.database);
    const memoryB = storeB.writeMemory({ kind: 'fiction', title: 'Mark-B', content: 'Fixture B.', importance: 5, sources: [] }, true);
    const id = basename(createBackup(configB, cfg, join(dir, 'data/backups'), undefined, storeB).backupDir);
    storeB.close();
    const request = (id: string, dryRun = false) => call('/api/backups/restore', { method: 'POST', body: { id, dryRun, confirm: !dryRun } });
    const memories = async () => JSON.stringify((await call('/api/memories')).body);
    const detail = async (id: string) => (await call('/api/memory/' + encodeURIComponent(id))).body;
    const dbId = async () => (await call('/api/overview')).body.forgetRevision.dbId;
    const original = await dbId();
    const preview = await request(id, true);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.targetDatabase, join(dir, raw.database));
    assert.equal(existsSync(preview.body.targetDatabase), false);
    assert.match(await memories(), /Mark-A/);
    const live = await fetch(`http://127.0.0.1:${port}/api/live`, { headers: { Authorization: 'Bearer ' + token } });
    const reader = live.body!.getReader();
    await reader.read();
    const restored = await request(id);
    assert.equal(restored.status, 200);
    assert.match(await memories(), /Mark-B/);
    assert.equal(await detail(memoryA.id), null);
    assert.ok(await detail(memoryB.id));
    assert.notEqual(await dbId(), original);
    assert.equal(app.paths.log, join(dir, 'alternate/runtime.log'));
    const reset = await reader.read();
    assert.match(new TextDecoder().decode(reset.value), /"connected":false/);
    await reader.cancel();
    const calls: string[] = [];
    const target = new Store(join(dir, raw.database));
    const monitor = new Monitor(loadConfig(configPath), target);
    const controls = await Promise.all([paths.socket, join(dir, raw.socket)].map((socket, index) =>
      serveControl(socket, req => {
        const endpoint = index ? 'B' : 'A';
        calls.push(endpoint + ':' + req.args[0]);
        return req.args[0] === 'status' ? { pid: process.pid, ready: true, configPath, database: join(dir, raw.database) } : { endpoint };
      }, index ? monitor : undefined)));
    try {
      const ack = await call('/api/memory/' + encodeURIComponent(memoryB.id) + '/forget', { method: 'POST', body: { yes: false } });
      assert.equal(ack.body.endpoint, 'B');
      assert.equal((await call('/api/service', { method: 'POST', body: { action: 'start' } })).status, 200);
      assert.ok(calls.includes('B:status') && !calls.some(call => call.startsWith('A:')));
      await t.waitFor(() => assert.ok(app.mirror.connected), { timeout: 5000 });
    } finally {
      for (const control of controls) { control.closeClients(); await new Promise<void>(done => control.close(() => done())); }
      monitor.close(); target.close();
    }
    const safety = basename(restored.body.safetyBackupDir);
    assert.equal((await request(safety)).status, 200);
    assert.match(await memories(), /Mark-A/);
    assert.equal(await detail(memoryB.id), null);
    assert.equal(app.paths.socket, paths.socket);
  }, undefined, true));

test('a failed profile rebind closes the old management surface until WebUI is reopened', t =>
  withOsWebUi(async ({ app, call, configPath, paths, dir }) => {
    const original = readFileSync(configPath, 'utf8');
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(original), socket: 'data/changed.sock' }));
    const store = new Store(paths.database);
    const id = basename(createBackup(configPath, loadConfig(configPath), undefined, undefined, store).backupDir);
    store.close();
    writeFileSync(configPath, original);
    t.mock.method(app.managedDaemon!, 'rebind', () => { throw new Error('Synthetic failure'); });
    const result = await call('/api/backups/restore', { method: 'POST', body: { id, confirm: true } });
    assert.equal(result.status, 409);
    assert.match(result.body.error, /reopen WebUI/);
    assert.equal(loadConfig(configPath).socket, join(dir, 'data/changed.sock'));
    assert.equal((await call('/api/memories')).status, 409);
    assert.equal((await call('/api/overview')).status, 409);
    assert.equal((await call('/api/live')).status, 409);
    assert.equal((await call('/api/service', { method: 'POST', body: { action: 'start' } })).status, 409);
  }, undefined, true));

test('restore checks the destination before preview and confirm, then verifies every connection after migration', t =>
  withOsWebUi(async ({ app, call, configPath, paths, dir, port }) => {
    const prior = readFileSync(configPath, 'utf8');
    const target = { ...JSON.parse(prior), database: 'next/B.sqlite', socket: 'next.sock' };
    const source = join(dir, 'source');
    mkdirSync(source);
    writeFileSync(join(source, target.personaFile), 'B');
    const sourcePath = join(source, 'config.json');
    writeFileSync(sourcePath, JSON.stringify(target));
    const config = loadConfig(sourcePath);
    const store = new Store(config.database);
    const id = basename(createBackup(sourcePath, config, join(dir, 'data/backups'), undefined, store).backupDir);
    store.close();
    new Store(paths.database).close();
    const otherFile = join(dir, 'third.json');
    writeFileSync(otherFile, JSON.stringify({ ...target, database: 'third/C.sqlite' }));
    const c = loadConfig(otherFile);
    const other = new Store(c.database);
    const release = other.acquireDaemon();
    const monitor = new Monitor(c, other);
    const subscription = t.mock.method(monitor, 'subscribe');
    const requests: string[] = [];
    const occupy = () => serveControl(c.socket, req => {
      requests.push(req.args[0]!);
      return handleControl(other, req, undefined, undefined, { config: c, configPath: otherFile, daemonReady: () => true });
    }, monitor);
    const stop = async (control: Awaited<ReturnType<typeof occupy>>) => {
      control.closeClients();
      await new Promise<void>(done => control.close(() => done()));
    };
    const restore = (dryRun: boolean) => call('/api/backups/restore', { method: 'POST', body: { id, dryRun, confirm: !dryRun } });
    let control = await occupy();
    try {
      for (const dry of [true, false]) {
        const rejected = await restore(dry);
        assert.equal(rejected.status, 409);
        assert.match(rejected.body.error, /control|socket/i);
      }
      for (const flag of ['--dry-run', '--yes']) {
        await assert.rejects(runCli(['restore', join(dir, 'data/backups', id), flag, '--config', configPath], { log() {} }), /control socket/i);
      }
      await stop(control);
      assert.equal((await restore(true)).status, 200);
      control = await occupy();
      assert.equal((await restore(false)).status, 409);
      assert.equal(readFileSync(configPath, 'utf8'), prior);
      assert.equal(existsSync(join(dir, target.database)), false);
      assert.equal(existsSync(join(dir, target.database + '.restore.lock')), false);
      await stop(control);
      assert.equal((await restore(false)).status, 200);

      // A different daemon claims the new address only after the restore succeeded.
      control = await occupy();
      const active = await fetch(`http://127.0.0.1:${port}/api/live`, { headers: { Authorization: 'Bearer ' + token } });
      const events = active.body!.getReader();
      assert.match(new TextDecoder().decode((await events.read()).value), /"connected":false/);
      await t.waitFor(() => assert.match(app.mirror.message, /configuration|profile/i), { timeout: 5000 });
      await events.cancel();
      assert.equal(app.mirror.connected, false);
      assert.equal(subscription.mock.callCount(), 0);
      assert.ok(!JSON.stringify(await call('/api/overview')).includes(otherFile));
      for (const [path, body] of [
        ['/api/control', { args: ['pause'] }],
        ['/api/memory/example/forget', { yes: false }],
        ['/api/service', { action: 'start' }],
        ['/api/service', { action: 'restart' }],
        ['/api/service', { action: 'stop' }],
      ] as const) {
        assert.equal((await call(path, { method: 'POST', body })).status, 409, path);
      }
      await assert.rejects(runCli(['pause', '--config', configPath], { log() {} }), /configuration/i);
      assert.equal(other.settings().paused, false);
      assert.ok(requests.every(op => op === 'status'));
      assert.equal(app.jobs.pending, false);
      await stop(control);
      const b = loadConfig(configPath);
      const owner = new Store(b.database);
      const ownMonitor = new Monitor(b, owner);
      try {
        control = await serveControl(b.socket, req => handleControl(owner, req, undefined, undefined,
          { config: b, configPath, daemonReady: () => true }), ownMonitor);
        await t.waitFor(() => assert.equal(app.mirror.connected, true), { timeout: 5000 });
        assert.equal((await call('/api/control', { method: 'POST', body: { args: ['pause'] } })).status, 200);
        assert.equal(owner.settings().paused, true);
        await stop(control);
        control = await occupy();
        await t.waitFor(() => assert.equal(app.mirror.connected, false), { timeout: 5000 });
        await t.waitFor(() => assert.match(app.mirror.message, /configuration|profile/i), { timeout: 5000 });
        assert.equal(subscription.mock.callCount(), 0);
      } finally { ownMonitor.close(); owner.close(); }
    } finally { await stop(control); monitor.close(); release(); other.close(); }
  }, undefined, true));

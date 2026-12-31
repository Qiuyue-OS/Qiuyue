import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer, request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { loadConfig, resolveDefaultGalleryDirectory, resolveDrawingsDirectory } from '../src/config.js';
import { runCli } from '../src/cli.js';
import { createBackup, restoreBackup } from '../src/backup.js';
import { builtinPolicyPrompt, systemInstructions } from '../src/prompts.js';
import { WebUi } from '../src/webui/server.js';
import { Credentials, createRedactionSecretSource, credentialPaths, credentialNames } from '../src/credentials.js';
import { OperatorFiles } from '../src/webui/files.js';
import { changedSince } from '../src/webui/process.js';
import { inspectConfig } from '../src/webui/inspect.js';
import { ServiceJobs, LiveMirror, type LivePacket } from '../src/webui/daemon.js';
import { html } from '../src/webui/public/lib.js';
import { MemoryDetailModal } from '../src/webui/public/memory-modals.js';
import { WorkbenchPage } from '../src/webui/public/pages/workbench.js';
import { LifeReader as LifeReaderClass, type LifeReader } from '../src/webui/reader.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { createTools } from '../src/tools.js';
import { contextIdentity } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { daemonStatus, handleControl, serveControl } from '../src/control.js';
import { Monitor } from '../src/monitor.js';
import { deferred, event, fixture } from './helpers.js';
import { installPackagedApp, installStaticPackageApp } from './packaged-apps.js';

const token = 'test-token-0123456789';

async function page(work: (call: (path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<{ status: number; body: any }>, dir: string, port: number) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue, a student who likes rain.\n');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...base, extra: { kept: true } }, null, 2) + '\n');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-old-value-1234' }, changes: [] }));
  const app = new WebUi(join(dir, 'config.json'), token, WebUi.paths(join(dir, 'config.json')));
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET', redirect: 'manual',
      headers: { Authorization: `Bearer ${token}`, ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text; try { body = JSON.parse(text); } catch { /* HTML or plain text */ }
    return { status: response.status, body: body as any };
  };
  try { await work(call, dir, port); }
  finally { app.close(); server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('a WebUI listener conflict exits with the bind error so the desktop can retry', () => page(async (_call, dir, port) => {
  const child = spawn(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'webui', '--desktop', '--managed',
    '--host', '127.0.0.1', '--port', String(port), '--config', join(dir, 'config.json'),
  ], { timeout: 10_000 });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.match(stderr, /EADDRINUSE/);
}));

test('first overview and Life wait for managed initialization without creating or migrating an empty database', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-first-boot-'));
  const config = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  raw.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'FIRST_BOOT_MODEL' };
  raw.life.enabled = false;
  await installPackagedApp(join(dir, 'apps'), 'local-chat');
  raw.apps = { local_main: { app: 'local-chat', accountId: 'desk', enabled: true } };
  writeFileSync(config, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Test resident');
  writeFileSync(join(dir, raw.credentialsFile), JSON.stringify({ version: 1, credentials: { FIRST_BOOT_MODEL: 'offline' }, changes: [] }));
  let refreshes = 0;
  const app = new WebUi(config, token, WebUi.paths(config), {
    desktop: true, managed: true, onTrayRefresh: () => { refreshes++; },
  });
  const server = await app.listen('127.0.0.1', 0);
  t.after(async () => {
    await app.closeAsync();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = async (path: string, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/${path}`, {
      headers: { Cookie: 'qiuyue_webui=' + token }, signal: AbortSignal.timeout(12_000),
    });
    assert.equal(response.status, status);
    return response.json();
  };
  await read('overview');
  assert.equal(existsSync(app.paths.database), false);
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(app.paths.database, '');
  const started = app.managedDaemon!.start();
  await t.waitFor(() => assert.equal(app.managedDaemon!.state().ActiveState, 'activating'));
  const [overview, life] = await Promise.all([read('overview'), read('life'), started]);
  assert.equal(overview.daemon.running, true);
  assert.equal(overview.status.ready, true);
  assert.equal(life.configured, true);
  assert.equal(refreshes, 1, 'managed readiness wakes the tray');
  const credentials = join(dir, raw.credentialsFile);
  const saved = readFileSync(credentials);
  writeFileSync(credentials, '{');
  await read('overview', 400);
  writeFileSync(credentials, saved);
  await read('overview');
  await read('overview');
  assert.equal(refreshes, 2, 'only the successful panel retry wakes the tray again');
});

test('an empty file is read as an absent life database, but old and corrupt databases still report errors', () => page(async (call, dir) => {
  const path = join(dir, 'data/life.sqlite');
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(path, '');
  for (const route of ['/api/overview', '/api/life']) assert.equal((await call(route)).status, 200);
  assert.equal(readFileSync(path).length, 0);
  for (const version of [1, 0]) {
    const old = new DatabaseSync(path);
    old.exec(version === 1 ? 'CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)' : 'CREATE TABLE events(id TEXT PRIMARY KEY)');
    old.exec('PRAGMA user_version=' + version);
    old.close();
    assert.throws(() => new Store(path), /identity format needs migration/);
    for (const route of ['/api/overview', '/api/life']) {
      const reply = await call(route);
      assert.equal(reply.status, 400);
      assert.match(reply.body.error, /identity format needs migration/);
    }
  }
  writeFileSync(path, 'damaged database');
  const corrupt = await call('/api/overview');
  assert.equal(corrupt.status, 400);
  assert.match(corrupt.body.error, /not a database/);
}));

test('the first version read waits through a short exclusive SQLite lock without blocking the event loop', () => page(async (call, dir) => {
  const path = join(dir, 'data/life.sqlite');
  new Store(path).close();
  const writer = new DatabaseSync(path);
  writer.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  const release = setTimeout(() => writer.exec('COMMIT'), 250);
  try {
    const [overview, life] = await Promise.all([call('/api/overview'), call('/api/life')]);
    assert.equal(overview.status, 200);
    assert.equal(life.status, 200);
  } finally {
    clearTimeout(release);
    writer.close();
  }
}));

test('persistent SQLite contention is bounded and does not become a migration error', () => page(async (call, dir) => {
  const path = join(dir, 'data/life.sqlite');
  new Store(path).close();
  const writer = new DatabaseSync(path);
  try {
    writer.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    const response = await call('/api/overview');
    assert.equal(response.status, 503);
    assert.match(response.body.error, /database is still busy/);
  } finally { writer.close(); }
  assert.equal((await call('/api/overview')).status, 200);
}));

test('LiveMirror drops X-Ray before notifying listeners of a disconnect and resubscribes without a cursor after legacy offline deletion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webui-forget-'));
  const database = join(dir, 'life.sqlite');
  const { cfg, store, brain, faux } = fixture(undefined, new Store(database));
  cfg.database = database;
  cfg.socket = join(dir, 'control.sock');
  const memory = store.writeMemory({ kind: 'practice', title: 'Private title', content: 'Details', importance: 5, sources: [event(store).id] }, false);
  let monitor = new Monitor(cfg, store);
  let control = await serveControl(cfg.socket, req => handleControl(store, req), monitor);
  const mirror = new LiveMirror(cfg.socket);
  const stopControl = async () => {
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
    monitor.close();
  };
  t.after(async () => {
    mirror.close();
    if (control.listening) await stopControl();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const waitForConnection = (connected: boolean) => t.waitFor(() => assert.equal(mirror.connected, connected), { timeout: 5000 });
  await waitForConnection(true);
  let atDisconnect: LivePacket | undefined;
  mirror.subscribe(packet => {
    if (packet.type === 'connection' && !packet.connected) atDisconnect = mirror.snapshot();
  });
  faux.setResponses([fauxAssistantMessage('')]);
  await brain.run(store.claim(10)!);
  monitor.flush();
  await t.waitFor(() => {
    const packet = mirror.snapshot();
    assert.ok(packet.type === 'snapshot' && packet.items.some(item => item.title === 'thought_xray' && item.text.includes(memory.title)));
  }, { timeout: 5000 });
  await stopControl();
  await waitForConnection(false);
  legacyV04(store).forget(memory.id);
  assert.equal(store.memory(memory.id), undefined);
  assert.doesNotMatch(JSON.stringify(store.logs(50)), /thought_xray|Private title/);
  const received: LivePacket[] = [];
  mirror.subscribe(packet => received.push(packet));
  for (const packet of [atDisconnect, received[0]]) {
    assert.ok(packet?.type === 'snapshot' && !packet.connected);
    assert.equal(packet.status, undefined);
    assert.equal(packet.items.length, 0);
  }

  event(store, 'Fresh event');
  monitor = new Monitor(cfg, store);
  const subscribe = t.mock.method(monitor, 'subscribe');
  control = await serveControl(cfg.socket, req => handleControl(store, req), monitor);
  await waitForConnection(true);
  assert.equal(subscribe.mock.calls[0]!.arguments[0], undefined, 'a reconnect must request a complete snapshot');
  assert.ok(received.some(packet => packet.type === 'snapshot' && packet.connected && JSON.stringify(packet.items).includes('Fresh event')));
  assert.doesNotMatch(JSON.stringify(received), /thought_xray|Private title/);
});

test('the open Local Chat X-Ray clears cards and memory details on daemon and SSE disconnects until a fresh snapshot', async t => {
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const app = document.getElementById('app')!;
  const root = document.body;
  let source: TestStream;
  class TestStream {
    constructor() { source = this; }
    onmessage!: (message: { data: string }) => void;
    onerror!: () => void;
    close() {}
  }
  const globals = {
    document, window, location: { hash: '#/conversations/local' }, EventSource: TestStream,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {}, removeEventListener() {},
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, app);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const conversation = {
    key: 'desk', platform: 'local', accountId: 'main', instanceId: 'local_main', chatType: 'private',
    roomId: 'main', conversationRef: 'local:main:private:main', pinned: true, readOnly: false,
    capabilities: { canSend: true, canXray: true },
  };
  let historyTitle = 'Initial message';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/overview') return Response.json({
      lang: 'en', daemon: { running: true, changed: [] }, config: { valid: true }, activity: {}, status: { ready: true },
      onboarding: { ready: true, hasEvents: true, localChatInstalled: true, localChatInstances: [{ enabled: true, instanceId: 'local_main', accountId: 'main' }] },
    });
    if (url.startsWith('/api/conversations?')) return Response.json({ revision: 'r', platforms: [], items: [conversation] });
    if (url.startsWith('/api/conversations/desk/messages?')) return Response.json({ revision: 'r', conversation, items: [] });
    if (url.startsWith('/api/memory/')) return Response.json({ sources: [], memory: { id: 'm1', kind: 'note', title: 'Private detail', content: 'Details' } });
    if (url.includes('/view/messages')) return Response.json({ data: { items: [{ id: 'e1', title: historyTitle }] } });
    return Response.json({ data: { items: [] } });
  });
  await act(async () => { await import('../src/webui/public/main.js'); await setImmediate(); });
  const push = (packet: unknown) => act(() => { source.onmessage({ data: JSON.stringify(packet) }); });
  const trace = (title: string) => ({
    id: 'trace:1', type: 'system', title: 'thought_xray', at: 1,
    text: JSON.stringify({ stage: 'prepared', runId: 'r1', recalled: [{ id: 'm1', title }] }),
  });
  const snapshot = (title: string) => push({ type: 'snapshot', connected: true, items: [trace(title)], status: { activity: 'Live activity marker' } });
  await snapshot('Initial title');
  const rooms = '.thread-head [aria-label="Local rooms and group simulation"]';
  await t.waitFor(() => assert.ok(root.querySelector(rooms)));
  await act(() => { root.querySelector<HTMLElement>(rooms)!.click(); });
  await t.waitFor(() => assert.equal(root.querySelector('.app-view-item-title')?.textContent, historyTitle));
  assert.equal(root.querySelector('#thought-xray'), null);
  await act(() => { root.querySelector<HTMLElement>('.local-chat-modal .local-chat-xray-toggle')!.click(); });
  const draft = () => root.querySelector<HTMLTextAreaElement>('.local-chat-modal .local-chat-composer textarea')!;
  await act(() => {
    draft().value = 'Draft to keep';
    draft().dispatchEvent(new window.Event('input'));
  });
  for (const disconnect of [
    () => push({ type: 'connection', connected: false, message: 'Daemon disconnected' }),
    () => act(() => { source.onerror(); }),
  ]) {
    await push({ type: 'change', change: { type: 'item', item: trace('Private title') } });
    assert.doesNotMatch(root.querySelector('.thread-stream')!.textContent!, /Private title|Live activity marker/);
    assert.match(root.querySelector('.thought-xray-card')!.textContent!, /Private title/);
    await act(() => { root.querySelector<HTMLElement>('.thought-xray-recall button')!.click(); });
    await act(() => setImmediate());
    assert.match(root.textContent!, /Private detail/);
    assert.equal(root.querySelector('.app-view-item-title')?.textContent, historyTitle);
    historyTitle += ' updated';
    await disconnect();
    assert.ok(!root.querySelector('.thought-xray-card'), 'disconnect must remove the previous X-Ray card');
    assert.ok(!root.querySelector('.app-view-item-title'), 'room history can also be forgotten offline');
    assert.match(root.querySelector('#thought-xray')!.textContent!, /disconnect|connection lost/i);
    assert.doesNotMatch(root.textContent!, /Private title|Private detail|Live activity marker/);
    await push({ type: 'snapshot', connected: false, items: [trace('Private title')], status: { activity: 'Live activity marker' } });
    await push({ type: 'connection', connected: true });
    await push({ type: 'change', change: { type: 'item', item: trace('Late title') } });
    assert.doesNotMatch(root.textContent!, /Private title|Private detail|Late title|Live activity marker/);
    await snapshot('New title');
    await act(() => setImmediate());
    assert.equal(root.querySelector('.app-view-item-title')?.textContent, historyTitle);
    assert.match(root.querySelector('.thought-xray-card')!.textContent!, /New title/);
    assert.doesNotMatch(root.textContent!, /Private title|Private detail|Late title/);
    assert.equal(draft().value, 'Draft to keep');
  }
});

test('overview reads only committed legacy revisions and resets them when a snapshot replaces the database', () => page(async (call, dir) => {
  const configPath = join(dir, 'config.json');
  const config = loadConfig(configPath);
  const revision = async () => {
    const result = await call('/api/overview');
    assert.equal(result.status, 200);
    return result.body.forgetRevision;
  };
  const store = new Store(config.database);
  let backup: string, target: string;
  const initial = await revision();
  try {
    assert.match(initial.dbId, /^[a-f0-9]{16}$/);
    assert.deepEqual(initial, { dbId: initial.dbId, forgetSeq: 0, lastForgetTraceId: 0 });
    target = event(store, 'snapshot target').id;
    backup = createBackup(configPath, config, join(dir, 'snapshots'), undefined, store).backupDir;
    for (const args of [['pause'], ['resume'], ['life', 'on']]) handleControl(store, { args });
    assert.ok(store.settings().generation >= 3);
    assert.deepEqual(await revision(), initial);
    // A previous release can leave a sequence number and only its latest trace.
    store.db.exec("BEGIN IMMEDIATE; INSERT INTO settings VALUES ('forgetSeq','4')");
    const trace = store.db.prepare("INSERT INTO trace(at, kind, data) VALUES (?, 'memory_forgotten', '{}')").run(Date.now());
    assert.deepEqual(await revision(), initial);
    store.db.exec('COMMIT');
    const advanced = await revision();
    assert.equal(advanced.dbId, initial.dbId);
    assert.equal(advanced.forgetSeq, 4);
    assert.equal(advanced.lastForgetTraceId, Number(trace.lastInsertRowid));
    store.retain(1, Date.now() + 2 * 86_400_000);
    assert.deepEqual(await revision(), { ...advanced, lastForgetTraceId: 0 });
  } finally { store.close(); }
  restoreBackup(backup, configPath);
  const restored = await revision();
  assert.match(restored.dbId, /^[a-f0-9]{16}$/);
  assert.notEqual(restored.dbId, initial.dbId);
  assert.deepEqual(restored, { dbId: restored.dbId, forgetSeq: 0, lastForgetTraceId: 0 });
  const priorWriter = new Store(config.database);
  try { legacyV04(priorWriter).forget(target); } finally { priorWriter.close(); }
  const next = await revision();
  assert.equal(next.dbId, restored.dbId);
  assert.equal(next.forgetSeq, 1);
  assert.ok(next.lastForgetTraceId > 0);
}));

test('switching or closing a memory modal aborts the pending detail request', async t => {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const globals = { window, document, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, root);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const requests: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  });
  const show = (id: string) => act(() => { render(html`<${MemoryDetailModal} id=${id} />`, root); });
  await show('m:first');
  assert.equal(requests[0]!.url, '/api/memory/m%3Afirst');
  assert.equal(requests[0]!.init.method, 'GET');
  assert.equal(requests[0]!.init.signal?.aborted, false);
  await show('m:second');
  assert.equal(requests[1]!.url, '/api/memory/m%3Asecond');
  assert.deepEqual(requests.map(({ init }) => init.signal?.aborted), [true, false]);
  await act(() => { render(null, root); });
  assert.equal(requests[1]!.init.signal?.aborted, true);
});

test('a mounted workbench drops action lists, open receipts and pending reads on offline and live forgets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webui-workbench-'));
  const database = join(dir, 'life.sqlite');
  const store = new Store(database);
  const reader = new LifeReaderClass(database);
  const source = event(store);
  const { action } = store.beginAction('old', 'send', { text: 'Private argument' }, [source.id]);
  store.finishAction(action.id, 'unknown', { message: 'Private receipt' });
  const later = event(store, 'Another source');
  const pending = store.beginAction('later', 'send', { text: 'Later argument' }, [later.id]).action;
  store.finishAction(pending.id, 'unknown', { message: 'Later receipt' });
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const mountNode = document.querySelector('main')!;
  const root = document.body;
  const globals = { window, document, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, mountNode);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const delayedHealth = deferred(), delayedDetail = deferred();
  const reads = { health: 0, detail: 0 };
  const inFlight: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, { signal }: RequestInit) => {
    if (url === '/api/health') {
      const report = reader.health();
      if (++reads.health === 2) {
        if (signal) inFlight.push(signal);
        await delayedHealth.promise;
      }
      return Response.json(report);
    }
    if (url === '/api/tasks') return Response.json({});
    if (url === '/api/events/quarantined') return Response.json({ items: [] });
    if (url === '/api/backups') return Response.json({ backupsDir: '', items: [] });
    if (url.startsWith('/api/actions/unknown?')) return Response.json(reader.listUnknownActions());
    const id = decodeURIComponent(url.slice('/api/actions/'.length));
    reads.detail++;
    const detail = reader.actionDetail(id);
    if (id === pending.id) {
      if (signal) inFlight.push(signal);
      await delayedDetail.promise;
    }
    return Response.json(detail);
  });
  const show = async (forgetRevision = reader.forgetRevision(), liveId?: number) => {
    const overview = { daemon: { running: Boolean(liveId) }, status: null, forgetRevision };
    const live = { connected: Boolean(liveId), items: liveId ? [{ id: 'trace:' + liveId, type: 'system', title: 'memory_forgotten' }] : [] };
    await act(() => { render(html`<${WorkbenchPage} overview=${overview} live=${live} subtab="health" />`, mountNode); });
    await act(() => setImmediate());
    const receipts = root.querySelector<HTMLDetailsElement>('.health-fold.receipts');
    if (receipts && !receipts.open) {
      assert.doesNotMatch(receipts.textContent!, /Private receipt|Later receipt/);
      await act(() => { receipts.open = true; receipts.dispatchEvent(new window.Event('toggle')); });
      await act(() => setImmediate());
    }
  };
  const open = async (id: string) => {
    await act(() => { [...root.querySelectorAll('button')].find(button => button.textContent === id)!.click(); });
    await act(() => setImmediate());
  };
  await show();
  await open(action.id);
  assert.match(root.querySelector('[role="dialog"]')!.textContent!, /Private argument/);
  assert.match(root.textContent!, /Private receipt/);
  await act(() => { [...root.querySelectorAll('button')].find(button => button.textContent === 'Re-check')!.click(); });
  assert.equal(reads.health, 2);
  legacyV04(store).forget(source.id);
  assert.doesNotMatch(JSON.stringify(reader.actionDetail(action.id)), /Private argument|Private receipt/);
  const first = reader.forgetRevision();
  await show(first);
  assert.deepEqual(inFlight.map(signal => signal.aborted), [true]);
  assert.doesNotMatch(root.textContent!, /Private argument|Private receipt/);
  assert.equal(reads.health, 3);
  assert.equal(root.querySelector('[role="dialog"]'), null);
  assert.match(root.textContent!, /Later receipt/);
  await open(pending.id);
  assert.equal(reads.detail, 2);
  legacyV04(store).forget(later.id);
  const second = reader.forgetRevision();
  await show(first, second.lastForgetTraceId);
  assert.deepEqual(inFlight.map(signal => signal.aborted), [true, true]);
  assert.equal(reads.health, 4);
  assert.equal(root.querySelector('[role="dialog"]'), null);
  await open(action.id);
  assert.match(root.querySelector('[role="dialog"]')!.textContent!, /redacted/);
  await show(second);
  assert.equal(reads.health, 4, 'polling the same live forget must not close a new inspector');
  assert.ok(root.querySelector('[role="dialog"]'));
  legacyV04(store).forget(event(store, 'pruned before polling').id);
  store.retain(1, Date.now() + 2 * 86_400_000);
  assert.equal(reader.forgetRevision().lastForgetTraceId, 0);
  await show();
  assert.equal(reads.health, 5, 'a forget still invalidates the view after its trace was pruned');
  assert.equal(root.querySelector('[role="dialog"]'), null);
  await show(second);
  assert.equal(reads.health, 5, 'a late poll must not move the same database backwards');
  await act(async () => { delayedHealth.resolve(); delayedDetail.resolve(); await setImmediate(); });
  assert.doesNotMatch(root.textContent!, /(?:Private|Later) (?:argument|receipt)/);
});

test('optional app forms and credentials come from manifests even offline, without importing user code', () => page(async (call, dir) => {
  const absent = await call('/api/apps');
  assert.deepEqual([...absent.body.ids].sort(), ['drawing', 'gallery', 'web-reader', 'web-search', 'workspace']);
  assert.ok(!absent.body.ids.includes('discord'));
  assert.ok(!absent.body.ids.includes('telegram'));
  assert.ok(!absent.body.ids.includes('snowluma'));
  assert.ok(!absent.body.ids.includes('video-reader'));
  assert.ok(!absent.body.ids.includes('notes-feed'));
  assert.ok(!(await call('/api/secrets')).body.entries.some((entry: any) => entry.name === 'VIDEO_READER_COOKIE'));

  mkdirSync(join(dir, 'apps/video-reader'), { recursive: true });
  writeFileSync(join(dir, 'apps/video-reader/index.mjs'), 'throw new Error("Must not execute for management metadata");');
  writeFileSync(join(dir, 'apps/video-reader/app.json'), JSON.stringify({
    id: 'video-reader', apiVersion: 3, name: 'Video Reader', version: '1.0.0', defaultEnabled: false,
    defaults: { cookieEnv: 'VIDEO_READER_COOKIE' },
    configSchema: { type: 'object', properties: { cookieEnv: { type: 'string', credential: true } } },
  }));
  mkdirSync(join(dir, 'apps/notes-feed'), { recursive: true });
  writeFileSync(join(dir, 'apps/notes-feed/index.mjs'), 'throw new Error("Must not execute for management metadata");');
  writeFileSync(join(dir, 'apps/notes-feed/app.json'), JSON.stringify({
    id: 'notes-feed', apiVersion: 3, name: 'Notes Feed', version: '1.0.0', defaultEnabled: false,
    defaults: { baseUrl: 'http://127.0.0.1:18060', tokenEnv: 'NOTES_FEED_TOKEN' },
    configSchema: { type: 'object', properties: { baseUrl: { type: 'string' }, tokenEnv: { type: 'string', credential: true } } },
  }));
  mkdirSync(join(dir, 'apps/reading-room'), { recursive: true });
  writeFileSync(join(dir, 'apps/reading-room/index.mjs'), 'throw new Error("Must not execute for management metadata");');
  writeFileSync(join(dir, 'apps/reading-room/app.json'), JSON.stringify({
    id: 'reading-room', apiVersion: 3, name: 'Reading room', version: '1.0.0', defaultEnabled: false,
    defaults: { credentialName: 'READING_ROOM_KEY' },
    configSchema: { type: 'object', properties: { credentialName: { type: 'string', credential: true } } },
  }));
  mkdirSync(join(dir, 'apps/broken'), { recursive: true });
  writeFileSync(join(dir, 'apps/broken/app.json'), 'invalid JSON');

  const appsRes = await call('/api/apps');
  assert.equal(appsRes.status, 200);
  assert.equal(appsRes.body.metadata['video-reader'].defaults.cookieEnv, 'VIDEO_READER_COOKIE');
  assert.equal(appsRes.body.metadata['notes-feed'].defaults.baseUrl, 'http://127.0.0.1:18060');
  assert.equal(appsRes.body.metadata['reading-room'].name, 'Reading room');
  assert.ok(appsRes.body.errors.broken);
  assert.ok(!appsRes.body.builtinIds.includes('video-reader'));

  // Legacy /api/plugins alias returns the same payload.
  const pluginsAlias = await call('/api/plugins');
  assert.equal(pluginsAlias.status, 200);
  assert.equal(pluginsAlias.body.metadata['reading-room'].name, 'Reading room');

  // Enable and configure reading-room with a custom credential name; verify /api/secrets & credentialNames reflect it.
  const config = await call('/api/config');
  const updated = {
    ...config.body.raw,
    apps: {
      ...config.body.raw.apps,
      'video-reader': { enabled: true },
      'notes-feed': { enabled: true },
      'reading-room': { enabled: true, settings: { credentialName: 'READING_ROOM_KEY' } },
    },
  };
  assert.equal((await call('/api/config', { method: 'PUT', body: { raw: updated, hash: config.body.hash } })).status, 200);
  const secrets = await call('/api/secrets');
  for (const [name, appId] of [['VIDEO_READER_COOKIE', 'video-reader'], ['NOTES_FEED_TOKEN', 'notes-feed'], ['READING_ROOM_KEY', 'reading-room']]) {
    assert.ok(secrets.body.entries.some((entry: any) => entry.name === name && entry.usedBy.includes(`app:${appId}`)), `${name} usedBy app:${appId}`);
  }

  const config2 = await call('/api/config');
  const updated2 = {
    ...config2.body.raw,
    apps: {
      ...config2.body.raw.apps,
      'reading-room': { enabled: true, settings: { credentialName: 'MY_READING_KEY' } },
    },
  };
  assert.equal((await call('/api/config', { method: 'PUT', body: { raw: updated2, hash: config2.body.hash } })).status, 200);
  const names = credentialNames(loadConfig(join(dir, 'config.json')));
  assert.ok(names.includes('MY_READING_KEY'));
  assert.ok(!names.includes('READING_ROOM_KEY'));
  assert.ok((await call('/api/secrets')).body.entries.some((entry: any) => entry.name === 'MY_READING_KEY' && entry.usedBy.includes('app:reading-room')));
}));

test('the page asks for its token, refuses foreign hosts and cross-site writes, and signs in with a cookie', () => page(async (call, _dir, port) => {
  assert.equal((await call('/api/overview', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/overview', { headers: { Authorization: 'Bearer wrong-token-0123456789' } })).status, 401);
  // fetch will not send another Host, so ask the way a rebound name would arrive.
  const host = await new Promise<number>(done => request({ host: '127.0.0.1', port, path: '/api/overview', headers: { Host: 'attacker.example', Authorization: `Bearer ${token}` } }, response => { response.resume(); done(response.statusCode!); }).end());
  assert.equal(host, 421);
  const login = await call(`/login?token=${token}`, { headers: { Authorization: '' } });
  assert.equal(login.status, 401);
  assert.equal((await call('/api/overview', { headers: { Authorization: '', Cookie: `qiuyue_webui=${token}` } })).status, 200);
  assert.equal((await call('/api/control', { method: 'POST', body: { args: ['pause'] }, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await call('/api/control', { method: 'POST', body: { args: ['pause'] }, headers: { Origin: 'http://attacker.example' } })).status, 403);
  assert.equal((await call('/api/control', { method: 'POST', body: { args: ['memory', 'forget', 'm:1'] } })).status, 400);
  assert.equal((await call('/app/../../config.json')).status, 404);
  assert.equal((await call('/vendor/typebox/package.json')).status, 404);
}));

test('the page serves its Markdown browser module with JavaScript MIME type after authentication', () => page(async (call, _dir, port) => {
  const index = await call('/');
  const imports = JSON.parse(index.body.match(/<script type="importmap">(.*?)<\/script>/)[1]).imports;
  const path = imports['markdown-it/browser'];
  assert.equal(typeof path, 'string');
  assert.equal((await call(path, { headers: { Authorization: '' } })).status, 401);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/javascript/);
  const browserModule = await response.text();
  assert.match(browserModule, /export\s*\{/);
  assert.equal((await call('/app/markdown.js')).status, 200);
}));

test('the login page loads its styling and appearance before authentication, without exposing management resources', () => page(async (call, dir, port) => {
  const anonymous = { headers: { Authorization: '' } };
  const login = await call('/', anonymous);
  assert.equal(login.status, 401);
  for (const path of ['/app/style.css', '/app/favicon.svg', '/app/login.js', '/app/theme.js']) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(response.status, 200, path);
    assert.ok(!response.headers.get('content-type')?.includes('text/html'), path);
    assert.ok(!(await response.text()).includes(token), path);
  }
  assert.match(login.body, /Qiuyue OS/);
  assert.match(login.body, /DIGITAL LIFE OS/);
  assert.match(login.body, /WEBUI_TOKEN/);
  assert.match(login.body, /credentials\.json/);
  assert.ok(!login.body.includes('.env'));
  assert.ok(!login.body.includes(token), 'the real credential is never embedded in the login page');
  for (const path of ['/app/main.js', '/app/pages/config.js', '/app/index.html', '/vendor/preact/package.json', '/api/config', '/api/secrets', '/api/live']) {
    assert.equal((await call(path, anonymous)).status, 401, path);
  }
  assert.equal((await call('/app/style.css', { method: 'POST', ...anonymous })).status, 401);
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...config, webui: { tokenEnv: 'MY_ADMIN_TOKEN' } }));
  assert.match((await call('/login', anonymous)).body, /MY_ADMIN_TOKEN/);
  writeFileSync(join(dir, 'config.json'), '{broken');
  assert.equal((await call('/login', anonymous)).status, 401, 'login still works when config needs repair');
}));

test('the login form accepts a token only in its body and ignores token query strings', () => page(async (_call, _dir, port) => {
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(base)).headers.get('referrer-policy'), 'same-origin', 'native form submissions need their same-origin Origin header');
  const submit = (value: string, origin = base) => fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams({ token: value }),
  });
  const wrong = await submit('WEBUI_TOKEN');
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /aria-invalid="true"/);
  assert.equal((await submit(token, 'http://attacker.example')).status, 403);
  assert.equal((await submit(token, 'null')).status, 403);
  assert.equal((await submit('a'.repeat(9000))).status, 413);
  const signedIn = await submit(token);
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.get('location'), '/');
  const cookie = signedIn.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal((await fetch(`${base}/api/overview`, { headers: { Cookie: cookie.split(';')[0]! } })).status, 200);
  const query = await fetch(`${base}/login?token=${token}`, { redirect: 'manual' });
  assert.equal(query.status, 401); assert.equal(query.headers.get('set-cookie'), null);
  assert.ok(!(await query.text()).includes(token));
}));

test('a configuration is saved only whole, valid, and against the version it was read at, keeping unknown keys and earlier versions', () => page(async (call, dir) => {
  installStaticPackageApp(join(dir, 'apps'), 'discord');
  const loaded = await call('/api/config');
  assert.equal(loaded.status, 200);
  assert.equal(loaded.body.error, null);
  const raw = loaded.body.raw;
  const before = readFileSync(join(dir, 'config.json'), 'utf8');
  const invalid = await call('/api/config', {
    method: 'PUT',
    body: { raw: { ...raw, apps: { ...raw.apps, discord_main: { app: 'discord', enabled: true, accountId: '0' } } }, hash: loaded.body.hash },
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /accountId/);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), before);
  const checked = await call('/api/config/check', { method: 'POST', body: { raw: { ...raw, limits: { ...raw.limits, batchSize: 5 } } } });
  assert.equal(checked.body.valid, true);
  assert.equal(checked.body.context.continues, false, 'there is no saved working context to continue');
  const saved = await call('/api/config', { method: 'PUT', body: { raw: { ...raw, limits: { ...raw.limits, batchSize: 5 } }, hash: loaded.body.hash } });
  assert.equal(saved.status, 200);
  const written = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.equal(written.limits.batchSize, 5);
  assert.deepEqual(written.extra, { kept: true });
  const stale = await call('/api/config', { method: 'PUT', body: { raw, hash: loaded.body.hash } });
  assert.equal(stale.status, 409, 'a save against an older read is refused');
  const history = await call('/api/history/config');
  assert.equal(history.body.length, 2);
  assert.equal((await call(`/api/history/config/${history.body[1].id}`)).body.text, before);
  assert.equal((await call('/api/history/config/..%2F..%2Fconfig.json')).status, 400);
}));

test('checking and saving a new credential path use the candidate file and never publish a broken configuration', () => page(async (call, dir) => {
  const original = readFileSync(join(dir, 'config.json'), 'utf8');
  const before = (await call('/api/config')).body;
  const damaged = { ...before.raw, credentialsFile: 'damaged.json' };
  writeFileSync(join(dir, 'damaged.json'), '{broken');
  const response = await call('/api/config', { method: 'PUT', body: { hash: before.hash, raw: damaged } });
  assert.equal(response.status, 400);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), original);
  assert.equal((await call('/api/config/check', { method: 'POST', body: { raw: damaged } })).body.valid, false);

  writeFileSync(join(dir, 'config.json'), JSON.stringify(damaged));
  const latest = (await call('/api/config')).body;
  assert.equal((await call('/api/config/check', { method: 'POST', body: { raw: before.raw } })).body.valid, true);
  const target = new Credentials(credentialPaths(join(dir, 'config.json'), before.raw.credentialsFile));
  const stale = await call('/api/config', { method: 'PUT', body: { hash: latest.hash, raw: before.raw } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.secretRevision, target.revision);
  const repaired = await call('/api/config', { method: 'PUT', body: { hash: latest.hash, raw: before.raw, secretRevision: target.revision } });
  assert.equal(repaired.status, 200);
  assert.equal((await call('/api/overview')).body.config.valid, true);
  assert.equal(readFileSync(join(dir, 'damaged.json'), 'utf8'), '{broken');
}));

test('saving behavior preferences keeps the live kernel protocol and previews the draft offline', () => page(async (call, dir) => {
  const persona = await call('/api/persona');
  assert.equal((await call('/api/persona', { method: 'PUT', body: { text: 'Unversioned draft' } })).status, 409);
  assert.equal((await call('/api/persona', { method: 'PUT', body: { text: '  \n', hash: persona.body.hash } })).status, 400);
  assert.equal((await call('/api/persona', { method: 'PUT', body: { text: 'Qiuyue, who likes snow.\r\n', hash: persona.body.hash } })).status, 200);
  assert.equal(readFileSync(join(dir, 'persona.md'), 'utf8'), 'Qiuyue, who likes snow.\n');
  assert.equal((await call('/api/history/persona')).body.length, 2);

  const prompt = (await call('/api/prompt')).body;
  assert.equal(prompt.text, builtinPolicyPrompt);
  assert.equal(prompt.hasPolicy, false);
  const update = (policy: string, hash?: string) => call('/api/prompt', { method: 'PUT', body: { policy, hash } });
  assert.equal((await update('Unversioned draft')).status, 409);
  assert.equal((await update('  ', prompt.hash)).status, 400);
  assert.equal((await update('{{persona}}\n<!-- current-context -->', prompt.hash)).status, 400);
  assert.equal((await call('/api/prompt', { method: 'PUT', body: { text: 'Legacy client', hash: prompt.hash } })).status, 400);
  const policy = 'Wait for a pause before joining in.\n';
  const preview = await call('/api/prompt/preview', { method: 'POST', body: { policy } });
  assert.equal(preview.body.pluginSource, 'builtin');
  assert.match(preview.body.text, /Qiuyue, who likes snow/);
  assert.ok(preview.body.text.includes(policy));
  assert.ok(!existsSync(join(dir, 'system-policy.md')));
  const saved = await update(policy.replace('\n', '\r\n'), prompt.hash);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.prompt.text, policy);
  assert.equal(readFileSync(join(dir, 'system-policy.md'), 'utf8'), policy);
  assert.ok(!existsSync(join(dir, 'system-prompt.md')));
  const config = loadConfig(join(dir, 'config.json'));
  assert.equal(config.systemPrompt, undefined);
  assert.equal(config.systemPolicy, policy);
  const inspected = inspectConfig(config);
  assert.equal(preview.body.text, systemInstructions(config, inspected.activityPrompts, inspected.deferredTools, inspected.platformNotes));
}));

test('policy edits and resets are versioned and preserve detached files and separate histories', () => page(async (call, dir) => {
  const update = (policy: string, hash: string) => call('/api/prompt', { method: 'PUT', body: { policy, hash } });
  const reset = (hash: string) => call('/api/prompt', { method: 'DELETE', body: { hash } });
  const initial = (await call('/api/prompt')).body;
  const first = await update('First', initial.hash);
  const current = (await call('/api/prompt')).body;
  assert.deepEqual(first.body.prompt, current);
  assert.equal((await reset(initial.hash)).status, 409);
  assert.equal((await update('Stale', initial.hash)).status, 409);
  const second = await update('Second', current.hash);
  assert.equal(second.status, 200);
  assert.equal((await call('/api/history/prompt')).body.length, 0);
  const versions = (await call('/api/history/policy')).body;
  assert.equal(versions.length, 2);
  assert.equal((await call('/api/history/policy/' + versions[1].id)).body.text, 'First');
  const result = await reset(second.body.prompt.hash);
  assert.equal(result.status, 200);
  assert.equal(result.body.prompt.text, builtinPolicyPrompt);
  assert.equal((await update('Stale', second.body.prompt.hash)).status, 409);
  assert.deepEqual(result.body.prompt, (await call('/api/prompt')).body);
  assert.equal((await update('Third', result.body.prompt.hash)).status, 200);
  assert.equal(loadConfig(join(dir, 'config.json')).systemPolicy, 'Third');
  assert.equal(readFileSync(join(dir, 'system-policy.md'), 'utf8'), 'Second');
}));

test('credentials are masked, stored separately, version-checked, and cannot be read through history', async () => page(async (call, dir) => {
  const before = await call('/api/secrets');
  assert.equal(before.body.entries.find((item: any) => item.name === 'MODEL_API_KEY').value, '••••1234');
  assert.equal(before.body.entries.find((item: any) => item.name === 'MODEL_API_KEY').source, 'file');
  assert.ok(!before.body.entries.some((item: any) => item.name === 'OTHER'));
  const originalEnvironment = process.env.MODEL_API_KEY;
  const updated = await call('/api/secrets', { method: 'PUT', body: { name: 'MODEL_API_KEY', value: 'sk-new value#5678', revision: before.body.revision } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.entries.find((item: any) => item.name === 'MODEL_API_KEY').source, 'file');
  assert.equal(process.env.MODEL_API_KEY, originalEnvironment);
  const credentials = new Credentials(credentialPaths(join(dir, 'config.json')), {});
  assert.equal(credentials.get('MODEL_API_KEY'), 'sk-new value#5678');
  assert.ok(!JSON.stringify(updated.body).includes('sk-new value'));
  assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'MODEL_API_KEY', value: 'stale-value', revision: before.body.revision } })).status, 409);
  assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'MODEL_API_KEY', value: 'unversioned' } })).status, 400);
  const removed = await call('/api/secrets', { method: 'PUT', body: { name: 'MODEL_API_KEY', value: null, revision: updated.body.revision } });
  assert.equal(removed.status, 200);
  assert.equal(new Credentials(credentials.paths, {}).get('MODEL_API_KEY'), undefined, 'the file credential stays disabled');
  assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'BAD NAME', value: 'x', revision: removed.body.revision } })).status, 400);
  assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'MULTI', value: 'a\nb', revision: removed.body.revision } })).status, 400);
  const history = join(dir, 'data/webui/history/env');
  mkdirSync(history, { recursive: true });
  writeFileSync(join(history, '123-abcdef123456.env'), 'OLD_KEY=secret-from-old-version');
  assert.equal((await call('/api/history/env')).status, 404);
  const version = await call('/api/history/env/123-abcdef123456.env');
  assert.equal(version.status, 404);
  assert.ok(!JSON.stringify(version.body).includes('secret-from-old-version'));
}));

test('WebUI removes its temporary token and both credential sources before forwarding resolution evidence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webui-resolution-'));
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), 'Test persona');
  writeFileSync(configPath, JSON.stringify(raw));
  const config = loadConfig(configPath);
  writeFileSync(config.credentialsFile, JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'savedValue814' }, changes: [] }));
  const store = new Store(config.database);
  const { action } = store.beginAction('verify', 'send', { text: 'hello' }, []);
  store.finishAction(action.id, 'unknown', { message: 'Connection lost' });
  const forwarded: string[] = [];
  const control = await serveControl(config.socket, request => {
    if (request.args[1] === 'resolve') forwarded.push(JSON.stringify(request));
    return handleControl(store, request, undefined, undefined, { config, configPath });
  });
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
    'webui', '--config', configPath, '--host', '127.0.0.1', '--port', '0'], {
    env: { ...process.env, WEBUI_TOKEN: undefined, QIUYUE_WEBUI_READY_JSON: undefined, MODEL_API_KEY: 'externalValue947' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  await t.waitFor(() => assert.ok(/access token: [\w-]{32}/.test(output)), { timeout: 15000 });
  const session = output.match(/access token: ([\w-]+)/)![1]!;
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)![0] + '/api/actions/' + encodeURIComponent(action.id);
  const headers = { Authorization: 'Bearer ' + session, 'Content-Type': 'application/json' };
  const evidence = `Verified R-9 ${session} savedValue814 externalValue947\nCookie: a=one; b=two\nHTTP: [["Cookie","sid=private-fetch"]]`;
  const response = await fetch(url + '/resolve', { method: 'POST', headers,
    body: JSON.stringify({ status: 'success', reasonCode: 'confirmed_remote_effect', evidence }) });
  assert.equal(response.status, 200);
  const row = store.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(action.id)!;
  const detail = await (await fetch(url, { headers })).json() as { resolutions: { evidence: string }[] };
  let cli = '';
  await runCli(['--config', configPath, 'actions', 'show', action.id], { log: text => { cli = text; } });
  assert.equal(forwarded.length, 1);
  for (const value of [forwarded[0]!, String(row.evidence), JSON.stringify(detail), cli]) {
    assert.ok(!value.includes(session), 'the temporary WebUI token must stay out of the control request and audit');
    assert.doesNotMatch(value, /savedValue814|externalValue947|a=one|b=two|private-fetch/);
  }
  assert.equal(row.evidence, 'Verified R-9 <REDACTED> <REDACTED> <REDACTED>\nCookie: [redacted]\nHTTP: [["Cookie","[redacted]"]]');
  assert.equal(detail.resolutions[0]!.evidence, row.evidence);
  assert.equal(JSON.parse(cli).resolutions[0].evidence, row.evidence);
});

test('WebUI and the running daemon filter both generations of model and MCP credentials across an App reload', t => page(async (call, dir) => {
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  raw.model = { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'ROTATING_CORE_KEY' };
  raw.embedding.apiKeyEnv = 'DAEMON_ONLY_KEY';
  raw.apps = { bridge: { app: 'mcp-bridge', enabled: true, settings: {
    endpoint: 'http://127.0.0.1:1/mcp', allowLocalEndpoint: true, apiKeyEnv: 'ROTATING_BRIDGE_KEY',
  } } };
  await installPackagedApp(join(dir, raw.appsDirectory), 'mcp-bridge');
  writeFileSync(configPath, JSON.stringify(raw));
  const cfg = loadConfig(configPath);
  writeFileSync(cfg.credentialsFile, JSON.stringify({ version: 1,
    credentials: { ROTATING_CORE_KEY: 'opaqueCoreOld', ROTATING_BRIDGE_KEY: 'opaqueBridgeOld' }, changes: [] }));
  const store = new Store(cfg.database);
  store.setSetting('paused', true);
  const both = 'opaqueCoreOld opaqueBridgeOld opaqueCoreNew opaqueBridgeNew';
  const evidence = `Ticket 41 ${both} opaqueDaemonOnly ${token}`;
  const { action } = store.beginAction('rotation', 'send', { text: evidence }, []);
  store.finishAction(action.id, 'unknown', { message: evidence });
  const { action: offline } = store.beginAction('local', 'send', { text: both }, []);
  store.finishAction(offline.id, 'unknown', { message: 'Ticket 42 ' + both });
  store.close();
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'run', '--config', configPath], {
    env: { ...process.env, DAEMON_ONLY_KEY: 'opaqueDaemonOnly' }, stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  const cli = async (...args: string[]) => {
    let result = '';
    await runCli(['--config', configPath, ...args], { log: text => { result = text; } });
    return JSON.parse(result);
  };
  try {
    await t.waitFor(async () => assert.equal((await daemonStatus(cfg.socket)).ready, true), { timeout: 15000 });
    let revision = (await call('/api/secrets')).body.revision;
    for (const [name, value] of [['ROTATING_CORE_KEY', 'opaqueCoreNew'], ['ROTATING_BRIDGE_KEY', 'opaqueBridgeNew']]) {
      const saved = await call('/api/secrets', { method: 'PUT', body: { name, value, revision } });
      assert.equal(saved.status, 200);
      assert.ok(!JSON.stringify(saved.body).includes('opaque'));
      revision = saved.body.revision;
    }
    assert.equal((await cli('apps', 'reload', 'bridge')).status, 'done');
    const path = '/api/actions/' + encodeURIComponent(action.id);
    for (const data of [await cli('actions', 'unknown'), await cli('actions', 'show', action.id), await cli('status')]) {
      assert.match(JSON.stringify(data), /Ticket 41/);
      assert.ok(!JSON.stringify(data).includes('opaque'), 'online CLI disclosed a daemon credential');
    }
    for (const url of ['/api/actions/unknown', path, '/api/health', '/api/overview']) {
      const result = await call(url);
      assert.equal(result.status, 200);
      const text = JSON.stringify(result.body);
      assert.equal(text.includes('Ticket 41'), url !== '/api/health');
      assert.ok(!text.includes('opaque') && !text.includes(token), `unsafe receipt at ${url}`);
    }
    const paused = await call('/api/control', { method: 'POST', body: { args: ['pause'] } });
    assert.equal(paused.body.paused, true);
    assert.ok(!JSON.stringify(paused.body).includes('opaque') && !JSON.stringify(paused.body).includes(token));
    const resolved = await call(path + '/resolve', { method: 'POST', body: { status: 'success', reasonCode: 'confirmed_remote_effect', evidence } });
    assert.equal(resolved.status, 200);
    const audit = (await call(path)).body.resolutions[0].evidence;
    assert.equal(audit, 'Ticket 41 <REDACTED> <REDACTED> <REDACTED> <REDACTED> [redacted] <REDACTED>');
    assert.equal((await cli('actions', 'show', action.id)).resolutions[0].evidence, audit);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  const stored = new Store(cfg.database);
  try {
    const row = stored.db.prepare('SELECT evidence FROM action_resolutions WHERE action_id=?').get(action.id)!;
    assert.ok(!String(row.evidence).includes('opaque') && !String(row.evidence).includes(token));
    assert.equal(stored.settings().paused, true);
  } finally { stored.close(); }
  const page = await call('/api/actions/unknown');
  assert.equal(page.body.items[0].resultSummary, 'Ticket 42 [redacted] [redacted] [redacted] [redacted]');
}));

test('a new live page refreshes an idle daemon mirror after credential rotation and existing pages receive the reset', () => page(async (call, dir, port) => {
  const cfg = loadConfig(join(dir, 'config.json'));
  const initial = new Credentials({ file: cfg.credentialsFile }, {});
  const store = new Store(cfg.database);
  const value = 'opaqueLiveFuture';
  const { action } = store.beginAction('live-rotation', 'send', { text: 'Ticket 45 ' + value }, []);
  store.finishAction(action.id, 'unknown', { message: value });
  const monitor = new Monitor(cfg, store, 2000, initial.get, undefined, createRedactionSecretSource(() => cfg, initial.paths, initial));
  const control = await serveControl(cfg.socket, request => handleControl(store, request), monitor, { configPath: join(dir, 'config.json'), database: cfg.database });
  const controller = new AbortController();
  const connect = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/live`, {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    return async () => {
      for (;;) {
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read();
          assert.ok(!chunk.done);
          buffer += chunk.value;
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!frame.startsWith('data: ')) continue;
        const packet = JSON.parse(frame.slice(6)) as LivePacket;
        if (packet.type === 'snapshot' && packet.connected) return packet;
      }
    };
  };
  try {
    const existing = await connect();
    assert.match(JSON.stringify(await existing()), /Ticket 45 opaqueLiveFuture/);
    const { revision } = (await call('/api/secrets')).body;
    assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'MODEL_API_KEY', value, revision } })).status, 200);
    // No database writes or heartbeat wake the existing daemon subscription.
    const fresh = await connect();
    for (const next of [fresh, existing]) {
      const snapshot = await next();
      assert.equal(snapshot.items.find(item => item.id === action.id)?.state, 'unknown');
      assert.match(JSON.stringify(snapshot), /Ticket 45 <REDACTED>/);
      assert.doesNotMatch(JSON.stringify(snapshot), /opaqueLiveFuture|sk-old-value-1234/);
    }
  } finally {
    controller.abort();
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
    monitor.close();
    store.close();
  }
}));

test('external credentials are read-only and take the same priority in the page and runtime', async () => {
  const name = 'QIUYUE_WEBUI_EXTERNAL_KEY'; const old = process.env[name];
  process.env[name] = 'externally-managed-secret';
  try {
    await page(async (call, dir) => {
      const path = join(dir, 'config.json'); const config = JSON.parse(readFileSync(path, 'utf8'));
      config.model.apiKeyEnv = name; writeFileSync(path, JSON.stringify(config));
      const file = join(dir, 'credentials.json');
      const original = JSON.stringify({ version: 1, credentials: { [name]: 'file-value' }, changes: [] });
      writeFileSync(file, original);
      const list = await call('/api/secrets');
      const item = list.body.entries.find((item: any) => item.name === name);
      assert.equal(item.source, 'environment'); assert.equal(item.writable, false);
      assert.equal(new Credentials(credentialPaths(path)).get(name), 'externally-managed-secret');
      assert.equal((await call('/api/secrets', { method: 'PUT', body: { name, value: 'replacement', revision: list.body.revision } })).status, 400);
      assert.equal(readFileSync(file, 'utf8'), original);
    });
  } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; }
});

test('page connection tests and model listings immediately use the same file credential as the next daemon start', async () => page(async (call, dir) => {
  const authorizations: unknown[] = [];
  const endpoint = createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: request.url?.endsWith('/models') ? [{ id: 'test-model' }] : [{ index: 0, embedding: [1, 0] }] }));
  });
  endpoint.listen(0, '127.0.0.1'); await once(endpoint, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
    const profile = { id: 'test', name: 'Test', api: 'openai-completions', baseUrl, apiKeyEnv: 'LIST_TEST_KEY' };
    assert.equal((await call('/api/providers', { method: 'PUT', body: { providers: [profile] } })).status, 200);
    const { raw, hash } = (await call('/api/config')).body;
    raw.embedding = { ...raw.embedding, enabled: true, baseUrl, model: 'test', apiKeyEnv: profile.apiKeyEnv };
    assert.equal((await call('/api/config', { method: 'PUT', body: { raw, hash } })).status, 200);
    const before = await call('/api/secrets');
    const saved = await call('/api/secrets', { method: 'PUT', body: { name: profile.apiKeyEnv, value: 'latest-file-test-key', revision: before.body.revision } });
    assert.equal(saved.status, 200);
    assert.equal((await call('/api/test/embedding', { method: 'POST', body: { embedding: raw.embedding } })).status, 200);
    for (const provider of [profile, { ...profile, id: 'embedding', name: 'embedding' }]) {
      assert.equal((await call('/api/providers/models', { method: 'POST', body: { provider, secretRevision: saved.body.revision } })).status, 200);
    }
    const startup = new Credentials(credentialPaths(join(dir, 'config.json')));
    assert.deepEqual(authorizations, Array(3).fill(`Bearer ${startup.get(profile.apiKeyEnv)}`));
    assert.equal(startup.get(profile.apiKeyEnv), 'latest-file-test-key');
  } finally { endpoint.closeAllConnections(); await new Promise<void>(done => endpoint.close(() => done())); }
}));

test('reranker checks use synthetic examples and the saved endpoint, protocol and credential for each role', () => page(async call => {
  const requests: { url: string; auth: string | undefined; body: any }[] = [];
  await using endpoint = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({ url: request.url!, auth: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url?.endsWith('/chat/completions') ? { choices: [{ message: { content: '[]' } }] }
      : { output: { results: [{ index: 1, relevance_score: 0.1 }, { index: 0, relevance_score: 0.9 }] } }));
  });
  endpoint.listen(0, '127.0.0.1'); await once(endpoint, 'listening');
  const baseUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
  const { raw, hash } = (await call('/api/config')).body;
  const { revision } = (await call('/api/secrets')).body;
  const saved = await call('/api/secrets', { method: 'PUT', body: { name: 'SEARCH_RERANK_TEST_KEY', value: 'search-only', revision } });
  const secretRevision = saved.body.revision;
  raw.embedding = { enabled: true, baseUrl, model: 'vector',
    rerank: { enabled: true, model: 'select', maxTokens: 123, temperature: 0.25 },
    searchRerank: { enabled: true, url: baseUrl + '/rerank', api: 'dashscope', model: 'rank', apiKeyEnv: 'SEARCH_RERANK_TEST_KEY' } };
  const updated = await call('/api/config', { method: 'PUT', body: { raw, hash, secretRevision } });
  assert.equal(updated.status, 200);
  const probe = (role: string, patch = {}) => call('/api/test/rerank', { method: 'POST',
    body: { role, configHash: updated.body.hash, secretRevision, url: baseUrl + '/ignored', ...patch } });
  assert.equal((await probe('rerank', { configHash: hash })).status, 409);
  assert.equal((await probe('searchRerank', { secretRevision: revision })).status, 409);
  assert.equal((await probe('other')).status, 400);
  assert.equal(requests.length, 0);
  for (const role of ['rerank', 'searchRerank']) {
    const result = await probe(role);
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.body), ['ms']);
  }
  assert.deepEqual(requests.map(r => [r.url, r.auth, r.body.model]), [
    ['/v1/chat/completions', 'Bearer sk-old-value-1234', 'select'], ['/v1/rerank', 'Bearer search-only', 'rank'],
  ]);
  assert.equal(requests[0]!.body.temperature, 0.25);
  assert.equal(requests[0]!.body.max_tokens, 123);
  assert.equal(requests[1]!.body.input.documents.length, 2);
  assert.equal(requests[1]!.body.temperature, undefined);
}));

test('providers start from enabled configured endpoints (skipping disabled templates) and are checked when saved', () => page(async (call, dir) => {
  // Fresh config.example.json has embedding and drawing disabled, so no phantom api.openai.com provider is seeded.
  const emptySeed = await call('/api/providers');
  assert.deepEqual(emptySeed.body.providers, []);

  // Once an enabled endpoint exists (e.g. enabled drawing or custom model), it seeds with a stable ID until saved.
  const cfgPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
  raw.apps.drawing = { app: 'drawing', enabled: true, tokenEnv: 'DRAW_KEY', settings: { baseUrl: 'https://draw.example/v1', model: 'img-1', timeoutMs: 300000, dir: 'data/drawings' } };
  writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n');

  const listed = await call('/api/providers');
  assert.equal(listed.body.providers.length, 1);
  assert.equal(listed.body.providers[0].name, 'draw.example');
  assert.deepEqual((await call('/api/providers')).body.providers.map((item: any) => item.id), listed.body.providers.map((item: any) => item.id), 'seeded IDs stay put until saved');
  const bad = await call('/api/providers', { method: 'PUT', body: { providers: [{ id: 'a', name: 'A', api: 'openai-completions', baseUrl: 'https://user:pw@example.com/v1', apiKeyEnv: 'KEY' }] } });
  assert.equal(bad.status, 400);
  const good = await call('/api/providers', { method: 'PUT', body: { providers: [{ id: 'a', name: 'A', api: 'anthropic-messages', baseUrl: 'https://example.com', apiKeyEnv: 'KEY' }] } });
  assert.equal(good.status, 200);
  assert.deepEqual((await call('/api/providers')).body.providers.map((item: any) => item.name), ['A']);
  const native = { id: 'g', name: 'Gemini', api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_KEY' };
  assert.equal((await call('/api/providers', { method: 'PUT', body: { providers: [native] } })).status, 200);
  assert.deepEqual((await call('/api/providers')).body.providers, [native]);
}));

test('ProviderProfiles trims whitespace and falls back cleanly on hand-written empty tokenEnv or apiKeyEnv (R-4)', () => page(async (call, dir) => {
  const cfgPath = join(dir, 'config.json');
  const writeRaw = (mutator: (raw: Record<string, any>) => void) => {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    mutator(raw);
    writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n');
  };

  // 1. Hand-written empty tokenEnv falls back to drawing.settings.apiKeyEnv
  writeRaw(raw => {
    raw.apps.drawing = {
      app: 'drawing',
      enabled: true,
      tokenEnv: '',
      settings: { baseUrl: 'https://draw.example/v1', model: 'img-1', timeoutMs: 300000, dir: 'data/drawings', apiKeyEnv: 'DRAW_KEY' },
    };
  });
  let listed = await call('/api/providers');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.providers.length, 1);
  assert.equal(listed.body.providers[0].apiKeyEnv, 'DRAW_KEY');

  // 2. Whitespace-only tokenEnv and apiKeyEnv fall back to MODEL_API_KEY
  writeRaw(raw => {
    raw.apps.drawing.tokenEnv = '   ';
    raw.apps.drawing.settings.apiKeyEnv = '   ';
  });
  listed = await call('/api/providers');
  assert.equal(listed.body.providers.length, 1);
  assert.equal(listed.body.providers[0].apiKeyEnv, 'MODEL_API_KEY');

  // 3. Whitespace-padded tokenEnv is trimmed cleanly, and custom model/embedding whitespace apiKeyEnv falls back to MODEL_API_KEY
  writeRaw(raw => {
    raw.apps.drawing.tokenEnv = '  CUSTOM_DRAW_KEY  ';
    raw.embedding = { enabled: true, baseUrl: 'https://embed.example/v1', model: 'emb-1', apiKeyEnv: '   ' };
    raw.model = {
      provider: 'custom-chat',
      id: 'chat-1',
      api: 'openai-completions',
      baseUrl: 'https://chat.example/v1',
      apiKeyEnv: '   ',
      input: ['text', 'image'],
      contextWindow: 128000,
      maxTokens: 4096,
    };
  });
  listed = await call('/api/providers');
  const byHost = new Map(listed.body.providers.map((item: any) => [item.name, item.apiKeyEnv]));
  assert.equal(byHost.get('draw.example'), 'CUSTOM_DRAW_KEY');
  assert.equal(byHost.get('embed.example'), 'MODEL_API_KEY');
  assert.equal(byHost.get('custom-chat'), 'MODEL_API_KEY');
}));

test('the working context identity follows the persona, prompt, and tools, while preserving continuity across model changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-identity-'));
  try {
    installStaticPackageApp(join(dir, 'apps'), 'discord');
    installStaticPackageApp(join(dir, 'apps'), 'telegram');
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    base.apps.discord_main = { app: 'discord', enabled: true, accountId: '1234567890123456789', tokenEnv: 'DISCORD_BOT_TOKEN', tools: { allow: '*', deny: ['bulkDeleteMessages'] }, settings: {} };
    base.apps.telegram_main = { app: 'telegram', enabled: false, accountId: '123456789', tokenEnv: 'TELEGRAM_BOT_TOKEN', tools: { allow: '*', deny: [] }, settings: { receive: 'polling' } };
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const identity = (raw: typeof base) => { writeFileSync(path, JSON.stringify(raw)); return inspectConfig(loadConfig(path)).identities[0]; };
    const original = identity(base);
    assert.equal(identity({ ...base, limits: { ...base.limits, batchSize: 3 }, memory: { ...base.memory, recallLimit: 2 } }), original);
    assert.equal(identity({ ...base, model: { ...base.model, thinkingLevel: 'low' } }), original);
    assert.notEqual(identity({ ...base, life: { ...base.life, allowFiction: false } }), original);
    assert.notEqual(identity({
      ...base,
      apps: {
        ...base.apps,
        discord_main: { ...base.apps.discord_main, tools: { allow: '*', deny: [...base.apps.discord_main.tools.deny, 'createReaction'] } },
      },
    }), original);
    const withTg = { ...base, apps: { ...base.apps, discord_main: { ...base.apps.discord_main, enabled: false }, telegram_main: { ...base.apps.telegram_main, enabled: true } } };
    const tgOriginal = identity(withTg);
    assert.notEqual(tgOriginal, original);
    assert.notEqual(identity({
      ...withTg,
      apps: {
        ...withTg.apps,
        telegram_main: { ...withTg.apps.telegram_main, tools: { allow: '*', deny: ['sendSticker'] } },
      },
    }), tgOriginal);
    writeFileSync(join(dir, base.personaFile), 'Qiuyue, changed');
    assert.notEqual(identity(base), original);
    assert.ok(!inspectConfig(loadConfig(path)).apps.includes('drawing'), 'drawing stays disabled in default config');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a restart keeps waiting when her state cannot be read, instead of failing the page process', async () => {
  const state = { broken: true };
  const mirror = { status: {} } as unknown as LiveMirror;
  const reader = { activity: () => { if (state.broken) throw new Error('database is locked'); return { reviewing: undefined, lastTrace: undefined, callStarting: false }; } } as unknown as LifeReader;
  const commands: string[] = [];
  const jobs = new ServiceJobs(mirror, reader, 5, async (unit, action) => { commands.push(`${action} ${unit}`); });
  try {
    const job = jobs.start('life.service', 'restart', true);
    await new Promise(done => setTimeout(done, 30));
    assert.equal(job.state, 'waiting'); assert.deepEqual(job.waitingFor, ['unknown']); assert.deepEqual(commands, []);
    state.broken = false;
    await new Promise(done => setTimeout(done, 30));
    assert.deepEqual(commands, ['restart life.service']);
  } finally { jobs.close(); }
});

test('a restart waits until no thought or review is under way, and gives up at its deadline', async () => {
  const state = { busy: true, reviewing: undefined as number | undefined };
  const mirror = { get status() { return state.busy ? { busy: { stage: 'thinking', since: 0 } } : {}; } } as unknown as LiveMirror;
  const reader = { activity: () => ({ reviewing: state.reviewing, lastTrace: undefined, callStarting: false }) } as unknown as LifeReader;
  const commands: string[] = [];
  const jobs = new ServiceJobs(mirror, reader, 5, async (unit, action) => { commands.push(`${action} ${unit}`); });
  const job = jobs.start('life.service', 'restart', true);
  await new Promise(done => setTimeout(done, 30));
  assert.deepEqual(job.waitingFor, ['thinking']);
  assert.throws(() => jobs.start('life.service', 'stop', true), /already under way/);
  state.busy = false; state.reviewing = Date.now();
  await new Promise(done => setTimeout(done, 30));
  assert.deepEqual(job.waitingFor, ['reviewing']);
  assert.deepEqual(commands, []);
  state.reviewing = undefined;
  await new Promise(done => setTimeout(done, 30));
  assert.deepEqual(commands, ['restart life.service']);
  assert.equal(jobs.job?.state, 'done');
  state.busy = true;
  const late = jobs.start('life.service', 'stop', true, 20);
  await new Promise(done => setTimeout(done, 60));
  assert.equal(late.state, 'failed');
  assert.deepEqual(commands, ['restart life.service']);
  assert.equal(jobs.start('life.service', 'stop', false).state, 'running', 'without waiting, it acts at once');
  jobs.close();
});

test('the capabilities page discovers external apps without importing them in the web process', () => page(async (call, dir) => {
  const path = join(dir, 'apps', 'unloaded'); mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'app.json'), JSON.stringify({ id: 'unloaded', apiVersion: 3, name: 'Unloaded', version: '1.0.0', defaultEnabled: true }));
  writeFileSync(join(path, 'index.mjs'), 'throw new Error("The web page must never execute this module");');
  const result = await call('/api/apps');
  assert.equal(result.status, 200);
  assert.ok(result.body.ids.includes('unloaded'));
  assert.equal(result.body.running, null);
  assert.equal(result.body.inspected.unknown, true);
  const preview = await call('/api/prompt/preview', { method: 'POST' });
  assert.equal(preview.status, 200); assert.equal(preview.body.pluginSource, 'builtin');
  assert.ok(preview.body.activities.every((item: any) => item.plugin !== 'unloaded'));
  assert.equal((await call('/api/apps/reload', { method: 'POST', body: { id: 'unloaded' }, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/apps/reload', { method: 'POST', body: { id: '../unloaded' } })).status, 400);
}));

test('capabilities show daemon versions and schema, and apply saved settings through a tracked reload', () => page(async (call, dir) => {
  const path = join(dir, 'config.json');
  const cfg = loadConfig(path), store = new Store(cfg.database);
  const host = new AppHost();
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({
      store,
      host,
      embedding: cfg.embedding,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
    }),
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const tools = createTools(cfg, store, () => thought, undefined, host);
  let identity = contextIdentity(cfg, tools);
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {}, cancelCompaction: () => false, cancelThought: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    readConfig: () => loadConfig(path),
  });
  manager.connect(
    runtime,
    () => { const next = contextIdentity(cfg, tools), changed = next !== identity; identity = next; return changed; },
    () => host.activityPrompts(new Set(tools.current().map(tool => tool.name))),
  );
  mkdirSync(join(dir, 'apps/clock'), { recursive: true });
  writeFileSync(join(dir, 'apps/clock/app.json'), JSON.stringify({
    id: 'clock',
    apiVersion: 3,
    name: 'Clock',
    version: '1.0.0',
    defaultEnabled: true,
    defaults: { timeZone: 'Asia/Shanghai' },
    configSchema: { type: 'object', properties: { timeZone: { type: 'string' } }, additionalProperties: false },
  }));
  writeFileSync(join(dir, 'apps/clock/index.mjs'), `export default {
    id: 'clock',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'clock_read',
        description: 'Read current clock',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        execute: () => ({ timeZone: ctx.settings.timeZone }),
      });
      ctx.activity({ activity: 'Check the time', tools: ['clock_read'], instructions: 'Clock guidance from the active app.' });
    },
  };`);
  const server = await serveControl(cfg.socket, request => handleControl(store, request, runtime, manager), undefined, { configPath: join(dir, 'config.json'), database: cfg.database });
  try {
    await manager.start();
    const listed = await call('/api/apps');
    const clock = listed.body.running.apps.find((item: any) => item.instanceId === 'clock');
    assert.equal(clock.state, 'running');
    assert.equal(clock.version, '1.0.0');
    assert.equal(listed.body.metadata.clock.configSchema.properties.timeZone.type, 'string');
    const preview = await call('/api/prompt/preview', { method: 'POST', body: { template: 'Draft {{persona}}\n<!-- current-context -->' } });
    assert.equal(preview.body.pluginSource, 'running');
    assert.equal(preview.body.text, systemInstructions({ ...cfg, systemPrompt: 'Draft {{persona}}\n<!-- current-context -->' }, host.activityPrompts(new Set(tools.current().map(tool => tool.name))), [], host.platformNotes()));
    assert.ok(preview.body.text.includes('Clock guidance from the active app.'));

    const config = await call('/api/config');
    assert.equal((await call('/api/config', { method: 'PUT', body: { raw: { ...config.body.raw, apps: { ...config.body.raw.apps, clock: false } }, hash: config.body.hash } })).status, 200);
    const pending = await call('/api/apps');
    assert.equal(pending.body.running.apps.find((item: any) => item.instanceId === 'clock').pending, true);
    assert.ok((await call('/api/prompt/preview', { method: 'POST' })).body.text.includes('Clock guidance from the active app.'), 'saved switches do not hide the running contribution before reload');

    const reload = await call('/api/apps/reload', { method: 'POST', body: { id: 'clock' } });
    assert.equal(reload.status, 200);
    assert.equal(reload.body.status, 'done');
    assert.equal(reload.body.contextReset, true);
    const after = await call('/api/apps');
    assert.equal(after.body.running.lastReload.status, 'done');
    assert.equal(after.body.running.lastReload.contextReset, true);
    assert.equal(after.body.running.apps.find((item: any) => item.instanceId === 'clock').state, 'disabled');
    assert.ok(!tools.current().some(tool => tool.name === 'clock_read'));
    const disabledPreview = await call('/api/prompt/preview', { method: 'POST' });
    assert.equal(disabledPreview.body.pluginSource, 'running');
    assert.ok(!disabledPreview.body.text.includes('Clock guidance from the active app.'));
  } finally { await manager.stop(); await runtime.stop(); server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); }
}));

test('gallery APIs browse offline, authenticate images, and send versioned edits only through the active app', () => page(async (call, dir, port) => {
  const path = join(dir, 'config.json');
  const cfg = loadConfig(path), store = new Store(cfg.database);
  const host = new AppHost();
  const galleryDir = resolveDrawingsDirectory(cfg);
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({
      store,
      host,
      embedding: cfg.embedding,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
    }),
  });
  const brain = { thought: { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false }, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {}, cancelCompaction: () => false, cancelThought: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    readConfig: () => loadConfig(path),
  });
  manager.connect(runtime, () => false);
  const library = new DrawingLibrary(store.db, galleryDir), key = `drawing:${crypto.randomUUID()}`;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await library.save(key, png, 'png', { prompt: '猫咪', model: 'test', createdAt: Date.now(), sources: [] });
  const route = `/api/gallery/${encodeURIComponent(key)}`;
  let server: Awaited<ReturnType<typeof serveControl>> | undefined;
  try {
    assert.equal((await call('/api/gallery')).body.total, 1);
    assert.equal((await call('/api/gallery?offset=-1')).status, 400);
    assert.equal((await call(route + '/image', { headers: { Authorization: '' } })).status, 401);
    const image = await fetch(`http://127.0.0.1:${port}${route}/image?download=true`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(image.status, 200); assert.match(image.headers.get('content-disposition')!, /attachment/); assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    assert.equal((await call(route, { method: 'PUT', body: { revision: 1, changes: { title: 'offline' } } })).status, 409);
    assert.equal(library.get(key)?.title, '');
    server = await serveControl(cfg.socket, request => handleControl(store, request, runtime, manager), undefined, { configPath: join(dir, 'config.json'), database: cfg.database });
    await manager.start();
    assert.equal((await call(route, { method: 'PUT', body: { revision: 1, changes: { title: '橘猫', tags: ['水彩'] } }, headers: { Origin: 'http://foreign.example' } })).status, 403);
    assert.equal((await call(route, { method: 'PUT', body: { revision: 1, changes: { title: '橘猫', tags: ['水彩'] } } })).status, 200);
    assert.equal((await call('/api/gallery?query=橘猫&tag=水彩')).body.items[0].id, key);
    assert.equal((await call(route, { method: 'PUT', body: { revision: 1, changes: { title: 'stale' } } })).status, 409);
    assert.equal((await call(route, { method: 'DELETE', body: { revision: 1 } })).status, 409);
    assert.equal((await call(route, { method: 'DELETE', body: { revision: 2 } })).status, 200);
    assert.equal((await call(route + '/image')).status, 404);
    assert.equal((await call('/api/gallery')).body.total, 0);
    assert.ok((await call(route)).body.deletedAt);
    const other = `drawing:${crypto.randomUUID()}`; await library.save(other, png, 'png', { prompt: 'next', model: 'test', createdAt: Date.now(), sources: [] });
    const currentCfg = await call('/api/config');
    assert.equal((await call('/api/config', { method: 'PUT', body: { raw: { ...currentCfg.body.raw, apps: { ...currentCfg.body.raw.apps, gallery: false } }, hash: currentCfg.body.hash } })).status, 200);
    assert.equal((await manager.reload('gallery')).status, 'done');
    assert.equal((await call(`/api/gallery/${encodeURIComponent(other)}`, { method: 'PUT', body: { revision: 1, changes: { title: 'disabled' } } })).status, 400);
    assert.equal(library.get(other)?.title, '');
    assert.equal((await call('/api/gallery')).body.total, 1, 'operator can still browse disabled gallery');
  } finally { await manager.stop(); await runtime.stop(); server?.closeClients(); if (server) await new Promise<void>(resolve => server!.close(() => resolve())); store.close(); }
}));

test('model assignments round-trip through the page with readiness, inheritance and primary continuity', () => page(async (call, dir) => {
  const current = (await call('/api/config')).body;
  const main = { provider: 'shared', id: 'daily', apiKeyEnv: 'DAILY_FILE_KEY', api: 'openai-completions', baseUrl: 'https://models.example/daily/v1', input: ['text', 'image'], contextWindow: 131072, maxTokens: 8192 };
  const raw = { ...current.raw, model: main };
  const saved = await call('/api/config', { method: 'PUT', body: { raw, hash: current.hash } });
  assert.equal(saved.status, 200);
  const { revision } = (await call('/api/secrets')).body;
  assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: main.apiKeyEnv, value: 'daily-key', revision } })).status, 200);
  const config = loadConfig(join(dir, 'config.json'));
  const store = new Store(config.database);
  try {
    store.saveContext({ identity: inspectConfig(config).identities[0]!, generation: store.settings().generation, messages: [], sources: [] });
  } finally { store.close(); }
  const review = { ...main, id: 'review', apiKeyEnv: 'REVIEW_FILE_KEY', baseUrl: 'https://models.example/review/v1' };
  const summary = { ...main, id: 'summary', apiKeyEnv: 'SUMMARY_FILE_KEY', baseUrl: 'https://models.example/summary/v1' };
  const next = { ...raw, review: { model: review }, compaction: { ...raw.compaction, model: summary } };
  const check = (await call('/api/config/check', { method: 'POST', body: { raw: next } })).body;
  assert.equal(check.valid, true);
  assert.equal(check.context.continues, true);
  assert.ok(check.context.models.problems.some((problem: string) => problem.includes('REVIEW_FILE_KEY')));
  assert.equal((await call('/api/config', { method: 'PUT', body: { raw: next, hash: saved.body.hash } })).status, 200);
  const read = (await call('/api/config')).body;
  assert.deepEqual(read.raw.review.model, review);
  assert.deepEqual(read.raw.compaction.model, summary);
  const resolved = (await call('/api/models/resolve', { method: 'POST', body: { raw: next } })).body;
  assert.equal(resolved.main.thinking.id, 'daily'); assert.equal(resolved.review.thinking.id, 'review');
  assert.equal(resolved.main.compaction.id, 'summary'); assert.equal(resolved.review.compaction.id, 'summary');
  const inherited = { ...next, compaction: { ...raw.compaction } };
  const following = (await call('/api/models/resolve', { method: 'POST', body: { raw: inherited } })).body;
  assert.equal(following.main.compaction.id, 'daily'); assert.equal(following.review.compaction.id, 'review');
  const secrets = (await call('/api/secrets')).body.entries;
  assert.ok(secrets.find((secret: any) => secret.name === 'REVIEW_FILE_KEY').usedBy.includes('review.model'));
  assert.deepEqual(secrets.find((secret: any) => secret.name === 'SUMMARY_FILE_KEY').usedBy.filter((use: string) => use.startsWith('compaction:')), ['compaction:main', 'compaction:review']);
  const providers = (await call('/api/providers')).body.providers;
  assert.ok([main, review, summary].every(model => providers.some((provider: any) => provider.baseUrl === model.baseUrl)));
  const invalid = (await call('/api/config/check', { method: 'POST', body: { raw: { ...next, review: { model: {} } } } })).body;
  assert.equal(invalid.valid, false); assert.match(invalid.error, /review.model/);
  const changedMain = (await call('/api/config/check', { method: 'POST', body: { raw: { ...next, model: { ...main, id: 'another-daily' } } } })).body;
  assert.equal(changedMain.context.continues, true);
  const changedDeferred = (await call('/api/config/check', { method: 'POST', body: { raw: { ...next, model: { ...main, deferredTools: 'never' } } } })).body;
  assert.equal(changedDeferred.context.continues, false);
  const catalogMeta = (await call('/api/catalog')).body;
  assert.ok(Array.isArray(catalogMeta.compatKeysByApi['openai-completions']) && catalogMeta.compatKeysByApi['openai-completions'].includes('maxTokensField'));
  assert.deepEqual(catalogMeta.compatKeysByApi['google-generative-ai'], []);
  assert.equal((await call('/api/config', { method: 'PUT', body: { raw: next, hash: current.hash } })).status, 409);
  const usage = (await call('/api/model-usage')).body;
  assert.equal(usage.total, 0); assert.equal(usage.cost, null);
}));

test('with no daemon the page refuses control and memory changes instead of opening the life database', () => page(async (call, dir) => {
  for (const [path, body] of [['/api/control', { args: ['pause'] }], ['/api/memory/m%3A1/weaken', {}], ['/api/memory/m%3A1/restore', {}], ['/api/memory/m%3A1/correct', { content: 'Corrected' }], ['/api/memory/m%3A1/retire', {}]] as const) {
    const refused = await call(path, { method: 'POST', body });
    assert.equal(refused.status, 409); assert.match(JSON.stringify(refused.body), /daemon is not running/);
  }
  assert.equal(existsSync(join(dir, 'data/life.sqlite')), false);
}));

test('a configuration that is not JSON still opens the page, so its editor can repair it', () => page(async (call, dir) => {
  writeFileSync(join(dir, 'config.json'), '{ "model": ');
  const overview = await call('/api/overview');
  assert.equal(overview.status, 200); assert.equal(overview.body.config.valid, false); assert.ok(overview.body.config.error);
  const editor = await call('/api/config');
  assert.equal(editor.status, 200); assert.equal(editor.body.text, '{ "model": '); assert.equal(editor.body.raw, null);
}));

test('a review left open by a daemon that died is not under way, and the next start closes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-review-')); const path = join(dir, 'life.sqlite');
  try {
    const store = new Store(path);
    const release = store.acquireDaemon(); store.log('review_started', { runId: 'r' });
    const reader = new LifeReaderClass(path);
    assert.notEqual(reader.activity().reviewing, undefined);
    // The lease of a process that no longer exists is what a crash leaves behind.
    store.setSetting('daemon', { pid: 2 ** 22 - 1, owner: 'gone' });
    assert.equal(reader.activity().reviewing, undefined);
    store.recover(); store.recover();
    assert.deepEqual(store.logs(10).filter(log => log.kind.startsWith('review_')).map(log => log.kind), ['review_stopped', 'review_started']);
    release(); store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('malformed percent-encoding is refused like any other bad request, and a missing personaFile writes nothing', () => page(async (call, dir) => {
  assert.equal((await call('/app/%E0%A4%A.js')).status, 404);
  assert.equal((await call('/api/overview', { headers: { Authorization: '', Cookie: 'qiuyue_webui=%E0%A4%A' } })).status, 401);
  const { personaFile: _dropped, ...raw } = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(raw));
  const saved = await call('/api/persona', { method: 'PUT', body: { text: 'Someone else entirely.' } });
  assert.equal(saved.status, 400); assert.match(saved.body.error, /personaFile/); assert.equal(existsSync(join(dir, 'undefined')), false);
}));

test('the page probes a model endpoint using managed credentials and returns capability results', () => page(async call => {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const tools = body.tools ?? [];
    const messages = body.messages ?? [];
    const delta = tools.some((t: any) => t.function?.name === 'probe_echo') && !messages.some((m: any) => m.role === 'tool')
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'probe_echo', arguments: '{"word":"ok","items":[{"type":"text","text":"hi"}]}' } }] }
      : { role: 'assistant', content: 'OK' };
    const chunk = { id: 'p', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  try {
    const profile = { id: 'probe', name: 'probe-gw', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'PROBE_KEY' };
    assert.equal((await call('/api/providers', { method: 'PUT', body: { providers: [profile] } })).status, 200);
    const secrets = (await call('/api/secrets')).body;
    assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'PROBE_KEY', value: 'probe-secret', revision: secrets.revision } })).status, 200);
    const probed = await call('/api/probe/model', {
      method: 'POST',
      body: {
        requireVision: false,
        secretRevision: (await call('/api/secrets')).body.revision,
        model: {
          provider: 'probe-gw', id: 'text-probe-model', apiKeyEnv: 'PROBE_KEY', api: 'openai-completions',
          baseUrl: `http://127.0.0.1:${port}/v1`, input: ['text'], contextWindow: 65536, maxTokens: 4096, reasoning: false,
        },
      },
    });
    assert.equal(probed.status, 200);
    assert.equal(probed.body.ok, true);
    assert.equal(probed.body.checks.basic.status, 'pass');
    assert.equal(probed.body.checks.tools.status, 'pass');
    assert.equal(probed.body.checks.vision.status, 'skip');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}));

test('app catalog API serves installed app catalogs via unified /api/apps route and removes legacy /api/snowluma', () => page(async (call, dir) => {
  installStaticPackageApp(join(dir, 'apps'), 'discord');
  installStaticPackageApp(join(dir, 'apps'), 'telegram');
  const dc = await call('/api/apps/discord/catalog');
  assert.equal(dc.status, 200);
  assert.ok(Array.isArray(dc.body.actions) && dc.body.actions.some((a: any) => a.name === 'createMessage'));
  const tg = await call('/api/apps/telegram/catalog');
  assert.equal(tg.status, 200);
  assert.ok(Array.isArray(tg.body.actions) && tg.body.actions.some((a: any) => a.name === 'sendMessage'));
  const tgAlias = await call('/api/adapters/telegram/catalog');
  assert.equal(tgAlias.status, 200);
  assert.ok(Array.isArray(tgAlias.body.actions) && tgAlias.body.actions.some((a: any) => a.name === 'sendMessage'));
  const removed = await call('/api/snowluma');
  assert.equal(removed.status, 404);
  const unknown = await call('/api/apps/unknown-driver/catalog');
  assert.equal(unknown.status, 404);
}));

test('both WebUI eval endpoints use the effective key and hide overridden and rotated credentials in reports and history', () => page(async (call, dir) => {
  const previous = process.env;
  let authorized = false;
  let rotated = '';
  const server = createServer(async (req, res) => {
    authorized = req.headers.authorization === 'Bearer active-eval-key';
    const saved = new Credentials(credentialPaths(join(dir, 'config.json')), {});
    saved.set('OTHER_MODEL_KEY', rotated, saved.revision);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const chunk = {
      id: 'eval', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Quiet.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 },
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  try {
    process.env = { ...previous };
    delete process.env.EVAL_KEY;
    const secrets = (await call('/api/secrets')).body;
    assert.equal((await call('/api/secrets', { method: 'PUT', body: { name: 'EVAL_KEY', value: 'eval-secret', revision: secrets.revision } })).status, 200);
    process.env.EVAL_KEY = 'active-eval-key';
    const body = {
      caseIds: ['silence_technical_chatter', 'eval-secret'],
      model: {
        provider: 'eval-gw', id: 'model-eval-secret', apiKeyEnv: 'EVAL_KEY', api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`, input: ['text', 'image'], contextWindow: 65536, maxTokens: 4096, reasoning: false,
      },
    };
    for (const route of ['/api/eval/model', '/api/eval/run']) {
      rotated = route.endsWith('/model') ? 'rotatedEvalOne' : 'rotatedEvalTwo';
      body.model.provider = 'eval-gw-' + rotated;
      const config = (await call('/api/config')).body;
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...config.raw, model: body.model }));
      const secretRevision = (await call('/api/secrets')).body.revision;
      const evaluated = await call(route, { method: 'POST', body: { ...body, secretRevision } });
      assert.equal(evaluated.status, 200);
      assert.ok(authorized);
      assert.ok(!JSON.stringify(evaluated.body).includes('eval-secret'), `${route} exposed the saved value`);
      const report = evaluated.body.report ?? evaluated.body;
      assert.equal(report.id, '[redacted]');
      assert.equal(report.provider, '[redacted]');
      assert.equal(report.ok, true);
      assert.equal(report.passed, 1);
      assert.equal(report.results[0].id, 'silence_technical_chatter');
      const unmatched = await call(route, { method: 'POST', body: { ...body, secretRevision: (await call('/api/secrets')).body.revision, caseIds: ['eval-secret'] } });
      assert.ok(unmatched.status >= 400);
      assert.doesNotMatch(JSON.stringify(unmatched.body), /eval-secret/);
    }
    const history = (await call('/api/eval/history')).body.entries;
    assert.equal(history.length, 1);
    assert.doesNotMatch(JSON.stringify(history), /eval-secret|rotatedEval/);
  } finally {
    process.env = previous;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}));

test('WebUI applies memory fading defaults to sparse profiles and rejects inverted thresholds before saving', () => page(async (call, dir) => {
  const config = (await call('/api/config')).body;
  const memory = { ...config.raw.memory, retentionDays: 57, fading: { normalHalfLifeDays: 16.5 } };
  const raw = { ...config.raw, memory };
  const update = await call('/api/config', { method: 'PUT', body: { raw, hash: config.hash } });
  assert.equal(update.status, 200);
  const saved = (await call('/api/config')).body;
  assert.deepEqual(saved.raw, raw);
  assert.equal(saved.effective.memory.fading.normalHalfLifeDays, 16.5);
  assert.equal(saved.effective.memory.fading.fullThreshold, 0.65);
  assert.deepEqual(update.body.effective.memory.fading, saved.effective.memory.fading);
  const invalid = { ...raw, memory: { ...memory, fading: { cueThreshold: 0.8, fullThreshold: 0.3 } } };
  const review = await call('/api/config/check', { method: 'POST', body: { raw: invalid } });
  assert.equal(review.body.valid, false);
  assert.match(review.body.error, /memory\.fading/);
  const rejected = await call('/api/config', { method: 'PUT', body: { raw: invalid, hash: saved.hash } });
  assert.ok(rejected.status >= 400);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), raw);
}));

test('overview and config APIs surface identityName and validate identity.name edits', () => page(async (call, dir) => {
  // Default config.example.json ships with identity.name = "Qiuyue".
  const overview = await call('/api/overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.identityName, 'Qiuyue');

  const cfg = await call('/api/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.identityName, 'Qiuyue');

  // Updating identity.name trims and updates overview/config immediately.
  const updated = await call('/api/config', {
    method: 'PUT',
    body: { raw: { ...cfg.body.raw, identity: { name: '  Nana  ' } }, hash: cfg.body.hash },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.identityName, 'Nana');
  assert.equal((await call('/api/overview')).body.identityName, 'Nana');
  assert.equal((await call('/api/config')).body.identityName, 'Nana');

  // Removing identity keeps configs valid and falls back by uiLanguage.
  const { identity: _removed, ...withoutIdentity } = cfg.body.raw;
  const clearedEn = await call('/api/config', {
    method: 'PUT',
    body: { raw: { ...withoutIdentity, uiLanguage: 'en' }, hash: updated.body.hash },
  });
  assert.equal(clearedEn.status, 200);
  assert.equal(clearedEn.body.identityName, 'Digital Life');
  assert.equal((await call('/api/overview')).body.identityName, 'Digital Life');

  const clearedZh = await call('/api/config', {
    method: 'PUT',
    body: { raw: { ...withoutIdentity, uiLanguage: 'zh' }, hash: clearedEn.body.hash },
  });
  assert.equal(clearedZh.status, 200);
  assert.equal(clearedZh.body.identityName, '数字生命');
  assert.equal((await call('/api/overview')).body.identityName, '数字生命');

  // Invalid identity payloads are rejected cleanly.
  for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(81) }, { unknown: true }]) {
    const checked = await call('/api/config/check', { method: 'POST', body: { raw: { ...withoutIdentity, identity: bad } } });
    assert.equal(checked.body.valid, false);
    const put = await call('/api/config', { method: 'PUT', body: { raw: { ...withoutIdentity, identity: bad }, hash: clearedZh.body.hash } });
    assert.equal(put.status, 400);
  }
  assert.ok(loadConfig(join(dir, 'config.json')));
}));

test('config API and broken-config prompt preview default allowFiction to true while honoring explicit false', () => page(async (call, dir) => {
  const template = 'Hi {{persona}}\n<!-- current-context -->\nBody.<!-- allow-fiction --> Fiction.<!-- /allow-fiction -->';
  const cfgPath = join(dir, 'config.json');
  const initial = await call('/api/config');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.effective.life.allowFiction, true);

  // Removing life.allowFiction from config.json still resolves effective.life.allowFiction = true.
  const { allowFiction: _removed, ...lifeWithoutAllowFiction } = initial.body.raw.life;
  const savedUnset = await call('/api/config', {
    method: 'PUT',
    body: { raw: { ...initial.body.raw, life: lifeWithoutAllowFiction }, hash: initial.body.hash },
  });
  assert.equal(savedUnset.status, 200);
  assert.equal(savedUnset.body.effective.life.allowFiction, true);
  assert.match((await call('/api/prompt/preview', { method: 'POST', body: { template } })).body.text, /Body\. Fiction\./);

  // Explicit false disables fictional daily life in both effective config and preview.
  const savedFalse = await call('/api/config', {
    method: 'PUT',
    body: { raw: { ...initial.body.raw, life: { ...lifeWithoutAllowFiction, allowFiction: false } }, hash: savedUnset.body.hash },
  });
  assert.equal(savedFalse.status, 200);
  assert.equal(savedFalse.body.effective.life.allowFiction, false);
  assert.doesNotMatch((await call('/api/prompt/preview', { method: 'POST', body: { template } })).body.text, /Fiction\./);

  // When config.json cannot load (e.g., blank model.id), prompt preview falls back to true when omitted and false when explicit false.
  const brokenUnset = { ...initial.body.raw, model: { ...initial.body.raw.model, id: '' }, life: lifeWithoutAllowFiction };
  writeFileSync(cfgPath, JSON.stringify(brokenUnset, null, 2) + '\n');
  assert.match((await call('/api/prompt/preview', { method: 'POST', body: { template } })).body.text, /Body\. Fiction\./);

  const brokenFalse = { ...brokenUnset, life: { ...lifeWithoutAllowFiction, allowFiction: false } };
  writeFileSync(cfgPath, JSON.stringify(brokenFalse, null, 2) + '\n');
  assert.doesNotMatch((await call('/api/prompt/preview', { method: 'POST', body: { template } })).body.text, /Fiction\./);
}));

test('DELETE /api/secrets removes disabled or unused file keys, guards active/env keys, and preserves standalone WEBUI_TOKEN missing status and disabled-feature non-empty secrets', () => page(async (call, dir, port) => {
  const prevDeepseek = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'env-disabled-search-secret-9999';
  try {
    // Seed legacy null keys (as upgraded from v0.1.3) plus an unused saved key alongside active MODEL_API_KEY.
    writeFileSync(join(dir, 'credentials.json'), JSON.stringify({
      version: 1,
      credentials: {
        MODEL_API_KEY: 'sk-active-model-1234',
        LEGACY_NULL_KEY: null,
        UNUSED_SAVED_KEY: 'sk-unused-secret-5678',
      },
      changes: [],
    }, null, 2) + '\n');

    const before = await call('/api/secrets');
    assert.equal(before.status, 200);
    const byName = new Map<string, any>(before.body.entries.map((entry: any) => [entry.name, entry]));

    // Standalone WebUI surfaces WEBUI_TOKEN as missing (neutral not set), not disabled.
    assert.equal(byName.get('WEBUI_TOKEN')?.source, 'missing');
    assert.equal(byName.get('WEBUI_TOKEN')?.set, false);
    assert.deepEqual(byName.get('WEBUI_TOKEN')?.usedBy, ['webui']);

    // Configured non-empty env secret on disabled web-search remains visible (masked) while unset disabled refs stay hidden.
    assert.equal(byName.get('DEEPSEEK_API_KEY')?.source, 'environment');
    assert.equal(byName.get('DEEPSEEK_API_KEY')?.set, true);
    assert.equal(byName.get('DEEPSEEK_API_KEY')?.value, '••••9999');
    assert.deepEqual(byName.get('DEEPSEEK_API_KEY')?.usedBy, []);

    // Active set key in use cannot be directly removed without disabling first.
    const rejectActive = await call('/api/secrets', { method: 'DELETE', body: { name: 'MODEL_API_KEY', revision: before.body.revision } });
    assert.equal(rejectActive.status, 400);

    // Env-managed key cannot be removed.
    const rejectEnv = await call('/api/secrets', { method: 'DELETE', body: { name: 'DEEPSEEK_API_KEY', revision: before.body.revision } });
    assert.equal(rejectEnv.status, 400);

    // Stale revision fails with 409.
    const rejectStale = await call('/api/secrets', { method: 'DELETE', body: { name: 'LEGACY_NULL_KEY', revision: 'stale-rev' } });
    assert.equal(rejectStale.status, 409);

    // Removing a legacy null entry succeeds and removes the row completely.
    const removedNull = await call('/api/secrets', { method: 'DELETE', body: { name: 'LEGACY_NULL_KEY', revision: before.body.revision } });
    assert.equal(removedNull.status, 200);
    assert.equal(removedNull.body.entries.some((e: any) => e.name === 'LEGACY_NULL_KEY'), false);

    // Removing an unused set file key also succeeds.
    const removedUnused = await call('/api/secrets', { method: 'DELETE', body: { name: 'UNUSED_SAVED_KEY', revision: removedNull.body.revision } });
    assert.equal(removedUnused.status, 200);
    assert.equal(removedUnused.body.entries.some((e: any) => e.name === 'UNUSED_SAVED_KEY'), false);

    // Render ModelsPage Credentials tab in Preact+linkedom to verify neutral "not set", warn "disabled", and Remove button.
    const disabledActive = await call('/api/secrets', { method: 'PUT', body: { name: 'MODEL_API_KEY', value: null, revision: removedUnused.body.revision } });
    assert.equal(disabledActive.status, 200);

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
    (globalThis as any).location = { hash: '#/models/credentials', reload() {} };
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
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(predicate(), `Timed out waiting for: ${label}`);
    };

    try {
      const lib = await import('../src/webui/public/lib.js' as any);
      const { ModelsPage } = await import('../src/webui/public/pages/models.js' as any);
      lib.setLang('en');
      const root = document.getElementById('root')!;
      render(lib.html`<${ModelsPage} subtab="credentials" overview=${{ onboarding: { configExists: true } }} />`, root);
      await waitUntil(() => Boolean(root.querySelector('.credential-table')), 'credential table rendered');

      const rows = [...root.querySelectorAll('.credential-table tbody tr')];
      const webuiRow = rows.find((tr: any) => tr.textContent.includes('WEBUI_TOKEN')) as any;
      assert.ok(webuiRow, 'WEBUI_TOKEN row rendered');
      const webuiBadge = webuiRow.querySelector('td:nth-child(3) .badge') as any;
      assert.equal(webuiBadge.textContent.trim(), 'not set');
      assert.equal(webuiBadge.className.includes('warn'), false, 'missing credential must render neutral badge, not warn');
      assert.equal([...webuiRow.querySelectorAll('button')].some((b: any) => b.textContent.trim() === 'Remove'), false);

      const modelRow = rows.find((tr: any) => tr.textContent.includes('MODEL_API_KEY')) as any;
      assert.ok(modelRow, 'MODEL_API_KEY row rendered');
      const modelBadge = modelRow.querySelector('td:nth-child(3) .badge') as any;
      assert.equal(modelBadge.textContent.trim(), 'disabled');
      assert.equal(modelBadge.className.includes('warn'), true, 'disabled file credential keeps warn badge');
      const removeBtn = [...modelRow.querySelectorAll('button')].find((b: any) => b.textContent.trim() === 'Remove') as any;
      assert.ok(removeBtn, 'disabled file credential exposes Remove button');
      removeBtn.click();
      await waitUntil(() => Boolean(document.querySelector('.modal')), 'confirm modal opened');
      const confirmBtn = [...document.querySelectorAll('.modal button')].find((b: any) => b.textContent.trim() === 'Remove') as any;
      assert.ok(confirmBtn);
      confirmBtn.click();
      await waitUntil(() => {
        const updatedRow = [...root.querySelectorAll('.credential-table tbody tr')].find((tr: any) => tr.textContent.includes('MODEL_API_KEY')) as any;
        return updatedRow?.querySelector('td:nth-child(3) .badge')?.textContent?.trim() === 'not set';
      }, 'MODEL_API_KEY reverted to missing/not set after removal from file');
      const onDisk = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8'));
      assert.equal(Object.hasOwn(onDisk.credentials, 'MODEL_API_KEY'), false);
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
  } finally {
    if (prevDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDeepseek;
  }
}));

test('operator policy is private in config, visible in sanitized previews, and subordinate to full templates', () => page(async (call, dir) => {
  const configPath = join(dir, 'config.json');
  const initial = (await call('/api/config')).body;
  const raw = { ...initial.raw, systemPolicyFile: 'policy.md' };
  const files = new OperatorFiles(configPath);
  const policy = 'Policy marker for the resident';
  writeFileSync(join(dir, 'policy.md'), policy);
  const saved = await call('/api/config', { method: 'PUT', body: { raw, hash: initial.hash } });
  assert.equal(saved.status, 200);
  for (const result of [saved, await call('/api/config')]) {
    assert.ok(!JSON.stringify(result.body).includes(policy));
    assert.ok(!Object.hasOwn(result.body.effective, 'systemPolicy'));
  }
  const preview = async () => (await call('/api/prompt/preview', { method: 'POST', body: {} })).body.text;
  const config = loadConfig(configPath);
  const inspected = inspectConfig(config);
  assert.equal(await preview(), systemInstructions(config, inspected.activityPrompts, inspected.deferredTools, inspected.platformNotes));
  const prompt = (await call('/api/prompt')).body;
  assert.equal(prompt.text, policy);
  assert.equal(files.activePromptPath(), join(dir, 'policy.md'));
  assert.deepEqual(changedSince(1, { prompt: files.activePromptPath() }), ['prompt']);
  const template = 'Complete template {{persona}}\n<!-- current-context -->';
  writeFileSync(join(dir, 'policy.md'), policy + ' sk-old-value-1234');
  const next = (await call('/api/prompt')).body;
  assert.equal(next.redacted, true);
  assert.equal((await call('/api/prompt', { method: 'PUT', body: { hash: prompt.hash, policy: 'Stale' } })).status, 409);
  assert.doesNotMatch(JSON.stringify(next) + await preview(), /sk-old-value/);
  assert.equal((await call('/api/prompt', { method: 'PUT', body: { hash: next.hash, policy: 'Replacement' } })).status, 400);
  writeFileSync(join(dir, 'policy.md'), policy);
  writeFileSync(join(dir, 'system-prompt.md'), template);
  writeFileSync(configPath, JSON.stringify({ ...raw, systemPromptFile: 'system-prompt.md' }));
  const full = (await call('/api/prompt')).body;
  assert.equal(full.legacy, true);
  assert.equal(full.text, template);
  assert.equal(files.activePromptPath(), join(dir, 'system-prompt.md'));
  assert.match(await preview(), /^Complete template/);
  assert.ok(!(await preview()).includes(policy));
  assert.equal((await call('/api/prompt', { method: 'PUT', body: { hash: full.hash, policy: 'Ignored' } })).status, 409);
  assert.equal((await call('/api/prompt', { method: 'DELETE', body: { hash: prompt.hash } })).status, 409);
  assert.equal((await call('/api/prompt', { method: 'DELETE' })).status, 409);
  writeFileSync(join(dir, 'policy.md'), policy + ' updated');
  assert.equal((await call('/api/prompt', { method: 'DELETE', body: { hash: full.hash } })).status, 409);
  const fresh = (await call('/api/prompt')).body;
  const reset = await call('/api/prompt', { method: 'DELETE', body: { hash: fresh.hash } });
  assert.equal(reset.body.prompt.text, policy + ' updated');
  assert.equal(reset.body.prompt.legacy, false);
  assert.ok((await preview()).includes(policy + ' updated'));
  assert.equal(readFileSync(join(dir, 'system-prompt.md'), 'utf8'), template);
  assert.equal((await call('/api/prompt', { method: 'PUT', body: { hash: reset.body.prompt.hash, policy: 'New' } })).status, 200);
  assert.equal(readFileSync(join(dir, 'policy.md'), 'utf8'), 'New');
}));

test('policy paths cannot resolve to credentials by path, alias or a concurrent credential path change', () => page(async (call, dir) => {
  const configPath = join(dir, 'config.json');
  const original = (await call('/api/config')).body;
  const alias = join(dir, 'copy.md');
  linkSync(join(dir, 'credentials.json'), alias);
  const paths = ['credentials.json', 'sub/../credentials.json', 'copy.md'];
  if (process.platform !== 'win32') {
    symlinkSync(alias, join(dir, 'link.md'));
    paths.push('link.md');
  }
  for (const systemPolicyFile of paths) {
    const raw = { ...original.raw, systemPolicyFile };
    writeFileSync(configPath, JSON.stringify(raw));
    assert.throws(() => loadConfig(configPath), /credential/i);
    const result = await call('/api/config');
    assert.equal(result.body.effective, null);
    assert.doesNotMatch(JSON.stringify(result.body), /sk-old-value/);
    assert.equal((await call('/api/prompt')).status, 400);
  }
  const raw = { ...original.raw, credentialsFile: 'copy.md' };
  writeFileSync(configPath, JSON.stringify(raw));
  const snap = (await call('/api/config')).body;
  const response = await call('/api/config', { method: 'PUT', body: { hash: snap.hash,
    raw: { ...original.raw, credentialsFile: 'other.json', systemPolicyFile: 'copy.md' } } });
  assert.equal(response.status, 400);
  assert.doesNotMatch(JSON.stringify(response.body), /sk-old-value/);
}));

test('credential rotation cannot turn an old v1 store into policy, persona or template text', () => page(async (call, dir) => {
  const file = join(dir, 'config.json');
  const marker = 'synthetic-retired-key';
  const old = join(dir, 'primary.json');
  const original = { ...JSON.parse(readFileSync(file, 'utf8')), credentialsFile: 'primary.json' };
  writeFileSync(old, JSON.stringify({ version: 1, credentials: { KEY: marker }, changes: [] }));
  writeFileSync(join(dir, 'new.json'), JSON.stringify({ version: 1, credentials: {}, changes: [] }));
  writeFileSync(file, JSON.stringify(original));
  const updated = { ...original, credentialsFile: 'new.json' };
  const rotate = await call('/api/config', { method: 'PUT', body: { raw: updated, hash: (await call('/api/config')).body.hash } });
  assert.equal(rotate.status, 200);
  const rotatedText = readFileSync(file, 'utf8');
  const cfg = loadConfig(file);
  const store = new Store(cfg.database);
  store.close();
  linkSync(old, join(dir, 'alias.md'));
  const aliases = ['primary.json', 'alias.md'];
  if (process.platform !== 'win32') {
    symlinkSync(old, join(dir, 'link.txt'));
    aliases.push('link.txt');
  }
  for (const field of ['systemPolicyFile', 'systemPromptFile', 'personaFile']) {
    for (const alias of aliases) {
      const raw = { ...updated, [field]: alias };
      const save = await call('/api/config', { method: 'PUT', body: { raw, hash: rotate.body.hash } });
      assert.equal(save.status, 400);
      assert.ok(!JSON.stringify(save).includes(marker));
      // A hand edit or restart must not depend on the running page remembering the old credential.
      writeFileSync(file, JSON.stringify(raw));
      assert.throws(() => loadConfig(file), /credential/i);
      const read = await call(field === 'personaFile' ? '/api/persona' : '/api/prompt');
      assert.equal(read.status, 400);
      assert.ok(!JSON.stringify(read).includes(marker));
      const preview = await call('/api/prompt/preview', { method: 'POST', body: {} });
      assert.ok(!JSON.stringify(preview).includes(marker));
      assert.throws(() => createBackup(file, cfg), /credential|symbolic link/i);
      writeFileSync(file, rotatedText);
    }
  }
  for (const text of ['Use the word "credentials" in explanations.', '{"version":1,"topic":"credentials"}']) {
    writeFileSync(join(dir, 'text.md'), text);
    writeFileSync(file, JSON.stringify({ ...updated, systemPolicyFile: 'text.md' }));
    assert.equal(loadConfig(file).systemPolicy, text);
    assert.ok((await call('/api/prompt')).body.text.includes(text));
  }
}));

test('WebUI rejects obsolete forget requests and keeps evidence through weakening, retirement and restoration', () => page(async (call, dir) => {
  const configPath = join(dir, 'config.json');
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const controls: string[] = [];
  const control = await serveControl(cfg.socket, request => {
    if (request.args[0] === 'memory') controls.push(request.args[1]!);
    return handleControl(store, request);
  }, undefined, { configPath, database: cfg.database });
  try {
    const actor = 'local:user:friend', conversation = 'local:desk:group:reading';
    const source = {
      platform: 'local', accountId: 'desk', instance: 'desk', conversation, conversationType: 'group',
      conversationName: 'Book club', actor, actorName: 'Mira', messageId: '42', own: false, addressed: true, attention: 'normal',
    } as const;
    const message = store.receive({ key: 'sample', kind: 'message', at: 5000, source,
      text: 'Saturday at noon. Bearer secret-not-for-display', payload: { unrelated: 'hidden-payload' } }, true)!;
    const privateMessage = store.receive({ key: 'private', kind: 'message', at: 4000,
      source: { ...source, messageId: '44', conversation: 'local:desk:private:friend', conversationType: 'private', conversationName: 'Private' },
      text: 'private text must stay out of preview', payload: {} }, true)!;
    const app = store.receive({ key: 'app', kind: 'app:notes:read', at: 3000, text: 'untrusted app result', payload: {} }, true)!;
    const memory = store.writeMemory({ kind: 'experience', importance: 6, title: 'The next book',
      content: 'full memory body must not enter preview', subjects: [actor], sources: [message.id, privateMessage.id, app.id] }, true);
    const next = store.writeMemory({ kind: 'note', importance: 4, title: 'Schedule sk-old-value-1234', content: 'Book club', sources: [memory.id] }, true);
    const wake = store.schedule('Bring the book', 'commitment', Date.now() + 86400000, [message.id]);
    const pursuit = store.updatePursuit({ title: 'Reading', progress: 'On chapter one', fictional: false }, [message.id], true);
    store.setActivity('Choose a book', [message.id]);
    const before = store.db.prepare('SELECT total_changes() AS changes').get();
    const url = '/api/memory/' + encodeURIComponent(memory.id);
    const detail = (await call(url)).body;
    assert.equal(detail.subjectNames[actor], 'Mira');
    assert.equal(detail.conversationNames[conversation], 'Book club');
    assert.equal(detail.sources.find((row: any) => row.id === message.id).actorRef, actor);
    const results = await call('/api/memories?query=' + encodeURIComponent(memory.id));
    assert.deepEqual(results.body.items.map((row: any) => row.id), [memory.id]);
    assert.equal(detail.recallDetail, 'full');
    const post = (verb: string, body = {}) => call(url + '/' + verb, { method: 'POST', body });
    for (const body of [{}, { yes: true }, { yes: true, deleteDrawings: true, planVersion: 'legacy' }]) {
      const response = await post('forget', body);
      assert.equal(response.status, 404);
      assert.doesNotMatch(JSON.stringify(response.body), /private text|secret-not-for-display|sk-old|hidden-payload|full memory body|untrusted app result/);
    }
    assert.deepEqual(controls, []);
    assert.deepEqual(store.db.prepare('SELECT total_changes() AS changes').get(), before);
    const revision = async () => (await call('/api/overview')).body.memoryRevision;
    const initial = await revision();
    assert.equal((await post('weaken')).status, 200);
    assert.notEqual(await revision(), initial);
    assert.notEqual((await call(url)).body.recallDetail, 'full');
    assert.equal((await post('retire')).status, 200);
    assert.equal((await call(url)).body.memory.active, false);
    assert.deepEqual((await call('/api/memories?query=' + memory.id)).body.items, []);
    const history = (await call('/api/memories?active=inactive&query=' + memory.id)).body;
    assert.ok(history.items[0].retired);
    assert.equal((await post('restore')).status, 200);
    assert.equal((await call(url)).body.memory.active, true);
    assert.deepEqual(controls, ['weaken', 'retire', 'restore']);
    assert.ok(store.event(message.id) && store.event(privateMessage.id) && store.event(app.id));
    assert.ok(store.memory(next.id));
    assert.equal(store.settings().activity, 'Choose a book');
    assert.ok(store.wakes().some(item => item.id === wake.id));
    assert.ok(store.pursuits().some(item => item.id === pursuit.id));
    assert.equal(store.setting('forgetSeq', 0), 0);
    const corrected = await post('correct', { content: 'Updated takeaway' });
    assert.equal(corrected.status, 200);
    const old = (await call(url)).body;
    assert.equal(old.memory.active, false);
    assert.ok(!old.memory.retired);
    assert.equal(old.supersededBy[0].id, corrected.body.id);
    assert.ok((await post('restore')).status >= 400);
    assert.equal(store.memory(corrected.body.id)?.active, true);
    assert.equal(store.memory(memory.id)?.active, false);
  } finally {
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
    store.close();
  }
}));

test('memory management POST dispatches once under a write lock', () => page(async (call, dir) => {
  const configPath = join(dir, 'config.json');
  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const other = new DatabaseSync(cfg.database);
  const root = store.writeMemory({ kind: 'note', title: 'Note', content: 'Protected', importance: 5, sources: [event(store).id] }, true);
  let requests = 0;
  const server = await serveControl(cfg.socket, request => {
    if (request.args[1] === 'retire') requests++;
    return handleControl(store, request);
  }, undefined, { configPath, database: cfg.database });
  const url = '/api/memory/' + encodeURIComponent(root.id) + '/retire';
  try {
    store.db.exec('PRAGMA busy_timeout=10');
    other.exec('BEGIN IMMEDIATE');
    const locked = await call(url, { method: 'POST', body: {} });
    assert.match(locked.body.error, /locked|busy/i);
    assert.equal(requests, 1);
    other.exec('ROLLBACK');
    assert.ok(store.memory(root.id)?.active);
    assert.equal((await call(url, { method: 'POST', body: {} })).status, 200);
    assert.equal(requests, 2);
    assert.ok(store.memory(root.id)?.retired);
  } finally {
    other.close();
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
}));

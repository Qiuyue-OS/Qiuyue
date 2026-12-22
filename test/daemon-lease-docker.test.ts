import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.js';
import { handleControl, serveControl } from '../src/control.js';
import { daemonLeaseHeld, Store } from '../src/store.js';
import { WebUi } from '../src/webui/server.js';

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function installation(t: TestContext) {
  const dir = workspace(t);
  const configPath = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, raw.personaFile), 'Test persona');
  writeFileSync(configPath, JSON.stringify(raw));
  return { configPath, paths: WebUi.paths(configPath) };
}

test('a restarted daemon can reclaim a stale lease even when the container reuses its PID', t => {
  const file = join(workspace(t), 'life.sqlite');
  const store = new Store(file);
  try {
    store.setSetting('daemon', { pid: process.pid, owner: 'previous-container', startedAt: 1 });
    const release = store.acquireDaemon();
    const lease = store.setting<{ pid: number; owner: string; startedAt: number }>('daemon');
    assert.equal(lease.pid, process.pid);
    assert.notEqual(lease.owner, 'previous-container');
    assert.ok(lease.startedAt > 1);
    if (process.platform !== 'win32') assert.equal(statSync(file + '.lease.sqlite').mode & 0o777, 0o600);
    assert.throws(() => store.acquireDaemon(), /already has a daemon/);
    release();
    assert.equal(store.setting('daemon', null), null);
    const next = store.acquireDaemon();
    release();
    assert.notEqual(store.setting('daemon', null), null);
    next();
  } finally { store.close(); }
});

test('failed claims and closing a Store release the file lock without deleting another owner', t => {
  const file = join(workspace(t), 'life.sqlite');
  const store = new Store(file);
  const other = new Store(file);
  try {
    store.db.exec(`CREATE TEMP TRIGGER reject_claim BEFORE INSERT ON settings
      WHEN NEW.key='daemon' BEGIN SELECT RAISE(ABORT, 'cannot save lease'); END`);
    assert.throws(() => store.acquireDaemon(), /cannot save lease/);
    assert.equal(daemonLeaseHeld(file), false);
    const release = other.acquireDaemon();
    const replacement = { pid: process.pid, owner: 'another-owner', startedAt: 1 };
    other.setSetting('daemon', replacement);
    release();
    assert.deepEqual(store.setting('daemon'), replacement);
    other.acquireDaemon();
    assert.equal(daemonLeaseHeld(file), true);
  } finally { other.close(); store.close(); }
  assert.equal(daemonLeaseHeld(file), false);
});

test('a reentrant in-memory lease claim cannot replace the owner during notification', () => {
  const store = new Store(':memory:');
  try {
    let error: unknown;
    const stop = store.subscribe(() => {
      stop();
      try { store.acquireDaemon(); } catch (caught) { error = caught; }
    });
    const release = store.acquireDaemon();
    assert.match(String(error), /already has a daemon/);
    release();
    assert.equal(store.setting('daemon', null), null);
    store.acquireDaemon()();
  } finally { store.close(); }
});

test('a second process cannot claim an active lease across PID namespaces and can take over immediately after SIGKILL', async t => {
  const file = join(workspace(t), 'life.sqlite');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { Store } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
    const store = new Store(process.argv[1]);
    const release = store.acquireDaemon();
    process.on('disconnect', () => { release(); store.close(); });
    process.send(store.setting('daemon'));
  `, file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const [lease] = await Promise.race([once(child, 'message'), exited]);
    assert.equal(lease?.pid, child.pid);
    assert.equal(daemonLeaseHeld(file), true);
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      const row = reader.prepare("SELECT value FROM settings WHERE key='daemon'").get()!;
      assert.deepEqual(JSON.parse(String(row.value)), lease);
    } finally { reader.close(); }
    const contender = new Store(file);
    try {
      assert.throws(() => contender.acquireDaemon(), /already has a daemon/);
      assert.deepEqual(contender.setting('daemon'), lease);
      // The holder's PID may not refer to any process in the contender's namespace.
      const remote = { ...lease, pid: 2147483000 };
      contender.setSetting('daemon', remote);
      assert.throws(() => contender.acquireDaemon(), /already has a daemon/);
      assert.deepEqual(contender.setting('daemon'), remote);
      child.kill('SIGKILL');
      await exited;
      assert.equal(daemonLeaseHeld(file), false);
      const release = contender.acquireDaemon();
      assert.equal(contender.setting<{ pid: number }>('daemon').pid, process.pid);
      release();
      assert.equal(contender.setting('daemon', null), null);
    } finally { contender.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});

test('WebUI uses the control endpoint across PID namespaces and ignores its own PID in a stale lease', async t => {
  const { configPath, paths } = installation(t);
  const store = new Store(paths.database);
  const ui = new WebUi(configPath, 'test-token', paths);
  const server = await ui.listen('127.0.0.1', 0);
  const get = async (page: string) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/${page}`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const overview = () => get('overview') as Promise<{ daemon: { running: boolean; pid?: number; startedAt?: number }; status: { ready: boolean } | null }>;
  const apps = () => get('apps') as Promise<{ daemonRunning: boolean }>;
  try {
    store.setSetting('daemon', { pid: process.pid, owner: 'dead-container', startedAt: 1 });
    const offline = await overview();
    assert.equal(offline.daemon.running, false);
    assert.equal(offline.daemon.pid, undefined);
    assert.equal(offline.status, null);
    assert.equal((await apps()).daemonRunning, false);
    store.setSetting('daemon', { pid: process.ppid, owner: 'recycled-pid', startedAt: 1 });
    assert.equal((await overview()).daemon.running, false);
    assert.equal(existsSync(paths.database + '.lease.sqlite'), false);

    const remote = { pid: 2147483000, owner: 'live-container', startedAt: Date.now() };
    store.setSetting('daemon', remote);
    const socket = await serveControl(paths.socket, request => request.args[0] === 'status'
      ? { pid: remote.pid, ready: false } : handleControl(store, request));
    try {
      const online = await overview();
      assert.equal(online.daemon.running, true);
      assert.equal(online.daemon.pid, remote.pid);
      assert.equal(online.daemon.startedAt, remote.startedAt);
      assert.equal(online.status?.ready, false);
      assert.equal((await apps()).daemonRunning, true);
    } finally {
      socket.closeClients();
      await new Promise<void>(resolve => socket.close(() => resolve()));
    }
    assert.equal((await overview()).daemon.running, false);
    assert.deepEqual(store.setting('daemon'), remote);
  } finally {
    await ui.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test('the Compose healthcheck fails without a socket or a ready daemon and never falls back to SQLite', async t => {
  const { configPath, paths } = installation(t);
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const testCommand = JSON.parse(compose.match(/^\s+test: (\[.*\])$/m)![1]!) as string[];
  assert.deepEqual(testCommand.slice(0, 3), ['CMD', 'node', 'dist/cli.js']);
  const probeArgs = testCommand.slice(3).map(arg => arg === '/data/config.json' ? configPath : arg);
  const probe = () => promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...probeArgs]);
  const store = new Store(paths.database);
  try {
    store.setSetting('activity', 'private activity');
    await assert.rejects(probe(), { code: 1 });
    assert.equal(existsSync(paths.database + '.lease.sqlite'), false);
    let output = '';
    await runCli(['status', '--config', configPath], { log: text => { output = text; } });
    assert.equal(JSON.parse(output).activity, 'private activity');
    let ready: boolean | undefined;
    const socket = await serveControl(paths.socket, request => handleControl(store, request, undefined, undefined,
      ready === undefined ? undefined : { daemonReady: () => ready! }));
    try {
      await assert.rejects(probe(), { code: 1, stderr: /not ready/i });
      ready = false;
      await assert.rejects(probe(), { code: 1, stderr: /not ready/i });
      ready = true;
      const result = await probe();
      assert.deepEqual(JSON.parse(result.stdout), { ready: true });
    } finally {
      socket.closeClients();
      await new Promise<void>(resolve => socket.close(() => resolve()));
    }
  } finally { store.close(); }
});

test('the CLI documents --online and accepts it only for status', async t => {
  const { configPath } = installation(t);
  let help = '';
  await runCli(['--help', '--config', configPath], { log: text => { help = text; } });
  assert.match(help, /status --online/);
  await assert.rejects(runCli(['logs', '--online', '--config', configPath]), /only available for status/);
  await assert.rejects(runCli(['status', 'extra', '--online', '--config', configPath]), /status --online/);
});

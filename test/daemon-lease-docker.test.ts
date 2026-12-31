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
import { createBackup } from '../src/backup.js';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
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

async function restore(configPath: string, backupDir: string, flag: '--dry-run' | '--yes') {
  let output = '';
  await runCli(['restore', backupDir, '--config', configPath, flag], { log: text => { output = text; } });
  return JSON.parse(output);
}

async function startLegacyDaemon(t: TestContext, file: string) {
  new Store(file).close();
  // The PID is invisible here, but the legacy process keeps its WAL connection open.
  const lease = { pid: 2147483000, owner: 'legacy-daemon', startedAt: 1 };
  const child = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0;');
    db.prepare("INSERT INTO settings VALUES ('daemon', ?)").run(process.argv[2]);
    process.on('message', () => {
      db.exec("INSERT OR REPLACE INTO settings VALUES ('legacy-write', random())");
      process.send(JSON.parse(db.prepare("SELECT value FROM settings WHERE key='daemon'").get().value));
    });
    process.on('disconnect', () => db.close());
  `, file, JSON.stringify(lease)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const kill = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  t.after(kill);
  const checkReadWrite = async () => {
    child.send('probe');
    const [current] = await Promise.race([once(child, 'message'), exited]);
    assert.deepEqual(current, lease);
  };
  await checkReadWrite();
  assert.equal(existsSync(file + '.lease.sqlite'), false);
  return { lease, checkReadWrite, kill };
}

test('a legacy WAL daemon with an invisible PID blocks takeover until SIGKILL, then normal readers and writers can connect', async t => {
  const file = join(workspace(t), 'life.sqlite');
  const legacy = await startLegacyDaemon(t, file);
  const store = new Store(file);
  try {
    assert.throws(() => store.acquireDaemon(), /already has a daemon/);
    assert.deepEqual(store.setting('daemon'), legacy.lease);
    assert.equal(daemonLeaseHeld(file), false);
    assert.equal(store.db.isTransaction, false);
    assert.equal(store.db.prepare('PRAGMA locking_mode').get()!.locking_mode, 'normal');
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get()!.timeout, 5000);
    await legacy.checkReadWrite();

    await legacy.kill();
    const release = store.acquireDaemon();
    const lease = store.setting<{ leaseVersion: number; pid: number }>('daemon');
    assert.equal(lease.leaseVersion, 2);
    assert.equal(lease.pid, process.pid);
    await promisify(execFile)(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout=0; INSERT INTO settings SELECT 'writer', value FROM settings WHERE key='daemon'");
      db.close();
    `, file]);
    assert.deepEqual(store.setting('writer'), lease);
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get()!.timeout, 5000);
    release();
  } finally { store.close(); }
});

test('a legacy WAL daemon with an invisible PID blocks both restore modes until SIGKILL', async t => {
  const { configPath, paths } = installation(t);
  const file = paths.database;
  const legacy = await startLegacyDaemon(t, file);
  const { backupDir } = createBackup(configPath, loadConfig(configPath));
  const inode = statSync(file, { bigint: true }).ino;
  for (const flag of ['--dry-run', '--yes'] as const) {
    await assert.rejects(restore(configPath, backupDir, flag), /Stop the daemon \(PID 2147483000\) before restoring a snapshot\./);
    assert.equal(statSync(file, { bigint: true }).ino, inode);
    assert.equal(existsSync(file + '.lease.sqlite'), false);
    assert.equal(existsSync(file + '.restore.lock'), false);
    await legacy.checkReadWrite();
  }

  await legacy.kill();
  const database = readFileSync(file);
  const wal = readFileSync(file + '-wal');
  assert.ok(wal.length > 0);
  assert.equal((await restore(configPath, backupDir, '--dry-run')).dryRun, true);
  assert.deepEqual(readFileSync(file), database);
  assert.deepEqual(readFileSync(file + '-wal'), wal);
  assert.equal(statSync(file, { bigint: true }).ino, inode);
  assert.equal(existsSync(file + '.lease.sqlite'), false);
  assert.equal((await restore(configPath, backupDir, '--yes')).restored, true);
  const restored = new Store(file);
  try { assert.equal(restored.setting('daemon', null), null); }
  finally { restored.close(); }
});

test('an upgrade rechecks the lease under the exclusive lock and leaves a new owner untouched', t => {
  const file = join(workspace(t), 'life.sqlite');
  const store = new Store(file);
  const stale = { leaseVersion: 1, pid: 2147483000, owner: 'stale' };
  const live = { pid: process.pid, owner: 'replacement' };
  const kill = process.kill;
  try {
    store.setSetting('daemon', stale);
    const changes = () => store.db.prepare('SELECT total_changes() AS n').get()!.n;
    const before = changes();
    // Another connection replaces the lease between our PID lookup and BEGIN EXCLUSIVE.
    t.mock.method(process, 'kill', (pid: number, signal?: string | number) => {
      if (pid === stale.pid && signal === 0) {
        const writer = new DatabaseSync(file);
        try { writer.prepare("UPDATE settings SET value=? WHERE key='daemon'").run(JSON.stringify(live)); }
        finally { writer.close(); }
      }
      return kill(pid, signal);
    });
    assert.throws(() => store.acquireDaemon(), /already has a daemon/);
    assert.deepEqual(store.setting('daemon'), live);
    assert.equal(changes(), before);
    assert.equal(daemonLeaseHeld(file), false);
    const writer = new DatabaseSync(file);
    try { writer.exec('BEGIN IMMEDIATE; ROLLBACK;'); }
    finally { writer.close(); }
  } finally { store.close(); }
});

test('a live legacy daemon blocks restore and keeps its unversioned lease until the new daemon can upgrade it', async t => {
  const { configPath, paths } = installation(t);
  const file = paths.database;
  const store = new Store(file);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  const exited = once(child, 'exit');
  try {
    await once(child, 'spawn');
    const legacy = { pid: child.pid, owner: 'legacy-daemon', startedAt: 1 };
    store.setSetting('daemon', legacy);
    const { backupDir } = createBackup(configPath, loadConfig(configPath));
    for (const flag of ['--dry-run', '--yes']) {
      await assert.rejects(runCli(['restore', backupDir, '--config', configPath, flag]), /Stop the daemon/);
    }
    assert.equal(existsSync(file + '.lease.sqlite'), false);

    const contender = new Store(file);
    try {
      assert.throws(() => contender.acquireDaemon(), /already has a daemon/);
    } finally { contender.close(); }
    assert.deepEqual(store.setting('daemon'), legacy);
    assert.equal(daemonLeaseHeld(file), false);

    child.stdin.end();
    await exited;
    const release = store.acquireDaemon();
    const lease = store.setting<{ leaseVersion: number; pid: number; owner: string }>('daemon');
    assert.equal(lease.leaseVersion, 2);
    assert.equal(lease.pid, process.pid);
    assert.notEqual(lease.owner, legacy.owner);
    release();
    assert.equal(store.setting('daemon', null), null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    store.close();
  }
});

test('a restarted daemon can reclaim a stale v2 lease even when the container reuses its PID', t => {
  const file = join(workspace(t), 'life.sqlite');
  const store = new Store(file);
  try {
    store.setSetting('daemon', { leaseVersion: 2, pid: process.pid, owner: 'previous-container', startedAt: 1 });
    const release = store.acquireDaemon();
    const lease = store.setting<{ leaseVersion: number; pid: number; owner: string; startedAt: number }>('daemon');
    assert.equal(lease.leaseVersion, 2);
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
    // A matching PID alone cannot prove an unversioned lease stale.
    assert.throws(() => other.acquireDaemon(), /already has a daemon/);
    assert.deepEqual(store.setting('daemon'), replacement);
    assert.equal(daemonLeaseHeld(file), false);
    other.setSetting('daemon', { ...replacement, leaseVersion: 2 });
    other.acquireDaemon();
    assert.equal(daemonLeaseHeld(file), true);
  } finally { other.close(); store.close(); }
  assert.equal(daemonLeaseHeld(file), false);
});

test('a reentrant in-memory lease claim cannot replace the owner during notification', () => {
  const store = new Store(':memory:');
  try {
    store.setSetting('daemon', { pid: 2147483000, owner: 'stale' });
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

function startDaemon(file: string) {
  return spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { Store } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
    const store = new Store(process.argv[1]);
    const release = store.acquireDaemon();
    process.on('disconnect', () => { release(); store.close(); });
    process.send(store.setting('daemon'));
  `, file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
}

test('a second process cannot claim an active lease across PID namespaces and can take over immediately after SIGKILL', async t => {
  const file = join(workspace(t), 'life.sqlite');
  const child = startDaemon(file);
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

test('restore refuses a locked database with a foreign PID and allows a reused PID after SIGKILL', async t => {
  const { configPath, paths } = installation(t);
  const file = paths.database;
  const child = startDaemon(file);
  const exited = once(child, 'exit');
  try {
    const [lease] = await Promise.race([once(child, 'message'), exited]);
    assert.equal(lease?.pid, child.pid);
    const { backupDir } = createBackup(configPath, loadConfig(configPath));
    const inode = statSync(file, { bigint: true }).ino;
    const store = new Store(file);
    try {
      store.setSetting('daemon', { ...lease, pid: 2147483000 });
      for (const flag of ['--dry-run', '--yes'] as const) {
        await assert.rejects(restore(configPath, backupDir, flag), /Stop the daemon/);
        assert.equal(statSync(file, { bigint: true }).ino, inode);
        assert.equal(daemonLeaseHeld(file), true);
        assert.equal(existsSync(file + '.restore.lock'), false);
      }
      store.setSetting('daemon', { ...lease, pid: process.pid });
    } finally { store.close(); }
    child.kill('SIGKILL');
    await exited;
    assert.equal(daemonLeaseHeld(file), false);
    assert.equal((await restore(configPath, backupDir, '--dry-run')).dryRun, true);
    assert.equal(statSync(file, { bigint: true }).ino, inode);
    assert.equal((await restore(configPath, backupDir, '--yes')).restored, true);
    assert.equal(daemonLeaseHeld(file), false);
    const restored = new Store(file);
    try {
      assert.equal(restored.setting('daemon', null), null);
      restored.acquireDaemon()();
    } finally { restored.close(); }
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
      ? { pid: remote.pid, ready: false } : handleControl(store, request), undefined, { configPath, database: paths.database });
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
      ready === undefined ? undefined : { daemonReady: () => ready! }), undefined, { configPath, database: paths.database });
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

test('the Compose file uses prebuilt GHCR images and binds WebUI inside the container while keeping host loopback-only', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.match(compose, /image:\s*\$\{QIUYUE_IMAGE:-ghcr\.io\/qiuyue-os\/qiuyue:latest\}/);
  assert.match(compose, /command:\s*\["webui",\s*"--config",\s*"\/data\/config\.json",\s*"--host",\s*"0\.0\.0\.0"\]/);
  assert.match(compose, /ports:\s*\["127\.0\.0\.1:8848:8848"\]/);
});

test('the website ships the same first-run files as the repository', () => {
  for (const [source, published] of [
    ['docker-compose.yml', 'docker-compose.yml'],
    ['docs/assets/first-launch.svg', 'assets/first-launch.svg'],
  ] as const) {
    assert.equal(
      readFileSync(new URL(`../website/${published}`, import.meta.url), 'utf8'),
      readFileSync(new URL(`../${source}`, import.meta.url), 'utf8'),
      `Stale ${published}. Run node scripts/sync-website-assets.mjs.`,
    );
  }
});

test('Compose prepares the shared mount before either service and allows WebUI setup without a daemon', async t => {
  const run = promisify(execFile);
  try { await run('docker', ['compose', 'version']); }
  catch { return t.skip('Docker Compose is unavailable'); }

  const cwd = workspace(t);
  writeFileSync(join(cwd, 'docker-compose.yml'), readFileSync(new URL('../website/docker-compose.yml', import.meta.url)));
  const { stdout } = await run('docker', ['compose', 'config', '--format', 'json'], {
    cwd, env: { ...process.env, QIUYUE_LANG: 'zh', COMPOSE_FILE: 'docker-compose.yml' },
  });
  const { services } = JSON.parse(stdout);
  const init = services['qiuyue-init'];
  assert.equal(init.environment.QIUYUE_LANG, 'zh');
  assert.equal(init.network_mode, 'none');
  const initData = init.volumes.find((v: { target: string }) => v.target === '/data');
  assert.ok(initData);
  const key = init.volumes.find((v: { target: string }) => v.target === '/run/qiuyue-vault');
  assert.equal(key.type, 'volume');
  assert.equal(key.source, 'qiuyue-vault');
  assert.ok(!key.read_only);
  assert.match(init.entrypoint.join(' '), /setpriv --reuid=node --regid=node/);
  assert.match(init.entrypoint.join(' '), /dist\/docker-init\.js/);
  for (const name of ['qiuyue-webui', 'qiuyue-daemon']) {
    const service = services[name];
    assert.equal(service.depends_on['qiuyue-init'].condition, 'service_completed_successfully');
    assert.equal(service.image, init.image);
    assert.deepEqual(service.volumes.find((v: { target: string }) => v.target === '/data'), initData);
    assert.deepEqual(service.volumes.find((v: { target: string }) => v.target === key.target), { ...key, read_only: true });
    assert.equal(service.environment.CREDENTIALS_DIRECTORY, key.target);
    assert.equal(service.user, undefined); // Keep the image's unprivileged USER node.
  }
  assert.equal(services['qiuyue-webui'].depends_on['qiuyue-daemon'], undefined);
  writeFileSync(join(cwd, 'docker-compose.vault.yml'), readFileSync(new URL('../docker-compose.vault.yml', import.meta.url)));
  const overlay = await run('docker', ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.vault.yml', 'config', '--format', 'json'], {
    cwd, env: { ...process.env, QIUYUE_VAULT_SECRET_PATH: join(cwd, 'external.key') },
  });
  const external = JSON.parse(overlay.stdout).services;
  for (const name of ['qiuyue-init', 'qiuyue-webui', 'qiuyue-daemon']) {
    assert.equal(external[name].environment.QIUYUE_VAULT_KEY_FILE, '/run/secrets/qiuyue-vault.key');
    assert.equal(external[name].secrets[0].source, 'qiuyue-vault.key');
  }
});

test('the CLI documents --online and accepts it only for status', async t => {
  const { configPath } = installation(t);
  let help = '';
  await runCli(['--help', '--config', configPath], { log: text => { help = text; } });
  assert.match(help, /status \[--online\]/);
  await assert.rejects(runCli(['logs', '--online', '--config', configPath]), /only available for status/);
  await assert.rejects(runCli(['status', 'extra', '--online', '--config', configPath]), /status --online/);
});

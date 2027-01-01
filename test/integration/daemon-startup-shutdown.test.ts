import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { callControl } from '../../src/control.js';
import { ManagedDaemon } from '../../src/webui/daemon.js';
import { WebUi } from '../../src/webui/server.js';
import { deferCleanup } from '../helpers/cleanup.js';

const preload = new URL('../fixtures/pause-daemon-start.mjs', import.meta.url).href;
const stages = ['open', 'before-exclusive', 'after-exclusive', 'committed', 'listening', 'ready'];

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qy-stop-'));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const cfg = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  cfg.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'OFFLINE_TEST' };
  cfg.life.enabled = false;
  cfg.apps = {};
  writeFileSync(configPath, JSON.stringify(cfg));
  writeFileSync(join(dir, cfg.personaFile), 'Test resident');
  writeFileSync(join(dir, cfg.credentialsFile), JSON.stringify({ version: 1, credentials: { OFFLINE_TEST: 'offline' }, changes: [] }));
  const paths = WebUi.paths(configPath);
  mkdirSync(join(dir, 'data'), { recursive: true });
  const lock = paths.database + '.restore.lock';
  const resume = () => writeFileSync(join(dir, 'continue'), '');
  const paused = async () => {
    const file = join(dir, 'paused');
    return t.waitFor(() => JSON.parse(readFileSync(file, 'utf8')) as { pid: number; operation?: string }, { timeout: 12_000 });
  };
  function supervisor(stage?: string, stopTimeoutMs?: number) {
    const daemon = new ManagedDaemon({
      configPath, databasePath: paths.database, socketPath: paths.socket, logPath: paths.log,
      readDaemonPid: () => undefined, stopTimeoutMs,
      execArgv: stage ? ['--import', 'tsx', '--import', preload] : ['--import', 'tsx'],
      spawnEnv: () => ({ env: { ...process.env, PAUSE_AT: stage }, useEnvProxy: false }),
    });
    deferCleanup(t, () => daemon.close());
    return daemon;
  }
  async function stopped(daemon: ManagedDaemon, pid: number) {
    await t.waitFor(() => assert.equal(daemon.state().lastExitCode, 0, JSON.stringify(daemon.state())));
    assert.equal(daemon.state().lastSignal, undefined);
    assert.equal(daemon.state().MainPID, '0');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(paths.socket), false);
    await assert.rejects(callControl(paths.socket, { args: ['status'] }), /ENOENT|ECONNREFUSED/);
  }
  async function restart() {
    const next = supervisor();
    await next.start();
    assert.equal(next.state().ActiveState, 'active');
    const pid = Number(next.state().MainPID);
    await next.close();
    await stopped(next, pid);
  }
  return { dir, configPath, paths, lock, supervisor, paused, resume, stopped, restart };
}

for (const stage of stages) {
  test('desktop shutdown during ' + stage + ' drains the child once and can reopen the same profile', async t => {
    const f = profile(t);
    const daemon = f.supervisor(stage);
    const app = new WebUi(f.configPath, 'test', f.paths, { desktop: true, managed: true, managedDaemon: daemon });
    const server = await app.listen('127.0.0.1', 0);
    const closeWebUi = async () => {
      if (!server.listening) return;
      f.resume();
      await app.closeAsync();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    };
    deferCleanup(t, closeWebUi);
    const started = daemon.start().then(() => 'active', error => String(error));
    let pid: number;
    if (stage === 'ready') {
      assert.equal(await started, 'active');
      pid = Number(daemon.state().MainPID);
    } else {
      const at = await f.paused();
      pid = at.pid;
      assert.equal(at.operation, stage === 'open' ? 'open' : stage === 'listening' ? undefined : 'acquire lease');
      assert.equal(daemon.state().ActiveState, 'activating');
    }

    // Exercise the Windows-compatible path even on POSIX: no SIGTERM is available.
    const signals: unknown[] = [];
    const kill = ChildProcess.prototype.kill;
    t.mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess, signal?: NodeJS.Signals | number) {
      if (this.pid === pid) {
        signals.push(signal);
        if (signal === 'SIGTERM') return false;
      }
      return kill.call(this, signal);
    });
    const close = t.mock.method(daemon, 'close');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const quit = () => fetch('http://127.0.0.1:' + address.port + '/api/desktop/shutdown', {
      method: 'POST', headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, body: '{}',
    });
    const replies = Promise.all([quit(), quit()]);
    await t.waitFor(() => assert.equal(close.mock.callCount(), 2), { timeout: 5000 });
    f.resume();
    for (const reply of await replies) {
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), { stopping: true });
    }
    assert.deepEqual(signals, []);
    if (stage !== 'ready') assert.notEqual(await started, 'active');
    await closeWebUi();
    assert.equal(server.listening, false);
    await f.stopped(daemon, pid);
    // Both sides of BEGIN and COMMIT run inside one synchronous acquireDaemon().
    // Let that operation finish, then stop before creating a control endpoint.
    const last = stage === 'open' ? 'open' : stage === 'listening' || stage === 'ready' ? 'listening' : 'committed';
    assert.deepEqual(readFileSync(join(f.dir, 'stages'), 'utf8').trim().split('\n'), stages.slice(0, stages.indexOf(last) + 1));
    if (stage !== 'ready') assert.doesNotMatch(readFileSync(f.paths.log, 'utf8'), /Digital life started/);
    await f.restart();
  });
}

if (process.platform !== 'win32') {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(signal + ' while holding the short lease lock lets the synchronous claim finish', async t => {
      const f = profile(t);
      const daemon = f.supervisor('after-exclusive');
      deferCleanup(t, f.resume);
      const start = assert.rejects(daemon.start());
      const { pid } = await f.paused();
      assert.equal(daemon.state().MainPID, String(pid));
      process.kill(pid, signal);
      f.resume();
      await start;
      await f.stopped(daemon, pid);
      assert.doesNotMatch(readFileSync(join(f.dir, 'stages'), 'utf8'), /listening/);
      await f.restart();
    });
  }
}

test('stopping during an App start hook disposes it once and never starts the next App', async t => {
  const f = profile(t);
  const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
  for (const id of ['first', 'second']) {
    const dir = join(f.dir, 'apps', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'app.json'), JSON.stringify({ id, apiVersion: 3, name: id, version: '1.0.0' }));
    writeFileSync(join(dir, 'index.mjs'), `
      import { appendFileSync, writeFileSync } from 'node:fs';
      export default { id: '${id}', apiVersion: 3, setup(ctx) {
        ctx.onDispose(() => appendFileSync('hooks', 'stop ${id}\\n'));
        ctx.onStart(() => {
          appendFileSync('hooks', 'start ${id}\\n');
          writeFileSync('paused', JSON.stringify({ pid: process.pid }));
          return new Promise(() => {});
        });
      } };
    `);
    config.apps[id] = { enabled: true };
  }
  writeFileSync(f.configPath, JSON.stringify(config));
  const daemon = f.supervisor();
  const start = assert.rejects(daemon.start(), /stopped during startup/);
  const { pid } = await f.paused();
  await Promise.all([daemon.stop(), daemon.stop(), start]);
  await f.stopped(daemon, pid);
  assert.equal(readFileSync(join(f.dir, 'hooks'), 'utf8'), 'start first\nstop first\n');
  assert.doesNotMatch(readFileSync(f.paths.log, 'utf8'), /Digital life started/);
});

test('an essential App startup failure closes the control endpoint and releases the committed lease', async t => {
  const f = profile(t);
  const dir = join(f.dir, 'apps', 'broken');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.json'), JSON.stringify({ id: 'broken', apiVersion: 3, name: 'Broken', version: '1.0.0' }));
  writeFileSync(join(dir, 'index.mjs'), `
    export default { id: 'broken', apiVersion: 3, setup(ctx) {
      ctx.onStart(() => { throw new Error('failed start hook'); });
    } };
  `);
  const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
  config.apps.broken = { enabled: true, essential: true };
  writeFileSync(f.configPath, JSON.stringify(config));
  const daemon = f.supervisor();
  await assert.rejects(daemon.start(), /failed start hook/);
  assert.equal(daemon.state().lastExitCode, 1);
  assert.equal(existsSync(f.lock), false);
  assert.equal(existsSync(f.paths.socket), false);
  const db = new DatabaseSync(f.paths.database, { readOnly: true });
  try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='daemon'").get(), undefined); }
  finally { db.close(); }
});

test('a competing startup cannot remove a live claim or stop the winner', async t => {
  const f = profile(t);
  const first = f.supervisor('before-exclusive');
  const second = f.supervisor();
  deferCleanup(t, f.resume);
  const start = first.start();
  const { pid } = await f.paused();
  const held = readFileSync(f.lock);
  await assert.rejects(second.start(), /already in progress/);
  await second.close();
  assert.deepEqual(readFileSync(f.lock), held);
  f.resume();
  await start;
  assert.equal(first.state().ActiveState, 'active');
  assert.equal(first.state().MainPID, String(pid));
  await first.close();
  await f.stopped(first, pid);
});

test('an interrupted claim remains blocked after the managed stop deadline forces a kill', async t => {
  const f = profile(t);
  const daemon = f.supervisor('after-exclusive', 500);
  const start = assert.rejects(daemon.start());
  const { pid } = await f.paused();
  const held = readFileSync(f.lock);
  assert.equal(daemon.state().MainPID, String(pid));
  // Keep the synchronous call blocked beyond both the IPC and signal grace periods.
  await daemon.close();
  await start;
  await t.waitFor(() => assert.equal(daemon.state().lastSignal, 'SIGKILL'));
  await assert.rejects(f.supervisor().start(), /already in progress/);
  assert.deepEqual(readFileSync(f.lock), held);
});

for (const operation of ['acquire lease', 'restore', 'unknown']) {
  test('startup leaves an existing ' + operation + ' lock untouched', async t => {
    const f = profile(t);
    const held = operation === 'unknown' ? 'partial' : JSON.stringify({ pid: 2147483000, operation, startedAt: new Date(0).toISOString() }) + '\n';
    writeFileSync(f.lock, held, { flag: 'wx' });
    await assert.rejects(f.supervisor().start(), /already in progress/);
    assert.equal(readFileSync(f.lock, 'utf8'), held);
    assert.equal(existsSync(f.paths.database), false);
  });
}

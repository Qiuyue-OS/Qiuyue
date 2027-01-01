import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { installAppPackage, listAvailableBuiltinPackages } from '../../src/app-pkg.js';
import { isMainModule } from '../../src/cli.js';
import { callControl, handleControl, serveControl } from '../../src/control.js';
import {
  controlEndpoint,
  isNamedPipe,
  publishNewFile,
  replaceFileAtomic,
  resolveNpmInvocation,
  sameConfigPath,
  stripWindowsVerbatimPrefix,
} from '../../src/platform-io.js';
import { Store } from '../../src/store.js';
import { ManagedDaemon, ServiceJobs, type LiveMirror } from '../../src/webui/daemon.js';
import type { LifeReader } from '../../src/webui/reader.js';
import {
  DesktopSettingsStore,
  ReleaseUpdateChecker,
  buildChildProxyEnv,
  compareSemver,
  desktopProxyController,
  resolveEffectiveProxyUrl,
  sanitizeProxyUrlForDisplay,
  validateProxyUrl,
} from '../../src/webui/desktop.js';
import { WebUi } from '../../src/webui/server.js';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('controlEndpoint keeps POSIX paths and deterministically maps Windows paths to Named Pipes', () => {
  const posixPath = '/tmp/qiuyue/data/control.sock';
  assert.equal(controlEndpoint(posixPath, 'linux'), posixPath);
  assert.equal(controlEndpoint(posixPath, 'darwin'), posixPath);
  assert.equal(isNamedPipe(posixPath), false);

  const winPipe = controlEndpoint('C:\\Users\\Demo\\Qiuyue\\data\\control.sock', 'win32');
  assert.equal(isNamedPipe(winPipe), true);
  assert.match(winPipe, /^\\\\\.\\pipe\\qiuyue-control-[0-9a-f]{32}$/);

  const winPipeLower = controlEndpoint('c:\\users\\demo\\qiuyue\\data\\control.sock', 'win32');
  assert.equal(winPipe, winPipeLower);

  const winPipeVerbatim = controlEndpoint('\\\\?\\C:\\Users\\Demo\\Qiuyue\\data\\control.sock', 'win32');
  assert.equal(winPipe, winPipeVerbatim);

  const explicit = '\\\\.\\pipe\\custom-qiuyue';
  assert.equal(controlEndpoint(explicit, 'win32'), explicit);
});

test('stripWindowsVerbatimPrefix, sameConfigPath, and isMainModule handle Windows verbatim paths', () => {
  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\C:\\Users\\Alice\\AppData\\Local\\Qiuyue OS\\runtime\\dist\\cli.js', 'win32'),
    'C:\\Users\\Alice\\AppData\\Local\\Qiuyue OS\\runtime\\dist\\cli.js',
  );
  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\UNC\\fileserver\\share\\qiuyue\\dist\\cli.js', 'win32'),
    '\\\\fileserver\\share\\qiuyue\\dist\\cli.js',
  );
  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\Volume{1234}\\qiuyue\\dist\\cli.js', 'win32'),
    '\\\\?\\Volume{1234}\\qiuyue\\dist\\cli.js',
  );
  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\C:\\Users\\Alice\\cli.js', 'linux'),
    '\\\\?\\C:\\Users\\Alice\\cli.js',
  );

  assert.equal(
    sameConfigPath(
      '\\\\?\\C:\\Users\\Demo\\AppData\\Roaming\\QiuyueOS\\config.json',
      'c:\\users\\demo\\appdata\\roaming\\qiuyueos\\config.json',
      'win32',
    ),
    true,
  );
  assert.equal(
    sameConfigPath(
      '\\\\?\\C:\\Users\\Demo\\a\\config.json',
      'C:\\Users\\Demo\\b\\config.json',
      'win32',
    ),
    false,
  );

  // Node 24 fs.realpathSync on Windows preserves the `\\?\` prefix on verbatim inputs while
  // fileURLToPath(import.meta.url) strips it; isMainModule must still recognize the entry point.
  const identityRealpath = (p: string) => p;
  assert.equal(
    isMainModule(
      'file:///C:/Users/Alice/AppData/Local/Qiuyue%20OS/runtime/dist/cli.js',
      '\\\\?\\C:\\Users\\Alice\\AppData\\Local\\Qiuyue OS\\runtime\\dist\\cli.js',
      'win32',
      identityRealpath,
    ),
    true,
  );
  assert.equal(
    isMainModule(
      'file:///C:/Users/%E7%A7%8B%E6%9C%88/AppData/Local/Qiuyue%20OS/runtime/dist/cli.js',
      '\\\\?\\C:\\Users\\秋月\\AppData\\Local\\Qiuyue OS\\runtime\\dist\\cli.js',
      'win32',
      identityRealpath,
    ),
    true,
  );
  assert.equal(
    isMainModule(
      'file:///C:/Users/Alice/runtime/dist/cli.js',
      'c:\\users\\alice\\runtime\\dist\\cli.js',
      'win32',
      identityRealpath,
    ),
    true,
  );
  assert.equal(
    isMainModule(
      'file://fileserver/share/qiuyue/dist/cli.js',
      '\\\\?\\UNC\\fileserver\\share\\qiuyue\\dist\\cli.js',
      'win32',
      identityRealpath,
    ),
    true,
  );
  // Also tolerate realpathSync throwing EISDIR/EINVAL on verbatim inputs.
  const throwingOnVerbatim = (p: string) => {
    if (p.startsWith('\\\\?\\')) throw new Error('EISDIR');
    return p;
  };
  assert.equal(
    isMainModule(
      'file:///C:/Users/Alice/AppData/Local/Qiuyue%20OS/runtime/dist/cli.js',
      '\\\\?\\C:\\Users\\Alice\\AppData\\Local\\Qiuyue OS\\runtime\\dist\\cli.js',
      'win32',
      throwingOnVerbatim,
    ),
    true,
  );
  assert.equal(
    isMainModule(
      'file:///C:/Users/Alice/runtime/dist/cli.js',
      '\\\\?\\C:\\Users\\Alice\\runtime\\dist\\other.js',
      'win32',
      identityRealpath,
    ),
    false,
  );
  assert.equal(
    isMainModule(
      'file:///opt/qiuyue/dist/cli.js',
      '/opt/Qiuyue/dist/cli.js',
      'linux',
      identityRealpath,
    ),
    false,
  );
  assert.equal(
    isMainModule(
      'file:///opt/qiuyue/dist/cli.js',
      '/opt/qiuyue/dist/cli.js',
      'linux',
      identityRealpath,
    ),
    true,
  );
});

test('publishNewFile and replaceFileAtomic preserve race-safe create semantics across platforms', () => {
  const dir = tempDir('qiuyue-platform-io-');
  try {
    const tmp1 = join(dir, 'a.tmp');
    const dest = join(dir, 'target.txt');
    writeFileSync(tmp1, 'first', 'utf8');
    publishNewFile(tmp1, dest, false);
    assert.equal(readFileSync(dest, 'utf8'), 'first');

    const tmp2 = join(dir, 'b.tmp');
    writeFileSync(tmp2, 'second', 'utf8');
    assert.throws(() => publishNewFile(tmp2, dest, false), (err: NodeJS.ErrnoException) => err.code === 'EEXIST');

    replaceFileAtomic(tmp2, dest);
    assert.equal(readFileSync(dest, 'utf8'), 'second');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveNpmInvocation prefers bundled npm-cli.js beside execPath for shell-free spawning', () => {
  const dir = tempDir('qiuyue-npm-res-');
  try {
    const fakeNode = join(dir, 'node.exe');
    const bundledNpmCli = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(join(dir, 'node_modules', 'npm', 'bin'), { recursive: true });
    writeFileSync(fakeNode, '');
    writeFileSync(bundledNpmCli, 'console.log("ok");\n');

    const resolved = resolveNpmInvocation(fakeNode, 'win32', {});
    assert.equal(resolved.command, fakeNode);
    assert.deepEqual(resolved.prefixArgs, [bundledNpmCli]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control server supports graceful shutdown and exposes daemon readiness with PID', async () => {
  const dir = tempDir('qiuyue-ctrl-shutdown-');
  const dbPath = join(dir, 'life.sqlite');
  const sockPath = join(dir, 'control.sock');
  const store = new Store(dbPath, false);
  let shutdownCalled = false;
  let ready = false;
  const server = await serveControl(sockPath, req =>
    handleControl(store, req, undefined, undefined, {
      configPath: join(dir, 'config-a.json'),
      requestShutdown: () => { shutdownCalled = true; },
      daemonReady: () => ready,
    }),
  );
  try {
    const preStatus = await callControl(sockPath, { args: ['status'] }) as { pid?: number; ready?: boolean; configPath?: string };
    assert.equal(preStatus.pid, process.pid);
    assert.equal(preStatus.ready, false);
    assert.equal(preStatus.configPath, resolve(join(dir, 'config-a.json')));

    ready = true;
    const readyStatus = await callControl(sockPath, { args: ['status'] }) as { pid?: number; ready?: boolean };
    assert.equal(readyStatus.ready, true);

    // Shutdown targeting a different configPath must be refused.
    await assert.rejects(
      () => callControl(sockPath, { args: ['shutdown', join(dir, 'config-b.json')] }),
      /different configuration/i,
    );
    assert.equal(shutdownCalled, false);

    const res = await callControl(sockPath, { args: ['shutdown', join(dir, 'config-a.json')] }) as { stopping?: boolean };
    assert.equal(res.stopping, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shutdownCalled, true);

    assert.throws(
      () => handleControl(store, { args: ['shutdown'] }),
      /requires a running daemon/i,
    );
  } finally {
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DesktopSettingsStore restricts proxy protocols to Node 24 supported schemes, strips management tokens, and redacts credentials', () => {
  const dir = tempDir('qiuyue-desktop-settings-');
  try {
    const store = new DesktopSettingsStore(dir);
    assert.equal(store.read().proxyMode, 'system');
    assert.equal(store.read().openLife, true);
    store.update({ openLife: false });
    assert.equal(new DesktopSettingsStore(dir).read().openLife, false);

    // Reject protocols that crash Node 24 --use-env-proxy as well as query strings
    assert.throws(() => validateProxyUrl('ftp://127.0.0.1:7890'), /Unsupported proxy protocol/);
    assert.throws(() => validateProxyUrl('socks4://127.0.0.1:1080'), /Unsupported proxy protocol/);
    assert.throws(() => validateProxyUrl('socks4a://127.0.0.1:1080'), /Unsupported proxy protocol/);
    assert.throws(() => validateProxyUrl('socks5h://127.0.0.1:1080'), /Unsupported proxy protocol/);
    assert.throws(() => validateProxyUrl('http://127.0.0.1:7890?secret=1'), /query parameters/);
    assert.throws(() => store.update({ manualProxyUrl: 'http://127.0.0.1:7890/path' }), /include a path/);
    assert.throws(() => store.update({ manualProxyUrl: 'http://user:%zz@localhost:7890' }), /percent encoding/);
    assert.throws(() => store.update({ proxyMode: 'manual', manualProxyUrl: '' }), /requires a proxy URL/);

    const updated = store.update({ proxyMode: 'manual', manualProxyUrl: 'http://alice:super-secret@127.0.0.1:7890/' });
    assert.equal(updated.manualProxyUrl, 'http://alice:super-secret@127.0.0.1:7890');
    assert.equal(resolveEffectiveProxyUrl(updated, 'http://10.0.0.1:8080'), 'http://alice:super-secret@127.0.0.1:7890');

    const redacted = sanitizeProxyUrlForDisplay(updated.manualProxyUrl);
    assert.equal(redacted.display, 'http://127.0.0.1:7890');
    assert.equal(redacted.hasCredentials, true);

    // Updating non-credential fields with sanitized URL preserves stored credentials
    const preserved = store.update({
      proxyMode: 'manual',
      manualProxyUrl: 'http://127.0.0.1:7890',
      autoStartDaemon: false,
      preserveCredentials: true,
    });
    assert.equal(preserved.manualProxyUrl, 'http://alice:super-secret@127.0.0.1:7890');

    // Management shell tokens must never leak into child daemon environment
    const { env, useEnvProxy } = buildChildProxyEnv(
      {
        PATH: '/usr/bin',
        WEBUI_TOKEN: 'leaked-token',
        QIUYUE_DESKTOP_SESSION_TOKEN: 'leaked-desktop-token',
        CUSTOM_WEBUI_SECRET: 'leaked-custom-token',
      },
      'socks5://127.0.0.1:1080',
      ['CUSTOM_WEBUI_SECRET'],
    );
    assert.equal(useEnvProxy, true);
    assert.equal(env.HTTPS_PROXY, 'socks5://127.0.0.1:1080');
    assert.equal(env.WEBUI_TOKEN, undefined);
    assert.equal(env.QIUYUE_DESKTOP_SESSION_TOKEN, undefined);
    assert.equal(env.CUSTOM_WEBUI_SECRET, undefined);
    assert.match(env.NO_PROXY ?? '', /127\.0\.0\.1/);
    assert.match(env.NO_PROXY ?? '', /localhost/);

    const direct = buildChildProxyEnv(env, null);
    assert.equal(direct.useEnvProxy, false);
    assert.equal(direct.env.HTTPS_PROXY, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compareSemver and ReleaseUpdateChecker handle prereleases and offline errors cleanly', async () => {
  assert.ok(compareSemver('0.1.0', '0.1.0-rc.1') > 0);
  assert.ok(compareSemver('0.2.0', '0.1.9') > 0);
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0);
  assert.ok(compareSemver('0.1.0-rc.2', '0.1.0-rc.10') < 0);

  let calls = 0;
  const checker = new ReleaseUpdateChecker('0.1.0-rc.1', async () => {
    calls++;
    return Response.json({
      tag_name: 'v0.1.0',
      name: 'Qiuyue OS v0.1.0',
      html_url: 'https://github.com/Qiuyue-OS/Qiuyue/releases/tag/v0.1.0',
      published_at: '2026-12-21T00:00:00Z',
      body: 'Desktop installer release',
    });
  });

  const first = await checker.check();
  assert.equal(first.updateAvailable, true);
  assert.equal(first.latestVersion, '0.1.0');
  assert.equal(calls, 1);

  const second = await checker.check();
  assert.equal(second.latestVersion, '0.1.0');
  assert.equal(calls, 1);

  await checker.check(true);
  assert.equal(calls, 2);

  const offline = new ReleaseUpdateChecker('0.1.0', async () => {
    throw new Error('network down');
  });
  const offlineRes = await offline.check();
  assert.equal(offlineRes.updateAvailable, false);
  assert.match(offlineRes.error ?? '', /network down/);
});

test('installAppPackage enforces expectedId on bundled apps and blocks source builds when allowSourceBuild=false (ADR-0020)', async () => {
  const dir = tempDir('qiuyue-bundled-apps-');
  try {
    const fakeRoot = join(dir, 'runtime');
    const prebuiltDir = join(fakeRoot, 'bundled-apps', 'demo-offline');
    const mismatchedDir = join(fakeRoot, 'bundled-apps', 'spoofed-id');
    const sourceOnlyDir = join(fakeRoot, 'packages', 'ts-only');
    const appsDir = join(dir, 'user-apps');
    mkdirSync(prebuiltDir, { recursive: true });
    mkdirSync(mismatchedDir, { recursive: true });
    mkdirSync(sourceOnlyDir, { recursive: true });

    writeFileSync(join(prebuiltDir, 'app.json'), JSON.stringify({
      id: 'demo-offline',
      apiVersion: 3,
      name: 'Demo Offline App',
      version: '1.0.0',
      category: 'utility',
      traits: { multiInstance: false, reload: 'hot' },
    }, null, 2));
    writeFileSync(join(prebuiltDir, 'index.mjs'), 'export default { setup() {} };\n');

    writeFileSync(join(mismatchedDir, 'app.json'), JSON.stringify({
      id: 'different-app',
      apiVersion: 3,
      name: 'Different',
      version: '1.0.0',
      category: 'utility',
    }, null, 2));
    writeFileSync(join(mismatchedDir, 'index.mjs'), 'export default { setup() {} };\n');

    writeFileSync(join(sourceOnlyDir, 'app.json'), JSON.stringify({
      id: 'ts-only',
      apiVersion: 3,
      name: 'TS Only',
      version: '1.0.0',
      category: 'utility',
    }, null, 2));
    writeFileSync(join(sourceOnlyDir, 'index.ts'), 'export default { setup() {} };\n');

    const available = listAvailableBuiltinPackages(fakeRoot);
    assert.ok(available.some(item => item.id === 'demo-offline'));

    const installed = await installAppPackage('demo-offline', { repoRoot: fakeRoot, appsDir, allowSourceBuild: false });
    assert.equal(installed.id, 'demo-offline');
    assert.equal(installed.bundledFromTypeScript, false);
    assert.equal(existsSync(join(appsDir, 'demo-offline', 'index.mjs')), true);

    // Mismatched manifest ID inside bundled-apps/<id> must be rejected before writing anything.
    await assert.rejects(
      () => installAppPackage('spoofed-id', { repoRoot: fakeRoot, appsDir, allowSourceBuild: false }),
      /expected app ID "spoofed-id"/,
    );
    assert.equal(existsSync(join(appsDir, 'different-app')), false);

    // Source-only package must be refused when allowSourceBuild is false.
    await assert.rejects(
      () => installAppPackage('ts-only', { repoRoot: fakeRoot, appsDir, allowSourceBuild: false }),
      /Pre-built package "ts-only" is not available offline/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedDaemon enforces readiness, never kills unowned lease PIDs, handles log errors, and blocks respawn on close', async () => {
  const dir = tempDir('qiuyue-managed-daemon-');
  const sockPath = join(dir, 'control.sock');
  const logPath = join(dir, 'runtime.log');
  const configPath = join(dir, 'config.json');
  const fakeCli = join(dir, 'fake-cli.mjs');
  writeFileSync(configPath, '{}');
  writeFileSync(fakeCli, `
    import { createServer, getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
    const sock = ${JSON.stringify(controlEndpoint(sockPath))};
    console.log('attempt timeout', getDefaultAutoSelectFamilyAttemptTimeout());
    const server = createServer(socket => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buf += chunk;
        if (!buf.includes('\\n')) return;
        const req = JSON.parse(buf.split('\\n')[0]);
        if (req.args[0] === 'status') {
          socket.end(JSON.stringify({ ok: true, result: { paused: false, pid: process.pid, ready: true, configPath: ${JSON.stringify(resolve(configPath))} } }) + '\\n');
        } else if (req.args[0] === 'shutdown') {
          if (req.args[1] && req.args[1] !== ${JSON.stringify(resolve(configPath))}) {
            socket.end(JSON.stringify({ ok: false, error: 'different configuration' }) + '\\n');
            return;
          }
          socket.end(JSON.stringify({ ok: true, result: { stopping: true } }) + '\\n');
          setTimeout(() => server.close(() => process.exit(0)), 120);
        }
      });
    });
    server.listen(sock, () => console.log('fake daemon listening'));
  `);

  // 1. Unowned external PID in lease must NEVER receive SIGTERM/SIGKILL when socket is absent.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const unownedDaemon = new ManagedDaemon({
    configPath,
    socketPath: join(dir, 'absent.sock'),
    logPath,
    readDaemonPid: () => bystander.pid,
    cliEntry: fakeCli,
    execArgv: [],
  });
  try {
    await unownedDaemon.stop();
    assert.equal(bystander.exitCode, null, 'Bystander process must not be killed by ManagedDaemon.stop()');
  } finally {
    bystander.kill('SIGKILL');
    await unownedDaemon.close();
  }

  // 2. Unresponsive child that never opens control socket must fail startup (never falsely report active).
  const silentCli = join(dir, 'silent-cli.mjs');
  writeFileSync(silentCli, 'setInterval(() => {}, 1000);\n');
  const silentDaemon = new ManagedDaemon({
    configPath,
    socketPath: join(dir, 'silent.sock'),
    logPath: join(dir, 'bad-log-dir'), // directory path triggers EISDIR on WriteStream; must not crash WebUI!
    readDaemonPid: () => undefined,
    cliEntry: silentCli,
    execArgv: [],
    startupTimeoutMs: 500,
    stopTimeoutMs: 1000,
  });
  mkdirSync(join(dir, 'bad-log-dir'), { recursive: true });
  try {
    await assert.rejects(() => silentDaemon.start(), /startup timeout/i);
    assert.equal(silentDaemon.state().ActiveState, 'failed');
  } finally {
    await silentDaemon.close();
  }

  // 3. Normal start + serialized close during restart must NOT leave a respawned daemon behind.
  const daemon = new ManagedDaemon({
    configPath,
    socketPath: sockPath,
    logPath,
    readDaemonPid: () => undefined,
    cliEntry: fakeCli,
    execArgv: ['--network-family-autoselection-attempt-timeout=2200'],
    startupTimeoutMs: 5000,
    stopTimeoutMs: 5000,
  });

  try {
    assert.equal(daemon.state().ActiveState, 'inactive');
    await daemon.command('start');
    assert.equal(daemon.state().ActiveState, 'active');
    assert.match(readFileSync(logPath, 'utf8'), /fake daemon listening/);
    assert.match(readFileSync(logPath, 'utf8'), /attempt timeout 2200/);

    const mirror = { status: undefined } as unknown as LiveMirror;
    const reader = { activity: () => ({}) } as unknown as LifeReader;
    const jobs = new ServiceJobs(mirror, reader, 10);
    try {
      const first = daemon.state().MainPID;
      assert.equal(daemon.restartForProxy(jobs), true);
      assert.deepEqual(jobs.job?.waitingFor, ['unknown']);
      mirror.status = { busy: { stage: 'thinking', since: 0 } } as LiveMirror['status'];
      await new Promise(done => setTimeout(done, 40));
      assert.deepEqual(jobs.job?.waitingFor, ['thinking']);
      assert.equal(daemon.state().MainPID, first);
      assert.equal(daemon.restartForProxy(jobs), false, 'preserve an existing job');
      mirror.status = {} as LiveMirror['status'];
      for (let i = 0; i < 200 && jobs.job?.state !== 'done'; i++) {
        await new Promise(done => setTimeout(done, 30));
      }
      assert.equal(jobs.job?.state, 'done');
      assert.equal(daemon.state().ActiveState, 'active');
      assert.notEqual(daemon.state().MainPID, first);
      mirror.status = undefined;
      const stop = jobs.start('managed', 'stop', 'require-live');
      assert.equal(daemon.restartForProxy(jobs), false);
      assert.equal(jobs.job, stop);
      jobs.cancel();
    } finally { jobs.close(); }

    const restartPromise = daemon.command('restart');
    await new Promise(resolve => setTimeout(resolve, 40));
    await daemon.close();
    await restartPromise.catch(() => {});
    assert.equal(daemon.state().ActiveState, 'inactive');
    assert.equal(daemon.state().MainPID, '0');
    assert.equal(daemon.restartForProxy(jobs), false, 'a settings change never starts a stopped child');
  } finally {
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedDaemon rejects shared-socket conflicts and unready pre-existing daemons without stopping another instance', async () => {
  const dir = tempDir('qiuyue-socket-conflict-');
  const sockPath = join(dir, 'shared.sock');
  const configA = join(dir, 'life-a', 'config.json');
  const configB = join(dir, 'life-b', 'config.json');
  mkdirSync(join(dir, 'life-a'), { recursive: true });
  mkdirSync(join(dir, 'life-b'), { recursive: true });
  writeFileSync(configA, '{}');
  writeFileSync(configB, '{}');

  const storeA = new Store(join(dir, 'life-a', 'life.sqlite'), false);
  let readyA = false;
  let shutdownA = false;
  const serverA = await serveControl(sockPath, req =>
    handleControl(storeA, req, undefined, undefined, {
      configPath: configA,
      daemonReady: () => readyA,
      requestShutdown: () => { shutdownA = true; },
    }),
  );

  const daemonA = new ManagedDaemon({
    configPath: configA,
    socketPath: sockPath,
    logPath: join(dir, 'life-a', 'runtime.log'),
    readDaemonPid: () => process.pid,
  });
  const daemonB = new ManagedDaemon({
    configPath: configB,
    socketPath: sockPath,
    logPath: join(dir, 'life-b', 'runtime.log'),
    readDaemonPid: () => undefined,
  });

  try {
    // 1. Existing daemon for config A is still booting (ready: false) -> start() must NOT report active.
    await assert.rejects(() => daemonA.start(), /not ready yet/i);
    assert.equal(daemonA.state().ActiveState, 'failed');

    // 2. Once A is ready, A attaches cleanly; B sharing the same socket must fail start() and refuse stop().
    readyA = true;
    await daemonA.start();
    assert.equal(daemonA.state().ActiveState, 'active');
    assert.equal(daemonA.restartForProxy(new ServiceJobs({} as LiveMirror, {} as LifeReader)), false,
      'proxy changes must not restart a daemon owned by another process');

    await assert.rejects(() => daemonB.start(), /already serving this control socket/i);
    assert.equal(daemonB.state().ActiveState, 'failed');

    await assert.rejects(() => daemonB.stop(), /belongs to another configuration/i);
    assert.equal(shutdownA, false, 'Instance B must never shut down instance A on a shared socket');
  } finally {
    await daemonB.close().catch(() => {});
    await daemonA.close().catch(() => {});
    serverA.closeClients();
    await new Promise<void>(resolveClose => serverA.close(() => resolveClose()));
    storeA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/onboarding/model prevents partial writes on config 409, schema 400, and credential 409', async () => {
  const dir = tempDir('qiuyue-onboarding-atomic-');
  const configPath = join(dir, 'config.json');
  const personaPath = join(dir, 'persona.md');
  writeFileSync(personaPath, 'Test persona\n');
  const example = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  example.personaFile = 'persona.md';
  example.model = {
    provider: 'custom-vision',
    id: 'qwen-vl-max',
    api: 'openai-completions',
    baseUrl: 'https://endpoint-a.example/v1',
    input: ['text', 'image'],
    contextWindow: 128000,
    maxTokens: 8192,
    apiKeyEnv: 'CUSTOM_VISION_API_KEY',
  };
  writeFileSync(configPath, JSON.stringify(example, null, 2) + '\n');

  const token = 'test-atomic-token';
  const app = new WebUi(configPath, token, WebUi.paths(configPath), { desktop: true, managed: true });
  const server = await app.listen('127.0.0.1', 0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  try {
    // Seed initial secret for endpoint A
    const initSecrets = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    const seedRes = await fetch(`${base}/api/secrets`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ name: 'CUSTOM_VISION_API_KEY', value: 'key-for-endpoint-a', revision: initSecrets.revision }),
    });
    assert.equal(seedRes.status, 200);
    const credPath = join(dir, 'credentials.json');
    const credsBefore = readFileSync(credPath, 'utf8');

    const cfgSnap = await (await fetch(`${base}/api/config`, { headers })).json() as any;
    const secSnap = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;

    // 1. Invalid model schema (400: built-in model carrying custom-only reasoning) must leave credentials.json untouched.
    const badSchemaRes = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'CUSTOM_VISION_API_KEY', reasoning: false },
        hash: cfgSnap.hash,
        apiKey: 'key-for-endpoint-b',
        secretRevision: secSnap.revision,
      }),
    });
    assert.equal(badSchemaRes.status, 400);
    assert.equal(readFileSync(credPath, 'utf8'), credsBefore);

    // 2. Stale config hash (409) must leave BOTH config.json and credentials.json untouched.
    const cfgBefore409 = readFileSync(configPath, 'utf8');
    const staleHashRes = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, baseUrl: 'https://endpoint-b.example/v1' },
        hash: 'stale-hash-from-another-session',
        apiKey: 'key-for-endpoint-b',
        secretRevision: secSnap.revision,
      }),
    });
    assert.equal(staleHashRes.status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBefore409);
    assert.equal(readFileSync(credPath, 'utf8'), credsBefore);

    // 3. Stale credential revision (409) must leave BOTH config.json and credentials.json untouched.
    const staleRevRes = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, baseUrl: 'https://endpoint-b.example/v1' },
        hash: cfgSnap.hash,
        apiKey: 'key-for-endpoint-b',
        secretRevision: 'stale-revision',
      }),
    });
    assert.equal(staleRevRes.status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBefore409);
    assert.equal(readFileSync(credPath, 'utf8'), credsBefore);

    // 4. Missing hash or missing secretRevision must be rejected without touching disk.
    const noHashRes = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, id: 'changed-without-hash' },
        secretRevision: secSnap.revision,
      }),
    });
    assert.equal(noHashRes.status, 400);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBefore409);

    // 5. Valid save updates both files together and returns the fresh config hash + secrets.
    const okRes = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, baseUrl: 'https://endpoint-b.example/v1' },
        hash: cfgSnap.hash,
        apiKey: 'key-for-endpoint-b',
        secretRevision: secSnap.revision,
      }),
    });
    assert.equal(okRes.status, 200);
    const saved = await okRes.json() as any;
    assert.equal(saved.config.raw.model.baseUrl, 'https://endpoint-b.example/v1');
    assert.ok(saved.config.hash && saved.config.hash !== cfgSnap.hash);
    assert.match(readFileSync(credPath, 'utf8'), /key-for-endpoint-b/);

    // 6. Blank-key reuse when another session disables the key must reject (409 on stale rev, 400 on fresh rev) without editing config.json.
    const cfgBeforeBlank = readFileSync(configPath, 'utf8');
    const disableRes = await fetch(`${base}/api/secrets`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ name: 'CUSTOM_VISION_API_KEY', value: null, revision: saved.secrets.revision }),
    });
    assert.equal(disableRes.status, 200);
    const disabledSecrets = await disableRes.json() as any;

    const blankStaleRev = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...saved.config.raw.model, id: 'new-model-id' },
        hash: saved.config.hash,
        secretRevision: saved.secrets.revision,
      }),
    });
    assert.equal(blankStaleRev.status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBeforeBlank);

    const blankDisabledKey = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...saved.config.raw.model, id: 'new-model-id' },
        hash: saved.config.hash,
        secretRevision: disabledSecrets.revision,
      }),
    });
    assert.equal(blankDisabledKey.status, 400);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBeforeBlank);

    // 7. Blank-key reuse when credentials.json is corrupt must fail BEFORE mutating config.json.
    writeFileSync(credPath, '{ broken json', 'utf8');
    const blankCorruptCreds = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...saved.config.raw.model, id: 'corrupt-creds-id' },
        hash: saved.config.hash,
        secretRevision: disabledSecrets.revision,
      }),
    });
    assert.ok(blankCorruptCreds.status >= 400);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBeforeBlank);
  } finally {
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/test/model and /api/onboarding/model block stale tabs and mismatched apiKeyEnv from sending keys to the wrong custom endpoint', async () => {
  const dir = tempDir('qiuyue-r02-isolation-');
  const configPath = join(dir, 'config.json');
  writeFileSync(join(dir, 'persona.md'), 'Test persona\n');

  let endpointAHits = 0;
  const endpointAServer = createHttpServer((_req, res) => {
    endpointAHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise<void>(resolveListen => endpointAServer.listen(0, '127.0.0.1', () => resolveListen()));
  const endpointAPort = (endpointAServer.address() as { port: number }).port;
  const endpointAUrl = `http://127.0.0.1:${endpointAPort}/v1`;

  const example = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  example.personaFile = 'persona.md';
  example.model = {
    provider: 'custom-vision',
    id: 'vision-a',
    api: 'openai-completions',
    baseUrl: endpointAUrl,
    input: ['text', 'image'],
    contextWindow: 128000,
    maxTokens: 8192,
    apiKeyEnv: 'CUSTOM_VISION_API_KEY',
  };
  writeFileSync(configPath, JSON.stringify(example, null, 2) + '\n');

  const token = 'test-r02-token';
  const app = new WebUi(configPath, token, WebUi.paths(configPath), { desktop: true, managed: true });
  const server = await app.listen('127.0.0.1', 0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  try {
    // Verify /api/catalog dynamically exposes turnkey pi-ai vision providers with discovered env vars.
    const cat = await (await fetch(`${base}/api/catalog`, { headers })).json() as any;
    assert.ok(Array.isArray(cat.visionProviders) && cat.visionProviders.length >= 20);
    const deepseek = cat.visionProviders.find((p: any) => p.id === 'deepseek');
    assert.equal(deepseek?.apiKeyEnv, 'DEEPSEEK_API_KEY');
    assert.equal(deepseek?.directCn, true);
    const zai = cat.visionProviders.find((p: any) => p.id === 'zai-coding-cn');
    assert.equal(zai?.apiKeyEnv, 'ZAI_CODING_CN_API_KEY');
    const opencode = cat.visionProviders.find((p: any) => p.id === 'opencode');
    assert.equal(opencode?.apiKeyEnv, 'OPENCODE_API_KEY');
    assert.equal(cat.visionProviders.some((p: any) => p.id === 'azure' || p.id === 'google-vertex'), false);

    // Seed key for endpoint A
    const initSec = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    await fetch(`${base}/api/secrets`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ name: 'CUSTOM_VISION_API_KEY', value: 'key-for-a', revision: initSec.revision }),
    });
    // Tab 1 captures snapshot on Endpoint A
    const tab1Cfg = await (await fetch(`${base}/api/config`, { headers })).json() as any;
    const tab1Sec = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;

    // Tab 2 switches to Endpoint B with B's key and saves
    const tab2Save = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, baseUrl: 'https://endpoint-b.example/v1' },
        hash: tab1Cfg.hash,
        apiKey: 'key-for-b',
        secretRevision: tab1Sec.revision,
      }),
    });
    assert.equal(tab2Save.status, 200);

    // 1. Stale Tab 1 clicks Test connection for Endpoint A with blank key -> MUST get 409 and send 0 requests to A.
    const staleTest = await fetch(`${base}/api/test/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: example.model,
        requireVision: true,
        configHash: tab1Cfg.hash,
        secretRevision: tab1Sec.revision,
      }),
    });
    assert.equal(staleTest.status, 409);
    assert.equal(endpointAHits, 0, 'Endpoint A must receive ZERO requests from stale Tab 1');

    // 2. Imported config using OTHER_CUSTOM_KEY for Endpoint A while CUSTOM_VISION_API_KEY holds B's key:
    //    blank-key test and blank-key save targeting CUSTOM_VISION_API_KEY must BOTH fail with 409 and send 0 requests to A.
    const importedRaw = {
      ...example,
      model: { ...example.model, baseUrl: endpointAUrl, apiKeyEnv: 'OTHER_CUSTOM_KEY' },
    };
    writeFileSync(configPath, JSON.stringify(importedRaw, null, 2) + '\n');
    const freshCfg = await (await fetch(`${base}/api/config`, { headers })).json() as any;
    const freshSec = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    const cfgBeforeMismatch = readFileSync(configPath, 'utf8');

    const mismatchTest = await fetch(`${base}/api/test/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, baseUrl: endpointAUrl, apiKeyEnv: 'CUSTOM_VISION_API_KEY' },
        requireVision: true,
        configHash: freshCfg.hash,
        secretRevision: freshSec.revision,
      }),
    });
    assert.equal(mismatchTest.status, 409);
    assert.equal(endpointAHits, 0, 'Endpoint A must receive ZERO requests when apiKeyEnv mismatches saved config');

    const mismatchModels = await fetch(`${base}/api/providers/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: {
          id: 'wizard-custom',
          name: 'custom-vision',
          api: 'openai-completions',
          baseUrl: endpointAUrl,
          apiKeyEnv: 'CUSTOM_VISION_API_KEY',
        },
        providerId: 'custom-vision',
        configHash: freshCfg.hash,
        secretRevision: freshSec.revision,
      }),
    });
    assert.equal(mismatchModels.status, 409);
    assert.equal(endpointAHits, 0, 'Endpoint A must receive ZERO /models requests when apiKeyEnv mismatches saved config');

    const mismatchSave = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { ...example.model, baseUrl: endpointAUrl, apiKeyEnv: 'CUSTOM_VISION_API_KEY' },
        hash: freshCfg.hash,
        secretRevision: freshSec.revision,
      }),
    });
    assert.equal(mismatchSave.status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBeforeMismatch);

    // 3. Built-in catalog model (no `api` field) with gateway baseUrl override:
    //    stripping baseUrl (switching to official OpenAI domain) while reusing the gateway key MUST return 409
    //    without touching disk or sending requests, whereas keeping the same gateway baseUrl + apiKeyEnv succeeds.
    const gatewaySeedSec = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    await fetch(`${base}/api/secrets`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ name: 'TEST_GATEWAY_OPENAI_KEY', value: 'gateway-only-openai-key', revision: gatewaySeedSec.revision }),
    });
    const builtinGatewayRaw = {
      ...example,
      model: {
        provider: 'openai',
        id: 'gpt-4',
        baseUrl: endpointAUrl,
        apiKeyEnv: 'TEST_GATEWAY_OPENAI_KEY',
      },
    };
    writeFileSync(configPath, JSON.stringify(builtinGatewayRaw, null, 2) + '\n');
    const gwCfg = await (await fetch(`${base}/api/config`, { headers })).json() as any;
    const gwSec = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    const cfgBeforeGw = readFileSync(configPath, 'utf8');

    const strippedOfficialTest = await fetch(`${base}/api/test/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'TEST_GATEWAY_OPENAI_KEY' },
        requireVision: true,
        configHash: gwCfg.hash,
        secretRevision: gwSec.revision,
      }),
    });
    assert.equal(strippedOfficialTest.status, 409);

    const strippedOfficialSave = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'TEST_GATEWAY_OPENAI_KEY' },
        hash: gwCfg.hash,
        secretRevision: gwSec.revision,
      }),
    });
    assert.equal(strippedOfficialSave.status, 409);
    assert.equal(readFileSync(configPath, 'utf8'), cfgBeforeGw);

    const preservedGwSave = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'openai', id: 'gpt-4.1-mini', baseUrl: endpointAUrl, apiKeyEnv: 'TEST_GATEWAY_OPENAI_KEY' },
        hash: gwCfg.hash,
        secretRevision: gwSec.revision,
      }),
    });
    assert.equal(preservedGwSave.status, 200);
    const savedGw = await preservedGwSave.json() as any;
    assert.equal(savedGw.config.raw.model.id, 'gpt-4.1-mini');
    assert.equal(savedGw.config.raw.model.baseUrl, endpointAUrl);
    assert.equal(savedGw.config.raw.model.apiKeyEnv, 'TEST_GATEWAY_OPENAI_KEY');

    // 4. Switching away to Google (saving), then returning to official OpenAI with blank key MUST return 409
    //    because TEST_GATEWAY_OPENAI_KEY was bound to gateway A, not official OpenAI.
    const switchToGoogle = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'google', id: 'gemini-2.5-flash', apiKeyEnv: 'TEST_GOOGLE_KEY' },
        hash: savedGw.config.hash,
        apiKey: 'google-test-key',
        secretRevision: savedGw.secrets.revision,
      }),
    });
    assert.equal(switchToGoogle.status, 200, await switchToGoogle.clone().text());
    const googleSaved = await switchToGoogle.json() as any;

    const roundtripOfficialTest = await fetch(`${base}/api/test/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'TEST_GATEWAY_OPENAI_KEY' },
        requireVision: true,
        configHash: googleSaved.config.hash,
        secretRevision: googleSaved.secrets.revision,
      }),
    });
    assert.equal(roundtripOfficialTest.status, 409);

    const roundtripOfficialSave = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: { provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'TEST_GATEWAY_OPENAI_KEY' },
        hash: googleSaved.config.hash,
        secretRevision: googleSaved.secrets.revision,
      }),
    });
    assert.equal(roundtripOfficialSave.status, 409);
  } finally {
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    endpointAServer.closeAllConnections();
    await new Promise<void>(resolveClose => endpointAServer.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installAppPackage strips custom management token env vars from external tool invocations', async () => {
  const dir = tempDir('qiuyue-strip-token-env-');
  const prevAlt = process.env.ALT_MGMT_TOKEN;
  process.env.ALT_MGMT_TOKEN = 'super-secret-custom-webui-token';
  try {
    // 1. Cross-platform check: git runner receives sanitized env without ALT_MGMT_TOKEN.
    let seenGitEnv: NodeJS.ProcessEnv | undefined;
    await assert.rejects(
      () => installAppPackage('https://example.invalid/demo.git', {
        appsDir: join(dir, 'apps'),
        stripEnvKeys: ['ALT_MGMT_TOKEN'],
        runCommand: (_cmd, _args, opts) => {
          seenGitEnv = opts?.env;
          return { status: 1, stdout: '', stderr: 'stop-after-capture' };
        },
      }),
      /stop-after-capture/,
    );
    assert.equal(seenGitEnv?.ALT_MGMT_TOKEN, undefined);

    // 2. End-to-end WebUi archive install on POSIX with real tar shim verifying custom webui.tokenEnv is absent.
    if (process.platform !== 'win32') {
      const pkgSrc = join(dir, 'src-pkg');
      mkdirSync(pkgSrc, { recursive: true });
      writeFileSync(join(pkgSrc, 'app.json'), JSON.stringify({
        id: 'env-check-app',
        apiVersion: 3,
        name: 'Env Check App',
        version: '1.0.0',
        category: 'utility',
      }));
      writeFileSync(join(pkgSrc, 'index.mjs'), 'export default { setup() {} };\n');
      const archivePath = join(dir, 'env-check-app.tgz');
      const tarCreate = spawnSync('tar', ['-czf', archivePath, '-C', pkgSrc, '.'], { encoding: 'utf8' });
      assert.equal(tarCreate.status, 0, tarCreate.stderr);

      const realTar = spawnSync('which', ['tar'], { encoding: 'utf8' }).stdout.trim();
      assert.ok(realTar);
      const shimBin = join(dir, 'bin');
      const markerLog = join(dir, 'tar-env.log');
      mkdirSync(shimBin, { recursive: true });
      const shimTar = join(shimBin, 'tar');
      writeFileSync(
        shimTar,
        `#!/bin/sh\necho "ALT=\${ALT_MGMT_TOKEN:-unset}" >> ${JSON.stringify(markerLog)}\nexec ${JSON.stringify(realTar)} "$@"\n`,
      );
      chmodSync(shimTar, 0o755);

      const configPath = join(dir, 'config.json');
      writeFileSync(configPath, JSON.stringify({ webui: { tokenEnv: 'ALT_MGMT_TOKEN' } }));
      const app = new WebUi(configPath, 'super-secret-custom-webui-token', WebUi.paths(configPath), {
        managed: true,
        tokenEnv: 'ALT_MGMT_TOKEN',
      });
      const server = await app.listen('127.0.0.1', 0);
      const addr = server.address() as { port: number };
      const prevPath = process.env.PATH;
      process.env.PATH = `${shimBin}:${prevPath ?? ''}`;
      try {
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/apps/packages/install`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer super-secret-custom-webui-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ source: archivePath }),
        });
        assert.equal(res.status, 200, await res.clone().text());
        const logLines = readFileSync(markerLog, 'utf8').trim().split('\n');
        assert.ok(logLines.length >= 3, 'Expected tar to run list, verbose-list, and extract');
        for (const line of logLines) {
          assert.equal(line, 'ALT=unset', `Custom management token leaked into tar env: ${line}`);
        }
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        await app.closeAsync();
        server.closeAllConnections();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
    }
  } finally {
    if (prevAlt === undefined) delete process.env.ALT_MGMT_TOKEN;
    else process.env.ALT_MGMT_TOKEN = prevAlt;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop switches WebUI network routes without relaunching or starting a stopped daemon', async () => {
  const dir = tempDir('qiuyue-proxy-');
  const config = join(dir, 'config.json');
  const original = { ...process.env };
  const apply = desktopProxyController();
  const proxy = createHttpServer();
  const connections: string[] = [];
  proxy.on('connect', (req, socket) => {
    connections.push(req.url!);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done));
  const proxyUrl = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  const app = new WebUi(config, 'proxy-test', WebUi.paths(config), {
    desktop: true, systemProxyUrl: proxyUrl, applyProxy: apply,
  });
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const update = async (proxyMode: string, manualProxyUrl = '') => {
    const res = await fetch(base + '/api/desktop/settings', {
      method: 'PUT',
      headers: { Authorization: 'Bearer proxy-test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ proxyMode, manualProxyUrl, autoStartDaemon: true }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as any).proxyRestartScheduled, false);
    assert.equal(app.managedDaemon?.state().ActiveState, 'inactive');
  };
  try {
    await assert.rejects(fetch('https://proxy-check.invalid/', { signal: AbortSignal.timeout(3000) }));
    assert.deepEqual(connections, ['proxy-check.invalid:443']);
    await update('manual', 'http://127.0.0.1:1');
    assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:1');
    await update('direct');
    assert.equal(process.env.HTTPS_PROXY, undefined);
    await update('system');
    assert.equal(process.env.HTTPS_PROXY, proxyUrl);
    await assert.rejects(fetch('https://proxy-check.invalid/', { signal: AbortSignal.timeout(3000) }));
    assert.equal(connections.length, 2, 'loopback settings requests bypass the proxy');
  } finally {
    apply(null);
    for (const key of new Set([...Object.keys(process.env), ...Object.keys(original)])) {
      if (!/^(http|https|all|no)_proxy$/i.test(key)) continue;
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await new Promise<void>(done => proxy.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WebUi desktop endpoints redact proxy credentials, isolate managed backend from systemd, and block source installs', async () => {
  const dir = tempDir('qiuyue-webui-desktop-');
  const configPath = join(dir, 'config.json');
  const bundledDir = join(dir, 'bundled-apps');
  const demoDir = join(bundledDir, 'hello-bundled');
  mkdirSync(demoDir, { recursive: true });
  writeFileSync(join(demoDir, 'app.json'), JSON.stringify({
    id: 'hello-bundled',
    apiVersion: 3,
    name: 'Hello Bundled',
    version: '0.1.0',
    category: 'utility',
    traits: { multiInstance: false, reload: 'hot' },
  }));
  writeFileSync(join(demoDir, 'index.mjs'), 'export default { setup() {} };\n');

  // Even if config.json sets webui.service (systemd), desktop/managed mode must stay purely on ManagedDaemon.
  writeFileSync(configPath, JSON.stringify({
    webui: { service: 'legacy-unit.service' },
  }));

  const prevEnv = process.env.QIUYUE_BUNDLED_APPS_DIR;
  process.env.QIUYUE_BUNDLED_APPS_DIR = bundledDir;

  const checker = new ReleaseUpdateChecker('0.1.0-rc.1', async () => Response.json({
    tag_name: 'v0.2.0',
    name: 'v0.2.0',
    html_url: 'https://github.com/Qiuyue-OS/Qiuyue/releases/tag/v0.2.0',
    published_at: '2026-12-21T00:00:00Z',
    body: 'Notes',
  }));
  const token = 'test-desktop-token';
  const app = new WebUi(configPath, token, WebUi.paths(configPath), {
    desktop: true,
    managed: true,
    portable: true,
    bundledAppsDir: bundledDir,
    systemProxyUrl: 'http://user:topsecret@127.0.0.1:7890',
    updateChecker: checker,
  });
  const server = await app.listen('127.0.0.1', 0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  try {
    const infoRes = await fetch(`${base}/api/desktop/info`, { headers });
    assert.equal(infoRes.status, 200);
    const infoText = await infoRes.text();
    assert.doesNotMatch(infoText, /topsecret/, 'Proxy password must never appear in desktop info API');
    const info = JSON.parse(infoText) as any;
    assert.equal(info.desktop, true);
    assert.equal(info.managed, true);
    assert.equal(info.portable, true);
    assert.equal(info.proxy.effectiveProxyDisplay, 'http://127.0.0.1:7890');
    assert.equal(info.proxy.effectiveProxyHasCredentials, true);

    const overviewRes = await fetch(`${base}/api/overview`, { headers });
    const overview = await overviewRes.json() as any;
    assert.equal(overview.service.mode, 'managed', 'Managed mode must override legacy systemd unit');

    const putRes = await fetch(`${base}/api/desktop/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ proxyMode: 'direct', autoStartDaemon: false }),
    });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json() as any;
    assert.equal(updated.proxyChanged, true);
    assert.equal(updated.proxy.effectiveProxyDisplay, null);
    assert.equal(updated.settings.autoStartDaemon, false);

    const updRes = await fetch(`${base}/api/desktop/updates`, { headers });
    assert.equal(updRes.status, 200);
    const upd = await updRes.json() as any;
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestVersion, '0.2.0');

    const pkgListRes = await fetch(`${base}/api/apps/packages`, { headers });
    assert.equal(pkgListRes.status, 200);
    const pkgList = await pkgListRes.json() as any;
    assert.equal(pkgList.bundledOffline, true);
    assert.ok(pkgList.available.some((item: any) => item.id === 'hello-bundled'));

    const instRes = await fetch(`${base}/api/apps/packages/install`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: 'hello-bundled' }),
    });
    assert.equal(instRes.status, 200);
    const inst = await instRes.json() as any;
    assert.equal(inst.installed.id, 'hello-bundled');
    assert.equal(existsSync(join(dir, 'apps', 'hello-bundled', 'index.mjs')), true);
  } finally {
    if (prevEnv === undefined) delete process.env.QIUYUE_BUNDLED_APPS_DIR;
    else process.env.QIUYUE_BUNDLED_APPS_DIR = prevEnv;
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stage-desktop-runtime refuses overwriting an unmanaged non-empty custom directory without --force', () => {
  const dir = tempDir('qiuyue-stage-guard-');
  const sentinel = join(dir, 'keep-me.txt');
  writeFileSync(sentinel, 'important user file\n');
  try {
    const res = spawnSync(
      process.execPath,
      ['scripts/stage-desktop-runtime.mjs', '--skip-node', '--out', dir],
      { encoding: 'utf8', shell: false },
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Refusing to overwrite non-empty unmanaged directory/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'important user file\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('invalid root and storage settings still reach an authenticated repair editor in the desktop profile', async () => {
  const dir = tempDir('qiuyue-repair-');
  const path = join(dir, 'config.json');
  try {
    for (const value of [null, { database: 123 }, { socket: {} }]) {
      const text = JSON.stringify(value);
      writeFileSync(path, text);
      const app = new WebUi(path, 'repair-session', WebUi.paths(path), { desktop: true, managed: true });
      const server = await app.listen('127.0.0.1', 0);
      try {
        const base = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
        const headers = { Authorization: 'Bearer repair-session' };
        assert.equal((await fetch(base + '/api/config')).status, 401);
        const current = await fetch(base + '/api/overview', { headers });
        assert.equal(current.status, 200);
        assert.equal((await current.json()).config.valid, false);
        const editor = await fetch(base + '/api/config', { headers });
        assert.equal((await editor.json()).text, text);
        assert.equal(readFileSync(path, 'utf8'), text);
      } finally {
        await app.closeAsync();
        server.closeAllConnections();
        await new Promise<void>(done => server.close(() => done()));
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('desktop loopback overrides can repair invalid WebUI settings without falling back to browser credentials', async t => {
  const dir = tempDir('qiuyue-desktop-repair-');
  const config = join(dir, 'config.json');
  const raw = JSON.stringify({ uiLanguage: 'zh', webui: { host: '0.0.0.0', port: 0, tokenEnv: 'OTHER_TOKEN' } });
  writeFileSync(config, raw);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../src/cli.ts', import.meta.url)),
    'webui', '--desktop', '--managed', '--host', '127.0.0.1', '--port', '0', '--config', config], {
    env: { ...process.env, QIUYUE_DESKTOP_SESSION_TOKEN: 'shell-only', OTHER_TOKEN: 'browser-only' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const end = once(child, 'exit');
      child.kill();
      await end;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  await t.waitFor(() => assert.ok(child.exitCode !== null || output.includes('QIUYUE_WEBUI_READY')), { timeout: 15_000 });
  const line = output.split('\n').find(line => line.startsWith('QIUYUE_WEBUI_READY '));
  assert.ok(line, 'the management shell must start even if the saved port is invalid');
  const address = JSON.parse(line.slice('QIUYUE_WEBUI_READY '.length));
  assert.equal(address.host, '127.0.0.1');
  const read = (token: string) => fetch(address.url + 'api/config', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await read('browser-only')).status, 401);
  assert.equal((await (await read('shell-only')).json()).text, raw);
});

test('fresh desktop init and custom provider onboarding leave only COMPUTRIX_API_KEY in credentials and computrix in providers (hiding WEBUI_TOKEN, DEEPSEEK_API_KEY, MODEL_API_KEY, and ghost api.openai.com)', async () => {
  const dir = tempDir('qiuyue-desktop-fresh-creds-');
  const configPath = join(dir, 'config.json');
  const prevWebuiToken = process.env.WEBUI_TOKEN;
  process.env.WEBUI_TOKEN = 'host-shell-webui-token-ignored-in-desktop';
  const sessionToken = 'desktop-fresh-creds-session-token';
  const app = new WebUi(configPath, sessionToken, WebUi.paths(configPath), { desktop: true, managed: true });
  const server = await app.listen('127.0.0.1', 0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' };

  try {
    // 1. Run Step 1 onboarding init (without external local-chat install to keep offline unit test fast).
    const initRes = await fetch(`${base}/api/onboarding/init`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ lang: 'zh', name: '秋月', installLocalChat: false }),
    });
    assert.equal(initRes.status, 200);

    const credsDisk = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8'));
    assert.deepEqual(credsDisk, { version: 1, credentials: {}, changes: [] });

    // Before picking a model: no ghost api.openai.com provider, no DEEPSEEK_API_KEY, and WEBUI_TOKEN is hidden in desktop mode.
    const providersBefore = await (await fetch(`${base}/api/providers`, { headers })).json() as any;
    assert.deepEqual(providersBefore.providers, []);
    const secretsBefore = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    assert.deepEqual(secretsBefore.entries.map((e: any) => e.name), ['MODEL_API_KEY']);
    assert.equal(secretsBefore.entries[0].source, 'missing');
    assert.equal(secretsBefore.entries[0].set, false);

    // 2. Step 2 onboarding saves custom provider "computrix" with COMPUTRIX_API_KEY.
    const cfgSnap = await (await fetch(`${base}/api/config`, { headers })).json() as any;
    const saveRes = await fetch(`${base}/api/onboarding/model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: {
          provider: 'computrix',
          id: 'computrix-vision-1',
          api: 'openai-completions',
          baseUrl: 'https://api.computrix.ai/v1',
          input: ['text', 'image'],
          contextWindow: 128000,
          maxTokens: 8192,
          apiKeyEnv: 'COMPUTRIX_API_KEY',
        },
        hash: cfgSnap.hash,
        apiKey: 'sk-computrix-fresh-9876',
        secretRevision: secretsBefore.revision,
      }),
    });
    assert.equal(saveRes.status, 200);

    // 3. Credentials table now contains ONLY COMPUTRIX_API_KEY; Providers contains ONLY computrix.
    const secretsAfter = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    assert.deepEqual(secretsAfter.entries.map((e: any) => e.name), ['COMPUTRIX_API_KEY']);
    assert.equal(secretsAfter.entries[0].set, true);
    assert.equal(secretsAfter.entries[0].source, 'file');
    assert.equal(secretsAfter.entries[0].value, '••••9876');
    assert.deepEqual(
      [...secretsAfter.entries[0].usedBy].sort(),
      ['compaction:main', 'compaction:review', 'model', 'provider:computrix', 'review.model'],
    );

    const providersAfter = await (await fetch(`${base}/api/providers`, { headers })).json() as any;
    assert.deepEqual(providersAfter.providers.map((p: any) => p.name), ['computrix']);

    const legacy = JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8'));
    legacy.credentials.WEBUI_TOKEN = null;
    writeFileSync(join(dir, 'credentials.json'), JSON.stringify(legacy));
    const upgraded = await (await fetch(`${base}/api/secrets`, { headers })).json() as any;
    assert.deepEqual(upgraded.entries.map((e: any) => e.name), ['COMPUTRIX_API_KEY']);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8')), legacy);
  } finally {
    if (prevWebuiToken === undefined) delete process.env.WEBUI_TOKEN;
    else process.env.WEBUI_TOKEN = prevWebuiToken;
    await app.closeAsync();
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

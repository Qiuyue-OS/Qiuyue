import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installAppPackage, listAvailableBuiltinPackages } from '../src/app-pkg.js';
import { callControl, handleControl, serveControl } from '../src/control.js';
import {
  controlEndpoint,
  isNamedPipe,
  publishNewFile,
  replaceFileAtomic,
  resolveNpmInvocation,
} from '../src/platform-io.js';
import { Store } from '../src/store.js';
import { ManagedDaemon } from '../src/webui/daemon.js';
import {
  DesktopSettingsStore,
  ReleaseUpdateChecker,
  buildChildProxyEnv,
  compareSemver,
  resolveEffectiveProxyUrl,
  validateProxyUrl,
} from '../src/webui/desktop.js';
import { WebUi } from '../src/webui/server.js';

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

  // Same path differing only in case maps to the same Windows pipe.
  const winPipeLower = controlEndpoint('c:\\users\\demo\\qiuyue\\data\\control.sock', 'win32');
  assert.equal(winPipe, winPipeLower);

  // Explicit named pipes are preserved verbatim.
  const explicit = '\\\\.\\pipe\\custom-qiuyue';
  assert.equal(controlEndpoint(explicit, 'win32'), explicit);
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

test('control server supports graceful shutdown command without exposing it offline', async () => {
  const dir = tempDir('qiuyue-ctrl-shutdown-');
  const dbPath = join(dir, 'life.sqlite');
  const sockPath = join(dir, 'control.sock');
  const store = new Store(dbPath, false);
  let shutdownCalled = false;
  const server = await serveControl(sockPath, req =>
    handleControl(store, req, undefined, undefined, {
      requestShutdown: () => { shutdownCalled = true; },
    }),
  );
  try {
    const res = await callControl(sockPath, { args: ['shutdown'] }) as { stopping?: boolean };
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

test('DesktopSettingsStore validates proxy URLs and buildChildProxyEnv always bypasses loopback', () => {
  const dir = tempDir('qiuyue-desktop-settings-');
  try {
    const store = new DesktopSettingsStore(dir);
    assert.equal(store.read().proxyMode, 'system');

    assert.throws(() => validateProxyUrl('ftp://127.0.0.1:7890'), /Unsupported proxy protocol/);
    assert.throws(() => store.update({ proxyMode: 'manual', manualProxyUrl: '' }), /requires a proxy URL/);

    const updated = store.update({ proxyMode: 'manual', manualProxyUrl: 'http://127.0.0.1:7890/' });
    assert.equal(updated.manualProxyUrl, 'http://127.0.0.1:7890');
    assert.equal(resolveEffectiveProxyUrl(updated, 'http://10.0.0.1:8080'), 'http://127.0.0.1:7890');

    const { env, useEnvProxy } = buildChildProxyEnv({ PATH: '/usr/bin' }, 'http://127.0.0.1:7890');
    assert.equal(useEnvProxy, true);
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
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
      html_url: 'https://github.com/dixiatielu/Qiuyue/releases/tag/v0.1.0',
      published_at: '2026-12-21T00:00:00Z',
      body: 'Desktop installer release',
    });
  });

  const first = await checker.check();
  assert.equal(first.updateAvailable, true);
  assert.equal(first.latestVersion, '0.1.0');
  assert.equal(calls, 1);

  // Cached within TTL
  const second = await checker.check();
  assert.equal(second.latestVersion, '0.1.0');
  assert.equal(calls, 1);

  // Force refresh bypasses cache
  await checker.check(true);
  assert.equal(calls, 2);

  // Offline error degrades cleanly without throwing
  const offline = new ReleaseUpdateChecker('0.1.0', async () => {
    throw new Error('network down');
  });
  const offlineRes = await offline.check();
  assert.equal(offlineRes.updateAvailable, false);
  assert.match(offlineRes.error ?? '', /network down/);
});

test('installAppPackage installs prebuilt offline packages from bundled-apps without esbuild or npm', async () => {
  const dir = tempDir('qiuyue-bundled-apps-');
  try {
    const fakeRoot = join(dir, 'runtime');
    const prebuiltDir = join(fakeRoot, 'bundled-apps', 'demo-offline');
    const appsDir = join(dir, 'user-apps');
    mkdirSync(prebuiltDir, { recursive: true });
    writeFileSync(join(prebuiltDir, 'app.json'), JSON.stringify({
      id: 'demo-offline',
      apiVersion: 3,
      name: 'Demo Offline App',
      version: '1.0.0',
      category: 'utility',
      traits: { multiInstance: false, reload: 'hot' },
    }, null, 2));
    writeFileSync(join(prebuiltDir, 'index.mjs'), 'export default { setup() {} };\n');

    const available = listAvailableBuiltinPackages(fakeRoot);
    assert.equal(available.length, 1);
    assert.equal(available[0]!.id, 'demo-offline');

    const installed = await installAppPackage('demo-offline', { repoRoot: fakeRoot, appsDir });
    assert.equal(installed.id, 'demo-offline');
    assert.equal(installed.bundledFromTypeScript, false);
    assert.equal(existsSync(join(appsDir, 'demo-offline', 'index.mjs')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ManagedDaemon spawns an isolated child process, logs output, and stops gracefully via control shutdown', async () => {
  const dir = tempDir('qiuyue-managed-daemon-');
  const sockPath = join(dir, 'control.sock');
  const logPath = join(dir, 'runtime.log');
  const configPath = join(dir, 'config.json');
  const fakeCli = join(dir, 'fake-cli.mjs');
  writeFileSync(configPath, '{}');
  writeFileSync(fakeCli, `
    import { createServer } from 'node:net';
    const sock = ${JSON.stringify(controlEndpoint(sockPath))};
    const server = createServer(socket => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buf += chunk;
        if (!buf.includes('\\n')) return;
        const req = JSON.parse(buf.split('\\n')[0]);
        if (req.args[0] === 'status') {
          socket.end(JSON.stringify({ ok: true, result: { paused: false } }) + '\\n');
        } else if (req.args[0] === 'shutdown') {
          socket.end(JSON.stringify({ ok: true, result: { stopping: true } }) + '\\n');
          setImmediate(() => server.close(() => process.exit(0)));
        }
      });
    });
    server.listen(sock, () => console.log('fake daemon listening'));
  `);

  const daemon = new ManagedDaemon({
    configPath,
    socketPath: sockPath,
    logPath,
    readDaemonPid: () => undefined,
    cliEntry: fakeCli,
    execArgv: [],
    startupTimeoutMs: 5000,
    stopTimeoutMs: 5000,
  });

  try {
    assert.equal(daemon.state().ActiveState, 'inactive');
    await daemon.command('start');
    assert.equal(daemon.state().ActiveState, 'active');
    assert.notEqual(daemon.state().MainPID, '0');
    assert.match(readFileSync(logPath, 'utf8'), /fake daemon listening/);

    await daemon.command('stop');
    assert.equal(daemon.state().ActiveState, 'inactive');
  } finally {
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WebUi desktop endpoints expose managed service, proxy settings, updates, and offline package install', async () => {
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

  const prevEnv = process.env.QIUYUE_BUNDLED_APPS_DIR;
  process.env.QIUYUE_BUNDLED_APPS_DIR = bundledDir;

  const checker = new ReleaseUpdateChecker('0.1.0-rc.1', async () => Response.json({
    tag_name: 'v0.2.0',
    name: 'v0.2.0',
    html_url: 'https://github.com/dixiatielu/Qiuyue/releases/tag/v0.2.0',
    published_at: '2026-12-21T00:00:00Z',
    body: 'Notes',
  }));
  const token = 'test-desktop-token';
  const app = new WebUi(configPath, token, WebUi.paths(configPath), {
    desktop: true,
    managed: true,
    portable: true,
    bundledAppsDir: bundledDir,
    systemProxyUrl: 'http://127.0.0.1:7890',
    updateChecker: checker,
  });
  const server = await app.listen('127.0.0.1', 0);
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  try {
    const infoRes = await fetch(`${base}/api/desktop/info`, { headers });
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json() as any;
    assert.equal(info.desktop, true);
    assert.equal(info.managed, true);
    assert.equal(info.portable, true);
    assert.equal(info.proxy.effectiveProxyUrl, 'http://127.0.0.1:7890');

    const putRes = await fetch(`${base}/api/desktop/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ proxyMode: 'direct', autoStartDaemon: false }),
    });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json() as any;
    assert.equal(updated.proxyChanged, true);
    assert.equal(updated.proxy.effectiveProxyUrl, null);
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

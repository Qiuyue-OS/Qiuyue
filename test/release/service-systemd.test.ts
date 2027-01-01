import assert from 'node:assert/strict';
import { serviceCommand } from '../../src/service-cli.js';
import { vaultCommand, prepareCliVault } from '../../src/vault-cli.js';
import { Credentials } from '../../src/credentials.js';
import { resolveServiceBackend } from '../../src/webui/routes/service.js';
import cp, { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  installedServiceKey, installService, preflightService, serviceStatus, serviceUnits, uninstallService, type ServiceOptions,
} from '../../src/service-systemd.js';

const linux = { skip: process.platform !== 'linux' };
const verify = spawnSync;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qy-units-'));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, 'settings');
  const config = join(dir, 'profile 100% $DATA', 'config.json');
  const keyFile = join(dir, 'key storage', '100%-test.key');
  const cliPath = join(dir, 'a "quoted" cli.js');
  const options: ServiceOptions = { nodePath: process.execPath, cliPath, keyFile, configPath: config, autostart: true };
  mkdirSync(dirname(config));
  mkdirSync(dirname(keyFile));
  writeFileSync(config, '{}');
  writeFileSync(cliPath, '');
  const units = serviceUnits(config);
  const path = (name: string) => join(units.directory, name);
  const daemon = path(units.daemon), webui = path(units.webui);
  const calls: string[][] = [];
  const state = {
    version: '249.11-0ubuntu', broken: false, linger: false, enabled: new Set<string>(), active: '', fail: '',
  };
  // No process or login manager is called. The optional verifier uses an
  // isolated unit search path, environment and local diagnostic-only mode.
  const mock = t.mock.method(cp, 'spawnSync', (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd === 'systemctl') assert.equal(args[0], '--user');
    const [op, ...rest] = cmd === 'systemctl' ? args.slice(1) : args;
    const unit = rest[0]!;
    let stdout = '', status = 0;
    if (op === state.fail) return { status: 1, stdout, stderr: 'private diagnostic' };
    if (op === 'show' && unit === '--property=Version') stdout = state.version;
    else if (op === 'show') {
      const present = existsSync(path(unit));
      stdout = [
        'LoadState=' + (state.broken ? 'error' : present ? 'loaded' : 'not-found'),
        'ActiveState=' + (state.active === unit ? 'active' : 'inactive'),
        'UnitFileState=' + (state.enabled.has(unit) ? 'enabled' : 'disabled'),
        'FragmentPath=' + (present ? path(unit) : ''),
      ].join('\n');
      if (!present && !state.broken) status = 4;
    } else if (op === 'enable') rest.forEach(u => state.enabled.add(u));
    else if (op === 'disable') rest.forEach(u => state.enabled.delete(u));
    else if (op === 'show-user') stdout = state.linger ? 'yes' : 'no';
    else if (op === 'enable-linger') state.linger = true;
    else assert.equal(op, 'daemon-reload');
    return { status, stdout };
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const provision = () => writeFileSync(keyFile, 'ab'.repeat(32), { mode: 0o600 });
  return { dir, options, provision, units, daemon, webui, state, calls };
}

test('install enables distinct private units, persists autostart, and never starts either process', linux, t => {
  const f = fixture(t);
  const { options, units, state } = f;
  assert.notEqual(serviceUnits(join(f.dir, 'another.json')).daemon, units.daemon);
  preflightService(options);
  assert.equal(existsSync(units.directory), false);
  assert.equal(state.linger, false);
  f.provision();
  const first = installService(options);
  assert.equal(installedServiceKey(options.configPath), options.keyFile);
  assert.equal(first.lingerEnabled, true);
  assert.equal(first.autostart, true);
  assert.equal(first.changed, true);
  for (const [file, command] of [[f.daemon, 'run'], [f.webui, 'webui']] as const) {
    const data = readFileSync(file, 'utf8');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(data.includes('WorkingDirectory=' + dirname(options.configPath).replace('%', '%%')));
    assert.ok(data.includes('LoadCredential=qiuyue-vault.key:' + options.keyFile.replace('%', '%%')));
    assert.ok(data.includes('Environment=QIUYUE_SERVICE_UNIT=' + units.daemon));
    assert.ok(data.includes(` ${command} --config "${options.configPath.replace('%', '%%')}"`));
    assert.ok(!data.includes('ab'.repeat(32)));
    assert.match(data, /^WantedBy=default.target$/m);
  }
  assert.deepEqual(serviceStatus(options.configPath), {
    ...units, installed: true, autostart: true, linger: true, daemonActive: false, webuiActive: false,
  });
  assert.equal(installService(options).changed, false);
  const again = installService({ ...options, autostart: false });
  assert.equal(again.autostart, true);
  assert.equal(again.changed, false);
  assert.equal(f.calls.filter(c => c.includes('enable-linger')).length, 1);
  assert.equal(f.calls.filter(c => c.includes('enable')).length, 1);
  assert.equal(f.calls.some(c => c.includes('start') || c.includes('--now')), false);
  state.active = units.webui;
  assert.throws(() => uninstallService(options.configPath), /Stop both/);
  assert.equal(existsSync(f.daemon), true);
  state.active = '';
  assert.equal(uninstallService(options.configPath).changed, true);
  assert.equal(uninstallService(options.configPath).changed, false);
  assert.equal(state.linger, true);
  assert.equal(state.enabled.size, 0);
  assert.equal(existsSync(options.keyFile), true);
  assert.equal(existsSync(options.configPath), true);
});

test('preflight catches unavailable manager, unsupported systemd, conflicting profiles and malformed paths', linux, t => {
  const { options, state, units } = fixture(t);
  state.version = '246';
  assert.throws(() => preflightService(options), /247/);
  state.version = '249';
  state.fail = 'show';
  assert.throws(() => preflightService(options), (error: Error) => {
    assert.match(error.message, /user manager/);
    assert.doesNotMatch(error.message, /private diagnostic/);
    return true;
  });
  state.fail = '';
  state.broken = true;
  assert.throws(() => preflightService(options), /systemd state/);
  state.broken = false;
  assert.throws(() => preflightService({ ...options, configuredUnit: 'manual.service' }), /webui.service/);
  assert.throws(() => preflightService({ ...options, keyFile: '/tmp/first\nExecStart=second' }), /Unsupported path/);
  mkdirSync(units.directory, { recursive: true });
  writeFileSync(join(units.directory, 'custom.service'), `[Service]
WorkingDirectory=${dirname(options.configPath).replace('%', '%%')}
ExecStart=/usr/bin/node dist/cli.js run --config config.json
`);
  assert.throws(() => preflightService(options), /custom.service/);
  writeFileSync(join(units.directory, 'custom.service'), `[Service]
ExecStart=qiuyue webui --data-dir "${dirname(options.configPath).replace('%', '%%')}"
`);
  assert.throws(() => preflightService(options), /custom.service/);
});

test('updates and uninstall leave manual files, symlinks, drop-ins and edited definitions alone', linux, t => {
  const { daemon, webui, units, options, provision, calls } = fixture(t);
  provision();
  mkdirSync(units.directory, { recursive: true });
  symlinkSync(options.configPath, webui);
  assert.throws(() => installService(options), /manual or modified/);
  assert.equal(existsSync(daemon), false);
  rmSync(webui);
  mkdirSync(webui + '.d');
  assert.throws(() => installService(options), /drop-in/);
  rmSync(webui + '.d', { recursive: true });
  installService({ ...options, autostart: false });
  assert.ok(!calls.some(c => c.includes('enable') || c[0] === 'loginctl'));
  const manual = readFileSync(webui, 'utf8') + 'Manual edit\n';
  writeFileSync(webui, manual);
  assert.throws(() => installService(options), /modified/);
  assert.throws(() => uninstallService(options.configPath), /modified/);
  assert.equal(existsSync(daemon), true);
  assert.equal(readFileSync(webui, 'utf8'), manual);
});

test('read the key path from a complete matching pair without contacting the user manager', linux, t => {
  const { options, provision, calls, webui, dir } = fixture(t);
  assert.equal(installedServiceKey(options.configPath), undefined);
  provision();
  installService(options);
  const first = readFileSync(webui);
  const keyFile = join(dir, 'next.key');
  writeFileSync(keyFile, 'de'.repeat(32), { mode: 0o600 });
  installService({ ...options, keyFile });
  calls.length = 0;
  assert.equal(installedServiceKey(options.configPath), keyFile);
  writeFileSync(webui, first);
  assert.equal(installedServiceKey(options.configPath), undefined);
  rmSync(webui);
  assert.equal(installedServiceKey(options.configPath), undefined);
  assert.equal(calls.length, 0);
});

test('systemd parses the generated unit pair with literal spaces and specifiers', linux, t => {
  const { dir, daemon, webui, units, options, provision } = fixture(t);
  provision();
  installService(options);
  const runtime = join(dir, 'runtime');
  mkdirSync(runtime, { mode: 0o700 });
  writeFileSync(join(units.directory, 'basic.target'), '[Unit]\nDefaultDependencies=no\n');
  const res = verify('systemd-analyze', ['--user', '--man=no', '--generators=no', 'verify', daemon, webui], {
    env: {
      PATH: '/bin:/usr/bin', HOME: dir, XDG_RUNTIME_DIR: runtime, SYSTEMD_UNIT_PATH: units.directory,
      XDG_CONFIG_HOME: join(dir, 'settings'), DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(runtime, 'absent-bus'),
    },
    encoding: 'utf8', timeout: 10_000,
  });
  if ((res.error as NodeJS.ErrnoException)?.code === 'ENOENT') return t.skip('systemd-analyze unavailable');
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /Failed to (?:parse|resolve)|[Uu]nknown key|[Ii]nvalid syntax/);
});

function serviceFixture(t: TestContext) {
  const f = fixture(t);
  const previous = { ...process.env };
  for (const name of ['QIUYUE_VAULT_KEY_FILE', 'CREDENTIALS_DIRECTORY', 'QIUYUE_SERVICE_UNIT']) {
    delete process.env[name];
    t.after(() => {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    });
  }
  const { configPath, cliPath } = f.options;
  const dir = dirname(configPath);
  const config = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  config.model = { provider: 'openai', id: 'gpt-4.1', apiKeyEnv: 'SERVICE_MODEL' };
  config.apps = {};
  const file = join(dir, 'credentials.json');
  const header = join(dir, 'credentials.vault.json');
  const secret = 'synthetic-model-for-unattended-start';
  const raw = JSON.stringify({ version: 1, credentials: { SERVICE_MODEL: secret }, changes: [] });
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(dir, 'persona.md'), 'Test profile');
  writeFileSync(file, raw, { mode: 0o600 });
  writeFileSync(join(dirname(cliPath), 'service-cli.js'), '');
  const run = async (action: string, options = {}) => serviceCommand(configPath, [action], options, cliPath);
  return { ...f, run, file, header, secret, raw, configPath };
}

test('service install is an explicit offline migration, verified at boot and retained through uninstall', linux, async t => {
  const { run, file, header, secret, raw, configPath, daemon, webui, units, state } = serviceFixture(t);
  const plan = await run('install', { autostart: true, 'dry-run': true });
  assert.ok('dryRun' in plan && plan.dryRun && plan.createKey);
  assert.equal(existsSync(units.directory), false);
  assert.equal(existsSync(header), false);
  assert.equal(readFileSync(file, 'utf8'), raw);
  assert.equal(state.linger, false);
  const installed = await run('install', { autostart: true });
  assert.ok('migrated' in installed && installed.migrated && installed.autostart && installed.lingerEnabled);
  const path = installed.keyFile;
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  const savedKey = readFileSync(path, 'utf8');
  assert.match(savedKey, /^[0-9a-f]{64}\n$/);
  const encrypted = readFileSync(file, 'utf8');
  for (const contents of [JSON.stringify(installed), encrypted, ...[header, daemon, webui].map(f => readFileSync(f, 'utf8'))]) {
    assert.ok(!contents.includes(secret) && !contents.includes(savedKey.trim()));
  }
  assert.equal(new Credentials({ file }).get('SERVICE_MODEL'), secret);
  const second = await run('install', { autostart: true });
  assert.ok('changed' in second && !second.changed);
  assert.equal(readFileSync(file, 'utf8'), encrypted);
  const status = await run('status');
  assert.ok('bootConfigured' in status && status.bootConfigured);
  rmSync(file);
  const missing = await run('status');
  assert.ok('bootConfigured' in missing && !missing.bootConfigured && !missing.keyReady);
  writeFileSync(file, encrypted, { mode: 0o600 });
  await assert.rejects(vaultCommand(configPath, ['switch'], { provider: 'password' }), /uninstall/);
  process.env.QIUYUE_SERVICE_UNIT = units.daemon;
  assert.equal(resolveServiceBackend({ webui: { service: null } })?.unit, units.daemon);
  assert.equal(resolveServiceBackend({ webui: { service: 'other.service' } })?.unit, units.daemon);
  await assert.rejects(prepareCliVault(configPath, 'run'), /original file vault/);
  process.env.CREDENTIALS_DIRECTORY = dirname(path);
  await prepareCliVault(configPath, 'run');
  delete process.env.QIUYUE_SERVICE_UNIT;
  delete process.env.CREDENTIALS_DIRECTORY;
  writeFileSync(path, 'aa'.repeat(32));
  const altered = await run('status');
  assert.ok('bootConfigured' in altered && !altered.bootConfigured && !altered.keyReady);
  await assert.rejects(run('install', { autostart: true }), /authenticate/);
  assert.equal(readFileSync(path, 'utf8'), 'aa'.repeat(32));
  rmSync(path);
  await assert.rejects(run('install', { autostart: true }), /original vault key/);
  assert.equal(existsSync(path), false);
  writeFileSync(path, savedKey, { mode: 0o600 });
  await run('uninstall');
  assert.ok(existsSync(path) && existsSync(header) && !existsSync(daemon) && !existsSync(webui));
  assert.equal(readFileSync(file, 'utf8'), encrypted);
  assert.equal(state.linger, true);
});

test('failed service preflight never migrates secrets, partial activation can be retried', linux, async t => {
  const { state, run, header, file, raw, units } = serviceFixture(t);
  state.fail = 'show';
  await assert.rejects(run('install', { autostart: true }), /manager/);
  assert.equal(readFileSync(file, 'utf8'), raw);
  state.fail = '';
  writeFileSync(file, JSON.stringify({ version: 1, credentials: {}, changes: [] }));
  await assert.rejects(run('install', { autostart: true }), /model setup/);
  assert.ok(!existsSync(header) && !existsSync(units.directory));
  writeFileSync(file, raw);
  state.fail = 'enable-linger';
  await assert.rejects(run('install', { autostart: true }), /file vault is ready.*linger/);
  state.fail = '';
  const before = readFileSync(header, 'utf8');
  const partial = await run('status');
  assert.ok('bootConfigured' in partial && partial.installed && !partial.bootConfigured && !partial.linger);
  await run('install', { autostart: true });
  assert.equal(readFileSync(header, 'utf8'), before);
  const ready = await run('status');
  assert.ok('bootConfigured' in ready && ready.bootConfigured);
});

test('reinstallation verifies the existing external key without a terminal environment override', linux, async t => {
  const { run, provision, options, header } = serviceFixture(t);
  provision();
  process.env.QIUYUE_VAULT_KEY_FILE = options.keyFile;
  const first = await run('install');
  assert.ok('keyFile' in first && first.keyFile === options.keyFile);
  const original = readFileSync(header);
  delete process.env.QIUYUE_VAULT_KEY_FILE;
  const next = await run('install', { autostart: true });
  assert.ok('keyFile' in next && next.keyFile === options.keyFile && next.autostart);
  assert.deepEqual(readFileSync(header), original);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBackup } from '../../src/backup.js';
import { runCli } from '../../src/cli.js';
import { loadConfig } from '../../src/config.js';
import { Store } from '../../src/store.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeMinimalConfig(
  baseDir: string,
  overrides: Record<string, unknown> = {},
): string {
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(baseDir, 'persona.md'), 'You are a calm resident.\n');
  const configPath = join(baseDir, 'config.json');
  const config = {
    uiLanguage: 'en',
    personaFile: 'persona.md',
    credentialsFile: 'credentials.json',
    database: 'data/life.sqlite',
    socket: 'data/control.sock',
    appsDirectory: 'apps',
    appsDataDirectory: 'data/apps',
    model: { provider: 'openai', id: 'gpt-4o-mini', apiKeyEnv: 'MODEL_API_KEY' },
    apps: {
      gallery: true,
      'web-reader': true,
      'web-search': true,
    },
    ...overrides,
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  return configPath;
}

function writeLocalApp(dir: string, id: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'app.json'),
    JSON.stringify({ id, apiVersion: 3, name: `Sample ${id}`, version, category: 'utility' }, null, 2) + '\n',
  );
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default { id: ${JSON.stringify(id)}, apiVersion: 3, setup() {} };\n`,
  );
}

async function captureCli(argv: string[], deps: Parameters<typeof runCli>[1] = {}): Promise<string> {
  const lines: string[] = [];
  await runCli(argv, { ...deps, log: text => lines.push(text) });
  return lines.join('\n');
}

test('CLI help renders Qiuyue OS branding and new offline OS subcommands (EN and ZH, plus direct entrypoint smoke test)', async t => {
  const dir = makeTempDir('qiuyue-cli-help-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const enConfig = writeMinimalConfig(join(dir, 'en'), { uiLanguage: 'en' });
  const enHelp = await captureCli(['--help', '--config', enConfig]);
  assert.match(enHelp, /Qiuyue OS/);
  assert.match(enHelp, /tasks \[list\]/);
  assert.match(enHelp, /tasks cancel <thought\|review\|compaction>/);
  assert.match(enHelp, /apps list\|status\|jobs/);
  assert.match(enHelp, /backup inspect/);
  assert.match(enHelp, /restore <dir> \[--dry-run\] \[--yes\]/);
  assert.match(enHelp, /apps install/);
  assert.match(enHelp, /apps upgrade/);
  assert.match(enHelp, /apps remove/);
  assert.match(enHelp, /apps packages/);

  const zhConfig = writeMinimalConfig(join(dir, 'zh'), { uiLanguage: 'zh' });
  const zhHelp = await captureCli(['--help', '--config', zhConfig]);
  assert.match(zhHelp, /秋月 OS/);
  assert.match(zhHelp, /tasks \[list\]/);
  assert.match(zhHelp, /tasks cancel <thought\|review\|compaction>/);
  assert.match(zhHelp, /apps list\|status\|jobs/);
  assert.match(zhHelp, /backup inspect/);
  assert.match(zhHelp, /restore/);

  // Direct subprocess execution via tsx verifies isMainModule() entrypoint guard works cleanly.
  const proc = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--help', '--config', enConfig], {
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /Qiuyue OS/);
});

test('CLI backup inspect and restore (--dry-run, preview without --yes, and --yes execution)', async t => {
  const dir = makeTempDir('qiuyue-cli-restore-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sourceRoot = join(dir, 'source');
  const sourceConfigPath = writeMinimalConfig(sourceRoot, { identity: { name: 'Lin Cheng' } });
  const sourceConfig = loadConfig(sourceConfigPath);

  // Seed SQLite DB + per-instance app data + secret credentials file (must be excluded).
  mkdirSync(join(sourceRoot, 'data', 'apps', 'notes_main'), { recursive: true });
  writeFileSync(join(sourceRoot, 'data', 'apps', 'notes_main', 'state.json'), '{"v":1}\n');
  writeFileSync(join(sourceRoot, 'credentials.json'), '{"version":1,"credentials":{"MODEL_API_KEY":"secret"},"changes":[]}\n');

  const store = new Store(sourceConfig.database, false, sourceConfig.timeZone);
  store.setSetting('cli-test-marker', 'hello-os');
  const backupOut = join(dir, 'backups');
  const backup = createBackup(sourceConfigPath, sourceConfig, backupOut, undefined, store);
  store.close();

  // 1. `backup inspect <snapshot-dir>`
  const inspected = JSON.parse(await captureCli(['backup', 'inspect', backup.backupDir])) as {
    version: number;
    integrityOk: boolean;
    appsData: { instances: string[]; count: number };
  };
  assert.equal(inspected.version, 2);
  assert.equal(inspected.integrityOk, true);
  assert.deepEqual(inspected.appsData.instances, ['notes_main']);
  assert.equal(inspected.appsData.count, 1);

  // 2. `restore <snapshot-dir> --dry-run` (must not mutate target dir)
  const targetRoot = join(dir, 'target');
  const targetConfigPath = join(targetRoot, 'config.json');
  mkdirSync(targetRoot, { recursive: true });
  writeFileSync(join(targetRoot, 'credentials.json'), '{"keep":"existing-creds"}\n');

  const dryRunPlan = JSON.parse(
    await captureCli(['restore', backup.backupDir, '--config', targetConfigPath, '--dry-run']),
  ) as { dryRun: boolean; version: number; targetDatabaseExists: boolean };
  assert.equal(dryRunPlan.dryRun, true);
  assert.equal(dryRunPlan.version, 2);
  assert.equal(dryRunPlan.targetDatabaseExists, false);
  assert.equal(existsSync(targetConfigPath), false);

  // 3. `restore <snapshot-dir>` WITHOUT --yes returns preview plan with clear --yes hint and mutates nothing
  const preview = JSON.parse(
    await captureCli(['restore', backup.backupDir, '--config', targetConfigPath]),
  ) as { dryRun: boolean; message?: string };
  assert.equal(preview.dryRun, true);
  assert.match(preview.message ?? '', /--yes/);
  assert.equal(existsSync(targetConfigPath), false);

  // 4. `restore <snapshot-dir> --yes` restores snapshot cleanly while leaving credentials.json untouched
  const restored = JSON.parse(
    await captureCli(['restore', backup.backupDir, '--config', targetConfigPath, '--yes']),
  ) as { dryRun: boolean; restored: boolean; integrityOk: boolean };
  assert.equal(restored.dryRun, false);
  assert.equal(restored.restored, true);
  assert.equal(restored.integrityOk, true);
  assert.ok(existsSync(targetConfigPath));
  assert.equal(readFileSync(join(targetRoot, 'data', 'apps', 'notes_main', 'state.json'), 'utf8'), '{"v":1}\n');
  assert.equal(readFileSync(join(targetRoot, 'credentials.json'), 'utf8'), '{"keep":"existing-creds"}\n');

  const restoredStore = new Store(join(targetRoot, 'data', 'life.sqlite'), false, 'Asia/Shanghai');
  try {
    assert.equal(restoredStore.setting('cli-test-marker'), 'hello-os');
  } finally {
    restoredStore.close();
  }
});

test('CLI apps install, apps packages, apps upgrade, and apps remove respect config protection and --force', async t => {
  const dir = makeTempDir('qiuyue-cli-apps-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const appSrc = join(dir, 'src-memo');
  writeLocalApp(appSrc, 'memo', '1.0.0');

  const workDir = join(dir, 'instance');
  const appsDir = join(workDir, 'custom-apps');
  const configPath = writeMinimalConfig(workDir, {
    appsDirectory: 'custom-apps',
    apps: {
      gallery: true,
      'web-reader': true,
      'web-search': true,
      memo: { enabled: true },
    },
  });

  // Seed per-instance data that `apps remove` must NEVER delete.
  mkdirSync(join(workDir, 'data', 'apps', 'memo'), { recursive: true });
  writeFileSync(join(workDir, 'data', 'apps', 'memo', 'notes.txt'), 'keep-me\n');

  // 1. `apps install <local-dir> --config <path>` resolves `appsDirectory` from config.json even before app is installed
  const installed = JSON.parse(
    await captureCli(['apps', 'install', appSrc, '--config', configPath]),
  ) as { appsDir: string; installed: Array<{ id: string; manifest: { version: string } }> };
  assert.equal(installed.appsDir, appsDir);
  assert.equal(installed.installed.length, 1);
  assert.equal(installed.installed[0]!.id, 'memo');
  assert.equal(installed.installed[0]!.manifest.version, '1.0.0');

  // 2. `apps packages --dir <appsDir>` lists installed (with integrityOk: true) + available first-party packages
  const listed = JSON.parse(
    await captureCli(['apps', 'packages', '--dir', appsDir]),
  ) as {
    appsDir: string;
    installed: Array<{ id: string; integrityOk: boolean | null }>;
    available: Array<{ id: string }>;
  };
  assert.equal(listed.appsDir, appsDir);
  assert.equal(listed.installed.length, 1);
  assert.equal(listed.installed[0]!.id, 'memo');
  assert.equal(listed.installed[0]!.integrityOk, true);
  assert.ok(listed.available.some(pkg => pkg.id === 'telegram'));

  // 3. `apps upgrade --dir <appsDir>` upgrades `memo` from its recorded local source to 1.2.0
  writeLocalApp(appSrc, 'memo', '1.2.0');
  const upgraded = JSON.parse(
    await captureCli(['apps', 'upgrade', '--dir', appsDir]),
  ) as { upgraded: Array<{ id: string; manifest: { version: string } }>; failed: unknown[] };
  assert.equal(upgraded.failed.length, 0);
  assert.equal(upgraded.upgraded.length, 1);
  assert.equal(upgraded.upgraded[0]!.manifest.version, '1.2.0');

  // 4. `apps remove memo --config <path>` refuses because `memo` is referenced in config.json
  await assert.rejects(
    () => captureCli(['apps', 'remove', 'memo', '--config', configPath]),
    /still referenced by instance\(s\) memo in config\.json/,
  );
  assert.ok(existsSync(join(appsDir, 'memo', 'app.json')));

  // 5. `apps remove memo --config <path> --force` removes package cleanly and preserves data/apps/memo
  const removed = JSON.parse(
    await captureCli(['apps', 'remove', 'memo', '--config', configPath, '--force']),
  ) as { id: string; removedLockEntry: boolean; referencedInstances: string[] };
  assert.equal(removed.id, 'memo');
  assert.equal(removed.removedLockEntry, true);
  assert.deepEqual(removed.referencedInstances, ['memo']);
  assert.equal(existsSync(join(appsDir, 'memo')), false);
  assert.equal(readFileSync(join(workDir, 'data', 'apps', 'memo', 'notes.txt'), 'utf8'), 'keep-me\n');

  // Misused flag guards
  await assert.rejects(() => captureCli(['status', '--dir', appsDir, '--config', configPath]), /--dir is only available/);
  await assert.rejects(() => captureCli(['apps', 'packages', '--force', '--dir', appsDir]), /--force is only available/);
});

test('CLI tui command passes residentDisplayName(config) as identityName to runTui', async t => {
  const dir = makeTempDir('qiuyue-cli-tui-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const calls: Array<{ socketPath: string; identityName?: string }> = [];
  const fakeRunTui = (socketPath: string, options?: { identityName?: string }) => {
    calls.push({ socketPath, identityName: options?.identityName });
  };

  // Explicit identity.name
  const namedConfig = writeMinimalConfig(join(dir, 'named'), {
    uiLanguage: 'en',
    identity: { name: 'Lin Cheng' },
  });
  await runCli(['tui', '--config', namedConfig], { runTui: fakeRunTui });

  // Omitted identity (English fallback -> "Digital Life")
  const fallbackEnConfig = writeMinimalConfig(join(dir, 'fallback-en'), { uiLanguage: 'en' });
  await runCli(['tui', '--config', fallbackEnConfig], { runTui: fakeRunTui });

  // Omitted identity (Chinese fallback -> "数字生命")
  const fallbackZhConfig = writeMinimalConfig(join(dir, 'fallback-zh'), { uiLanguage: 'zh' });
  await runCli(['tui', '--config', fallbackZhConfig], { runTui: fakeRunTui });

  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.socketPath, join(dir, 'named', 'data', 'control.sock'));
  assert.equal(calls[0]!.identityName, 'Lin Cheng');
  assert.equal(calls[1]!.identityName, 'Digital Life');
  assert.equal(calls[2]!.identityName, '数字生命');
});

test('CLI tasks routes through control client offline (list snapshot + cancel guard)', async t => {
  const dir = makeTempDir('qiuyue-cli-tasks-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const configPath = writeMinimalConfig(dir, { uiLanguage: 'en' });
  const config = loadConfig(configPath);
  const store = new Store(config.database, false, config.timeZone);
  store.close();

  const snapshot = JSON.parse(await captureCli(['tasks', '--config', configPath])) as {
    running: boolean;
    thought: { active: boolean };
    review: { active: boolean };
    compaction: { active: boolean };
    appJobs: unknown[];
  };
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.thought.active, false);
  assert.equal(snapshot.review.active, false);
  assert.equal(snapshot.compaction.active, false);
  assert.deepEqual(snapshot.appJobs, []);

  const listed = JSON.parse(await captureCli(['tasks', 'list', '--config', configPath])) as {
    running: boolean;
  };
  assert.equal(listed.running, false);

  await assert.rejects(
    () => captureCli(['tasks', 'cancel', 'thought', '--config', configPath]),
    /running daemon/i,
  );
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { installApp } from '../scripts/install-app.mjs';
import {
  APPS_LOCKFILE_NAME,
  computeAppIntegrity,
  installAppPackage,
  listAvailableBuiltinPackages,
  listInstalledPackages,
  readAppsLockfile,
  removeAppPackage,
  upgradeAppPackages,
  type CommandRunner,
} from '../src/app-pkg.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSampleApp(
  dir: string,
  options: {
    id: string;
    name?: string;
    version?: string;
    category?: string;
    apiVersion?: number;
    entryKind?: 'mjs' | 'js' | 'ts' | 'none';
    sentinelFile?: string;
    includeCatalog?: boolean;
    invalidCatalog?: boolean;
    dependencies?: Record<string, string>;
    extraFiles?: Record<string, string>;
  },
): void {
  mkdirSync(dir, { recursive: true });
  const manifest = {
    id: options.id,
    apiVersion: options.apiVersion ?? 3,
    name: options.name ?? `Test App ${options.id}`,
    version: options.version ?? '1.0.0',
    category: options.category ?? 'utility',
  };
  writeFileSync(join(dir, 'app.json'), JSON.stringify(manifest, null, 2) + '\n');

  if (options.includeCatalog) {
    const catalog = options.invalidCatalog
      ? { actions: [{ name: 'bad-action', readOnly: 'not-a-boolean' }] }
      : {
          frequent: ['ping'],
          actions: [
            {
              name: 'ping',
              readOnly: true,
              summary: 'Ping the sample app',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        };
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  }

  if (options.dependencies) {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: `app-${options.id}`, version: manifest.version, type: 'module', dependencies: options.dependencies }, null, 2) + '\n',
    );
  }

  const sentinelCode = options.sentinelFile
    ? `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(options.sentinelFile)}, 'EXECUTED');\n`
    : '';

  const entryKind = options.entryKind ?? 'mjs';
  if (entryKind === 'mjs') {
    writeFileSync(
      join(dir, 'index.mjs'),
      `${sentinelCode}export default { id: ${JSON.stringify(options.id)}, apiVersion: 3, setup() {} };\n`,
    );
  } else if (entryKind === 'js') {
    writeFileSync(
      join(dir, 'index.js'),
      `${sentinelCode}export default { id: ${JSON.stringify(options.id)}, apiVersion: 3, setup() {} };\n`,
    );
  } else if (entryKind === 'ts') {
    writeFileSync(join(dir, 'helper.ts'), `export const APP_LABEL: string = ${JSON.stringify(manifest.name)};\n`);
    writeFileSync(
      join(dir, 'index.ts'),
      `${sentinelCode}import { APP_LABEL } from './helper.js';\nexport default { id: ${JSON.stringify(options.id)}, apiVersion: 3, name: APP_LABEL, setup() {} };\n`,
    );
  }

  for (const [relPath, content] of Object.entries(options.extraFiles ?? {})) {
    const target = join(dir, relPath);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
}

/**
 * Minimal POSIX ustar `.tgz` builder so tests can craft real archives containing
 * path traversal, absolute paths, symlinks, or hardlinks without relying on GNU tar flags.
 */
function buildCraftedTgz(
  entries: Array<{ name: string; content?: string; typeflag?: '0' | '1' | '2' | '5'; linkname?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? '0';
    const data = typeflag === '0' ? Buffer.from(entry.content ?? '', 'utf8') : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);

    header.write(entry.name, 0, 100, 'utf8');
    header.write(typeflag === '5' ? '0000755\0' : '0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum placeholder
    header.write(typeflag, 156, 1, 'ascii');
    if (entry.linkname) {
      header.write(entry.linkname, 157, 100, 'utf8');
    }
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const remainder = data.length % 512;
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // two zero end-of-archive blocks
  return gzipSync(Buffer.concat(blocks));
}

// ============================================================================
// 1. Local directory installation, TypeScript bundling, ADR-0020 & safety guards
// ============================================================================

test('installAppPackage installs local directories safely, never executes app code, preserves runtime dirs, and records 0600 lockfile', async t => {
  const dir = makeTempDir('qiuyue-pkg-local-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const appsDir = join(dir, 'apps');
  const srcDir = join(dir, 'custom-weather-src');
  const sentinelFile = join(dir, 'must-not-exist.txt');

  writeSampleApp(srcDir, {
    id: 'weather',
    name: 'Weather Helper',
    version: '1.2.3',
    category: 'utility',
    includeCatalog: true,
    sentinelFile,
    extraFiles: { 'assets/note.txt': 'sunny\n' },
  });
  // Add a fake .git dir in source that must NOT be copied to apps/weather.
  mkdirSync(join(srcDir, '.git'), { recursive: true });
  writeFileSync(join(srcDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const installed = await installAppPackage(srcDir, {
    appsDir,
    now: () => '2026-12-14T10:00:00.000Z',
  });

  assert.equal(installed.id, 'weather');
  assert.equal(installed.targetDir, join(appsDir, 'weather'));
  assert.equal(installed.source.kind, 'local');
  assert.equal(installed.source.ref, srcDir);
  assert.equal(installed.bundledFromTypeScript, false);
  assert.equal(installed.installedDependencies, false);
  assert.equal(existsSync(sentinelFile), false, 'ADR-0020: installer must never execute index.mjs');
  assert.equal(existsSync(join(installed.targetDir, '.git')), false, '.git must not be copied into installed app');
  assert.equal(readFileSync(join(installed.targetDir, 'assets', 'note.txt'), 'utf8'), 'sunny\n');

  // Lockfile mode 0600 and schema check.
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  assert.ok(existsSync(lockPath));
  if (process.platform !== 'win32') {
    assert.equal(statSync(lockPath).mode & 0o777, 0o600);
  }
  const lockfile = readAppsLockfile(appsDir);
  assert.equal(lockfile.version, 1);
  assert.deepEqual(lockfile.apps.weather, {
    id: 'weather',
    name: 'Weather Helper',
    version: '1.2.3',
    category: 'utility',
    source: { kind: 'local', ref: srcDir },
    installedAt: '2026-12-14T10:00:00.000Z',
    integrity: installed.lockEntry.integrity,
  });

  // Preserved directories + stale file cleanup on reinstall.
  writeFileSync(join(installed.targetDir, 'stale.txt'), 'old');
  mkdirSync(join(installed.targetDir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(installed.targetDir, 'node_modules', 'pkg', 'index.js'), 'keep-nm');
  mkdirSync(join(installed.targetDir, '.qiuyue-cache', 'snap'), { recursive: true });
  writeFileSync(join(installed.targetDir, '.qiuyue-cache', 'snap', 'tmp.mjs'), 'keep-cache');

  await installAppPackage(srcDir, { appsDir });
  assert.equal(existsSync(join(installed.targetDir, 'stale.txt')), false);
  assert.equal(readFileSync(join(installed.targetDir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'keep-nm');
  assert.equal(readFileSync(join(installed.targetDir, '.qiuyue-cache', 'snap', 'tmp.mjs'), 'utf8'), 'keep-cache');
  assert.equal(existsSync(sentinelFile), false);

  // Refuses source/target overlap.
  await assert.rejects(
    () => installAppPackage(join(appsDir, 'weather'), { appsDir }),
    /overlaps/i,
  );
});

test('installAppPackage bundles index.ts via esbuild and runs npm install --omit=dev --ignore-scripts for declared dependencies', async t => {
  const dir = makeTempDir('qiuyue-pkg-ts-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const appsDir = join(dir, 'apps');
  const srcDir = join(dir, 'ts-app');
  writeSampleApp(srcDir, {
    id: 'ts-demo',
    name: 'TS Demo',
    entryKind: 'ts',
    dependencies: { 'fake-dep': '1.0.0' },
  });

  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const runner: CommandRunner = (command, args) => {
    calls.push({ command, args: [...args] });
    // Simulate npm installing fake-dep into targetDir/node_modules
    const prefixIdx = args.indexOf('--prefix');
    if (prefixIdx >= 0 && args[prefixIdx + 1]) {
      const target = args[prefixIdx + 1]!;
      mkdirSync(join(target, 'node_modules', 'fake-dep'), { recursive: true });
      writeFileSync(
        join(target, 'node_modules', 'fake-dep', 'package.json'),
        JSON.stringify({ name: 'fake-dep', version: '1.0.0' }),
      );
    }
    return { status: 0, stdout: 'installed\n', stderr: '' };
  };

  const result = await installAppPackage(srcDir, { appsDir, runCommand: runner });
  assert.equal(result.bundledFromTypeScript, true);
  assert.equal(result.installedDependencies, true);
  assert.ok(existsSync(join(result.targetDir, 'index.mjs')));
  assert.match(readFileSync(join(result.targetDir, 'index.mjs'), 'utf8'), /TS Demo/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.args[0], '--prefix');
  assert.equal(dirname(calls[0]!.args[1]!), appsDir);
  assert.match(basename(calls[0]!.args[1]!), /^\.ts-demo\.staging-[0-9a-f]{8}$/);
  assert.deepEqual(calls[0]!.args.slice(2), ['install', '--omit=dev', '--ignore-scripts']);
  assert.ok(existsSync(join(result.targetDir, 'node_modules', 'fake-dep', 'package.json')));
  assert.deepEqual(
    readdirSync(appsDir).filter(name => /staging-|backup-/.test(name)),
    [],
  );

  const listed = listInstalledPackages(appsDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.integrityOk, true);
});

// ============================================================================
// 2. Validation rejections, built-in shadowing, and symlink guards
// ============================================================================

test('installAppPackage rejects invalid manifests, bad catalogs, missing entrypoints, built-in shadowing, and symlinks', async t => {
  const dir = makeTempDir('qiuyue-pkg-reject-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');

  // Invalid apiVersion
  const badApiDir = join(dir, 'bad-api');
  writeSampleApp(badApiDir, { id: 'bad-api', apiVersion: 2 });
  await assert.rejects(() => installAppPackage(badApiDir, { appsDir }), /apiVersion: 3/);

  // Invalid catalog.json
  const badCatalogDir = join(dir, 'bad-catalog');
  writeSampleApp(badCatalogDir, { id: 'bad-catalog', includeCatalog: true, invalidCatalog: true });
  await assert.rejects(() => installAppPackage(badCatalogDir, { appsDir }), /readOnly must be a boolean/);

  // Missing entrypoint
  const noEntryDir = join(dir, 'no-entry');
  writeSampleApp(noEntryDir, { id: 'no-entry', entryKind: 'none' });
  await assert.rejects(() => installAppPackage(noEntryDir, { appsDir }), /missing an entrypoint/i);

  // Built-in ID shadowing via bare ID and via local directory
  await assert.rejects(() => installAppPackage('drawing', { appsDir }), /built-in/i);
  const shadowDir = join(dir, 'shadow-web-search');
  writeSampleApp(shadowDir, { id: 'web-search' });
  await assert.rejects(() => installAppPackage(shadowDir, { appsDir }), /shadows a built-in/i);

  // Symlink inside source directory
  const symlinkSrcDir = join(dir, 'symlink-src');
  writeSampleApp(symlinkSrcDir, { id: 'sym-app' });
  symlinkSync('/etc/hosts', join(symlinkSrcDir, 'leak.txt'));
  await assert.rejects(() => installAppPackage(symlinkSrcDir, { appsDir }), /symbolic link/i);

  // Symlink source directory itself
  const goodSrcDir = join(dir, 'good-src');
  writeSampleApp(goodSrcDir, { id: 'good-app' });
  const linkedSrc = join(dir, 'linked-good-src');
  symlinkSync(goodSrcDir, linkedSrc, 'dir');
  await assert.rejects(() => installAppPackage(linkedSrc, { appsDir }), /symlink/i);

  // Dangling symlink at targetDir
  mkdirSync(appsDir, { recursive: true });
  symlinkSync(join(dir, 'does-not-exist'), join(appsDir, 'good-app'), 'dir');
  await assert.rejects(() => installAppPackage(goodSrcDir, { appsDir }), /symlink/i);
  rmSync(join(appsDir, 'good-app'), { force: true });

  assert.deepEqual(listInstalledPackages(appsDir), []);
});

// ============================================================================
// 3. Archive (.tgz / .tar.gz) installation & path traversal / symlink rejection
// ============================================================================

test('installAppPackage installs valid .tgz and .tar.gz archives and rejects traversal, absolute paths, symlinks, and hardlinks', async t => {
  const dir = makeTempDir('qiuyue-pkg-tgz-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');

  // 3a. Valid .tgz with single top-level directory `package/`
  const staging = join(dir, 'stage-nested');
  writeSampleApp(join(staging, 'package'), {
    id: 'archive-nested',
    name: 'Archive Nested',
    version: '2.0.0',
    includeCatalog: true,
  });
  const nestedTgz = join(dir, 'archive-nested.tgz');
  const pack1 = spawnSync('tar', ['-czf', nestedTgz, '-C', staging, 'package'], { encoding: 'utf8' });
  assert.equal(pack1.status, 0, pack1.stderr);

  const tarCalls: Array<readonly string[]> = [];
  const tarSpy: CommandRunner = (command, args, opts) => {
    if (command === 'tar') tarCalls.push([...args]);
    const res = spawnSync(command, args, { cwd: opts?.cwd, env: opts?.env, encoding: 'utf8' });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', ...(res.error ? { error: res.error } : {}) };
  };
  const res1 = await installAppPackage(nestedTgz, { appsDir, runCommand: tarSpy });
  const extractCall = tarCalls.find(args => args.includes('-xzf'));
  assert.ok(extractCall, 'expected tar extraction call');
  assert.ok(extractCall.includes('--no-same-owner'));
  assert.ok(extractCall.includes('--no-same-permissions'));
  assert.equal(res1.id, 'archive-nested');
  assert.equal(res1.source.kind, 'archive');
  assert.equal(res1.source.ref, nestedTgz);
  assert.ok(existsSync(join(appsDir, 'archive-nested', 'index.mjs')));
  assert.ok(existsSync(join(appsDir, 'archive-nested', 'catalog.json')));

  // 3b. Valid .tar.gz with app.json directly at archive root
  const rootStage = join(dir, 'stage-root');
  writeSampleApp(rootStage, { id: 'archive-root', name: 'Archive Root', entryKind: 'js' });
  const rootTarGz = join(dir, 'archive-root.tar.gz');
  const pack2 = spawnSync('tar', ['-czf', rootTarGz, '-C', rootStage, 'app.json', 'index.js'], { encoding: 'utf8' });
  assert.equal(pack2.status, 0, pack2.stderr);

  const res2 = await installAppPackage(rootTarGz, { appsDir });
  assert.equal(res2.id, 'archive-root');
  assert.ok(existsSync(join(appsDir, 'archive-root', 'index.js')));

  // 3c. Reject path traversal (`../escape.txt`)
  const traversalTgz = join(dir, 'evil-traversal.tgz');
  writeFileSync(
    traversalTgz,
    buildCraftedTgz([
      { name: 'package/app.json', content: JSON.stringify({ id: 'evil-app', apiVersion: 3 }) },
      { name: 'package/index.mjs', content: 'export default { id: "evil-app", apiVersion: 3, setup() {} };\n' },
      { name: '../escape.txt', content: 'pwned' },
    ]),
  );
  await assert.rejects(() => installAppPackage(traversalTgz, { appsDir }), /path traversal/i);

  // 3d. Reject absolute path (`/etc/evil.txt`)
  const absTgz = join(dir, 'evil-abs.tgz');
  writeFileSync(
    absTgz,
    buildCraftedTgz([
      { name: '/etc/evil.txt', content: 'pwned' },
    ]),
  );
  await assert.rejects(() => installAppPackage(absTgz, { appsDir }), /absolute path/i);

  // 3e. Reject symlink entry inside tarball
  const symTgz = join(dir, 'evil-symlink.tgz');
  writeFileSync(
    symTgz,
    buildCraftedTgz([
      { name: 'package/app.json', content: JSON.stringify({ id: 'sym-tgz', apiVersion: 3 }) },
      { name: 'package/index.mjs', content: 'export default { id: "sym-tgz", apiVersion: 3, setup() {} };\n' },
      { name: 'package/leak', typeflag: '2', linkname: '/etc/passwd' },
    ]),
  );
  await assert.rejects(() => installAppPackage(symTgz, { appsDir }), /symbolic or hard links/i);

  // 3f. Reject hardlink entry inside tarball
  const hardTgz = join(dir, 'evil-hardlink.tgz');
  writeFileSync(
    hardTgz,
    buildCraftedTgz([
      { name: 'package/app.json', content: JSON.stringify({ id: 'hard-tgz', apiVersion: 3 }) },
      { name: 'package/index.mjs', content: 'export default { id: "hard-tgz", apiVersion: 3, setup() {} };\n' },
      { name: 'package/hard', typeflag: '1', linkname: 'package/app.json' },
    ]),
  );
  await assert.rejects(() => installAppPackage(hardTgz, { appsDir }), /symbolic or hard links/i);

  // 3g. Reject built-in shadowing inside tarball
  const shadowTgz = join(dir, 'shadow-gallery.tgz');
  writeFileSync(
    shadowTgz,
    buildCraftedTgz([
      { name: 'package/app.json', content: JSON.stringify({ id: 'gallery', apiVersion: 3 }) },
      { name: 'package/index.mjs', content: 'export default { id: "gallery", apiVersion: 3, setup() {} };\n' },
    ]),
  );
  await assert.rejects(() => installAppPackage(shadowTgz, { appsDir }), /shadows a built-in/i);

  const installedIds = listInstalledPackages(appsDir).map(item => item.id);
  assert.deepEqual(installedIds, ['archive-nested', 'archive-root']);
});

// ============================================================================
// 4. Mocked Git URL installation & URL hardening
// ============================================================================

test('installAppPackage installs from mocked git URLs and blocks credentials or unsafe protocols', async t => {
  const dir = makeTempDir('qiuyue-pkg-git-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');

  const seenCalls: Array<{ command: string; args: readonly string[]; envPrompt?: string }> = [];
  const mockGitRunner: CommandRunner = (command, args, options) => {
    seenCalls.push({ command, args: [...args], envPrompt: options?.env?.GIT_TERMINAL_PROMPT });
    assert.equal(command, 'git');
    const cloneDir = args[args.length - 1]!;
    writeSampleApp(cloneDir, {
      id: 'git-notes',
      name: 'Git Notes',
      version: '0.4.0',
      includeCatalog: true,
    });
    // Include .git metadata to ensure it is NOT copied into apps/git-notes.
    mkdirSync(join(cloneDir, '.git'), { recursive: true });
    writeFileSync(join(cloneDir, '.git', 'config'), '[core]\n');
    return { status: 0, stdout: 'Cloning...\n', stderr: '' };
  };

  const gitUrl = 'git+https://example.com/qiuyue/git-notes.git#v0.4.0';
  const installed = await installAppPackage(gitUrl, { appsDir, runCommand: mockGitRunner });
  assert.equal(installed.id, 'git-notes');
  assert.equal(installed.source.kind, 'git');
  assert.equal(installed.source.ref, gitUrl);
  assert.equal(existsSync(join(installed.targetDir, '.git')), false);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0]!.envPrompt, '0');
  assert.deepEqual(seenCalls[0]!.args.slice(0, 7), [
    'clone',
    '--depth',
    '1',
    '--no-recurse-submodules',
    '--branch',
    'v0.4.0',
    '--',
  ]);
  assert.equal(seenCalls[0]!.args[7], 'https://example.com/qiuyue/git-notes.git');

  // SSH URL (with username `git`, no password) is permitted.
  const sshInstalled = await installAppPackage('ssh://git@example.com/qiuyue/git-notes.git', {
    appsDir,
    runCommand: mockGitRunner,
  });
  assert.equal(sshInstalled.source.kind, 'git');
  assert.equal(sshInstalled.source.ref, 'ssh://git@example.com/qiuyue/git-notes.git');

  // Credential-bearing URLs and dangerous protocols/refs MUST be rejected before spawning git.
  await assert.rejects(
    () => installAppPackage('https://user:secret@example.com/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /must not embed credentials/i,
  );
  await assert.rejects(
    () => installAppPackage('git+https://ghp_secret_token@example.com/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /must not embed credentials/i,
  );
  await assert.rejects(
    () => installAppPackage('ssh://git:secret@example.com/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /must not embed a password/i,
  );
  await assert.rejects(
    () => installAppPackage('git+file:///etc/passwd', { appsDir, runCommand: mockGitRunner }),
    /Unsupported git URL protocol/i,
  );
  await assert.rejects(
    () => installAppPackage('ext::sh -c echo', { appsDir, runCommand: mockGitRunner }),
    /Invalid git URL|Unsupported/i,
  );
  await assert.rejects(
    () => installAppPackage('git+https://example.com/org/app.git?token=secret', { appsDir, runCommand: mockGitRunner }),
    /must not include query parameters/i,
  );
  await assert.rejects(
    () => installAppPackage('git+https://example.com/org/app.git#--upload-pack=evil', { appsDir, runCommand: mockGitRunner }),
    /Invalid git ref/i,
  );
  await assert.rejects(
    () => installAppPackage('ssh://-oProxyCommand=evil@example.com/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /starting with "-"/i,
  );
  await assert.rejects(
    () => installAppPackage('ssh://%2doProxyCommand=evil@example.com/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /starting with "-"/i,
  );
  await assert.rejects(
    () => installAppPackage('ssh://git@-oProxyCommand=evil/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /starting with "-"/i,
  );
  await assert.rejects(
    () => installAppPackage('ssh://git@%2dexample.com/org/app.git', { appsDir, runCommand: mockGitRunner }),
    /starting with "-"/i,
  );
  assert.equal(seenCalls.length, 2, 'rejected git URLs must never invoke git');
});

// ============================================================================
// 5. Lockfile integrity verification & tamper detection
// ============================================================================

test('listInstalledPackages verifies integrityOk true when clean, ignores runtime caches, and detects tampering', async t => {
  const dir = makeTempDir('qiuyue-pkg-integrity-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');
  const srcDir = join(dir, 'src-app');

  writeSampleApp(srcDir, { id: 'checker', name: 'Checker', version: '1.0.0' });
  await installAppPackage(srcDir, { appsDir });

  // Seed an untracked pre-lockfile app alongside it.
  writeSampleApp(join(appsDir, 'untracked'), { id: 'untracked', name: 'Untracked' });

  let list = listInstalledPackages(appsDir);
  const checkerClean = list.find(item => item.id === 'checker')!;
  const untracked = list.find(item => item.id === 'untracked')!;
  assert.equal(checkerClean.integrityOk, true);
  assert.equal(checkerClean.currentIntegrity, checkerClean.lock?.integrity);
  assert.equal(untracked.lock, undefined);
  assert.equal(untracked.integrityOk, null);

  // Changes inside preserved runtime dirs (node_modules, .qiuyue-cache) must NOT break integrity.
  mkdirSync(join(appsDir, 'checker', '.qiuyue-cache', 'run-1'), { recursive: true });
  writeFileSync(join(appsDir, 'checker', '.qiuyue-cache', 'run-1', 'snap.mjs'), 'temp');
  mkdirSync(join(appsDir, 'checker', 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(appsDir, 'checker', 'node_modules', 'dep', 'a.js'), 'dep');
  assert.equal(listInstalledPackages(appsDir).find(item => item.id === 'checker')!.integrityOk, true);

  // Tamper with index.mjs -> integrityOk becomes false.
  writeFileSync(join(appsDir, 'checker', 'index.mjs'), 'export default { id: "checker", apiVersion: 3, setup() { /* tampered */ } };\n');
  list = listInstalledPackages(appsDir);
  const tampered = list.find(item => item.id === 'checker')!;
  assert.equal(tampered.integrityOk, false);
  assert.notEqual(tampered.currentIntegrity, tampered.lock?.integrity);

  // Injecting a symlink inside installed app dir also marks integrityOk false with error.
  symlinkSync('/etc/hosts', join(appsDir, 'checker', 'sneaky-link'));
  const symlinked = listInstalledPackages(appsDir).find(item => item.id === 'checker')!;
  assert.equal(symlinked.integrityOk, false);
  assert.match(symlinked.integrityError ?? '', /symbolic link/i);
});

// ============================================================================
// 6. Upgrade workflow (`upgradeAppPackages`)
// ============================================================================

test('upgradeAppPackages re-installs recorded local/git sources, falls back to first-party packages, skips untracked custom apps, and guards against ID hijacking', async t => {
  const dir = makeTempDir('qiuyue-pkg-upgrade-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');
  const localSrc = join(dir, 'local-notes');

  // Install local app v1.0.0
  writeSampleApp(localSrc, { id: 'local-notes', version: '1.0.0' });
  const v1 = await installAppPackage(localSrc, { appsDir });

  // Update local source to v1.1.0
  writeSampleApp(localSrc, { id: 'local-notes', version: '1.1.0', extraFiles: { 'CHANGELOG.md': 'v1.1.0\n' } });

  // Seed a pre-lockfile first-party app (`music`) without a lock entry
  writeSampleApp(join(appsDir, 'music'), { id: 'music', version: '0.1.0' });

  // Seed an untracked custom app with no matching packages/<id>
  writeSampleApp(join(appsDir, 'custom-orphan'), { id: 'custom-orphan', version: '0.1.0' });

  const report = await upgradeAppPackages('all', {
    appsDir,
    outputDir: join(dir, 'out'),
  });

  assert.deepEqual(report.failed, []);
  assert.deepEqual(
    report.upgraded.map(item => item.id),
    ['local-notes', 'music'],
  );
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0]!.id, 'custom-orphan');

  const upgradedLocal = report.upgraded.find(item => item.id === 'local-notes')!;
  assert.equal(upgradedLocal.manifest.version, '1.1.0');
  assert.notEqual(upgradedLocal.lockEntry.integrity, v1.lockEntry.integrity);
  assert.ok(existsSync(join(appsDir, 'local-notes', 'CHANGELOG.md')));

  // Pre-lockfile `music` was upgraded from checkout packages/music and backfilled into lockfile!
  const lockfile = readAppsLockfile(appsDir);
  assert.equal(lockfile.apps.music?.source.kind, 'builtin-package');
  assert.equal(lockfile.apps.music?.source.ref, 'music');
  assert.equal(listInstalledPackages(appsDir).find(item => item.id === 'music')?.integrityOk, true);

  // Also test upgrading a mocked git-source app from its recorded git URL.
  let gitVersion = '1.0.0';
  const gitRunner: CommandRunner = (_command, args) => {
    const cloneDir = args[args.length - 1]!;
    writeSampleApp(cloneDir, { id: 'git-up', version: gitVersion });
    return { status: 0, stdout: '', stderr: '' };
  };
  await installAppPackage('https://example.com/org/git-up.git', { appsDir, runCommand: gitRunner });
  gitVersion = '2.0.0';
  const gitUpgraded = await upgradeAppPackages('git-up', { appsDir, runCommand: gitRunner });
  assert.equal(gitUpgraded.failed.length, 0);
  assert.equal(gitUpgraded.upgraded.length, 1);
  assert.equal(gitUpgraded.upgraded[0]!.manifest.version, '2.0.0');
  assert.equal(readAppsLockfile(appsDir).apps['git-up']?.version, '2.0.0');
  assert.equal(listInstalledPackages(appsDir).find(item => item.id === 'git-up')?.integrityOk, true);

  // Upstream ID hijacking guard: if localSrc changes its app.json id from local-notes to hijacked-id, upgrade fails safely.
  writeSampleApp(localSrc, { id: 'hijacked-id', version: '9.9.9' });
  const hijackAttempt = await upgradeAppPackages(['local-notes'], { appsDir });
  assert.equal(hijackAttempt.upgraded.length, 0);
  assert.equal(hijackAttempt.failed.length, 1);
  assert.match(hijackAttempt.failed[0]!.error, /expected app ID "local-notes"/i);
  assert.equal(existsSync(join(appsDir, 'hijacked-id')), false);
});

// ============================================================================
// 7. Safe uninstall (`removeAppPackage`) & data/SQLite preservation
// ============================================================================

test('removeAppPackage enforces config protection, validates targets, updates lockfile, and preserves data/apps and SQLite', async t => {
  const dir = makeTempDir('qiuyue-pkg-remove-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const appsDir = join(dir, 'apps');
  const dataDir = join(dir, 'data');
  const instanceDataDir = join(dataDir, 'apps', 'notes_main');
  mkdirSync(instanceDataDir, { recursive: true });
  writeFileSync(join(instanceDataDir, 'state.json'), '{"saved":true}\n');
  writeFileSync(join(dataDir, 'life.sqlite'), 'sqlite-bytes');

  const srcDir = join(dir, 'src-notes');
  writeSampleApp(srcDir, { id: 'notes', version: '1.0.0' });
  await installAppPackage(srcDir, { appsDir });

  const configPath = join(dir, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      appsDirectory: 'apps',
      appsDataDirectory: 'data/apps',
      apps: {
        notes_main: { app: 'notes', enabled: true },
        notes_backup: { app: 'notes', enabled: false },
      },
    }),
  );

  // Reject invalid / reserved / built-in IDs
  assert.throws(() => removeAppPackage('all', { appsDir }), /Invalid app ID/);
  assert.throws(() => removeAppPackage('../notes', { appsDir }), /Invalid app ID/);
  assert.throws(() => removeAppPackage('drawing', { appsDir }), /built-in/i);

  // Refuse while any instance (enabled or disabled) references `notes`
  assert.throws(
    () => removeAppPackage('notes', { configPath }),
    /still referenced by instance\(s\) notes_backup, notes_main in config\.json\. Remove those entries from config\.json first \(even disabled instances must resolve an installed app at startup\), or pass force: true\./,
  );
  assert.ok(existsSync(join(appsDir, 'notes', 'app.json')));

  // Disabling the instance is NOT enough: disabled instances are still resolved at startup
  writeFileSync(
    configPath,
    JSON.stringify({
      appsDirectory: 'apps',
      appsDataDirectory: 'data/apps',
      apps: {
        notes_main: { app: 'notes', enabled: false },
      },
    }),
  );
  assert.throws(
    () => removeAppPackage('notes', { configPath }),
    /still referenced by instance\(s\) notes_main in config\.json/,
  );
  assert.ok(existsSync(join(appsDir, 'notes', 'app.json')));

  // Removing the instance entry from config -> removal succeeds without force
  writeFileSync(
    configPath,
    JSON.stringify({
      appsDirectory: 'apps',
      appsDataDirectory: 'data/apps',
      apps: {},
    }),
  );
  const removed = removeAppPackage('notes', { configPath });
  assert.equal(removed.id, 'notes');
  assert.equal(removed.removedDir, join(appsDir, 'notes'));
  assert.equal(removed.removedLockEntry, true);
  assert.deepEqual(removed.activeInstances, []);
  assert.equal(existsSync(join(appsDir, 'notes')), false);
  assert.equal(readAppsLockfile(appsDir).apps.notes, undefined);

  // Data directory & SQLite history MUST remain completely untouched!
  assert.equal(readFileSync(join(instanceDataDir, 'state.json'), 'utf8'), '{"saved":true}\n');
  assert.equal(readFileSync(join(dataDir, 'life.sqlite'), 'utf8'), 'sqlite-bytes');

  // Re-install and test boolean singleton (true and false) protection and `force: true`
  await installAppPackage(srcDir, { appsDir });
  assert.throws(
    () => removeAppPackage('notes', { appsDir, configuredApps: { notes: true } }),
    /still referenced by instance\(s\) notes in config\.json/,
  );
  assert.throws(
    () => removeAppPackage('notes', { appsDir, configuredApps: { notes: false } }),
    /still referenced by instance\(s\) notes in config\.json/,
  );
  assert.throws(
    () => removeAppPackage('notes', { appsDir, configuredApps: { notes_implicit: { app: 'notes' } } }),
    /still referenced by instance\(s\) notes_implicit in config\.json/,
  );
  const forcedDisabled = removeAppPackage('notes', {
    appsDir,
    configuredApps: { notes: false },
    force: true,
  });
  assert.deepEqual(forcedDisabled.activeInstances, ['notes']);
  assert.equal(existsSync(join(appsDir, 'notes')), false);

  await installAppPackage(srcDir, { appsDir });
  const forced = removeAppPackage('notes', {
    appsDir,
    configuredApps: { notes_implicit: { app: 'notes' } },
    force: true,
  });
  assert.deepEqual(forced.activeInstances, ['notes_implicit']);
  assert.equal(existsSync(join(appsDir, 'notes')), false);
  assert.equal(readFileSync(join(instanceDataDir, 'state.json'), 'utf8'), '{"saved":true}\n');

  // Refuse symlink target and mismatched app.json target
  const outside = join(dir, 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(appsDir, 'sym-target'), 'dir');
  assert.throws(() => removeAppPackage('sym-target', { appsDir }), /symlink/i);

  mkdirSync(join(appsDir, 'mismatch'), { recursive: true });
  writeFileSync(join(appsDir, 'mismatch', 'app.json'), JSON.stringify({ id: 'other', apiVersion: 3 }));
  assert.throws(() => removeAppPackage('mismatch', { appsDir }), /does not match "mismatch"/);
});

// ============================================================================
// 8. Compatibility with `scripts/install-app.mjs` & checkout first-party packages
// ============================================================================

test('scripts/install-app.mjs and src/app-pkg.ts share 100% consistent lockfile and integrity hashes', async t => {
  const dir = makeTempDir('qiuyue-pkg-compat-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');

  const available = listAvailableBuiltinPackages();
  const ids = available.map(item => item.id);
  for (const expected of ['discord', 'telegram', 'qq-bot', 'local-chat', 'bilibili', 'xiaohongshu', 'music', 'voice-tts', 'mcp-bridge']) {
    assert.ok(ids.includes(expected), `expected first-party package "${expected}"`);
  }
  assert.equal(ids.includes('snowluma'), false, 'snowluma must no longer ship as a first-party package in the main repo');
  assert.equal(available.find(item => item.id === 'qq-bot')?.isolatedDependencies, false);
  assert.equal(available.find(item => item.id === 'music')?.isolatedDependencies, false);

  // 1. Install via scripts/install-app.mjs directly
  const scriptRes = await installApp('music', {
    appsDir,
    outputDir: join(dir, 'out-script', 'music'),
  });
  assert.equal(scriptRes.targetDir, join(appsDir, 'music'));
  assert.equal(scriptRes.lockEntry.source.kind, 'builtin-package');
  assert.equal(scriptRes.lockEntry.source.ref, 'music');

  // Verify src/app-pkg.ts reads the lockfile written by scripts/install-app.mjs with matching integrity!
  const installedViaScript = listInstalledPackages(appsDir);
  assert.equal(installedViaScript.length, 1);
  assert.equal(installedViaScript[0]!.id, 'music');
  assert.equal(installedViaScript[0]!.integrityOk, true);
  assert.equal(installedViaScript[0]!.currentIntegrity, computeAppIntegrity(scriptRes.targetDir));
  assert.equal(installedViaScript[0]!.lock?.integrity, scriptRes.lockEntry.integrity);

  // 2. Install via src/app-pkg.ts `installAppPackage('music', ...)`
  const pkgRes = await installAppPackage('music', {
    appsDir,
    outputDir: join(dir, 'out-pkg', 'music'),
  });
  assert.equal(pkgRes.id, 'music');
  assert.equal(pkgRes.source.kind, 'builtin-package');
  assert.equal(pkgRes.source.ref, 'music');
  assert.equal(listInstalledPackages(appsDir)[0]!.integrityOk, true);
});

test('installAppPackage stages upgrades atomically, re-runs npm install when dependency ranges change, and rolls back cleanly on failure', async t => {
  const dir = makeTempDir('qiuyue-pkg-atomic-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const appsDir = join(dir, 'apps');
  const srcDir = join(dir, 'widget-src');
  const targetDir = join(appsDir, 'widget');
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  const noTempDirs = () =>
    assert.deepEqual(
      readdirSync(appsDir).filter(name => name.includes('.staging-') || name.includes('.backup-')),
      [],
    );

  // 1. Install v1.0.0 with a caret dependency range.
  writeSampleApp(srcDir, {
    id: 'widget',
    name: 'Widget',
    version: '1.0.0',
    dependencies: { 'dep-a': '^1.0.0' },
    extraFiles: { 'old.txt': 'v1-only\n' },
  });
  let npmCalls = 0;
  const installV1Runner: CommandRunner = (_cmd, args) => {
    npmCalls++;
    const prefix = args[args.indexOf('--prefix') + 1]!;
    mkdirSync(join(prefix, 'node_modules', 'dep-a'), { recursive: true });
    writeFileSync(join(prefix, 'node_modules', 'dep-a', 'package.json'), JSON.stringify({ name: 'dep-a', version: '1.0.0' }));
    writeFileSync(join(prefix, 'node_modules', 'dep-a', 'marker.txt'), 'dep-a-v1');
    return { status: 0, stdout: 'ok\n', stderr: '' };
  };
  await installAppPackage(srcDir, { appsDir, runCommand: installV1Runner, now: () => '2026-12-15T00:00:00.000Z' });
  assert.equal(npmCalls, 1);
  mkdirSync(join(targetDir, '.qiuyue-cache'), { recursive: true });
  writeFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'cache-v1');
  noTempDirs();

  // 2. Reinstall with unchanged dependencies skips npm install and preserves runtime dirs.
  writeSampleApp(srcDir, {
    id: 'widget',
    name: 'Widget',
    version: '1.0.1',
    dependencies: { 'dep-a': '^1.0.0' },
    extraFiles: { 'old.txt': 'v1-only\n' },
  });
  const skippedRes = await installAppPackage(srcDir, {
    appsDir,
    runCommand: () => {
      throw new Error('npm install must be skipped when dependencies are unchanged and satisfied');
    },
    now: () => '2026-12-15T01:00:00.000Z',
  });
  assert.equal(skippedRes.installedDependencies, false);
  noTempDirs();

  const lockBeforeFailure = readFileSync(lockPath, 'utf8');
  const manifestBeforeFailure = readFileSync(join(targetDir, 'app.json'), 'utf8');
  const indexBeforeFailure = readFileSync(join(targetDir, 'index.mjs'), 'utf8');

  // 3. Upgrade to v2.0.0 with a changed caret range fails during npm install -> full rollback.
  rmSync(join(srcDir, 'old.txt'));
  writeSampleApp(srcDir, {
    id: 'widget',
    name: 'Widget',
    version: '2.0.0',
    dependencies: { 'dep-a': '^2.0.0' },
    extraFiles: { 'new.txt': 'v2-only\n' },
  });
  let observedDuringNpm = false;
  const failingRunner: CommandRunner = (_cmd, args) => {
    npmCalls++;
    const prefix = args[args.indexOf('--prefix') + 1]!;
    assert.notEqual(prefix, targetDir);
    assert.equal(dirname(prefix), appsDir);
    assert.match(basename(prefix), /^\.widget\.staging-[0-9a-f]{8}$/);
    // Hidden staging directory must be ignored by listInstalledPackages while install is in flight.
    assert.deepEqual(listInstalledPackages(appsDir).map(item => item.id), ['widget']);
    assert.equal(readFileSync(join(targetDir, 'app.json'), 'utf8'), manifestBeforeFailure);
    assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-a-v1');
    // Simulate npm partially writing node_modules before failing.
    mkdirSync(join(prefix, 'node_modules', 'dep-a'), { recursive: true });
    writeFileSync(join(prefix, 'node_modules', 'dep-a', 'marker.txt'), 'half-written');
    assert.equal(readFileSync(lockPath, 'utf8'), lockBeforeFailure);
    observedDuringNpm = true;
    return { status: 1, stdout: '', stderr: 'registry timeout' };
  };
  await assert.rejects(
    () => installAppPackage(srcDir, { appsDir, runCommand: failingRunner, now: () => '2026-12-15T02:00:00.000Z' }),
    /registry timeout/,
  );
  assert.equal(observedDuringNpm, true, 'changing a caret dependency range must trigger npm install');
  assert.equal(npmCalls, 2);

  // Previous working version, node_modules, .qiuyue-cache, and lockfile remain intact with zero leftover temp dirs.
  assert.equal(readFileSync(join(targetDir, 'app.json'), 'utf8'), manifestBeforeFailure);
  assert.equal(readFileSync(join(targetDir, 'index.mjs'), 'utf8'), indexBeforeFailure);
  assert.equal(readFileSync(join(targetDir, 'old.txt'), 'utf8'), 'v1-only\n');
  assert.equal(existsSync(join(targetDir, 'new.txt')), false);
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-a-v1');
  assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
  assert.equal(readFileSync(lockPath, 'utf8'), lockBeforeFailure);
  const listedAfterRollback = listInstalledPackages(appsDir);
  assert.equal(listedAfterRollback.length, 1);
  assert.equal(listedAfterRollback[0]!.integrityOk, true);
  noTempDirs();

  // 4. Fresh install failing during npm install leaves no target dir, lockfile entry, or temp dirs.
  const freshSrc = join(dir, 'fresh-fail-src');
  writeSampleApp(freshSrc, { id: 'fresh-fail', dependencies: { 'dep-x': '1.0.0' } });
  await assert.rejects(
    () => installAppPackage(freshSrc, { appsDir, runCommand: () => ({ status: 1, stdout: '', stderr: 'offline' }) }),
    /offline/,
  );
  assert.equal(existsSync(join(appsDir, 'fresh-fail')), false);
  assert.equal(readFileSync(lockPath, 'utf8'), lockBeforeFailure);
  noTempDirs();

  // 5. Retrying the v2.0.0 upgrade when npm succeeds swaps atomically and updates lockfile.
  const installV2Runner: CommandRunner = (_cmd, args) => {
    npmCalls++;
    const prefix = args[args.indexOf('--prefix') + 1]!;
    mkdirSync(join(prefix, 'node_modules', 'dep-a'), { recursive: true });
    writeFileSync(join(prefix, 'node_modules', 'dep-a', 'package.json'), JSON.stringify({ name: 'dep-a', version: '2.0.0' }));
    writeFileSync(join(prefix, 'node_modules', 'dep-a', 'marker.txt'), 'dep-a-v2');
    return { status: 0, stdout: 'ok\n', stderr: '' };
  };
  const upgraded = await installAppPackage(srcDir, { appsDir, runCommand: installV2Runner, now: () => '2026-12-15T03:00:00.000Z' });
  assert.equal(upgraded.installedDependencies, true);
  assert.equal(upgraded.manifest.version, '2.0.0');
  assert.equal(existsSync(join(targetDir, 'old.txt')), false);
  assert.equal(readFileSync(join(targetDir, 'new.txt'), 'utf8'), 'v2-only\n');
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-a-v2');
  assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
  assert.equal(readAppsLockfile(appsDir).apps.widget?.version, '2.0.0');
  assert.equal(listInstalledPackages(appsDir)[0]!.integrityOk, true);
  noTempDirs();
});

test('installAppPackage keeps backupDir until lockfile commit and rolls back upgrades and fresh installs on lockfile failure', async t => {
  const dir = makeTempDir('qiuyue-pkg-lock-rollback-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const appsDir = join(dir, 'apps');
  const srcDir = join(dir, 'widget-src');
  const targetDir = join(appsDir, 'widget');
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  const noTempDirs = () =>
    assert.deepEqual(
      readdirSync(appsDir).filter(name => name.includes('.staging-') || name.includes('.backup-')),
      [],
    );

  // 1. Fresh install failing after swap when lockfile becomes a directory removes targetDir cleanly.
  writeSampleApp(srcDir, { id: 'widget', version: '1.0.0', extraFiles: { 'old.txt': 'v1\n' } });
  await assert.rejects(
    () =>
      installAppPackage(srcDir, {
        appsDir,
        now: () => {
          assert.equal(existsSync(join(targetDir, 'app.json')), true, 'swap should already have occurred before lockfile write');
          mkdirSync(lockPath);
          return '2026-12-15T00:00:00.000Z';
        },
      }),
    /must be a regular file/i,
  );
  assert.equal(existsSync(targetDir), false);
  noTempDirs();
  rmSync(lockPath, { recursive: true, force: true });

  // 2. Install v1.0.0 with preserved node_modules and .qiuyue-cache.
  await installAppPackage(srcDir, { appsDir, now: () => '2026-12-15T01:00:00.000Z' });
  mkdirSync(join(targetDir, 'node_modules', 'dep-a'), { recursive: true });
  writeFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'nm-v1');
  mkdirSync(join(targetDir, '.qiuyue-cache'), { recursive: true });
  writeFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'cache-v1');
  const lockV1 = readFileSync(lockPath, 'utf8');

  // 3. Upgrade to v2.0.0 fails during lockfile commit -> restores backupDir AND moved preserved dirs.
  rmSync(join(srcDir, 'old.txt'));
  writeSampleApp(srcDir, { id: 'widget', version: '2.0.0', extraFiles: { 'new.txt': 'v2\n' } });
  let sawBackupDuringCommit = false;
  await assert.rejects(
    () =>
      installAppPackage(srcDir, {
        appsDir,
        now: () => {
          assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '2.0.0');
          sawBackupDuringCommit = readdirSync(appsDir).some(name => /^\.widget\.backup-[0-9a-f]{8}$/.test(name));
          writeFileSync(lockPath, '{corrupt-json');
          return '2026-12-15T02:00:00.000Z';
        },
      }),
    /Invalid JSON/i,
  );
  assert.equal(sawBackupDuringCommit, true, 'backupDir must be retained until lockfile commit finishes');
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.0');
  assert.equal(readFileSync(join(targetDir, 'old.txt'), 'utf8'), 'v1\n');
  assert.equal(existsSync(join(targetDir, 'new.txt')), false);
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'nm-v1');
  assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
  noTempDirs();

  // 4. Upgrade with freshly installed node_modules failing at lockfile commit keeps v1 node_modules from backupDir.
  writeFileSync(lockPath, lockV1);
  writeSampleApp(srcDir, {
    id: 'widget',
    version: '3.0.0',
    dependencies: { 'dep-a': '^2.0.0' },
  });
  await assert.rejects(
    () =>
      installAppPackage(srcDir, {
        appsDir,
        runCommand: (_cmd, args) => {
          const prefix = args[args.indexOf('--prefix') + 1]!;
          mkdirSync(join(prefix, 'node_modules', 'dep-a'), { recursive: true });
          writeFileSync(join(prefix, 'node_modules', 'dep-a', 'marker.txt'), 'nm-v3');
          return { status: 0, stdout: '', stderr: '' };
        },
        now: () => {
          rmSync(lockPath, { force: true });
          mkdirSync(lockPath);
          return '2026-12-15T03:00:00.000Z';
        },
      }),
    /must be a regular file/i,
  );
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.0');
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'nm-v1');
  assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
  noTempDirs();
});

test('scripts/install-app.mjs uses atomic staging, --ignore-scripts, order-independent dependenciesEqual, and rolls back on failure', async t => {
  const dir = makeTempDir('qiuyue-script-atomic-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeRepo = join(dir, 'repo');
  mkdirSync(join(fakeRepo, 'scripts'), { recursive: true });
  mkdirSync(join(fakeRepo, 'packages', 'demo', 'node_modules', 'dep-a'), { recursive: true });
  mkdirSync(join(fakeRepo, 'packages', 'demo', 'node_modules', 'dep-b'), { recursive: true });
  symlinkSync(resolve('node_modules'), join(fakeRepo, 'node_modules'), 'dir');
  copyFileSync(resolve('scripts/install-app.mjs'), join(fakeRepo, 'scripts/install-app.mjs'));

  writeFileSync(
    join(fakeRepo, 'packages', 'demo', 'app.json'),
    JSON.stringify({ id: 'demo', apiVersion: 3, name: 'Demo', version: '1.0.0', category: 'utility' }),
  );
  writeFileSync(join(fakeRepo, 'packages', 'demo', 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
  writeFileSync(join(fakeRepo, 'packages', 'demo', 'node_modules', 'dep-a', 'package.json'), JSON.stringify({ name: 'dep-a', version: '1.0.0' }));
  writeFileSync(join(fakeRepo, 'packages', 'demo', 'node_modules', 'dep-b', 'package.json'), JSON.stringify({ name: 'dep-b', version: '1.0.0' }));

  const buildSpecPath = join(dir, 'build-spec.json');
  writeFileSync(
    join(fakeRepo, 'packages', 'build.mjs'),
    `import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function packageApp(id, outputDir) {
  const spec = JSON.parse(readFileSync(${JSON.stringify(buildSpecPath)}, 'utf8'));
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'app.json'), JSON.stringify({ id, apiVersion: 3, name: 'Demo', version: spec.version, category: 'utility' }));
  writeFileSync(join(outputDir, 'index.mjs'), \`export default { version: \${JSON.stringify(spec.version)} };\\n\`);
  if (spec.dependencies !== undefined) {
    writeFileSync(join(outputDir, 'package.json'), JSON.stringify({ name: id, version: spec.version, dependencies: spec.dependencies }));
  }
  for (const [name, content] of Object.entries(spec.extra ?? {})) {
    writeFileSync(join(outputDir, name), content);
  }
}
`,
  );

  const scriptMod = (await import(pathToFileURL(join(fakeRepo, 'scripts/install-app.mjs')).href)) as {
    installApp: (id: string, opts?: Record<string, unknown>) => Promise<{
      targetDir: string;
      lockEntry: { source: { kind: string; ref: string }; version?: string };
      installedDependencies?: boolean;
    }>;
  };
  const appsDir = join(dir, 'apps');
  const targetDir = join(appsDir, 'demo');
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  const noTempDirs = () =>
    assert.deepEqual(
      readdirSync(appsDir).filter(name => name.includes('.staging-') || name.includes('.backup-')),
      [],
    );

  // 1. Fresh install via installAppPackage bridge runs npm --prefix <stagingDir> install --omit=dev --ignore-scripts.
  writeFileSync(
    buildSpecPath,
    JSON.stringify({
      version: '1.0.0',
      dependencies: { 'dep-a': '^1.0.0', 'dep-b': '^1.0.0' },
      extra: { 'old.txt': 'v1' },
    }),
  );
  const seenNpmArgs: Array<readonly string[]> = [];
  const first = await installAppPackage('demo', {
    repoRoot: fakeRepo,
    appsDir,
    now: () => '2026-12-15T00:00:00.000Z',
    runCommand: (_cmd, args) => {
      seenNpmArgs.push(args);
      const prefix = args[args.indexOf('--prefix') + 1]!;
      assert.notEqual(prefix, targetDir);
      assert.match(basename(prefix), /^\.demo\.staging-[0-9a-f]{8}$/);
      assert.ok(args.includes('--omit=dev'));
      assert.ok(args.includes('--ignore-scripts'));
      for (const dep of ['dep-a', 'dep-b']) {
        mkdirSync(join(prefix, 'node_modules', dep), { recursive: true });
        writeFileSync(join(prefix, 'node_modules', dep, 'package.json'), JSON.stringify({ name: dep, version: '1.0.0' }));
        writeFileSync(join(prefix, 'node_modules', dep, 'marker.txt'), `${dep}-v1`);
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(seenNpmArgs.length, 1);
  assert.deepEqual(first.source, { kind: 'builtin-package', ref: 'demo' });
  assert.equal(first.installedDependencies, true);
  mkdirSync(join(targetDir, '.qiuyue-cache'), { recursive: true });
  writeFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'cache-v1');
  noTempDirs();

  // 2. Reinstall with reordered identical dependencies skips npm install and preserves runtime dirs.
  writeFileSync(
    buildSpecPath,
    JSON.stringify({
      version: '1.0.1',
      dependencies: { 'dep-b': '^1.0.0', 'dep-a': '^1.0.0' },
      extra: { 'old.txt': 'v1' },
    }),
  );
  const second = await installAppPackage('demo', {
    repoRoot: fakeRepo,
    appsDir,
    now: () => '2026-12-15T01:00:00.000Z',
    runCommand: () => {
      throw new Error('npm install must be skipped for reordered equal dependencies');
    },
  });
  assert.equal(second.installedDependencies, false);
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-a-v1');
  assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
  noTempDirs();

  // 3. Changed caret range triggering a failing npm install leaves v1.0.1 intact.
  const lockBeforeFail = readFileSync(lockPath, 'utf8');
  writeFileSync(
    buildSpecPath,
    JSON.stringify({
      version: '2.0.0',
      dependencies: { 'dep-a': '^2.0.0', 'dep-b': '^1.0.0' },
      extra: { 'new.txt': 'v2' },
    }),
  );
  await assert.rejects(
    () =>
      scriptMod.installApp('demo', {
        appsDir,
        runNpm: (args: string[]) => {
          assert.ok(args.includes('--ignore-scripts'));
          assert.match(basename(args[args.indexOf('--prefix') + 1]!), /^\.demo\.staging-[0-9a-f]{8}$/);
          assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.1');
          throw new Error('npm failed');
        },
      }),
    /npm failed/,
  );
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.1');
  assert.equal(existsSync(join(targetDir, 'new.txt')), false);
  assert.equal(readFileSync(join(targetDir, 'old.txt'), 'utf8'), 'v1');
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-a-v1');
  assert.equal(readFileSync(lockPath, 'utf8'), lockBeforeFail);
  noTempDirs();

  // 4. Lockfile commit failure after swap rolls back targetDir, backupDir, and moved preserved dirs.
  writeFileSync(
    buildSpecPath,
    JSON.stringify({
      version: '1.0.2',
      dependencies: { 'dep-a': '^1.0.0', 'dep-b': '^1.0.0' },
      extra: { 'new.txt': 'v102' },
    }),
  );
  let sawBackup = false;
  await assert.rejects(
    () =>
      scriptMod.installApp('demo', {
        appsDir,
        now: () => {
          sawBackup = readdirSync(appsDir).some(name => /^\.demo\.backup-[0-9a-f]{8}$/.test(name));
          writeFileSync(lockPath, '{broken');
          return '2026-12-15T02:00:00.000Z';
        },
      }),
    /Invalid JSON/i,
  );
  assert.equal(sawBackup, true);
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.1');
  assert.equal(existsSync(join(targetDir, 'new.txt')), false);
  assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-a-v1');
  assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
  noTempDirs();
  writeFileSync(lockPath, lockBeforeFail);
});

test('scripts/install-app.mjs and installAppPackage validate staged app.json and catalog.json before swapping or locking', async t => {
  const dir = makeTempDir('qiuyue-script-validate-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeRepo = join(dir, 'repo');
  mkdirSync(join(fakeRepo, 'scripts'), { recursive: true });
  mkdirSync(join(fakeRepo, 'packages', 'demo', 'node_modules', 'dep-a'), { recursive: true });
  symlinkSync(resolve('node_modules'), join(fakeRepo, 'node_modules'), 'dir');
  copyFileSync(resolve('scripts/install-app.mjs'), join(fakeRepo, 'scripts/install-app.mjs'));

  writeFileSync(
    join(fakeRepo, 'packages', 'demo', 'app.json'),
    JSON.stringify({ id: 'demo', apiVersion: 3, name: 'Demo', version: '1.0.0', category: 'utility' }),
  );
  writeFileSync(join(fakeRepo, 'packages', 'demo', 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
  writeFileSync(join(fakeRepo, 'packages', 'demo', 'node_modules', 'dep-a', 'package.json'), JSON.stringify({ name: 'dep-a', version: '1.0.0' }));

  const buildSpecPath = join(dir, 'build-spec.json');
  writeFileSync(
    join(fakeRepo, 'packages', 'build.mjs'),
    `import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function packageApp(id, outputDir) {
  const spec = JSON.parse(readFileSync(${JSON.stringify(buildSpecPath)}, 'utf8'));
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'app.json'), JSON.stringify(spec.manifest ?? { id, apiVersion: 3, name: 'Demo', version: spec.version, category: 'utility' }));
  if (!spec.omitEntry) {
    writeFileSync(join(outputDir, 'index.mjs'), \`export default { version: \${JSON.stringify(spec.version)} };\\n\`);
  }
  if (spec.dependencies !== undefined) {
    writeFileSync(join(outputDir, 'package.json'), JSON.stringify({ name: id, version: spec.version, dependencies: spec.dependencies }));
  }
  if (spec.catalog !== undefined) {
    writeFileSync(join(outputDir, 'catalog.json'), JSON.stringify(spec.catalog));
  }
}
`,
  );

  const scriptMod = (await import(pathToFileURL(join(fakeRepo, 'scripts/install-app.mjs')).href)) as {
    installApp: (id: string, opts?: Record<string, unknown>) => Promise<{ targetDir: string }>;
  };
  const appsDir = join(dir, 'apps');
  const targetDir = join(appsDir, 'demo');
  const lockPath = join(appsDir, APPS_LOCKFILE_NAME);
  const validCatalog = {
    actions: [{ name: 'ping', readOnly: true, recordResult: false, inputSchema: { type: 'object', properties: {} } }],
  };
  const invalidCatalog = {
    actions: [{ name: 'ping', readOnly: true, recordResult: 'false', inputSchema: { type: 'object', properties: {} } }],
  };

  // Install valid 1.0.0 baseline
  writeFileSync(
    buildSpecPath,
    JSON.stringify({ version: '1.0.0', dependencies: { 'dep-a': '^1.0.0' }, catalog: validCatalog }),
  );
  await installAppPackage('demo', {
    repoRoot: fakeRepo,
    appsDir,
    now: () => '2026-12-15T00:00:00.000Z',
    runCommand: (_cmd, args) => {
      const prefix = args[args.indexOf('--prefix') + 1]!;
      mkdirSync(join(prefix, 'node_modules', 'dep-a'), { recursive: true });
      writeFileSync(join(prefix, 'node_modules', 'dep-a', 'package.json'), JSON.stringify({ name: 'dep-a', version: '1.0.0' }));
      writeFileSync(join(prefix, 'node_modules', 'dep-a', 'marker.txt'), 'dep-v1');
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  mkdirSync(join(targetDir, '.qiuyue-cache'), { recursive: true });
  writeFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'cache-v1');
  const lockBefore = readFileSync(lockPath, 'utf8');
  const catalogBefore = readFileSync(join(targetDir, 'catalog.json'), 'utf8');

  const assertV1Intact = () => {
    assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.0');
    assert.equal(readFileSync(join(targetDir, 'catalog.json'), 'utf8'), catalogBefore);
    assert.equal(readFileSync(join(targetDir, 'node_modules', 'dep-a', 'marker.txt'), 'utf8'), 'dep-v1');
    assert.equal(readFileSync(join(targetDir, '.qiuyue-cache', 'state.json'), 'utf8'), 'cache-v1');
    assert.equal(readFileSync(lockPath, 'utf8'), lockBefore);
    assert.deepEqual(
      readdirSync(appsDir).filter(name => name.includes('.staging-') || name.includes('.backup-')),
      [],
    );
  };

  // 1. Built-in fallback validator (fakeRepo has no dist/app-manifest.js) rejects recordResult: "false" before npm/swap.
  writeFileSync(
    buildSpecPath,
    JSON.stringify({ version: '2.0.0', dependencies: { 'dep-a': '^2.0.0' }, catalog: invalidCatalog }),
  );
  await assert.rejects(
    () =>
      scriptMod.installApp('demo', {
        appsDir,
        runNpm: () => {
          throw new Error('npm install must not run when staged catalog validation fails');
        },
      }),
    /recordResult must be a boolean/i,
  );
  assertV1Intact();

  // 2. installAppPackage bridge passes validateStaged and still validates present catalog.json even when allowMissingCatalog is true.
  await assert.rejects(
    () =>
      installAppPackage('demo', {
        repoRoot: fakeRepo,
        appsDir,
        allowMissingCatalog: true,
        runCommand: () => {
          throw new Error('npm install must not run when staged catalog validation fails');
        },
      }),
    /recordResult must be a boolean/i,
  );
  assertV1Intact();

  // 3. Explicit async validateStaged callback rejects before swap and preserves v1.0.0.
  writeFileSync(
    buildSpecPath,
    JSON.stringify({ version: '2.0.1', dependencies: { 'dep-a': '^2.0.0' }, catalog: validCatalog }),
  );
  let validatedStagedDir: string | undefined;
  await assert.rejects(
    () =>
      scriptMod.installApp('demo', {
        appsDir,
        validateStaged: async (stagedDir: string) => {
          validatedStagedDir = stagedDir;
          assert.match(basename(stagedDir), /^\.demo\.staging-[0-9a-f]{8}$/);
          throw new Error('custom staged validation rejected');
        },
        runNpm: () => {
          throw new Error('npm install must not run when validateStaged throws');
        },
      }),
    /custom staged validation rejected/,
  );
  assert.ok(validatedStagedDir);
  assert.equal(existsSync(validatedStagedDir), false);
  assertV1Intact();
});

test('scripts/install-app.mjs prefers live src/app-manifest.ts over stale dist/ and rejects invalid manifest permissions without dist/', async t => {
  const dir = makeTempDir('qiuyue-script-src-manifest-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeRepo = join(dir, 'repo');
  mkdirSync(join(fakeRepo, 'scripts'), { recursive: true });
  mkdirSync(join(fakeRepo, 'src'), { recursive: true });
  mkdirSync(join(fakeRepo, 'dist'), { recursive: true });
  mkdirSync(join(fakeRepo, 'packages', 'demo'), { recursive: true });
  symlinkSync(resolve('node_modules'), join(fakeRepo, 'node_modules'), 'dir');
  copyFileSync(resolve('scripts/install-app.mjs'), join(fakeRepo, 'scripts/install-app.mjs'));
  copyFileSync(resolve('src/app-manifest.ts'), join(fakeRepo, 'src/app-manifest.ts'));
  // Simulate a stale pre-upgrade dist/app-manifest.js that rejects category: "bridge".
  writeFileSync(
    join(fakeRepo, 'dist', 'app-manifest.js'),
    `export function loadAppManifestFromDir() { throw new Error('STALE DIST: invalid category "bridge"'); }
export function loadAppCatalogFromDir() { return undefined; }
`,
  );

  writeFileSync(
    join(fakeRepo, 'packages', 'demo', 'app.json'),
    JSON.stringify({ id: 'demo', apiVersion: 3, name: 'Demo', version: '1.0.0', category: 'bridge' }),
  );
  const buildSpecPath = join(dir, 'build-spec.json');
  writeFileSync(
    join(fakeRepo, 'packages', 'build.mjs'),
    `import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function packageApp(id, outputDir) {
  const spec = JSON.parse(readFileSync(${JSON.stringify(buildSpecPath)}, 'utf8'));
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'app.json'), JSON.stringify(spec.manifest));
  writeFileSync(join(outputDir, 'index.mjs'), \`export default { version: \${JSON.stringify(spec.manifest.version)} };\\n\`);
}
`,
  );

  const scriptMod = (await import(pathToFileURL(join(fakeRepo, 'scripts/install-app.mjs')).href)) as {
    installApp: (id: string, opts?: Record<string, unknown>) => Promise<{ targetDir: string }>;
  };
  const appsDir = join(dir, 'apps');
  const targetDir = join(appsDir, 'demo');

  // 1. Stale dist/ must be ignored when live src/app-manifest.ts is present: category "bridge" succeeds.
  writeFileSync(
    buildSpecPath,
    JSON.stringify({ manifest: { id: 'demo', apiVersion: 3, name: 'Demo', version: '1.0.0', category: 'bridge' } }),
  );
  await scriptMod.installApp('demo', { appsDir, allowMissingCatalog: true, now: () => '2026-12-15T00:00:00.000Z' });
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.0');

  // 2. Without dist/, live src/app-manifest.ts rejects invalid permissions.history: "read" before swap, keeping v1.0.0.
  rmSync(join(fakeRepo, 'dist'), { recursive: true, force: true });
  writeFileSync(
    buildSpecPath,
    JSON.stringify({
      manifest: {
        id: 'demo',
        apiVersion: 3,
        name: 'Demo',
        version: '2.0.0',
        category: 'bridge',
        permissions: { history: 'read' },
      },
    }),
  );
  await assert.rejects(
    () => scriptMod.installApp('demo', { appsDir, allowMissingCatalog: true }),
    /permissions\.history/i,
  );
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'app.json'), 'utf8')).version, '1.0.0');
  assert.deepEqual(
    readdirSync(appsDir).filter(name => name.includes('.staging-') || name.includes('.backup-')),
    [],
  );
});

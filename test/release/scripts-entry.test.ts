import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainScript, stripWindowsVerbatimPrefix } from '../../scripts/main-module.mjs';
import { assertDarwinBundleRuntimeReady, assertStagedRuntimeReady } from '../../scripts/pack-desktop-portable.mjs';
import { renderEnglishHtml } from '../../scripts/build-website-en.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('isMainScript handles Windows verbatim/casing, POSIX case sensitivity, symlinks, and imports', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-main-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\C:\\Repo\\scripts\\build-nsis-ui.mjs', 'win32'),
    'C:\\Repo\\scripts\\build-nsis-ui.mjs',
  );
  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\UNC\\server\\share\\scripts\\build-nsis-ui.mjs', 'win32'),
    '\\\\server\\share\\scripts\\build-nsis-ui.mjs',
  );
  assert.equal(
    stripWindowsVerbatimPrefix('\\\\?\\C:\\Repo\\scripts\\build-nsis-ui.mjs', 'linux'),
    '\\\\?\\C:\\Repo\\scripts\\build-nsis-ui.mjs',
  );

  const identityRealpath = (p: string) => p;
  assert.equal(
    isMainScript(
      'file:///C:/Repo/scripts/build-nsis-ui.mjs',
      'c:\\repo\\scripts\\build-nsis-ui.mjs',
      'win32',
      identityRealpath,
    ),
    true,
  );
  assert.equal(
    isMainScript(
      'file:///C:/Repo/scripts/build-nsis-ui.mjs',
      '\\\\?\\C:\\Repo\\Scripts\\build-nsis-ui.mjs',
      'win32',
      identityRealpath,
    ),
    true,
  );
  assert.equal(
    isMainScript(
      'file://server/share/scripts/build-nsis-ui.mjs',
      '\\\\?\\UNC\\server\\share\\scripts\\build-nsis-ui.mjs',
      'win32',
      identityRealpath,
    ),
    true,
  );
  const throwingOnVerbatim = (p: string) => {
    if (p.startsWith('\\\\?\\')) throw new Error('EISDIR');
    return p;
  };
  assert.equal(
    isMainScript(
      'file:///C:/Repo/scripts/build-nsis-ui.mjs',
      '\\\\?\\C:\\Repo\\scripts\\build-nsis-ui.mjs',
      'win32',
      throwingOnVerbatim,
    ),
    true,
  );
  assert.equal(
    isMainScript(
      'file:///C:/Repo/scripts/build-nsis-ui.mjs',
      'C:\\Repo\\scripts\\other.mjs',
      'win32',
      identityRealpath,
    ),
    false,
  );

  // POSIX remains case-sensitive
  assert.equal(
    isMainScript('file:///opt/qiuyue/scripts/build.mjs', '/opt/Qiuyue/scripts/build.mjs', 'linux', identityRealpath),
    false,
  );
  assert.equal(
    isMainScript('file:///opt/qiuyue/scripts/build.mjs', '/opt/qiuyue/scripts/build.mjs', 'linux', identityRealpath),
    true,
  );
  assert.equal(isMainScript('file:///opt/qiuyue/scripts/build.mjs', undefined, 'linux', identityRealpath), false);

  // Real symlink resolution on current OS
  const realFile = join(dir, 'entry.mjs');
  const linkFile = join(dir, 'link-entry.mjs');
  const otherFile = join(dir, 'other.mjs');
  writeFileSync(realFile, 'export const ok = true;\n', 'utf8');
  writeFileSync(otherFile, 'export const ok = false;\n', 'utf8');
  symlinkSync(realFile, linkFile);
  const fileUrl = pathToFileURL(realFile).href;
  assert.equal(isMainScript(fileUrl, linkFile), true);
  assert.equal(isMainScript(fileUrl, otherFile), false);
});

test('build-nsis-ui.mjs runs via normal invocation and symlink invocation, and stays inert on import', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-nsis-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const normal = spawnSync(process.execPath, ['scripts/build-nsis-ui.mjs', '--check-rc'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /Verified .*compact-ui\.rc.*IDD_INST=/);

  const fromDesktop = spawnSync(process.execPath, ['../scripts/build-nsis-ui.mjs', '--windows-only'], {
    cwd: join(REPO_ROOT, 'desktop'),
    encoding: 'utf8',
  });
  assert.equal(fromDesktop.status, 0, fromDesktop.stderr);
  if (process.platform !== 'win32') {
    assert.match(fromDesktop.stdout, /Skipping NSIS compact UI build on non-Windows host/);
  }

  const link = join(dir, 'link-build-nsis-ui.mjs');
  symlinkSync(join(REPO_ROOT, 'scripts', 'build-nsis-ui.mjs'), link);
  const viaLink = spawnSync(process.execPath, [link, '--check-rc'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(viaLink.status, 0, viaLink.stderr);
  assert.match(viaLink.stdout, /Verified .*compact-ui\.rc.*IDD_INST=/);
});

test('stage-desktop-runtime.mjs runs guard logic under both normal and symlink invocations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-stage-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const outDir = join(dir, 'unmanaged-nonempty');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'existing.txt'), 'keep me\n', 'utf8');

  const normal = spawnSync(process.execPath, ['scripts/stage-desktop-runtime.mjs', '--skip-node', '--out', outDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(normal.status, 1);
  assert.match(normal.stderr, /Refusing to overwrite non-empty unmanaged directory/);

  const link = join(dir, 'link-stage-desktop-runtime.mjs');
  symlinkSync(join(REPO_ROOT, 'scripts', 'stage-desktop-runtime.mjs'), link);
  const viaLink = spawnSync(process.execPath, [link, '--skip-node', '--out', outDir], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(viaLink.status, 1);
  assert.match(viaLink.stderr, /Refusing to overwrite non-empty unmanaged directory/);
});

test('build-website-en.mjs regenerates website/en/index.html under normal and symlink invocations without running on import', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-web-en-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sandboxRepo = join(dir, 'sandbox');
  mkdirSync(join(sandboxRepo, 'scripts'), { recursive: true });
  mkdirSync(join(sandboxRepo, 'website', 'en'), { recursive: true });
  cpSync(join(REPO_ROOT, 'scripts', 'main-module.mjs'), join(sandboxRepo, 'scripts', 'main-module.mjs'));
  cpSync(join(REPO_ROOT, 'scripts', 'build-website-en.mjs'), join(sandboxRepo, 'scripts', 'build-website-en.mjs'));
  cpSync(join(REPO_ROOT, 'website', 'index.html'), join(sandboxRepo, 'website', 'index.html'));
  cpSync(join(REPO_ROOT, 'website', 'i18n.js'), join(sandboxRepo, 'website', 'i18n.js'));
  cpSync(join(REPO_ROOT, 'website', 'downloads.js'), join(sandboxRepo, 'website', 'downloads.js'));
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(sandboxRepo, 'node_modules'), process.platform === 'win32' ? 'junction' : undefined);

  const zhHtml = readFileSync(join(sandboxRepo, 'website', 'index.html'), 'utf8');
  const expectedEn = renderEnglishHtml(zhHtml);
  const targetEnPath = join(sandboxRepo, 'website', 'en', 'index.html');

  // 1. Importing build-website-en.mjs must NOT write targetEnPath
  writeFileSync(targetEnPath, '<!-- untouched-on-import -->\n', 'utf8');
  const scriptUrl = pathToFileURL(join(sandboxRepo, 'scripts', 'build-website-en.mjs')).href;
  const imported = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import { renderEnglishHtml } from ${JSON.stringify(scriptUrl)}; console.log(typeof renderEnglishHtml);`],
    { cwd: sandboxRepo, encoding: 'utf8' },
  );
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), 'function');
  assert.equal(readFileSync(targetEnPath, 'utf8'), '<!-- untouched-on-import -->\n');

  // 2. Running via symlink MUST execute buildWebsiteEn() and repair drift
  const link = join(dir, 'link-build-website-en.mjs');
  symlinkSync(join(sandboxRepo, 'scripts', 'build-website-en.mjs'), link);
  const viaLink = spawnSync(process.execPath, [link], { cwd: dir, encoding: 'utf8' });
  assert.equal(viaLink.status, 0, viaLink.stderr);
  assert.match(viaLink.stdout, /Generated .*website[\\/]en[\\/]index\.html/);
  assert.equal(readFileSync(targetEnPath, 'utf8'), expectedEn);
});

test('pack-desktop-portable.mjs enforces staged runtime-manifest.json and dist/cli.js across platforms', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-portable-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing runtime dir
  assert.throws(() => assertStagedRuntimeReady(join(dir, 'missing')), /Staged desktop runtime directory not found/);

  // Empty runtime dir (only .gitkeep)
  const runtimeDir = join(dir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, '.gitkeep'), '# placeholder\n', 'utf8');
  assert.throws(() => assertStagedRuntimeReady(runtimeDir), /missing runtime-manifest\.json/);

  // Invalid JSON runtime-manifest.json
  writeFileSync(join(runtimeDir, 'runtime-manifest.json'), '{not-json', 'utf8');
  assert.throws(() => assertStagedRuntimeReady(runtimeDir), /Invalid runtime-manifest\.json/);

  // Valid manifest but missing dist/cli.js
  writeFileSync(join(runtimeDir, 'runtime-manifest.json'), '{"version":"0.1.3"}\n', 'utf8');
  assert.throws(() => assertStagedRuntimeReady(runtimeDir), /missing dist\/cli\.js/);

  // Valid staged runtime passes
  mkdirSync(join(runtimeDir, 'dist'), { recursive: true });
  writeFileSync(join(runtimeDir, 'dist', 'cli.js'), '// cli\n', 'utf8');
  assert.equal(assertStagedRuntimeReady(runtimeDir), runtimeDir);

  // macOS .app bundle verification
  const appBundle = join(dir, 'Qiuyue OS.app');
  mkdirSync(join(appBundle, 'Contents', 'Resources'), { recursive: true });
  assert.throws(() => assertDarwinBundleRuntimeReady(appBundle), /missing embedded runtime/);
  const macRuntime = join(appBundle, 'Contents', 'Resources', 'runtime');
  mkdirSync(join(macRuntime, 'dist'), { recursive: true });
  assert.throws(() => assertDarwinBundleRuntimeReady(appBundle), /missing runtime-manifest\.json/);
  writeFileSync(join(macRuntime, 'runtime-manifest.json'), '{"version":"0.1.3"}\n', 'utf8');
  writeFileSync(join(macRuntime, 'dist', 'cli.js'), '// cli\n', 'utf8');
  assert.equal(assertDarwinBundleRuntimeReady(appBundle), macRuntime);

  // Subprocess CLI invocation via both normal path and symlink fails loudly when runtime-manifest.json is absent
  const emptyRuntime = join(dir, 'empty-runtime');
  mkdirSync(emptyRuntime, { recursive: true });
  writeFileSync(join(emptyRuntime, '.gitkeep'), '', 'utf8');
  const linkPack = join(dir, 'link-pack-desktop-portable.mjs');
  symlinkSync(join(REPO_ROOT, 'scripts', 'pack-desktop-portable.mjs'), linkPack);
  for (const entry of [join(REPO_ROOT, 'scripts', 'pack-desktop-portable.mjs'), linkPack]) {
    const res = spawnSync(
      process.execPath,
      [entry, '--platform', 'linux', '--arch', 'x64', '--runtime-dir', emptyRuntime, '--out-dir', join(dir, 'out')],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, /missing runtime-manifest\.json/);
  }
});

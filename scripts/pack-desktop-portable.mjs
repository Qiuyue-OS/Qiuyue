#!/usr/bin/env node
/**
 * Assemble the portable desktop archive (`QiuyueOS-<version>-<os>-<arch>-portable.zip|.tar.gz`)
 * using the exact same compiled Tauri binary + staged runtime + `portable.flag`.
 *
 * Usage:
 *   node scripts/pack-desktop-portable.mjs [--platform win32|darwin|linux] [--arch x64|arm64] [--target <rust-triple>] [--out-dir dist-desktop]
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isMainScript } from './main-module.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tauriRoot = join(repoRoot, 'desktop', 'src-tauri');

const STAGE_MANIFEST_FILE = 'runtime-manifest.json';

function isRegularFile(filePath) {
  try {
    const stat = lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Verify that a staged desktop runtime directory contains both `runtime-manifest.json`
 * (valid JSON object) and `dist/cli.js` before assembling a portable archive.
 */
export function assertStagedRuntimeReady(runtimeDir) {
  const resolvedDir = resolve(runtimeDir);
  if (!existsSync(resolvedDir) || !lstatSync(resolvedDir).isDirectory()) {
    throw new Error(
      `Staged desktop runtime directory not found: ${resolvedDir}. Run "node scripts/stage-desktop-runtime.mjs" first.`,
    );
  }
  const manifestPath = join(resolvedDir, STAGE_MANIFEST_FILE);
  if (!isRegularFile(manifestPath)) {
    throw new Error(
      `Staged desktop runtime is missing ${STAGE_MANIFEST_FILE}: ${manifestPath}. Run "node scripts/stage-desktop-runtime.mjs" first.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid ${STAGE_MANIFEST_FILE} in ${resolvedDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${STAGE_MANIFEST_FILE} in ${resolvedDir}: expected a JSON object.`);
  }
  const cliEntry = join(resolvedDir, 'dist', 'cli.js');
  if (!isRegularFile(cliEntry)) {
    throw new Error(
      `Staged desktop runtime is missing dist/cli.js: ${cliEntry}. Run "node scripts/stage-desktop-runtime.mjs" first.`,
    );
  }
  return resolvedDir;
}

/** Verify the runtime embedded inside a macOS `.app` bundle before creating the portable tarball. */
export function assertDarwinBundleRuntimeReady(appBundleDir) {
  const candidates = [
    join(appBundleDir, 'Contents', 'Resources', 'runtime'),
    join(appBundleDir, 'Contents', 'Resources', 'resources', 'runtime'),
  ];
  const existing = candidates.find(candidate => existsSync(candidate));
  if (!existing) {
    throw new Error(
      `macOS app bundle is missing embedded runtime (${candidates.join(' or ')}). Run "node scripts/stage-desktop-runtime.mjs" before building the app bundle.`,
    );
  }
  return assertStagedRuntimeReady(existing);
}

function runOrThrow(command, args, cwd = repoRoot) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false });
  if (res.error) throw new Error(`${command} failed to launch: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with code ${res.status}`);
}

function portableReadme(version, platform) {
  const exeHint = platform === 'win32'
    ? 'Double-click `QiuyueOS.exe` to start.'
    : platform === 'darwin'
      ? 'Double-click `Qiuyue OS.app` to start.'
      : 'Run `./qiuyue-os` to start.';
  const exeHintZh = platform === 'win32'
    ? '双击 `QiuyueOS.exe` 启动。'
    : platform === 'darwin'
      ? '双击 `Qiuyue OS.app` 启动。'
      : '运行 `./qiuyue-os` 启动。';
  return `Qiuyue OS Portable Edition (v${version})
秋月 OS 便携版（v${version}）

[中文说明]
1. 将全部文件解压到可写的文件夹。
2. ${exeHintZh}
3. 保留程序旁的 portable.flag。配置、人设、凭据、记忆和已装应用默认保存在 userdata/。
4. 升级前退出秋月 OS，保留 userdata/，替换程序文件。
5. 迁移时可复制整个文件夹（含凭据），或使用「生命快照」（不含凭据和应用包）。

[English]
1. Extract the full archive to a writable folder.
2. ${exeHint}
3. Keep portable.flag beside the app. Settings, persona, credentials, memories, and installed apps default to userdata/.
4. To upgrade, quit Qiuyue OS, keep userdata/, and replace the program files.
5. To migrate, copy the entire folder (including credentials) or use a Life Snapshot (excludes credentials and app packages).
`;
}

function main() {
  const { values } = parseArgs({
    options: {
      platform: { type: 'string', default: process.platform },
      arch: { type: 'string', default: process.arch },
      target: { type: 'string' },
      'runtime-dir': { type: 'string', default: join(tauriRoot, 'resources', 'runtime') },
      'out-dir': { type: 'string', default: join(repoRoot, 'dist-desktop') },
    },
  });

  const platform = values.platform;
  const arch = values.arch;
  const runtimeDir = resolve(values['runtime-dir']);
  const outDir = resolve(values['out-dir']);
  const pkgJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const version = pkgJson.version;

  const targetBase = values.target
    ? join(tauriRoot, 'target', values.target, 'release')
    : join(tauriRoot, 'target', 'release');

  const osSlug = platform === 'win32' ? 'win' : platform === 'darwin' ? 'macos' : 'linux';
  const folderName = `QiuyueOS-${version}-${osSlug}-${arch}-portable`;
  const temp = mkdtempSync(join(tmpdir(), 'qiuyue-portable-'));
  const bundleDir = join(temp, folderName);

  try {
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(join(bundleDir, 'portable.flag'), 'portable=1\n');
    writeFileSync(join(bundleDir, 'README-PORTABLE.txt'), portableReadme(version, platform));

    if (platform === 'darwin') {
      const appBundle = join(targetBase, 'bundle', 'macos', 'Qiuyue OS.app');
      if (!existsSync(appBundle)) {
        throw new Error(`macOS app bundle not found: ${appBundle}`);
      }
      assertDarwinBundleRuntimeReady(appBundle);
      cpSync(appBundle, join(bundleDir, 'Qiuyue OS.app'), { recursive: true, verbatimSymlinks: true });
    } else if (platform === 'win32') {
      assertStagedRuntimeReady(runtimeDir);
      const exeSrc = join(targetBase, 'qiuyue-os-desktop.exe');
      if (!existsSync(exeSrc)) {
        throw new Error(`Windows executable not found: ${exeSrc}`);
      }
      cpSync(exeSrc, join(bundleDir, 'QiuyueOS.exe'));
      cpSync(runtimeDir, join(bundleDir, 'runtime'), { recursive: true, verbatimSymlinks: true });
      rmSync(join(bundleDir, 'runtime', '.gitkeep'), { force: true });
    } else {
      assertStagedRuntimeReady(runtimeDir);
      const binSrc = join(targetBase, 'qiuyue-os-desktop');
      if (!existsSync(binSrc)) {
        throw new Error(`Linux executable not found: ${binSrc}`);
      }
      const binDest = join(bundleDir, 'qiuyue-os');
      cpSync(binSrc, binDest);
      chmodSync(binDest, 0o755);
      cpSync(runtimeDir, join(bundleDir, 'runtime'), { recursive: true, verbatimSymlinks: true });
      rmSync(join(bundleDir, 'runtime', '.gitkeep'), { force: true });
    }

    mkdirSync(outDir, { recursive: true });
    if (platform === 'win32') {
      const zipPath = join(outDir, `${folderName}.zip`);
      rmSync(zipPath, { force: true });
      if (process.platform === 'win32') {
        // Use the .NET BCL ZipFile API directly so Windows PowerShell 5.1 never collides with
        // PowerShell 7's Microsoft.PowerShell.Archive module on CI runners.
        const src = bundleDir.replaceAll("'", "''");
        const dst = zipPath.replaceAll("'", "''");
        runOrThrow('powershell', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${src}', '${dst}', [System.IO.Compression.CompressionLevel]::Optimal, $true)`,
        ]);
      } else {
        runOrThrow('zip', ['-rq', zipPath, folderName], temp);
      }
      console.log(`Created portable archive: ${zipPath}`);
    } else {
      const tarPath = join(outDir, `${folderName}.tar.gz`);
      rmSync(tarPath, { force: true });
      runOrThrow('tar', ['-czf', tarPath, '-C', temp, folderName]);
      console.log(`Created portable archive: ${tarPath}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (isMainScript(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

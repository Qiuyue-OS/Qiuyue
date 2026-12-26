#!/usr/bin/env node
/**
 * Stage a self-contained Qiuyue OS runtime directory for the Tauri v2 desktop installer
 * and portable archive (`desktop/src-tauri/resources/runtime/` by default).
 *
 * Safety & portability guarantees:
 * - Builds in a dedicated temporary directory first, validates integrity and zero broken symlinks,
 *   then replaces the managed target directory atomically.
 * - Refuses unsafe `--out` targets (filesystem root, repo root/ancestors, symlinks, or arbitrary
 *   non-empty unmanaged directories unless `--force` is explicitly provided).
 * - Preserves relative symlinks (`verbatimSymlinks: true`) and removes unused POSIX wrapper symlinks
 *   (`bin/corepack`, `bin/npm`, `bin/npx`) while keeping `lib/node_modules/npm/bin/npm-cli.js` intact
 *   so Tauri bundlers on Linux/macOS never fail on symlinks.
 *
 * Usage:
 *   node scripts/stage-desktop-runtime.mjs [--out <dir>] [--platform win32|darwin|linux] [--arch x64|arm64] [--node-version 24.22.1] [--node-archive <path>] [--skip-node] [--build] [--force]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { APPS as ZERO_DEP_OFFICIAL_APPS, packageApp } from '../packages/build.mjs';
import { isMainScript } from './main-module.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), '..');
const defaultOutDir = join(repoRoot, 'desktop', 'src-tauri', 'resources', 'runtime');
const STAGE_MARKER_FILE = 'runtime-manifest.json';

const PRUNABLE_NON_RUNTIME_DIRS = new Set(['.yarn', 'test', 'tests', '__tests__']);
const PRUNABLE_FILE_SUFFIXES = ['.map', '.d.ts', '.d.mts', '.d.cts'];

function collectManifestStringValues(value, out) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectManifestStringValues(item, out);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectManifestStringValues(entry, out);
  }
}

/** Collect top-level directory names referenced by a package's runtime entry fields. */
function referencedTopLevelDirs(pkgDir) {
  const referenced = new Set();
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return referenced;
  try {
    const manifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const paths = [];
    for (const field of ['main', 'module', 'bin', 'exports', 'imports', 'browser']) {
      if (manifest[field] !== undefined) collectManifestStringValues(manifest[field], paths);
    }
    for (const raw of paths) {
      const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      const firstSeg = normalized.split('/')[0];
      if (firstSeg) referenced.add(firstSeg);
    }
  } catch {
    // If package.json cannot be parsed, avoid pruning any directory inside this package.
    for (const dir of PRUNABLE_NON_RUNTIME_DIRS) referenced.add(dir);
  }
  return referenced;
}

function measureDirStats(dirPath) {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      const nested = measureDirStats(full);
      files += nested.files;
      bytes += nested.bytes;
    } else {
      files += 1;
      bytes += stat.size;
    }
  }
  return { files, bytes };
}

function prunePackageFiles(dirPath, stats) {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      if (entry.name === 'node_modules') {
        const nested = pruneStagedNodeModules(full);
        stats.removedFiles += nested.removedFiles;
        stats.removedBytes += nested.removedBytes;
      } else {
        prunePackageFiles(full, stats);
      }
      continue;
    }
    const lower = entry.name.toLowerCase();
    if (PRUNABLE_FILE_SUFFIXES.some(suffix => lower.endsWith(suffix))) {
      rmSync(full, { force: true });
      stats.removedFiles += 1;
      stats.removedBytes += stat.size;
    }
  }
}

/**
 * Conservatively strip build/dev-only files from staged third-party `node_modules`
 * (`*.map`, `*.d.ts`/`*.d.mts`/`*.d.cts`, and unreferenced package-level `test`/`tests`/`__tests__`/`.yarn` dirs)
 * to shrink installer payload size and Windows Defender extraction overhead without touching runtime JS/native addons.
 */
export function pruneStagedNodeModules(nodeModulesDir) {
  const stats = { removedFiles: 0, removedBytes: 0 };
  if (!existsSync(nodeModulesDir)) return stats;

  const packageDirs = [];
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(nodeModulesDir, entry.name);
    const stat = lstatSync(full);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    if (entry.name.startsWith('@')) {
      if (entry.name === '@qiuyue-os') continue;
      for (const scoped of readdirSync(full, { withFileTypes: true })) {
        const scopedFull = join(full, scoped.name);
        const scopedStat = lstatSync(scopedFull);
        if (scopedStat.isDirectory() && !scopedStat.isSymbolicLink()) {
          packageDirs.push(scopedFull);
        }
      }
    } else {
      packageDirs.push(full);
    }
  }

  for (const pkgDir of packageDirs) {
    const keepDirs = referencedTopLevelDirs(pkgDir);
    for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
      const full = join(pkgDir, entry.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory() && PRUNABLE_NON_RUNTIME_DIRS.has(entry.name) && !keepDirs.has(entry.name)) {
        const sub = measureDirStats(full);
        rmSync(full, { recursive: true, force: true });
        stats.removedFiles += sub.files;
        stats.removedBytes += sub.bytes;
      }
    }
    prunePackageFiles(pkgDir, stats);
  }
  return stats;
}

const STARTER_FILES = [
  'package.json',
  'package-lock.json',
  'config.example.json',
  'credentials.example.json',
  'persona.example.md',
  'persona.example.zh.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
];

function runOrThrow(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdio: 'inherit',
    shell: false,
  });
  if (res.error) throw new Error(`${command} failed to launch: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with code ${res.status}`);
}

function resolveNpmCommand() {
  const execDir = dirname(process.execPath);
  for (const candidate of [
    join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]) {
    if (existsSync(candidate)) return { command: process.execPath, prefixArgs: [candidate] };
  }
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefixArgs: [] };
}

function nodeDistFilename(version, platform, arch) {
  const osTag = platform === 'win32' ? 'win' : platform === 'darwin' ? 'darwin' : 'linux';
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return `node-v${version}-${osTag}-${arch}.${ext}`;
}

function assertSafeOutputDir(outDir, force) {
  const resolvedOut = resolve(outDir);
  const parsedRoot = parse(resolvedOut).root;
  if (resolvedOut === parsedRoot) {
    throw new Error(`Refusing unsafe output directory (filesystem root): ${resolvedOut}`);
  }
  const relFromOutToRepo = relative(resolvedOut, repoRoot);
  if (relFromOutToRepo === '' || (!relFromOutToRepo.startsWith('..') && !isAbsolute(relFromOutToRepo))) {
    throw new Error(`Refusing unsafe output directory (repository root or ancestor): ${resolvedOut}`);
  }
  if (!existsSync(resolvedOut)) return;

  const stat = lstatSync(resolvedOut);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing output path that is a symlink or non-directory: ${resolvedOut}`);
  }
  const realOut = realpathSync(resolvedOut);
  const realRepo = realpathSync(repoRoot);
  const relReal = relative(realOut, realRepo);
  if (relReal === '' || (!relReal.startsWith('..') && !isAbsolute(relReal))) {
    throw new Error(`Refusing unsafe output directory resolving to repo root or ancestor: ${resolvedOut}`);
  }

  const entries = readdirSync(resolvedOut).filter(name => name !== '.gitkeep');
  if (entries.length === 0) return;

  const isManaged = existsSync(join(resolvedOut, STAGE_MARKER_FILE)) || resolvedOut === defaultOutDir;
  if (!isManaged && !force) {
    throw new Error(
      `Refusing to overwrite non-empty unmanaged directory "${resolvedOut}". Choose an empty directory or pass --force.`,
    );
  }
}

/** Recursively check that no symlink inside `rootDir` is broken or escapes `rootDir`. */
function verifyNoBrokenSymlinks(rootDir, currentDir = rootDir) {
  const realRoot = realpathSync(rootDir);
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(fullPath);
      const resolvedTarget = isAbsolute(target) ? target : resolve(dirname(fullPath), target);
      if (!existsSync(resolvedTarget)) {
        throw new Error(`Broken symlink in staged runtime: ${relative(rootDir, fullPath)} -> ${target}`);
      }
      const realTarget = realpathSync(resolvedTarget);
      const rel = relative(realRoot, realTarget);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`Symlink escapes staged runtime: ${relative(rootDir, fullPath)} -> ${target}`);
      }
    } else if (stat.isDirectory()) {
      verifyNoBrokenSymlinks(rootDir, fullPath);
    }
  }
}

async function downloadVerifiedNodeArchive(version, filename, destDir) {
  const baseUrl = `https://nodejs.org/dist/v${version}`;
  const sumsUrl = `${baseUrl}/SHASUMS256.txt`;
  const archiveUrl = `${baseUrl}/${filename}`;

  console.log(`Downloading ${sumsUrl} ...`);
  const sumsRes = await fetch(sumsUrl);
  if (!sumsRes.ok) throw new Error(`Failed to fetch ${sumsUrl}: HTTP ${sumsRes.status}`);
  const sumsText = await sumsRes.text();
  const expectedHash = sumsText
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .find(([, name]) => name === filename)?.[0];
  if (!expectedHash || !/^[0-9a-f]{64}$/i.test(expectedHash)) {
    throw new Error(`Could not find SHA-256 entry for ${filename} in SHASUMS256.txt`);
  }

  console.log(`Downloading ${archiveUrl} ...`);
  const archiveRes = await fetch(archiveUrl);
  if (!archiveRes.ok) throw new Error(`Failed to fetch ${archiveUrl}: HTTP ${archiveRes.status}`);
  const buffer = Buffer.from(await archiveRes.arrayBuffer());

  const actualHash = createHash('sha256').update(buffer).digest('hex');
  if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${filename}: expected ${expectedHash}, got ${actualHash}`);
  }
  console.log(`Verified SHA-256 for ${filename}: ${actualHash}`);

  const archivePath = join(destDir, filename);
  writeFileSync(archivePath, buffer);
  return archivePath;
}

function extractNodeArchive(archivePath, extractRoot, targetNodeDir) {
  mkdirSync(extractRoot, { recursive: true });
  if (archivePath.endsWith('.zip')) {
    if (process.platform === 'win32') {
      // Use the .NET BCL ZipFile API directly (works identically in Windows PowerShell 5.1 and
      // PowerShell 7, avoiding PSModulePath conflicts in Microsoft.PowerShell.Archive).
      const src = archivePath.replaceAll("'", "''");
      const dst = extractRoot.replaceAll("'", "''");
      runOrThrow('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${src}', '${dst}')`,
      ]);
    } else {
      runOrThrow('unzip', ['-q', archivePath, '-d', extractRoot]);
    }
  } else {
    runOrThrow('tar', ['-xzf', archivePath, '-C', extractRoot]);
  }

  const entries = readdirSync(extractRoot, { withFileTypes: true }).filter(e => e.isDirectory());
  if (entries.length !== 1) {
    throw new Error(`Unexpected Node archive layout in ${extractRoot}: found ${entries.length} top-level directories.`);
  }
  const inner = join(extractRoot, entries[0].name);
  rmSync(targetNodeDir, { recursive: true, force: true });
  // Preserve relative symlinks verbatim so moving/deleting extractRoot never creates dangling absolute links.
  cpSync(inner, targetNodeDir, { recursive: true, verbatimSymlinks: true });

  // Trim documentation, headers, and unused POSIX bin wrapper symlinks (we invoke `node .../npm-cli.js` directly).
  for (const rel of [
    'include',
    join('share', 'doc'),
    join('share', 'man'),
    'CHANGELOG.md',
    'README.md',
    join('bin', 'corepack'),
    join('bin', 'npm'),
    join('bin', 'npx'),
    join('lib', 'node_modules', 'corepack'),
  ]) {
    rmSync(join(targetNodeDir, rel), { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: defaultOutDir },
      platform: { type: 'string', default: process.platform },
      arch: { type: 'string', default: process.arch },
      'node-version': { type: 'string' },
      'node-archive': { type: 'string' },
      'skip-node': { type: 'boolean', default: false },
      build: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  });

  const outDir = resolve(values.out);
  assertSafeOutputDir(outDir, values.force === true);

  const platform = values.platform;
  const arch = values.arch;
  const nodeVersion = (values['node-version'] || readFileSync(join(repoRoot, '.nvmrc'), 'utf8')).trim().replace(/^v/, '');
  const pkgJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const npm = resolveNpmCommand();

  if (values.build || !existsSync(join(repoRoot, 'dist', 'cli.js')) || !existsSync(join(repoRoot, 'sdk', 'app-sdk', 'dist', 'index.js'))) {
    console.log('Building Qiuyue OS kernel & App SDK (npm run build) ...');
    runOrThrow(npm.command, [...npm.prefixArgs, 'run', 'build']);
  }

  // Build completely inside a fresh temporary staging directory before touching outDir.
  const workDir = mkdtempSync(join(tmpdir(), 'qiuyue-stage-runtime-'));
  const stagingDir = join(workDir, 'staged');
  mkdirSync(stagingDir, { recursive: true });

  try {
    // 1. Copy compiled dist/, pre-built local @qiuyue-os/app-sdk package, and starter files
    cpSync(join(repoRoot, 'dist'), join(stagingDir, 'dist'), { recursive: true });
    const stagedSdkDir = join(stagingDir, 'sdk', 'app-sdk');
    mkdirSync(stagedSdkDir, { recursive: true });
    for (const sdkEntry of ['package.json', 'LICENSE', 'README.md', 'dist']) {
      const src = join(repoRoot, 'sdk', 'app-sdk', sdkEntry);
      if (existsSync(src)) {
        cpSync(src, join(stagedSdkDir, sdkEntry), { recursive: true });
      }
    }
    for (const file of STARTER_FILES) {
      const src = join(repoRoot, file);
      if (existsSync(src)) {
        cpSync(src, join(stagingDir, file));
      }
    }

    // 2. Install clean production-only dependencies (includes platform sharp binary).
    // Pass --ignore-scripts because root postinstall runs `tsc` (a devDependency) and sdk/app-sdk is already built.
    console.log(`Installing production dependencies in ${stagingDir} ...`);
    const npmInstallArgs = [...npm.prefixArgs, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
    if (platform !== process.platform || arch !== process.arch) {
      npmInstallArgs.push(`--os=${platform}`, `--cpu=${arch}`);
    }
    runOrThrow(npm.command, npmInstallArgs, { cwd: stagingDir });
    // Materialize `node_modules/@qiuyue-os/app-sdk` as a real directory (replacing any symlink/junction)
    // so packaged Windows/macOS/Linux installers and portable archives never carry cross-tree SDK links.
    const installedSdkDir = join(stagingDir, 'node_modules', '@qiuyue-os', 'app-sdk');
    rmSync(installedSdkDir, { recursive: true, force: true });
    mkdirSync(dirname(installedSdkDir), { recursive: true });
    cpSync(stagedSdkDir, installedSdkDir, { recursive: true });
    rmSync(join(stagingDir, 'sdk'), { recursive: true, force: true });
    rmSync(join(stagingDir, 'package-lock.json'), { force: true });
    const pruned = pruneStagedNodeModules(join(stagingDir, 'node_modules'));
    console.log(
      `Pruned ${pruned.removedFiles} non-runtime files (${(pruned.removedBytes / 1024 / 1024).toFixed(2)} MiB) from staged node_modules.`,
    );

    // 3. Pre-build all zero-dependency official App packages into bundled-apps/
    const bundledAppsDir = join(stagingDir, 'bundled-apps');
    mkdirSync(bundledAppsDir, { recursive: true });
    for (const appId of ZERO_DEP_OFFICIAL_APPS) {
      const dest = join(bundledAppsDir, appId);
      await packageApp(appId, dest);
      console.log(`Bundled official app: ${appId}`);
    }

    // 4. Download & verify official Node.js 24 portable runtime (keeping bundled npm-cli.js)
    if (!values['skip-node']) {
      const nodeTemp = join(workDir, 'node-extract');
      mkdirSync(nodeTemp, { recursive: true });
      const archivePath = values['node-archive']
        ? resolve(values['node-archive'])
        : await downloadVerifiedNodeArchive(nodeVersion, nodeDistFilename(nodeVersion, platform, arch), nodeTemp);
      extractNodeArchive(archivePath, join(nodeTemp, 'unpacked'), join(stagingDir, 'node'));
      rmSync(nodeTemp, { recursive: true, force: true });
    } else {
      console.log('Skipped bundling Node.js binary (--skip-node).');
    }

    writeFileSync(
      join(stagingDir, STAGE_MARKER_FILE),
      JSON.stringify({
        version: pkgJson.version,
        nodeVersion: values['skip-node'] ? null : nodeVersion,
        platform,
        arch,
        bundledApps: [...ZERO_DEP_OFFICIAL_APPS],
        stagedAt: new Date().toISOString(),
      }, null, 2) + '\n',
    );

    // 5. Verify zero broken/escaping symlinks AFTER removing extraction temp directory.
    verifyNoBrokenSymlinks(stagingDir);

    // 6. Publish staged runtime cleanly into outDir (preserving .gitkeep in default resource folder).
    const keepGitkeep = existsSync(join(outDir, '.gitkeep')) || outDir === defaultOutDir;
    const gitkeepContent = existsSync(join(outDir, '.gitkeep'))
      ? readFileSync(join(outDir, '.gitkeep'))
      : null;

    mkdirSync(dirname(outDir), { recursive: true });
    if (existsSync(outDir)) {
      for (const entry of readdirSync(outDir)) {
        if (entry === '.gitkeep') continue;
        rmSync(join(outDir, entry), { recursive: true, force: true });
      }
      for (const entry of readdirSync(stagingDir)) {
        const src = join(stagingDir, entry);
        const dest = join(outDir, entry);
        try {
          renameSync(src, dest);
        } catch {
          cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
        }
      }
    } else {
      try {
        renameSync(stagingDir, outDir);
      } catch {
        cpSync(stagingDir, outDir, { recursive: true, verbatimSymlinks: true });
      }
    }
    if (keepGitkeep && !existsSync(join(outDir, '.gitkeep'))) {
      writeFileSync(
        join(outDir, '.gitkeep'),
        gitkeepContent ?? '# Staged Node.js 24 + dist + production dependencies + bundled apps live here during packaging.\n',
      );
    }

    verifyNoBrokenSymlinks(outDir);
    console.log(`Staged Qiuyue OS desktop runtime into ${outDir}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (isMainScript(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

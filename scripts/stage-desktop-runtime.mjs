#!/usr/bin/env node
/**
 * Stage a self-contained Qiuyue OS runtime directory for the Tauri v2 desktop installer
 * and portable archive (`desktop/src-tauri/resources/runtime/` by default).
 *
 * Includes:
 * - Official Node.js 24 portable runtime (SHA-256 verified against SHASUMS256.txt) WITH bundled npm
 * - Built kernel (`dist/`) and starter templates (`config.example.json`, `persona.example*.md`, `credentials.example.json`)
 * - Clean production `node_modules/` (including platform-matched `sharp` binaries, zero devDependencies)
 * - 8 pre-built zero-dependency official App packages under `bundled-apps/` (excluding `snowluma`)
 *
 * Usage:
 *   node scripts/stage-desktop-runtime.mjs [--out <dir>] [--platform win32|darwin|linux] [--arch x64|arm64] [--node-version 24.22.1] [--skip-node] [--build]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { APPS as ZERO_DEP_OFFICIAL_APPS, packageApp } from '../packages/build.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultOutDir = join(repoRoot, 'desktop', 'src-tauri', 'resources', 'runtime');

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
      runOrThrow('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${extractRoot.replaceAll("'", "''")}' -Force`,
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
  cpSync(inner, targetNodeDir, { recursive: true });

  // Trim documentation & C++ headers while keeping bundled Node.js + npm intact.
  for (const rel of ['include', join('share', 'doc'), join('share', 'man'), 'CHANGELOG.md', 'README.md']) {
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
    },
  });

  const outDir = resolve(values.out);
  const platform = values.platform;
  const arch = values.arch;
  const nodeVersion = (values['node-version'] || readFileSync(join(repoRoot, '.nvmrc'), 'utf8')).trim().replace(/^v/, '');
  const pkgJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const npm = resolveNpmCommand();

  if (values.build || !existsSync(join(repoRoot, 'dist', 'cli.js'))) {
    console.log('Building Qiuyue OS kernel (npm run build) ...');
    runOrThrow(npm.command, [...npm.prefixArgs, 'run', 'build']);
  }

  // Clean outDir while keeping .gitkeep when staging into the default Tauri resource folder.
  mkdirSync(outDir, { recursive: true });
  for (const entry of readdirSync(outDir)) {
    if (entry === '.gitkeep') continue;
    rmSync(join(outDir, entry), { recursive: true, force: true });
  }

  // 1. Copy compiled dist/ and starter files
  cpSync(join(repoRoot, 'dist'), join(outDir, 'dist'), { recursive: true });
  for (const file of STARTER_FILES) {
    const src = join(repoRoot, file);
    if (existsSync(src)) {
      cpSync(src, join(outDir, file));
    }
  }

  // 2. Install clean production-only dependencies (includes platform sharp binary)
  console.log(`Installing production dependencies in ${outDir} ...`);
  const npmInstallArgs = [...npm.prefixArgs, 'ci', '--omit=dev', '--no-audit', '--no-fund'];
  if (platform !== process.platform || arch !== process.arch) {
    npmInstallArgs.push(`--os=${platform}`, `--cpu=${arch}`);
  }
  runOrThrow(npm.command, npmInstallArgs, { cwd: outDir });
  // Lockfile is only needed for staging npm ci.
  rmSync(join(outDir, 'package-lock.json'), { force: true });

  // 3. Pre-build the 8 zero-dependency official App packages into bundled-apps/
  const bundledAppsDir = join(outDir, 'bundled-apps');
  mkdirSync(bundledAppsDir, { recursive: true });
  for (const appId of ZERO_DEP_OFFICIAL_APPS) {
    const dest = join(bundledAppsDir, appId);
    await packageApp(appId, dest);
    console.log(`Bundled official app: ${appId}`);
  }

  // 4. Download & verify official Node.js 24 portable runtime (keeping bundled npm)
  if (!values['skip-node']) {
    const temp = mkdtempSync(join(tmpdir(), 'qiuyue-stage-node-'));
    try {
      const archivePath = values['node-archive']
        ? resolve(values['node-archive'])
        : await downloadVerifiedNodeArchive(nodeVersion, nodeDistFilename(nodeVersion, platform, arch), temp);
      extractNodeArchive(archivePath, join(temp, 'extract'), join(outDir, 'node'));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  } else {
    console.log('Skipped bundling Node.js binary (--skip-node).');
  }

  writeFileSync(
    join(outDir, 'runtime-manifest.json'),
    JSON.stringify({
      version: pkgJson.version,
      nodeVersion: values['skip-node'] ? null : nodeVersion,
      platform,
      arch,
      bundledApps: [...ZERO_DEP_OFFICIAL_APPS],
      stagedAt: new Date().toISOString(),
    }, null, 2) + '\n',
  );

  console.log(`Staged Qiuyue OS desktop runtime into ${outDir}`);
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

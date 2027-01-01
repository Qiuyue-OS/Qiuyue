/**
 * Compare two clean build:apps outputs, including code pulled in from shared modules.
 * Supports either an explicit PREVIOUS_OUTPUT_APPS directory or a git baseline (`--from-git` / `--base-ref <ref>`).
 * Run after `npm run build` and `npm run build:apps`. No installed user directories or credentials are needed.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APPS } from '../packages/build.mjs';
import { isMainScript, stripWindowsVerbatimPrefix } from './main-module.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const defaultRepoRoot = resolve(dirname(scriptPath), '..');
const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseSemverLoose(raw) {
  const match = SEMVER_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareSemverTag(a, b) {
  const pa = parseSemverLoose(a);
  const pb = parseSemverLoose(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

function runGit(repoDir, args) {
  return execFileSync('git', args, {
    cwd: repoDir,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryRunGit(repoDir, args) {
  try {
    return { ok: true, stdout: runGit(repoDir, args) };
  } catch (error) {
    return {
      ok: false,
      stderr: error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim() : String(error),
    };
  }
}

export function parseCheckAppUpgradesArgs(argv) {
  let fromGit = false;
  let baseRef;
  let currentDir;
  let repoDir;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from-git') {
      fromGit = true;
    } else if (arg === '--base-ref') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --base-ref.');
      baseRef = value;
      fromGit = true;
    } else if (arg.startsWith('--base-ref=')) {
      baseRef = arg.slice('--base-ref='.length);
      if (!baseRef) throw new Error('Missing value for --base-ref.');
      fromGit = true;
    } else if (arg === '--current') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --current.');
      currentDir = value;
    } else if (arg.startsWith('--current=')) {
      currentDir = arg.slice('--current='.length);
      if (!currentDir) throw new Error('Missing value for --current.');
    } else if (arg === '--repo-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --repo-dir.');
      repoDir = value;
    } else if (arg.startsWith('--repo-dir=')) {
      repoDir = arg.slice('--repo-dir='.length);
      if (!repoDir) throw new Error('Missing value for --repo-dir.');
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (fromGit) {
    if (positional.length > 1) {
      throw new Error('Usage: node scripts/check-app-upgrades.mjs --from-git [--base-ref <ref>] [--current <dir>] [--repo-dir <dir>]');
    }
    if (positional.length === 1 && !currentDir) currentDir = positional[0];
    const resolvedRepoDir = resolve(repoDir ?? defaultRepoRoot);
    return {
      mode: 'git',
      baseRef,
      currentDir: currentDir ? resolve(currentDir) : resolve(resolvedRepoDir, 'output/apps'),
      repoDir: resolvedRepoDir,
    };
  }

  if (positional.length < 1 || positional.length > 2) {
    throw new Error(
      'Usage: node scripts/check-app-upgrades.mjs PREVIOUS_OUTPUT_APPS [CURRENT_OUTPUT_APPS]\n'
      + '   or: node scripts/check-app-upgrades.mjs --from-git [--base-ref <ref>] [--current <dir>]',
    );
  }
  const resolvedRepoDir = resolve(repoDir ?? defaultRepoRoot);
  return {
    mode: 'dir',
    previousDir: resolve(positional[0]),
    currentDir: currentDir ? resolve(currentDir) : positional[1] ? resolve(positional[1]) : resolve(resolvedRepoDir, 'output/apps'),
    repoDir: resolvedRepoDir,
  };
}

/**
 * Resolve a historical git baseline commit strictly older than HEAD.
 * Refuses shallow clones in auto-discovery mode, missing refs, missing ancestor release tags,
 * and self-comparisons against HEAD so CI never silently no-ops.
 * @param {string} repoDir
 * @param {{ baseRef?: string }} [options]
 */
export function resolveGitBaseline(repoDir, { baseRef = undefined } = {}) {
  const inside = tryRunGit(repoDir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') {
    throw new Error(`Not a git repository: ${repoDir}. Pass a built PREVIOUS_OUTPUT_APPS directory instead.`);
  }
  const head = tryRunGit(repoDir, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!head.ok || !head.stdout) {
    throw new Error(`Repository has no resolvable HEAD commit in ${repoDir}.`);
  }
  const headCommit = head.stdout;
  const shallow = tryRunGit(repoDir, ['rev-parse', '--is-shallow-repository']);
  const isShallow = shallow.ok && shallow.stdout === 'true';

  if (baseRef) {
    const resolved = tryRunGit(repoDir, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
    if (!resolved.ok || !resolved.stdout) {
      if (isShallow) {
        throw new Error(
          `Baseline ref "${baseRef}" is unavailable in this shallow clone. `
          + 'Fetch full history and tags (git fetch --unshallow --tags or actions/checkout fetch-depth: 0) '
          + 'or pass a built PREVIOUS_OUTPUT_APPS directory.',
        );
      }
      throw new Error(`Baseline ref "${baseRef}" could not be resolved to a commit in ${repoDir}.`);
    }
    const commit = resolved.stdout;
    if (commit === headCommit) {
      throw new Error(
        `Baseline ref "${baseRef}" resolves to HEAD (${headCommit.slice(0, 12)}); `
        + 'refusing self-comparison that would always report all packages unchanged.',
      );
    }
    return { ref: baseRef, commit, headCommit, isShallow, source: 'explicit' };
  }

  if (isShallow) {
    throw new Error(
      'Cannot auto-discover a previous release baseline in a shallow git clone. '
      + 'Fetch full history and tags (git fetch --unshallow --tags or actions/checkout fetch-depth: 0), '
      + 'pass --base-ref <ref>, or pass a built PREVIOUS_OUTPUT_APPS directory.',
    );
  }

  const parent = tryRunGit(repoDir, ['rev-parse', '--verify', 'HEAD^']);
  if (!parent.ok) {
    throw new Error(
      `Cannot auto-discover a previous release baseline: HEAD (${headCommit.slice(0, 12)}) has no parent commits.`,
    );
  }

  const tagLines = runGit(repoDir, [
    'for-each-ref',
    '--merged=HEAD',
    '--format=%(refname:short)\t%(objecttype)\t%(*objectname)\t%(objectname)',
    'refs/tags/v*',
  ]);
  const candidates = [];
  for (const line of tagLines.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [tag, objectType, peeled, objectName] = line.split('\t');
    if (!tag) continue;
    const version = tag.slice(1);
    if (!parseSemverLoose(version)) continue;
    const commit = objectType === 'tag' && peeled ? peeled : objectName;
    if (!commit || commit === headCommit) continue;
    candidates.push({ tag, version, commit });
  }
  candidates.sort((a, b) => compareSemverTag(b.version, a.version));
  if (candidates.length === 0) {
    throw new Error(
      `No reachable ancestor release tag (v*) found before HEAD (${headCommit.slice(0, 12)}). `
      + 'Fetch release tags, pass --base-ref <ref>, or pass a built PREVIOUS_OUTPUT_APPS directory.',
    );
  }
  const best = candidates[0];
  return { ref: best.tag, commit: best.commit, headCommit, isShallow: false, source: 'latest-tag' };
}

function canonicalizeExistingPath(targetPath) {
  const resolved = resolve(targetPath);
  const real = typeof realpathSync.native === 'function' ? realpathSync.native(resolved) : realpathSync(resolved);
  return stripWindowsVerbatimPrefix(real);
}

function formatCommandOutput(stdout, stderr) {
  const parts = [];
  const trimmedErr = String(stderr ?? '').trim();
  const trimmedOut = String(stdout ?? '').trim();
  if (trimmedErr) parts.push(`stderr:\n${trimmedErr}`);
  if (trimmedOut) parts.push(`stdout:\n${trimmedOut}`);
  return parts.join('\n');
}

function runCaptured(command, args, { cwd = undefined, env = process.env, label = command } = {}) {
  const res = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`${label} failed to execute (${command}): ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = formatCommandOutput(res.stdout, res.stderr);
    const reason = res.signal ? `signal ${res.signal}` : `exit code ${String(res.status)}`;
    throw new Error(`${label} failed (${reason})${detail ? `:\n${detail}` : '.'}`);
  }
  return {
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function extractArchivePaths(repoDir, commit, paths, destDir) {
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  if (process.platform === 'win32') {
    const zipPath = join(destDir, '.baseline-archive.zip');
    runCaptured('git', ['archive', '--format=zip', '-o', zipPath, commit, '--', ...paths], {
      cwd: repoDir,
      env: gitEnv,
      label: `git archive (${commit.slice(0, 12)})`,
    });
    const src = zipPath.replaceAll("'", "''");
    const dst = destDir.replaceAll("'", "''");
    runCaptured('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${src}', '${dst}')`,
    ], {
      label: `Extract baseline archive (${commit.slice(0, 12)})`,
    });
    rmSync(zipPath, { force: true });
    return;
  }

  const tarPath = join(destDir, '.baseline-archive.tar');
  runCaptured('git', ['archive', '--format=tar', '-o', tarPath, commit, '--', ...paths], {
    cwd: repoDir,
    env: gitEnv,
    label: `git archive (${commit.slice(0, 12)})`,
  });
  runCaptured('tar', ['-xf', tarPath, '-C', destDir], {
    label: `Extract baseline archive (${commit.slice(0, 12)})`,
  });
  rmSync(tarPath, { force: true });
}

function linkBuildTooling(hostNodeModules, baseDir) {
  if (!existsSync(join(hostNodeModules, 'esbuild')) || !existsSync(join(hostNodeModules, 'typescript', 'bin', 'tsc'))) {
    throw new Error(
      `Host build tooling (esbuild/typescript) not found under ${hostNodeModules}. Run npm ci first.`,
    );
  }
  const canonicalHostNodeModules = canonicalizeExistingPath(hostNodeModules);
  const baseNodeModules = join(baseDir, 'node_modules');
  mkdirSync(baseNodeModules, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const entry of readdirSync(canonicalHostNodeModules, { withFileTypes: true })) {
    if (entry.name === '@qiuyue-os' || entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    symlinkSync(join(canonicalHostNodeModules, entry.name), join(baseNodeModules, entry.name), linkType);
  }
  if (existsSync(join(baseDir, 'sdk', 'app-sdk', 'package.json'))) {
    mkdirSync(join(baseNodeModules, '@qiuyue-os'), { recursive: true });
    symlinkSync(join(baseDir, 'sdk', 'app-sdk'), join(baseNodeModules, '@qiuyue-os', 'app-sdk'), linkType);
  }
  return canonicalHostNodeModules;
}

/**
 * Extract a historical commit via `git archive` into a temporary directory, compile its own SDK
 * (when present), and build its official app bundles offline without mutating the repository.
 * @param {string} repoDir
 * @param {string} commit
 * @param {{ hostNodeModules?: string; tempParentDir?: string }} [options]
 */
export function buildAppsFromGitRef(repoDir, commit, {
  hostNodeModules = resolve(defaultRepoRoot, 'node_modules'),
  tempParentDir = tmpdir(),
} = {}) {
  const rawTempRoot = mkdtempSync(join(tempParentDir, 'qiuyue-baseline-apps-'));
  let tempRoot = rawTempRoot;
  try {
    // Canonicalize symlinked temp paths (e.g. macOS `/var/folders/...` -> `/private/var/folders/...`)
    // so historical `packages/build.mjs` entry guards comparing `import.meta.url` to `process.argv[1]` match.
    tempRoot = canonicalizeExistingPath(rawTempRoot);
    const treeEntries = new Set(
      runGit(repoDir, ['ls-tree', '--name-only', commit]).split(/\r?\n/).filter(Boolean),
    );
    const wanted = ['package.json', 'tsconfig.json', 'packages', 'src', 'sdk'].filter(name => treeEntries.has(name));
    if (!wanted.includes('packages')) {
      throw new Error(`Baseline commit ${commit.slice(0, 12)} does not contain a packages/ directory.`);
    }
    extractArchivePaths(repoDir, commit, wanted, tempRoot);
    const buildScript = join(tempRoot, 'packages', 'build.mjs');
    if (!existsSync(buildScript)) {
      throw new Error(`Baseline commit ${commit.slice(0, 12)} does not contain packages/build.mjs.`);
    }

    const canonicalHostNodeModules = linkBuildTooling(hostNodeModules, tempRoot);

    const sdkTsconfig = join(tempRoot, 'sdk', 'app-sdk', 'tsconfig.json');
    if (existsSync(sdkTsconfig)) {
      const tscBin = join(canonicalHostNodeModules, 'typescript', 'bin', 'tsc');
      runCaptured(process.execPath, [tscBin, '-p', sdkTsconfig], {
        cwd: tempRoot,
        label: `Baseline SDK build (${commit.slice(0, 12)})`,
      });
    }

    const buildRun = runCaptured(process.execPath, [buildScript], {
      cwd: tempRoot,
      label: `Baseline app build (${commit.slice(0, 12)})`,
    });

    const baselinePackages = new Set(
      readdirSync(join(tempRoot, 'packages'), { withFileTypes: true })
        .filter(entry => entry.isDirectory() && existsSync(join(tempRoot, 'packages', entry.name, 'app.json')))
        .map(entry => entry.name),
    );
    const outputAppsDir = join(tempRoot, 'output', 'apps');
    const builtManifests = existsSync(outputAppsDir)
      ? readdirSync(outputAppsDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && existsSync(join(outputAppsDir, entry.name, 'app.json')))
        .map(entry => entry.name)
      : [];
    if (!existsSync(outputAppsDir) || (baselinePackages.size > 0 && builtManifests.length === 0)) {
      const detail = formatCommandOutput(buildRun.stdout, buildRun.stderr)
        || 'No stdout/stderr output was produced (the build script may have exited early without running).';
      const missingReason = existsSync(outputAppsDir)
        ? `produced an empty output/apps/ directory (expected bundles from ${baselinePackages.size} baseline package(s))`
        : 'did not produce output/apps/';
      throw new Error(
        `Baseline build for ${commit.slice(0, 12)} ${missingReason} (script: ${buildScript}).\n${detail}`,
      );
    }
    return {
      tempRoot,
      outputAppsDir,
      baselinePackages,
      cleanup: () => rmSync(tempRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

async function loadCompiledDeps() {
  const distPkgPath = resolve(defaultRepoRoot, 'dist', 'app-pkg.js');
  const distDesktopPath = resolve(defaultRepoRoot, 'dist', 'webui', 'desktop.js');
  if (!existsSync(distPkgPath) || !existsSync(distDesktopPath)) {
    throw new Error('Compiled dist/ output not found. Run `npm run build` before checking app upgrades.');
  }
  const appPkg = await import(pathToFileURL(distPkgPath).href);
  const desktop = await import(pathToFileURL(distDesktopPath).href);
  return {
    computeAppIntegrity: appPkg.computeAppIntegrity,
    installAppPackage: appPkg.installAppPackage,
    listInstalledPackages: appPkg.listInstalledPackages,
    upgradeAppPackages: appPkg.upgradeAppPackages,
    readAppsLockfile: appPkg.readAppsLockfile,
    writeAppsLockfile: appPkg.writeAppsLockfile,
    compareSemver: desktop.compareSemver,
    isSemver: desktop.isSemver,
  };
}

/**
 * Put a bundle where its own release's host installed it. Today's manifest rules need not
 * accept an older manifest; only the upgrade over it has to work.
 */
function placePreviousInstall(source, appsDir, id, { computeAppIntegrity, readAppsLockfile, writeAppsLockfile }) {
  const manifest = JSON.parse(readFileSync(join(source, 'app.json'), 'utf8'));
  assert.equal(manifest.id, id);
  const targetDir = join(appsDir, id);
  cpSync(source, targetDir, { recursive: true });
  const lockfile = readAppsLockfile(appsDir);
  writeAppsLockfile(appsDir, { ...lockfile, apps: { ...lockfile.apps, [id]: {
    id, version: manifest.version, source: { kind: 'builtin-package', ref: id },
    installedAt: new Date().toISOString(), integrity: computeAppIntegrity(targetDir),
  } } });
  return { targetDir, manifest };
}

/**
 * @param {string} previousDir
 * @param {string} currentDir
 * @param {{ apps?: readonly string[]; baselinePackages?: Set<string>; deps?: Record<string, any>; log?: (...args: any[]) => void }} [options]
 */
export async function compareAppBundles(previousDir, currentDir, {
  apps = APPS,
  baselinePackages = undefined,
  deps = undefined,
  log = (...args) => console.log(...args),
} = {}) {
  const resolvedPrevious = resolve(previousDir);
  const resolvedCurrent = resolve(currentDir);
  if (!existsSync(resolvedPrevious)) {
    throw new Error(`Previous output directory does not exist: ${resolvedPrevious}`);
  }
  if (!existsSync(resolvedCurrent)) {
    throw new Error(`Current output directory does not exist: ${resolvedCurrent}. Run \`npm run build:apps\` first.`);
  }
  if (!apps.length) {
    throw new Error('Official app list is empty; refusing no-op upgrade check.');
  }

  const runtime = deps ?? await loadCompiledDeps();
  const { computeAppIntegrity, installAppPackage, listInstalledPackages, upgradeAppPackages, compareSemver, isSemver } = runtime;

  const missingInCurrent = apps.filter(id => !existsSync(join(resolvedCurrent, id, 'app.json')));
  if (missingInCurrent.length > 0) {
    throw new Error(
      `Current official app bundle(s) missing in ${resolvedCurrent}: ${missingInCurrent.join(', ')}. `
      + 'Run `npm run build:apps` first.',
    );
  }

  const presentInPrevious = apps.filter(id => existsSync(join(resolvedPrevious, id, 'app.json')));
  if (presentInPrevious.length === 0) {
    throw new Error(
      `Previous output directory "${resolvedPrevious}" contains none of the expected official apps; `
      + 'refusing empty/no-op upgrade check.',
    );
  }

  const appsDir = canonicalizeExistingPath(mkdtempSync(join(tmpdir(), 'qiuyue-check-upgrades-')));
  const options = {
    appsDir,
    allowSourceBuild: false,
    runCommand: () => assert.fail('Expected self-contained official packages'),
  };
  const blocked = [];
  const targets = [];
  const unchanged = [];
  const newPackages = [];
  const entries = [];

  try {
    for (const id of apps) {
      const next = join(resolvedCurrent, id);
      const manifest = JSON.parse(readFileSync(join(next, 'app.json'), 'utf8'));
      assert.equal(manifest.id, id);
      assert.ok(isSemver(manifest.version), `${id}: invalid current version "${manifest.version}"`);

      if (!existsSync(join(resolvedPrevious, id, 'app.json'))) {
        if (baselinePackages && !baselinePackages.has(id)) {
          await installAppPackage(id, { ...options, bundledAppsDir: resolvedCurrent });
          newPackages.push(id);
          entries.push({ id, from: null, to: manifest.version, status: 'new-package' });
          log(id, '(new)', '->', manifest.version, 'new-package');
          continue;
        }
        throw new Error(`Previous official app bundle missing: ${join(resolvedPrevious, id)}`);
      }

      const old = placePreviousInstall(join(resolvedPrevious, id), appsDir, id, runtime);
      assert.ok(isSemver(old.manifest.version), `${id}: invalid previous version "${old.manifest.version}"`);
      const changed = computeAppIntegrity(next) !== computeAppIntegrity(old.targetDir);
      const canUpgrade = compareSemver(manifest.version, old.manifest.version) > 0;
      const status = !changed ? 'unchanged' : canUpgrade ? 'upgrade' : 'needs version bump';
      entries.push({ id, from: old.manifest.version, to: manifest.version, status });
      log(id, old.manifest.version, '->', manifest.version, status);
      if (changed && !canUpgrade) blocked.push(id);
      else if (changed && canUpgrade) targets.push(id);
      else unchanged.push(id);
    }

    if (targets.length) {
      const result = await upgradeAppPackages(targets, { ...options, bundledAppsDir: resolvedCurrent });
      assert.deepEqual(result.failed, []);
      assert.deepEqual(result.skipped, []);
      assert.equal(result.upgraded.length, targets.length);
    }

    const installed = listInstalledPackages(appsDir);
    assert.equal(installed.length, apps.length);
    for (const pkg of installed) {
      assert.equal(pkg.integrityOk, true, pkg.id);
      assert.equal(pkg.lock.source.kind, 'builtin-package');
      assert.equal(pkg.lock.source.ref, pkg.id);
      assert.equal(pkg.lock.version, pkg.manifest.version);
      if (!blocked.includes(pkg.id)) {
        assert.equal(pkg.currentIntegrity, computeAppIntegrity(join(resolvedCurrent, pkg.id)), pkg.id);
      }
    }

    assert.deepEqual(
      blocked,
      [],
      `Changed official bundles must have a higher version than the previous installation: ${blocked.join(', ')}.`,
    );

    return { entries, targets, unchanged, newPackages, blocked };
  } finally {
    rmSync(appsDir, { recursive: true, force: true });
  }
}

export async function runCheckAppUpgradesCli(argv = process.argv.slice(2), options = {}) {
  const parsed = parseCheckAppUpgradesArgs(argv);
  const log = options.log ?? ((...args) => console.log(...args));

  if (parsed.mode === 'git') {
    const baseline = resolveGitBaseline(parsed.repoDir, { baseRef: parsed.baseRef });
    log(`Baseline: ${baseline.ref} (${baseline.commit.slice(0, 12)}) -> HEAD (${baseline.headCommit.slice(0, 12)})`);
    const repoNodeModules = resolve(parsed.repoDir, 'node_modules');
    const hostNodeModules = options.hostNodeModules
      ?? (existsSync(join(repoNodeModules, 'esbuild')) ? repoNodeModules : resolve(defaultRepoRoot, 'node_modules'));
    const built = buildAppsFromGitRef(parsed.repoDir, baseline.commit, { hostNodeModules });
    try {
      const result = await compareAppBundles(built.outputAppsDir, parsed.currentDir, {
        baselinePackages: built.baselinePackages,
        deps: options.deps,
        log,
      });
      return { baseline, ...result };
    } finally {
      built.cleanup();
    }
  }

  return compareAppBundles(parsed.previousDir, parsed.currentDir, {
    deps: options.deps,
    log,
  });
}

if (isMainScript(import.meta.url)) {
  runCheckAppUpgradesCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

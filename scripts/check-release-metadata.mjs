/**
 * Verify release manifest synchronization, desktop lockfile integrity, CHANGELOG entries,
 * SDK version drift, and duplicate-release tag guards.
 *
 * Zero external npm dependencies (plain Node.js built-ins only) so it can run before `npm ci`
 * in CI, Desktop Release, and Docker Publish workflows.
 *
 * Usage:
 *   node scripts/check-release-metadata.mjs [--repo-dir <dir>] [--release] [--tag <vX.Y.Z>] [--allow-unchanged-sdk]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const defaultRepoRoot = resolve(dirname(scriptPath), '..');
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const REQUIRED_TAURI_CLI_TARGETS = [
  'node_modules/@tauri-apps/cli-win32-x64-msvc',
  'node_modules/@tauri-apps/cli-darwin-arm64',
  'node_modules/@tauri-apps/cli-darwin-x64',
  'node_modules/@tauri-apps/cli-linux-x64-gnu',
];

function parseSemver(raw) {
  const match = SEMVER_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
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

function readJson(filePath, label) {
  if (!existsSync(filePath)) throw new Error(`Missing required manifest: ${label}`);
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseCargoTomlPackageVersion(text, label) {
  let inPackage = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inPackage = line === '[package]';
      continue;
    }
    if (inPackage) {
      const match = /^version\s*=\s*"([^"]+)"$/.exec(line);
      if (match) return match[1];
    }
  }
  throw new Error(`Could not find [package] version in ${label}.`);
}

function parseCargoLockPackageVersion(text, packageName, label) {
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const nameMatch = /^name\s*=\s*"([^"]+)"\s*$/m.exec(block);
    if (nameMatch?.[1] !== packageName) continue;
    const versionMatch = /^version\s*=\s*"([^"]+)"\s*$/m.exec(block);
    if (versionMatch?.[1]) return versionMatch[1];
  }
  throw new Error(`Could not find [[package]] "${packageName}" version in ${label}.`);
}

export function parseChangelog(text) {
  const sections = new Map();
  const links = new Map();
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    const linkMatch = /^\[([^\]]+)\]:\s*(\S+)\s*$/.exec(line);
    if (linkMatch) {
      links.set(linkMatch[1], linkMatch[2]);
    }
  }

  let current = null;
  for (const line of lines) {
    const headingMatch = /^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/.exec(line);
    if (headingMatch) {
      current = {
        name: headingMatch[1],
        date: headingMatch[2] ?? null,
        bodyLines: [],
      };
      sections.set(current.name, current);
      continue;
    }
    if (!current) continue;
    if (/^\[[^\]]+\]:\s*\S+\s*$/.test(line)) {
      current = null;
      continue;
    }
    current.bodyLines.push(line);
  }

  for (const section of sections.values()) {
    section.hasContent = section.bodyLines.some(line => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith('### ');
    });
  }
  return { sections, links };
}

function findLatestAncestorReleaseTag(repoDir, headCommit) {
  const result = tryRunGit(repoDir, [
    'for-each-ref',
    '--merged=HEAD',
    '--format=%(refname:short)\t%(objecttype)\t%(*objectname)\t%(objectname)',
    'refs/tags/v*',
  ]);
  if (!result.ok || !result.stdout) return null;
  const candidates = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [tag, objectType, peeled, objectName] = line.split('\t');
    if (!tag) continue;
    const version = tag.slice(1);
    if (!parseSemver(version)) continue;
    const commit = objectType === 'tag' && peeled ? peeled : objectName;
    if (!commit || commit === headCommit) continue;
    candidates.push({ tag, version, commit });
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates[0] ?? null;
}

export function parseReleaseMetadataArgs(argv) {
  let repoDir = defaultRepoRoot;
  let release = false;
  let tag = null;
  let allowUnchangedSdk = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--release') {
      release = true;
    } else if (arg === '--allow-unchanged-sdk') {
      allowUnchangedSdk = true;
    } else if (arg === '--tag') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --tag.');
      tag = value;
      release = true;
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
      if (!tag) throw new Error('Missing value for --tag.');
      release = true;
    } else if (arg === '--repo-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --repo-dir.');
      repoDir = resolve(value);
    } else if (arg.startsWith('--repo-dir=')) {
      const value = arg.slice('--repo-dir='.length);
      if (!value) throw new Error('Missing value for --repo-dir.');
      repoDir = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { repoDir, release, tag, allowUnchangedSdk };
}

/**
 * @param {{ repoDir?: string; release?: boolean; tag?: string | null; allowUnchangedSdk?: boolean; log?: (message: string) => void }} [options]
 */
export function checkReleaseMetadata({
  repoDir = defaultRepoRoot,
  release = false,
  tag = null,
  allowUnchangedSdk = false,
  log = message => console.log(message),
} = {}) {
  const isRelease = Boolean(release || tag !== null);
  const root = resolve(repoDir);
  const errors = [];
  const notes = [];

  // 1. Version synchronization across root, lockfile, desktop, Tauri, and Cargo manifests.
  const rootPkg = readJson(join(root, 'package.json'), 'package.json');
  const rootLock = readJson(join(root, 'package-lock.json'), 'package-lock.json');
  const desktopPkg = readJson(join(root, 'desktop', 'package.json'), 'desktop/package.json');
  const desktopLock = readJson(join(root, 'desktop', 'package-lock.json'), 'desktop/package-lock.json');
  const tauriConf = readJson(join(root, 'desktop', 'src-tauri', 'tauri.conf.json'), 'desktop/src-tauri/tauri.conf.json');
  const cargoTomlPath = join(root, 'desktop', 'src-tauri', 'Cargo.toml');
  const cargoLockPath = join(root, 'desktop', 'src-tauri', 'Cargo.lock');
  if (!existsSync(cargoTomlPath)) throw new Error('Missing required manifest: desktop/src-tauri/Cargo.toml');
  if (!existsSync(cargoLockPath)) throw new Error('Missing required manifest: desktop/src-tauri/Cargo.lock');

  const version = rootPkg.version;
  if (typeof version !== 'string' || !parseSemver(version)) {
    errors.push(`package.json has invalid SemVer version "${String(version)}".`);
  }

  const versionSources = [
    ['package-lock.json (version)', rootLock.version],
    ['package-lock.json (packages[""].version)', rootLock.packages?.['']?.version],
    ['desktop/package.json', desktopPkg.version],
    ['desktop/package-lock.json (version)', desktopLock.version],
    ['desktop/package-lock.json (packages[""].version)', desktopLock.packages?.['']?.version],
    ['desktop/src-tauri/tauri.conf.json', tauriConf.version],
    ['desktop/src-tauri/Cargo.toml', parseCargoTomlPackageVersion(readFileSync(cargoTomlPath, 'utf8'), 'desktop/src-tauri/Cargo.toml')],
    ['desktop/src-tauri/Cargo.lock', parseCargoLockPackageVersion(readFileSync(cargoLockPath, 'utf8'), 'qiuyue-os-desktop', 'desktop/src-tauri/Cargo.lock')],
  ];
  for (const [label, found] of versionSources) {
    if (found !== version) {
      errors.push(`Version mismatch: ${label} is "${String(found)}", expected "${String(version)}" (from package.json).`);
    }
  }

  // 2. Desktop lockfile integrity and cross-platform Tauri CLI entries.
  if (typeof desktopLock.lockfileVersion !== 'number' || desktopLock.lockfileVersion < 3) {
    errors.push(`desktop/package-lock.json must use lockfileVersion >= 3 (got ${String(desktopLock.lockfileVersion)}).`);
  }
  const desktopCliRange = desktopPkg.devDependencies?.['@tauri-apps/cli'];
  const lockedCliRange = desktopLock.packages?.['']?.devDependencies?.['@tauri-apps/cli'];
  if (!desktopCliRange || lockedCliRange !== desktopCliRange) {
    errors.push(
      `desktop/package-lock.json @tauri-apps/cli range "${String(lockedCliRange)}" does not match desktop/package.json "${String(desktopCliRange)}".`,
    );
  }
  const lockedCli = desktopLock.packages?.['node_modules/@tauri-apps/cli'];
  if (!lockedCli?.version || !lockedCli?.integrity || !lockedCli?.resolved) {
    errors.push('desktop/package-lock.json is missing a complete node_modules/@tauri-apps/cli entry.');
  }
  for (const targetKey of REQUIRED_TAURI_CLI_TARGETS) {
    const entry = desktopLock.packages?.[targetKey];
    if (!entry?.version || !entry?.integrity || !entry?.resolved || entry.optional !== true) {
      errors.push(`desktop/package-lock.json is missing cross-platform optional entry "${targetKey}".`);
    } else if (lockedCli?.version && entry.version !== lockedCli.version) {
      errors.push(`desktop/package-lock.json entry "${targetKey}" version ${entry.version} does not match @tauri-apps/cli ${lockedCli.version}.`);
    }
  }

  // 3. Standalone @qiuyue-os/app-sdk manifest vs root lockfile synchronization.
  const sdkPkg = readJson(join(root, 'sdk', 'app-sdk', 'package.json'), 'sdk/app-sdk/package.json');
  const sdkVersion = sdkPkg.version;
  if (typeof sdkVersion !== 'string' || !parseSemver(sdkVersion)) {
    errors.push(`sdk/app-sdk/package.json has invalid SemVer version "${String(sdkVersion)}".`);
  }
  const lockedSdkVersion = rootLock.packages?.['sdk/app-sdk']?.version;
  if (lockedSdkVersion !== sdkVersion) {
    errors.push(
      `Version mismatch: package-lock.json packages["sdk/app-sdk"].version is "${String(lockedSdkVersion)}", expected "${String(sdkVersion)}".`,
    );
  }

  // 4. CHANGELOG.md structure.
  const changelogPath = join(root, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    errors.push('Missing CHANGELOG.md.');
  }
  const changelog = existsSync(changelogPath)
    ? parseChangelog(readFileSync(changelogPath, 'utf8'))
    : { sections: new Map(), links: new Map() };
  const currentReleaseSection = changelog.sections.get(version);
  if (!currentReleaseSection || !currentReleaseSection.date || !currentReleaseSection.hasContent) {
    errors.push(`CHANGELOG.md must contain a dated non-empty "## [${version}] - YYYY-MM-DD" section.`);
  }
  if (!changelog.links.has(version)) {
    errors.push(`CHANGELOG.md is missing the comparison link "[${version}]: ...".`);
  }

  // 5. Git tag, duplicate-release prevention, and SDK drift checks.
  const insideGit = tryRunGit(root, ['rev-parse', '--is-inside-work-tree']);
  const isGitRepo = insideGit.ok && insideGit.stdout === 'true';
  let headCommit = null;
  let existingTagCommit = null;
  let isShallow = false;
  let prevTag = null;
  let sdkChangedSincePrevTag = false;
  let sdkChangedFiles = [];

  if (isGitRepo) {
    const head = tryRunGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (head.ok && head.stdout) headCommit = head.stdout;
    const shallow = tryRunGit(root, ['rev-parse', '--is-shallow-repository']);
    isShallow = shallow.ok && shallow.stdout === 'true';

    if (isRelease && isShallow) {
      errors.push(
        'Cannot verify release tag uniqueness or SDK diff in a shallow git clone. '
        + 'Fetch full history and tags (git fetch --unshallow --tags or actions/checkout fetch-depth: 0).',
      );
    }

    if (tag !== null) {
      const expectedTag = `v${version}`;
      if (tag !== expectedTag) {
        errors.push(`Release tag "${tag}" does not match manifest version "${expectedTag}".`);
      }
    }

    const versionTag = `v${version}`;
    const existingTag = tryRunGit(root, ['rev-parse', '--verify', `refs/tags/${versionTag}^{commit}`]);
    if (existingTag.ok && existingTag.stdout) {
      existingTagCommit = existingTag.stdout;
    }

    if (existingTagCommit && headCommit && existingTagCommit !== headCommit) {
      if (isRelease) {
        errors.push(
          `Duplicate release blocked: tag "${versionTag}" already points to commit ${existingTagCommit.slice(0, 12)} `
          + `(HEAD is ${headCommit.slice(0, 12)}). Bump package.json, package-lock.json, desktop/package.json, `
          + 'desktop/package-lock.json, desktop/src-tauri/tauri.conf.json, desktop/src-tauri/Cargo.toml, '
          + 'desktop/src-tauri/Cargo.lock, and CHANGELOG.md before tagging a new release.',
        );
      } else {
        const unreleased = changelog.sections.get('Unreleased');
        if (!unreleased || !unreleased.hasContent) {
          errors.push(
            `HEAD (${headCommit.slice(0, 12)}) is ahead of existing tag "${versionTag}" (${existingTagCommit.slice(0, 12)}), `
            + 'so CHANGELOG.md must contain a non-empty "## [Unreleased]" section.',
          );
        }
        const unreleasedLink = changelog.links.get('Unreleased');
        if (!unreleasedLink || !unreleasedLink.includes(`${versionTag}...HEAD`)) {
          errors.push(
            `CHANGELOG.md must define "[Unreleased]: .../compare/${versionTag}...HEAD" while HEAD is ahead of ${versionTag}.`,
          );
        }
        notes.push(
          `Tag ${versionTag} already points to ${existingTagCommit.slice(0, 12)} while HEAD is ${headCommit.slice(0, 12)}; `
          + 'unreleased changes are tracked under [Unreleased]. Bump manifests before tagging a release.',
        );
      }
    }

    if (headCommit && !isShallow) {
      prevTag = findLatestAncestorReleaseTag(root, headCommit);
      if (prevTag) {
        const sdkDiff = tryRunGit(root, ['diff', '--name-only', prevTag.commit, 'HEAD', '--', 'sdk/app-sdk/src/']);
        if (sdkDiff.ok && sdkDiff.stdout) {
          sdkChangedFiles = sdkDiff.stdout.split(/\r?\n/).filter(Boolean);
          sdkChangedSincePrevTag = sdkChangedFiles.length > 0;
        }
        if (sdkChangedSincePrevTag) {
          const prevSdkRaw = tryRunGit(root, ['show', `${prevTag.commit}:sdk/app-sdk/package.json`]);
          let prevSdkVersion = null;
          if (prevSdkRaw.ok && prevSdkRaw.stdout) {
            try {
              prevSdkVersion = JSON.parse(prevSdkRaw.stdout).version ?? null;
            } catch {
              prevSdkVersion = null;
            }
          }
          if (prevSdkVersion && compareSemver(sdkVersion, prevSdkVersion) <= 0) {
            const detail =
              `sdk/app-sdk/src/ changed since ${prevTag.tag} (${sdkChangedFiles.join(', ')}), `
              + `but sdk/app-sdk/package.json is still ${sdkVersion}.`;
            if (isRelease && !allowUnchangedSdk) {
              errors.push(
                `${detail} Bump @qiuyue-os/app-sdk before release or pass --allow-unchanged-sdk if intentionally not republishing the SDK.`,
              );
            } else {
              notes.push(`${detail} Review @qiuyue-os/app-sdk version before publishing to npm.`);
            }
          }
        }
      }
    }
  } else if (isRelease) {
    errors.push(`Cannot verify release tag uniqueness outside a git repository: ${root}.`);
  }

  for (const note of notes) log(`Note: ${note}`);

  if (errors.length > 0) {
    const message = `Release metadata check failed:\n- ${errors.join('\n- ')}`;
    throw new Error(message);
  }

  const mode = isRelease ? (tag ? `release (${tag})` : 'release') : 'dev';
  log(`Release metadata OK [${mode}]: app=${version}, sdk=${sdkVersion}, tauri-cli=${lockedCli?.version}`);
  return {
    ok: true,
    mode,
    version,
    sdkVersion,
    tauriCliVersion: lockedCli?.version ?? null,
    headCommit,
    existingTagCommit,
    prevTag,
    sdkChangedSincePrevTag,
    sdkChangedFiles,
    notes,
  };
}

function isMainScript() {
  if (!process.argv[1]) return false;
  const normalize = p => {
    const resolved = existsSync(p) ? realpathSync(p) : resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(process.argv[1]) === normalize(scriptPath);
}

if (isMainScript()) {
  try {
    const args = parseReleaseMetadataArgs(process.argv.slice(2));
    checkReleaseMetadata(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

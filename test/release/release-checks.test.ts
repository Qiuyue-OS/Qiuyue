import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { preProcessFile } from 'typescript';
import { pathToFileURL } from 'node:url';
import { buildAppsFromGitRef, compareAppBundles, parseCheckAppUpgradesArgs, resolveGitBaseline } from '../../scripts/check-app-upgrades.mjs';
import { checkReleaseMetadata, parseChangelog, parseReleaseMetadataArgs } from '../../scripts/check-release-metadata.mjs';
import { computeAppIntegrity, installAppPackage, listInstalledPackages, readAppsLockfile, upgradeAppPackages, writeAppsLockfile } from '../../src/app-pkg.js';
import { compareSemver, isSemver } from '../../src/webui/desktop.js';

const repoRoot = resolve(process.cwd());
const deps = {
  computeAppIntegrity,
  installAppPackage,
  listInstalledPackages,
  upgradeAppPackages,
  readAppsLockfile,
  writeAppsLockfile,
  compareSemver,
  isSemver,
};

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test Author']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
}

function writeFakeBundle(baseDir: string, id: string, version: string, code: string): void {
  const dir = join(baseDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.json'), JSON.stringify({
    id,
    apiVersion: 3,
    name: `Demo ${id}`,
    version,
    category: 'utility',
  }, null, 2) + '\n');
  writeFileSync(join(dir, 'index.mjs'), code);
}

function seedReleaseRepo(dir: string, {
  version = '0.1.3',
  sdkVersion = '0.1.0',
  includeUnreleased = true,
  unreleasedBaseTag = 'v0.1.3',
  cargoVersion = version,
}: {
  version?: string;
  sdkVersion?: string;
  includeUnreleased?: boolean;
  unreleasedBaseTag?: string;
  cargoVersion?: string;
} = {}): void {
  mkdirSync(join(dir, 'desktop', 'src-tauri'), { recursive: true });
  mkdirSync(join(dir, 'sdk', 'app-sdk', 'src'), { recursive: true });

  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'qiuyue-digital-life',
    version,
  }, null, 2) + '\n');

  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    name: 'qiuyue-digital-life',
    version,
    lockfileVersion: 3,
    packages: {
      '': { name: 'qiuyue-digital-life', version },
      'sdk/app-sdk': { name: '@qiuyue-os/app-sdk', version: sdkVersion },
    },
  }, null, 2) + '\n');

  writeFileSync(join(dir, 'desktop', 'package.json'), JSON.stringify({
    name: 'qiuyue-os-desktop',
    version,
    devDependencies: { '@tauri-apps/cli': '^2.5.0' },
  }, null, 2) + '\n');

  writeFileSync(join(dir, 'desktop', 'package-lock.json'), JSON.stringify({
    name: 'qiuyue-os-desktop',
    version,
    lockfileVersion: 3,
    packages: {
      '': { name: 'qiuyue-os-desktop', version, devDependencies: { '@tauri-apps/cli': '^2.5.0' } },
      'node_modules/@tauri-apps/cli': {
        version: '2.13.1',
        resolved: 'https://registry.npmjs.org/@tauri-apps/cli/-/cli-2.13.1.tgz',
        integrity: 'sha512-cli',
        dev: true,
      },
      'node_modules/@tauri-apps/cli-win32-x64-msvc': {
        version: '2.13.1',
        resolved: 'https://registry.npmjs.org/@tauri-apps/cli-win32-x64-msvc/-/cli-win32-x64-msvc-2.13.1.tgz',
        integrity: 'sha512-win',
        optional: true,
      },
      'node_modules/@tauri-apps/cli-darwin-arm64': {
        version: '2.13.1',
        resolved: 'https://registry.npmjs.org/@tauri-apps/cli-darwin-arm64/-/cli-darwin-arm64-2.13.1.tgz',
        integrity: 'sha512-mac-arm64',
        optional: true,
      },
      'node_modules/@tauri-apps/cli-darwin-x64': {
        version: '2.13.1',
        resolved: 'https://registry.npmjs.org/@tauri-apps/cli-darwin-x64/-/cli-darwin-x64-2.13.1.tgz',
        integrity: 'sha512-mac-x64',
        optional: true,
      },
      'node_modules/@tauri-apps/cli-linux-x64-gnu': {
        version: '2.13.1',
        resolved: 'https://registry.npmjs.org/@tauri-apps/cli-linux-x64-gnu/-/cli-linux-x64-gnu-2.13.1.tgz',
        integrity: 'sha512-linux',
        optional: true,
      },
    },
  }, null, 2) + '\n');

  writeFileSync(join(dir, 'desktop', 'src-tauri', 'tauri.conf.json'), JSON.stringify({
    productName: 'Qiuyue OS',
    version,
  }, null, 2) + '\n');

  writeFileSync(join(dir, 'desktop', 'src-tauri', 'Cargo.toml'), [
    '[package]',
    'name = "qiuyue-os-desktop"',
    `version = "${cargoVersion}"`,
    '',
    '[dependencies]',
    'tauri = "2"',
    '',
  ].join('\n'));

  writeFileSync(join(dir, 'desktop', 'src-tauri', 'Cargo.lock'), [
    'version = 4',
    '',
    '[[package]]',
    'name = "other-dep"',
    'version = "9.9.9"',
    '',
    '[[package]]',
    'name = "qiuyue-os-desktop"',
    `version = "${cargoVersion}"`,
    '',
  ].join('\n'));

  writeFileSync(join(dir, 'sdk', 'app-sdk', 'package.json'), JSON.stringify({
    name: '@qiuyue-os/app-sdk',
    version: sdkVersion,
  }, null, 2) + '\n');
  writeFileSync(join(dir, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const v = 1;\n');

  const changelogParts = [
    '# Changelog',
    '',
  ];
  if (includeUnreleased) {
    changelogParts.push(
      '## [Unreleased]',
      '',
      '### Fixed',
      '',
      '- Synthetic unreleased change.',
      '',
    );
  }
  changelogParts.push(
    `## [${version}] - 2026-12-25`,
    '',
    '### Fixed',
    '',
    `- Release ${version} summary.`,
    '',
  );
  if (includeUnreleased) {
    changelogParts.push(`[Unreleased]: https://github.com/Qiuyue-OS/Qiuyue/compare/${unreleasedBaseTag}...HEAD`);
  }
  changelogParts.push(`[${version}]: https://github.com/Qiuyue-OS/Qiuyue/releases/tag/v${version}`, '');
  writeFileSync(join(dir, 'CHANGELOG.md'), changelogParts.join('\n'));
}

test('Dockerfile runs compiled prompt checks in builder and excludes test tools and private files from runtime', () => {
  const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8');
  const dockerignore = readFileSync(join(repoRoot, '.dockerignore'), 'utf8');

  const splitIdx = dockerfile.indexOf('FROM node:24-bookworm-slim AS runtime');
  assert.ok(splitIdx > 0, 'Dockerfile must define a separate runtime stage');
  const builderStage = dockerfile.slice(0, splitIdx);
  const runtimeStage = dockerfile.slice(splitIdx);

  // Builder copies only compiled-prompts.test.mjs and runs test:built-prompts before and after --omit=dev.
  assert.match(builderStage, /^COPY test\/compiled-prompts\.test\.mjs \.\/test\/compiled-prompts\.test\.mjs$/m);
  assert.doesNotMatch(builderStage, /^COPY test\/\s/m);
  assert.match(builderStage, /^RUN npm run build && npm run test:built-prompts && npm run build:apps$/m);
  assert.match(builderStage, /^RUN npm ci --omit=dev --ignore-scripts && npm run test:built-prompts$/m);

  // Runtime copies only compiled runtime artifacts, never test/, src/, packages/, scripts/, or sdk/src/.
  assert.doesNotMatch(runtimeStage, /\/app\/test|\/app\/src|\/app\/packages|\/app\/scripts|\/app\/sdk\/app-sdk\/src/);
  assert.doesNotMatch(runtimeStage, /^COPY --from=builder \/app\/sdk\/ \.\/sdk\/$/m);
  assert.match(runtimeStage, /COPY --chown=node:node --from=builder \/app\/sdk\/app-sdk\/dist\/ \.\/sdk\/app-sdk\/dist\//);
  assert.match(runtimeStage, /COPY --chown=node:node --from=builder \/app\/dist\/ \.\/dist\//);
  assert.match(runtimeStage, /COPY --chown=node:node --from=builder \/app\/output\/apps\/ \/app\/bundled-apps\//);
  for (const line of runtimeStage.split(/\r?\n/).filter(line => line.startsWith('COPY '))) {
    assert.match(
      line,
      /^COPY --chown=node:node /,
      'Runtime files must belong to the node user so a restrictive build-context umask cannot block startup',
    );
  }

  // .dockerignore uses allowlist with only compiled-prompts.test.mjs under test/ and excludes private files.
  const lines = dockerignore.split(/\r?\n/).map(line => line.trim());
  assert.ok(lines.includes('*'));
  assert.ok(lines.includes('!test/compiled-prompts.test.mjs'));
  assert.ok(!lines.includes('!test/'), '.dockerignore must not allow the whole test/ directory');
  for (const requiredExclusion of [
    '**/system-prompt.md*',
    '**/system-policy.md*',
    '**/system-policy-*.md*',
    '**/providers.json',
    '**/providers.json.*',
    '**/config.json',
    '**/credentials.json',
    '**/.env*',
    '**/*.tmp',
    '**/*.lock',
    '**/*.before-identities-*',
    '**/*.pre-apps-migration.*',
    '**/.webui-check-*',
  ]) {
    assert.ok(lines.includes(requiredExclusion), `.dockerignore must exclude ${requiredExclusion}`);
  }
});

test('compareAppBundles verifies unchanged, upgraded, missing-bump, downgrade, and empty-dir cases', async t => {
  const work = makeTempDir(t, 'qiuyue-upgrade-gate-');
  const prevDir = join(work, 'prev');
  const nextDir = join(work, 'next');

  writeFakeBundle(prevDir, 'alpha', '1.0.0', 'export default { v: 1 };\n');
  writeFakeBundle(prevDir, 'beta', '1.0.0', 'export default { v: 1 };\n');
  writeFakeBundle(nextDir, 'alpha', '1.0.1', 'export default { v: 2 };\n');
  writeFakeBundle(nextDir, 'beta', '1.0.0', 'export default { v: 1 };\n');

  const logs: string[] = [];
  const ok = await compareAppBundles(prevDir, nextDir, {
    apps: ['alpha', 'beta'],
    deps,
    log: (...args) => logs.push(args.join(' ')),
  });
  assert.deepEqual(ok.targets, ['alpha']);
  assert.deepEqual(ok.unchanged, ['beta']);
  assert.deepEqual(ok.blocked, []);
  assert.ok(logs.some(line => line.includes('alpha 1.0.0 -> 1.0.1 upgrade')));
  assert.ok(logs.some(line => line.includes('beta 1.0.0 -> 1.0.0 unchanged')));

  // Missing version bump on changed bundle must fail.
  const unbumpedDir = join(work, 'unbumped');
  writeFakeBundle(unbumpedDir, 'alpha', '1.0.0', 'export default { v: 2 };\n');
  writeFakeBundle(unbumpedDir, 'beta', '1.0.0', 'export default { v: 1 };\n');
  await assert.rejects(
    compareAppBundles(prevDir, unbumpedDir, { apps: ['alpha', 'beta'], deps, log: () => {} }),
    /Changed official bundles must have a higher version.*alpha/,
  );

  // Version downgrade must fail.
  const downgradePrev = join(work, 'downgrade-prev');
  const downgradeNext = join(work, 'downgrade-next');
  writeFakeBundle(downgradePrev, 'alpha', '1.0.2', 'export default { v: 2 };\n');
  writeFakeBundle(downgradeNext, 'alpha', '1.0.1', 'export default { v: 1 };\n');
  await assert.rejects(
    compareAppBundles(downgradePrev, downgradeNext, { apps: ['alpha'], deps, log: () => {} }),
    /Changed official bundles must have a higher version.*alpha/,
  );

  // Empty previous directory must never silently pass.
  const emptyDir = join(work, 'empty');
  mkdirSync(emptyDir, { recursive: true });
  await assert.rejects(
    compareAppBundles(emptyDir, nextDir, { apps: ['alpha', 'beta'], deps, log: () => {} }),
    /refusing empty\/no-op upgrade check/,
  );

  // Missing current bundle must fail.
  const missingCurrent = join(work, 'missing-current');
  writeFakeBundle(missingCurrent, 'alpha', '1.0.1', 'export default { v: 2 };\n');
  await assert.rejects(
    compareAppBundles(prevDir, missingCurrent, { apps: ['alpha', 'beta'], deps, log: () => {} }),
    /Current official app bundle\(s\) missing.*beta/,
  );
});

test('resolveGitBaseline handles tags, tag-on-HEAD exclusion, shallow clones, missing tags, and self-comparison', t => {
  const work = makeTempDir(t, 'qiuyue-git-baseline-');
  const originRepo = join(work, 'origin');
  mkdirSync(originRepo, { recursive: true });
  initGitRepo(originRepo);

  writeFileSync(join(originRepo, 'file.txt'), 'v1\n');
  git(originRepo, ['add', '.']);
  git(originRepo, ['commit', '-m', 'c1']);
  git(originRepo, ['tag', '-a', 'v0.1.2', '-m', 'v0.1.2']);

  writeFileSync(join(originRepo, 'file.txt'), 'v2\n');
  git(originRepo, ['add', '.']);
  git(originRepo, ['commit', '-m', 'c2']);
  const c2 = git(originRepo, ['rev-parse', 'HEAD']);
  git(originRepo, ['tag', '-a', 'v0.1.3', '-m', 'v0.1.3']);

  writeFileSync(join(originRepo, 'file.txt'), 'v3\n');
  git(originRepo, ['add', '.']);
  git(originRepo, ['commit', '-m', 'c3']);
  const c3 = git(originRepo, ['rev-parse', 'HEAD']);

  // Normal checkout ahead of v0.1.3 resolves v0.1.3.
  const auto = resolveGitBaseline(originRepo);
  assert.equal(auto.ref, 'v0.1.3');
  assert.equal(auto.commit, c2);
  assert.equal(auto.headCommit, c3);
  assert.equal(auto.source, 'latest-tag');

  // When HEAD itself is tagged v0.1.4, auto-discovery skips v0.1.4 and compares against v0.1.3.
  git(originRepo, ['tag', '-a', 'v0.1.4', '-m', 'v0.1.4']);
  const onReleaseTag = resolveGitBaseline(originRepo);
  assert.equal(onReleaseTag.ref, 'v0.1.3');
  assert.equal(onReleaseTag.commit, c2);

  // Explicit --base-ref pointing to HEAD must fail (no self-comparison).
  assert.throws(() => resolveGitBaseline(originRepo, { baseRef: 'HEAD' }), /refusing self-comparison/);
  assert.throws(() => resolveGitBaseline(originRepo, { baseRef: 'v0.1.4' }), /refusing self-comparison/);

  // Explicit --base-ref pointing to a valid older tag succeeds.
  const explicit = resolveGitBaseline(originRepo, { baseRef: 'v0.1.2' });
  assert.equal(explicit.ref, 'v0.1.2');
  assert.equal(explicit.source, 'explicit');

  // Missing explicit ref fails cleanly.
  assert.throws(() => resolveGitBaseline(originRepo, { baseRef: 'v9.9.9' }), /could not be resolved/);

  // Shallow clone must explicitly fail for auto-discovery and missing refs.
  const shallowRepo = join(work, 'shallow');
  git(work, ['clone', '--depth', '1', '--no-tags', pathToFileURL(originRepo).href, shallowRepo]);
  assert.throws(() => resolveGitBaseline(shallowRepo), /shallow git clone/);
  assert.throws(() => resolveGitBaseline(shallowRepo, { baseRef: 'v0.1.3' }), /shallow clone/);

  // Full repo with no release tags must explicitly fail.
  const noTagRepo = join(work, 'no-tags');
  mkdirSync(noTagRepo, { recursive: true });
  initGitRepo(noTagRepo);
  writeFileSync(join(noTagRepo, 'a.txt'), '1\n');
  git(noTagRepo, ['add', '.']);
  git(noTagRepo, ['commit', '-m', 'first']);
  writeFileSync(join(noTagRepo, 'a.txt'), '2\n');
  git(noTagRepo, ['add', '.']);
  git(noTagRepo, ['commit', '-m', 'second']);
  assert.throws(() => resolveGitBaseline(noTagRepo), /No reachable ancestor release tag/);

  // Argument parsing sanity checks.
  assert.equal(parseCheckAppUpgradesArgs(['--from-git']).mode, 'git');
  assert.equal(parseCheckAppUpgradesArgs(['--base-ref', 'v0.1.3']).baseRef, 'v0.1.3');
  assert.equal(parseCheckAppUpgradesArgs(['/tmp/prev']).mode, 'dir');
  assert.throws(() => parseCheckAppUpgradesArgs([]), /Usage:/);
});

test('buildAppsFromGitRef builds historical SDK and packages offline and catches shared-SDK changes without version bump', async t => {
  const work = makeTempDir(t, 'qiuyue-git-build-');
  const repo = join(work, 'repo');
  mkdirSync(join(repo, 'sdk', 'app-sdk', 'src'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'packages', 'alpha'), { recursive: true });
  initGitRepo(repo);

  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }, null, 2) + '\n');
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'package.json'), JSON.stringify({
    name: '@qiuyue-os/app-sdk',
    version: '0.1.0',
    type: 'module',
    main: './dist/index.js',
    exports: { '.': './dist/index.js' },
  }, null, 2) + '\n');
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', outDir: 'dist', rootDir: 'src', skipLibCheck: true },
    include: ['src/**/*.ts'],
  }, null, 2) + '\n');
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const helper = () => "v1";\n');
  writeFileSync(join(repo, 'src', 'app-sdk.ts'), "export * from '@qiuyue-os/app-sdk';\n");
  writeFileSync(join(repo, 'packages', 'alpha', 'app.json'), JSON.stringify({
    id: 'alpha',
    apiVersion: 3,
    name: 'Alpha',
    version: '1.0.0',
    category: 'utility',
  }, null, 2) + '\n');
  writeFileSync(join(repo, 'packages', 'alpha', 'index.ts'), [
    "import { helper } from '../../src/app-sdk.js';",
    'export default { id: "alpha", apiVersion: 3, value: helper() };',
    '',
  ].join('\n'));
  writeFileSync(join(repo, 'packages', 'build.mjs'), [
    "import { build } from 'esbuild';",
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { dirname, join, resolve } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    'const root = dirname(fileURLToPath(import.meta.url));',
    'const out = resolve(root, "../output/apps/alpha");',
    'mkdirSync(out, { recursive: true });',
    'const res = await build({ entryPoints: [join(root, "alpha", "index.ts")], bundle: true, platform: "node", format: "esm", target: "node24", write: false });',
    'writeFileSync(join(out, "index.mjs"), res.outputFiles[0].text);',
    'writeFileSync(join(out, "app.json"), readFileSync(join(root, "alpha", "app.json"), "utf8"));',
    '',
  ].join('\n'));

  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'v0.1.0']);
  git(repo, ['tag', '-a', 'v0.1.0', '-m', 'v0.1.0']);

  // Modify shared SDK helper WITHOUT bumping packages/alpha/app.json version.
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const helper = () => "v2";\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'change shared sdk']);

  const hostNodeModules = resolve(repoRoot, 'node_modules');
  const baseline = resolveGitBaseline(repo);
  assert.equal(baseline.ref, 'v0.1.0');
  const prevBuilt = buildAppsFromGitRef(repo, baseline.commit, { hostNodeModules });
  t.after(() => prevBuilt.cleanup());
  const headCommit = git(repo, ['rev-parse', 'HEAD']);
  const curBuilt = buildAppsFromGitRef(repo, headCommit, { hostNodeModules });
  t.after(() => curBuilt.cleanup());

  assert.match(readFileSync(join(prevBuilt.outputAppsDir, 'alpha', 'index.mjs'), 'utf8'), /"v1"/);
  assert.match(readFileSync(join(curBuilt.outputAppsDir, 'alpha', 'index.mjs'), 'utf8'), /"v2"/);
  await assert.rejects(
    compareAppBundles(prevBuilt.outputAppsDir, curBuilt.outputAppsDir, {
      apps: ['alpha'],
      baselinePackages: prevBuilt.baselinePackages,
      deps,
      log: () => {},
    }),
    /Changed official bundles must have a higher version.*alpha/,
  );

  // Now bump alpha to 1.0.1 and verify upgrade check passes.
  writeFileSync(join(repo, 'packages', 'alpha', 'app.json'), JSON.stringify({
    id: 'alpha',
    apiVersion: 3,
    name: 'Alpha',
    version: '1.0.1',
    category: 'utility',
  }, null, 2) + '\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'bump alpha']);
  const bumpedCommit = git(repo, ['rev-parse', 'HEAD']);
  const bumpedBuilt = buildAppsFromGitRef(repo, bumpedCommit, { hostNodeModules });
  t.after(() => bumpedBuilt.cleanup());

  const ok = await compareAppBundles(prevBuilt.outputAppsDir, bumpedBuilt.outputAppsDir, {
    apps: ['alpha'],
    baselinePackages: prevBuilt.baselinePackages,
    deps,
    log: () => {},
  });
  assert.deepEqual(ok.targets, ['alpha']);
  assert.deepEqual(ok.blocked, []);
});

test('buildAppsFromGitRef canonicalizes symlinked temp dirs (macOS /var -> /private/var) and surfaces baseline diagnostics', t => {
  const work = makeTempDir(t, 'qiuyue-symlink-tmpdir-');
  const repo = join(work, 'repo');
  mkdirSync(join(repo, 'packages', 'alpha'), { recursive: true });
  initGitRepo(repo);

  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }, null, 2) + '\n');
  writeFileSync(join(repo, 'packages', 'alpha', 'app.json'), JSON.stringify({
    id: 'alpha',
    apiVersion: 3,
    name: 'Alpha',
    version: '1.0.0',
    category: 'utility',
  }, null, 2) + '\n');
  writeFileSync(join(repo, 'packages', 'alpha', 'index.ts'), 'export default { id: "alpha", apiVersion: 3 };\n');

  // Replicate the exact legacy v0.1.3 (`edaa7dc`) entry guard that compares `import.meta.url`
  // against `pathToFileURL(resolve(process.argv[1])).href` without `realpathSync`.
  writeFileSync(join(repo, 'packages', 'build.mjs'), [
    "import { build } from 'esbuild';",
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { dirname, join, resolve } from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    'const root = dirname(fileURLToPath(import.meta.url));',
    'if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {',
    '  const out = resolve(root, "../output/apps/alpha");',
    '  mkdirSync(out, { recursive: true });',
    '  const res = await build({ entryPoints: [join(root, "alpha", "index.ts")], bundle: true, platform: "node", format: "esm", target: "node24", write: false });',
    '  writeFileSync(join(out, "index.mjs"), res.outputFiles[0].text);',
    '  writeFileSync(join(out, "app.json"), readFileSync(join(root, "alpha", "app.json"), "utf8"));',
    '  console.log("alpha:", out);',
    '}',
    '',
  ].join('\n'));

  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'legacy build guard']);
  const legacyCommit = git(repo, ['rev-parse', 'HEAD']);

  // Simulate macOS `/var/folders/...` -> `/private/var/folders/...` symlinked temp directory.
  const realTmp = join(work, 'private', 'var-tmp');
  const linkTmp = join(work, 'var-tmp');
  mkdirSync(realTmp, { recursive: true });
  symlinkSync(realTmp, linkTmp, process.platform === 'win32' ? 'junction' : 'dir');

  const hostNodeModules = resolve(repoRoot, 'node_modules');
  const rawCanonicalTmp = typeof realpathSync.native === 'function' ? realpathSync.native(realTmp) : realpathSync(realTmp);
  const canonicalRealTmp = process.platform === 'win32'
    ? rawCanonicalTmp.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\([A-Za-z]:(?:\\|$))/, '$1')
    : rawCanonicalTmp;

  // 1. Direct API call with symlinked tempParentDir resolves realpath and builds bundles.
  const built = buildAppsFromGitRef(repo, legacyCommit, { hostNodeModules, tempParentDir: linkTmp });
  t.after(() => built.cleanup());
  assert.ok(
    built.tempRoot.toLowerCase().startsWith(canonicalRealTmp.toLowerCase()),
    `Expected canonicalized tempRoot under ${canonicalRealTmp}, got ${built.tempRoot}`,
  );
  assert.ok(existsSync(join(built.outputAppsDir, 'alpha', 'app.json')));
  assert.ok(existsSync(join(built.outputAppsDir, 'alpha', 'index.mjs')));

  // 2. Subprocess call relying on OS TMPDIR/TEMP/TMP env pointing at the symlinked dir also succeeds.
  const checkUpgradesUrl = pathToFileURL(resolve(repoRoot, 'scripts', 'check-app-upgrades.mjs')).href;
  const sub = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        `import { existsSync } from 'node:fs';`,
        `import { join } from 'node:path';`,
        `import { buildAppsFromGitRef } from ${JSON.stringify(checkUpgradesUrl)};`,
        `const built = buildAppsFromGitRef(${JSON.stringify(repo)}, ${JSON.stringify(legacyCommit)}, { hostNodeModules: ${JSON.stringify(hostNodeModules)} });`,
        `try {`,
        `  if (!existsSync(join(built.outputAppsDir, 'alpha', 'app.json'))) process.exit(2);`,
        `  console.log(built.tempRoot);`,
        `} finally { built.cleanup(); }`,
      ].join('\n'),
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, TMPDIR: linkTmp, TEMP: linkTmp, TMP: linkTmp },
      encoding: 'utf8',
    },
  );
  assert.equal(sub.status, 0, `stderr:\n${sub.stderr}\nstdout:\n${sub.stdout}`);
  assert.ok(sub.stdout.trim().toLowerCase().startsWith(canonicalRealTmp.toLowerCase()));

  // 3. Silent no-op baseline build (exits 0 without producing output/apps/) fails loudly with diagnostics.
  writeFileSync(join(repo, 'packages', 'build.mjs'), 'export const noop = true;\n');
  git(repo, ['add', 'packages/build.mjs']);
  git(repo, ['commit', '-m', 'silent noop build']);
  const noopCommit = git(repo, ['rev-parse', 'HEAD']);
  assert.throws(
    () => buildAppsFromGitRef(repo, noopCommit, { hostNodeModules, tempParentDir: linkTmp }),
    /did not produce output\/apps\/[\s\S]*No stdout\/stderr output/,
  );

  // 4. Failing baseline build surfaces subprocess stderr in the thrown error message.
  writeFileSync(join(repo, 'packages', 'build.mjs'), 'console.error("synthetic baseline build boom"); process.exit(1);\n');
  git(repo, ['add', 'packages/build.mjs']);
  git(repo, ['commit', '-m', 'failing build']);
  const failingCommit = git(repo, ['rev-parse', 'HEAD']);
  assert.throws(
    () => buildAppsFromGitRef(repo, failingCommit, { hostNodeModules, tempParentDir: linkTmp }),
    /Baseline app build[\s\S]*synthetic baseline build boom/,
  );

  // 5. Current repository `packages/build.mjs` also runs when invoked directly through a symlinked path.
  const sandbox = join(work, 'sandbox-real');
  const sandboxLink = join(work, 'sandbox-link');
  mkdirSync(join(sandbox, 'packages', 'alpha'), { recursive: true });
  cpSync(join(repoRoot, 'packages', 'build.mjs'), join(sandbox, 'packages', 'build.mjs'));
  symlinkSync(hostNodeModules, join(sandbox, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(sandbox, 'packages', 'alpha', 'app.json'), JSON.stringify({
    id: 'alpha',
    apiVersion: 3,
    name: 'Alpha',
    version: '1.0.0',
    category: 'utility',
  }, null, 2) + '\n');
  writeFileSync(join(sandbox, 'packages', 'alpha', 'index.ts'), 'export default { id: "alpha", apiVersion: 3 };\n');
  symlinkSync(sandbox, sandboxLink, process.platform === 'win32' ? 'junction' : 'dir');

  const viaSymlink = spawnSync(process.execPath, [join(sandboxLink, 'packages', 'build.mjs'), 'alpha'], {
    cwd: sandboxLink,
    encoding: 'utf8',
  });
  assert.equal(viaSymlink.status, 0, `stderr:\n${viaSymlink.stderr}\nstdout:\n${viaSymlink.stdout}`);
  assert.match(viaSymlink.stdout, /^alpha:/m);
  assert.ok(existsSync(join(sandbox, 'output', 'apps', 'alpha', 'app.json')));
  assert.ok(existsSync(join(sandbox, 'output', 'apps', 'alpha', 'index.mjs')));
});

test('desktop/package-lock.json and workflows enforce locked installs and pre-release gates', () => {
  const desktopPkg = JSON.parse(readFileSync(join(repoRoot, 'desktop', 'package.json'), 'utf8'));
  const desktopLock = JSON.parse(readFileSync(join(repoRoot, 'desktop', 'package-lock.json'), 'utf8'));
  assert.equal(desktopLock.lockfileVersion, 3);
  assert.equal(desktopLock.version, desktopPkg.version);
  assert.equal(desktopLock.packages[''].devDependencies['@tauri-apps/cli'], desktopPkg.devDependencies['@tauri-apps/cli']);

  const cliVersion = desktopLock.packages['node_modules/@tauri-apps/cli']?.version;
  assert.ok(cliVersion && isSemver(cliVersion));
  for (const target of [
    'node_modules/@tauri-apps/cli-win32-x64-msvc',
    'node_modules/@tauri-apps/cli-darwin-arm64',
    'node_modules/@tauri-apps/cli-darwin-x64',
    'node_modules/@tauri-apps/cli-linux-x64-gnu',
  ]) {
    const entry = desktopLock.packages[target];
    assert.ok(entry, `Missing ${target} in desktop/package-lock.json`);
    assert.equal(entry.version, cliVersion);
    assert.equal(entry.optional, true);
    assert.match(String(entry.integrity), /^sha512-/);
  }

  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(rootPkg.scripts['check:release'], 'node scripts/check-release-metadata.mjs');
  assert.equal(rootPkg.scripts['check:app-upgrades'], 'node scripts/check-app-upgrades.mjs --from-git');

  const ciYml = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /fetch-depth:\s*0/);
  assert.match(ciYml, /npm run check:release/);
  assert.match(ciYml, /npm run build:apps[\s\S]*npm run check:app-upgrades/);

  const desktopYml = readFileSync(join(repoRoot, '.github', 'workflows', 'desktop-release.yml'), 'utf8');
  assert.match(desktopYml, /fetch-depth:\s*0/);
  assert.match(desktopYml, /desktop\/package-lock\.json/);
  assert.match(desktopYml, /working-directory:\s*desktop\s*\n\s*run:\s*npm ci --no-audit --no-fund/);
  assert.doesNotMatch(desktopYml, /working-directory:\s*desktop\s*\n\s*run:\s*npm install/);
  assert.match(desktopYml, /node scripts\/check-release-metadata\.mjs --tag/);
  assert.match(desktopYml, /npm run check:app-upgrades/);

  const dockerYml = readFileSync(join(repoRoot, '.github', 'workflows', 'docker-publish.yml'), 'utf8');
  assert.match(dockerYml, /fetch-depth:\s*0/);
  assert.match(dockerYml, /node scripts\/check-release-metadata\.mjs --tag/);
});

test('sdk-publish.yml enforces npm Trusted Publishing OIDC without long-lived npm tokens', () => {
  const sdkPublishPath = join(repoRoot, '.github', 'workflows', 'sdk-publish.yml');
  assert.ok(existsSync(sdkPublishPath), 'Missing .github/workflows/sdk-publish.yml');
  const sdkPublishYml = readFileSync(sdkPublishPath, 'utf8');

  assert.match(sdkPublishYml, /^name:\s*Publish App SDK$/m);
  assert.match(sdkPublishYml, /tags:\s*\n\s*-\s*['"]v\*['"]/);
  assert.match(sdkPublishYml, /^\s*workflow_dispatch:\s*$/m);
  assert.match(sdkPublishYml, /group:\s*sdk-publish/);
  assert.match(sdkPublishYml, /cancel-in-progress:\s*false/);
  assert.match(sdkPublishYml, /contents:\s*read/);
  assert.match(sdkPublishYml, /id-token:\s*write/);
  assert.match(sdkPublishYml, /fetch-depth:\s*0/);
  assert.match(sdkPublishYml, /node-version-file:\s*['"]?\.nvmrc['"]?/);
  assert.match(sdkPublishYml, /cache:\s*['"]?npm['"]?/);

  // Never configure setup-node registry-url or reference long-lived npm auth tokens/secrets.
  assert.doesNotMatch(sdkPublishYml, /registry-url\s*:/);
  assert.doesNotMatch(sdkPublishYml, /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./);

  // Enforces npm >= 11.5.1, locked install, release metadata/package checks, idempotent skip, dry-run pack, and provenance publish.
  assert.match(sdkPublishYml, /npm --version/);
  assert.match(sdkPublishYml, /11\.5\.1/);
  assert.match(sdkPublishYml, /npm ci --no-audit --no-fund/);
  assert.match(sdkPublishYml, /node scripts\/check-release-metadata\.mjs --tag "\$\{GITHUB_REF_NAME\}"/);
  assert.match(sdkPublishYml, /npm run check:release/);
  assert.match(sdkPublishYml, /npm run build:sdk/);
  assert.match(sdkPublishYml, /\.\/node_modules\/\.bin\/tsx --test test\/sdk\/app-sdk-package\.test\.ts/);
  assert.match(sdkPublishYml, /npm view "\$\{PKG_NAME\}@\$\{PKG_VERSION\}" version --registry=https:\/\/registry\.npmjs\.org/);
  assert.match(sdkPublishYml, /already_published=true/);
  assert.match(sdkPublishYml, /already_published=false/);
  assert.match(sdkPublishYml, /E404/);
  assert.match(sdkPublishYml, /steps\.check_npm\.outputs\.already_published == 'false'/);
  assert.match(sdkPublishYml, /working-directory:\s*sdk\/app-sdk\s*\n\s*run:\s*npm pack --dry-run/);
  assert.match(
    sdkPublishYml,
    /working-directory:\s*sdk\/app-sdk\s*\n\s*run:\s*npm publish --access public --provenance --registry=https:\/\/registry\.npmjs\.org/,
  );
});

test('checkReleaseMetadata validates current repo in dev mode and blocks mismatched, duplicate, or shallow releases', t => {
  const current = checkReleaseMetadata({ repoDir: repoRoot, log: () => {} });
  assert.equal(current.ok, true);
  assert.equal(current.mode, 'dev');
  const parsedChangelog = parseChangelog(readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8'));
  const currentSection = parsedChangelog.sections.get(current.version);
  assert.ok(currentSection?.date && currentSection.hasContent);
  assert.ok(parsedChangelog.links.has(current.version));
  const aheadOfCurrentTag = Boolean(
    current.existingTagCommit && current.headCommit && current.existingTagCommit !== current.headCommit,
  );
  if (aheadOfCurrentTag) {
    assert.equal(parsedChangelog.sections.get('Unreleased')?.hasContent, true);
    assert.ok(parsedChangelog.links.get('Unreleased')?.includes(`v${current.version}...HEAD`));
  } else if (parsedChangelog.links.has('Unreleased')) {
    assert.ok(parsedChangelog.links.get('Unreleased')?.includes(`v${current.version}...HEAD`));
  }

  const work = makeTempDir(t, 'qiuyue-release-meta-');
  const repo = join(work, 'repo');
  mkdirSync(repo, { recursive: true });
  initGitRepo(repo);

  // Initial v0.1.3 commit tagged v0.1.3.
  seedReleaseRepo(repo, { version: '0.1.3', sdkVersion: '0.1.0', includeUnreleased: false });
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore(release): prepare v0.1.3']);
  git(repo, ['tag', '-a', 'v0.1.3', '-m', 'Qiuyue OS v0.1.3']);

  // On the exact tagged commit, release mode for v0.1.3 passes.
  assert.equal(checkReleaseMetadata({ repoDir: repo, tag: 'v0.1.3', log: () => {} }).ok, true);

  // Add a post-release commit that touches SDK src without updating CHANGELOG [Unreleased].
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const v = 2;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'feat(sdk): add helper']);

  // Dev mode fails when HEAD is ahead of v0.1.3 without an [Unreleased] entry.
  assert.throws(() => checkReleaseMetadata({ repoDir: repo, log: () => {} }), /## \[Unreleased\]/);

  // Adding [Unreleased] lets dev mode pass while release mode still blocks duplicate v0.1.3 and SDK drift.
  seedReleaseRepo(repo, { version: '0.1.3', sdkVersion: '0.1.0', includeUnreleased: true });
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const v = 2;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'docs: add unreleased changelog']);

  assert.equal(checkReleaseMetadata({ repoDir: repo, log: () => {} }).ok, true);
  assert.throws(() => checkReleaseMetadata({ repoDir: repo, release: true, log: () => {} }), /Duplicate release blocked/);
  assert.throws(() => checkReleaseMetadata({ repoDir: repo, tag: 'v0.1.3', log: () => {} }), /Duplicate release blocked/);
  assert.throws(() => checkReleaseMetadata({ repoDir: repo, tag: 'v0.1.4', log: () => {} }), /does not match manifest version/);

  // Version mismatch across Cargo.toml fails in dev mode.
  seedReleaseRepo(repo, { version: '0.1.3', sdkVersion: '0.1.0', includeUnreleased: true, cargoVersion: '0.1.4' });
  assert.throws(() => checkReleaseMetadata({ repoDir: repo, log: () => {} }), /Version mismatch: desktop\/src-tauri\/Cargo\.toml/);

  // Prepare v0.1.4 without bumping SDK -> release mode blocks SDK drift unless --allow-unchanged-sdk.
  seedReleaseRepo(repo, { version: '0.1.4', sdkVersion: '0.1.0', includeUnreleased: false });
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const v = 2;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore(release): prepare v0.1.4']);
  assert.throws(() => checkReleaseMetadata({ repoDir: repo, tag: 'v0.1.4', log: () => {} }), /sdk\/app-sdk\/src\/ changed since v0\.1\.3/);
  assert.equal(checkReleaseMetadata({ repoDir: repo, tag: 'v0.1.4', allowUnchangedSdk: true, log: () => {} }).ok, true);

  // Bumping SDK to 0.2.0 and tagging v0.1.4 passes strict release mode cleanly.
  seedReleaseRepo(repo, { version: '0.1.4', sdkVersion: '0.2.0', includeUnreleased: false });
  writeFileSync(join(repo, 'sdk', 'app-sdk', 'src', 'index.ts'), 'export const v = 2;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore(release): bump sdk for v0.1.4']);
  git(repo, ['tag', '-a', 'v0.1.4', '-m', 'Qiuyue OS v0.1.4']);
  assert.equal(checkReleaseMetadata({ repoDir: repo, tag: 'v0.1.4', log: () => {} }).ok, true);

  // Shallow clone must explicitly fail release mode.
  const shallow = join(work, 'shallow');
  git(work, ['clone', '--depth', '1', '--no-tags', pathToFileURL(repo).href, shallow]);
  assert.throws(() => checkReleaseMetadata({ repoDir: shallow, tag: 'v0.1.4', log: () => {} }), /shallow git clone/);

  // Arg parser checks.
  assert.equal(parseReleaseMetadataArgs(['--tag', 'v0.1.4']).release, true);
  assert.equal(parseReleaseMetadataArgs(['--allow-unchanged-sdk']).allowUnchangedSdk, true);
  assert.throws(() => parseReleaseMetadataArgs(['--unknown']), /Unknown argument/);
});

test('fontkit remains a test-only devDependency excluded from runtime sources and production installs', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8'));

  assert.equal(pkg.dependencies?.fontkit, undefined);
  assert.ok(pkg.devDependencies?.fontkit);
  assert.equal(lock.packages?.['node_modules/fontkit']?.dev, true);
  assert.equal(lock.packages?.['node_modules/fontkit']?.license, 'MIT');

  // Verify no production/runtime source under src/, packages/, sdk/, or scripts/ imports fontkit.
  const scanRoots = ['src', 'packages', 'sdk', 'scripts'];
  const matches: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'output') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:ts|mts|js|mjs|cjs)$/.test(entry.name)) {
        const text = readFileSync(full, 'utf8');
        if (text.includes('fontkit')) {
          const { importedFiles } = preProcessFile(text, true, true);
          if (importedFiles.some(ref => ref.fileName === 'fontkit' || ref.fileName.startsWith('fontkit/'))) matches.push(full);
        }
      }
    }
  };
  for (const dir of scanRoots) walk(join(repoRoot, dir));
  assert.deepEqual(matches, [], `fontkit must remain test-only, found references in: ${matches.join(', ')}`);
});

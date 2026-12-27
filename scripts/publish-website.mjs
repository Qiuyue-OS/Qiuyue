import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { buildSitemap, check, contentHash, pageFile, repo } from './build-website-sitemap.mjs';
import { changes, pagesRevision, publish, verifyLive } from './website-indexnow.mjs';
import { isMainScript } from './main-module.mjs';
import { desktopRelease } from '../website/downloads.js';

const stateRef = 'refs/heads/website-indexnow';
const seed = 'e36fba03ed2698e7fa17346638729cf8e3d165b4';

function git(root, args, input) {
  return execFileSync('git', ['-c', 'credential.helper=!gh auth git-credential', ...args],
    { cwd: root, input, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
}

// A workflow_run head_branch alone doesn't distinguish branches from tags.
// Resolve only the exact stable tag, including annotated tags, without ever
// checking out the upstream source or consuming its artifacts.
export function assertDesktopTag(root, tag, sha) {
  desktopRelease(tag);
  const ref = 'refs/tags/' + tag;
  const refs = new Map(git(root, ['ls-remote', '--tags', 'origin', ref, ref + '^{}'])
    .split('\n').map(line => line.split('\t').reverse()));
  check(/^[a-f0-9]{40}$/.test(sha) && (refs.get(ref + '^{}') ?? refs.get(ref)) === sha,
    'Desktop workflow commit does not match its official release tag');
}

// The existing home pair was already submitted. Treat the other already-live
// references as unchanged until their content actually changes.
function bootstrap(root) {
  const files = ['/', '/en/', '/llms.txt', '/llms-full.txt'];
  return { hashes: Object.fromEntries(files.map(path =>
    [path, contentHash(path, git(root, ['show', `${seed}:website/${pageFile(path)}`]))])) };
}

// Append-only branch with one JSON blob, no checkout and no force pushes.
// A concurrent writer makes the next push fail before a second POST can start.
export function ledger(root, initial) {
  const line = git(root, ['ls-remote', '--refs', 'origin', stateRef]);
  let parent = line.split('\t')[0];
  let state;
  if (parent) {
    git(root, ['fetch', '--quiet', '--no-tags', 'origin', stateRef]);
    check(git(root, ['rev-parse', 'FETCH_HEAD']) === parent, 'IndexNow state changed during fetch');
    state = JSON.parse(git(root, ['show', `${parent}:state.json`]));
  } else {
    check(initial, 'Missing IndexNow branch. Initialize it once from the reviewed baseline');
    state = initial;
  }
  function save(next) {
    const blob = git(root, ['hash-object', '-w', '--stdin'], JSON.stringify(next, null, 2) + '\n');
    const tree = git(root, ['mktree'], `100644 blob ${blob}\tstate.json\n`);
    const commit = git(root, ['-c', 'user.name=github-actions[bot]',
      '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Record website notification state']);
    git(root, ['push', '--quiet', 'origin', `${commit}:${stateRef}`]);
    parent = commit;
  }
  if (!parent) save(state);
  return { state, save };
}

export function snapshot(root = repo) {
  const site = join(root, 'website');
  const files = git(site, ['ls-files', '-z']).split('\0').filter(Boolean);
  const revision = pagesRevision(site, files);
  return { site, revision, ...buildSitemap(root, { checkOnly: true }) };
}

export function assertCurrent(root) {
  git(root, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', 'refs/heads/main']);
  check(git(root, ['rev-parse', 'HEAD:website']) === git(root, ['rev-parse', 'FETCH_HEAD:website']),
    'Superseded website tree. Use the latest main run');
}

async function main() {
  const env = process.env;
  if (process.argv.includes('--check-desktop-tag')) {
    return assertDesktopTag(repo, env.RELEASE_TAG, env.RELEASE_SHA);
  }
  const target = snapshot();
  if (!process.argv.includes('--publish')) {
    const baseline = bootstrap(repo);
    const delta = changes(baseline.hashes, target.hashes);
    console.log(JSON.stringify({ dryRun: true, baseline: seed, revision: target.revision, ...delta }));
    if (process.argv.includes('--verify-live')) {
      check(await verifyLive(target, delta.removed), 'Pages revision mismatch');
    }
    return;
  }

  check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === 'Qiuyue-OS/Qiuyue' &&
    env.GITHUB_REF === 'refs/heads/main' && env.WEBSITE_PUBLISH_ENABLED === 'true' &&
    ['push', 'workflow_run', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) &&
    env.GITHUB_WORKFLOW_REF === 'Qiuyue-OS/Qiuyue/.github/workflows/website-publish.yml@refs/heads/main' &&
    env.GH_TOKEN, 'Production entry point disabled');
  check(env.WEBSITE_TREE === git(repo, ['rev-parse', 'HEAD:website']) &&
    !git(repo, ['status', '--porcelain', '--', 'website', 'scripts/website-content.json']),
    'Expected a clean, prepared main website');
  const initialize = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.INITIALIZE === 'true';
  await publish(target, {
    ...ledger(repo, initialize ? bootstrap(repo) : undefined),
    run: `${env.GITHUB_RUN_ID}/${env.GITHUB_RUN_ATTEMPT}`,
    assertCurrent: () => assertCurrent(repo), attempts: 101, post: fetch,
  });
}

if (isMainScript(import.meta.url)) await main();

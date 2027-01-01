import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildSitemap, contentHash, origin, repo } from '../../scripts/build-website-sitemap.mjs';
import { refreshAfterPublication, staticRelease } from '../../scripts/build-website-en.mjs';
import { assertCurrent, assertDesktopTag, ledger, snapshot } from '../../scripts/publish-website.mjs';
import { changes, publish } from '../../scripts/website-indexnow.mjs';
import { desktopRelease } from '../../website/downloads.js';

const read = path => readFileSync(path, 'utf8');
const quiet = () => {};
function write(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

// Keep the fixture under the checkout so the copied scripts resolve linkedom.
// No production script or website path is overwritten, including after integration.
function fixture(t) {
  mkdirSync(join(repo, 'output'), { recursive: true });
  const root = mkdtempSync(join(repo, 'output/website-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = join(root, 'website');
  const script = name => join(root, 'scripts', name);
  for (const file of ['build-website-en.mjs', 'build-website-sitemap.mjs', 'main-module.mjs', 'website-content.json']) {
    cpSync(join(repo, 'scripts', file), script(file));
  }
  cpSync(join(repo, 'package.json'), join(root, 'package.json'));
  for (const file of readdirSync(join(repo, 'website'), { withFileTypes: true })) {
    if (file.isFile()) cpSync(join(repo, 'website', file.name), join(site, file.name));
  }
  cpSync(join(repo, 'website/en/index.html'), join(site, 'en/index.html'));
  for (const [file, text] of Object.entries(guideFiles(0))) write(join(site, file), text);
  const run = (cmd, args, env = {}) => spawnSync(cmd, args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file', npm_config_offline: 'true', ...env } });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Offline fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const stage = () => {
    buildSitemap(root);
    git('add', 'website', 'scripts/website-content.json');
    return snapshot(root);
  };
  return { root, site, script, run, git, stage };
}

function guideFiles(count) {
  const files = {};
  for (let i = 1; i <= count; i++) {
    const zh = `/guides/guide-${i}/`;
    const en = '/en' + zh;
    for (const [lang, path] of [['zh-CN', zh], ['en', en]]) {
      files[path.slice(1) + 'index.html'] = `<!doctype html><html lang="${lang}"><head>
      <title>Guide ${i}</title><meta name="description" content="Fixture">
      <link rel="canonical" href="${origin}${path}">
      <link rel="alternate" hreflang="zh-CN" href="${origin}${zh}">
      <link rel="alternate" hreflang="en" href="${origin}${en}">
      <link rel="alternate" hreflang="x-default" href="${origin}${zh}">
      </head><body><h1>Guide ${i}</h1><p>Fixture ${lang}</p></body></html>`;
    }
  }
  const links = ['index.html', 'en/index.html', ...Object.keys(files)]
    .map(file => origin + '/' + file.replace('index.html', '')).join('\n');
  files['llms.txt'] = '# Fixture\n' + 'Index '.repeat(20) + '\n' + links;
  files['llms-full.txt'] = '# Fixture\n' + 'Reference '.repeat(20) + '\n' + links;
  return files;
}

test('the actual build/check commands require the guide generator, preserve downloads and reject drift', t => {
  const { site, script, run } = fixture(t);
  const npm = task => run('npm', ['run', 'website:' + task]);
  assert.notEqual(npm('check').status, 0);
  const original = read(join(site, 'index.html'));
  write(script('build-website-guides.mjs'), `
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { dirname } from 'node:path';
    for (const [file, text] of Object.entries(${JSON.stringify(guideFiles(5))})) {
      const target = 'website/' + file;
      if (process.argv.includes('--check')) {
        if (readFileSync(target, 'utf8') !== text) throw Error('guide drift');
      } else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
    }
  `);
  for (const op of ['build', 'check', 'build', 'check']) {
    const result = npm(op);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(read(join(site, 'index.html')), original);
  const xml = read(join(site, 'sitemap.xml'));
  assert.equal(xml.match(/<loc>/g).length, 14);
  assert.equal(xml.match(/<xhtml:link/g).length, 36);
  write(join(site, 'llms.txt'), 'stale');
  assert.match(npm('check').stderr, /guide drift/);
});

test('real desktop CLI checks all five attachments, handles repeats and never writes failed refreshes', async t => {
  const { site, run, root, stage } = fixture(t);
  const before = stage();
  const readHomes = () => ['index.html', 'en/index.html'].map(path => read(join(site, path)));
  const next = desktopRelease('v10.12.3');
  const mock = join(root, 'desktop.mjs');
  write(mock, `
    import { appendFileSync } from 'node:fs';
    import { desktopRelease } from './website/downloads.js';
    const mode = process.env.MODE;
    const target = desktopRelease(mode === 'rollback' ? 'v0.0.0' : 'v10.12.3');
    globalThis.fetch = async (url, init) => {
      if (url === 'https://api.github.com/repos/Qiuyue-OS/Qiuyue/releases/latest') {
        if (mode === 'rate') return new Response('', {status:429});
        const assets = Object.values(target.files).map(file =>
          ({ name: file.name, state: 'uploaded', size: 4096, browser_download_url: file.url }));
        if (mode === 'missing') assets.pop();
        if (mode === 'untrusted') assets[1].browser_download_url = 'https://example.org/a.dmg';
        return Response.json({ tag_name: target.tag, draft: mode === 'draft',
          prerelease: mode === 'preview', html_url: target.notes, assets });
      }
      if (init.method !== 'HEAD') throw Error('not a HEAD');
      appendFileSync('checked', url + '\\n');
      const name = mode === 'wrong' && url.endsWith('.deb') ? 'wrong.deb' : url.split('/').at(-1);
      return { ok: true, url: 'https://release-assets.githubusercontent.com/object',
        headers: new Headers({'content-disposition':'attachment; filename="' + name + '"'}) };
    };
  `);
  const refresh = (mode, required = next.tag) => run(process.execPath,
    ['--import', mock, 'scripts/build-website-en.mjs', '--refresh-downloads', '--minimum-tag=' + required], { MODE: mode });
  const initial = readHomes();
  for (const mode of ['missing', 'draft', 'preview', 'rate', 'untrusted', 'wrong', 'rollback']) {
    assert.notEqual(refresh(mode).status, 0, mode);
    assert.deepEqual(readHomes(), initial);
  }
  assert.match(refresh('ok', 'v11.0.0').stderr, /not reached/);
  assert.deepEqual(readHomes(), initial);
  write(join(root, 'checked'), '');
  const updated = refresh('ok');
  assert.equal(updated.status, 0, updated.stderr);
  const homes = readHomes();
  for (const html of homes) assert.deepEqual(staticRelease(html), next);
  assert.deepEqual(read(join(root, 'checked')).trim().split('\n'), Object.values(next.files).map(file => file.url));
  const target = stage();
  const { options, posts } = fakeRun(target, before.hashes);
  await publish(target, options);
  assert.deepEqual(posts, [[origin + '/', origin + '/en/']]);
  assert.equal(refresh('ok', 'v1.0.0').status, 0);
  assert.deepEqual(readHomes(), homes);
  await publish(stage(), options);
  assert.equal(posts.length, 1);
  assert.notEqual(refresh('rollback').status, 0);
  assert.deepEqual(readHomes(), homes);
});

test('only retry transient publication lag and fail closed on a release query quota error', async t => {
  const home = read(join(repo, 'website/index.html'));
  const current = staticRelease(home);
  const next = desktopRelease('v10.12.3');
  const waits = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://api.github.com/')) {
      if (++reads > 3) return new Response('', { status: 429 });
      const target = reads === 1 ? current : next;
      const assets = Object.values(target.files).map(file =>
        ({ name: file.name, state: 'uploaded', size: 4096, browser_download_url: file.url }));
      if (reads === 2) assets.pop();
      return Response.json({ tag_name: target.tag, draft: false, prerelease: false, html_url: target.notes, assets });
    }
    return { ok: true, url: 'https://release-assets.githubusercontent.com/file',
      headers: new Headers({ 'content-disposition': 'attachment; filename=' + url.split('/').at(-1) }) };
  });
  const refresh = () => refreshAfterPublication(home, next.tag, ms => waits.push(ms));
  assert.equal(staticRelease(await refresh()).tag, next.tag);
  await assert.rejects(refresh(), /429/);
  assert.deepEqual(waits, [15000, 45000]);
  assert.equal(reads, 4);
});

test('lastmod follows material changes independently and skips formatting and unrelated file changes', t => {
  const { site, script, root } = fixture(t);
  const inventory = () => JSON.parse(read(script('website-content.json')));
  for (const [name, text] of Object.entries(guideFiles(5))) write(join(site, name), text);
  buildSitemap(root, { today: '2031-02-01' });
  const first = inventory();
  const page = join(site, 'guides/guide-1/index.html');
  const other = join(site, 'en/guides/guide-2/index.html');
  write(page, read(page).replace('Fixture zh-CN', 'Updated guide'));
  write(other, read(other).replace('<body>', '<body class="new"><!-- formatting -->'));
  write(join(site, 'styles.css'), '/* update */');
  assert.throws(() => buildSitemap(root, { checkOnly: true, today: '2031-02-02' }), /Stale/);
  buildSitemap(root, { today: '2031-02-02' });
  const second = inventory();
  assert.equal(second['/guides/guide-1/'].lastmod, '2031-02-02');
  assert.deepEqual(Object.keys(first).filter(path => first[path].hash !== second[path].hash), ['/guides/guide-1/']);
  assert.deepEqual(second['/en/guides/guide-2/'], first['/en/guides/guide-2/']);
  buildSitemap(root, { checkOnly: true, today: '2031-02-03' });
  const home = read(join(site, 'index.html'));
  assert.notEqual(contentHash('/', home), contentHash('/', home.replace('win-x64-setup.exe', 'other.exe')));
});

test('rejects bad canonicals, language pairs, noindex, missing static HTML, crawl proof and sitemap drift', t => {
  const { site, root, stage } = fixture(t);
  for (const [name, text] of Object.entries(guideFiles(1))) write(join(site, name), text);
  const { proof } = stage();
  const page = join(site, 'guides/guide-1/index.html');
  const html = read(page);
  write(join(site, 'guides/unlisted/index.html'), html);
  assert.throws(() => buildSitemap(root), /Missing canonical LLM link/);
  rmSync(join(site, 'guides/unlisted'), { recursive: true });
  for (const corrupt of [
    html.replace(origin, 'https://example.com'), html.replace('/en/guides/guide-1/', '/en/'),
    html.replace('<head>', '<head><meta name="robots" content="noindex">'),
    html.replace('<h1>', '<div>'), html.replace('zh-CN', 'en'),
  ]) {
    write(page, corrupt);
    assert.throws(() => buildSitemap(root));
  }
  write(page, html);
  for (const name of ['sitemap.xml', ...proof.files]) {
    const path = join(site, name);
    const old = read(path);
    write(path, old + '\nDisallow: /');
    assert.throws(() => buildSitemap(root, { checkOnly: true }));
    write(path, old);
  }
  for (const path of ['/archive/', '/guides/preview-alpha/', '/preview/', '/test/page/', '//example.com/', '/a/?utm_source=x', '/en/#x',
    '/robots.txt', '/BingSiteAuth.xml', '/' + proof.key + '.txt', '/google6703d08259b33ed3.html']) {
    const { hashes } = snapshot(root);
    assert.throws(() => changes({ ...hashes, [path]: hashes['/'] }, hashes), /Invalid/);
  }
});

function serve(target, override = () => undefined) {
  return async (url, options) => {
    const { pathname, search, origin: host } = new URL(url);
    assert.equal(host, origin);
    assert.equal(search, '');
    assert.equal(options.redirect, 'manual');
    const custom = override(pathname);
    if (custom) return custom;
    if (pathname === '/.website-rev') return new Response(target.revision + '\n');
    const file = join(target.site, pathname, pathname.endsWith('/') ? 'index.html' : '');
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.xml') ? 'application/xml' : 'text/plain';
    return new Response(readFileSync(file), { headers: { 'content-type': type + '; charset=utf-8' } });
  };
}

function fakeRun(target, before, status = 200) {
  const posts = [];
  const logs = [];
  const options = {
    state: { hashes: before }, save(state) { options.state = structuredClone(state); },
    getLive: serve(target), assertCurrent: quiet, run: 'offline/1', log: value => logs.push(value),
    post(url, init) {
      assert.ok(options.state.pending);
      assert.equal(url, 'https://api.indexnow.org/indexnow');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      const data = JSON.parse(init.body);
      assert.equal(data.host, 'qiuyue-os.github.io');
      assert.ok(data.key === target.proof.key && data.keyLocation === origin + '/' + data.key + '.txt');
      posts.push(data.urlList);
      return new Response('', { status, headers: { 'Retry-After': '60' } });
    },
  };
  return { options, posts, logs };
}

test('Pages Linux fingerprint matches deploy.yml including hidden files. Delayed deployment retries and repeats deduplicate', async t => {
  const { site, stage } = fixture(t);
  const before = stage();
  for (const [name, text] of Object.entries(guideFiles(5))) write(join(site, name), text);
  const target = stage();
  assert.notEqual(target.revision, before.revision);
  const fingerprint = execFileSync('bash', ['-euc', `touch .nojekyll
    find . -type f ! -name '.website-rev' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum`],
  { cwd: site, encoding: 'utf8' }).split(' ')[0];
  assert.equal(target.revision, fingerprint);
  const { options, posts, logs } = fakeRun(target, before.hashes, 202);
  let waited = 0;
  options.attempts = 2;
  options.getLive = serve(target, path => path === '/.website-rev' && !waited && new Response(before.revision));
  options.sleep = () => { assert.equal(posts.length, 0); waited++; };
  await publish(target, options);
  assert.equal(waited, 1);
  assert.equal(options.state.receipt.status, 202);
  assert.equal(posts[0].length, 12);
  assert.deepEqual(new Set(posts[0]), new Set(Object.keys(guideFiles(5)).map(file => origin + '/' + file.replace('index.html', ''))));
  await publish(target, options);
  assert.equal(posts.length, 1);
  assert.ok(!logs.join('\n').includes(target.proof.key));

  const first = join(site, 'guides/guide-1/index.html');
  write(first, read(first).replace('Guide 1', 'Updated'));
  const second = join(site, 'en/guides/guide-1/index.html');
  write(second, read(second).replace('Guide 1', 'Updated'));
  const updated = stage();
  const change = fakeRun(updated, options.state.hashes);
  await publish(updated, change.options);
  assert.deepEqual(change.posts[0].sort(), [origin + '/en/guides/guide-1/', origin + '/guides/guide-1/']);
  assert.equal(change.options.state.receipt.status, 200);
  for (const file of [first, second]) rmSync(dirname(file), { recursive: true });
  assert.throws(stage, /LLM link has no page/);
  for (const name of ['llms.txt', 'llms-full.txt']) {
    const file = join(site, name);
    write(file, read(file).split('\n').filter(line => !line.endsWith('guide-1/')).join('\n'));
  }
  const removed = stage();
  const deletion = fakeRun(removed, updated.hashes);
  for (const code of [200, 301, 403, 500]) {
    deletion.options.getLive = serve(removed, path => path.endsWith('guide-1/') && new Response('', { status: code }));
    await assert.rejects(publish(removed, deletion.options), /Unconfirmed deletion/);
  }
  assert.equal(deletion.posts.length, 0);
  deletion.options.getLive = serve(removed, path => path.endsWith('guide-1/') && new Response('', { status: path.startsWith('/en/') ? 410 : 404 }));
  await publish(removed, deletion.options);
  await publish(removed, deletion.options);
  assert.deepEqual(deletion.posts, [[origin + '/llms.txt', origin + '/llms-full.txt', ...change.posts[0]]]);
});

test('never submits stale, mixed, redirected, blocked or superseded Pages deployments', async t => {
  const target = fixture(t).stage();
  const { options, posts } = fakeRun(target, { ...target.hashes, '/': '0'.repeat(64) });
  let revReads = 0;
  for (const override of [
    path => path === '/.website-rev' && new Response('old'),
    path => path === '/.website-rev' && ++revReads === 2 && new Response('changed'),
    path => path === '/en/' && new Response('', { status: 302 }),
    path => path === '/en/' && new Response('stale', { headers: { 'content-type': 'text/html' } }),
    path => path === '/' && new Response('no', { headers: { 'content-type': 'text/html', 'x-robots-tag': 'noindex' } }),
    path => path === '/sitemap.xml' && new Response('', { status: 404 }),
    path => path.includes(target.proof.key) && new Response('', { status: 503 }),
  ]) {
    options.getLive = serve(target, override);
    await assert.rejects(publish(target, options), error => !error.message.includes(target.proof.key));
  }
  options.getLive = serve(target);
  let count = 0;
  options.assertCurrent = () => { if (++count === 2) throw Error('superseded'); };
  await assert.rejects(publish(target, options), /superseded/);
  assert.equal(posts.length, 0);
  assert.ok(!options.state.pending);
  options.assertCurrent = quiet;
  let checks = 0;
  options.getLive = serve(target, path => path === '/.website-rev' && ++checks === 3 && new Response('changed'));
  await assert.rejects(publish(target, options), /Pages changed/);
  assert.ok(!options.state.pending);
  assert.equal(posts.length, 0);
});

test('confirmed rejections preserve the baseline, enforce Retry-After and permit a verified retry', async t => {
  const target = fixture(t).stage();
  const previous = { ...target.hashes, '/': '0'.repeat(64) };
  for (const code of [400, 403, 422, 429]) {
    const { options, posts } = fakeRun(target, previous, code);
    options.now = () => 1000;
    await assert.rejects(publish(target, options), /rejected/);
    assert.deepEqual(options.state.hashes, previous);
    assert.ok(!options.state.pending);
    if (code === 429) {
      await assert.rejects(publish(target, options), /Rate limited/);
      assert.equal(posts.length, 1);
      options.now = () => 61000;
    }
    options.post = () => new Response('', { status: 200 });
    await publish(target, options);
    assert.deepEqual(options.state.hashes, target.hashes);
  }
});

test('network loss, 5xx or losing a receipt leaves durable intent and blocks blind retries', async t => {
  const target = fixture(t).stage();
  for (const mode of ['timeout', 'server', 'receipt']) {
    const { options } = fakeRun(target, { ...target.hashes, '/': '0'.repeat(64) });
    let count = 0;
    options.post = () => {
      count++;
      if (mode === 'timeout') throw new Error(target.proof.key);
      return new Response('', { status: mode === 'server' ? 503 : 200 });
    };
    const save = options.save;
    options.save = state => {
      if (state.receipt) throw Error('conflicting push');
      save(state);
    };
    await assert.rejects(publish(target, options), /Unknown|conflicting/);
    assert.ok(options.state.pending);
    await assert.rejects(publish(target, options), /Unresolved/);
    assert.equal(count, 1);
  }
});

test('accept only the upstream commit of a stable lightweight or annotated tag, never a branch name alone', t => {
  const { root, git, stage } = fixture(t);
  stage();
  git('commit', '-qm', 'desktop');
  git('init', '-q', '--bare', 'offline.git');
  git('remote', 'add', 'origin', join(root, 'offline.git'));
  git('tag', 'v1.0.0');
  git('tag', '-a', 'v1.0.1', '-m', 'annotated');
  git('branch', 'v1.0.2');
  git('push', '-q', '--tags', 'origin', 'refs/heads/v1.0.2');
  const sha = git('rev-parse', 'HEAD');
  for (const tag of ['v1.0.0', 'v1.0.1']) {
    assertDesktopTag(root, tag, sha);
    assert.throws(() => assertDesktopTag(root, tag, '0'.repeat(40)), /official release tag/);
  }
  assert.throws(() => assertDesktopTag(root, 'v1.0.2', sha), /official release tag/);
  assert.throws(() => assertDesktopTag(root, 'v1.0.3-beta', sha), /stable desktop release/);
});

test('local bare Git state survives clean jobs, rejects stale writers and detects a newer website tree', t => {
  const { root, site, stage, git } = fixture(t);
  const { hashes } = stage();
  git('commit', '-qm', 'base');
  git('init', '-q', '--bare', 'offline.git');
  git('remote', 'add', 'origin', join(root, 'offline.git'));
  git('push', '-q', 'origin', 'main');
  assertCurrent(root);
  assert.throws(() => ledger(root), /Missing/);
  const first = ledger(root, { hashes });
  const stale = ledger(root);
  assert.deepEqual(stale.state, { hashes });
  const pending = { hashes, pending: { run: 'offline/1' } };
  first.save(pending);
  assert.throws(() => stale.save({ hashes, pending: { run: 'offline/2' } }));
  assert.deepEqual(ledger(root).state, pending);
  assert.equal(git('ls-tree', '--name-only', 'origin/website-indexnow'), 'state.json');
  assert.equal(git('rev-parse', 'origin/main'), git('rev-parse', 'HEAD'));
  write(join(site, 'styles.css'), '/* newer */');
  git('commit', '-qam', 'newer tree');
  git('push', '-q', 'origin', 'main');
  git('switch', '--detach', 'HEAD^');
  assert.throws(() => assertCurrent(root), /Superseded/);
});

test('local and PR invocations cannot publish', () => {
  const result = spawnSync(process.execPath, ['scripts/publish-website.mjs', '--publish'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GH_TOKEN: '' },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Production entry point disabled/);
});

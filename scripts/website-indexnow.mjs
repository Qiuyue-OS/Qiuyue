import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { canonicalPath, check, digest, origin, pageFile } from './build-website-sitemap.mjs';

// Reproduce deploy.yml in Qiuyue-OS/Qiuyue-OS.github.io on its Linux runner:
// find . -type f ! -name '.website-rev' -print0 | LC_ALL=C sort -z |
// xargs -0 sha256sum | sha256sum. Paths are relative to website/, including "./".
export function pagesRevision(site, files) {
  const lines = files.filter(name => name.split('/').at(-1) !== '.website-rev')
    .map(name => Buffer.from(name)).sort(Buffer.compare).map(file => {
      const name = file.toString();
      check(!/[\\\r\n]/.test(name), 'Unsupported filename in Pages tree');
      return `${digest(readFileSync(join(site, name)))}  ./${name}\n`;
    });
  return digest(lines.join(''));
}

export function changes(before, after) {
  for (const inventory of [before, after]) {
    check(inventory['/'] && inventory['/en/'] && Object.entries(inventory).every(([path, hash]) =>
      canonicalPath(path) && /^[a-f0-9]{64}$/.test(hash)), 'Invalid canonical inventory');
  }
  const changed = Object.keys(after).filter(path => before[path] !== after[path]);
  const removed = Object.keys(before).filter(path => !(path in after));
  check(changed.length + removed.length <= 10_000, 'IndexNow batch too large');
  return { changed, removed };
}

async function get(request, path, label = path) {
  try {
    return await request(origin + path, {
      redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    // The IndexNow filename is also the proof of ownership. Never log fetch errors or its URL.
    throw new Error(`Cannot fetch ${label}`);
  }
}

export async function verifyLive({ site, revision, hashes, proof }, removed, request = fetch, log = console.log) {
  const current = async () => {
    const response = await get(request, '/.website-rev');
    return response.status === 200 && (await response.text()).trim() === revision;
  };
  if (!await current()) return false;
  const paths = [...Object.keys(hashes), '/sitemap.xml', ...proof.files.map(name => '/' + name)];
  for (const path of paths) {
    const name = path.endsWith('/') ? pageFile(path) : path.slice(1);
    const label = path.includes(proof.key) ? 'IndexNow verification' : path;
    const type = path.endsWith('/') || path.endsWith('.html') ? 'text/html' :
      path.endsWith('.xml') ? 'application/xml' : 'text/plain';
    const response = await get(request, path, label);
    check(response.status === 200, `${label} returned ${response.status}`);
    check(response.headers.get('content-type')?.split(';')[0] === type &&
      !/\b(noindex|nofollow|none)\b/i.test(response.headers.get('x-robots-tag') || ''), `Uncrawlable ${label}`);
    const live = Buffer.from(await response.arrayBuffer());
    check(live.equals(readFileSync(join(site, name))), `Stale response at ${label}`);
    log(`200 ${label} verified${label === path ? ' ' + digest(live) : ''}`);
  }
  for (const path of removed) {
    check(canonicalPath(path) && !(path in hashes), 'Invalid deletion');
    const response = await get(request, path);
    check([404, 410].includes(response.status), `Unconfirmed deletion at ${path} (${response.status})`);
    log(`${response.status} ${path} verified removed`);
  }
  return current();
}

function retryAfter(header, now) {
  const time = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(time) && time > now ? time : now + 86_400_000;
}

// Only the production entry point supplies a writable ledger and POST transport.
// Persist intent before crossing the network. A crash or lost response requires
// reconciliation, even if publishing newer content would change the batch.
export async function publish(snapshot, { state, save, assertCurrent, run, post, getLive = fetch,
  attempts = 1, sleep = pause, now = Date.now, log = console.log }) {
  check(Number.isSafeInteger(attempts) && attempts > 0, 'Live verification is required');
  check(!state.pending, 'Unresolved IndexNow attempt. Review the state branch before recovery');
  const { hashes, revision, proof } = snapshot;
  const { changed, removed } = changes(state.hashes, hashes);
  const paths = [...changed, ...removed];
  log(JSON.stringify({ revision, changed, removed }));
  for (let i = 1; i <= attempts; i++) {
    await assertCurrent();
    try {
      if (await verifyLive(snapshot, removed, getLive, log)) break;
      throw new Error('Pages has not served the expected revision');
    } catch (error) {
      if (i === attempts) throw error;
      log(`${error.message}. Waiting for Pages (${i}/${attempts})`);
      await sleep(60_000);
    }
  }
  if (!paths.length) {
    log('No material changes. No submission.');
    return;
  }
  if (state.retryAt) check(now() >= state.retryAt, `Rate limited until ${new Date(state.retryAt).toISOString()}`);
  await assertCurrent();
  const pending = { run, revision, hashes, paths };
  await save({ ...state, pending });
  try {
    await assertCurrent();
    const live = await get(getLive, '/.website-rev');
    check(live.status === 200 && (await live.text()).trim() === revision, 'Pages changed before submission');
  } catch (error) {
    // No request has started, so this reservation is safe to release.
    await save(state);
    throw error;
  }
  let response;
  try {
    response = await post('https://api.indexnow.org/indexnow', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: new URL(origin).hostname, key: proof.key,
        keyLocation: origin + '/' + proof.key + '.txt',
        urlList: paths.map(path => origin + path),
      }),
    });
  } catch {
    throw new Error('Unknown IndexNow outcome. Review the pending attempt');
  }
  const status = response.status;
  log(`IndexNow HTTP ${status} for ${paths.length} URLs on ${revision}`);
  if (status === 200 || status === 202) {
    await save({ hashes, receipt: { run, revision, status, paths } });
    log(status === 202 ? 'Accepted, key validation pending. Do not resubmit.' : 'Received. Indexing is not guaranteed.');
    return;
  }
  if ([400, 403, 422, 429].includes(status)) {
    const retryAt = status === 429 ? retryAfter(response.headers.get('retry-after'), now()) : undefined;
    await save({ ...state, retryAt, rejected: { run, revision, status } });
    throw new Error(`IndexNow rejected submission (${status})${retryAt ? ' until ' + new Date(retryAt).toISOString() : ''}`);
  }
  throw new Error(`Unknown IndexNow outcome (${status}). Review the pending attempt`);
}

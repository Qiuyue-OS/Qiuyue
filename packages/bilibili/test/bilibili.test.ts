import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bilibiliReference } from '../index.js';
import { Store } from '../../../src/store.js';
import { harness, fastClock } from '../../online-reading/test/fixtures.js';
import { biliTransport, video } from './fixtures.js';

test('Bilibili discovery, real sources, saved intent and subtitle cursors survive restart and finish across parts', async t => {
  fastClock(t); const transport = biliTransport(); const dir = mkdtempSync(join(tmpdir(), 'qiuyue-reading-'));
  let h = await harness(t, 'bilibili', transport.fetcher, new Store(join(dir, 'life.sqlite')));
  try {
    const found = await h.run('bili_main__browse', { query: 'clouds' });
    assert.equal(found.result.items[0].title, 'Clouds'); assert.equal(found.result.nextPage, 2);
    assert.equal(found.result.items[0].category, '绘画'); assert.equal(found.result.items[0].durationSeconds, 435);
    const popular = await h.run('bili_main__browse');
    assert.equal(popular.result.items[0].category, '绘画'); assert.equal(popular.result.items[0].durationSeconds, 435);
    assert.equal((await h.run('bili_main__history')).items[0].readAt, undefined, 'a search preview is not a completed read');
    const read = await h.run('bili_main__read', { input: video });
    assert.equal(read.result.subtitles.lines.length, 80); assert.deepEqual(read.result.nextCursor, { part: 1, subtitleOffset: 80 });
    assert.equal(h.store.event(read.sourceId)?.kind, 'app:bili_main:reading'); assert.ok(h.thought.sources.has(read.sourceId));
    assert.match(read.result.perception, /has not been watched: view_event_media/); assert.equal(read.result.cid, 101);
    await h.run('bili_main__keep', { id: video, saved: true, note: 'Try the cloud shading tomorrow' });
    h.store.close(); h = await harness(t, 'bilibili', transport.fetcher, new Store(join(dir, 'life.sqlite')));
    assert.equal((await h.run('bili_main__history', { savedOnly: true })).items[0].note, 'Try the cloud shading tomorrow');
    const continued = await h.run('bili_main__read', { input: `https://www.bilibili.com/video/${video}` });
    assert.equal(continued.result.subtitles.lines.length, 5); assert.equal(continued.result.subtitles.lines[0].from, 160);
    assert.deepEqual(continued.result.nextCursor, { part: 2, subtitleOffset: 0 });
    await h.run('bili_main__read', { input: video });
    const end = await h.run('bili_main__read', { input: video });
    assert.equal(end.result.partReadingComplete, true); assert.deepEqual(end.result.nextCursor, { part: 2, subtitleOffset: 85 });
    const restart = await h.run('bili_main__read', { input: video, restart: true });
    assert.equal(restart.result.part, 1); assert.equal(restart.result.subtitles.lines[0].from, 0);
    assert.equal(h.store.actions().length, 1); assert.equal(h.store.actions()[0]?.kind, 'app:bili_main:favorite');
    const player = transport.requests.find(r => r.url.pathname === '/x/player/wbi/v2')!;
    assert.ok(player.url.searchParams.has('w_rid')); assert.match(new Headers(player.init?.headers).get('cookie')!, /private-session/);
    assert.ok(!new Headers(player.init?.headers).get('cookie')!.includes('unrelated'));
    assert.equal(new Headers(transport.requests.find(r => r.url.hostname === 'i0.hdslb.com')!.init?.headers).get('cookie'), null);
  } finally { h.store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('missing or failed subtitles never become watched video or completed reading, and failures keep prior progress', async t => {
  fastClock(t); const options = { subtitleFailure: false, commentFailure: false }; const transport = biliTransport(options);
  const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    await h.run('bili_main__read', { input: video }); options.subtitleFailure = true;
    const read = await h.run('bili_main__read', { input: video });
    assert.equal(read.result.subtitles.status, 'unavailable'); assert.equal(read.result.partReadingComplete, false);
    assert.deepEqual(read.result.nextCursor, { part: 1, subtitleOffset: 80 }); assert.match(read.result.warnings[0], /login required/);
    options.subtitleFailure = false; options.commentFailure = true;
    const partial = await h.run('bili_main__read', { input: video });
    assert.equal(partial.result.comments, null); assert.equal(partial.result.subtitles.lines.length, 5);
    const before = transport.requests.length;
    await assert.rejects(h.run('bili_main__browse'), /cooling down/); assert.equal(transport.requests.length, before);
  } finally { h.store.close(); }
  const absent = await harness(t, 'bilibili', biliTransport({ noSubtitles: true }).fetcher);
  try { const read = await absent.run('bili_main__read', { input: video }); assert.equal(read.result.subtitles.status, 'not_available'); assert.equal(read.result.partReadingComplete, false); }
  finally { absent.store.close(); }
});

test('video URLs are constrained, short links lose credentials, and untrusted subtitle hosts are not requested', async t => {
  fastClock(t); const transport = biliTransport({ externalSubtitle: true }); const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    for (const input of [`https://evil.example/${video}`, `https://bilibili.com.evil.example/video/${video}`, `https://user:pass@www.bilibili.com/video/${video}`, `https://www.bilibili.com/video/${video}?p=-1`]) assert.throws(() => bilibiliReference(input));
    const read = await h.run('bili_main__read', { input: 'https://b23.tv/abc123' });
    assert.equal(read.result.part, 2); assert.match(read.result.warnings[0], /Unexpected subtitle host/);
    assert.ok(!transport.requests.some(r => r.url.hostname === 'evil.example'));
    assert.equal(new Headers(transport.requests[0]!.init?.headers).get('cookie'), null);
  } finally { h.store.close(); }
});

test('a Bilibili reading holds its video, found afresh as one MP4 when watched, and the CDN gets no account Cookie', async t => {
  fastClock(t); const transport = biliTransport(); const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    const read = await h.run('bili_main__read', { input: `https://www.bilibili.com/video/${video}?p=2` });
    const media = h.host.media(h.store.event(read.sourceId)!);
    assert.equal(media.length, 1); assert.equal(media[0]!.kind, 'video'); assert.equal(media[0]!.seconds, 200);
    assert.equal(transport.requests.some(r => r.url.pathname === '/x/player/wbi/playurl'), false, 'reading asks for no video address');
    const location = await media[0]!.locate!();
    assert.deepEqual({ ...location, headers: undefined }, { url: transport.state.videoUrl, mimeType: 'video/mp4', seconds: 200, bytes: 9_000_000, headers: undefined });
    assert.equal(location.headers?.Referer, 'https://www.bilibili.com/'); assert.equal(location.headers?.Cookie, undefined);
    const playurl = transport.requests.find(r => r.url.pathname === '/x/player/wbi/playurl')!;
    assert.deepEqual(['bvid', 'cid', 'qn', 'fnval', 'platform'].map(key => playurl.url.searchParams.get(key)), [video, '102', '16', '1', 'html5']);
    assert.ok(playurl.url.searchParams.has('w_rid'));
    const partless = h.store.receive({ key: 'reading-without-cid', kind: 'app:bili_main:reading', at: Date.now(), text: '', payload: { result: { id: video, part: 1, durationSeconds: 200 } } }, true)!;
    assert.deepEqual(h.host.media(partless), [], 'a reading that names no part of the video holds none');
    // Only Bilibili's own video hosts are taken, and only what this instance recorded is its to describe.
    transport.state.videoUrl = 'https://evil.example/clouds.mp4';
    await assert.rejects(media[0]!.locate!(), /Unexpected video host/);
    const foreign = h.store.receive({ key: 'foreign-reading', kind: 'app:other_app:reading', at: Date.now(), text: '', payload: { result: { id: video, part: 1 } } }, true)!;
    assert.deepEqual(h.host.media(foreign), []);
    assert.deepEqual(h.host.media(h.store.event((await h.run('bili_main__browse')).sourceId)!), [], 'a search preview holds no video');
  } finally { h.store.close(); }
});

test('Bilibili favorites affect only the selected account folder, verify remote state and reconcile a lost receipt without another write', async t => {
  fastClock(t); const transport = biliTransport(), h = await harness(t, 'bilibili', transport.fetcher);
  try {
    await h.run('bili_main__browse');
    transport.state.loseFavoriteResponse = true;
    const lost = await h.run('bili_main__keep', { id: video, saved: true });
    assert.equal(lost.confirmed, false); assert.equal(lost.localUpdated, false); assert.equal(lost.action.outcome.status, 'unknown');
    assert.equal((await h.run('bili_main__history')).items[0].platformFavorite, undefined);
    transport.state.loseFavoriteResponse = false;
    const reconciled = await h.run('bili_main__keep', { id: video, saved: true });
    assert.equal(reconciled.confirmed, true); assert.equal(reconciled.unchanged, true);
    assert.equal((await h.run('bili_main__history')).items[0].platformFavorite.collectionId, 123);
    await h.run('bili_main__keep', { id: video, saved: false });
    const requests = transport.requests.filter(r => r.url.pathname.endsWith('/resource/deal'));
    assert.equal(requests.length, 2);
    const save = new URLSearchParams(String(requests[0]!.init?.body)), remove = new URLSearchParams(String(requests[1]!.init?.body));
    assert.equal(save.get('csrf'), 'private-csrf'); assert.equal(save.get('rid'), '42'); assert.equal(save.get('type'), '2');
    assert.equal(save.get('add_media_ids'), '123'); assert.equal(save.get('del_media_ids'), '');
    assert.equal(remove.get('add_media_ids'), ''); assert.equal(remove.get('del_media_ids'), '123');
    assert.equal(transport.state.favorite, false); assert.equal((await h.run('bili_main__history')).items[0].platformFavorite.saved, false);
    assert.ok(!JSON.stringify(h.store.actions()).includes('private-csrf')); assert.ok(!JSON.stringify(h.store.actions()).includes('private-session'));
  } finally { h.store.close(); }
});

test('Bilibili requires login and an unambiguous folder, and an unverified write never becomes a local favorite', async t => {
  fastClock(t);
  for (const scenario of ['missing-cookie', 'logged-out', 'no-default', 'configured-folder', 'unverified']) {
    const transport = biliTransport(); transport.state.loggedIn = scenario !== 'logged-out'; transport.state.defaultFolder = scenario !== 'no-default' && scenario !== 'configured-folder'; transport.state.failFavoriteConfirmation = scenario === 'unverified';
    const h = await harness(t, 'bilibili', transport.fetcher, undefined, scenario === 'configured-folder' ? { favoriteFolderId: 123 } : {}, scenario === 'missing-cookie' ? '' : undefined);
    try {
      await h.run('bili_main__browse');
      if (scenario === 'unverified') {
        const result = await h.run('bili_main__keep', { id: video, saved: true });
        assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
        assert.equal((await h.run('bili_main__history')).items[0].platformFavorite, undefined);
      } else if (scenario === 'configured-folder') {
        const result = await h.run('bili_main__keep', { id: video, saved: true }); assert.equal(result.confirmed, true); assert.equal(result.collectionId, 123);
      } else {
        await assert.rejects(h.run('bili_main__keep', { id: video, saved: true }), /Cookie|login|favoriteFolderId/);
        assert.equal(h.store.actions().length, 0); assert.ok(!transport.requests.some(r => r.url.pathname.endsWith('/resource/deal')));
      }
    } finally { h.store.close(); }
  }
});

test('Bilibili likes require both login cookies and cool down after a risk-control response', async t => {
  fastClock(t);
  for (const credential of ['', 'SESSDATA=private-session', 'bili_jct=private-csrf']) {
    const transport = biliTransport(), h = await harness(t, 'bilibili', transport.fetcher, undefined, {}, credential);
    try {
      await h.run('bili_main__browse');
      await assert.rejects(h.run('bili_main__like', { id: video, liked: true }), /Cookie/);
      assert.equal(h.store.actions().length, 0);
    } finally { h.store.close(); }
  }
  const transport = biliTransport(), h = await harness(t, 'bilibili', transport.fetcher);
  try {
    await h.run('bili_main__browse'); transport.state.likeCode = -352;
    const result = await h.run('bili_main__like', { id: video, liked: true });
    assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
    const before = transport.requests.length;
    await assert.rejects(h.run('bili_main__like', { id: video, liked: true }), /cooling down/);
    assert.equal(transport.requests.length, before);
  } finally { h.store.close(); }
});

test('Bilibili following reads subscriptions feed with cursor pagination and requires login', async t => {
  fastClock(t);
  const transport = biliTransport();
  const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    const first = await h.run('bili_main__following');
    assert.equal(first.result.mode, 'following');
    assert.equal(first.result.more, true);
    assert.equal(first.result.nextOffset, '999001');
    assert.equal(first.result.items.length, 1, 'non-video dynamic items are skipped');
    assert.equal(first.result.items[0].id, video);
    assert.equal(first.result.items[0].author, 'Painter');
    assert.equal(first.result.items[0].durationSeconds, 435);
    assert.equal(first.result.items[0].cover, 'https://i0.hdslb.com/cover.jpg');
    assert.equal(first.result.items[0].publishedLabel, '2小时前');
    assert.equal(h.store.event(first.sourceId)?.kind, 'app:bili_main:discovery');
    assert.ok(h.thought.sources.has(first.sourceId));

    // Pagination passes offset cleanly and populates local history so items can be liked/kept immediately.
    const second = await h.run('bili_main__following', { offset: first.result.nextOffset });
    assert.equal(second.result.more, false);
    assert.equal(second.result.nextOffset, null);
    assert.equal(second.result.items[0].id, 'BV1yy411c7mE');
    const history = await h.run('bili_main__history');
    assert.ok(history.items.some((item: any) => item.id === 'BV1yy411c7mE'));

    // Expired login reports actionable -101 error.
    transport.state.loggedIn = false;
    await assert.rejects(h.run('bili_main__following'), /login required/);
  } finally { h.store.close(); }

  // Missing SESSDATA fails before issuing any network request.
  const guestTransport = biliTransport();
  const guest = await harness(t, 'bilibili', guestTransport.fetcher, undefined, {}, '');
  try {
    await assert.rejects(guest.run('bili_main__following'), /SESSDATA/);
    assert.equal(guestTransport.requests.length, 0);
  } finally { guest.store.close(); }
});

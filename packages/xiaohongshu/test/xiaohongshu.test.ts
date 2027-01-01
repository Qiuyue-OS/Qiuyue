import test from 'node:test';
import assert from 'node:assert/strict';
import { xiaohongshuReference, xiaohongshuShareLink } from '../index.js';
import { ReadingHistory } from '../../online-reading/index.js';
import { harness, storage, fastClock } from '../../online-reading/test/fixtures.js';
import { xhsTransport, note } from './fixtures.js';

test('Xiaohongshu reads text with attached images, retains private navigation tokens, and favorites on the account', async t => {
  fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    const feed = await h.run('xhs_main__browse'); assert.equal(feed.result.items.length, 1); assert.equal(feed.result.nextPage, null);
    assert.equal(feed.result.items[0].noteType, 'normal');
    assert.ok(!JSON.stringify(feed).includes('note-access-token'));
    await h.run('xhs_main__keep', { id: note, saved: true, note: 'Look at these colors later' });
    const read = await h.run('xhs_main__read', { input: note });
    assert.deepEqual(read.result.images, ['https://sns-webpic-qc.xhscdn.com/cloud.jpg']);
    assert.deepEqual(read.imageDelivery.attached, read.result.images); assert.equal(h.imageRequests.length, 1); assert.equal(read.result.commentsHaveMore, true);
    assert.ok(JSON.stringify(h.store.event(read.sourceId)?.payload).includes(read.result.images[0]));
    assert.equal((await h.run('xhs_main__history', { savedOnly: true })).items[0].sourceId, read.sourceId);
    assert.ok(!JSON.stringify(await h.run('xhs_main__history')).includes('note-access-token'));
    const detail = transport.requests.find(r => r.url.pathname.endsWith('/detail'))!;
    assert.deepEqual(JSON.parse(String(detail.init?.body)), { feed_id: note, xsec_token: 'note-access-token', load_all_comments: false });
    assert.equal(new Headers(detail.init?.headers).get('authorization'), 'Bearer private-token');
    assert.equal(h.store.actions().length, 1); assert.equal(h.store.actions()[0]?.kind, 'app:xhs_main:favorite'); assert.equal(transport.state.favorite, true);
    const before = transport.requests.length;
    await assert.rejects(h.run('xhs_main__browse', { page: 2 }), /one result batch/);
    assert.equal(transport.requests.length, before);
    assert.throws(() => xiaohongshuReference(`https://evil.example/explore/${note}`));
    transport.state.failedDetail = true;
    await assert.rejects(h.run('xhs_main__read', { input: note }), error => !String(error).includes('private-token') && /read failed/.test(String(error)));
    assert.equal((await h.run('xhs_main__history', { savedOnly: true })).items[0].sourceId, read.sourceId, 'failed reads do not advance history');
    transport.state.failedDetail = false; transport.state.differentNote = true;
    await assert.rejects(h.run('xhs_main__read', { input: note }), /different note/);
  } finally { h.store.close(); }
});

test('missing Xiaohongshu login and missing access tokens are actionable failures, not empty successful browsing', async t => {
  fastClock(t); const transport = xhsTransport(); transport.state.loggedIn = false;
  const h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    await assert.rejects(h.run('xhs_main__read', { input: note }), /access token/); assert.equal(transport.requests.length, 0);
    await assert.rejects(h.run('xhs_main__browse'), /not logged in/);
    assert.equal(transport.requests.length, 1); assert.equal((await h.run('xhs_main__history')).items.length, 0);
    transport.state.loggedIn = true;
    const read = await h.run('xhs_main__read', { input: `https://www.xiaohongshu.com/explore/${note}?xsec_token=from-link` });
    assert.equal(read.result.title, 'Cloud painting');
  } finally { h.store.close(); }
});

test('a Xiaohongshu video note is read with its subtitles and watched from the smallest file holding its sound, found afresh', async t => {
  fastClock(t); const transport = xhsTransport(); transport.state.video = true; const h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    await h.run('xhs_main__browse');
    const read = await h.run('xhs_main__read', { input: note });
    assert.equal(read.result.noteType, 'video'); assert.deepEqual(read.result.video, { seconds: 77, index: 0 });
    assert.deepEqual(read.result.subtitles, { status: 'available', language: 'zh-CN', lines: [{ from: 1, text: '大家好' }, { from: 3.5, text: '今天画云' }], total: 2, truncated: false });
    assert.match(read.result.perception, /has not been watched: view_event_media/);
    const subtitle = transport.requests.find(r => r.url.hostname === 'sns-subtitle-s1.xhscdn.com')!;
    assert.equal(subtitle.url.pathname, '/zh.srt'); assert.equal(new Headers(subtitle.init?.headers).get('authorization'), null);
    const [media, ...rest] = h.host.media(h.store.event(read.sourceId)!);
    assert.equal(rest.length, 0); assert.equal(media!.kind, 'video'); assert.equal(media!.seconds, 77);
    const details = () => transport.requests.filter(r => r.url.pathname.endsWith('/detail')).length;
    const before = details();
    const location = await media!.locate!();
    // The fragmented file is smaller but silent; of the files with sound, HEVC is the smaller.
    assert.deepEqual({ ...location, headers: undefined }, { url: 'https://sns-video-qc.xhscdn.com/stream/hevc.mp4?sign=c&t=1', mimeType: 'video/mp4', seconds: 77.368, bytes: 8_822_936, headers: undefined });
    assert.equal(location.headers?.Authorization, undefined); assert.equal(details(), before + 1);
    // Failed subtitles leave the reading and say so; an image note holds no video.
    transport.state.subtitleFailure = true;
    assert.match((await h.run('xhs_main__read', { input: note })).result.warnings[0], /subtitles: xiaohongshu HTTP 500/);
    transport.state.video = false;
    const image = await h.run('xhs_main__read', { input: note });
    assert.equal(image.result.video, undefined); assert.deepEqual(h.host.media(h.store.event(image.sourceId)!), []);
    // A note whose access token was never kept must be found again before it can be watched.
    const stranger = h.store.receive({ key: 'stranger', kind: 'app:xhs_main:reading', at: Date.now(), text: '', payload: { result: { id: '74f1a2b3c4d5e6f7a8b9c0d1', noteType: 'video' } } }, true)!;
    await assert.rejects(h.host.media(stranger)[0]!.locate!(), /access token/);
  } finally { h.store.close(); }
});

test('Xiaohongshu image delivery preserves text on failure, enforces the host limit, and sends no credentials to image hosts', async t => {
  fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    transport.state.images = ['https://sns-webpic-qc.xhscdn.com/cloud.jpg', 'https://sns-webpic-qc.xhscdn.com/failed.jpg', 'https://sns-webpic-qc.xhscdn.com/omitted.jpg'];
    h.cfg.limits.maxImages = 2;
    await h.run('xhs_main__browse');
    const raw = await h.raw('xhs_main__read', { input: note });
    const read = JSON.parse((raw.content[0] as { text: string }).text);
    assert.equal(read.result.description, 'My watercolor method');
    assert.deepEqual(read.imageDelivery.attached, transport.state.images.slice(0, 1));
    assert.deepEqual(read.imageDelivery.failed.map((x: any) => x.url), transport.state.images.slice(1, 2));
    assert.deepEqual(read.imageDelivery.omitted, transport.state.images.slice(2));
    const images = raw.content.filter(item => item.type === 'image');
    assert.equal(images.length, 1); assert.equal(images[0]!.mimeType, 'image/png'); assert.ok(images[0]!.data.length > 10);
    assert.equal(h.imageRequests.length, 2);
    for (const request of h.imageRequests) { assert.equal(request.authorization, undefined); assert.equal(request.cookie, undefined); }
    assert.ok(!JSON.stringify(h.store.event(read.sourceId)).includes(images[0]!.data), 'image bytes do not enter the persisted experience');
    h.cfg.limits.maxImages = 0;
    const none = await h.run('xhs_main__read', { input: note });
    assert.equal(none.imageDelivery.attached.length, 0); assert.equal(none.imageDelivery.omitted.length, 3); assert.equal(h.imageRequests.length, 2);
  } finally { h.store.close(); }
});

test('Xiaohongshu native favorite and unfavorite use account actions; lost receipts preserve local state and are not replayed', async t => {
  const advance = fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    await h.run('xhs_main__browse');
    const saved = await h.run('xhs_main__keep', { id: note, saved: true, note: 'Colors' });
    assert.equal(saved.confirmed, true); assert.equal(saved.localUpdated, true);
    assert.deepEqual(JSON.parse(String(transport.requests.find(r => r.url.pathname.endsWith('/favorite'))!.init?.body)), { feed_id: note, xsec_token: 'note-access-token', unfavorite: false });
    transport.state.loseFavoriteResponse = true;
    const lost = await h.run('xhs_main__keep', { id: note, saved: false });
    assert.equal(lost.action.outcome.status, 'unknown'); assert.equal(lost.localUpdated, false); assert.equal(transport.state.favorite, false);
    const history = (await h.run('xhs_main__history')).items[0];
    assert.equal('saved' in history, false); assert.equal(history.platformFavorite.saved, true);
    await h.run('xhs_main__keep', { id: note, saved: false });
    assert.equal(transport.requests.filter(r => r.url.pathname.endsWith('/favorite')).length, 2, 'unknown dispatch is not replayed');
    assert.ok(!JSON.stringify(h.store.actions()).includes('private-token'));
    assert.ok(!JSON.stringify(h.store.actions()).includes('note-access-token'));
    transport.state.loggedIn = false; advance(60_000);
    await assert.rejects(h.run('xhs_main__keep', { id: note, saved: true }), /logged in/i);
    assert.equal(h.store.actions().length, 2);
  } finally { h.store.close(); }
});

test('Xiaohongshu likes require a private locator and validate both note identity and the action receipt', async t => {
  fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    new ReadingHistory(storage(h.store, 'xhs_main')).discover([{ id: note, title: 'Note', url: `https://www.xiaohongshu.com/explore/${note}`, author: 'A' }]);
    await assert.rejects(h.run('xhs_main__like', { id: note, liked: true }), /access token/);
    assert.equal(transport.requests.length, 0);
    await h.run('xhs_main__browse'); transport.state.differentNote = true;
    await assert.rejects(h.run('xhs_main__like', { id: note, liked: true }), /different note/);
    assert.equal(h.store.actions().length, 0);
    transport.state.differentNote = false; transport.state.wrongLikeReceipt = true;
    const result = await h.run('xhs_main__like', { id: note, liked: true });
    assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
    assert.equal((await h.run('xhs_main__history')).items[0].platformLike, undefined);
  } finally { h.store.close(); }
});

test('the Xiaohongshu share link carries the access token and where it came from', () => {
  assert.equal(xiaohongshuShareLink(note, 'AB+c/d='), `https://www.xiaohongshu.com/discovery/item/${note}?source=webshare&xhsshare=pc_web&xsec_token=AB%2Bc%2Fd%3D&xsec_source=pc_share`);
  assert.deepEqual(xiaohongshuReference(xiaohongshuShareLink(note, 'AB+c/d=')), { id: note, token: 'AB+c/d=', source: 'pc_share' });
  assert.deepEqual(xiaohongshuReference('http://xhslink.com/a/abc'), { short: 'https://xhslink.com/a/abc' });
});

test('Xiaohongshu resolves xhslink.com short links safely, caches token/source, and rejects unsafe redirects', async t => {
  fastClock(t);
  const transport = xhsTransport();
  transport.state.shortLinkMode = 'multihop';
  const h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    const read = await h.run('xhs_main__read', { input: 'http://xhslink.com/a/abc' });
    assert.equal(read.result.id, note);
    assert.equal(read.result.title, 'Cloud painting');
    const shortRequests = transport.requests.filter(r => r.url.hostname === 'xhslink.com');
    assert.equal(shortRequests.length, 2);
    for (const req of shortRequests) {
      assert.equal(new Headers(req.init?.headers).get('authorization'), null, 'service token must never go to short-link host');
      assert.equal(new Headers(req.init?.headers).get('cookie'), null);
      assert.equal(req.init?.redirect, 'manual');
    }
    const detail = transport.requests.find(r => r.url.pathname.endsWith('/detail'))!;
    assert.deepEqual(JSON.parse(String(detail.init?.body)), { feed_id: note, xsec_token: 'short-link-token', load_all_comments: false });
    // Cached token lets a follow-up read by bare note ID succeed without exposing the token in history.
    assert.ok(!JSON.stringify(await h.run('xhs_main__history')).includes('short-link-token'));
    const reread = await h.run('xhs_main__read', { input: note });
    assert.equal(reread.result.id, note);

    // Unsafe redirect chains fail cleanly without forwarding requests to non-allowed/private hosts.
    for (const [mode, pattern] of [
      ['evil', /unsupported host/],
      ['private', /unsupported host/],
      ['loop', /loop/],
      ['too-many', /redirect limit/],
      ['non-note', /did not resolve/],
      ['no-location', /did not resolve/],
    ] as const) {
      transport.state.shortLinkMode = mode;
      await assert.rejects(h.run('xhs_main__read', { input: 'https://xhslink.com/a/test' }), pattern);
    }
    assert.ok(!transport.requests.some(r => r.url.hostname === 'evil.example'));
    assert.ok(!transport.requests.some(r => r.url.pathname === '/api/v1/login/status' && r.url.port === '18060' && new Headers(r.init?.headers).get('authorization') === null));
    assert.throws(() => xiaohongshuReference('https://xhslink.com/a/../secret'), /Invalid xhslink/);
  } finally { h.store.close(); }
});

import { event } from '../../../test/helpers/runtime.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../src/store.js';
import { harness, fastClock, instanceIdFor } from './fixtures.js';
import { biliTransport, video } from '../../bilibili/test/fixtures.js';
import { xhsTransport, note } from '../../xiaohongshu/test/fixtures.js';

for (const platform of ['bilibili', 'xiaohongshu'] as const) {
  const instanceId = instanceIdFor(platform), id = platform === 'bilibili' ? video : note;
  const transportFor = () => platform === 'bilibili' ? biliTransport() : xhsTransport();
  const likeWrites = (transport: ReturnType<typeof transportFor>) => transport.requests.filter(r => r.url.pathname.endsWith('/like'));

  test(`${platform} likes and unlikes use explicit native state, persist across restart and remain separate from favorites`, async t => {
    fastClock(t); const transport = transportFor(), dir = mkdtempSync(join(tmpdir(), 'qiuyue-likes-'));
    let h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
    try {
      await assert.rejects(h.run(`${instanceId}__like`, { id, liked: true }), /Read or discover/);
      assert.equal(transport.requests.length, 0);
      await h.run(`${instanceId}__browse`);
      const liked = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(liked.confirmed, true); assert.equal(liked.localUpdated, true); assert.equal(transport.state.liked, true);
      assert.equal(h.store.actions()[0]?.kind, `app:${instanceId}:like`);
      const repeated = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(repeated.unchanged, true); assert.equal(likeWrites(transport).length, 1);
      assert.equal((await h.run(`${instanceId}__history`, { savedOnly: true })).items.length, 0, 'a like is not a favorite');
      h.store.close(); h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
      const cached = (await h.run(`${instanceId}__history`)).items[0];
      assert.equal(cached.platformLike.liked, true); assert.ok(cached.platformLike.checkedAt > 0);
      assert.equal(cached.platformFavorite, undefined); assert.equal(cached.readAt, undefined, 'liking is not reading');
      await h.run(`${instanceId}__keep`, { id, saved: true });
      assert.equal((await h.run(`${instanceId}__history`)).items[0].platformLike.liked, true);
      const unliked = await h.run(`${instanceId}__like`, { id, liked: false });
      assert.equal(unliked.confirmed, true); assert.equal(transport.state.liked, false);
      const history = (await h.run(`${instanceId}__history`)).items[0];
      assert.equal(history.platformLike.liked, false); assert.equal(history.platformFavorite.saved, true);
      const writes = likeWrites(transport); assert.equal(writes.length, 2);
      for (const [index, request] of writes.entries()) {
        assert.equal(request.init?.method, 'POST'); assert.equal(request.init?.redirect, 'manual');
        if (platform === 'bilibili') {
          const form = new URLSearchParams(String(request.init?.body));
          assert.equal(request.url.hostname, 'api.bilibili.com');
          assert.equal(form.get('aid'), '42'); assert.equal(form.get('like'), index === 0 ? '1' : '2'); assert.equal(form.get('csrf'), 'private-csrf');
          assert.match(new Headers(request.init?.headers).get('cookie')!, /SESSDATA=private-session/);
        } else {
          assert.deepEqual(JSON.parse(String(request.init?.body)), { feed_id: note, xsec_token: 'note-access-token', unlike: index === 1 });
          assert.equal(new Headers(request.init?.headers).get('authorization'), 'Bearer private-token');
        }
      }
      const publicData = JSON.stringify([h.store.actions(), await h.run(`${instanceId}__history`)]);
      for (const secret of ['private-session', 'private-csrf', 'private-token', 'note-access-token']) assert.ok(!publicData.includes(secret));
    } finally { h.store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${platform} lost like receipts survive restart, reconcile by reading and never blindly repeat a write`, async t => {
    fastClock(t); const transport = transportFor(), dir = mkdtempSync(join(tmpdir(), 'qiuyue-lost-like-'));
    let h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
    try {
      await h.run(`${instanceId}__browse`); transport.state.loseLikeResponse = true;
      const lost = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(lost.action.outcome.status, 'unknown'); assert.equal(lost.localUpdated, false); assert.equal(transport.state.liked, true);
      assert.equal((await h.run(`${instanceId}__history`)).items[0].platformLike, undefined);
      h.store.close(); h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
      transport.state.loseLikeResponse = false;
      const reconciled = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(reconciled.confirmed, true); assert.equal(reconciled.unchanged, true); assert.equal(likeWrites(transport).length, 1);
      transport.state.liked = false; // A later change cannot make the old unknown attempt safe to repeat.
      const blocked = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(blocked.action.reused, true); assert.equal(blocked.action.outcome.status, 'unknown'); assert.equal(blocked.localUpdated, false);
      assert.equal(likeWrites(transport).length, 1);
    } finally { h.store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${platform} malformed like state blocks dispatch and an unverified write preserves the last confirmed local state`, async t => {
    fastClock(t); const transport = transportFor(), h = await harness(t, platform, transport.fetcher);
    try {
      await h.run(`${instanceId}__browse`);
      await h.run(`${instanceId}__like`, { id, liked: false });
      transport.state.invalidLikeState = true;
      await assert.rejects(h.run(`${instanceId}__like`, { id, liked: true }), /invalid.*like state/);
      assert.equal(likeWrites(transport).length, 0); assert.equal(h.store.actions().length, 0);
      transport.state.invalidLikeState = false; transport.state.failLikeConfirmation = true;
      const result = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
      assert.equal((await h.run(`${instanceId}__history`)).items[0].platformLike.liked, false);
      await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(likeWrites(transport).length, 1);
    } finally { h.store.close(); }
  });

  test(`${platform} like actions respect login, pause and the shared action budget`, async t => {
    const advance = fastClock(t); const transport = transportFor(), h = await harness(t, platform, transport.fetcher);
    try {
      await h.run(`${instanceId}__browse`);
      transport.state.loggedIn = false; advance(60_000);
      await assert.rejects(h.run(`${instanceId}__like`, { id, liked: true }), /login|logged in/i);
      transport.state.loggedIn = true;
      h.store.setSetting('paused', true);
      const before = transport.requests.length;
      await assert.rejects(h.run(`${instanceId}__like`, { id, liked: true }), /paused/);
      assert.equal(transport.requests.length, before); h.store.setSetting('paused', false);
      h.cfg.limits.actionsPerHour = 0;
      await assert.rejects(h.run(`${instanceId}__like`, { id, liked: true }), /rate limit/);
      assert.equal(likeWrites(transport).length, 0); assert.equal(h.store.actions().length, 0);
    } finally { h.store.close(); }
  });

  test(`${platform} a reused success receipt cannot confirm a like that was subsequently removed`, async t => {
    fastClock(t); const transport = transportFor(), h = await harness(t, platform, transport.fetcher);
    try {
      await h.run(`${instanceId}__browse`); h.thought.triggers.add(event(h.store).id);
      await h.run(`${instanceId}__like`, { id, liked: true });
      await h.run(`${instanceId}__like`, { id, liked: false });
      const result = await h.run(`${instanceId}__like`, { id, liked: true });
      assert.equal(result.action.reused, true); assert.equal(result.action.outcome.status, 'success');
      assert.equal(result.confirmed, false); assert.equal(result.localUpdated, false); assert.equal(likeWrites(transport).length, 2);
      assert.equal((await h.run(`${instanceId}__history`)).items[0].platformLike.liked, false);
    } finally { h.store.close(); }
  });
}

import { legacyV04 } from './legacy-v04/store.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dns from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { validateSettings } from '../src/app-manifest.js';
import { Store } from '../src/store.js';
import { ToolRuntime, watchEventMedia, type ThoughtContext } from '../src/tool-runtime.js';
import type { publicFetch } from '../src/web.js';
import { installPackagedApp, makeAppTestConfig } from './packaged-apps.js';

const channelId = 'UCabcdefghijklmnopqrstuv';
const id = 'AbCde_12-34';
const watch = `https://www.youtube.com/watch?v=${id}`;
const cover = `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
const feed = `<?xml version="1.0"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
  <entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><yt:channelId>${channelId}</yt:channelId>
    <title>Sky &amp; Sea</title><author><name>Painter</name></author><published>2026-03-14T12:00:00+00:00</published>
    <media:group><media:thumbnail url="${cover}"/><media:description><![CDATA[Art & science]]></media:description></media:group>
  </entry>
  <entry><yt:videoId>invalid</yt:videoId><title>Unusable</title></entry>
</feed>`;
const trackUrl = `https://www.youtube.com/api/timedtext?v=${id}&lang=en&signature=ephemeral`;
const english = { languageCode: 'en', baseUrl: trackUrl };
const videoTitle = 'How to draw } "clouds" { \\\\';
function player(tracks: unknown[] = [english], details: Record<string, unknown> = {}) {
  const json = JSON.stringify({
    videoDetails: {
      videoId: id, title: videoTitle, author: 'Painter', channelId, lengthSeconds: '520',
      shortDescription: 'How to draw\n0:00 Intro\n01:25 - Brush strokes\n1:02:05 Last chapter',
      thumbnail: { thumbnails: [
        { width: 200, url: 'https://i.ytimg.com/small.jpg' }, { width: 1280, url: cover },
        { width: 2000, url: 'https://i.ytimg.com.evil.example/leak' },
      ] },
      ...details,
    },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  });
  return `<html><script>var ytInitialPlayerResponse = ${json}; throw Error("never execute page script");</script></html>`;
}
const response = (url: string, body: unknown) => ({
  data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)), url, type: 'text/plain',
});

async function harness(
  t: TestContext, fetchUrl: typeof publicFetch,
  options: { tokenEnv?: string; settings?: Record<string, unknown>; chat?: boolean; credential?: (name: string) => string | undefined } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-youtube-'));
  const appsDirectory = join(dir, 'apps');
  const cfg = makeAppTestConfig({
    appsDirectory, appsDataDirectory: join(dir, 'data'),
    apps: {
      yt_main: { app: 'youtube', enabled: true, ...(options.tokenEnv ? { tokenEnv: options.tokenEnv } : {}), settings: { channels: [{ id: channelId }], ...options.settings } },
      ...(options.chat ? { local_main: { app: 'local-chat', accountId: 'default' } } : {}),
    },
  });
  cfg.policies.conversations['local:default:private:silent'] = { mode: 'observe-only' };
  await installPackagedApp(appsDirectory, 'youtube');
  if (options.chat) await installPackagedApp(appsDirectory, 'local-chat');
  function open() {
    const store = new Store(join(dir, 'life.sqlite'));
    const host = new AppHost();
    const registry = new AppRegistry({ appsDirectory });
    const manager = new AppManager({ config: cfg, registry, host, store, fetchUrl, credential: options.credential ?? (() => undefined) });
    const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
    const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
    const tools = host.bind(runtime);
    async function run(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
      const tool = tools([]).find(tool => tool.name === (name.includes('__') ? name : `yt_main__${name}`));
      assert.ok(tool, JSON.stringify(manager.status().apps));
      const result = await tool.execute('test', args, signal);
      return JSON.parse((result.content[0] as { text: string }).text);
    }
    return { run, registry, manager, store, host, runtime, thought, cfg };
  }
  const h = {
    ...open(),
    async restartAfterLegacyDeletion(...sources: string[]) {
      await h.manager.stop();
      for (const source of sources) legacyV04(h.store).forget(source);
      h.store.close();
      Object.assign(h, open());
      await h.manager.start();
      assert.equal(h.store.setting('forgetSeq', null), null);
    },
  };
  t.after(async () => {
    await h.manager.stop();
    if (h.store.db.isOpen) h.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await h.manager.start();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now += 2000);
  return h;
}

test('YouTube static contract, anonymous Atom channel previews, key guidance and free-time activity', async t => {
  const calls: string[] = [];
  const h = await harness(t, async (url, options) => {
    calls.push(url);
    assert.equal(url, feedUrl);
    assert.equal(options.headers, undefined);
    assert.equal(options.timeoutMs, 20000);
    assert.equal(options.maxBytes, 2_000_000);
    return response(url, feed);
  });
  const { manifest, catalog } = h.registry.get('youtube')!;
  assert.equal(manifest.apiVersion, 3);
  assert.equal(manifest.defaultInstancePrefix, 'yt');
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(manifest.traits, {
    multiInstance: true,
    essential: false,
    reload: 'hot',
    credential: { aliasField: 'apiKeyEnv', precedence: 'token-first', policy: 'optional' },
  });
  assert.deepEqual(manifest.requires, ['messaging.sendLink']);
  assert.equal(manifest.views?.[0]?.layout, 'cards');
  assert.equal(manifest.views?.[0]?.manageCommand, 'view');
  assert.equal(manifest.defaults?.enableYtDlp, false);
  assert.deepEqual(manifest.defaults?.preferredCaptionLangs, ['en', 'zh-Hans', 'zh-Hant', 'ja']);
  assert.equal(catalog?.source?.license, 'MIT');
  assert.deepEqual(catalog?.actions.map(op => [op.name, op.readOnly]), [
    ['browse', true], ['read', true], ['history', true], ['keep', false], ['share', false],
  ]);
  assert.ok(h.registry.credentialReferences().some(ref => ref.name === 'YOUTUBE_API_KEY'));
  for (const settings of [
    { channels: [{ id: '@handle' }] }, { channels: [{ id: channelId + '0' }] },
    { preferredCaptionLangs: Array(9).fill('en') }, { apiKeyEnv: 'bad name' }, { enableYtDlp: 'yes' },
  ]) assert.equal(validateSettings(manifest.configSchema!, { ...manifest.defaults, ...settings }).valid, false);
  assert.equal(h.host.operationAllowed('yt_main', 'share'), false);
  assert.deepEqual(h.host.get('yt_main')?.reviewTools(), ['yt_main__history']);
  assert.ok(h.host.activities().some(activity => activity.tools.includes('yt_main__browse')));
  const { sourceId, result } = await h.run('browse');
  assert.deepEqual(result.items, [{
    id, url: watch, title: 'Sky & Sea', channel: 'Painter', channelId, published: '2026-03-14T12:00:00+00:00',
    description: 'Art & science', cover,
  }]);
  assert.match(result.perception, /previews/);
  assert.equal(h.store.event(sourceId)?.kind, 'app:yt_main:discovery');
  assert.deepEqual(h.host.media(h.store.event(sourceId)!), []);
  assert.equal((await h.run('history')).items[0].readAt, undefined);
  await assert.rejects(h.run('browse', { query: 'art' }), /YOUTUBE_API_KEY.*without a key/);
  assert.deepEqual(calls, [feedUrl]);
});

test('YouTube reads strict IDs and known URL forms only, canonicalizes input, and never executes page scripts', async t => {
  const calls: string[] = [];
  const h = await harness(t, async url => {
    calls.push(url);
    return response(url, player([]));
  });
  for (const input of [id, watch, `https://m.youtube.com/watch?v=${id}&t=42s`, `https://youtu.be/${id}?si=xyz`, `https://www.youtube.com/shorts/${id}`]) {
    const { result } = await h.run('read', { input });
    assert.equal(result.url, watch);
    assert.equal(result.title, videoTitle);
    assert.equal(result.channel, 'Painter');
    assert.equal(result.channelId, channelId);
    assert.equal(result.cover, cover);
    assert.match(result.warnings.join(' '), /Captions unavailable/);
    assert.equal(result.captions.complete, false);
  }
  assert.deepEqual(calls, Array(5).fill(watch));
  for (const input of [
    'invalid', id + 'X', 'a/../b.cdef', watch + '&v=' + id, watch + '&redirect=bad', watch + '%0d',
    watch + '&t=-1', watch + '&index=NaN', watch + '&time_continue=oops', watch + '&si=bad%0Adata',
    `https://www.youtube.com/other/../watch?v=${id}`, `https://youtu.be/foo/%2e%2e/${id}`,
    `https://evil.example/watch?v=${id}`, `https://youtu.be.evil.example/${id}`, `https://www.youtube.com:8181/watch?v=${id}`,
    `https://user@www.youtube.com/watch?v=${id}`, `http://youtu.be/${id}`, `https://youtu.be/${id}/extra`,
    `https://www.youtube.com/shorts/${id}?v=${id}`, `https://www.youtube.com/embed/${id}`,
  ]) await assert.rejects(h.run('read', { input }), /YouTube video ID/);
  await assert.rejects(h.run('read', { url: watch, id }), /YouTube video ID/);
  assert.equal(calls.length, 5);
});

test('JSON3 captions page across reload, prefer manual tracks, expose chapters and cover, and leave playback off by default', async t => {
  const calls: string[] = [];
  const manual = trackUrl.replace('lang=en', 'lang=ja');
  const h = await harness(t, async (url, options) => {
    calls.push(url);
    assert.ok(options.signal);
    assert.equal(options.headers, undefined);
    if (url === watch) return response(url, player([
      { ...english, kind: 'asr' }, { languageCode: 'ja', baseUrl: manual },
      { ...english, baseUrl: 'https://www.youtube.com.evil.example/api/timedtext' },
    ]));
    assert.equal(url, manual);
    return response(url, { events: [
      { tStartMs: 0, segs: [{ utf8: '\n' }] },
      ...Array.from({ length: 85 }, (_, i) => ({ tStartMs: i * 1000, segs: [{ utf8: 'Line ' }, { utf8: String(i) }] })),
    ] });
  });
  const first = await h.run('read', { url: watch });
  const { result, sourceId } = first;
  assert.equal(h.store.event(sourceId)?.kind, 'app:yt_main:read');
  assert.equal(result.durationSeconds, 520);
  assert.equal(result.captions.language, 'ja');
  assert.equal(result.captions.autoGenerated, false);
  assert.equal(result.captions.lines.length, 80);
  assert.equal(result.captions.nextOffset, 80);
  assert.equal(result.captions.lines[60], '[01:00] Line 60');
  assert.deepEqual(result.chapters.map((chapter: any) => chapter.seconds), [0, 85, 3725]);
  assert.match(result.perception, /not been watched/);
  assert.equal(h.runtime.resolveEventImage({ id: sourceId, url: cover }).url, cover);
  assert.doesNotMatch(JSON.stringify(h.store.event(sourceId)), /timedtext|ephemeral/);
  const { source } = h.runtime.resolveEventMedia({ id: sourceId, index: 0 });
  assert.equal(source.kind, 'video');
  assert.equal(source.seconds, 520);
  await assert.rejects(watchEventMedia(h.cfg.limits, source), /enableYtDlp.*yt-dlp.*ffmpeg/);
  assert.equal((await h.manager.reload('yt_main')).status, 'done');
  const last = await h.run('read', { id });
  assert.equal(last.result.captions.offset, 80);
  assert.equal(last.result.captions.lines[0], '[01:20] Line 80');
  assert.equal(last.result.captions.lines.length, 5);
  assert.equal(last.result.captions.complete, true);
  assert.equal((await h.run('history')).items[0].captionOffset, 85);
  const restarted = await h.run('read', { input: `https://youtu.be/${id}`, restart: true });
  assert.deepEqual(restarted.result.captions, result.captions);
  assert.deepEqual(calls, [watch, manual, watch, manual, watch, manual]);
});

test('XML captions respect the character budget, recover from unavailable captions and preserve the cursor', async t => {
  let fail = false, timed = false;
  const h = await harness(t, async url => {
    if (url === watch) return response(url, player([{ ...english, kind: 'asr' }]));
    if (fail) throw new Error(`Do not echo ${url}`);
    if (timed) return response(url, '<timedtext><body><p t = "125200"><s>hello</s> <s>world</s></p></body></timedtext>');
    return response(url, `<transcript><text start="0">A &amp; B &amp;#39; &#x1F310;</text><text start="1.5">${'a'.repeat(6000)}</text><text start="65">${'b'.repeat(6000)}</text></transcript>`);
  });
  const first = (await h.run('read', { id })).result;
  assert.equal(first.captions.autoGenerated, true);
  assert.equal(first.captions.lines[0], "[00:00] A & B ' 🌐");
  assert.equal(first.captions.lines.length, 2);
  assert.equal(first.captions.nextOffset, 2);
  assert.ok(first.captions.lines.join('\n').length <= 10000);
  fail = true;
  const partial = (await h.run('read', { id })).result;
  assert.match(partial.warnings.join(' '), /Captions unavailable/);
  assert.doesNotMatch(JSON.stringify(partial), /ephemeral/);
  assert.equal(partial.captions.complete, false);
  assert.equal((await h.run('history')).items[0].captionOffset, 2);
  fail = false;
  const resumed = (await h.run('read', { id })).result;
  assert.equal(resumed.captions.lines[0], '[01:05] ' + 'b'.repeat(6000));
  timed = true;
  assert.deepEqual((await h.run('read', { id, restart: true })).result.captions.lines, ['[02:05] hello world']);
});

test('Data API search and up to eight optional comments use only the configured key header, with graceful failure', async t => {
  const secret = 'synthetic-private-value';
  let disabled = false;
  const requests: string[] = [];
  const h = await harness(t, async (url, opts) => {
    const parsed = new URL(url);
    requests.push(url);
    assert.ok(!url.includes(secret));
    if (url === watch) {
      assert.equal(opts.headers, undefined);
      return response(url, player([]));
    }
    assert.equal(parsed.hostname, 'www.googleapis.com');
    assert.equal(opts.headers?.['X-Goog-Api-Key'], secret);
    assert.equal(parsed.searchParams.get('part'), 'snippet');
    if (parsed.pathname === '/youtube/v3/search') {
      assert.equal(parsed.searchParams.get('type'), 'video');
      assert.equal(parsed.searchParams.get('q'), 'jazz + piano');
      return response(url, { items: [
        { id: { videoId: id }, snippet: {
          title: 'Music &amp; more', channelTitle: 'Musician', channelId,
          thumbnails: { high: { url: cover, width: 1280 }, low: { url: 'https://i.ytimg.com/low.jpg', width: 120 } },
        } },
        { id: { videoId: 'invalid' }, snippet: { title: 'Invalid' } }, { id: { channelId } },
      ] });
    }
    assert.equal(parsed.pathname, '/youtube/v3/commentThreads');
    assert.equal(parsed.searchParams.get('videoId'), id);
    assert.equal(parsed.searchParams.get('order'), 'relevance');
    assert.equal(parsed.searchParams.get('maxResults'), '8');
    assert.equal(parsed.searchParams.get('textFormat'), 'plainText');
    if (disabled) throw new Error('HTTP 403');
    return response(url, { items: Array.from({ length: 10 }, (_, i) => ({
      snippet: { topLevelComment: { snippet: { authorDisplayName: 'Artist', textDisplay: `Public comment ${i}` } } },
    })) });
  }, { settings: { apiKeyEnv: 'YT_TEST_KEY' }, credential: name => name === 'YT_TEST_KEY' ? secret : undefined });
  const result = await h.run('browse', { query: 'jazz + piano' });
  assert.equal(result.result.mode, 'search');
  assert.equal(result.result.items.length, 1);
  assert.equal(result.result.items[0].title, 'Music & more');
  assert.equal(result.result.items[0].cover, cover);
  const read = await h.run('read', { id });
  assert.equal(read.result.comments.length, 8);
  assert.deepEqual(read.result.comments[0], { author: 'Artist', text: 'Public comment 0' });
  assert.ok(!JSON.stringify(h.store.event(read.sourceId)).includes(secret));
  disabled = true;
  const partial = (await h.run('read', { id })).result;
  assert.equal(partial.title, videoTitle);
  assert.equal(partial.comments, null);
  assert.match(partial.warnings.join(' '), /Comments unavailable.*403/);
  await h.run('read', { input: watch, comments: false });
  assert.equal(requests.filter(url => url.includes('/commentThreads')).length, 2);
  assert.ok(!JSON.stringify(await h.run('history')).includes(secret));
});

test('oEmbed recovers metadata after an invalid watch page, and foreign or private caption addresses never leave the app', async t => {
  const calls: string[] = [];
  let fallback = true;
  const h = await harness(t, async url => {
    calls.push(url);
    if (url !== watch) {
      assert.equal(new URL(url).pathname, '/oembed');
      assert.equal(new URL(url).searchParams.get('url'), watch);
      return response(url, { title: 'Fallback', author_name: 'Artist', thumbnail_url: cover });
    }
    if (fallback) return response(url, '<script>ytInitialPlayerResponse = {title: bad()};</script>');
    return response(url, player([
      { languageCode: 'en', baseUrl: 'https://169.254.169.254/api/timedtext' },
      { languageCode: 'en', baseUrl: 'https://www.youtube.com.evil.example/api/timedtext' },
      { languageCode: 'ja', baseUrl: 'https://www.youtube.com/api/timedtext?v=other' },
      { languageCode: 'ja', baseUrl: 'https://www.youtube.com/redirect?to=https://example.com' },
    ]));
  });
  const first = (await h.run('read', { id })).result;
  assert.equal(first.title, 'Fallback');
  assert.equal(first.channel, 'Artist');
  assert.equal(first.cover, cover);
  assert.equal(first.captions.status, 'unavailable');
  assert.equal(first.captions.complete, false);
  fallback = false;
  const second = (await h.run('read', { id })).result;
  assert.equal(second.captions.status, 'unavailable');
  assert.equal(second.title, videoTitle);
  assert.equal(calls.length, 3);
});

test('a sign-in wall keeps the public channel preview distinct from a fresh description and captions', async t => {
  const h = await harness(t, async url => {
    if (url === feedUrl) return response(url, feed);
    if (url === watch) return response(url, '<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script>');
    assert.equal(new URL(url).pathname, '/oembed');
    return response(url, { title: 'Sky & Sea', author_name: 'Painter' });
  });
  const discovery = await h.run('browse');
  const preview = discovery.result.items[0];
  const { result, sourceId } = await h.run('read', { id });
  assert.equal(result.description, preview.description);
  assert.equal(result.descriptionSource, 'cached-preview');
  assert.equal(result.cover, preview.cover);
  assert.match(result.warnings.join(' '), /sign-in.*preview.*Captions unavailable/);
  assert.equal(result.captions.complete, false);
  assert.deepEqual(h.store.db.prepare('SELECT origin_id FROM event_derivations WHERE derived_id=?')
    .all(sourceId).map(row => row.origin_id), [discovery.sourceId]);
});

test('forgetting a YouTube description removes the sign-in fallback that reused it and its cached preview', async t => {
  const description = 'Watercolour study\n0:00 Forgotten chapter';
  let signedOut = false;
  const h = await harness(t, async url => {
    if (url === watch) return response(url, signedOut
      ? '<script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script>'
      : player([], { shortDescription: description, channelId: undefined, lengthSeconds: undefined, thumbnail: undefined }));
    assert.equal(new URL(url).pathname, '/oembed');
    return response(url, { title: 'Public metadata', author_name: 'Painter' });
  });
  const first = await h.run('read', { id });
  assert.equal(first.result.descriptionSource, 'watch');
  signedOut = true;
  h.thought.sources.clear();
  const fallback = await h.run('read', { id });
  assert.equal(fallback.result.descriptionSource, 'cached-preview');
  assert.equal(fallback.result.description, description);
  assert.equal(fallback.result.chapters[0].title, 'Forgotten chapter');
  assert.equal((await h.run('history')).items[0].sourceId, fallback.sourceId);
  assert.ok(h.thought.sources.has(first.sourceId));
  assert.ok(h.store.event(fallback.sourceId));
  assert.equal((await h.manager.reload('yt_main')).status, 'done');
  h.thought.sources.clear();
  const repeated = await h.run('read', { id });
  assert.equal(repeated.result.description, description);
  assert.ok(h.thought.sources.has(first.sourceId));
  await h.restartAfterLegacyDeletion(first.sourceId);
  assert.equal(h.store.event(fallback.sourceId), undefined);
  assert.equal(h.store.event(repeated.sourceId), undefined);
  assert.equal((await h.run('history')).total, 0);
  assert.equal((h.host.manage('yt_main', 'view', {}, true) as any).total, 0);
  const fresh = await h.run('read', { id });
  assert.equal(fresh.result.descriptionSource, 'unavailable');
  assert.doesNotMatch(JSON.stringify(fresh), /Watercolour study|Forgotten chapter/);
});

test('YouTube keeps legacy bookmarks without exposing an untraceable cached description', async t => {
  const h = await harness(t, async url => response(url, url === watch ? 'Sign in' : { title: 'Public title' }));
  const old = { id, url: watch, title: 'Public title', channel: 'Artist', description: 'Orphaned preview' };
  const event = h.store.receive({
    kind: 'app:yt_main:read', key: 'legacy-fallback', at: Date.now(), text: JSON.stringify(old),
    payload: { result: { ...old, descriptionSource: 'cached-preview' } },
  }, true)!;
  h.store.setSetting('app:yt_main:history', [
    { ...old, sourceId: event.id, discoveredAt: event.at, saved: true, note: 'Legacy note' },
    { ...old, id: 'untraceable', discoveredAt: event.at, saved: true },
  ]);
  assert.equal((await h.manager.reload('yt_main')).status, 'done');
  const history = await h.run('history', { savedOnly: true });
  assert.equal(history.total, 1);
  assert.equal(history.items[0].title, old.title);
  assert.doesNotMatch(JSON.stringify(history), /Orphaned preview|Legacy note/);
  assert.equal((await h.run('read', { id })).result.descriptionSource, 'unavailable');
});

test('yt-dlp is lazy, shell-free and refreshes signed HTTPS googlevideo.com URLs for the host cutter', async t => {
  const h = await harness(t, async url => response(url, player([])), { settings: { enableYtDlp: true } });
  let count = 0;
  const stream = 'https://rr1---sn-a5mekn7k.googlevideo.com/videoplayback?signature=temporary';
  let output = stream;
  let missing = false;
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: childProcess.ExecFileOptions, done: Function) => {
    count++;
    assert.equal(file, 'yt-dlp');
    assert.deepEqual(args, ['--no-playlist', '--no-warnings', '-f', 'best[ext=mp4][height<=360]/18/best[height<=480]', '-g', '--', watch]);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 20000);
    assert.ok(options.signal instanceof AbortSignal);
    if (missing) done(Object.assign(new Error('missing'), { code: 'ENOENT' }), '');
    else done(null, output + '\n');
  });
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const reading = await h.run('read', { input: `https://youtu.be/${id}?si=abc` });
  const { source } = h.runtime.resolveEventMedia({ id: reading.sourceId, index: 0 });
  assert.equal(count, 0);
  const watched = await watchEventMedia(h.cfg.limits, source, {
    from: 100,
    cut: async (location, from, seconds) => {
      assert.equal(location.url, stream);
      assert.equal(from, 100);
      assert.equal(seconds, 300);
      return { data: Buffer.from('video bytes'), seconds: 10 };
    },
  });
  assert.deepEqual(watched.part, { from: 100, to: 110, of: 520 });
  output = stream + '2';
  assert.equal((await source.locate!()).url, output);
  assert.equal(count, 2);
  assert.doesNotMatch(JSON.stringify(h.store.event(reading.sourceId)), /temporary|googlevideo/);
  for (output of [
    'https://googlevideo.com/bare', 'http://video.googlevideo.com/plain', 'https://video.googlevideo.com.evil.example/bad',
    'https://evilgooglevideo.com/bad', 'https://user@video.googlevideo.com/bad', 'https://video.googlevideo.com:8443/bad',
    'https://127.0.0.1/something', stream + '\n' + stream, 'file:///wrong', '',
  ]) await assert.rejects(source.locate!(), /googlevideo/);
  missing = true;
  await assert.rejects(source.locate!(), /yt-dlp.*PATH/);
  const beforeCancel = count;
  await assert.rejects(source.locate!(AbortSignal.abort(new Error('Cancelled'))), /Cancelled/);
  assert.equal(count, beforeCancel);
});

test('YouTube local bookmarks, cards, canonical capability shares and observe-only policies are isolated from navigation', async t => {
  const h = await harness(t, async url => response(url, url === watch ? player([]) : feed), { chat: true });
  await h.run('browse');
  const read = await h.run('read', { id });
  const saved = await h.run('keep', { id, saved: true, note: 'Evening sketch' });
  assert.equal(saved.saved, true);
  const result = await h.run('history', { savedOnly: true, query: 'SKETCH' });
  assert.equal(result.items[0].sourceId, read.sourceId);
  const view = h.host.manage('yt_main', 'view', { query: 'is:saved Evening' }, true) as any;
  assert.equal(view.total, 1);
  assert.equal(view.items[0].mediaRef, cover);
  assert.equal(view.items[0].url, watch);
  assert.deepEqual(h.host.manage('yt_main', 'view', { query: 'Evening', savedOnly: true }, true), view);
  const conversation = 'local:default:private:main';
  const sent = await h.run('share', { input: `https://youtu.be/${id}?t=300`, conversation });
  assert.equal(sent.outcome, 'success');
  assert.equal(sent.url, watch);
  const action = h.store.actionById(sent.actionId)!;
  assert.equal(action.kind, 'app:yt_main:share');
  assert.equal(action.conversation, conversation);
  const received = h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any;
  assert.equal(received.items[0].title, watch);
  assert.equal(sent.message_id, received.items[0].id);
  await assert.rejects(h.run('share', { id, conversation: 'local:default:private:silent' }), /observe-only/);
  assert.equal((h.host.manage('local_main', 'view', { roomId: 'silent' }, true) as any).total, 0);
  assert.equal((await h.run('keep', { id, saved: false })).note, 'Evening sketch');
  await h.run('keep', { id, saved: false, note: '  ' });
  assert.doesNotMatch(JSON.stringify(h.store.setting('app:yt_main:history')), /Evening sketch|noteSourceIds/);
  assert.equal((await h.run('history', { savedOnly: true })).total, 0);
  assert.ok(action.sources.includes(read.sourceId));
});

test('YouTube startup clears a legacy note with a deleted source and keeps the bookmarked replacement video across reload', async t => {
  const original = 'Words exclusive to the original video';
  const replacement = { title: 'New video title', shortDescription: 'Revised description' };
  let details = { title: 'Original video title', shortDescription: original };
  const h = await harness(t, async url => response(url, player([], details)));
  const first = await h.run('read', { id });
  await h.run('keep', { id, saved: true, note: first.result.description });
  h.thought.sources.clear();
  details = replacement;
  const fresh = await h.run('read', { id, restart: true });
  assert.equal(fresh.result.description, replacement.shortDescription);
  const [before] = (await h.run('history', { query: original })).items;
  assert.equal(before.note, original);
  assert.equal(before.noteSourceIds, undefined);

  await h.restartAfterLegacyDeletion(first.sourceId);
  assert.doesNotMatch(JSON.stringify(h.store.setting('app:yt_main:history')), /Words exclusive|noteSourceIds/);
  assert.equal((await h.manager.reload('yt_main')).status, 'done');
  assert.equal((await h.run('history', { query: original })).total, 0);
  const [saved] = (await h.run('history', { savedOnly: true })).items;
  assert.equal(saved.saved, true);
  assert.equal(saved.note, undefined);
  assert.equal(saved.sourceId, fresh.sourceId);
  assert.equal(saved.title, replacement.title);
  assert.equal(saved.description, replacement.shortDescription);
  const view = h.host.manage('yt_main', 'view', { savedOnly: true }, true) as any;
  assert.equal(view.items[0].title, replacement.title);
  assert.doesNotMatch(view.items[0].meta, /Words exclusive/);
  assert.deepEqual(h.store.event(fresh.sourceId)?.payload.result, fresh.result);
});

test('a YouTube note keeps its original discovery across another browse and an independent watch page', async t => {
  const preview = `<feed><entry><yt:videoId>${id}</yt:videoId><title>Early preview</title></entry></feed>`;
  const h = await harness(t, async url => response(url, url === feedUrl ? preview : player([])));
  const first = await h.run('browse');
  await h.run('keep', { id, saved: true, note: first.result.items[0].title });
  const second = await h.run('browse');
  h.thought.sources.clear();
  const fresh = await h.run('read', { id });
  const view = () => h.host.manage('yt_main', 'view', { savedOnly: true }, true) as any;
  assert.notEqual(first.sourceId, second.sourceId);
  assert.deepEqual(h.store.setting<{ noteSourceIds: string[] }[]>('app:yt_main:history')[0]!.noteSourceIds, [first.sourceId]);
  assert.ok(h.store.event(fresh.sourceId));
  assert.equal(view().total, 1);
  assert.match(view().items[0].meta, /Early preview/);
  await h.restartAfterLegacyDeletion(first.sourceId);
  assert.equal(view().items[0].title, videoTitle);
  assert.doesNotMatch(view().items[0].meta, /Early preview/);
});

test('forgetting a YouTube read redacts a later share from history and removes its local chat copy', async t => {
  const h = await harness(t, async url => response(url, player([])), { chat: true });
  const read = await h.run('read', { url: watch });
  const now = Date.now();
  for (let i = 1; i <= 35; i++) {
    h.store.receive({ key: 'other-' + i, kind: 'other', at: now + i, text: 'Unrelated', payload: {} }, true);
  }
  h.thought.sources = new Set(h.store.recent(30).map(event => event.id));
  assert.ok(!h.thought.sources.has(read.sourceId));
  const [entry] = (await h.run('history')).items;
  assert.equal(entry.sourceId, read.sourceId);
  const sent = await h.run('share', { id: entry.id, conversation: 'local:default:private:main' });
  const action = h.store.actionById(sent.actionId)!;
  const list = async () => (await h.run('local_main__list_messages', { room_id: 'main' })).result;
  const view = () => h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any;
  assert.equal(action.status, 'success');
  assert.ok(h.thought.sources.has(read.sourceId));
  assert.equal(h.store.event(sent.sourceId)?.kind, 'app:yt_main:share');
  assert.equal((await list()).messages[0].text, watch);
  assert.equal(view().items[0].title, watch);
  await h.restartAfterLegacyDeletion(read.sourceId);
  assert.equal((await h.run('history')).total, 0);
  assert.deepEqual((await list()).messages, []);
  assert.deepEqual(view().items, []);
  assert.deepEqual(h.store.setting('app:local_main:messages', []), []);
  assert.ok(action.sources.includes(read.sourceId));
  assert.equal(h.store.event(sent.sourceId), undefined);
  assert.deepEqual(h.store.actionById(action.id), { ...action, args: {}, result: { redacted: true }, sources: [] });
});

test('local chat drops a YouTube link if its send receipt is removed before the first chat read', async t => {
  const h = await harness(t, async url => response(url, feed), { chat: true });
  const discovery = await h.run('browse');
  h.thought.sources.clear();
  const sent = await h.run('share', { id, conversation: 'local:default:private:main' });
  assert.deepEqual(h.store.actionById(sent.actionId)?.sources, [discovery.sourceId]);
  assert.equal(h.store.setting('app:local_main:messages', []).length, 1);
  h.store.db.prepare('DELETE FROM actions WHERE id=?').run(sent.actionId);
  assert.deepEqual((h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any).items, []);
  assert.deepEqual((await h.run('local_main__list_messages')).result.messages, []);
  assert.deepEqual(h.store.setting('app:local_main:messages', []), []);
  h.store.retain(90);
  assert.equal(h.store.db.prepare('SELECT 1 FROM sources WHERE owner_id=?').get(sent.actionId), undefined);
});

test('YouTube quota stops repeated requests after 429, including fallback requests', async t => {
  let calls = 0;
  const h = await harness(t, async () => { calls++; throw new Error('HTTP 429'); });
  await assert.rejects(h.run('read', { id }), /429.*cooldown/);
  await assert.rejects(h.run('browse'), /cooldown/);
  assert.equal(calls, 1);
  assert.equal(h.thought.sources.size, 0);
});


test('YouTube uses the instance override for both API paths and never falls through to another key', async t => {
  const lookedUp: string[] = [], requests: string[] = [];
  let disabled = false;
  const h = await harness(t, async (url, opts) => {
    if (url === watch) {
      assert.equal(opts.headers, undefined);
      return response(url, player([]));
    }
    requests.push(new URL(url).pathname);
    assert.equal(opts.headers?.['X-Goog-Api-Key'], 'fixture-instance');
    return response(url, { items: [] });
  }, {
    tokenEnv: 'YT_INSTANCE',
    settings: { apiKeyEnv: 'YT_FALLBACK' },
    credential: name => {
      lookedUp.push(name);
      return name === 'YT_INSTANCE' ? (disabled ? undefined : 'fixture-instance') : 'unrelated';
    },
  });
  await h.run('browse', { query: 'demo' });
  await h.run('read', { id });
  assert.deepEqual(requests, ['/youtube/v3/search', '/youtube/v3/commentThreads']);
  disabled = true;
  await assert.rejects(h.run('browse', { query: 'again' }), /YT_INSTANCE/);
  assert.deepEqual(lookedUp, ['YT_INSTANCE', 'YT_INSTANCE', 'YT_INSTANCE']);
  assert.equal(requests.length, 2);
});

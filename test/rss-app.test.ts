import { legacyV04 } from './legacy-v04/store.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dns from 'node:dns/promises';
import http from 'node:http';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { validateSettings } from '../src/app-manifest.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { publicFetch } from '../src/web.js';
import { LifeReader } from '../src/webui/reader.js';
import { installPackagedApp, makeAppTestConfig } from './packaged-apps.js';

const origin = 'https://feed.example';
const blog = { id: 'blog', title: 'Engineering', url: origin + '/feeds/rss', tag: 'science' };
const atom = { id: 'atom', url: origin + '/feeds/atom', tag: 'science' };
const json = { id: 'news', url: origin + '/feeds/news', tag: 'news' };
const response = (url: string, raw: string, type = 'application/xml') => ({ data: Buffer.from(raw), url, type });
const rss = (contents: string) => `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>${contents}</channel></rss>`;
const article = (body: string, title = 'One') =>
  rss(`<item><title>${title}</title><link>../one</link><content:encoded><![CDATA[${body}]]></content:encoded></item>`);

async function harness(t: TestContext, fetchUrl: typeof publicFetch, settings: Record<string, unknown> = {}, chat = false) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-rss-'));
  const appsDirectory = join(dir, 'apps');
  const store = new Store(join(dir, 'life.sqlite'));
  const host = new AppHost();
  const cfg = makeAppTestConfig({
    appsDirectory, appsDataDirectory: join(dir, 'data'),
    apps: {
      rss_main: { app: 'rss', enabled: true, settings: { feeds: [blog], requestGapMs: 200, ...settings } },
      ...(chat ? { local_main: { app: 'local-chat', enabled: true, accountId: 'default' } } : {}),
    },
  });
  cfg.policies.conversations['local:default:private:silent'] = { mode: 'observe-only' };
  await installPackagedApp(appsDirectory, 'rss');
  if (chat) await installPackagedApp(appsDirectory, 'local-chat');
  const registry = new AppRegistry({ appsDirectory });
  const manager = new AppManager({ config: cfg, registry, host, store, fetchUrl });
  t.after(async () => {
    await manager.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await manager.start();
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
  const tools = host.bind(runtime);
  async function run(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
    const tool = tools([]).find(tool => tool.name === (name.includes('__') ? name : `rss_main__${name}`));
    assert.ok(tool, JSON.stringify(manager.status().apps));
    const result = await tool.execute('test', args, signal);
    return JSON.parse((result.content[0] as { text: string }).text);
  }
  return { run, registry, manager, store, host, runtime, thought };
}

function fastClock(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now += 300);
  return (ms: number) => { now += ms; };
}

test('RSS bundle exposes static SDK v3 settings, review tools and optional free-time activity', async t => {
  const h = await harness(t, async () => assert.fail('no network during setup or review'), { feeds: [] });
  const { manifest, catalog } = h.registry.get('rss')!;
  assert.equal(manifest.apiVersion, 3);
  assert.equal(manifest.defaultInstancePrefix, 'rss');
  assert.deepEqual(manifest.requires, ['messaging.sendLink']);
  assert.deepEqual(manifest.traits, { multiInstance: true, essential: false, reload: 'hot' });
  assert.equal(manifest.views?.[0]?.layout, 'cards');
  assert.equal(manifest.views?.[0]?.manageCommand, 'view');
  assert.equal(catalog?.source?.license, 'MIT');
  assert.deepEqual(catalog?.actions.map(op => [op.name, op.readOnly]), [
    ['feeds', true], ['browse', true], ['read', true], ['history', true], ['keep', false], ['share', false],
  ]);
  assert.equal(h.host.operationAllowed('rss_main', 'share'), false);
  assert.deepEqual(h.host.get('rss_main')?.reviewTools(), ['rss_main__feeds', 'rss_main__history']);
  assert.deepEqual(h.host.activities(), []);
  assert.deepEqual(await h.run('feeds'), { feeds: [] });
  await assert.rejects(h.run('browse'), /settings.feeds/);
  const valid = (settings: Record<string, unknown>) => validateSettings(manifest.configSchema!, { ...manifest.defaults, ...settings }).valid;
  assert.equal(valid({ feeds: [{ ...blog, url: 'https://feed.example/posts?limit=20' }] }), true);
  for (const settings of [
    { feeds: Array.from({ length: 51 }, (_, i) => ({ ...blog, id: String(i) })) },
    { feeds: [{ ...blog, id: 'a/b' }] }, { feeds: [blog, blog] }, { feeds: [{ ...blog, url: 'file:///etc/hosts' }] },
    { feeds: [{ ...blog, url: 'https://user:password@example.org/feed' }] }, { maxFeedBytes: 65_535 },
    { maxArticleBytes: 10_000_001 }, { requestsPerDay: 0 }, { requestGapMs: 199 }, { cooldownMs: 59_999 },
  ]) assert.equal(valid(settings), false);
  const duplicate = await harness(t, publicFetch, { feeds: [blog, { ...blog, url: atom.url }] });
  assert.match(duplicate.manager.status().apps[0]!.error ?? '', /unique/);
});

test('RSS, Atom and JSON Feed show previews separately from content, filter feed/tag/query and resolve relative links', async t => {
  fastClock(t);
  const calls: string[] = [];
  const h = await harness(t, async (url, options) => {
    calls.push(url);
    assert.equal(options.timeoutMs, 15000);
    assert.equal(options.maxBytes, 2_000_000);
    assert.ok(options.signal);
    if (url === blog.url) return response(url, rss(`
      <!-- hidden -->
      <item><guid isPermaLink="false">fixed-1</guid><title>Stars &amp; &#x1F319; &#65;</title>
       <link>../one?a=b&amp;c=d</link><dc:creator><![CDATA[Explorer & Co]]></dc:creator>
       <pubDate>Sat, 01 Feb 2025 10:00:00 GMT</pubDate>
       <enclosure type="audio/mpeg" url="/pod.mp3"/><media:thumbnail url="//cdn.example/cover.jpg"/>
       <description>Preview</description><content:encoded><![CDATA[
       <article><script>if (x < 2) {bad()}</script><p>Inside &amp; &#x4E16;&#30028;</p>
       <img src="relative.jpg"><img src="relative.jpg"><img src="data:image/jpeg,1">
       <img src="http://127.0.0.1/intra"><footer>ad</footer></article>]]></content:encoded>
      </item>`));
    if (url === atom.url) return response(url, `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
       <id>tag:example:1</id><link rel="self" href="/api"/><link rel="alternate" href="../atom-article"/>
       <title>Atom entry</title><author><name>Jane</name></author><updated>2025-01-01T12:34:00Z</updated>
       <summary>Summary here</summary><content type="xhtml"><div><p>Full text</p><img src="art.jpg"/></div></content>
      </entry></feed>`);
    assert.equal(url, json.url);
    return response(url, JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1', items: [{
        id: 'entry-id', url: '/json', title: 'JSON entry', authors: [{ name: 'Ren' }, { name: 'Ken' }],
        content_html: '<p>Article HTML</p><img src="/inside.png">', summary: 'Breaking news',
        date_published: '2024-01-01T00:00:00Z', image: 'image.png',
      }],
    }), 'application/feed+json');
  }, { feeds: [blog, atom, json] });
  assert.ok(h.host.activities().some(activity => activity.tools.includes('rss_main__browse')));
  const discovery = await h.run('browse');
  assert.deepEqual(calls, [blog.url, atom.url, json.url]);
  assert.equal(h.store.event(discovery.sourceId)?.kind, 'app:rss_main:discovery');
  assert.match(discovery.result.perception, /previews/i);
  assert.doesNotMatch(JSON.stringify(discovery), /Inside|Full text|Article HTML|bad\(\)/);
  assert.equal(discovery.result.items.length, 3);
  const [first, second, third] = discovery.result.items;
  assert.equal(first.title, 'Stars & 🌙 A');
  assert.equal(first.author, 'Explorer & Co');
  assert.equal(first.enclosure, origin + '/pod.mp3');
  assert.equal(first.cover, 'https://cdn.example/cover.jpg');
  assert.equal(first.url, origin + '/one?a=b&c=d');
  assert.equal(second.url, origin + '/atom-article');
  assert.equal(second.author, 'Jane');
  assert.equal(third.author, 'Ren, Ken');
  assert.equal(third.cover, origin + '/feeds/image.png');
  assert.equal((await h.run('history')).items.some((i: any) => i.readAt || i.sourceId || i.body), false);
  const read = await h.run('read', { id: first.id });
  assert.equal(h.store.event(read.sourceId)?.kind, 'app:rss_main:read');
  assert.ok(h.thought.sources.has(read.sourceId));
  assert.equal(read.result.text, 'Inside & 世界');
  assert.deepEqual(read.result.images, [origin + '/feeds/relative.jpg', first.cover]);
  assert.equal(h.runtime.resolveEventImage({ id: read.sourceId, url: first.cover }).url, first.cover);
  assert.throws(() => h.runtime.resolveEventImage({ id: read.sourceId, url: 'https://example.org/no' }), /does not appear/);
  assert.equal((await h.run('read', { input: second.id })).result.text, 'Full text');
  assert.equal((await h.run('read', { url: third.url })).result.text, 'Article HTML');
  assert.equal(calls.length, 3, 'short explicit content is already complete');
  assert.equal((await h.run('browse', { tag: 'science', query: 'JANE' })).result.items.length, 1);
  assert.equal((await h.run('browse', { feed_id: 'news' })).result.items[0].id, third.id);
  assert.deepEqual(calls.slice(3), [blog.url, atom.url, json.url]);
  assert.ok((await h.run('feeds')).feeds.every((feed: any) => feed.lastFetchedAt && !feed.error));
  assert.equal((await h.run('history', { query: 'Explorer' })).items[0].sourceId, read.sourceId);
});

test('JSON Feed 1.0 preserves plain text, drops unsafe links and limits discovery to 50 items', async t => {
  const h = await harness(t, async url => response(url, JSON.stringify({
    version: 'https://jsonfeed.org/version/1',
    items: Array.from({ length: 54 }, (_, i) => ({
      id: String(i), title: `Post ${i}`, content_text: `Use a < b for ${i}`, author: { name: 'Writer' },
      url: i % 2 ? 'javascript:bad()' : 'data:text/plain,secret', image: 'http://169.254.169.254/image',
    })),
  })));
  const { items } = (await h.run('browse')).result;
  assert.equal(items.length, 50);
  assert.doesNotMatch(JSON.stringify(items), /javascript:|data:|169\.254/);
  assert.equal(items[0].author, 'Writer');
  assert.equal((await h.run('read', { id: items[0].id })).result.text, 'Use a < b for 0');
});

test('invalid XML, expansion declarations and excessive XML/JSON nesting fail without creating experiences', async t => {
  fastClock(t);
  const invalid = [
    rss('<item><title>Broken</item>'), '<rss><channel>', '<rss><channel/><!----></rss><feed/>',
    '<!DOCTYPE rss [<!ENTITY bomb "stuff">]><rss><channel/></rss>',
    rss('<x>'.repeat(55) + '</x>'.repeat(55)), '{"x":' + '['.repeat(90) + ']'.repeat(90) + '}',
  ];
  const h = await harness(t, async url => response(url, invalid.shift()!));
  while (invalid.length) {
    await assert.rejects(h.run('browse'), /XML|nesting|DOCTYPE/i);
    assert.match((await h.run('feeds')).feeds[0].error, /XML|nesting|DOCTYPE/i);
  }
  assert.equal(h.thought.sources.size, 0);
  assert.equal((await h.run('history')).total, 0);
});

test('short summaries open the article, preserve Unicode across pages and reload, and expose at most 12 public images', async t => {
  fastClock(t);
  const long = 'x'.repeat(8999) + '🌍' + '続き'.repeat(5300);
  const calls: string[] = [];
  const h = await harness(t, async (url, options) => {
    calls.push(url);
    if (url === blog.url) return response(url, rss('<item><guid>https://blog.example/story</guid><title>Story</title><description>Short</description></item>'));
    assert.equal(url, 'https://blog.example/story');
    assert.equal(options.maxBytes, 123456);
    return response('https://blog.example/posts/story', `<!DOCTYPE html><html><head><title>Document</title><style>omit me</style></head>
      <body>body<main>main<article><nav>links</nav><p>${long}</p><script>omit</script>
      <img src='javascript:alert(1)'><img src='/same.jpg'><img src='/same.jpg'>
      ${Array.from({ length: 15 }, (_, i) => `<img src="${i}.jpg">`).join('')}
      <footer>footer</footer></article>after</main>end</body></html>`, 'text/html');
  }, { maxArticleBytes: 123456 });
  const id = (await h.run('browse')).result.items[0].id;
  const first = (await h.run('read', { id })).result;
  assert.equal(first.contentSource, 'page');
  assert.equal(first.images.length, 12);
  assert.equal(first.images[1], 'https://blog.example/posts/0.jpg');
  assert.equal(first.nextOffset, 8999);
  assert.equal(first.complete, false);
  assert.equal(first.text.length, 8999);
  assert.equal((await h.run('browse')).result.items[0].id, id);
  assert.equal((await h.manager.reload('rss_main')).status, 'done');
  const second = (await h.run('read', { id })).result;
  assert.equal(second.offset, first.nextOffset);
  const third = (await h.run('read', { input: 'https://blog.example/story' })).result;
  assert.equal(third.offset, second.nextOffset);
  assert.equal(third.nextOffset, null);
  assert.equal(third.complete, true);
  assert.equal(first.text + second.text + third.text, long);
  assert.equal((await h.run('read', { id, offset: 8999 })).result.text, second.text);
  assert.deepEqual(calls, [blog.url, 'https://blog.example/story', blog.url]);
  assert.equal((await h.run('read', { id, restart: true })).result.text, first.text);
});

test('rediscovery keeps bookmarks and starts an independent page history for changed feed text', async t => {
  fastClock(t);
  let text = 'A'.repeat(10000);
  const h = await harness(t, async url => response(url, article(text)));
  const id = (await h.run('browse')).result.items[0].id;
  await h.run('keep', { id, saved: true });
  const first = await h.run('read', { id });
  assert.equal(first.result.nextOffset, 9000);
  await h.run('browse');
  const last = await h.run('read', { id });
  assert.equal(last.result.offset, 9000);
  text = 'Revised text';
  await h.run('browse');
  const revised = await h.run('read', { id });
  assert.equal(revised.result.text, text);
  legacyV04(h.store).forget(first.sourceId);
  assert.equal(h.store.event(last.sourceId), undefined);
  assert.ok(h.store.event(revised.sourceId));
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();
  assert.equal((await h.run('history', { savedOnly: true })).items[0].id, id);
});

test('RSS retains separate limits for ordinary history and local bookmarks, with stable navigation across reload', async t => {
  fastClock(t);
  let batch = 0;
  const h = await harness(t, async url => response(url, JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    items: Array.from({ length: 50 }, (_, i) => ({
      id: `${batch}-${i}`, title: `Issue ${batch}-${i}`, content_text: 'Full body',
    })),
  })));
  for (; batch < 7; batch++) {
    const { items } = (await h.run('browse')).result;
    const save = batch < 2 ? items : batch === 2 ? items.slice(0, 1) : [];
    for (const item of save) await h.run('keep', { id: item.id, saved: true });
  }
  assert.equal((await h.manager.reload('rss_main')).status, 'done');
  const saved = await h.run('history', { savedOnly: true });
  assert.equal(saved.total, 100);
  assert.equal(saved.items[0].title, 'Issue 2-0');
  const all = await h.run('history');
  assert.equal(all.total, 300);
  assert.ok(all.nextOffset > 0);
  const next = await h.run('history', { offset: all.nextOffset });
  assert.equal(new Set([...all.items, ...next.items].map(item => item.id)).size, all.items.length + next.items.length);
  assert.equal((await h.run('history', { savedOnly: true, query: 'Issue 0-0' })).total, 0);
  assert.equal((await h.run('history', { query: 'Issue 2-' })).total, 1);
});

for (const forget of ['discovery', 'first article']) {
  test(`RSS forgetting the ${forget} follows cached feed text only downstream`, async t => {
    const requests: string[] = [];
    const h = await harness(t, async url => {
      requests.push(url);
      return response(url, rss(`
        <item><title>First article</title><link>/a</link><content:encoded>${'a'.repeat(10000)}</content:encoded></item>
        <item><title>Second article</title><link>/b</link><content:encoded>Second body</content:encoded></item>`));
    });
    const discovery = await h.run('browse');
    const [a, b] = discovery.result.items;
    const first = await h.run('read', { id: a.id });
    const next = await h.run('read', { id: a.id });
    const other = await h.run('read', { id: b.id });
    assert.equal(next.result.offset, 9000);
    assert.deepEqual(requests, [blog.url]);
    const remember = (page: typeof first) => h.store.writeMemory({
      kind: 'experience', title: page.result.title, content: page.result.text.slice(0, 20),
      importance: 5, sources: [page.sourceId],
    }, false);
    const memoryA = remember(first), memoryB = remember(other);
    const entireFeed = forget === 'discovery';
    legacyV04(h.store).forget(entireFeed ? discovery.sourceId : first.sourceId);
    assert.equal(h.store.event(first.sourceId)?.id, undefined);
    assert.equal(h.store.event(next.sourceId)?.id, undefined);
    assert.equal(h.store.memory(memoryA.id), undefined);
    assert.equal(h.store.event(discovery.sourceId)?.id, entireFeed ? undefined : discovery.sourceId);
    assert.equal(h.store.event(other.sourceId)?.id, entireFeed ? undefined : other.sourceId);
    assert.equal(h.store.memory(memoryB.id)?.id, entireFeed ? undefined : memoryB.id);
    h.thought.generation = h.store.settings().generation;
    h.thought.sources.clear();
    assert.deepEqual((await h.run('history')).items.map((item: any) => item.id), entireFeed ? [] : [b.id]);
    await assert.rejects(h.run('read', { id: a.id }), /known article ID/);
  });
}

test('forgetting an RSS discovery removes a fallback summary but keeps an independently fetched page', async t => {
  fastClock(t);
  const h = await harness(t, async url => {
    if (url === blog.url) return response(url, rss(`
      <item><title>Summary</title><link>/offline</link><description>Only a summary</description></item>
      <item><title>Page</title><link>/page</link><description>Short preview</description></item>`));
    if (url === origin + '/offline') throw new Error('Offline');
    return response(url, 'Fresh article'.padEnd(9000, '.') + 'Last page', 'text/plain');
  }, {}, true);
  const discovery = await h.run('browse');
  const [a, b] = discovery.result.items;
  await h.run('keep', { id: b.id, saved: true, note: b.summary });
  const summary = await h.run('read', { id: a.id });
  const page = await h.run('read', { id: b.id });
  assert.equal(summary.result.contentSource, 'summary');
  assert.equal(page.result.contentSource, 'page');
  assert.equal((await h.run('history', { savedOnly: true })).items[0].note, b.summary);
  h.thought.sources.clear();
  const sent = await h.run('share', { id: a.id, conversation: 'local:default:private:main' });
  legacyV04(h.store).forget(discovery.sourceId);
  assert.equal(h.store.event(summary.sourceId), undefined);
  assert.equal(h.store.event(sent.sourceId), undefined);
  assert.equal((h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any).total, 0);
  assert.ok(h.store.event(page.sourceId));
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();
  const history = await h.run('history');
  assert.equal(history.total, 1);
  assert.equal(history.items[0].sourceId, page.sourceId);
  assert.equal(history.items[0].discoveryId, undefined);
  assert.equal(history.items[0].saved, true);
  assert.equal(history.items[0].note, undefined);
  assert.equal((await h.run('read', { id: b.id })).result.text, 'Last page');
});

test('independent RSS pages and shares stay free of feed metadata after forgetting and rediscovery', async t => {
  fastClock(t);
  let preview = 'Feed-only summary';
  const h = await harness(t, async url => {
    if (url === blog.url) return response(url, rss(`
      <item><guid isPermaLink="false">Feed-only identifier</guid><link>/story</link><title>Feed-only title</title>
        <author>Feed-only author</author><pubDate>Thu, 03 Apr 2025 12:00:00 GMT</pubDate>
        <media:thumbnail url="/Feed-only-cover.jpg"/><enclosure url="/Feed-only-audio.mp3"/>
        <description>${preview}</description></item>
      <item><link>/other</link><title>Feed-only sibling</title><description>Feed-only preview</description>
        <media:thumbnail url="/Feed-only-sibling.jpg"/></item>`));
    if (url === origin + '/other') return response(url, 'Another independent page', 'text/plain');
    assert.equal(url, origin + '/story');
    return response(url, '<title>Web headline</title><article>Web body<img src="/web.jpg"></article>', 'text/html');
  }, {}, true);
  const discovery = await h.run('browse');
  const [story, other] = discovery.result.items;
  assert.equal(story.author, 'Feed-only author');
  assert.equal(story.cover, origin + '/Feed-only-cover.jpg');
  h.thought.sources.clear();
  const page = await h.run('read', { id: story.id });
  const sibling = await h.run('read', { id: other.id });
  h.thought.sources.clear();
  const sent = await h.run('share', { id: story.id, conversation: 'local:default:private:main' });
  legacyV04(h.store).forget(discovery.sourceId);
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();

  const history = await h.run('history');
  const view = h.host.manage('rss_main', 'view', {}, true);
  const chat = h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any;
  const action = h.store.actionById(sent.actionId)!;
  assert.deepEqual(action.sources, [page.sourceId]);
  assert.ok(h.store.event(sent.sourceId));
  assert.deepEqual(h.store.event(page.sourceId)?.payload.result, page.result);
  assert.deepEqual(h.store.event(sibling.sourceId)?.payload.result, sibling.result);
  const feedOnly = /Feed-only|03 Apr 2025/;
  for (const result of [h.store.visibleHistory().events, history, view, chat, action]) {
    assert.doesNotMatch(JSON.stringify(result), feedOnly);
  }
  assert.equal(page.result.title, 'Web headline');
  assert.equal(page.result.text, 'Web body');
  assert.equal(page.result.summary, 'Web body');
  assert.equal(page.result.cover, origin + '/web.jpg');
  assert.deepEqual(page.result.images, [page.result.cover]);
  assert.equal(sibling.result.title, other.url);
  assert.equal(sibling.result.cover, undefined);
  assert.equal(sibling.result.text, 'Another independent page');
  assert.equal(history.total, 2);
  assert.match(JSON.stringify(view), /Web headline/);
  assert.equal(chat.items[0].title, 'Web headline\n' + story.url);
  const reader = new LifeReader(h.store.db.location()!);
  for (const format of ['html', 'markdown'] as const) {
    const chronicle = reader.chronicleDays().map(({ day }) => reader.exportChronicle({ day, anonymize: true, format }).body).join('');
    assert.match(chronicle, /Web headline/);
    assert.doesNotMatch(chronicle, feedOnly);
  }

  preview = 'Feed-only revised summary';
  const rediscovery = await h.run('browse');
  assert.equal(rediscovery.result.items[0].summary, preview);
  const refreshed = await h.run('history');
  assert.doesNotMatch(JSON.stringify(refreshed), feedOnly);
  const current = refreshed.items.find((item: any) => item.id === story.id);
  assert.equal(current.sourceId, page.sourceId);
  assert.equal(current.discoveryId, undefined);
  const cached = await h.run('read', { id: story.id, offset: 0 });
  assert.equal(cached.result.title, 'Web headline');
  assert.equal(cached.result.text, 'Web body');
  assert.doesNotMatch(JSON.stringify(cached), feedOnly);
});

for (const refresh of ['summary after eviction', 'full feed text']) {
  test(`RSS rediscovery with ${refresh} preserves the independent page, bookmark and share`, async t => {
    fastClock(t);
    const url = origin + '/story';
    let feed = rss('<item><title>Preview</title><link>/story</link><description>Short</description></item>');
    let pageRequests = 0;
    const h = await harness(t, async input => {
      if (input === blog.url) return response(input, feed);
      if (input === url) {
        pageRequests++;
        return response(input, `<title>Web headline</title><article>${'A'.repeat(9000)}Last page</article>`, 'text/html');
      }
      return response(input, 'B'.repeat(6_000_000), 'text/plain');
    }, { maxArticleBytes: 6_000_000 }, true);
    const forget = (sourceId: string) => {
      legacyV04(h.store).forget(sourceId);
      h.thought.generation = h.store.settings().generation;
      h.thought.sources.clear();
    };
    const discovery = await h.run('browse');
    const { id } = discovery.result.items[0];
    const page = await h.run('read', { id });
    assert.equal(page.result.nextOffset, 9000);
    await h.run('keep', { id, saved: true, note: 'Read the ending' });
    forget(discovery.sourceId);

    if (refresh === 'summary after eviction') {
      // These newer pages fill the entire 12M character cache. Free them before rediscovery.
      const a = await h.run('read', { url: origin + '/large-a' });
      const b = await h.run('read', { url: origin + '/large-b' });
      forget(a.sourceId);
      forget(b.sourceId);
    }
    const field = refresh === 'full feed text' ? 'content:encoded' : 'description';
    feed = rss(`<item><title>FEEDONLY2 title</title><link>/story</link><${field}>FEEDONLY2 text</${field}></item>`);
    const rediscovery = await h.run('browse');
    assert.equal(rediscovery.result.items[0].id, id);
    assert.equal(rediscovery.result.items[0].title, 'FEEDONLY2 title');
    const checkBookmark = async () => {
      const history = await h.run('history', { savedOnly: true });
      const view = h.host.manage('rss_main', 'view', { savedOnly: true }, true) as any;
      assert.doesNotMatch(JSON.stringify([history, view]), /FEEDONLY2/);
      const [saved] = history.items;
      assert.equal(saved.id, id);
      assert.equal(saved.title, 'Web headline');
      assert.equal(saved.contentSource, 'page');
      assert.equal(saved.sourceId, page.sourceId);
      assert.equal(saved.discoveryId, undefined);
      assert.equal(saved.offset, 9000);
      assert.equal(saved.saved, true);
      assert.equal(saved.note, 'Read the ending');
      assert.equal(view.items[0].title, 'Web headline');
      assert.match(view.items[0].meta, /Saved.*Read the ending/);
      assert.ok(h.store.event(page.sourceId));
    };
    await checkBookmark();
    h.thought.sources.clear();
    const sent = await h.run('share', { id, conversation: 'local:default:private:main' });
    assert.deepEqual(h.store.actionById(sent.actionId)?.sources, [page.sourceId]);
    const chat = h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any;
    assert.equal(chat.items[0].title, 'Web headline\n' + url);
    forget(rediscovery.sourceId);
    assert.equal((await h.manager.reload('rss_main')).status, 'done');
    await checkBookmark();
    assert.ok(h.store.event(sent.sourceId));
    const resumed = await h.run('read', { id });
    assert.equal(resumed.result.offset, 9000);
    assert.equal(resumed.result.text, 'Last page');
    assert.equal(pageRequests, refresh === 'summary after eviction' ? 2 : 1);
    forget(page.sourceId);
    assert.equal(h.store.event(resumed.sourceId), undefined);
    assert.equal((await h.run('history', { savedOnly: true })).total, 0);
  });
}

test('RSS does not reuse an evicted page excerpt as a feed summary when the page goes offline', async t => {
  fastClock(t);
  let offline = false;
  const h = await harness(t, async url => {
    if (url === blog.url) return response(url, rss('<item><link>/page</link><description>Short preview</description></item>'));
    if (offline) throw new Error('Offline');
    return response(url, 'Independent page excerpt', 'text/plain');
  });
  const { id } = (await h.run('browse')).result.items[0];
  const read = await h.run('read', { id });
  // The body size limit can evict the text while keeping the navigation entry.
  const [entry] = h.store.setting<Record<string, unknown>[]>('app:rss_main:history');
  h.store.setSetting('app:rss_main:history', [{ ...entry, body: undefined }]);
  offline = true;
  await assert.rejects(h.run('read', { id, restart: true }), /Offline/);
  assert.equal((await h.run('history')).items[0].sourceId, read.sourceId);
});

for (const cited of ['neither', 'first', 'last']) {
  test(`RSS retention after 100 days with a memory citing ${cited} of two pages`, async t => {
    const h = await harness(t, async url => response(url, 'x'.repeat(10000), 'text/plain'));
    const first = await h.run('read', { url: origin + '/retention' });
    const last = await h.run('read', { id: first.result.id });
    assert.equal(last.result.offset, 9000);
    if (cited !== 'neither') h.store.writeMemory({
      kind: 'experience', title: 'Kept reading', content: 'I read two pages', importance: 6,
      sources: [cited === 'first' ? first.sourceId : last.sourceId],
    }, false);
    const kept = cited !== 'neither';
    assert.equal(h.store.retain(90, Date.now() + 100 * 86_400_000), kept ? 0 : 2);
    for (const page of [first, last]) assert.equal(!!h.store.event(page.sourceId), kept);
    assert.equal((await h.run('history')).total, kept ? 1 : 0);
    assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM event_derivations').get()!.n, kept ? 1 : 0);
    assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM sources').get()!.n, kept ? 1 : 0);
  });
}

test('forgetting a middle RSS page invalidates the entire cached body before an offset read', async t => {
  fastClock(t);
  const url = origin + '/long';
  let body = 'a'.repeat(9000) + 'Forgotten middle'.padEnd(9000, 'b') + 'Last page';
  let requests = 0;
  const h = await harness(t, async input => {
    requests++;
    assert.equal(input, url);
    if (!body) throw new Error('Offline');
    return response(input, body, 'text/plain');
  });
  const first = await h.run('read', { url });
  const middle = await h.run('read', { id: first.result.id, offset: first.result.nextOffset });
  assert.match(middle.result.text, /^Forgotten middle/);
  const last = await h.run('read', { url, offset: middle.result.nextOffset });
  assert.equal(last.result.text, 'Last page');
  assert.equal(requests, 1);
  assert.equal((await h.manager.reload('rss_main')).status, 'done');
  legacyV04(h.store).forget(middle.sourceId);
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();
  body = '';
  await assert.rejects(h.run('read', { url, offset: middle.result.offset }), /Offline/);
  assert.equal(requests, 2);
  assert.equal((await h.run('history')).total, 0);
  assert.equal((h.host.manage('rss_main', 'view', {}, true) as any).total, 0);
  body = 'Fresh copy';
  const fresh = await h.run('read', { url });
  assert.equal(fresh.result.text, body);
  assert.equal(fresh.result.offset, 0);
  assert.equal(requests, 3);
});

test('forgetting the first RSS page removes later events, their title, navigation and bookmarks', async t => {
  const h = await harness(t, async url => response(url,
    '<title>Forgotten headline</title><main>' + 'x'.repeat(19000) + '<img src="hero.jpg"></main>', 'text/html'));
  const first = await h.run('read', { url: origin + '/page' });
  const { id } = first.result;
  await h.run('keep', { id, saved: true });
  const second = await h.run('read', { id });
  const third = await h.run('read', { id });
  assert.deepEqual([first.result.offset, second.result.offset, third.result.offset], [0, 9000, 18000]);
  for (const page of [second, third]) assert.match(h.store.event(page.sourceId)!.text, /Forgotten headline/);
  assert.equal((await h.run('history')).items[0].cover, origin + '/hero.jpg');
  legacyV04(h.store).forget(first.sourceId);
  for (const page of [second, third]) assert.equal(h.store.event(page.sourceId), undefined);
  assert.doesNotMatch(JSON.stringify(h.store.visibleHistory().events), /Forgotten headline/);
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();
  assert.equal((await h.run('history')).total, 0);
  await assert.rejects(h.run('read', { id }), /known article ID/);
});

test('RSS checks intermediate pages even when the running app received no forget notification', async t => {
  const h = await harness(t, async url => response(url, article('x'.repeat(19000))));
  const { id } = (await h.run('browse')).result.items[0];
  const first = await h.run('read', { id });
  const middle = await h.run('read', { id });
  const last = await h.run('read', { id });
  // Simulate an incomplete history with both ends still present, independently of the host cascade.
  h.store.db.prepare('DELETE FROM events WHERE id=?').run(middle.sourceId);
  assert.ok(h.store.event(first.sourceId) && h.store.event(last.sourceId));
  assert.equal((h.host.manage('rss_main', 'view', {}, true) as any).total, 0);
  assert.equal((await h.run('history')).total, 0);
  await assert.rejects(h.run('read', { id, offset: middle.result.offset }), /known article ID/);
});

test('RSS discards untracked legacy pages but accepts new feed content for the same bookmark', async t => {
  fastClock(t);
  let requests = 0;
  const h = await harness(t, async url => {
    requests++;
    if (requests > 2) throw new Error('Offline');
    return response(url, article(requests === 1 ? 'Old' : 'Refetched'));
  });
  const discovery = await h.run('browse');
  const item = discovery.result.items[0];
  const read = await h.run('read', { id: item.id });
  h.store.setSetting('app:rss_main:history', [{
    article: item, body: { text: 'Untracked old pages', images: [] }, contentSource: 'feed', saved: true, note: 'Legacy note',
    discoveredAt: Date.now(), discoveryId: discovery.sourceId, sourceId: read.sourceId, readRevision: 'old', offset: 3,
  }, { article: { ...item, id: 'untraceable' }, saved: true, discoveredAt: Date.now() }]);
  assert.equal((await h.manager.reload('rss_main')).status, 'done');
  assert.equal((await h.run('history')).total, 1);
  assert.equal((await h.run('history', { query: 'Legacy note' })).total, 0);
  assert.equal((await h.run('history', { savedOnly: true })).items[0].offset, undefined);
  await h.run('browse');
  assert.equal((await h.run('read', { id: item.id })).result.text, 'Refetched');
  assert.equal(requests, 2);
});

test('RSS partial results label summary fallback, preserve the feed status and propagate cancellation', async t => {
  fastClock(t);
  const cancel = new AbortController();
  const summary = 'Just a summary ' + 'x'.repeat(340);
  const h = await harness(t, async url => {
    if (url === blog.url) return response(url, rss(`<item><link>/page</link><description>${summary}</description></item>`));
    if (url === atom.url) throw new Error('HTTP 404');
    if (url === origin + '/abort') cancel.abort(new Error('Stopped reading'));
    throw new Error('HTTP 503');
  }, { feeds: [blog, atom] });
  const { items, warnings } = (await h.run('browse')).result;
  assert.match(warnings[0], /atom.*404/);
  const { result } = await h.run('read', { id: items[0].id });
  assert.equal(result.text, summary);
  assert.equal(result.summaryOnly, true);
  assert.equal(result.complete, false);
  assert.match(result.warnings.join(' '), /503.*summary/);
  assert.match((await h.run('feeds')).feeds[1].error, /404/);
  const count = h.thought.sources.size;
  await assert.rejects(h.run('read', { url: origin + '/abort' }, cancel.signal), /Stopped reading/);
  assert.equal(h.thought.sources.size, count);
});

test('RSS uses the real host HTTP guard for private DNS, redirect targets, loops and byte limits', async t => {
  fastClock(t);
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === '/loop') res.writeHead(302, { Location: '/loop' }).end();
    else if (req.url === '/redirect') res.writeHead(302, { Location: 'http://169.254.169.254/metadata' }).end();
    else if (req.url === '/ok') res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Title</title><main>Body</main>');
    else res.end('x'.repeat(65537));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const root = `http://public.example:${addr.port}`;
  const request = http.request;
  // Only the socket transport points to the fixture. publicFetch still validates every DNS answer and redirect.
  t.mock.method(dns, 'lookup', async (name: string) => name === 'public.example'
    ? [{ address: '8.8.8.8', family: 4 }] : [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) =>
    request(url, { ...options, autoSelectFamily: false, lookup: (_name, _wanted, done) => done(null, '127.0.0.1', 4) } as http.RequestOptions, callback));
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const h = await harness(t, publicFetch, { maxArticleBytes: 65536, maxFeedBytes: 65536, feeds: [{ id: 'big', url: root + '/feed' }] });
  for (const url of [
    'http://127.0.0.1', 'http://[::1]', 'http://localhost', 'http://0x7f000001', 'http://169.254.169.254',
    'http://[::ffff:10.0.0.1]', 'http://100.100.100.200', 'http://private.example', 'file:///tmp/private',
  ]) await assert.rejects(h.run('read', { url }), /public|private/i);
  assert.deepEqual(hits, []);
  await assert.rejects(h.run('read', { url: root + '/redirect' }), /private/);
  assert.deepEqual(hits, ['/redirect']);
  await assert.rejects(h.run('read', { url: root + '/loop' }), /four redirects/);
  assert.equal(hits.filter(path => path === '/loop').length, 5);
  await assert.rejects(h.run('read', { url: root + '/large' }), /size limit/);
  await assert.rejects(h.run('browse'), /size limit/);
  assert.equal(h.thought.sources.size, 0);
  const direct = await h.run('read', { url: root + '/ok' });
  assert.equal(direct.result.title, 'Title');
  assert.equal(direct.result.text, 'Body');
});

test('RSS uses the persistent quota for 429 cooldown and daily exhaustion, including across hot reload', async t => {
  const advance = fastClock(t);
  let requests = 0;
  const h = await harness(t, async url => {
    if (++requests === 1) throw new Error('HTTP 429');
    return response(url, article('hello'));
  }, { requestsPerDay: 2, cooldownMs: 60_000 });
  await assert.rejects(h.run('browse'), /429/);
  await h.manager.reload('rss_main');
  await assert.rejects(h.run('browse'), /cooldown/);
  assert.equal(requests, 1);
  advance(61_000);
  const { id } = (await h.run('browse')).result.items[0];
  assert.equal((await h.run('read', { id })).result.text, 'hello');
  await assert.rejects(h.run('browse'), /daily/);
  assert.equal(requests, 2);
  advance(86_400_000);
  await h.run('browse');
  assert.equal(requests, 3);
});

test('RSS request gap is shared across concurrent calls and a cancelled wait makes no request', async t => {
  const gapMs = 300;
  const starts: number[] = [];
  const h = await harness(t, async url => {
    starts.push(Date.now());
    return response(url, article('hi'));
  }, { requestGapMs: gapMs });
  await Promise.all([h.run('browse'), h.run('browse')]);
  const quotaKey = 'app:rss_main:__quota:requests';
  const quota = h.store.setting<{ timestamps: number[] }>(quotaKey);
  assert.equal(starts.length, 2);
  assert.equal(quota?.timestamps.length, 2);
  // Quota timestamps prove the full gap between shared consume() calls without depending on
  // scheduling jitter between the first consume() and its fetch callback on busy CI runners.
  assert.ok(quota.timestamps[1]! - quota.timestamps[0]! >= gapMs);
  assert.ok(starts[1]! >= quota.timestamps[1]!);

  // The second browse can finish after its gap expires. Keep the third call inside
  // that gap even if the runner stalls between consuming quota and starting it.
  t.mock.method(Date, 'now', () => quota.timestamps[1]!);
  const reads = t.mock.method(h.store, 'setting');
  const controller = new AbortController();
  const waiting = h.run('browse', {}, controller.signal);
  controller.abort(new Error('Interrupted'));
  await assert.rejects(waiting, /abort|Interrupted/i);
  assert.ok(reads.mock.calls.some(call => call.arguments[0] === quotaKey), 'the cancelled browse reached the shared quota');
  assert.equal(starts.length, 2);
  assert.deepEqual(h.store.setting(quotaKey), quota);
});

test('RSS local notes, search, cards, capability shares, conversation policy and deletion use real host state', async t => {
  const h = await harness(t, async url => response(url, article('Article content', 'New findings')), {}, true);
  const id = (await h.run('browse')).result.items[0].id;
  const read = await h.run('read', { id });
  await h.run('keep', { id, saved: true, note: 'Ask Lin' });
  const history = await h.run('history', { savedOnly: true, query: 'LIN' });
  assert.equal(history.total, 1);
  assert.equal(history.items[0].sourceId, read.sourceId);
  assert.doesNotMatch(JSON.stringify(history), /"body"/);
  const view = h.host.manage('rss_main', 'view', { savedOnly: true, query: 'Lin' }, true) as any;
  assert.equal(view.total, 1);
  assert.equal(view.items[0].id, id);
  assert.match(view.items[0].meta, /Ask Lin/);
  assert.deepEqual(h.host.manage('rss_main', 'view', { query: 'is:saved Lin' }, true), view);
  assert.equal((await h.run('keep', { id, saved: false })).note, 'Ask Lin');
  assert.equal((await h.run('history', { savedOnly: true })).total, 0);
  const conversation = 'local:default:private:main';
  assert.equal(h.host.chatTarget('rss_main__share', { id, conversation }, true), conversation);
  const sent = await h.run('share', { id, conversation });
  assert.equal(sent.outcome, 'success');
  const action = h.store.actionById(sent.actionId)!;
  assert.equal(action.kind, 'app:rss_main:share');
  assert.equal(action.conversation, conversation);
  const received = h.host.manage('local_main', 'view', { roomId: 'main' }, true) as any;
  assert.equal(received.items[0].id, (action.result as any).message_id);
  assert.equal(sent.message_id, received.items[0].id);
  assert.equal(received.items[0].title, 'New findings\nhttps://feed.example/one');
  assert.doesNotMatch(JSON.stringify(received), /Ask Lin|Article content/);
  await h.run('keep', { id, saved: false, note: '' });
  assert.doesNotMatch(JSON.stringify(h.store.setting('app:rss_main:history')), /Ask Lin|noteSourceIds/);
  await assert.rejects(h.run('share', { id, conversation: 'local:default:private:silent' }), /observe-only/);
  assert.equal((h.host.manage('local_main', 'view', { roomId: 'silent' }, true) as any).total, 0);
  legacyV04(h.store).forget(read.sourceId);
  assert.equal((h.host.manage('rss_main', 'view', {}, true) as any).total, 0);
});

test('forgetting an RSS read clears its note but keeps the bookmarked replacement page across reload', async t => {
  fastClock(t);
  const original = 'Words exclusive to the original page';
  const replacement = 'New article text';
  const pages = [original, replacement];
  const h = await harness(t, async url => response(url, pages.shift()!, 'text/plain'));
  const first = await h.run('read', { url: origin + '/updated' });
  const { id } = first.result;
  await h.run('keep', { id, saved: true, note: first.result.text });
  h.thought.sources.clear();
  const fresh = await h.run('read', { id, restart: true });
  assert.equal(fresh.result.text, replacement);
  const [before] = (await h.run('history', { query: original })).items;
  assert.equal(before.note, original);
  assert.equal(before.noteSourceIds, undefined);

  legacyV04(h.store).forget(first.sourceId);
  assert.doesNotMatch(JSON.stringify(h.store.setting('app:rss_main:history')), /Words exclusive|noteSourceIds/);
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();
  assert.equal((await h.manager.reload('rss_main')).status, 'done');
  assert.equal((await h.run('history', { query: original })).total, 0);
  const [saved] = (await h.run('history', { savedOnly: true })).items;
  assert.equal(saved.saved, true);
  assert.equal(saved.note, undefined);
  assert.equal(saved.sourceId, fresh.sourceId);
  assert.equal(saved.summary, replacement);
  const view = h.host.manage('rss_main', 'view', { savedOnly: true }, true) as any;
  assert.equal(view.items[0].id, id);
  assert.doesNotMatch(view.items[0].meta, /Words exclusive/);
  assert.equal((await h.run('read', { id, offset: 0 })).result.text, replacement);
});

test('RSS checks every note source by full event ID even without a forget notification', async t => {
  fastClock(t);
  let body = 'a'.repeat(9000) + 'Quoted middle'.padEnd(9000, 'b') + 'Last page';
  const h = await harness(t, async url => response(url, body, 'text/plain'));
  const { id } = (await h.run('read', { url: origin + '/revised' })).result;
  const middle = await h.run('read', { id });
  await h.run('read', { id });
  await h.run('keep', { id, saved: true, note: 'Quoted middle' });
  body = 'Independent revision';
  const fresh = await h.run('read', { id, restart: true });
  // Simulate a missing middle event with another event still matching its short reference.
  h.store.db.prepare("UPDATE events SET id=id || '-other' WHERE id=?").run(middle.sourceId);
  assert.equal(h.store.resolve(middle.sourceId), middle.sourceId + '-other');
  const [saved] = (await h.run('history', { savedOnly: true })).items;
  assert.equal(saved.sourceId, fresh.sourceId);
  assert.equal(saved.note, undefined);
  assert.doesNotMatch(JSON.stringify(h.store.setting('app:rss_main:history')), /Quoted middle|noteSourceIds/);
});

test('forgetting an RSS read redacts a later share from history and removes its local chat copy', async t => {
  const url = origin + '/cross-turn';
  const h = await harness(t, async input => response(input, '<title>Unreadable after forget</title><main>Text</main>', 'text/html'), {}, true);
  const read = await h.run('read', { url });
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
  assert.equal(h.store.event(sent.sourceId)?.kind, 'app:rss_main:share');
  assert.equal((await list()).messages[0].text, 'Unreadable after forget\n' + url);
  assert.equal(view().items[0].title, 'Unreadable after forget\n' + url);
  legacyV04(h.store).forget(read.sourceId);
  h.thought.generation = h.store.settings().generation;
  h.thought.sources.clear();
  assert.equal((await h.run('history')).total, 0);
  assert.deepEqual((await list()).messages, []);
  assert.deepEqual(view().items, []);
  assert.deepEqual(h.store.setting('app:local_main:messages', []), []);
  assert.ok(action.sources.includes(read.sourceId));
  assert.equal(h.store.event(sent.sourceId), undefined);
  assert.deepEqual(h.store.actionById(action.id), { ...action, args: {}, result: { redacted: true }, sources: [] });
});

test('a later RSS share cites the discovery and all pages, including a forgotten middle page', async t => {
  const h = await harness(t, async url => response(url, article('x'.repeat(19000))), {}, true);
  const discovery = await h.run('browse');
  const { id } = discovery.result.items[0];
  const first = await h.run('read', { id });
  const middle = await h.run('read', { id });
  const last = await h.run('read', { id });
  h.thought.sources.clear();
  const sent = await h.run('share', { id, conversation: 'local:default:private:main' });
  const ids = [discovery, first, middle, last].map(page => page.sourceId).sort();
  assert.deepEqual(h.store.actionById(sent.actionId)!.sources.sort(), ids);
  assert.deepEqual(h.store.db.prepare('SELECT source_id FROM sources WHERE owner_id=? ORDER BY source_id')
    .all(sent.actionId).map(row => row.source_id), ids);
  assert.equal(h.store.setting('app:local_main:messages', []).length, 1);
  // No list or view has run to promote the outgoing entry in the meantime.
  legacyV04(h.store).forget(middle.sourceId);
  assert.deepEqual(h.store.setting('app:local_main:messages', []), []);
  assert.ok(h.store.event(discovery.sourceId) && h.store.event(first.sourceId) && h.store.event(last.sourceId));
  assert.equal(h.store.event(sent.sourceId), undefined);
  assert.deepEqual(h.store.actionById(sent.actionId)?.result, { redacted: true });
  assert.equal((h.host.manage('rss_main', 'view', {}, true) as any).total, 0);
});

test('RSS preserves an unknown chat outcome and never re-dispatches the same pending link', async t => {
  fastClock(t);
  const h = await harness(t, async url => response(url, article('Full text')), {}, true);
  const discovery = await h.run('browse');
  const id = discovery.result.items[0].id;
  h.thought.sources.clear();
  const send = t.mock.method(h.host.get('local_main')!, 'executeCapability', async () => {
    throw new Error('Timed out after dispatch');
  });
  let actionId = '';
  for (const reused of [false, true]) {
    if (reused) {
      const original = h.store.actionById(actionId)!;
      assert.deepEqual(original.sources, [discovery.sourceId]);
      legacyV04(h.store).forget(discovery.sourceId);
      assert.deepEqual(h.store.actionById(actionId), { ...original, args: {}, result: { redacted: true }, sources: [] });
      h.thought.generation = h.store.settings().generation;
      h.thought.sources.clear();
      await h.run('browse');
    }
    await assert.rejects(h.run('share', { id, conversation: 'local:default:private:main' }), error => {
      assert.ok(error instanceof Error);
      const report = JSON.parse(error.message);
      assert.equal(report.reused, reused);
      assert.equal(report.outcome, 'unknown');
      assert.match(report.instruction, /inspect_actions/);
      if (reused) assert.equal(report.actionId, actionId);
      actionId = report.actionId;
      return true;
    });
  }
  assert.equal(h.store.actionById(actionId)?.status, 'unknown');
  assert.equal(send.mock.callCount(), 1);
});

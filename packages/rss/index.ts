import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  defineApp, digest, errorText, type AppContext, type AppManifest, type AppDeclarativeViewData,
} from '../../src/app-sdk.js';
import { canShareInChat, chatShareChat, chatShareTarget, liveReadings, readingSourceIds, sendChatLink, type NetworkSettings } from '../online-reading/index.js';
import manifest from './app.json' with { type: 'json' };
import catalog from './catalog.json' with { type: 'json' };

interface Feed { id: string; title?: string; url: string; tag?: string }
interface Settings extends NetworkSettings { feeds: Feed[]; maxFeedBytes: number; maxArticleBytes: number }
interface Body { text: string; images: string[] }
interface Article {
  id: string;
  title: string;
  url?: string;
  author?: string;
  feedId?: string;
  tag?: string;
  published?: string;
  enclosure?: string;
  cover?: string;
  summary: string;
}
interface Entry {
  article: Article;
  body?: Body;
  contentSource: 'feed' | 'summary' | 'page';
  discoveredAt: number;
  discoveryId?: string;
  readAt?: number;
  sourceId?: string;
  pageSourceId?: string; // Older caches tracked only the first and last reads.
  sliceSourceIds?: string[];
  offset?: number;
  readRevision?: string;
  saved?: boolean;
  savedAt?: number;
  note?: string;
  noteSourceIds?: string[];
}
interface FeedItem { article: Article; body: Body; full: boolean }
interface FeedStatus { lastFetchedAt: number; error?: string }
interface Filter { savedOnly?: boolean; query?: string; offset?: number; limit?: number }

const PAGE_CHARS = 9_000;
const MAX_ITEMS = 50;
const MAX_DEPTH = 48;
const plain = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const line = (value: unknown, limit = 300) => plain(value).replace(/\s+/g, ' ').slice(0, limit);

// Filter links before exposing them as images or share targets. The host also checks
// every resolved address and redirect and pins DNS when actually fetching a URL.
function publicUrl(value: unknown, base?: string): string | undefined {
  const raw = plain(value);
  if (!raw || raw.length > 2000 || /[\u0000-\u001f\\]/.test(raw) || (!base && !/^https?:\/\//i.test(raw))) return;
  let url: URL;
  try { url = new URL(raw, base); } catch { return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2000) return;
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
  if (/(^|\.)(localhost|local|internal)$/.test(host)) return;
  const family = isIP(host);
  if (family === 4) {
    const [a = 0, b = 0, c = 0] = host.split('.').map(Number);
    if ([0, 10, 127].includes(a) || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31
      || a === 192 && (b === 168 || b === 0 && [0, 2].includes(c) || b === 88 && c === 99)
      || a === 100 && b >= 64 && b <= 127 || a === 198 && ([18, 19].includes(b) || b === 51 && c === 100)
      || a === 203 && b === 0 && c === 113) return;
  } else if (family === 6) {
    const subnet = parseInt(host.split(':')[1] || '0', 16);
    if (!/^[23]/.test(host) || host.startsWith('2002:') || host.startsWith('2001:') && (subnet < 0x200 || subnet === 0xdb8)) return;
  }
  return url.href;
}

const entities = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', bull: '•', middot: '·',
}));
function decode(text: string): string {
  return text.replace(/&(#x[\da-f]{1,8}|#\d{1,10}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (!name.startsWith('#')) return entities.get(name.toLowerCase()) ?? whole;
    const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '�';
  });
}

type Attributes = Record<string, string>;
interface Tag { name: string; attrs: Attributes; close: boolean; empty: boolean; end: number }
const malformed = () => new Error('Malformed or incomplete feed XML.');

// Scan once, including quoted ">" in attributes. Strict XML requires quoted
// values. Public article HTML may have boolean and unquoted attributes.
function tagAt(source: string, start: number, strict: boolean): Tag | undefined {
  const namePattern = /<\/?([A-Za-z_:][\w.:-]*)/y;
  namePattern.lastIndex = start;
  const match = namePattern.exec(source);
  if (!match) return;
  const name = match[1]!;
  const close = source[start + 1] === '/';
  const attrs: Attributes = Object.create(null);
  const attr = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/y;
  let i = namePattern.lastIndex, count = 0;
  while (i < source.length) {
    const before = i;
    while (i < source.length && /\s/.test(source[i]!)) i++;
    const empty = source.startsWith('/>', i);
    if (empty || source[i] === '>') {
      if (strict && empty && close) throw malformed();
      return { name, attrs, close, empty, end: i + (empty ? 2 : 1) };
    }
    attr.lastIndex = i;
    const part = attr.exec(source);
    if (strict && (!part || close || before === i || part[2] === undefined && part[3] === undefined || Object.hasOwn(attrs, part[1]!))) {
      throw malformed();
    }
    if (!part) { if (source[i] === '<') break; i++; continue; }
    if (++count > 256) throw new Error('Excessive XML or HTML attributes.');
    const key = strict ? part[1]! : part[1]!.toLowerCase();
    const value = part[2] ?? part[3] ?? part[4] ?? '';
    if (strict && value.includes('<')) throw malformed();
    attrs[key] = decode(value);
    i = attr.lastIndex;
  }
  if (strict) throw malformed();
  return { name, attrs, close, empty: true, end: i };
}

interface Element {
  name: string; attrs: Attributes; children: Element[]; text: string[]; start: number; end: number;
}

/** A bounded subset of XML. No DTD, external entities, recursive entity expansion or executable markup. */
function xml(source: string): Element {
  const root: Element = { name: '', attrs: {}, children: [], text: [], start: 0, end: 0 };
  const stack = [root];
  let nodes = 0;
  for (let i = 0; i < source.length;) {
    const current = stack.at(-1)!;
    if (source[i] !== '<') {
      const next = source.indexOf('<', i);
      const value = source.slice(i, next < 0 ? source.length : next);
      if (current === root && value.trim()) throw malformed();
      if (current !== root) current.text.push(decode(value));
      i += value.length;
      continue;
    }
    if (source.startsWith('<!--', i) || source.startsWith('<?', i) || source.startsWith('<![CDATA[', i)) {
      const cdata = source.startsWith('<![CDATA[', i);
      const end = cdata ? ']]>' : source[i + 1] === '?' ? '?>' : '-->';
      const at = source.indexOf(end, i + (cdata ? 9 : end === '?>' ? 2 : 4));
      if (at < 0 || cdata && current === root) throw malformed();
      if (cdata) current.text.push(source.slice(i + 9, at));
      i = at + end.length;
      continue;
    }
    if (source.startsWith('<!', i)) throw new Error('XML declarations such as DOCTYPE and ENTITY are not allowed.');
    const tag = tagAt(source, i, true);
    if (!tag) throw malformed();
    if (tag.close) {
      if (current.name !== tag.name || current === root) throw malformed();
      current.end = i;
      stack.pop();
    } else {
      if (stack.length > MAX_DEPTH || ++nodes > 80_000) throw new Error('Feed XML nesting or element limit exceeded.');
      const child: Element = { name: tag.name, attrs: tag.attrs, children: [], text: [], start: tag.end, end: tag.end };
      current.children.push(child);
      if (!tag.empty) stack.push(child);
    }
    i = tag.end;
  }
  if (stack.length !== 1 || root.children.length !== 1) throw malformed();
  return root.children[0]!;
}

const blocks = new Set('p div article main body h1 h2 h3 h4 h5 h6 li ul ol pre br hr tr section blockquote figcaption'.split(' '));
const excluded = new Set(['head', 'nav', 'footer', 'aside', 'noscript', 'template', 'svg']);
function html(source: string, base: string): Body & { title: string } {
  const sections = ['fragment', 'body', 'main', 'article'].map(name => ({ name, depth: 0, text: [] as string[], images: new Set<string>() }));
  const hidden: string[] = [];
  let title = '', tokens = 0;
  for (let i = 0; i < source.length;) {
    if (++tokens > 250_000) throw new Error('Article markup limit exceeded.');
    const tag = source[i] === '<' ? tagAt(source, i, false) : undefined;
    if (!tag) {
      if (source.startsWith('<!--', i)) {
        const end = source.indexOf('-->', i + 4);
        if (end < 0) break;
        i = end + 3;
        continue;
      }
      const next = source.indexOf('<', i + 1);
      const end = next < 0 ? source.length : next;
      if (!hidden.length && !source.startsWith('<!', i)) {
        const text = decode(source.slice(i, end));
        for (const section of sections) if (section.depth || section.name === 'fragment') section.text.push(text);
      }
      i = end;
      continue;
    }
    const name = tag.name.toLowerCase();
    i = tag.end;
    if (['script', 'style', 'title'].includes(name) && !tag.close && !tag.empty) {
      const closing = new RegExp(`</${name}\\s*>`, 'ig');
      closing.lastIndex = i;
      const end = closing.exec(source);
      if (!end) break;
      if (name === 'title' && !title) title = line(decode(source.slice(i, end.index)));
      i = closing.lastIndex;
      continue;
    }
    if (excluded.has(name)) {
      if (!tag.close && !tag.empty) hidden.push(name);
      if (tag.close && hidden.at(-1) === name) hidden.pop();
      if (hidden.length > MAX_DEPTH) throw new Error('Excessive HTML nesting.');
      continue;
    }
    if (hidden.length) continue;
    const image = name === 'img' && !tag.close
      ? [tag.attrs.src, tag.attrs['data-src'], tag.attrs.srcset?.split(',')[0]?.trim().split(/\s/)[0]]
        .map(value => publicUrl(value, base)).find(Boolean)
      : undefined;
    for (const section of sections) {
      if (section.name === name && !tag.close && !tag.empty) section.depth++;
      if (section.depth || section.name === 'fragment') {
        if (blocks.has(name)) section.text.push('\n');
        if (image && section.images.size < 12) section.images.add(image);
      }
      if (section.name === name && tag.close && section.depth) section.depth--;
    }
  }
  for (const section of sections.reverse()) {
    const text = section.text.join('').replace(/[^\S\n]+/g, ' ').replace(/ *\n[ \n]*/g, '\n').trim();
    if (text || section.name === 'fragment') return { text, images: [...section.images], title };
  }
  return { text: '', images: [], title };
}

interface Fields {
  guid?: string; title?: string; url?: string; author?: string; published?: string;
  enclosure?: string; cover?: string; summary: Body; content: Body;
}

function feedItem(feed: Feed, fields: Fields): FeedItem | undefined {
  const full = !!fields.content.text;
  const body = full ? fields.content : fields.summary;
  if (!body.text && !fields.url) return;
  const title = line(fields.title) || line(body.text, 120) || fields.url!;
  const key = fields.guid || fields.url || [title, fields.published];
  const id = `${feed.id}:${digest([feed.url, key]).slice(0, 24)}`;
  const article: Article = {
    id, feedId: feed.id, tag: feed.tag, title, url: fields.url, author: line(fields.author, 200),
    published: line(fields.published, 100), enclosure: fields.enclosure,
    summary: line(fields.summary.text || body.text, 300), cover: fields.cover ?? body.images[0] ?? fields.summary.images[0],
  };
  return { article, body, full };
}

function xmlItems(source: string, feed: Feed, base: string) {
  const root = xml(source);
  const atom = root.name === 'feed' || root.name === 'atom:feed';
  const children = (node: Element | undefined, name: string) =>
    node?.children.filter(child => child.name === name || atom && child.name === `atom:${name}`) ?? [];
  const child = (node: Element | undefined, name: string) => children(node, name)[0];
  const value = (node?: Element) => node?.text.join('').trim() ?? '';
  const body = (node?: Element) => {
    if (!node) return { text: '', images: [] };
    // Atom XHTML uses real child elements. RSS HTML is usually CDATA or escaped XML.
    const markup = node.children.length ? source.slice(node.start, node.end) : value(node);
    return atom && node.attrs.type === 'text' ? { text: markup, images: [] } : html(markup, base);
  };
  const channel = atom ? root : root.name === 'rss' ? child(root, 'channel') : undefined;
  if (!channel) throw new Error('Expected an RSS channel or Atom feed.');
  return children(channel, atom ? 'entry' : 'item').slice(0, MAX_ITEMS).map(node => {
    const guid = child(node, atom ? 'id' : 'guid');
    const links = children(node, 'link');
    const link = atom ? links.find(link => !link.attrs.rel || link.attrs.rel === 'alternate')?.attrs.href : value(links[0]);
    const permalink = !atom && guid?.attrs.isPermaLink !== 'false' ? publicUrl(value(guid)) : undefined;
    const enclosure = atom ? links.find(link => link.attrs.rel === 'enclosure') : child(node, 'enclosure');
    const attachment = publicUrl(enclosure?.attrs.url ?? enclosure?.attrs.href, base);
    const thumbnail = child(node, 'media:thumbnail') ?? child(child(node, 'media:group'), 'media:thumbnail');
    const author = child(node, 'author') ?? (atom ? child(channel, 'author') : undefined);
    const title = child(node, 'title');
    return feedItem(feed, {
      guid: value(guid), url: publicUrl(link, base) ?? permalink,
      title: title?.attrs.type === 'html' ? body(title).text : value(title),
      author: value(child(node, 'dc:creator')) || value(child(author, 'name')) || value(author),
      published: value(child(node, atom ? 'published' : 'pubDate')) || value(child(node, 'updated')),
      cover: publicUrl(thumbnail?.attrs.url, base) ?? (enclosure?.attrs.type?.startsWith('image/') ? attachment : undefined),
      enclosure: attachment, summary: body(child(node, atom ? 'summary' : 'description')),
      content: body(child(node, atom ? 'content' : 'content:encoded')),
    });
  });
}

function jsonItems(source: string, feed: Feed, base: string) {
  let depth = 0, quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') quoted = !quoted;
    else if (quoted && c === '\\') i++;
    else if (!quoted && (c === '[' || c === '{') && ++depth > MAX_DEPTH) throw new Error('JSON Feed nesting limit exceeded.');
    else if (!quoted && (c === ']' || c === '}')) depth--;
  }
  let data;
  try { data = JSON.parse(source); } catch { throw new Error('Malformed JSON Feed.'); }
  if (!/^https:\/\/jsonfeed\.org\/version\/1(?:\.0|\.1)?$/.test(plain(data?.version)) || !Array.isArray(data.items)) {
    throw new Error('Expected JSON Feed 1.0 or 1.1 with items.');
  }
  return data.items.slice(0, MAX_ITEMS).map((item: Record<string, any>) => {
    if (!item || !plain(item.id)) return;
    const authors = item.authors ?? (item.author ? [item.author] : data.authors ?? [data.author]);
    const markup = html(plain(item.content_html), base);
    return feedItem(feed, {
      guid: item.id, title: plain(item.title), url: publicUrl(item.url, base) ?? publicUrl(item.external_url, base),
      author: Array.isArray(authors) ? authors.slice(0, 8).map(author => plain(author?.name)).filter(Boolean).join(', ') : '',
      published: plain(item.date_published ?? item.date_modified), cover: publicUrl(item.image, base),
      summary: { text: plain(item.summary), images: [] },
      content: { text: markup.text || plain(item.content_text), images: markup.images },
    });
  }) as (FeedItem | undefined)[];
}

function parseFeed(source: string, feed: Feed, base: string): FeedItem[] {
  const text = source.trimStart();
  const items = text.startsWith('{') ? jsonItems(text, feed, base) : xmlItems(text, feed, base);
  return items.filter((item): item is FeedItem => !!item);
}

function requests(ctx: AppContext, settings: Settings) {
  const quota = ctx.quota?.('requests', {
    limit: settings.requestsPerDay, windowMs: 86_400_000, minGapMs: settings.requestGapMs, cooldownMs: settings.cooldownMs,
  });
  return async (input: string, maxBytes: number, signal: AbortSignal) => {
    const url = publicUrl(input);
    if (!url) throw new Error('Only public HTTP(S) URLs without credentials are allowed. Local or private addresses are blocked.');
    if (!quota) throw new Error('This host does not provide request quotas.');
    for (;;) {
      signal.throwIfAborted();
      const status = quota.consume();
      if (status.allowed) break;
      if (status.reason !== 'min_gap') throw new Error(status.reason === 'cooldown' ? 'RSS request cooldown is active.' : 'RSS daily request limit reached.');
      await delay(status.retryAfterMs, undefined, { signal });
    }
    try {
      const response = await ctx.http.fetch(url, { maxBytes, timeoutMs: settings.timeoutMs, signal });
      signal.throwIfAborted();
      return response;
    } catch (error) {
      signal.throwIfAborted();
      const message = errorText(error);
      if (/^HTTP (403|412|429)\b/.test(message)) quota.cooldown(Date.now(), message.slice(0, 8));
      throw error;
    }
  };
}

const recent = (item: Entry) => Math.max(item.readAt ?? 0, item.savedAt ?? 0, item.discoveredAt);
const entrySources = (item: Entry) => readingSourceIds(item.sourceId, item.pageSourceId, ...(item.sliceSourceIds ?? []), item.discoveryId);
const matches = (article: Article, query: string, note = '') => !query || [
  article.title, article.author, article.summary, article.feedId, article.tag, article.url, note,
].join('\n').toLowerCase().includes(query);

// Bound retained text as well as entry counts, even when reading many large feeds.
// A missing body can be fetched again by stable feed ID or article URL.
function boundBodies(items: Entry[]) {
  let remaining = 12_000_000;
  for (const item of items) {
    if (!item.body) continue;
    if (item.body.text.length > remaining) delete item.body;
    else remaining -= item.body.text.length;
  }
}

function operation(name: string) {
  const action = catalog.actions.find(action => action.name === name)!;
  return { name, description: action.summary, parameters: action.inputSchema, readOnly: action.readOnly, review: action.review };
}

function inputOf(args: { input?: string; id?: string; url?: string }) {
  const values = [args.input, args.id, args.url].filter(value => value !== undefined);
  if (values.length !== 1 || !values[0]?.trim()) throw new Error('Specify one article ID or public HTTP(S) URL.');
  return values[0].trim();
}

export function setup(ctx: AppContext) {
  const settings = ctx.settings as Settings;
  const feeds = new Map(settings.feeds.map(feed => [feed.id, feed]));
  if (feeds.size !== settings.feeds.length) throw new Error('RSS feed IDs must be unique.');
  for (const feed of feeds.values()) {
    if (!URL.canParse(feed.url)) throw new Error(`Invalid URL for feed ${feed.id}.`);
  }
  const request = requests(ctx, settings);
  function save(items: Entry[]) {
    const unique = [...new Map(items.map(item => [item.article.id, item])).values()];
    const saved = unique.filter(item => item.saved).sort((a, b) => b.savedAt! - a.savedAt!).slice(0, 100);
    const recentItems = unique.filter(item => !item.saved).sort((a, b) => recent(b) - recent(a)).slice(0, 200);
    const retained = [...saved, ...recentItems].sort((a, b) => recent(b) - recent(a));
    boundBodies(retained);
    ctx.storage.set('history', retained);
  }
  function entries() {
    const items = ctx.storage.get<Entry[]>('history', [])!;
    const retained = liveReadings(ctx.history, items, entrySources);
    // A bookmark can outlive the revision that supplied its note.
    const withLiveNotes = new Set(liveReadings(ctx.history, retained, item => item.noteSourceIds ?? []));
    let changed = items.length !== retained.length;
    for (const item of retained) {
      if (item.note && !withLiveNotes.has(item)) {
        delete item.note;
        delete item.noteSourceIds;
        changed = true;
      }
      if ((item.body || item.readRevision) && item.sourceId && !item.sliceSourceIds) {
        // A legacy body cannot prove that all its middle pages still exist.
        delete item.body;
        delete item.offset;
        delete item.readRevision;
        changed = true;
      }
    }
    if (changed) save(retained);
    return retained;
  }
  ctx.onStart(() => { entries(); });
  ctx.history.subscribeForgotten?.(entries);

  const feedKeys = new Map(settings.feeds.map(feed => [feed.id, digest([feed.id, feed.url])]));
  const statuses = () => ctx.storage.get<Record<string, FeedStatus>>('feeds', {})!;
  async function fetchFeed(feed: Feed, signal: AbortSignal) {
    const key = feedKeys.get(feed.id)!;
    const status: FeedStatus = { lastFetchedAt: Date.now() };
    try {
      const response = await request(feed.url, settings.maxFeedBytes, signal);
      return parseFeed(response.data.toString('utf8'), feed, response.url);
    } catch (error) {
      signal.throwIfAborted();
      status.error = line(errorText(error), 180);
      throw error;
    } finally {
      if (!signal.aborted) {
        const previous = statuses();
        const current: Record<string, FeedStatus> = {};
        for (const id of feedKeys.values()) if (previous[id]) current[id] = previous[id];
        current[key] = status;
        ctx.storage.set('feeds', current);
      }
    }
  }

  ctx.tool({
    ...operation('feeds'),
    execute() {
      const status = statuses();
      return { feeds: settings.feeds.map(feed => ({ ...feed, ...status[feedKeys.get(feed.id)!] })) };
    },
  });
  ctx.tool({
    ...operation('browse'), experienceKind: 'discovery',
    async execute({ feed_id, tag, query }, call) {
      const selected = settings.feeds.filter(feed => (!feed_id || feed.id === feed_id) && (!tag || tag === feed.tag));
      if (!selected.length) throw new Error('No matching RSS feeds. Check feeds or configure settings.feeds.');
      const warnings: string[] = [];
      const found = new Map<string, Entry>();
      const keyword = plain(query).toLowerCase();
      // One outstanding request per browse. The persistent instance quota also covers other tool calls.
      for (const feed of selected) {
        try {
          for (const { article, body, full } of await fetchFeed(feed, call.signal)) {
            if (!matches(article, keyword) && !body.text.toLowerCase().includes(keyword)) continue;
            found.set(article.id, { article, body, contentSource: full ? 'feed' : 'summary', discoveredAt: Date.now() });
          }
          boundBodies([...found.values()]);
        } catch (error) {
          call.signal.throwIfAborted();
          warnings.push(`${feed.id}: ${line(errorText(error), 180)}`);
        }
      }
      if (warnings.length === selected.length) throw new Error(warnings.join('\n'));
      const publishedAt = (entry: Entry) => Date.parse(entry.article.published ?? '') || 0;
      const latest = [...found.values()].sort((a, b) => publishedAt(b) - publishedAt(a)).slice(0, MAX_ITEMS);
      call.signal.throwIfAborted();
      const record = call.record('discovery', {
        perception: 'Feed previews only. Use read to open an article.',
        items: latest.map(item => item.article), more: found.size > latest.length, warnings,
      }, { activity: { kind: 'browsing', title: manifest.management.operations.browse[ctx.uiLanguage ?? 'en'] } });
      const existing = new Map(entries().map(item => [item.article.id, item]));
      for (const item of latest) {
        const old = existing.get(item.article.id);
        // A live page read stays independent of later feed content, even after body eviction.
        if (old?.contentSource === 'page' && old.sourceId && old.article.url === item.article.url) {
          existing.set(item.article.id, { ...old, discoveredAt: item.discoveredAt, discoveryId: undefined });
          continue;
        }
        const entry = { ...old, ...item, body: item.body, discoveryId: record.sourceId };
        if (entry.sourceId && item.body && entry.readRevision !== digest(item.body.text)) {
          delete entry.offset;
          delete entry.readRevision;
          delete entry.sliceSourceIds;
          delete entry.pageSourceId;
          delete entry.sourceId;
          delete entry.readAt;
        }
        existing.set(item.article.id, entry);
      }
      save([...existing.values()]);
      return record;
    },
  });

  ctx.tool({
    ...operation('read'), experienceKind: 'read',
    async execute(args, call) {
      const input = inputOf(args);
      const url = publicUrl(input);
      const previous = entries().find(item => item.article.id === input || url && item.article.url === url);
      if (!previous && !url) throw new Error('Use a known article ID or public HTTP(S) URL. Local and private addresses are blocked.');
      let article: Article = previous?.article ?? { id: `url:${digest(url).slice(0, 24)}`, title: url!, url, summary: '' };
      const warnings: string[] = [];
      let body = previous?.body;
      let contentSource = previous?.contentSource ?? 'page';
      const feed = article.feedId && feeds.get(article.feedId);
      if (!body && contentSource !== 'page' && feed) {
        try {
          const item = (await fetchFeed(feed, call.signal)).find(item => item.article.id === article.id);
          if (item) {
            body = item.body;
            contentSource = item.full ? 'feed' : 'summary';
          }
        } catch (error) {
          call.signal.throwIfAborted();
          warnings.push(`Feed refresh failed: ${line(errorText(error), 180)}`);
        }
      }
      if (article.url && (!body?.text || contentSource === 'summary' && body.text.length < 400 || contentSource === 'page' && args.restart)) {
        try {
          const page = await request(article.url, settings.maxArticleBytes, call.signal);
          if (page.type && !/^(text\/|application\/xhtml\+xml)/i.test(page.type)) throw new Error('Unsupported article content type.');
          const raw = page.data.toString('utf8');
          const content = page.type === 'text/plain' ? { title: '', text: raw.trim(), images: [] } : html(raw, page.url);
          if (!content.text) throw new Error('The page contained no readable text.');
          // Keep the stable locator and derive all content metadata from this response.
          article = {
            id: article.id, url: article.url, feedId: article.feedId, tag: article.tag,
            title: content.title || article.url, summary: line(content.text), cover: content.images[0],
          };
          body = { text: content.text, images: content.images };
          contentSource = 'page';
        } catch (error) {
          call.signal.throwIfAborted();
          if (!body?.text && (contentSource === 'page' || !previous?.discoveryId || !article.summary)) throw error;
          warnings.push(`Article fetch failed: ${line(errorText(error), 180)}`);
          if (!body?.text) {
            contentSource = 'summary';
            body = { text: article.summary, images: [] };
          } else if (contentSource === 'page') warnings.push('Showing the previously cached article page.');
        }
      }
      if (!body?.text) throw new Error('No readable feed content or public article URL. Try browsing the feed again.');
      const summaryOnly = contentSource === 'summary';
      if (summaryOnly) warnings.push('Only the feed summary is available. The full article has not been read.');
      const { text } = body;
      const readRevision = digest(text);
      const offset = args.restart ? 0 : args.offset ?? (previous?.readRevision === readRevision ? previous.offset : 0) ?? 0;
      if (offset >= text.length) throw new Error('End of text reached. Use restart:true or a smaller offset.');
      let end = Math.min(text.length, offset + PAGE_CHARS);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      const images = [...new Set([...body.images, ...(article.cover ? [article.cover] : [])])].slice(0, 12);
      call.signal.throwIfAborted();
      const latest = entries();
      const current = latest.find(item => item.article.id === article.id);
      const slices = current?.readRevision === readRevision && current.contentSource === contentSource ? current.sliceSourceIds ?? [] : [];
      // Each body revision has its own first read, even when a feed contains many articles.
      const root = slices[0];
      const bodyOriginId = contentSource === 'page' ? undefined : previous?.discoveryId;
      const record = call.record('read', {
        ...article, contentSource, summaryOnly, text: text.slice(offset, end), images, offset, totalChars: text.length,
        nextOffset: end < text.length ? end : null, complete: !summaryOnly && end === text.length, warnings,
        perception: `${summaryOnly ? 'Feed summary only.' : 'One page of article text.'} Image URLs are references. Use view_event_image with this sourceId and a URL to see an image.`,
      }, {
        derivedFrom: readingSourceIds(bodyOriginId, root),
        activity: { kind: 'reading', title: article.title, firstPage: !summaryOnly && offset === 0 },
      });
      save([...latest, {
        discoveredAt: Date.now(), ...current, article, contentSource, body, sourceId: record.sourceId, readAt: Date.now(),
        discoveryId: bodyOriginId, pageSourceId: undefined, sliceSourceIds: [...slices, record.sourceId], readRevision,
        offset: summaryOnly && end === text.length ? undefined : end,
      }]);
      call.continuation?.(!args.restart && args.offset === undefined && end < text.length && end > offset
        ? `${readRevision}:${end}` : null);
      return record;
    },
  });

  function history({ savedOnly, query, offset = 0, limit = 20 }: Filter) {
    const search = plain(query).toLowerCase();
    const onlySaved = savedOnly || /(^|\s)is:saved(\s|$)/.test(search);
    const keyword = search.replace(/(^|\s)is:saved(?=\s|$)/g, '').trim();
    const filtered = entries().filter(item => (!onlySaved || item.saved) && matches(item.article, keyword, item.note));
    const items = filtered.slice(offset, offset + Math.min(limit, 100))
      .map(({ article, body, pageSourceId, sliceSourceIds, readRevision, noteSourceIds, ...item }) => ({ ...article, ...item }));
    return { items, total: filtered.length, nextOffset: offset + items.length < filtered.length ? offset + items.length : null };
  }
  ctx.tool({ ...operation('history'), execute: args => history(args) });
  ctx.manage?.('view', (args): AppDeclarativeViewData => {
    const { items, total } = history({ limit: 50, ...args });
    return { total, items: items.map(item => ({
      id: item.id, title: item.title, subtitle: [item.author, item.feedId].filter(Boolean).join(' · '),
      meta: [item.tag, item.saved && 'Saved', item.note].filter(Boolean).join(' · '),
      url: item.url, mediaRef: item.cover, createdAt: item.readAt ?? item.discoveredAt,
    })) };
  });
  ctx.tool({
    ...operation('keep'),
    execute({ id, saved, note }) {
      const items = entries();
      const item = items.find(item => item.article.id === id);
      if (!item) throw new Error('Browse or read this article before saving it.');
      item.saved = saved;
      item.savedAt = Date.now();
      if (note !== undefined) {
        item.note = note.trim();
        if (item.note) item.noteSourceIds = entrySources(item);
        else delete item.noteSourceIds;
      }
      save(items);
      return { id, saved, note: item.note, scope: 'Local bookmark only.' };
    },
  });
  ctx.tool({
    ...operation('share'), experienceKind: 'share', stale: true,
    available: apps => canShareInChat(apps) && !!apps.providers?.('messaging.sendLink').length,
    chatTarget: (args, apps) => chatShareChat(apps, args),
    async execute(args, call) {
      const input = inputOf(args);
      const entry = entries().find(item => item.article.id === input || item.article.url === input);
      const url = publicUrl(entry?.article.url);
      if (!entry || !url) throw new Error('Choose a discovered or read article with a public URL.');
      const { article } = entry;
      const sourceIds = entrySources(entry);
      const target = chatShareTarget(call.apps, args);
      if (!target.viaCapability || !call.apps.invokeCapability) throw new Error('This chat does not provide messaging.sendLink.');
      const { instance } = target;
      const { outcome, reused } = await sendChatLink(call, target, { title: article.title, url }, { instance, ...target.target, id: article.id }, sourceIds);
      const result = { id: article.id, url, instance, ...target.target, actionId: outcome.id, outcome: outcome.status, reused };
      if (outcome.status !== 'success') throw new Error(JSON.stringify({ ...result, error: outcome.result, instruction: 'Check inspect_actions before considering another send.' }));
      const receipt = outcome.result && typeof outcome.result === 'object' ? outcome.result as Record<string, unknown> : null;
      const sent = { ...result, message_id: target.extractMessageId(receipt) };
      return { ...sent, sourceId: call.record('share', sent, { derivedFrom: sourceIds }).sourceId };
    },
  });
  if (feeds.size) ctx.activity({
    activity: 'Browse RSS subscriptions or continue reading an article',
    tools: ['feeds', 'browse', 'read', 'history'],
    instructions: 'Explore your interests when you like. Previews show only summaries. Open an article to read it, and check warnings before discussing it. Bookmarks stay local. Share a fitting link on its own only if you want to.',
  });
}

export default defineApp({ ...manifest as AppManifest, setup });

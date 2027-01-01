import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { guideFiles } from '../../scripts/build-website-guides.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const site = join(root, 'website');
const origin = 'https://qiuyue-os.github.io';
const repo = 'https://github.com/Qiuyue-OS/Qiuyue/blob/main/';
const slugs = ['digital-life-os', 'one-mind', 'ai-companion', 'autonomous-life', 'how-it-works'];
const pages = slugs.flatMap(slug => ['/guides/', '/en/guides/'].map(prefix => prefix + slug + '/'));
const read = (file: string) => readFileSync(join(site, file), 'utf8');
const html = (path: string) => parseHTML(read(path + 'index.html')).document;
const llms = read('llms.txt');
const full = read('llms-full.txt');

test('the offline guide build owns the ten guides, two story pages and both Markdown references', async () => {
  const files = await guideFiles();
  assert.deepEqual(new Set(files.keys()), new Set([
    ...pages.map(p => p.slice(1) + 'index.html'), 'stories/index.html', 'en/stories/index.html', 'llms.txt', 'llms-full.txt',
  ]));
  for (const [file, body] of files) {
    assert.equal(read(file), body, `Regenerate ${file} with node scripts/build-website-guides.mjs`);
    assert.doesNotMatch(body, /\r|\n\n$|[ \t]+$/m);
    assert.ok(body.endsWith('\n'));
    assert.doesNotMatch(body, /releases\/download\/|api\.github\.com/);
  }
});

test('--check reports stale and missing files without writing, and generation preserves unrelated content', t => {
  // Keep the fixture under the repo so native ESM resolution finds the same installed dependencies.
  const dir = mkdtempSync(join(root, 'test', '.guide-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = 'scripts/build-website-guides.mjs';
  for (const file of [script, 'scripts/main-module.mjs', 'scripts/website-guides', 'website']) {
    cpSync(join(root, file), join(dir, file), { recursive: true });
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
  const target = join(dir, 'website');
  const stale = join(target, 'llms.txt');
  const missing = 'en/guides/one-mind/index.html';
  const extra = join(target, 'guides/operator-note.txt');
  const home = join(target, 'index.html');
  writeFileSync(home, 'custom page with hand-maintained downloads');
  writeFileSync(extra, 'manual');
  writeFileSync(stale, 'old');
  rmSync(join(target, missing));
  const time = statSync(stale).mtimeMs;
  const result = run('--check');
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(missing) && result.stderr.includes('llms.txt'));
  assert.equal(statSync(stale).mtimeMs, time);
  assert.equal(readFileSync(stale, 'utf8'), 'old');
  assert.equal(existsSync(join(target, missing)), false);
  const md = join(dir, 'scripts/website-guides/en/one-mind.md');
  writeFileSync(md, readFileSync(md, 'utf8').replace(/\r?\n/g, '\r\n'));
  assert.equal(run().status, 0);
  assert.equal(readFileSync(stale, 'utf8'), llms);
  assert.equal(readFileSync(join(target, missing), 'utf8'), read(missing));
  const first = statSync(stale).mtimeMs;
  assert.equal(run('--check').status, 0);
  assert.equal(run().status, 0);
  assert.equal(statSync(stale).mtimeMs, first);
  assert.equal(readFileSync(home, 'utf8'), 'custom page with hand-maintained downloads');
  assert.equal(readFileSync(extra, 'utf8'), 'manual');
});

test('every static guide has one address, matching article metadata and a reciprocal language switch', () => {
  const headings = new Set<string>(), titles = new Set<string>(), summaries = new Set<string>();
  for (const path of pages) {
    const doc = html(path);
    assert.doesNotMatch(doc.body.textContent!, /[a-z0-9_]+__[a-z_]+|operator_correction|memory_revision|[em]:[0-9a-f]{8}-|记忆 ID|Memory ID/);
    const english = path.startsWith('/en/');
    const lang = english ? 'en' : 'zh-CN';
    const slug = path.split('/').at(-2);
    const zh = '/guides/' + slug + '/';
    const en = '/en' + zh;
    const attr = (selector: string, name = 'href') => {
      const elements = doc.querySelectorAll(selector);
      assert.equal(elements.length, 1, path + selector);
      const value = elements[0]!.getAttribute(name);
      assert.ok(value, path + selector);
      return value;
    };
    const meta = (field: string) => attr(`meta[${field.startsWith('og:') ? 'property' : 'name'}="${field}"]`, 'content');
    const link = (selector: string) => new URL(attr(selector), origin + path).href;
    const headline = doc.querySelector('article h1')!.textContent!;
    const lead = doc.querySelector('article h1 + p')!.textContent!;
    assert.equal(doc.querySelectorAll('h1').length, 1);
    assert.ok(doc.querySelectorAll('article h2').length >= 3);
    assert.ok(doc.querySelector('article')!.textContent!.length > 450);
    assert.equal(doc.documentElement.lang, lang);
    assert.equal(doc.querySelectorAll('article [hidden], meta[http-equiv="refresh"]').length, 0);
    assert.equal(attr('link[rel="canonical"]'), origin + path);
    assert.equal(attr('[hreflang="en"][rel="alternate"]'), origin + en);
    assert.equal(attr('[hreflang="zh-CN"][rel="alternate"]'), origin + zh);
    assert.equal(attr('[hreflang="x-default"]'), origin + zh);
    assert.equal(link('#language'), origin + (english ? zh : en));
    assert.equal(link('header .btn'), origin + (english ? '/en/#download' : '/?lang=zh#download'));
    assert.equal(meta('description'), lead);
    assert.equal(meta('og:url'), origin + path);
    assert.equal(meta('og:type'), 'article');
    assert.equal(meta('og:locale'), english ? 'en_US' : 'zh_CN');
    assert.equal(meta('twitter:card'), 'summary_large_image');
    for (const prefix of ['og:', 'twitter:']) {
      assert.equal(meta(prefix + 'title'), doc.title);
      assert.equal(meta(prefix + 'description'), lead);
      assert.equal(meta(prefix + 'image'), origin + '/assets/social-preview' + (english ? '' : '-zh') + '.png');
      assert.ok(meta(prefix + 'image:alt').length > 10);
    }
    const schema = JSON.parse(doc.querySelector('script[type="application/ld+json"]')!.textContent!);
    assert.equal(schema['@type'], 'Article');
    assert.equal(schema.inLanguage, lang);
    assert.equal(schema.url, origin + path);
    assert.equal(schema.headline, headline);
    assert.equal(schema.description, lead);
    assert.equal(schema.image, doc.querySelector('figure') ? link('.capture') : meta('og:image'));
    assert.ok(llms.includes(lead) && full.includes(headline));
    for (const text of [llms, full]) assert.ok(text.includes(`](${origin}${path})`));
    headings.add(headline);
    summaries.add(lead);
    titles.add(doc.title);
  }
  for (const set of [headings, summaries, titles]) assert.equal(set.size, pages.length);
});

test('all related guides, images, assets and first-party documentation anchors resolve', () => {
  for (const path of pages) {
    const doc = html(path);
    const related = new Set([...doc.querySelectorAll('main nav a')].map(a => new URL(a.getAttribute('href')!, origin + path).pathname));
    assert.deepEqual(related, new Set(pages.filter(p => p !== path && p.startsWith('/en/') === path.startsWith('/en/'))));
    for (const el of doc.querySelectorAll('a[href], link[href], img[src], source[srcset], script[src]')) {
      const value = el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('srcset')!;
      const url = new URL(value, origin + path);
      if (url.origin === origin) {
        const file = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
        assert.ok(existsSync(join(site, file)), value);
        if (url.hash) assert.ok(html(url.pathname).getElementById(url.hash.slice(1)), value);
      } else {
        assert.ok(value.startsWith(repo), value);
        const file = join(root, url.pathname.slice(new URL(repo).pathname.length));
        assert.ok(existsSync(file), file);
        if (url.hash) {
          const headings = [...readFileSync(file, 'utf8').matchAll(/^#+ (.+)$/gm)].map(match =>
            match[1]!.toLowerCase().replace(/[^\p{L}\d -]/gu, '').replaceAll(' ', '-'));
          assert.ok(headings.includes(decodeURIComponent(url.hash.slice(1))), value);
        }
      }
    }
  }
});

test('the site fonts cover all Chinese guide headings, body text, controls and homepage links', () => {
  const fonts = createRequire(import.meta.url)('fontkit');
  const docs = ['/', ...pages].map(html);
  for (const name of ['song-sc', 'sans-sc', 'sans-bold-sc']) {
    const font = fonts.openSync(join(site, 'assets/fonts', name + '.woff2'));
    const selector = name === 'song-sc' ? 'h1, h2' : 'header, article, nav, footer, dialog, .guide-link';
    const copy = docs.flatMap(doc => [...doc.querySelectorAll(selector)].map(el => el.textContent)).join('');
    const chars = new Set(copy.match(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef→↗]/gu));
    assert.deepEqual([...chars].filter(c => !font.hasGlyphForCodePoint(c.codePointAt(0))), [], name);
  }
});

test('the companion has a life across apps while links, policy and recall have distinct boundaries', () => {
  for (const text of [llms, full]) {
    for (const term of ['Digital Life Operating System', '开源数字生命操作系统', 'One mind across apps. A life of its own.', 'AI companion', '自主生活']) {
      assert.ok(text.includes(term), term);
    }
  }
  for (const prefix of ['/guides/', '/en/guides/']) {
    const get = (slug: string) => html(prefix + slug + '/').querySelector('article')!.textContent!;
    const links = get('one-mind');
    for (const term of ['qq-bot', 'Discord', 'AppSecret', 'Message Content Intent', 'discord:user:', 'observe-only']) {
      assert.ok(links.includes(term) && full.includes(term), term);
    }
    assert.match(links, /昵称相同不会自动关联|Matching display names never create a link/);
    assert.match(links, /解除关联|Unlink/);
    assert.match(links, /转述私聊|private remark/);
    assert.match(links, /茉莉花茶|jasmine tea/i);
    assert.match(get('ai-companion'), /Ollama/);
    assert.match(get('ai-companion'), /docker compose up -d qiuyue-webui/);
    assert.match(get('autonomous-life'), /日记时间轴|Diary timeline/);
    assert.match(get('how-it-works'), /结果未知|unknown outcome/);
  }
});

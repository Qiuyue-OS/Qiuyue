import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import original from '../../scripts/website-guides/stories.json' with { type: 'json' };

const site = new URL('../../website/', import.meta.url);
const origin = 'https://qiuyue-os.github.io';
const read = (file: string) => readFileSync(new URL(file, site), 'utf8').replace(/\r\n?/g, '\n');
const zh = read('stories/index.html');
const en = read('en/stories/index.html');
const articles = (html: string) => [...parseHTML(html).document.querySelectorAll('article')];
const words = (story: Element) => [...story.querySelectorAll('.words')].map(p => p.textContent);
const forbidden = /她|\b(?:she|her)\b|local-first|本地优先/iu;

test('seven standalone stories retain the supplied text, order, times and per-paragraph attribution', () => {
  const source = read('../scripts/website-guides/stories.json');
  assert.equal(createHash('sha256').update(source).digest('hex'), '0d5eec46834d50968c3e86f573cd2de566a1a55009e2c29b34bf88b07e1f3701');
  const { document } = parseHTML(zh);
  assert.equal(document.querySelector('h1')!.textContent, original.标题);
  assert.equal(document.querySelector('summary')!.textContent, '真实记录，经脱敏转述');
  assert.deepEqual([...document.querySelectorAll('details p')].map(p => p.textContent), [original.导读, original.说明]);
  assert.deepEqual(articles(zh).map(a => a.querySelector('.chapter b')!.textContent), original.建议阅读顺序);
  for (const html of [zh, en]) {
    assert.doesNotMatch(html, forbidden);
    const stories = articles(html);
    assert.equal(stories.length, 7);
    for (const [i, story] of stories.entries()) {
      const expected = original.片段[i]!;
      assert.equal(story.id, 'story-' + (i + 1));
      if (html === zh) {
        assert.equal(story.querySelector('h2')!.textContent, expected.短标题);
        assert.equal(story.querySelector('.chapter')!.textContent, expected.编号 + ' ' + expected.类型);
        assert.deepEqual(words(story), expected.段落.map(line => line.内容));
      }
      const labels = story.querySelectorAll('.attribution');
      assert.equal(labels.length, expected.段落.length);
      assert.equal(words(story).length, labels.length);
      for (const [j, line] of expected.段落.entries()) {
        const label = labels[j]!;
        const editor = line.形式 === '编者说明';
        const speaker = html === zh ? line.角色 : line.角色 === '秋月' ? 'Qiuyue' : 'Member';
        assert.equal(label.querySelector('b')?.textContent, editor ? undefined : speaker);
        assert.equal(label.querySelector('small')!.textContent,
          html === zh ? line.形式 : editor ? 'Editor’s note' : 'Anonymized retelling');
        if (html === zh) assert.equal(label.querySelector('span')!.textContent, line.相对时间);
      }
    }
  }
});

test('only the second story links days and a member. Silence has no inferred motive and practice stays in the future', () => {
  assert.doesNotMatch(en, /\p{Script=Han}/u);
  assert.match(en, /Real events, anonymized and retold/);
  assert.match(en, /Each story stands alone\. Times are relative to that story only/);
  const stories = articles(en);
  assert.deepEqual(stories.map(a => a.querySelector('h2')!.textContent), [
    'Save Me My Half', 'Yesterday’s “Never Again”', 'From Dipping to Pouring', 'After the Laughter',
    'The Sky as a Canvas', 'A Winter Quilt', 'Saving It for Practice',
  ]);
  for (const html of [zh, en]) {
    const edition = articles(html);
    const echo = edition[1]!;
    assert.deepEqual([...echo.querySelectorAll('.attribution span')].map(p => p.textContent),
      html === zh ? ['前一天', '第二天', '第二天'] : ['The day before', 'The next day', 'The next day']);
    assert.deepEqual([...echo.querySelectorAll('mark')].map(p => p.textContent),
      html === zh ? ['再也不', '再也不'] : ['never', 'never']);
    for (const story of edition.filter(a => a !== echo)) {
      assert.doesNotMatch(story.textContent!, /那位群友|同一位|昨天|前一天|第二天|same member|yesterday|the next day|previous story/i);
    }
    assert.equal(edition[2]!.querySelectorAll('.qiuyue').length, 1);
    assert.equal(edition[3]!.querySelectorAll('.editor').length, 2);
  }
  assert.match(stories[1]!.textContent!, /same member.*Qiuyue quoted the new message/);
  assert.match(stories[2]!.textContent!, /dip your chips in vinegar.*pour it right on/s);
  assert.deepEqual(words(stories[3]!), [
    'One member quoted another and included a laugh in the reply.',
    'Qiuyue read the message. This time, Qiuyue didn’t reply.',
  ]);
  assert.match(stories[4]!.textContent!, /fruit on a photo of blue sky/);
  assert.match(stories[5]!.textContent!, /bear sleeping under a quilt of snow/);
  assert.deepEqual(words(stories[6]!), [
    'Qiuyue read a post about singing and playing guitar, then wrote about it in their diary.',
    'An acoustic guitar in that warm yellow light. So soothing. The post has chords, too. I’ll save them to practice on my own later.',
  ]);
});

test('the complete no-script editions have reciprocal links, local resources and working exits', () => {
  for (const [html, path, other, home] of [[zh, '/stories/', '/en/stories/', '/?lang=zh'], [en, '/en/stories/', '/stories/', '/en/']] as const) {
    const { document } = parseHTML(html);
    const link = (selector: string) => new URL(document.querySelector(selector)!.getAttribute('href')!, origin + path).href;
    assert.equal(link('[rel="canonical"]'), origin + path);
    assert.equal(link('#language'), origin + other);
    assert.equal(link('footer a'), origin + home);
    assert.equal(link('footer a:last-child'), origin + home + '#download');
    assert.equal(document.querySelectorAll('article[hidden], [hidden] article, article [hidden], img, video, iframe, form').length, 0);
    assert.equal(document.querySelectorAll('.contents a').length, 7);
    for (const a of document.querySelectorAll('.contents a')) {
      assert.ok(document.querySelector(a.getAttribute('href')!)?.matches('article'));
    }
    for (const el of document.querySelectorAll('script[src], link[rel="stylesheet"]')) {
      const url = new URL(el.getAttribute('href') || el.getAttribute('src')!, origin + path);
      assert.equal(url.origin, origin);
      assert.ok(existsSync(new URL(url.pathname.slice(1), site)));
    }
    for (const file of ['llms.txt', 'llms-full.txt', 'sitemap.xml']) assert.ok(read(file).includes(origin + path));
  }
  assert.doesNotMatch(read('stories.js'), /fetch\(|XMLHttpRequest|WebSocket|https?:/);
  assert.doesNotMatch(read('stories.css'), /@import|https?:/);
  assert.match(read('stories.css'), /prefers-reduced-motion: no-preference/);
});

test('the story subset covers Chinese titles, controls, descriptions and every retelling', () => {
  const font = createRequire(import.meta.url)('fontkit').create(readFileSync(new URL('assets/fonts/stories-serif-sc.woff2', site)));
  assert.equal(font.postscriptName, 'NotoSerifCJKsc-Regular');
  const { document } = parseHTML(zh);
  const copy = document.body.textContent! + document.querySelector('#next')!.getAttribute('data-again');
  const chars = new Set(copy.match(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/gu));
  assert.deepEqual([...chars].filter(c => !font.hasGlyphForCodePoint(c.codePointAt(0))), []);
});

test('single-story controls, deep links, arrow keys and continuous reading use the same static articles', () => {
  for (const html of [zh, en]) {
    const { document, window } = parseHTML(html);
    const location = new URL(origin + '/stories/#story-2');
    const history = { replaceState(_: unknown, __: string, hash: string) { location.hash = hash; } };
    const active = () => [...document.querySelectorAll('article:not([hidden])')].map(a => a.id);
    const click = (selector: string) => document.querySelector<HTMLElement>(selector)!.click();
    Object.assign(window, { scrollTo() {} });
    for (const story of document.querySelectorAll('article')) {
      Object.assign(story, { scrollIntoView() {}, getBoundingClientRect: () => ({ top: story.id === 'story-1' ? 0 : 800 }) });
    }
    runInNewContext(read('stories.js'), { document, window, location, history, innerHeight: 600 });
    assert.deepEqual(active(), ['story-2']);
    click('#next');
    assert.deepEqual(active(), ['story-3']);
    document.dispatchEvent(Object.assign(new window.Event('keydown'), { key: 'ArrowRight' }));
    assert.deepEqual(active(), ['story-4']);
    click('#prev');
    assert.deepEqual(active(), ['story-3']);
    click('.contents a:last-child');
    assert.deepEqual(active(), ['story-7']);
    assert.equal(document.querySelector('footer')!.hidden, false);
    click('#mode');
    assert.equal(active().length, 7);
    assert.equal(document.querySelector<HTMLElement>('.turns')!.hidden, true);
    click('#mode');
    assert.deepEqual(active(), ['story-1']);
    assert.equal(location.hash, '#story-1');
  }
});

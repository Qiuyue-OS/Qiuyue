import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { parseHTML } from 'linkedom';

const site = new URL('../website/', import.meta.url);
const html = readFileSync(new URL('index.html', site), 'utf8');
const base = 'https://pages.example/Qiuyue/';
const app = buildSync({
  entryPoints: [fileURLToPath(new URL('app.js', site))],
  bundle: true, format: 'iife', write: false,
}).outputFiles[0]!.text;

// Run the actual static site in a fresh DOM per test. Only browser APIs
// unavailable in linkedom are stubbed, with no server, account or model.
function openSite(language = 'zh') {
  const { document, window } = parseHTML(html);
  const get = (selector: string) => {
    const el = document.querySelector<HTMLElement>(selector);
    assert.ok(el, selector);
    return el;
  };
  document.documentElement.dataset.lang = language;
  Object.defineProperty(get('#os'), 'value', { value: 'windows', writable: true });
  for (const dialog of document.querySelectorAll('dialog')) {
    Object.assign(dialog, {
      showModal() { dialog.setAttribute('open', ''); },
      close() { dialog.removeAttribute('open'); },
    });
  }
  Object.assign(get('video'), { pause() {}, canPlayType: () => 'probably' });
  const location = new URL(base + '?lang=' + language + '#playground');
  const history = { replaceState(_: unknown, __: string, href: string) { location.href = href; } };
  runInNewContext(app, { document, window, URL, location, history, navigator: { platform: 'Win32' } });
  return { get, document, location, click: (selector: string) => get(selector).click() };
}

function published(relative: string) {
  const url = new URL(relative, base);
  assert.ok(url.href.startsWith(base), `Asset escapes the publishing directory: ${relative}`);
  assert.ok(existsSync(new URL(url.href.slice(base.length), site)), `Missing asset: ${relative}`);
}

test('language links work on first paint, even when storage is unavailable', () => {
  const { document } = parseHTML(html);
  const script = document.querySelector('head script:not([src])')!.textContent!;
  const boot = (search: string, saved?: string, blocked = false) => {
    const localStorage = {
      getItem(key: string) {
        if (blocked) throw new Error('Storage disabled');
        return key === 'qiuyue.site.lang' ? saved : undefined;
      },
    };
    runInNewContext(script, {
      location: { search }, document, URLSearchParams, localStorage,
      navigator: { language: 'zh-CN' }, matchMedia: () => ({ matches: false }),
    });
    return document.documentElement.lang;
  };
  assert.equal(boot('?lang=en', 'zh'), 'en');
  assert.equal(boot('?lang=en', undefined, true), 'en');
  assert.equal(boot('?lang=invalid', 'en'), 'en');
  assert.equal(boot(''), 'zh-CN');
});

test('the static site keeps its public anchors, local assets, and localized project links', () => {
  const { document, get, click } = openSite();
  for (const id of ['top', 'main', 'playground', 'why', 'mascot', 'preview', 'quickstart', 'docs', 'architecture', 'ecosystem']) {
    get('#' + id);
  }
  for (const el of document.querySelectorAll('[src], [srcset], [data-src], [data-srcset], link[rel=stylesheet], link[rel=modulepreload], link[rel=icon]')) {
    for (const name of ['src', 'srcset', 'data-src', 'data-srcset', 'href']) {
      const path = el.getAttribute(name);
      if (path) published(path);
    }
  }
  for (const stylesheet of document.querySelectorAll('link[rel=stylesheet]')) {
    const css = readFileSync(new URL(stylesheet.getAttribute('href')!, site), 'utf8');
    for (const match of css.matchAll(/url\(['"]?([^)'"]+)/g)) published(match[1]!);
    assert.doesNotMatch(css, /@import/);
  }
  for (const language of ['zh', 'en']) {
    for (const a of document.querySelectorAll('a[href*="/blob/main/"]')) {
      const path = a.getAttribute('href')!.split('/blob/main/')[1]!;
      assert.ok(existsSync(new URL('../' + path, site)), path);
    }
    for (const button of document.querySelectorAll<HTMLElement>('[data-voice]')) {
      button.click();
      assert.equal(get('.voice b').textContent, button.textContent);
      published(get('.portrait img').getAttribute('src')!);
      const path = get('#persona-file').getAttribute('href')!.split('/blob/main/')[1]!;
      assert.ok(existsSync(new URL('../' + path, site)), path);
    }
    const image = get('meta[property="og:image"]').getAttribute('content')!;
    assert.equal(image, get('meta[name="twitter:image"]').getAttribute('content'));
    assert.equal(image, `https://qiuyue-os.github.io/assets/coast/share-${language}.jpg`);
    published(new URL(image).pathname.slice(1));
    click('#language');
  }
});

test('each drink follows the visitor into the night, the earlier quote and the other language', () => {
  const { get, click, location } = openSite();
  for (const [choice, zh, en] of [['tea', /茉莉/, /jasmine/i], ['soda', /汽水/, /orange soda/i]] as const) {
    click(`[data-pick="${choice}"]`);
    assert.equal(get('.hero').dataset.drink, choice);
    assert.equal(get('.afternoon').hidden, true);
    assert.equal(get('.evening').hidden, false);
    assert.match(get('#answer').textContent!, zh);
    assert.match(get('.scenery').getAttribute('aria-label')!, zh);
    published(get(`[data-scene="${choice}"]`).getAttribute('src')!);
    click('#language');
    assert.equal(location.searchParams.get('lang'), 'en');
    assert.equal(location.hash, '#playground');
    assert.match(get('#answer').textContent!, en);
    click('#again');
    get('#memory[open]');
    assert.match(get('#quote').textContent!, en);
    assert.equal(get('#memory img').getAttribute('src'), get(`[data-pick="${choice}"] img`).getAttribute('src'));
    click('#change');
    assert.equal(get('#memory').hasAttribute('open'), false);
    assert.equal(get('.hero').dataset.drink, undefined);
    assert.equal(get('.afternoon').hidden, false);
    click('#language');
  }
});

test('journal, gallery and installation options are independent of the chat choice', () => {
  const { get, click } = openSite('en');
  const first = get('.entry h3').textContent;
  const entries = new Set();
  for (let i = 0; i < 3; i++) {
    entries.add(get('.entry h3').textContent);
    if (!get('.painting').hidden) published(get('.painting').getAttribute('src')!);
    click('[data-turn="1"]');
  }
  assert.equal(entries.size, 3);
  assert.equal(get('.entry h3').textContent, first);
  click('.snapshot');
  for (const view of ['group', 'chat', 'memories', 'chronicle']) {
    click(`[data-view="${view}"]`);
    published(get('#screenshot').getAttribute('src')!);
    assert.equal(get('#zoom').getAttribute('aria-pressed'), 'false');
    click('#zoom');
    assert.equal(get('#zoom').getAttribute('aria-pressed'), 'true');
  }
  click('[data-view="video"]');
  published((get('video') as HTMLVideoElement).src);
  click('#gallery .close');
  click('#docker-tab');
  assert.equal(get('#desktop').hidden, true);
  assert.equal(get('#docker').hidden, false);
  assert.equal(get('#docker-tab').getAttribute('aria-selected'), 'true');
  published(get('[download]').getAttribute('href')!);
  assert.match(get('#code-docker').textContent!, /^docker compose up -d qiuyue-webui/);
  click('#language');
  assert.match(get('#code-docker').textContent!, /^QIUYUE_LANG=zh docker compose/);
  assert.match(get('#code-source').textContent!, /init --lang zh/);
  assert.equal(get('#docker').hidden, false);
  assert.equal(get('.hero').dataset.drink, undefined);
});

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { parseHTML } from 'linkedom';
import { loadStarterPersonas } from '../src/starter-personas.js';

const site = new URL('../website/', import.meta.url);
const root = new URL('../', import.meta.url);
const html = readFileSync(new URL('index.html', site), 'utf8');
const base = 'https://pages.example/Qiuyue/';
const app = buildSync({
  entryPoints: [fileURLToPath(new URL('app.js', site))],
  bundle: true, format: 'iife', write: false,
}).outputFiles[0]!.text;

function openSite(language: 'zh' | 'en' = 'zh', hash = '#product') {
  const { document, window } = parseHTML(html);
  const get = (selector: string) => {
    const el = document.querySelector<HTMLElement>(selector);
    assert.ok(el, selector);
    return el;
  };
  document.documentElement.dataset.lang = language;
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  for (const dialog of document.querySelectorAll('dialog')) {
    Object.assign(dialog, {
      showModal() { dialog.setAttribute('open', ''); (dialog as unknown as { open: boolean }).open = true; },
      close() { dialog.removeAttribute('open'); (dialog as unknown as { open: boolean }).open = false; },
    });
  }
  const location = new URL(base + '?lang=' + language + hash);
  const history = { replaceState(_: unknown, __: string, href: string) { location.href = href; } };
  const localStorageWrites: Array<[string, string]> = [];
  const localStorage = {
    getItem: () => null,
    setItem(key: string, value: string) { localStorageWrites.push([key, value]); },
  };
  runInNewContext(app, {
    document, window, URL, location, history, localStorage,
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' },
    matchMedia: () => ({ matches: false }),
    setTimeout, clearTimeout,
  });
  return { get, document, location, localStorageWrites, click: (selector: string) => get(selector).click() };
}

function published(relative: string) {
  const url = new URL(relative, base);
  assert.ok(url.href.startsWith(base), `Asset escapes the publishing directory: ${relative}`);
  assert.ok(existsSync(new URL(url.href.slice(base.length), site)), `Missing asset: ${relative}`);
}

test('language links work on first paint, follow navigator.languages, and do not write storage on auto-detect', () => {
  const { document } = parseHTML(html);
  const script = document.querySelector('head script:not([src])')!.textContent!;
  const boot = (
    search: string,
    saved?: string,
    blocked = false,
    navLang = 'zh-CN',
    navLangs?: string[],
  ) => {
    let wrote = false;
    const localStorage = {
      getItem(key: string) {
        if (blocked) throw new Error('Storage disabled');
        return key === 'qiuyue.site.lang' ? saved : undefined;
      },
      setItem() { wrote = true; },
    };
    runInNewContext(script, {
      location: { search }, document, URLSearchParams, localStorage,
      navigator: { language: navLang, languages: navLangs },
    });
    assert.equal(wrote, false, 'Auto-detection must never write to localStorage');
    return { lang: document.documentElement.lang, dataLang: document.documentElement.dataset.lang };
  };
  assert.deepEqual(boot('?lang=en', 'zh'), { lang: 'en', dataLang: 'en' });
  assert.deepEqual(boot('?lang=en', undefined, true), { lang: 'en', dataLang: 'en' });
  assert.deepEqual(boot('?lang=invalid', 'en'), { lang: 'en', dataLang: 'en' });
  assert.deepEqual(boot('', undefined, false, 'zh-CN'), { lang: 'zh-CN', dataLang: 'zh' });
  assert.deepEqual(boot('', undefined, false, 'en-US'), { lang: 'en', dataLang: 'en' });
  // navigator.languages ordered preference matching
  assert.deepEqual(boot('', undefined, false, 'en-US', ['en-US', 'en']), { lang: 'en', dataLang: 'en' });
  assert.deepEqual(boot('', undefined, false, 'zh-CN', ['zh-CN', 'zh']), { lang: 'zh-CN', dataLang: 'zh' });
  assert.deepEqual(boot('', undefined, false, 'en-GB', ['en-GB', 'zh-CN']), { lang: 'en', dataLang: 'en' });
  assert.deepEqual(boot('', undefined, false, 'zh-TW', ['zh-TW', 'en-US']), { lang: 'zh-CN', dataLang: 'zh' });
  assert.deepEqual(boot('', undefined, false, 'ja-JP', ['ja-JP']), { lang: 'en', dataLang: 'en' });
  assert.deepEqual(boot('', undefined, false, 'ja-JP', ['ja-JP', 'zh-HK']), { lang: 'zh-CN', dataLang: 'zh' });
  // Saved manual preference overrides browser languages, while ?lang= overrides saved preference
  assert.deepEqual(boot('', 'zh', false, 'en-US', ['en-US', 'en']), { lang: 'zh-CN', dataLang: 'zh' });
  assert.deepEqual(boot('?lang=en', 'zh', false, 'zh-CN', ['zh-CN', 'zh']), { lang: 'en', dataLang: 'en' });
});

test('the static site preserves SEO infrastructure, minimal assets, and localized links', () => {
  for (const infra of [
    '.nojekyll',
    '238270067dd21dbb5f8a34c6bc058f14.txt',
    'BingSiteAuth.xml',
    'google6703d08259b33ed3.html',
    'docker-compose.yml',
    'assets/favicon.svg',
    'assets/first-launch.svg',
    'assets/qiuyue-mascot.webp',
    'assets/chronicle-zh-desktop.webp',
    'assets/chronicle-zh-mobile.webp',
    'assets/chronicle-en-desktop.webp',
    'assets/chronicle-en-mobile.webp',
    'assets/social-preview.png',
    'assets/social-preview-zh.png',
  ]) {
    published(infra);
  }
  assert.equal(existsSync(new URL('assets/coast', site)), false, 'obsolete coast assets must be removed');
  assert.equal(existsSync(new URL('train.css', site)), false, 'obsolete train.css must be removed');

  const { document, get, click } = openSite('zh');
  for (const id of ['top', 'main', 'product', 'life', 'group', 'memory', 'persona', 'apps', 'start', 'docs']) {
    get('#' + id);
  }

  // Minimal asset invariant: only the mascot and hero screenshot appear in the page; zero images below first screen.
  const imgs = [...document.querySelectorAll('main img, header img, footer img, svg image')];
  assert.equal(imgs.length, 2);
  assert.ok(imgs[0]!.closest('.mascot'));
  assert.ok(imgs[1]!.closest('.product'));
  assert.equal(document.querySelectorAll('main > section:not(.hero) img, main > section:not(.hero) picture, main > section:not(.hero) canvas').length, 0);

  // Stylesheets reference only local existing assets and have zero @import.
  for (const stylesheet of document.querySelectorAll('link[rel=stylesheet]')) {
    const href = stylesheet.getAttribute('href')!;
    published(href);
    const css = readFileSync(new URL(href, site), 'utf8');
    for (const match of css.matchAll(/url\(['"]?([^)'"]+)/g)) published(match[1]!);
    assert.doesNotMatch(css, /@import/);
  }

  // Chinese title consistency ("开源的数字生命操作系统") and code block non-overlapping grid layout.
  assert.equal(document.title, '秋月 OS — 开源的数字生命操作系统');
  assert.equal(get('#h1').textContent, '开源的数字生命操作系统');
  assert.equal(get('meta[property="og:title"]').getAttribute('content'), '秋月 OS — 开源的数字生命操作系统');
  assert.equal(get('meta[name="twitter:title"]').getAttribute('content'), '秋月 OS — 开源的数字生命操作系统');
  assert.doesNotMatch(html, /数字生命系统/);
  assert.doesNotMatch(readFileSync(new URL('i18n.js', site), 'utf8'), /数字生命系统/);

  const mainCss = readFileSync(new URL('styles.css', site), 'utf8');
  const codeRule = /\.code\s*\{([^}]+)\}/.exec(mainCss)?.[1] ?? '';
  assert.match(codeRule, /display:\s*grid/, '.code must reserve a dedicated track for the copy button');
  const padMatch = /padding:\s*(\d+)px/.exec(codeRule);
  assert.ok(padMatch && Number(padMatch[1]) <= 20, `.code top padding must stay compact (got ${padMatch?.[0]})`);
  const copyRule = /\.copy\s*\{([^}]+)\}/.exec(mainCss)?.[1] ?? '';
  assert.doesNotMatch(copyRule, /position:\s*absolute/, '.copy must not float over code text');
  for (const codeEl of document.querySelectorAll('.code [data-code]')) {
    assert.doesNotMatch(codeEl.textContent!, /^\s*\n/, 'code block must not start with a blank line');
  }

  // Canonical and hreflang alternates stay intact.
  assert.equal(get('link[rel="canonical"]').getAttribute('href'), 'https://qiuyue-os.github.io/');
  assert.equal(get('link[rel="alternate"][hreflang="zh-CN"]').getAttribute('href'), 'https://qiuyue-os.github.io/?lang=zh');
  assert.equal(get('link[rel="alternate"][hreflang="en"]').getAttribute('href'), 'https://qiuyue-os.github.io/?lang=en');
  assert.equal(get('link[rel="alternate"][hreflang="x-default"]').getAttribute('href'), 'https://qiuyue-os.github.io/');

  // Check both ZH and EN metadata, assets, repo links, and absence of defensive disclaimers.
  const disclaimer = /本地示例|假设|不代表|不能证明|不能说明|仅供|示意|local example|assuming|manually linked|does not prove|doesn't prove|does not represent|for illustration|placeholder/i;
  for (const language of ['zh', 'en'] as const) {
    assert.equal(document.documentElement.dataset.lang, language);
    for (const el of document.querySelectorAll('[src], [srcset], link[rel=stylesheet], link[rel=modulepreload], link[rel=icon], a[download]')) {
      for (const attr of ['src', 'srcset', 'href']) {
        const val = el.getAttribute(attr);
        if (val && !val.startsWith('http') && !val.startsWith('#')) published(val);
      }
    }
    for (const a of document.querySelectorAll('a[href*="/blob/main/"]')) {
      const relPath = a.getAttribute('href')!.split('/blob/main/')[1]!.split('#')[0]!;
      assert.ok(existsSync(new URL(relPath, root)), `Broken repo link (${language}): ${relPath}`);
    }
    const ogImg = get('meta[property="og:image"]').getAttribute('content')!;
    assert.equal(ogImg, get('meta[name="twitter:image"]').getAttribute('content'));
    const expectedShare = language === 'zh'
      ? 'https://qiuyue-os.github.io/assets/social-preview-zh.png'
      : 'https://qiuyue-os.github.io/assets/social-preview.png';
    assert.equal(ogImg, expectedShare);
    published(new URL(ogImg).pathname.slice(1));

    const heroImg = get('[data-hero-desktop]');
    const heroMobile = get('[data-hero-mobile]');
    assert.equal(heroImg.getAttribute('src'), `assets/chronicle-${language}-desktop.webp`);
    assert.equal(heroMobile.getAttribute('srcset'), `assets/chronicle-${language}-mobile.webp`);
    assert.equal(heroImg.dataset.uiDesktop, '950');
    assert.equal(heroImg.dataset.uiPhone, '356');

    const visibleCopy = document.body.textContent!
      + ' ' + [...document.querySelectorAll('[alt], [aria-label]')].map(e => e.getAttribute('alt') || e.getAttribute('aria-label')).join(' ');
    assert.doesNotMatch(visibleCopy, disclaimer, `Found disclaimer wording in ${language}`);

    click('#language');
  }
});

test('starter personas and app catalog match the repository in both zh and en', () => {
  const { starters } = loadStarterPersonas();
  const repoApps: Record<string, { category: string; builtin: boolean }> = {};
  for (const dir of readdirSync(fileURLToPath(new URL('packages/', root)))) {
    const manifestPath = new URL(`packages/${dir}/app.json`, root);
    if (!existsSync(manifestPath)) continue;
    const appManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    repoApps[appManifest.id] = { category: appManifest.category, builtin: false };
  }
  for (const id of ['drawing', 'gallery', 'web-reader', 'web-search', 'workspace']) {
    const src = readFileSync(new URL(`src/apps/${id}/index.ts`, root), 'utf8');
    const category = /category:\s*'([a-z]+)'/.exec(src)![1]!;
    repoApps[id] = { category, builtin: true };
  }

  for (const language of ['zh', 'en'] as const) {
    const { document } = openSite(language);
    const expectedPersonas = starters.filter(s => s.language === language);
    const shownPersonas = [...document.querySelectorAll('[data-persona]')].map(li => ({
      id: li.getAttribute('data-persona'),
      name: li.querySelector('h3')!.textContent,
      tagline: li.querySelector('p:not(.chips)')!.textContent,
      tags: [...li.querySelectorAll('.chip')].map(c => c.textContent),
    }));
    assert.equal(shownPersonas.length, 5);
    assert.equal(expectedPersonas.length, 5);
    for (const starter of expectedPersonas) {
      const shown = shownPersonas.find(p => p.id === starter.id);
      assert.ok(shown, `Missing starter persona ${starter.id} in ${language}`);
      assert.equal(shown.name, starter.name);
      assert.equal(shown.tagline, starter.tagline);
      assert.deepEqual(shown.tags, starter.tags);
    }

    const shownApps = [...document.querySelectorAll('[data-app]')].map(li => ({
      id: li.getAttribute('data-app')!,
      category: li.closest('[data-category]')!.getAttribute('data-category')!,
      builtin: Boolean(li.querySelector('em')),
    }));
    assert.deepEqual(shownApps.map(a => a.id).sort(), Object.keys(repoApps).sort());
    for (const item of shownApps) {
      assert.equal(item.category, repoApps[item.id]!.category, `${item.id} category (${language})`);
      assert.equal(item.builtin, repoApps[item.id]!.builtin, `${item.id} builtin (${language})`);
    }
  }
});

test('interactive life tabs, group chat x-ray, memory card lifecycle, install switcher, and lightbox work in zh and en', () => {
  for (const language of ['zh', 'en'] as const) {
    const { document, get, click, location, localStorageWrites } = openSite(language);

    // Life record tabs
    click('#lt-diary');
    assert.equal(get('#lt-diary').getAttribute('aria-selected'), 'true');
    assert.equal(get('#day-card .entry.on').dataset.entry, 'diary');
    click('#lt-rest');
    assert.equal(get('#day-card .entry.on').dataset.entry, 'rest');

    // Group chat thought x-ray
    click('#group button.msg[data-round="quiet"]');
    assert.equal(get('#xray .round[data-round="quiet"]').hidden, false);
    assert.equal(get('#xray .round[data-round="joke"]').hidden, true);
    click('#group button.mine');
    assert.equal(get('#xray .round[data-round="joke"]').hidden, false);

    // Memory card: trace -> correct (2x) -> delete cascade (2 -> 5 -> 8) -> reset -> retire -> forget -> reset
    assert.equal(get('[data-panel="source"]').hidden, false);
    assert.equal(get('[data-source-count]').textContent, '(1)');
    click('[data-act="forget"]');
    assert.match(get('[data-forget-count]').textContent!, /\b2\b/);
    click('#mp-forget [data-cancel]');

    click('[data-act="correct"]');
    const editor = get('[data-editor]') as unknown as HTMLTextAreaElement;
    assert.equal((get('[data-save]') as unknown as HTMLButtonElement).disabled, true);
    editor.value = language === 'zh' ? '嘴上喊累，其实是想有人陪着说两句。' : 'Says they are exhausted, mostly wants some company.';
    editor.dispatchEvent(new document.defaultView!.Event('input'));
    assert.equal((get('[data-save]') as unknown as HTMLButtonElement).disabled, false);
    get('[data-panel="correct"]').dispatchEvent(new document.defaultView!.Event('submit', { cancelable: true }));
    assert.equal(get('[data-source-count]').textContent, '(2)');
    assert.equal(get('[data-history]').hidden, false);
    assert.match(get('[data-forget-count]').textContent!, /\b5\b/);

    click('[data-act="correct"]');
    editor.value = language === 'zh' ? '嘴上喊累，想有人陪着聊几句。' : 'Says they are exhausted, really wants casual company.';
    editor.dispatchEvent(new document.defaultView!.Event('input'));
    get('[data-panel="correct"]').dispatchEvent(new document.defaultView!.Event('submit', { cancelable: true }));
    assert.match(get('[data-forget-count]').textContent!, /\b8\b/);
    assert.equal(document.querySelectorAll('.version.old').length, 2);

    click('[data-reset]');
    assert.equal(get('[data-history]').hidden, true);
    assert.equal(get('[data-source-count]').textContent, '(1)');
    assert.equal(get('[data-foot]').hidden, true);

    click('[data-act="retire"]');
    click('[data-confirm="retire"]');
    assert.equal(get('[data-memo]').classList.contains('is-retired'), true);
    assert.equal(get('[data-act="correct"]').hidden, true);
    assert.equal(get('[data-act="retire"]').hidden, true);
    click('[data-reset]');
    assert.equal(get('[data-memo]').classList.contains('is-retired'), false);

    click('[data-act="forget"]');
    click('[data-confirm="forget"]');
    assert.equal(get('[data-memo-live]').hidden, true);
    assert.equal(get('[data-gone]').hidden, false);
    click('[data-reset]');
    assert.equal(get('[data-memo-live]').hidden, false);

    // Install OS & deploy tabs + localized commands
    click('[data-os="mac"]');
    assert.match(get('[data-file]').textContent!, /macos-arm64\.dmg/);
    click('[data-way="source"]');
    assert.equal(get('#way-source').hidden, false);
    assert.equal(get('#way-docker').hidden, true);
    if (language === 'zh') {
      assert.match(get('[data-code="docker"]').textContent!, /^QIUYUE_LANG=zh docker compose/);
      assert.match(get('[data-code="source"]').textContent!, /init --lang zh/);
    } else {
      assert.match(get('[data-code="docker"]').textContent!, /^docker compose up -d qiuyue-webui/);
      assert.doesNotMatch(get('[data-code="source"]').textContent!, /--lang zh/);
    }

    // Lightbox
    click('.product [data-zoom]');
    assert.equal(get('[data-lightbox]').hasAttribute('open'), true);
    click('[data-lb-fit]');
    assert.equal(get('[data-lb-fit]').getAttribute('aria-pressed'), 'true');
    click('[data-lb-close]');
    assert.equal(get('[data-lightbox]').hasAttribute('open'), false);

    // Auto-initialization never persists language; manual toggle persists to localStorage and keeps hash.
    assert.equal(localStorageWrites.length, 0);
    click('#language');
    const toggled = language === 'zh' ? 'en' : 'zh';
    assert.equal(location.searchParams.get('lang'), toggled);
    assert.equal(location.hash, '#product');
    assert.equal(document.documentElement.dataset.lang, toggled);
    assert.deepEqual(localStorageWrites, [['qiuyue.site.lang', toggled]]);
  }
});

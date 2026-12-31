import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { parseHTML } from 'linkedom';
import { loadStarterPersonas } from '../src/starter-personas.js';
import { refreshDownloads, renderEnglishHtml, staticRelease } from '../scripts/build-website-en.mjs';

const site = new URL('../website/', import.meta.url);
const root = new URL('../', import.meta.url);
const html = readFileSync(new URL('index.html', site), 'utf8');
const enHtml = readFileSync(new URL('en/index.html', site), 'utf8');
const base = 'https://pages.example/Qiuyue/';
const origin = 'https://qiuyue-os.github.io/';
const pageTitles = {
  zh: '秋月 OS｜不同应用里的同一个数字生命',
  en: 'Qiuyue OS – An AI Companion with One Mind Across Apps',
};
const app = buildSync({
  entryPoints: [fileURLToPath(new URL('app.js', site))],
  bundle: true, format: 'iife', write: false,
}).outputFiles[0]!.text;

const windows = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' };
function openSite(
  language: 'zh' | 'en' = 'zh', hash = '#product', entry: 'root' | 'en' = 'root',
  navigator: object = windows, fetch?: (url: string) => Promise<unknown>,
  viewport?: object,
) {
  const sourceHtml = entry === 'en' ? enHtml : html;
  const { document, window } = parseHTML(sourceHtml);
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
  const pageUrl = entry === 'en'
    ? (language === 'en' ? `${base}en/${hash}` : `${base}en/?lang=zh${hash}`)
    : `${base}?lang=${language}${hash}`;
  const location = new URL(pageUrl);
  const history = { replaceState(_: unknown, __: string, href: string) { location.href = href; } };
  const localStorageWrites: Array<[string, string]> = [];
  const localStorage = {
    getItem: () => null,
    setItem(key: string, value: string) { localStorageWrites.push([key, value]); },
  };
  runInNewContext(app, {
    document, window: viewport ? Object.setPrototypeOf(viewport, window) : window, URL, location, history, localStorage,
    addEventListener: window.addEventListener.bind(window),
    navigator, fetch, AbortSignal,
    matchMedia: () => ({ matches: false }),
    setTimeout, clearTimeout,
  });
  return { get, document, location, localStorageWrites, click: (selector: string) => get(selector).click(),
    navigate(event: string, href: string) {
      location.href = new URL(href, location).href;
      window.dispatchEvent(new window.Event(event));
    } };
}

const releaseRoot = 'https://github.com/Qiuyue-OS/Qiuyue/releases';
const mirrorRoot = 'https://gh-proxy.org/';
const fallbackTag = parseHTML(html).document.querySelector('[data-version]')!.textContent!;
const suffixes: Record<string, string> = {
  windows: 'win-x64-setup.exe', apple: 'macos-arm64.dmg', intel: 'macos-x64.dmg',
  linux: 'linux-x64.AppImage', deb: 'linux-x64.deb',
};
function installerUrl(key: string, tag = fallbackTag) {
  return `${releaseRoot}/download/${tag}/QiuyueOS-${tag.slice(1)}-${suffixes[key]}`;
}

function releaseFixture(tag: string) {
  return {
    tag_name: tag, draft: false, prerelease: false, html_url: releaseRoot + '/tag/' + tag,
    assets: Object.keys(suffixes).map(key => {
      const url = installerUrl(key, tag);
      return { name: url.split('/').at(-1)!, browser_download_url: url, state: 'uploaded', size: 123 };
    }),
  };
}

function assertTarget({ document, get }: ReturnType<typeof openSite>, key?: string, tag = fallbackTag) {
  const links = document.querySelectorAll('[data-download]');
  assert.equal(links.length, 2);
  for (const link of links) {
    assert.equal(link.getAttribute('href'), key ? installerUrl(key, tag) : '#download');
    assert.equal(link.hasAttribute('download'), !!key);
    assert.equal(link.getAttribute('target'), null);
    if (key) assert.ok(link.getAttribute('aria-label')?.includes(tag));
  }
  assert.equal(get('.download-info').hidden, !key);
  assert.equal(get('[data-quick-mirror]').getAttribute('href'), key ? mirrorRoot + installerUrl(key, tag) : '#download');
  if (key) {
    const active = get(`#download [data-installer="${key}"]`);
    assert.equal(active.closest('[hidden]'), null);
    assert.equal(active.getAttribute('href'), installerUrl(key, tag));
    assert.ok(active.classList.contains('btn-primary'));
    assert.ok(get('[data-target]').textContent?.includes(tag));
  }
}

const mac = { userAgent: 'Macintosh; Intel Mac OS X 10_15_7', platform: 'MacIntel' };
const linux = { userAgent: 'X11; Linux x86_64', platform: 'Linux x86_64' };
const hints = (architecture: string, bitness = '64') => ({
  getHighEntropyValues: async () => ({ architecture, bitness }),
});
const afterLookup = () => new Promise(resolve => setImmediate(resolve));

test('desktop links agree across the header, hero and installer picker in both languages', async () => {
  for (const [navigator, key] of [
    [windows, 'windows'], [linux, 'linux'],
    [{ ...mac, userAgentData: hints('arm') }, 'apple'],
    [{ ...mac, userAgentData: hints('x86') }, 'intel'],
  ] as const) {
    for (const lang of ['zh', 'en'] as const) {
      const page = openSite(lang, '#download', lang === 'en' ? 'en' : 'root', navigator);
      await afterLookup();
      assertTarget(page, key);
      const url = page.location.href;
      page.click('header [data-download]');
      assert.equal(page.get('dialog').hasAttribute('open'), false);
      assert.equal(page.location.href, url);
      page.click('[data-choose]');
      assert.equal(page.get('[data-download-dialog]').hasAttribute('open'), true);
      page.click('dialog [data-os="linux"]');
      assertTarget(page, 'linux');
      page.click('dialog [data-installer="deb"]');
      assertTarget(page, 'deb');
      assert.equal(page.get('[data-download-dialog]').hasAttribute('open'), false);
      if (lang === 'zh') {
        page.click('#language');
        assertTarget(page, 'deb');
        assert.match(page.get('[data-download]').getAttribute('aria-label')!, /^Download Debian/);
      }
      page.click('#download [data-os="windows"]');
      assertTarget(page, 'windows');
    }
  }
});

test('choosing a mirror preserves a direct GitHub download for the same installer', () => {
  const page = openSite('zh', '#download', 'root', { userAgent: 'iPhone' });
  page.click('header [data-download]');
  page.click('dialog [data-os="mac"]');
  assertTarget(page);
  page.click('dialog [data-mirror="intel"]');
  assertTarget(page, 'intel');
  assert.equal(page.get('[data-download-dialog]').hasAttribute('open'), false);
  assert.match(page.get('[data-quick-mirror]').textContent!, /国内加速.*gh-proxy\.org/);
  page.click('#language');
  assertTarget(page, 'intel');
  assert.match(page.get('[data-quick-mirror]').textContent!, /China mirror.*gh-proxy\.org/);
  assert.match(page.get('dialog [data-mirror="intel"]').getAttribute('aria-label')!, /China mirror.*Intel.*\.dmg/);
  page.click('#download [data-os="linux"]');
  page.click('#download [data-mirror="deb"]');
  assertTarget(page, 'deb');
});

test('a generic Mac UA never decides the chip, and non-desktop and unsupported devices have no default installer', async () => {
  for (const navigator of [
    mac, { ...mac, userAgentData: { getHighEntropyValues: async () => { throw Error('denied'); } } },
    { ...mac, maxTouchPoints: 5 }, { userAgent: 'iPhone; CPU iPhone OS like Mac OS X' },
    { userAgent: 'Android; Linux x86_64' }, { ...linux, userAgentData: { mobile: true } },
    { userAgent: 'Linux aarch64' }, { userAgent: 'Windows NT 10.0; ARM64' },
    { ...linux, userAgentData: hints('arm') }, { ...windows, userAgentData: hints('x86', '32') },
    { ...windows, userAgentData: { getHighEntropyValues: async () => ({}) } },
    { userAgent: 'Windows NT 10.0' }, { userAgent: 'X11; FreeBSD x86_64' }, {},
  ]) {
    const page = openSite('zh', '', 'root', navigator);
    await afterLookup();
    assertTarget(page);
    page.click('.actions [data-download]');
    assert.ok(page.get('[data-download-dialog]').hasAttribute('open'));
    const isMac = 'platform' in navigator && navigator.platform === 'MacIntel' && !('maxTouchPoints' in navigator);
    assert.equal(page.get('dialog [data-system="mac"]').hidden, !isMac);
    if (!isMac) assert.equal(page.document.querySelector('[data-os][aria-pressed="true"]'), null);
    page.click('dialog [data-os="mac"]');
    assertTarget(page);
    assert.match(page.get('dialog [data-t="macHelp"]').textContent!, /关于本机.*Apple.*Intel/);
    page.click('dialog [data-installer="apple"]');
    assertTarget(page, 'apple');
    page.click('#download [data-installer="intel"]');
    assertTarget(page, 'intel');
  }
});

test('delayed client hints and a newer release preserve manual choices and never trigger a file request', async () => {
  const next = releaseFixture('v10.12.3');
  const requests: string[] = [];
  const page = openSite('en', '', 'root', { ...mac, userAgentData: hints('arm') }, async url => {
    requests.push(url);
    return { ok: true, json: async () => next };
  });
  page.click('[data-os="linux"]');
  assertTarget(page, 'linux');
  await afterLookup();
  assert.deepEqual(requests, ['https://api.github.com/repos/Qiuyue-OS/Qiuyue/releases/latest']);
  assertTarget(page, 'linux', next.tag_name);
  for (const link of page.document.querySelectorAll('[data-installer]')) {
    const key = link.getAttribute('data-installer')!;
    const url = installerUrl(key, next.tag_name);
    assert.equal(link.getAttribute('href'), url);
    assert.equal(link.parentElement!.querySelector(`[data-mirror="${key}"]`)?.getAttribute('href'), mirrorRoot + url);
  }
  assert.equal(page.get('dialog [data-notes]').getAttribute('href'), next.html_url);
});

test('rate limits, outages, incomplete or untrusted updates keep the verified links intact', async () => {
  const next = releaseFixture('v10.12.3');
  const [win, ...other] = next.assets;
  for (const data of [
    { ...next, draft: true }, { ...next, prerelease: true }, releaseFixture('v10.12.3-rc1'),
    { ...next, html_url: 'https://example.com/' }, { ...next, assets: other },
    { ...next, assets: [{ ...win, browser_download_url: 'https://example.com/file.exe' }, ...other] },
    { ...next, assets: [{ ...win, state: 'starter' }, ...other] },
    { ...next, assets: [{ ...win, size: 0 }, ...other] },
    { ...next, assets: [win, ...next.assets] }, releaseFixture('v0.0.0'), {}, 429, null,
  ]) {
    const page = openSite('zh', '', 'root', windows, async () => {
      if (!data) throw Error('offline');
      return { ok: data !== 429, status: 429, json: async () => data };
    });
    await afterLookup();
    assertTarget(page, 'windows');
    assert.equal(page.get('[data-notes]').getAttribute('href'), releaseRoot + '/tag/' + fallbackTag);
  }
});

test('a static release refresh verifies each attachment before generating either language', async t => {
  const next = releaseFixture('v10.12.3');
  const checked: string[] = [];
  let wrongName = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.includes('api.github.com/')) return { ok: true, json: async () => next };
    assert.equal(init.method, 'HEAD');
    checked.push(url);
    const name = wrongName ? 'other.exe' : url.split('/').at(-1);
    return {
      ok: true, url: 'https://release-assets.githubusercontent.com/asset',
      headers: new Headers({ 'content-disposition': 'attachment; filename=' + name }),
    };
  });
  const updated = await refreshDownloads(html);
  assert.deepEqual(checked.sort(), next.assets.map(asset => asset.browser_download_url).sort());
  for (const page of [updated, renderEnglishHtml(updated)]) {
    assert.ok(page.includes(next.html_url));
    assert.equal(parseHTML(page).document.querySelector('[data-version]')!.textContent, next.tag_name);
    for (const asset of next.assets) assert.ok(page.includes(mirrorRoot + asset.browser_download_url));
    assert.ok(!page.includes(`/download/${fallbackTag}/`));
  }
  assert.throws(() => staticRelease(updated.replace(mirrorRoot, 'https://example.org/')), /Unexpected mirror/);
  wrongName = true;
  await assert.rejects(refreshDownloads(html), /Installer verification failed/);
});

test('both static pages link directly to desktop downloads and retain the setup deep link', () => {
  for (const page of [html, enHtml]) {
    const { document } = parseHTML(page);
    for (const link of ['[data-t="navDownload"]', '[data-t="ctaDownload"]']) {
      assert.equal(document.querySelector(link)!.closest('a')!.getAttribute('href'), '#download');
    }
    assert.equal(document.querySelectorAll('#download').length, 1);
    assert.equal(document.querySelectorAll('#download [data-os]').length, 3);
    const links = document.querySelectorAll('[data-installer]');
    assert.equal(links.length, 5);
    assert.equal(document.querySelectorAll('[data-mirror]').length, 5);
    assert.match(document.querySelector('.download-sources')!.textContent!, /GitHub.*gh-proxy\.org/);
    for (const link of links) {
      assert.equal(link.closest('[hidden]'), null);
      const key = link.getAttribute('data-installer')!;
      assert.equal(link.getAttribute('href'), installerUrl(key));
      assert.equal(link.getAttribute('target'), null);
      assert.ok(link.hasAttribute('download'));
      const mirror = link.parentElement!.querySelector(`[data-mirror="${key}"]`)!;
      assert.equal(mirror.getAttribute('href'), mirrorRoot + installerUrl(key));
      assert.ok(mirror.hasAttribute('download'));
      assert.equal(mirror.getAttribute('rel'), 'noopener noreferrer');
    }
    assert.equal(document.querySelector('[data-notes]')?.getAttribute('href'), releaseRoot + '/tag/' + fallbackTag);
    assert.ok(document.querySelector('#start .steps'));
  }
});

test('language links follow fragment navigation and history without losing other parameters', () => {
  const en = openSite('en', '#start', 'en');
  en.navigate('hashchange', '?ref=a&ref=b#download');
  assert.equal(en.get('#language').getAttribute('href'), '../?ref=a&ref=b&lang=zh#download');
  en.navigate('popstate', '#memory');
  assert.equal(en.get('#language').getAttribute('href'), '../?ref=a&ref=b&lang=zh#memory');
  const root = openSite();
  root.navigate('hashchange', '?lang=zh&ref=a#download');
  assert.equal(root.get('#language').getAttribute('href'), 'en/?ref=a#download');
  root.click('#language');
  assert.equal(root.location.hash, '#download');
  assert.equal(root.location.searchParams.get('ref'), 'a');
  root.navigate('popstate', '?lang=zh&ref=a#start');
  assert.equal(root.document.documentElement.dataset.lang, 'zh');
  assert.equal(root.get('#language').getAttribute('href'), 'en/?ref=a#start');
});

test('homepage guide and story links follow the chosen language on static entries and after an in-place switch', () => {
  const slugs = ['digital-life-os', 'one-mind', 'ai-companion', 'autonomous-life', 'how-it-works'];
  function verify(document: Document, english: boolean, from: string) {
    const stories = document.querySelector('.top-stories')!;
    assert.equal(new URL(stories.getAttribute('href')!, from).href, base + (english ? 'en/' : '') + 'stories/');
    assert.equal(stories.textContent, english ? 'Stories' : '真实片段');
    const links = [...document.querySelectorAll('[data-guide]')];
    assert.equal(links.length, slugs.length);
    for (const slug of slugs) {
      const link = document.querySelector(`[data-guide="${slug}"]`)!;
      assert.equal(new URL(link.getAttribute('href')!, from).href, base + (english ? 'en/' : '') + 'guides/' + slug + '/');
      assert.equal(/\p{Script=Han}/u.test(link.textContent!), !english);
    }
  }
  verify(parseHTML(html).document, false, base);
  verify(parseHTML(enHtml).document, true, base + 'en/');
  for (const lang of ['en', 'zh'] as const) {
    const page = openSite(lang);
    verify(page.document, lang === 'en', base);
    page.click('#language');
    verify(page.document, lang !== 'en', base);
    verify(openSite(lang, '', 'en').document, lang === 'en', base + 'en/');
  }
});

test('the first screen identifies the product and the demos explain optional setup in each language', () => {
  function check(document: Document, zh: boolean) {
    const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';
    assert.match(text('header .story-position'), zh ? /AI 伙伴.*开源操作系统/ : /open-source OS for AI companions/);
    assert.ok(document.querySelector('header [data-download]'));
    assert.match(text('.recall-card .recall-note'), zh
      ? /自动回忆默认关闭.*自行接入向量模型/ : /Automatic recall is off until you connect an embedding model/);
    const guide = document.querySelector('.recall-card .recall-note a')!;
    assert.equal(decodeURI(guide.getAttribute('href')!), 'https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/' +
      (zh ? 'usage.zh.md#语义记忆-embedding' : 'usage.md#semantic-memory-embedding'));
    assert.match(text('[data-app="drawing"]'), zh ? /接入绘图模型/ : /connect an image model/i);
    assert.match(text('[data-app="web-search"]'), zh ? /设置搜索服务/ : /set up a search provider/i);
    assert.match(text('#lt-online'), zh ? /添加应用/ : /add apps/i);
  }
  for (const lang of ['zh', 'en'] as const) {
    check(parseHTML(lang === 'zh' ? html : enHtml).document, lang === 'zh');
    const page = openSite(lang, '', lang === 'zh' ? 'root' : 'en');
    check(page.document, lang === 'zh');
    page.click('#language');
    check(page.document, lang !== 'zh');
  }
});

test('the phone layout omits the duplicate capture and keeps the interactive day', () => {
  const css = readFileSync(new URL('styles.css', site), 'utf8');
  assert.match(css, /@media \(max-width: 760px\)\s*\{[^@]*#life \.product\s*\{\s*display: none;/);
  for (const page of [html, enHtml]) {
    const { document } = parseHTML(page);
    assert.ok(document.querySelector('#life .product [data-hero-desktop]'));
    assert.ok(document.querySelector('#life [role="tab"][aria-controls="day-card"]'));
    assert.equal(document.querySelectorAll('#life #day-card [data-entry]').length, 7);
    assert.equal(document.querySelector('#life .product #day-card'), null);
  }
});

test('the three-day sample keeps the photo, sketch and cover local, reversible and bilingual', async () => {
  for (const language of ['zh', 'en'] as const) {
    const requests: string[] = [];
    const entry = language === 'zh' ? 'root' : 'en';
    const page = openSite(language, '#playground', entry, windows, async url => {
      requests.push(url);
      throw Error('offline');
    });
    const { get, document, click, location, localStorageWrites } = page;
    const checkDay = (day: number, art: string) => {
      assert.equal(get('#playground').dataset.day, String(day));
      assert.equal(get('[data-current-day]').textContent, '0' + day);
      assert.equal(document.querySelectorAll('[data-art]:not([hidden])').length, 1);
      assert.equal(get('[data-art]:not([hidden])').dataset.art, art);
      assert.equal(document.querySelectorAll('[data-scene]:not([hidden])').length, 1);
      assert.equal(get('[data-scene]:not([hidden]) .story-title').dataset.lines, art);
      assert.equal(document.querySelectorAll('[data-page][aria-current="step"]').length, 1);
      assert.equal(get('[data-page][aria-current]').dataset.aria, 'day' + day);
      assert.equal(get('[data-prev]').getAttribute('aria-disabled'), String(day === 1));
      assert.equal(get('.story-get').hidden, day !== 3);
    };
    assert.match(get('.story-note').textContent!, language === 'zh' ? /示例.*无需上传/ : /Sample.*No upload/);
    assert.equal(document.querySelector('#playground :is(form, textarea, input, [contenteditable])'), null);
    assert.ok(get('[data-story-fallback]').hidden);
    click('[data-prev]');
    checkDay(1, 'photo');
    click('[data-art="photo"]');
    assert.ok(get('[data-art-view]').hasAttribute('open'));
    assert.ok(get('[data-adjust]').hidden);
    assert.equal(document.querySelectorAll('[data-pair] img').length, 1);
    click('[data-close-art]');
    click('[data-turn]');
    checkDay(2, 'sketch');
    assert.match(get('.story-note').textContent!, language === 'zh' ? /接入绘图模型/ : /needs an image model/);
    click('[data-art="sketch"]');
    assert.equal(get('[data-pair] img + img').dataset.alt, 'sketch');
    click('[data-close-art]');
    click('[data-prev]');
    checkDay(1, 'photo');
    click('[data-next]');
    checkDay(2, 'sketch');
    click('[data-turn]');
    checkDay(3, 'cover');
    assert.equal(get('.story-get').getAttribute('href'), '#download');
    assert.equal(get('[data-turn]').getAttribute('aria-haspopup'), 'dialog');
    click('[data-turn]');
    assert.ok(get('[data-art-view]').hasAttribute('open'));
    assert.equal(get('[data-adjust]').hidden, false);
    assert.deepEqual([...document.querySelectorAll('[data-pair] img')].map(img => img.getAttribute('data-alt')), ['photo', 'cover']);
    const slider = get('#art-mix') as HTMLInputElement;
    for (const position of ['0', '74', '100']) {
      slider.value = position;
      slider.dispatchEvent(new document.defaultView!.Event('input'));
      assert.equal(get('[data-pair]').style.getPropertyValue('--mix'), position + '%');
      assert.ok(slider.getAttribute('aria-valuetext')?.includes(position + '%'));
    }
    click('[data-close-art]');
    assert.equal(get('[data-art-view]').hasAttribute('open'), false);
    click('[data-next]');
    checkDay(1, 'photo');
    click('[data-aria="day2"]');
    checkDay(2, 'sketch');
    await afterLookup();
    assert.deepEqual(localStorageWrites, []);
    assert.deepEqual(requests, ['https://api.github.com/repos/Qiuyue-OS/Qiuyue/releases/latest']);
    click('#language');
    checkDay(2, 'sketch');
    assert.match(get('.story-note').textContent!, language === 'zh' ? /needs an image model/ : /接入绘图模型/);
    assert.equal(location.hash, '#playground');
    assert.match(get('[data-turn]').textContent!, language === 'zh' ? /day three/ : /第三天/);
    assert.match(get('[data-art="sketch"] img').getAttribute('alt')!, language === 'zh' ? /blue pencil/ : /蓝色铅笔/);
    assertTarget(page, 'windows');
  }
});

function openScrollingHome() {
  const view = {
    innerHeight: 800, scrollY: 0,
    scrollTo({ top }: ScrollToOptions) { this.scrollY = top!; },
    requestAnimationFrame(step: FrameRequestCallback) { step(performance.now() + 500); return 0; },
  };
  const { document, get } = openSite('zh', '', 'root', windows, undefined, view);
  const win = document.defaultView!;
  const header = get('[data-top]');
  const sections = [...document.querySelectorAll<HTMLElement>('main > section')];
  const rect = header.getBoundingClientRect();
  header.getBoundingClientRect = () => ({ ...rect, height: 80, bottom: 80 });
  const positions = [0, 800, 1600, 2320, 3040, 3760, 4480, 5200];
  const heights = [800, 800, 720, 720, 720, 720, 720, 720];
  sections.forEach((section, index) => {
    section.getBoundingClientRect = () => {
      const top = positions[index]! + (index > 1 ? 80 : 0) - view.scrollY;
      return { ...rect, top, bottom: top + heights[index]!, height: heights[index]! };
    };
  });
  Object.defineProperty(document.documentElement, 'scrollHeight', { get: () => positions.at(-1)! + 920 });
  let now = 0;
  function wheel(selector: string, deltaY: number, delay = 600, options = {}) {
    now += delay;
    const event = new win.Event('wheel', { bubbles: true, cancelable: true });
    get(selector).dispatchEvent(Object.assign(event, { deltaX: 0, deltaY, timeStamp: now, ...options }));
    win.dispatchEvent(new win.Event('scroll'));
    return event.defaultPrevented;
  }
  return { view, wheel, positions, heights, header, sections, get };
}

test('wheel turns through every homepage section and back, including the footer', () => {
  const { view, wheel, positions, header, sections } = openScrollingHome();
  for (let i = 1; i < sections.length; i++) {
    assert.ok(wheel('#' + sections[i - 1]!.id, 90));
    assert.equal(view.scrollY, positions[i], sections[i]!.id);
    assert.equal(header.classList.contains('dark'), [1, 7].includes(i));
    assert.ok(wheel('[data-top]', 12, 30));
    assert.equal(view.scrollY, positions[i], 'trackpad momentum');
  }
  assert.ok(wheel('#start', 90));
  assert.equal(view.scrollY, 5320);
  assert.equal(wheel('#docs', 90), false);
  for (let i = sections.length - 1; i >= 0; i--) {
    assert.ok(wheel(i === sections.length - 1 ? '#docs' : '#' + sections[i + 1]!.id, -90));
    assert.equal(view.scrollY, positions[i], sections[i]!.id);
    assert.equal(header.classList.contains('dark'), [1, 7].includes(i));
  }
  assert.ok(wheel('#playground', 90));
  assert.equal(view.scrollY, 800);
});

test('returning from below snaps to the product even with the pointer over the following section', () => {
  const { view, wheel } = openScrollingHome();
  view.scrollY = 859;
  assert.ok(wheel('#life', -120));
  assert.equal(view.scrollY, 800);
  assert.ok(wheel('[data-top]', -90));
  assert.equal(view.scrollY, 0);
});

test('a jump to a different section ends the previous wheel gesture', () => {
  const { view, wheel } = openScrollingHome();
  view.scrollY = 1600;
  assert.ok(wheel('#life', -120));
  assert.equal(view.scrollY, 800);
  view.scrollY = 1600;
  assert.ok(wheel('#life', -120, 100));
  assert.equal(view.scrollY, 800);
});

test('tall sections remain readable in both directions after content expands', () => {
  const { view, wheel, positions, heights } = openScrollingHome();
  heights[2]! += 1000;
  for (let i = 3; i < positions.length; i++) positions[i]! += 1000;
  view.scrollY = 1600;
  for (const y of [2100, 2600, 3320, 2600, 2100, 1600, 800]) {
    assert.ok(wheel('[data-top]', Math.sign(y - view.scrollY) * 100));
    assert.equal(view.scrollY, y);
  }
});

test('wheel paging leaves modified, horizontal, dialog and editor input alone', () => {
  const { wheel, get } = openScrollingHome();
  assert.equal(wheel('#playground', 90, 100, { ctrlKey: true }), false);
  assert.equal(wheel('#playground', 5, 200, { deltaX: 20 }), false);
  assert.equal(wheel('[data-editor]', 90), false);
  get('[data-art-view]').setAttribute('open', '');
  assert.equal(wheel('#playground', 90), false);
});

test('only a single horizontal swipe turns the story, in either direction', () => {
  const { document, get } = openSite('zh', '#playground');
  const swipe = (dx: number, dy: number, fingers = 1) => {
    const target = get('.print:not([hidden])');
    const start = new document.defaultView!.Event('touchstart', { bubbles: true });
    target.dispatchEvent(Object.assign(start, { touches: Array(fingers).fill({ clientX: 150, clientY: 200 }) }));
    const end = new document.defaultView!.Event('touchend', { bubbles: true });
    target.dispatchEvent(Object.assign(end, { changedTouches: [{ clientX: 150 + dx, clientY: 200 + dy }] }));
    return get('#playground').dataset.day;
  };
  assert.equal(swipe(-90, 4), '2');
  assert.equal(swipe(-80, 180), '2');
  assert.equal(swipe(-90, 0, 2), '2');
  assert.equal(swipe(5, 0), '2');
  assert.equal(swipe(90, 0), '1');
  assert.equal(get('[data-art-view]').hasAttribute('open'), false);
});

test('story keyboard navigation is scoped to the story and follows the active print', () => {
  const { document, get } = openSite('en', '#playground');
  function press(selector: string, key: string) {
    const event = new document.defaultView!.Event('keydown', { bubbles: true, cancelable: true });
    get(selector).dispatchEvent(Object.assign(event, { key }));
    return event.defaultPrevented;
  }
  assert.equal(press('[data-editor]', 'ArrowRight'), false);
  assert.equal(get('#playground').dataset.day, '1');
  const focused: string[] = [];
  for (const print of document.querySelectorAll<HTMLElement>('[data-art]')) {
    print.addEventListener('focus', () => {
      assert.equal(print.hidden, false);
      focused.push(print.dataset.art!);
    });
  }
  assert.ok(press('[data-art="photo"]', 'ArrowRight'));
  assert.ok(press('[data-art="sketch"]', 'End'));
  assert.ok(press('[data-art="cover"]', 'ArrowLeft'));
  assert.ok(press('[data-art="sketch"]', 'Home'));
  assert.deepEqual(focused, ['sketch', 'cover', 'sketch', 'photo']);
  assert.equal(get('[data-art-view]').hasAttribute('open'), false);
});

test('bilingual demos show actions, provenance and recall without tool names, enums or internal IDs', () => {
  const debug = /[a-z0-9_]+__[a-z_]+|operator_correction|memory_revision|[em]:[0-9a-f]{8}-|data-(?:memory|source)-id|factMemoryId|记忆 ID|Memory ID|>message<|>web-reader</;
  for (const file of ['index.html', 'en/index.html', 'i18n.js', 'app.js', 'llms.txt', 'llms-full.txt']) {
    assert.doesNotMatch(readFileSync(new URL(file, site), 'utf8'), debug, file);
  }
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh';
    const { document, get, click } = openSite(language);
    const original = zh ? '终于到家了 累瘫' : 'Finally home, completely wiped';
    const checkDemo = (doc: Document) => {
      const text = (selector: string) => doc.querySelector(selector)!.textContent!;
      assert.equal(text('[data-t="xrayReply"]'), zh ? '在群里回复了阿遥' : 'Replied to Yao in the group');
      assert.equal(text('[data-t="recallReply"]'), zh ? '已回复小林' : 'Replied to Lin');
      assert.equal(text('[data-t="sourceText"]'), original);
      assert.equal(text('#mp-source time'), '12-23 22:03');
      assert.equal(text('[data-t="sourceActor"]'), zh ? '小林' : 'Lin');
      assert.equal(text('[data-t="sourceConv"]'), zh ? '周末小分队' : 'Weekend Crew');
      assert.equal(text('.facts dd'), zh ? '自然想起 0 · 主动检索 0' : 'Spontaneous 0 · Deliberate 0');
      assert.equal(doc.querySelectorAll('.facts dt, .facts dd').length, 2);
      assert.equal(doc.querySelectorAll('#mp-source code, #xray code, .recall-card code').length, 0);
      assert.doesNotMatch(doc.body.innerHTML, debug);
    };
    checkDemo(parseHTML(zh ? html : enHtml).document);
    checkDemo(document);
    for (const edit of ['First edit', 'Second edit']) {
      click('[data-act="correct"]');
      const editor = get('[data-editor]') as HTMLTextAreaElement;
      editor.value = edit;
      editor.dispatchEvent(new document.defaultView!.Event('input'));
      get('#mp-correct').dispatchEvent(new document.defaultView!.Event('submit', { cancelable: true }));
      click('[data-act="source"]');
      assert.equal(get('[data-sources="n"] .tag').textContent, zh ? '修正记录' : 'Correction');
      assert.equal(get('[data-sources="n"] .source-text').textContent, edit);
      assert.equal(get('[data-t="sourceText"]').textContent, original);
      assert.equal(get('[data-content]').textContent, edit);
      checkDemo(document);
    }
    click('#language');
    assert.equal(get('[data-content]').textContent, 'Second edit');
    assert.equal(get('[data-sources="n"] .tag').textContent, zh ? 'Correction' : '修正记录');
    const shareImage = origin + 'assets/social-preview' + (zh ? '' : '-zh') + '.png';
    for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
      assert.equal(get(selector).getAttribute('content'), shareImage);
    }
    for (const selector of ['meta[property="og:description"]', 'meta[name="twitter:description"]']) {
      assert.doesNotMatch(get(selector).getAttribute('content')!, debug);
    }
    assert.doesNotMatch(document.body.innerHTML, debug);
    click('[data-act="retire"]');
    click('[data-confirm="retire"]');
    click('[data-act="source"]');
    assert.equal(get('#mp-source').hidden, false);
    click('[data-act="restore"]');
    click('[data-confirm="restore"]');
    assert.equal(get('[data-content]').textContent, 'Second edit');
    assert.equal(document.querySelectorAll('.version.old').length, 2);
    click('[data-reset]');
    assert.doesNotMatch(document.body.innerHTML, debug);
  }
});

test('retiring and restoring move focus to a visible next action and keep the status message', () => {
  for (const lang of ['zh', 'en'] as const) {
    const { document, click, get } = openSite(lang);
    const focus: string[] = [];
    for (const sel of ['[data-act="source"]', '[data-reset]']) {
      get(sel).addEventListener('focus', () => {
        assert.equal(get(sel).closest('[hidden]'), null);
        focus.push(sel);
      });
    }
    click('[data-act="retire"]');
    click('[data-confirm="retire"]');
    assert.ok(get('[role="status"][data-status]').textContent);
    click('[data-act="restore"]');
    click('[data-confirm="restore"]');
    assert.ok(document.querySelector('[role="status"][data-status]')?.textContent);
    click('[data-reset]');
    assert.deepEqual(focus, ['[data-act="source"]', '[data-act="source"]', '[data-act="source"]']);
  }
});

function published(relative: string, fromBase = base) {
  const url = new URL(relative, fromBase);
  assert.ok(url.href.startsWith(base), `Asset escapes the publishing directory: ${relative}`);
  const relPath = url.href.slice(base.length).split('#')[0]!.split('?')[0]!;
  const target = relPath === '' || relPath.endsWith('/') ? `${relPath}index.html` : relPath;
  assert.ok(existsSync(new URL(target, site)), `Missing asset: ${relative} -> ${target}`);
}

function publishedSiteUrl(siteUrl: string) {
  assert.ok(siteUrl.startsWith(origin), `Expected canonical site URL under ${origin}: ${siteUrl}`);
  const rel = siteUrl.slice(origin.length).split('#')[0]!.split('?')[0]!;
  const target = rel === '' || rel.endsWith('/') ? `${rel}index.html` : rel;
  assert.ok(existsSync(new URL(target, site)), `Site URL does not map to a file in website/: ${siteUrl}`);
}

test('the self-hosted Chinese title uses a WOFF2 subset covering the published headings', () => {
  const css = readFileSync(new URL('fonts.css', site), 'utf8');
  const serif = css.match(/@font-face\s*\{[^}]*font-family:\s*'QY Serif';[^}]*\}/)?.[0];
  assert.ok(serif);
  assert.match(serif, /src:\s*url\('assets\/fonts\/song-sc\.woff2'\) format\('woff2'\);/);
  const bytes = readFileSync(new URL('assets/fonts/song-sc.woff2', site));
  assert.equal(bytes.toString('ascii', 0, 4), 'wOF2');
  assert.equal(bytes.readUInt32BE(8), bytes.length);
  const font = createRequire(import.meta.url)('fontkit').create(bytes);
  assert.equal(font.postscriptName, 'NotoSerifCJKsc-Regular');
  const { document } = openSite('zh');
  const headings = document.querySelectorAll('h1, h2, .story-title, .story-line, .story-turn, .print-caption, .tagline, .personas h3, .get h3');
  const chars = new Set([...headings].map(node => node.textContent!.trim()).join(''));
  assert.ok(chars.has('操') && chars.has('作'));
  assert.deepEqual([...chars].filter(char => !font.hasGlyphForCodePoint(char.codePointAt(0))), []);
});

test('Chinese hero, memory and download copy is covered by the self-hosted fonts', () => {
  const { document } = openSite('zh');
  const copy = [...document.querySelectorAll('.story, .art-view, .lead, [data-phrases="memBody"], [data-picker], .download-info, [data-download], #way-docker, #xray, [data-memo], .recall-card, .chat, [data-day-list]')]
    .map(node => node.textContent).join('');
  for (const name of ['sans-sc', 'sans-bold-sc']) {
    const font = createRequire(import.meta.url)('fontkit').openSync(fileURLToPath(new URL(`assets/fonts/${name}.woff2`, site)));
    const chars = new Set(copy.match(/[\u3400-\u9fff]/gu));
    assert.deepEqual([...chars].filter(char => !font.hasGlyphForCodePoint(char.codePointAt(0))), []);
  }
});

test('language links work on first paint, follow navigator.languages, and do not write storage on auto-detect', () => {
  const { document } = parseHTML(html);
  const script = document.querySelector('head script:not([src]):not([type])')!.textContent!;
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
  assert.deepEqual(boot('', undefined, false, '', []), { lang: 'zh-CN', dataLang: 'zh' });
  assert.deepEqual(boot('', 'en', true, '', []), { lang: 'zh-CN', dataLang: 'zh' });
  assert.deepEqual(boot('', 'en', false, '', []), { lang: 'en', dataLang: 'en' });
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

test('the static entry and its language and installer links stay usable if a module fails to load', () => {
  for (const [source, search, expected] of [[html, '', 'zh'], [enHtml, '?lang=zh', 'en']] as const) {
    const { document, window } = parseHTML(source);
    const script = document.querySelector('head script:not([src]):not([type])')!.textContent!;
    runInNewContext(script, { document, location: { search }, URLSearchParams, navigator: { language: 'en-US' } });
    assert.notEqual(document.documentElement.dataset.lang, expected);
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    assert.equal(document.documentElement.dataset.lang, expected);
    assert.equal(document.documentElement.dataset.i18nReady, '1');
    assert.ok(document.querySelector('#language[href]'));
    assert.ok(document.querySelector('#playground [data-story-fallback][href="#product"]:not([hidden])'));
    assert.ok(document.querySelector('#playground [data-turn][hidden]'));
    assert.ok(document.querySelector('#playground .story-controls[hidden]'));
    assert.equal(document.querySelectorAll('[data-installer][href]').length, 5);
  }
});

test('both homepages and search references describe SillyTavern import in neutral language', () => {
  const card = /SillyTavern (?:角色卡|character card).*PNG \/ CHARX/;
  const banned = /她|\b(?:she|her|hers)\b|本地优先|local-first|本地示例|不代表|不能证明/i;
  for (const content of [html, enHtml, ...['llms.txt', 'llms-full.txt'].map(path => readFileSync(new URL(path, site), 'utf8'))]) {
    assert.doesNotMatch(content, banned);
    assert.match(content, card);
  }
  const page = openSite('zh');
  for (const source of [html, enHtml]) {
    const { document } = parseHTML(source);
    const heading = document.querySelector('#persona strong')!.textContent!;
    assert.match(heading, card);
    assert.equal(page.get('#persona strong').textContent, heading);
    assert.doesNotMatch(page.document.body.textContent!, banned);
    page.click('#language');
  }
});

test('localized search copy and page metadata agree with and without JavaScript and keep the original canonical', () => {
  for (const entry of ['root', 'en'] as const) {
    const source = entry === 'root' ? html : enHtml;
    const { document } = parseHTML(source);
    const canonical = entry === 'root' ? origin : origin + 'en/';
    for (const lang of ['zh', 'en'] as const) {
      const page = openSite(lang, '', entry);
      const localized = parseHTML(lang === 'zh' ? html : enHtml).document;
      assert.equal(page.document.title, localized.title);
      assert.equal(localized.title, pageTitles[lang]);
      assert.equal(localized.querySelector('.tagline')!.textContent!, lang === 'zh'
        ? '人设由你写，日子由 TA 过。' : 'You write the persona. They live the days.');
      assert.equal(localized.querySelector('.lead')!.textContent, lang === 'zh'
        ? '从 QQ 到 Discord，陪你聊天的还是同一个 AI 伙伴，有自己的个性和经历。'
        : 'Whether you chat on QQ or Discord, it’s the same AI companion, shaped by their own experiences.');
      assert.match(localized.querySelector('[data-phrases="memBody"]')!.textContent!, lang === 'zh'
        ? /在 QQ.*茉莉花茶.*关联你的 QQ 和 Discord 账号后.*换到 Discord.*长期记忆/
        : /on QQ.*jasmine tea.*Link your QQ and Discord accounts.*on Discord.*long-term memories/);
      assert.match(localized.querySelector('[data-phrases="appsBody"]')!.textContent!, /QQ.*Discord.*Telegram/);
      for (const selector of ['.tagline', '.lead', '[data-phrases="memBody"]', '[data-phrases="appsBody"]', 'h1']) {
        assert.equal(page.get(selector).textContent, localized.querySelector(selector)!.textContent);
      }
      assert.equal(page.get('link[rel="canonical"]').getAttribute('href'), canonical);
      assert.equal(page.get('meta[property="og:url"]').getAttribute('content'), canonical);
      const description = localized.querySelector('meta[name="description"]')!.getAttribute('content')!;
      assert.match(description, lang === 'zh'
        ? /同一个 AI 伙伴.*不同应用.*经历/ : /one AI companion.*experiences.*apps/);
      for (const selector of ['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]']) {
        assert.equal(localized.querySelector(selector)!.getAttribute('content'), description);
        assert.equal(page.get(selector).getAttribute('content'), description);
      }
      const jsonLd = 'script[type="application/ld+json"]';
      const graph = JSON.parse(page.get(jsonLd).textContent!)['@graph'];
      const webPage = graph.find((item: Record<string, string>) => item['@type'] === 'WebPage');
      assert.equal(webPage.url, canonical);
      assert.equal(webPage.inLanguage, localized.documentElement.lang);
      assert.equal(webPage.name, localized.title);
      assert.equal(webPage.description, description);
      assert.equal(page.get('#language').getAttribute('hreflang'), lang === 'zh' ? 'en' : 'zh-CN');
      const link = new URL(page.get('#language').getAttribute('href')!, page.location);
      assert.equal(link.href, lang === 'en' ? base + '?lang=zh' : base + 'en/');
      if (entry === 'root' ? lang === 'zh' : lang === 'en') {
        assert.deepEqual(graph, JSON.parse(document.querySelector(jsonLd)!.textContent!)['@graph']);
      }
    }
  }
});

test('the static site preserves SEO infrastructure, local story assets and localized links', () => {
  for (const infra of [
    '.nojekyll',
    '238270067dd21dbb5f8a34c6bc058f14.txt',
    'BingSiteAuth.xml',
    'google6703d08259b33ed3.html',
    'docker-compose.yml',
    'install.sh',
    'robots.txt',
    'sitemap.xml',
    'llms.txt',
    'llms-full.txt',
    'en/index.html',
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
  for (const id of ['top', 'main', 'playground', 'product', 'life', 'group', 'memory', 'persona', 'apps', 'start', 'docs']) {
    get('#' + id);
  }

  // Only the illustrated story and the localized Life Chronicle capture need images.
  const storyAssets = [...document.querySelectorAll('#playground img:not(.moon)')].map(img => img.getAttribute('src'));
  assert.deepEqual(storyAssets, ['evening-desk', 'evening-photo', 'evening-sketch', 'evening-cover', 'portrait']
    .map(name => 'assets/' + name + '.webp'));
  assert.equal(get('.desk').getAttribute('fetchpriority'), 'high');
  assert.equal(get('.product img').getAttribute('loading'), 'lazy');
  assert.equal(document.querySelectorAll('main > section:not(.story):not(#life) :is(img, picture, canvas)').length, 0);

  // Stylesheets reference only local existing assets and have zero @import.
  for (const stylesheet of document.querySelectorAll('link[rel=stylesheet]')) {
    const href = stylesheet.getAttribute('href')!;
    published(href);
    const css = readFileSync(new URL(href, site), 'utf8');
    for (const match of css.matchAll(/url\(['"]?([^)'"]+)/g)) published(match[1]!);
    assert.doesNotMatch(css, /@import/);
  }

  // Chinese title consistency and code block non-overlapping grid layout.
  assert.equal(get('#h1').textContent, '开源数字生命操作系统');
  assert.doesNotMatch(html, /数字生命系统/);
  assert.doesNotMatch(readFileSync(new URL('i18n.js', site), 'utf8'), /数字生命系统/);

  const mainCss = readFileSync(new URL('styles.css', site), 'utf8');
  const labelRule = /^\.label\s*\{([^}]+)\}/m.exec(mainCss)?.[1] ?? '';
  assert.match(labelRule, /align-items:\s*center\b/, 'section numbers and their decorative lines must be centered with the label text');

  const codeRule = /\.code\s*\{([^}]+)\}/.exec(mainCss)?.[1] ?? '';
  assert.match(codeRule, /display:\s*grid/, '.code must reserve a dedicated track for the copy button');
  const paddingToken = /padding:\s*var\((--space-[\w-]+)\)/.exec(codeRule)?.[1];
  assert.ok(paddingToken, '.code top padding uses the shared spacing scale');
  const padMatch = new RegExp(paddingToken + ':\\s*(\\d+)px;').exec(mainCss);
  assert.ok(padMatch && Number(padMatch[1]) <= 20, `.code top padding must stay compact (got ${padMatch?.[0]})`);
  const copyRule = /\.copy\s*\{([^}]+)\}/.exec(mainCss)?.[1] ?? '';
  assert.doesNotMatch(copyRule, /position:\s*absolute/, '.copy must not float over code text');
  for (const codeEl of document.querySelectorAll('.code [data-code]')) {
    assert.doesNotMatch(codeEl.textContent!, /^\s*\n/, 'code block must not start with a blank line');
  }

  // Canonical and hreflang alternates point to real static canonical URLs.
  assert.equal(get('link[rel="canonical"]').getAttribute('href'), 'https://qiuyue-os.github.io/');
  assert.equal(get('link[rel="alternate"][hreflang="zh-CN"]').getAttribute('href'), 'https://qiuyue-os.github.io/');
  assert.equal(get('link[rel="alternate"][hreflang="en"]').getAttribute('href'), 'https://qiuyue-os.github.io/en/');
  assert.equal(get('link[rel="alternate"][hreflang="x-default"]').getAttribute('href'), 'https://qiuyue-os.github.io/');

  // Check both ZH and EN metadata, assets, repo links, and absence of defensive disclaimers.
  const disclaimer = /本地示例|假设|不代表|不能证明|不能说明|仅供|示意|local example|assuming|manually linked|does not prove|doesn't prove|does not represent|for illustration|placeholder/i;
  for (const language of ['zh', 'en'] as const) {
    assert.equal(document.documentElement.dataset.lang, language);
    assert.equal(document.title, pageTitles[language]);
    assert.equal(document.querySelectorAll('h1').length, 1);
    assert.equal(get('h1').textContent, language === 'zh' ? '开源数字生命操作系统' : 'An open-source Digital Life OS');
    const graph = JSON.parse(get('script[type="application/ld+json"]').textContent!)['@graph'];
    assert.equal(graph.find((node: Record<string, string>) => node['@type'] === 'WebPage').name, document.title);
    assert.equal(get('meta[property="og:title"]').getAttribute('content'), document.title);
    assert.equal(get('meta[name="twitter:title"]').getAttribute('content'), document.title);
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

test('Docker installs with one copy in either language and keeps the manual Compose steps separate', () => {
  const image = 'ghcr.io/qiuyue-os/qiuyue:latest';
  for (const entry of ['root', 'en'] as const) {
    const lang = entry === 'root' ? 'zh' : 'en';
    const copied: string[] = [];
    const page = openSite(lang, '#start', entry, { ...windows, clipboard: { writeText: (s: string) => copied.push(s) } });
    const command = (zh: boolean) => `curl -fsSL ${origin}install.sh | sh${zh ? ' -s -- zh' : ''}`;
    const { document } = parseHTML(entry === 'root' ? html : enHtml);
    assert.equal(document.querySelector('[data-code="docker"]')!.textContent, command(lang === 'zh'));
    for (const zh of [lang === 'zh', lang !== 'zh']) {
      const docker = page.get('#way-docker');
      assert.equal(docker.querySelector('a[href$="/pkgs/container/qiuyue"]')!.textContent, image);
      assert.equal(new URL(page.get('[data-compose]').getAttribute('href')!, page.location).href, base + 'docker-compose.yml');
      page.click('#way-docker > .code [data-copy]');
      assert.equal(copied.pop(), command(zh));
      page.click('#way-docker details [data-copy]');
      assert.equal(copied.pop(), `docker pull ${image}\n${zh ? 'QIUYUE_LANG=zh ' : ''}docker compose up -d qiuyue-webui\ndocker compose logs -f qiuyue-webui`);
      page.click('#language');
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

    // Memory card: source -> weaken -> correct twice -> reset -> retire -> restore
    assert.equal(get('[data-panel="source"]').hidden, false);
    assert.equal(get('[data-source-count]').textContent, '(1)');
    assert.equal(document.querySelector('[data-act="forget"]'), null);
    const original = get('[data-content]').textContent;
    click('[data-act="weaken"]');
    click('#mp-weaken [data-cancel]');
    assert.equal(get('[data-foot]').hidden, true);
    click('[data-act="weaken"]');
    click('[data-confirm="weaken"]');
    assert.equal(get('[data-state]').textContent, language === 'zh' ? '已淡化' : 'Weakened');
    assert.equal(get('[data-content]').textContent, original);

    click('[data-act="correct"]');
    const editor = get('[data-editor]') as unknown as HTMLTextAreaElement;
    assert.equal((get('[data-save]') as unknown as HTMLButtonElement).disabled, true);
    editor.value = language === 'zh' ? '嘴上喊累，其实是想有人陪着说两句。' : 'Says they are exhausted, mostly wants some company.';
    editor.dispatchEvent(new document.defaultView!.Event('input'));
    assert.equal((get('[data-save]') as unknown as HTMLButtonElement).disabled, false);
    get('[data-panel="correct"]').dispatchEvent(new document.defaultView!.Event('submit', { cancelable: true }));
    assert.equal(get('[data-source-count]').textContent, '(2)');
    assert.equal(get('[data-history]').hidden, false);

    click('[data-act="correct"]');
    editor.value = language === 'zh' ? '嘴上喊累，想有人陪着聊几句。' : 'Says they are exhausted, really wants casual company.';
    editor.dispatchEvent(new document.defaultView!.Event('input'));
    get('[data-panel="correct"]').dispatchEvent(new document.defaultView!.Event('submit', { cancelable: true }));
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
    assert.equal(get('[data-act="weaken"]').hidden, true);
    assert.equal(get('[data-act="restore"]').hidden, false);
    click('[data-act="restore"]');
    click('[data-confirm="restore"]');
    assert.equal(get('[data-memo]').classList.contains('is-retired'), false);
    assert.equal(get('[data-content]').textContent, original);
    assert.equal(get('[data-act="weaken"]').hidden, false);
    assert.equal(get('[data-act="restore"]').hidden, true);
    click('[data-reset]');

    // Install OS & deploy tabs + localized commands
    for (const os of ['windows', 'linux', 'mac']) {
      click(`[data-os="${os}"]`);
      assert.equal(get(`#download [data-os="${os}"]`).getAttribute('aria-pressed'), 'true');
      assert.equal(get(`#download [data-system="${os}"]`).hidden, false);
      assert.match(get('[data-first]').textContent!, /SHA256SUMS\.txt/);
      if (os === 'windows') {
        assert.match(get('[data-first]').textContent!, language === 'zh' ? /解压全部文件/ : /extract all files/);
      }
    }
    click('[data-way="source"]');
    assert.equal(get('#way-source').hidden, false);
    assert.equal(get('#way-docker').hidden, true);
    if (language === 'zh') {
      assert.match(get('[data-code="source"]').textContent!, /init --lang zh/);
    } else {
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

test('static English entry website/en/index.html stays in sync, serves full English HTML without JS, and works interactively', () => {
  // Deterministic single-source generation prevents drift from index.html + i18n.js.
  assert.equal(
    enHtml,
    renderEnglishHtml(html),
    'website/en/index.html is out of sync; run `node scripts/build-website-en.mjs`',
  );
  assert.ok(enHtml.endsWith('</html>\n'), 'The English page must end with a single LF.');
  for (const ending of ['', '\n', '\r\n\r\n']) {
    assert.equal(renderEnglishHtml(html.trimEnd() + ending), enHtml);
  }
  assert.equal(renderEnglishHtml(html.replace(/\r?\n/g, '\r\n')), enHtml);

  // Boot script on /en/ stays English regardless of browser language or saved zh, unless ?lang=zh is explicit.
  const { document: enBootDoc } = parseHTML(enHtml);
  const enBootScript = enBootDoc.querySelector('head script:not([src]):not([type])')!.textContent!;
  const bootEn = (search: string, saved?: string, navLang = 'zh-CN') => {
    enBootDoc.documentElement.setAttribute('data-i18n-ready', '1');
    let wrote = false;
    runInNewContext(enBootScript, {
      location: { search },
      document: enBootDoc,
      URLSearchParams,
      localStorage: { getItem: () => saved, setItem() { wrote = true; } },
      navigator: { language: navLang, languages: [navLang] },
    });
    assert.equal(wrote, false);
    return {
      lang: enBootDoc.documentElement.lang,
      dataLang: enBootDoc.documentElement.dataset.lang,
      ready: enBootDoc.documentElement.dataset.i18nReady ?? '',
    };
  };
  assert.deepEqual(bootEn('', 'zh', 'zh-CN'), { lang: 'en', dataLang: 'en', ready: '1' });
  assert.deepEqual(bootEn('?lang=en', 'zh', 'zh-CN'), { lang: 'en', dataLang: 'en', ready: '1' });
  assert.deepEqual(bootEn('?lang=zh', 'en', 'en-US'), { lang: 'zh-CN', dataLang: 'zh', ready: '' });

  // Static HTML audit (without running any JS!) on both / and /en/.
  const disclaimer = /本地示例|假设|不代表|不能证明|不能说明|仅供|示意|local example|assuming|manually linked|does not prove|doesn't prove|does not represent|for illustration|placeholder/i;
  for (const [entry, rawHtml, expected] of [
    ['root', html, {
      htmlLang: 'zh-CN',
      canonical: 'https://qiuyue-os.github.io/',
      ogLocale: 'zh_CN',
      ogLocaleAlt: 'en_US',
      ogImage: 'https://qiuyue-os.github.io/assets/social-preview-zh.png',
      h1: '开源数字生命操作系统',
      fromBase: base,
      switchHref: 'en/',
    }],
    ['en', enHtml, {
      htmlLang: 'en',
      canonical: 'https://qiuyue-os.github.io/en/',
      ogLocale: 'en_US',
      ogLocaleAlt: 'zh_CN',
      ogImage: 'https://qiuyue-os.github.io/assets/social-preview.png',
      h1: 'An open-source Digital Life OS',
      fromBase: `${base}en/`,
      switchHref: '../',
    }],
  ] as const) {
    const { document } = parseHTML(rawHtml);
    assert.equal(document.documentElement.lang, expected.htmlLang);
    assert.equal(document.querySelector('link[rel="canonical"]')?.getAttribute('href'), expected.canonical);
    assert.equal(document.querySelector('link[rel="alternate"][hreflang="zh-CN"]')?.getAttribute('href'), 'https://qiuyue-os.github.io/');
    assert.equal(document.querySelector('link[rel="alternate"][hreflang="en"]')?.getAttribute('href'), 'https://qiuyue-os.github.io/en/');
    assert.equal(document.querySelector('link[rel="alternate"][hreflang="x-default"]')?.getAttribute('href'), 'https://qiuyue-os.github.io/');

    const robotsMeta = document.querySelector('meta[name="robots"]')?.getAttribute('content') ?? '';
    assert.match(robotsMeta, /\bindex\b/);
    assert.match(robotsMeta, /\bfollow\b/);
    assert.match(robotsMeta, /max-image-preview:large/);

    const mdAlternates = [...document.querySelectorAll('link[rel="alternate"][type="text/markdown"]')].map(l => l.getAttribute('href'));
    assert.ok(mdAlternates.includes('https://qiuyue-os.github.io/llms.txt'), `Missing llms.txt link in ${entry}`);
    assert.ok(mdAlternates.includes('https://qiuyue-os.github.io/llms-full.txt'), `Missing llms-full.txt link in ${entry}`);

    assert.equal(document.querySelector('meta[property="og:url"]')?.getAttribute('content'), expected.canonical);
    assert.equal(document.querySelector('meta[property="og:locale"]')?.getAttribute('content'), expected.ogLocale);
    assert.equal(document.querySelector('meta[property="og:locale:alternate"]')?.getAttribute('content'), expected.ogLocaleAlt);
    assert.equal(document.querySelector('meta[property="og:image"]')?.getAttribute('content'), expected.ogImage);
    assert.equal(document.querySelector('meta[property="og:image:width"]')?.getAttribute('content'), '1280');
    assert.equal(document.querySelector('meta[property="og:image:height"]')?.getAttribute('content'), '640');
    assert.ok((document.querySelector('meta[property="og:image:alt"]')?.getAttribute('content') ?? '').length > 10);
    assert.equal(document.querySelector('meta[name="twitter:card"]')?.getAttribute('content'), 'summary_large_image');
    assert.equal(document.querySelector('meta[name="twitter:image"]')?.getAttribute('content'), expected.ogImage);
    assert.equal(document.querySelector('#language')?.getAttribute('href'), expected.switchHref);

    // Relative assets resolve cleanly inside website/ without escaping or 404.
    for (const el of document.querySelectorAll('[src], [srcset], link[rel=stylesheet], link[rel=modulepreload], link[rel=icon], a[download], a.first-guide, a#language')) {
      for (const attr of ['src', 'srcset', 'href']) {
        const val = el.getAttribute(attr);
        if (val && !val.startsWith('http') && !val.startsWith('#')) published(val, expected.fromBase);
      }
    }
    for (const a of document.querySelectorAll('a[href*="/blob/main/"]')) {
      const relPath = a.getAttribute('href')!.split('/blob/main/')[1]!.split('#')[0]!;
      assert.ok(existsSync(new URL(relPath, root)), `Broken static repo link (${entry}): ${relPath}`);
    }

    // Semantic HTML landmarks and heading hierarchy (exactly 1 h1, zero skipped heading levels).
    assert.equal(document.querySelectorAll('h1').length, 1);
    assert.equal(document.querySelector('h1')?.textContent?.trim(), expected.h1);
    assert.ok(document.querySelector('header'));
    assert.ok(document.querySelector('main'));
    assert.ok(document.querySelector('footer'));
    const levels = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].map(h => Number(h.tagName.slice(1)));
    assert.equal(levels[0], 1);
    for (let i = 1; i < levels.length; i++) {
      assert.ok(levels[i]! <= levels[i - 1]! + 1, `Skipped heading level in ${entry}: h${levels[i - 1]} -> h${levels[i]}`);
    }

    // JSON-LD structured data validation (strict Schema.org @graph, zero unbacked FAQPage).
    const ldScripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
    assert.equal(ldScripts.length, 1);
    const ld = JSON.parse(ldScripts[0]!.textContent!) as { '@context': string; '@graph': Array<Record<string, unknown>> };
    assert.equal(ld['@context'], 'https://schema.org');
    assert.ok(Array.isArray(ld['@graph']));
    const hasType = (node: Record<string, unknown>, t: string) =>
      node['@type'] === t || (Array.isArray(node['@type']) && node['@type'].includes(t));
    const org = ld['@graph'].find(n => hasType(n, 'Organization'));
    const websiteNode = ld['@graph'].find(n => hasType(n, 'WebSite'));
    const webpage = ld['@graph'].find(n => hasType(n, 'WebPage'));
    const software = ld['@graph'].find(n => hasType(n, 'SoftwareApplication'));
    assert.ok(org && websiteNode && webpage && software, `Missing core JSON-LD graph nodes in ${entry}`);
    assert.equal(ld['@graph'].some(n => hasType(n, 'FAQPage')), false, 'Do not emit hidden FAQPage schema without visible FAQ');
    assert.equal(webpage.url, expected.canonical);
    assert.equal(webpage.inLanguage, expected.htmlLang);
    assert.equal(software.codeRepository, 'https://github.com/Qiuyue-OS/Qiuyue');
    assert.equal(software.downloadUrl, expected.canonical + '#download');
    assert.equal(webpage.name, document.title);
    assert.equal(document.querySelector('meta[property="og:title"]')?.getAttribute('content'), document.title);
    assert.equal(document.querySelector('meta[name="twitter:title"]')?.getAttribute('content'), document.title);
    assert.equal((software.offers as { price: string }).price, '0');
    assert.equal(software.isAccessibleForFree, true);
    assert.equal(software.license, 'https://opensource.org/license/mit');
    assert.ok(Array.isArray(software.featureList) && software.featureList.length >= 5);
    assert.ok(Array.isArray(software.screenshot) && software.screenshot.length >= 2);
    for (const shot of software.screenshot as Array<{ url: string }>) {
      publishedSiteUrl(shot.url);
    }

    // Static visible copy has zero defensive disclaimers.
    const visibleText = document.body.textContent!
      + ' ' + [...document.querySelectorAll('[alt], [aria-label]')].map(e => e.getAttribute('alt') || e.getAttribute('aria-label')).join(' ');
    assert.doesNotMatch(visibleText, disclaimer);

    // Static English entry must contain no leaked Chinese text outside the language switcher.
    if (entry === 'en') {
      const clone = document.body.cloneNode(true) as HTMLElement;
      clone.querySelector('#language')?.remove();
      const nonSwitcherText = clone.textContent!
        + ' ' + [...clone.querySelectorAll('[alt], [aria-label]')].map(e => e.getAttribute('alt') || e.getAttribute('aria-label')).join(' ');
      assert.doesNotMatch(nonSwitcherText, /[\u4e00-\u9fff]/, 'Found untranslated Chinese text in static website/en/index.html');
      assert.equal(document.querySelectorAll('[data-persona]').length, 5);
      assert.equal(document.querySelectorAll('[data-app]').length, 16);
    }
  }

  // Interactive check on /en/ (including asset base preservation and language switcher link).
  const enRun = openSite('en', '#memory', 'en');
  assert.equal(enRun.get('[data-hero-desktop]').getAttribute('src'), '../assets/chronicle-en-desktop.webp');
  assert.equal(enRun.get('[data-hero-mobile]').getAttribute('srcset'), '../assets/chronicle-en-mobile.webp');
  assert.equal(enRun.get('[data-compose]').getAttribute('href'), '../docker-compose.yml');
  assert.equal(enRun.get('#language').getAttribute('href'), '../?lang=zh#memory');
  enRun.click('#language');
  assert.deepEqual(enRun.localStorageWrites, [['qiuyue.site.lang', 'zh']]);

  // Explicit /en/?lang=zh resolves Chinese doc links and relative assets cleanly.
  const enZhRun = openSite('zh', '#start', 'en');
  assert.equal(enZhRun.get('[data-hero-desktop]').getAttribute('src'), '../assets/chronicle-zh-desktop.webp');
  assert.match(enZhRun.get('a[data-doc]').getAttribute('href')!, /\.zh\.md$/);
  assert.equal(enZhRun.get('#language').getAttribute('href'), './#start');
});

test('robots.txt, sitemap.xml, llms.txt, and llms-full.txt are valid, consistent with the repo, and free of disclaimers', () => {
  const normalizeEol = (text: string) => text.replace(/\r\n?/g, '\n');
  const rawFiles = {
    robots: readFileSync(new URL('robots.txt', site), 'utf8'),
    sitemap: readFileSync(new URL('sitemap.xml', site), 'utf8'),
    llms: readFileSync(new URL('llms.txt', site), 'utf8'),
    llmsFull: readFileSync(new URL('llms-full.txt', site), 'utf8'),
  };
  const crlfFiles = {
    robots: rawFiles.robots.replace(/\r?\n/g, '\r\n'),
    sitemap: rawFiles.sitemap.replace(/\r?\n/g, '\r\n'),
    llms: rawFiles.llms.replace(/\r?\n/g, '\r\n'),
    llmsFull: rawFiles.llmsFull.replace(/\r?\n/g, '\r\n'),
  };

  const validateCrawlFiles = (files: typeof rawFiles) => {
    const robots = normalizeEol(files.robots);
    const sitemap = normalizeEol(files.sitemap);
    const llms = normalizeEol(files.llms);
    const llmsFull = normalizeEol(files.llmsFull);

    // robots.txt: allows search engines & AI retrieval crawlers and declares sitemap.
    assert.match(robots, /^Sitemap:\s*https:\/\/qiuyue-os\.github\.io\/sitemap\.xml$/m);
    assert.doesNotMatch(robots, /^Disallow:\s*\/$/m);
    for (const bot of [
      'Googlebot',
      'Bingbot',
      'Baiduspider',
      'OAI-SearchBot',
      'ChatGPT-User',
      'GPTBot',
      'Claude-SearchBot',
      'ClaudeBot',
      'PerplexityBot',
      'Applebot-Extended',
      '*',
    ]) {
      assert.ok(
        robots.includes(`User-agent: ${bot}\nAllow: /`),
        `robots.txt must explicitly allow ${bot}`,
      );
    }

    // sitemap.xml: valid XML header, namespaces, canonical URLs, reciprocal hreflang, and ISO lastmod.
    assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(sitemap, /xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"/);
    assert.match(sitemap, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]!);
    assert.deepEqual(locs, [
      'https://qiuyue-os.github.io/',
      'https://qiuyue-os.github.io/en/',
      ...readdirSync(site, { recursive: true, encoding: 'utf8' })
        .map(file => file.replaceAll('\\', '/'))
        .filter(file => file.endsWith('/index.html') && file !== 'en/index.html')
        .map(file => origin + file.slice(0, -'index.html'.length))
        .sort(),
      'https://qiuyue-os.github.io/llms.txt',
      'https://qiuyue-os.github.io/llms-full.txt',
    ]);
    for (const loc of locs) publishedSiteUrl(loc);
    const lastmods = [...sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map(m => m[1]!);
    assert.equal(lastmods.length, locs.length);
    for (const d of lastmods) assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal([...sitemap.matchAll(/hreflang="zh-CN" href="https:\/\/qiuyue-os\.github\.io\/"/g)].length, 2);
    assert.equal([...sitemap.matchAll(/hreflang="en" href="https:\/\/qiuyue-os\.github\.io\/en\/"/g)].length, 2);
    assert.equal([...sitemap.matchAll(/hreflang="x-default" href="https:\/\/qiuyue-os\.github\.io\/"/g)].length, 2);

    // llms.txt: conforms to llmstxt.org (H1, blockquote summary, H2 link sections).
    assert.match(llms, /^# Qiuyue OS \(秋月 OS\)\n\n> /);
    assert.match(llms, /^## /m);
    for (const requiredUrl of [
      'https://qiuyue-os.github.io/',
      'https://qiuyue-os.github.io/en/',
      'https://qiuyue-os.github.io/llms-full.txt',
      'https://github.com/Qiuyue-OS/Qiuyue',
      'https://github.com/Qiuyue-OS/Qiuyue/blob/main/sdk/app-sdk/README.md',
      'https://github.com/Qiuyue-OS/Qiuyue/blob/main/CHANGELOG.md',
      'https://github.com/Qiuyue-OS/Qiuyue/blob/main/SECURITY.md',
      'https://github.com/Qiuyue-OS/Qiuyue/blob/main/LICENSE',
    ]) {
      assert.ok(llms.includes(requiredUrl), `llms.txt missing canonical link: ${requiredUrl}`);
    }

    // llms-full.txt: factual consistency with 5 starter personas & 16 real Apps from repo.
    const { starters } = loadStarterPersonas();
    const personaIds = [...new Set(starters.map(s => s.id))];
    assert.equal(personaIds.length, 5);
    for (const starter of starters) {
      assert.ok(llmsFull.includes(starter.id), `llms-full.txt missing persona id: ${starter.id}`);
      assert.ok(llmsFull.includes(starter.name), `llms-full.txt missing persona name: ${starter.name}`);
    }

    const expectedAppIds = [
      ...readdirSync(fileURLToPath(new URL('packages/', root))).filter(d => existsSync(new URL(`packages/${d}/app.json`, root))),
      'drawing', 'gallery', 'web-reader', 'web-search', 'workspace',
    ];
    assert.equal(expectedAppIds.length, 16);
    for (const appId of expectedAppIds) {
      assert.ok(llmsFull.includes(`\`${appId}\``), `llms-full.txt missing app id: ${appId}`);
    }

    // Verify every GitHub /blob/main/ and qiuyue-os.github.io link in llms.txt & llms-full.txt resolves.
    const disclaimer = /本地示例|假设|不代表|不能证明|不能说明|仅供|示意|local example|assuming|manually linked|does not prove|doesn't prove|does not represent|for illustration|placeholder/i;
    for (const [name, content] of [['llms.txt', llms], ['llms-full.txt', llmsFull]] as const) {
      assert.doesNotMatch(content, disclaimer, `Found defensive disclaimer in ${name}`);
      for (const match of content.matchAll(/https:\/\/github\.com\/Qiuyue-OS\/Qiuyue\/blob\/main\/([^\s)|`]+)/g)) {
        const relPath = match[1]!.split('#')[0]!;
        assert.ok(existsSync(new URL(relPath, root)), `Broken GitHub repo link in ${name}: ${relPath}`);
      }
      for (const match of content.matchAll(/https:\/\/qiuyue-os\.github\.io\/([^\s)|`]*)/g)) {
        publishedSiteUrl(`https://qiuyue-os.github.io/${match[1]!}`);
      }
    }
  };

  // Validate both checked-out files and simulated Windows CRLF line endings.
  validateCrawlFiles(rawFiles);
  validateCrawlFiles(crlfFiles);
  assert.throws(() => validateCrawlFiles({ ...crlfFiles, robots: `${crlfFiles.robots}\r\nDisallow: /\r\n` }));
});

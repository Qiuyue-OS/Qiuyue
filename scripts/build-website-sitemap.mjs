import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { renderEnglishHtml, staticRelease } from './build-website-en.mjs';
import { isMainScript } from './main-module.mjs';

export const origin = 'https://qiuyue-os.github.io';
export const repo = resolve(import.meta.dirname, '..');
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const locales = ['zh-CN', 'en', 'x-default'];
const references = ['/llms.txt', '/llms-full.txt'];
const read = file => readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

// A route must also be present in the reviewed content inventory. Never turn
// arbitrary HTML, verification files, redirects or query strings into targets.
export function canonicalPath(path) {
  if (path === '/stories/' || path === '/en/stories/') return true;
  if (path === '/' || path === '/en/' || references.includes(path)) return true;
  return (/^\/(?:en\/)?guides\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/.test(path) &&
    !/[/-](?:preview|draft|tmp|test|staging)(?:-|\/)/.test(path));
}

export function contentHash(path, text) {
  if (references.includes(path)) return digest(text.replace(/[ \t]+$/gm, '').trim());
  const { document } = parseHTML(text);
  const structured = [...document.querySelectorAll('script[type="application/ld+json"]')]
    .map(node => JSON.parse(node.textContent));
  for (const node of document.querySelectorAll('script,style,svg')) node.remove();
  // Ignore markup formatting, comments, classes and cache busting on CSS/JS.
  // Include metadata, visible copy, structured data, images and download targets.
  const values = selector => [...document.querySelectorAll(selector)].map(node =>
    ['href', 'content', 'src', 'srcset', 'alt', 'hreflang'].map(attr => node.getAttribute(attr)));
  return digest(JSON.stringify([
    document.title, document.body.textContent.replace(/\s+/g, ' ').trim(), structured,
    values('meta[name="description"],meta[property^="og:"],link[hreflang],a[href],img,source'),
  ]));
}

function inspectPage(path, html) {
  const { document } = parseHTML(html);
  const lang = document.documentElement.lang;
  const head = document.head;
  check(['zh-CN', 'en'].includes(lang) && document.title.trim() &&
    head.querySelector('meta[name="description"]')?.content?.trim() &&
    document.body.querySelector('h1')?.textContent.trim(), `Missing static content at ${path}`);
  check(head.querySelectorAll('link[rel="canonical"]').length === 1 &&
    head.querySelector('link[rel="canonical"]').getAttribute('href') === origin + path, `Bad canonical at ${path}`);
  for (const meta of head.querySelectorAll('meta')) {
    check(!/^(robots|googlebot|bingbot)$/i.test(meta.name) || !/\b(noindex|nofollow|none)\b/i.test(meta.content),
      `Blocked crawler at ${path}`);
    check(meta.getAttribute('http-equiv')?.toLowerCase() !== 'refresh', `Unexpected redirect at ${path}`);
  }
  const links = head.querySelectorAll('link[rel="alternate"][hreflang]');
  const alternates = locales.slice(0, links.length).map(locale =>
    head.querySelector(`link[rel="alternate"][hreflang="${locale}"]`)?.getAttribute('href'));
  check((links.length === 3 || (links.length === 2 && path !== '/' && path !== '/en/')) &&
    alternates.every(Boolean) && (!alternates[2] || alternates[0] === alternates[2]) && alternates[0] !== alternates[1] &&
    alternates[locales.indexOf(lang)] === origin + path, `Bad hreflang at ${path}`);
  return { lang, alternates };
}

function verification(site) {
  check(read(join(site, '.nojekyll')) === '', 'Missing empty .nojekyll');
  const keys = readdirSync(site).filter(name => /^[a-f0-9]{32}\.txt$/.test(name));
  check(keys.length === 1 && read(join(site, keys[0])) === keys[0].slice(0, -4), 'Bad IndexNow verification');
  const expected = {
    'robots.txt': 'ec57846f374dd076053d1d312705b105291684328c4abb19a93fa285084c7b77',
    'google6703d08259b33ed3.html': '467a8cd4229e28ac489461ef79cbf7cdb58a2652067a9ecb8ed660b9862fec51',
    'BingSiteAuth.xml': 'b17bc738d5051d726eecd90fdb9f9c11718c87cd18cb1c7a2c7ef443f4b14028',
    [keys[0]]: '4fee6d991b22585d301062f52374a13b54bba984675b4e90be1cb8f4641d3ec5',
  };
  for (const [name, hash] of Object.entries(expected)) {
    check(digest(read(join(site, name))) === hash, 'Unexpected robots or site verification file');
  }
  return { files: Object.keys(expected), key: keys[0].slice(0, -4) };
}

export function pageFile(path) {
  check(canonicalPath(path), 'Unapproved website path');
  return path.slice(1) + (path.endsWith('/') ? 'index.html' : '');
}

function inspectSite(site) {
  const pages = new Map();
  // The reviewed, generated LLM documents are a positive list of public routes.
  // Unlisted directory indexes, including an otherwise valid preview, fail closed.
  const approved = new Set();
  for (const file of references) {
    const text = read(join(site, pageFile(file)));
    for (const [, path] of text.matchAll(/https:\/\/qiuyue-os\.github\.io(\/(?:[a-z0-9-]+\/)*)(?=[\s)|`>\]]|$)/g)) {
      check(canonicalPath(path), 'Non-public route in LLM index');
      approved.add(path);
    }
  }
  const entries = readdirSync(site, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    check(!entry.isSymbolicLink(), 'Symlinks are not published');
    if (!entry.isFile() || entry.name !== 'index.html') continue;
    const path = (entry.parentPath.slice(site.length) + '/').replaceAll('\\', '/');
    const html = read(join(site, pageFile(path)));
    check(approved.has(path), `Missing canonical LLM link for ${path}`);
    pages.set(path, { ...inspectPage(path, html), hash: contentHash(path, html) });
  }
  for (const path of approved) check(pages.has(path), `LLM link has no page at ${path}`);
  for (const [path, { alternates }] of pages) {
    for (const [i, href] of alternates.slice(0, 2).entries()) {
      const pair = pages.get(href.slice(origin.length));
      check(href.startsWith(origin + '/') && pair?.lang === locales[i] && pair.alternates.length === alternates.length &&
        pair.alternates.every((url, n) => url === alternates[n]), `Missing reciprocal language link at ${path}`);
    }
  }
  check(pages.get('/')?.alternates[1] === origin + '/en/', 'Missing bilingual home');
  const zh = read(join(site, 'index.html'));
  const en = read(join(site, 'en/index.html'));
  check(renderEnglishHtml(zh) === en, 'Stale English HTML. Run node scripts/build-website-en.mjs');
  check(staticRelease(zh).tag === staticRelease(en).tag, 'Mismatched desktop links');
  const paths = ['/', '/en/', ...[...pages.keys()].filter(path => path !== '/' && path !== '/en/').sort()];
  const ordered = new Map(paths.map(path => [path, pages.get(path)]));
  for (const path of references) {
    const text = read(join(site, pageFile(path)));
    check(text.startsWith('# ') && text.trim().length > 100, `Missing LLM content at ${path}`);
    ordered.set(path, { hash: contentHash(path, text) });
  }
  return ordered;
}

export function buildSitemap(root = repo, { checkOnly = false, today = new Date().toISOString().slice(0, 10) } = {}) {
  const site = join(root, 'website');
  const inventory = join(root, 'scripts/website-content.json');
  const previous = JSON.parse(read(inventory));
  const proof = verification(site);
  const pages = inspectSite(site);
  const records = {};
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  ];
  for (const [path, { hash, alternates }] of pages) {
    const old = previous[path];
    const lastmod = old?.hash === hash ? old.lastmod : today;
    check(/^\d{4}-\d\d-\d\d$/.test(lastmod) && lastmod <= today &&
      new Date(lastmod).toISOString().slice(0, 10) === lastmod, `Invalid lastmod for ${path}`);
    records[path] = { hash, lastmod };
    xml.push('  <url>', `    <loc>${origin}${path}</loc>`, `    <lastmod>${lastmod}</lastmod>`);
    alternates?.forEach((url, i) =>
      xml.push(`    <xhtml:link rel="alternate" hreflang="${locales[i]}" href="${url}"/>`));
    xml.push('  </url>');
  }
  xml.push('</urlset>', '');
  for (const [file, value] of [[inventory, JSON.stringify(records, null, 2) + '\n'], [join(site, 'sitemap.xml'), xml.join('\n')]]) {
    if (checkOnly) check(read(file) === value, 'Stale website inventory or sitemap. Run node scripts/build-website-sitemap.mjs');
    else writeFileSync(file, value);
  }
  return { proof, hashes: Object.fromEntries([...pages].map(([path, page]) => [path, page.hash])) };
}

if (isMainScript(import.meta.url)) {
  const { hashes } = buildSitemap(repo, { checkOnly: process.argv.includes('--check') });
  console.log('Verified static pages, links, robots and ownership files. Canonical URLs:');
  for (const path of Object.keys(hashes)) console.log(origin + path);
}

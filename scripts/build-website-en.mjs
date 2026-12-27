import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { COPY, localizeSchema } from '../website/i18n.js';
import { desktopRelease, latestDesktopRelease } from '../website/downloads.js';
import { isMainScript } from './main-module.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const websiteDir = join(rootDir, 'website');

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function prefixRelative(value) {
  if (!value || value.startsWith('http://') || value.startsWith('https://') || value.startsWith('#') || value.startsWith('/') || value.startsWith('../')) {
    return value;
  }
  return `../${value}`;
}

function renderDayEntriesHtml(entries, activeFocus = 'online') {
  return entries.map(item => {
    const timeInner = item.endTime
      ? `${escapeHtml(item.time)}<span>${escapeHtml(item.endTime)}</span>`
      : escapeHtml(item.time);
    const dotClass = item.tone ? `dot ${item.tone}` : 'dot';
    const kindTag = item.tone
      ? `<b class="${escapeHtml(item.tone)}">${escapeHtml(item.kind)}</b>`
      : `<b>${escapeHtml(item.kind)}</b>`;
    const titleBadge = item.badge ? ` <small>${escapeHtml(item.badge)}</small>` : '';
    const textInner = item.tag
      ? `<span class="tag tag-info">${escapeHtml(item.tag)}</span>${escapeHtml(item.text)}`
      : escapeHtml(item.text);
    const evidenceHtml = item.evidenceSummary
      ? `\n            <details class="evidence">\n              <summary>${escapeHtml(item.evidenceSummary)}</summary>\n              <blockquote><span>${escapeHtml(item.evidenceMeta)}</span>${escapeHtml(item.evidenceText)}</blockquote>\n            </details>`
      : '';
    const entryClass = item.id === activeFocus ? 'entry on' : 'entry';
    return `        <li class="${entryClass}" data-entry="${escapeHtml(item.id)}">
          <time>${timeInner}</time><span class="${escapeHtml(dotClass)}"><svg aria-hidden="true"><use href="#${escapeHtml(item.icon)}"/></svg></span>
          <div class="entry-body">
            <p class="entry-kind">${kindTag}<span>${escapeHtml(item.origin)}</span></p>
            <p class="entry-title">${escapeHtml(item.title)}${titleBadge}</p>
            <p class="entry-text">${textInner}</p>${evidenceHtml}
          </div>
        </li>`;
  }).join('\n');
}

export function renderEnglishHtml(zhHtml, spec = COPY.en) {
  const { document } = parseHTML(zhHtml.replace(/\r\n?/g, '\n'));
  const root = document.documentElement;

  root.setAttribute('lang', spec.htmlLang);
  root.setAttribute('data-lang', 'en');
  root.setAttribute('data-static-lang', 'en');
  root.setAttribute('data-asset-base', '../');
  root.setAttribute('data-i18n-ready', '1');

  // Head metadata & canonical / OG / Twitter
  document.title = spec.pageTitle;
  const setAttr = (selector, attr, value) => {
    const el = document.querySelector(selector);
    if (el) el.setAttribute(attr, value);
  };
  setAttr('meta[name="description"]', 'content', spec.pageDesc);
  setAttr('link[rel="canonical"]', 'href', spec.canonicalUrl);
  setAttr('meta[property="og:locale"]', 'content', spec.ogLocale);
  setAttr('meta[property="og:locale:alternate"]', 'content', spec.ogLocaleAlt);
  setAttr('meta[property="og:site_name"]', 'content', spec.ogSiteName);
  setAttr('meta[property="og:url"]', 'content', spec.canonicalUrl);
  setAttr('meta[property="og:title"]', 'content', spec.pageTitle);
  setAttr('meta[property="og:description"]', 'content', spec.pageDesc);
  setAttr('meta[property="og:image"]', 'content', spec.ogImage);
  setAttr('meta[property="og:image:alt"]', 'content', spec.ogImageAlt);
  setAttr('meta[name="twitter:title"]', 'content', spec.pageTitle);
  setAttr('meta[name="twitter:description"]', 'content', spec.pageDesc);
  setAttr('meta[name="twitter:image"]', 'content', spec.ogImage);
  setAttr('meta[name="twitter:image:alt"]', 'content', spec.ogImageAlt);

  // Localized JSON-LD structured data
  const jsonLdScript = document.querySelector('script[type="application/ld+json"]');
  if (jsonLdScript) localizeSchema(jsonLdScript, spec);

  // Rewrite relative head & body asset paths for website/en/index.html
  for (const link of document.querySelectorAll('link[rel="icon"], link[rel="modulepreload"], link[rel="stylesheet"]')) {
    link.setAttribute('href', prefixRelative(link.getAttribute('href')));
  }
  for (const script of document.querySelectorAll('script[src]')) {
    script.setAttribute('src', prefixRelative(script.getAttribute('src')));
  }
  for (const el of document.querySelectorAll('.first-guide')) {
    el.setAttribute('href', prefixRelative(el.getAttribute('href')));
  }

  // Language switcher points directly to canonical Chinese root for crawlers/no-JS
  const langSwitch = document.querySelector('#language');
  if (langSwitch) {
    langSwitch.setAttribute('href', '../');
    langSwitch.setAttribute('lang', spec.langSwitchLang);
    langSwitch.setAttribute('hreflang', 'zh-CN');
    langSwitch.setAttribute('aria-label', spec.langSwitchAria);
    langSwitch.textContent = spec.langSwitchLabel;
  }

  // Localized text, aria-labels, multi-span headings, and paragraph copy
  for (const node of document.querySelectorAll('[data-t]')) {
    const val = spec.text[node.getAttribute('data-t')];
    if (val !== undefined) node.textContent = val;
  }
  for (const node of document.querySelectorAll('[data-aria]')) {
    const val = spec.aria[node.getAttribute('data-aria')];
    if (val !== undefined) node.setAttribute('aria-label', val);
  }
  for (const node of document.querySelectorAll('[data-lines]')) {
    const parts = spec.lines[node.getAttribute('data-lines')];
    if (!parts) continue;
    node.innerHTML = parts.map(part => `<span>${escapeHtml(part)}</span>`).join(' ');
  }
  for (const node of document.querySelectorAll('[data-phrases]')) {
    const val = spec.phrases[node.getAttribute('data-phrases')];
    if (val !== undefined) node.textContent = val;
  }

  // Mascot & hero screenshots
  const mascotImg = document.querySelector('[data-mascot-img]');
  if (mascotImg) {
    mascotImg.setAttribute('src', prefixRelative(mascotImg.getAttribute('src')));
    mascotImg.setAttribute('alt', spec.mascotAlt);
  }
  const heroMobile = document.querySelector('[data-hero-mobile]');
  if (heroMobile) {
    heroMobile.setAttribute('srcset', prefixRelative(spec.heroMobile.srcset));
    heroMobile.setAttribute('width', String(spec.heroMobile.width));
    heroMobile.setAttribute('height', String(spec.heroMobile.height));
  }
  const heroDesktop = document.querySelector('[data-hero-desktop]');
  if (heroDesktop) {
    heroDesktop.setAttribute('src', prefixRelative(spec.heroDesktop.src));
    heroDesktop.setAttribute('width', String(spec.heroDesktop.width));
    heroDesktop.setAttribute('height', String(spec.heroDesktop.height));
    heroDesktop.setAttribute('data-ui-desktop', String(spec.heroDesktop.uiWidth));
    heroDesktop.setAttribute('data-ui-phone', String(spec.heroMobile.uiWidth));
    heroDesktop.setAttribute('alt', spec.heroDesktop.alt);
  }

  // Life record timeline & mobile tab description
  const rowDesc = document.querySelector('[data-row-desc]');
  if (rowDesc) rowDesc.textContent = spec.text.lifeTabOnlineDesc;
  const dayList = document.querySelector('[data-day-list]');
  if (dayList) dayList.innerHTML = `\n${renderDayEntriesHtml(spec.dayEntries, 'online')}\n      `;

  // Group chat thought x-ray
  const roundOf = document.querySelector('[data-round-of]');
  if (roundOf) roundOf.textContent = spec.roundOf.joke;
  for (const key of ['quiet', 'joke']) {
    const chips = document.querySelector(`[data-xray-chips="${key}"]`);
    if (chips) {
      chips.innerHTML = spec.xrayChips[key].map(c => `<span class="chip">${escapeHtml(c)}</span>`).join('');
    }
  }

  // Memory card initial state
  const m = spec.memory;
  const setText = (selector, text) => {
    const el = document.querySelector(selector);
    if (el) el.textContent = text;
  };
  setText('[data-state]', m.stateActive);
  setText('[data-content]', m.original);
  setText('[data-source-id]', m.sourceId);
  setText('[data-memory-id] code', m.ids[0]);
  setText('[data-forget-count]', m.forgetCount(2));
  setText('[data-forget-r0]', m.impressionRow('', m.original));
  setText('[data-forget-r1]', m.sourceRecordText);
  setText('[data-gone-text]', m.goneText(2));

  // Personas list
  const personasList = document.querySelector('[data-personas]');
  if (personasList) {
    personasList.innerHTML = `\n${spec.personas.map(p => {
      const tags = p.tags.map(t => `<span class="chip">${escapeHtml(t)}</span>`).join('');
      return `      <li data-persona="${escapeHtml(p.id)}"><h3>${escapeHtml(p.name)}</h3><p>${escapeHtml(p.tagline)}</p><p class="chips">${tags}</p></li>`;
    }).join('\n')}\n    `;
  }

  // Apps grid
  for (const li of document.querySelectorAll('[data-app]')) {
    const id = li.getAttribute('data-app');
    const [name, desc, builtin] = spec.apps[id];
    li.innerHTML = `<b>${escapeHtml(name)}</b>${builtin ? `<em>${escapeHtml(spec.builtinBadge)}</em>` : ''}<span>${escapeHtml(desc)}</span>`;
  }

  // Install section
  const firstEl = document.querySelector('[data-first]');
  if (firstEl) firstEl.innerHTML = spec.download.first;

  const dockerNote = document.querySelector('[data-docker-note]');
  if (dockerNote) {
    dockerNote.innerHTML = spec.dockerNoteHtml;
    const compose = dockerNote.querySelector('[data-compose]');
    if (compose) compose.setAttribute('href', prefixRelative(compose.getAttribute('href')));
  }
  setText('[data-code="docker"]', spec.dockerCmd);
  const sourceNote = document.querySelector('[data-source-note]');
  if (sourceNote) sourceNote.innerHTML = spec.sourceNoteHtml;
  setText('[data-code="source"]', spec.sourceCmd);

  // Localized documentation links
  for (const a of document.querySelectorAll('[data-doc]')) {
    const href = a.getAttribute('href');
    if (href) a.setAttribute('href', href.replace('.zh.md', '.md'));
  }

  return `${document.toString().trimEnd()}\n`;
}

export function staticRelease(html) {
  const { document } = parseHTML(html);
  const current = desktopRelease(document.querySelector('[data-version]').textContent);
  if (document.querySelectorAll('[data-version]').length !== 1 ||
      document.querySelectorAll('[data-notes]').length !== 1 ||
      document.querySelector('[data-notes]')?.getAttribute('href') !== current.notes) {
    throw new Error('Unexpected release notes URL');
  }
  for (const [key, file] of Object.entries(current.files)) {
    const links = document.querySelectorAll(`[data-installer="${key}"]`);
    if (links.length !== 1 || links[0].getAttribute('href') !== file.url) throw new Error(`Unexpected link for ${key}`);
  }
  return current;
}

class PendingRelease extends Error {}

// The hosted run can finish before /latest or the CDN reflects all uploads.
// Only repeat safe reads on propagation delays. Rate limits stop the run.
export async function refreshAfterPublication(html, tag, sleep = pause) {
  for (const delay of [15_000, 45_000]) {
    try {
      return await refreshDownloads(html, tag);
    } catch (error) {
      if (!(error instanceof PendingRelease) && !error.message.startsWith('Missing or invalid release asset:')) throw error;
      console.warn('Waiting for public desktop release assets');
      await sleep(delay);
    }
  }
  return refreshDownloads(html, tag);
}

// A delayed older event can only reconcile forward to the current stable release.
export async function refreshDownloads(html, minimumTag) {
  const current = staticRelease(html);
  if (minimumTag !== undefined) desktopRelease(minimumTag);
  const latest = await latestDesktopRelease(current);
  if (minimumTag && latest.tag.localeCompare(minimumTag, 'en', { numeric: true }) < 0) {
    throw new PendingRelease('Latest release has not reached the published tag');
  }
  for (const [key, file] of Object.entries(latest.files)) {
    const response = await fetch(file.url, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
    if (response.status === 404) throw new PendingRelease(`Installer not yet public: ${file.name}`);
    const disposition = response.headers.get('content-disposition') || '';
    if (!response.ok || !response.url.startsWith('https://release-assets.githubusercontent.com/') ||
        !/^attachment;/i.test(disposition) || disposition.match(/filename="?([^";]+)/i)?.[1] !== file.name) {
      throw new Error(`Installer verification failed: ${file.name}`);
    }
    html = html.replace(current.files[key].url, file.url);
  }
  html = html.replace(current.notes, latest.notes)
    .replace(/(<span\b[^>]*\bdata-version\b[^>]*>)[^<]+/, `$1${latest.tag}`);
  if (staticRelease(html).tag !== latest.tag) {
    throw new Error('Could not update the desktop version');
  }
  return html;
}

const zhPath = join(websiteDir, 'index.html');
export function buildWebsiteEn(zhHtml = readFileSync(zhPath, 'utf8')) {
  const enHtml = renderEnglishHtml(zhHtml, COPY.en);
  if (staticRelease(enHtml).tag !== staticRelease(zhHtml).tag) throw new Error('Desktop versions disagree');
  const enDir = join(websiteDir, 'en');
  mkdirSync(enDir, { recursive: true });
  const outPath = join(enDir, 'index.html');
  writeFileSync(outPath, enHtml, 'utf8');
  return outPath;
}

if (isMainScript(import.meta.url)) {
  const minimumTag = process.argv.find(arg => arg.startsWith('--minimum-tag='))?.slice('--minimum-tag='.length);
  const refresh = process.argv.includes('--wait-for-assets') ? refreshAfterPublication : refreshDownloads;
  const zhHtml = process.argv.includes('--refresh-downloads')
    ? await refresh(readFileSync(zhPath, 'utf8'), minimumTag)
    : undefined;
  const outPath = buildWebsiteEn(zhHtml);
  if (zhHtml) writeFileSync(zhPath, zhHtml, 'utf8');
  console.log(`Generated ${outPath}`);
}

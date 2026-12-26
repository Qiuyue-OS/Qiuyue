import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { COPY } from '../website/i18n.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const websiteDir = join(rootDir, 'website');

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildEnglishJsonLd(spec) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': 'https://qiuyue-os.github.io/#organization',
        name: 'Qiuyue-OS',
        alternateName: '秋月 OS',
        url: 'https://qiuyue-os.github.io/',
        logo: {
          '@type': 'ImageObject',
          url: 'https://qiuyue-os.github.io/assets/favicon.svg',
        },
        sameAs: [
          'https://github.com/Qiuyue-OS',
          'https://github.com/Qiuyue-OS/Qiuyue',
          'https://www.npmjs.com/package/@qiuyue-os/app-sdk',
        ],
      },
      {
        '@type': 'WebSite',
        '@id': 'https://qiuyue-os.github.io/#website',
        name: 'Qiuyue OS',
        alternateName: ['秋月 OS', 'Qiuyue Digital Life OS'],
        url: 'https://qiuyue-os.github.io/',
        inLanguage: ['zh-CN', 'en'],
        publisher: { '@id': 'https://qiuyue-os.github.io/#organization' },
      },
      {
        '@type': 'WebPage',
        '@id': 'https://qiuyue-os.github.io/en/#webpage',
        url: 'https://qiuyue-os.github.io/en/',
        name: spec.pageTitle,
        description: spec.pageDesc,
        inLanguage: 'en',
        isPartOf: { '@id': 'https://qiuyue-os.github.io/#website' },
        about: { '@id': 'https://qiuyue-os.github.io/#software' },
        primaryImageOfPage: {
          '@type': 'ImageObject',
          url: 'https://qiuyue-os.github.io/assets/chronicle-en-desktop.webp',
          width: spec.heroDesktop.width,
          height: spec.heroDesktop.height,
        },
      },
      {
        '@type': ['SoftwareApplication', 'SoftwareSourceCode'],
        '@id': 'https://qiuyue-os.github.io/#software',
        name: 'Qiuyue OS',
        alternateName: ['秋月 OS', 'Qiuyue Digital Life OS'],
        description:
          'Open-source, local-first Digital Life OS hosting one continuous mind across chat apps, media feeds, and a daily Life Chronicle — with natural group-chat silence, Thought X-Ray, inspectable and editable SQLite memory, 5 bilingual starter personas, and 16 official and built-in Apps.',
        applicationCategory: 'UtilitiesApplication',
        applicationSubCategory: 'Digital Life Operating System',
        operatingSystem: 'Windows, macOS, Linux',
        license: 'https://opensource.org/license/mit',
        isAccessibleForFree: true,
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
        url: 'https://qiuyue-os.github.io/en/',
        codeRepository: 'https://github.com/Qiuyue-OS/Qiuyue',
        downloadUrl: 'https://github.com/Qiuyue-OS/Qiuyue/releases/latest',
        installUrl: 'https://qiuyue-os.github.io/en/#start',
        releaseNotes: 'https://github.com/Qiuyue-OS/Qiuyue/blob/main/CHANGELOG.md',
        programmingLanguage: 'TypeScript',
        runtimePlatform: 'Node.js 24, Tauri v2, Docker',
        inLanguage: ['en', 'zh-CN'],
        screenshot: [
          {
            '@type': 'ImageObject',
            url: 'https://qiuyue-os.github.io/assets/chronicle-en-desktop.webp',
            width: spec.heroDesktop.width,
            height: spec.heroDesktop.height,
            caption: 'Qiuyue OS Life Chronicle live WebUI (desktop)',
          },
          {
            '@type': 'ImageObject',
            url: 'https://qiuyue-os.github.io/assets/chronicle-en-mobile.webp',
            width: spec.heroMobile.width,
            height: spec.heroMobile.height,
            caption: 'Qiuyue OS Life Chronicle live WebUI (mobile)',
          },
          {
            '@type': 'ImageObject',
            url: 'https://qiuyue-os.github.io/assets/social-preview.png',
            width: 1280,
            height: 640,
            caption: 'Qiuyue OS: Open-source Digital Life OS',
          },
        ],
        featureList: [
          'Autonomous daily life and chronological Life Chronicle (online reading, multi-day pursuits, diary, self-directed rest)',
          'Natural group-chat timing and first-class Silence with per-turn Thought X-Ray inspection',
          'Inspectable and editable local SQLite long-term memory with external evidence provenance, versioned diffs, retire, cascading forget, and cross-platform Person Links',
          '5 built-in bilingual starter personas, character-card import, and separate habit/impression growth that preserves core persona',
          '16 real Apps (5 built-in + 11 official packages) and zero-dependency MIT App SDK v3 (@qiuyue-os/app-sdk)',
          'Local-first deployment via Windows/macOS/Linux desktop bundles, Docker Compose, or Node.js 24 source with BYO vision-capable LLM or local Ollama',
        ],
        author: { '@id': 'https://qiuyue-os.github.io/#organization' },
        publisher: { '@id': 'https://qiuyue-os.github.io/#organization' },
      },
    ],
  };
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
  if (jsonLdScript) {
    jsonLdScript.textContent = `\n${JSON.stringify(buildEnglishJsonLd(spec), null, 2)}\n`;
  }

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
  setText('[data-dl-label]', spec.os.windows.label);
  const fileEl = document.querySelector('[data-file]');
  if (fileEl) fileEl.innerHTML = spec.os.windows.file;
  const firstEl = document.querySelector('[data-first]');
  if (firstEl) firstEl.innerHTML = spec.os.windows.first;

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

export function buildWebsiteEn() {
  const zhHtml = readFileSync(join(websiteDir, 'index.html'), 'utf8');
  const enHtml = renderEnglishHtml(zhHtml, COPY.en);
  const enDir = join(websiteDir, 'en');
  mkdirSync(enDir, { recursive: true });
  const outPath = join(enDir, 'index.html');
  writeFileSync(outPath, enHtml, 'utf8');
  return outPath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outPath = buildWebsiteEn();
  console.log(`Generated ${outPath}`);
}

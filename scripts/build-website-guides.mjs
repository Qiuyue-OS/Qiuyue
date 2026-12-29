import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import sharp from 'sharp';
import { COPY } from '../website/i18n.js';
import { isMainScript } from './main-module.mjs';
import { references } from './website-guides/references.mjs';
import { storiesPage } from './website-guides/stories.mjs';

const source = fileURLToPath(new URL('./website-guides/', import.meta.url));
const site = fileURLToPath(new URL('../website/', import.meta.url));
const origin = COPY.zh.canonicalUrl;
const markdown = new MarkdownIt();
const escape = markdown.utils.escapeHtml;

const topics = [
  ['digital-life-os', '初识秋月', 'Getting to know Qiuyue'],
  ['one-mind', 'One Mind Across Apps', 'One Mind Across Apps'],
  ['ai-companion', '安装与自托管', 'Installation and self-hosting'],
  ['autonomous-life', '自主生活', 'Autonomous life'],
  ['how-it-works', '写给开发者', 'For developers'],
];

function readGuide(lang, [slug, zhLabel, enLabel], index) {
  const spec = COPY[lang];
  const url = `${spec.canonicalUrl}guides/${slug}/`;
  const path = new URL(url).pathname.slice(1);
  const body = readFileSync(join(source, lang, slug + '.md'), 'utf8').replace(/\r\n?/g, '\n').trim();
  const { document } = parseHTML(`<html><body>${markdown.render(body)}</body></html>`);
  const headline = document.querySelector('h1')?.textContent;
  const description = document.querySelector('h1 + p')?.textContent;
  if (!headline || !description || document.querySelectorAll('h1').length !== 1) {
    throw new Error(`${lang}/${slug}.md must open with one H1 and a direct answer`);
  }
  const title = headline.includes(spec.ogSiteName)
    ? headline : headline + (lang === 'zh' ? '｜' : ' | ') + spec.ogSiteName;
  const label = lang === 'zh' ? zhLabel : enLabel;
  return { lang, slug, path, url, headline, description, title, label, index, body, document };
}

// Source links are site-root relative. Keep the HTML portable under a subdirectory
// and give text-only consumers absolute URLs in the Markdown reference.
async function renderArticle({ document, lang }, base) {
  const spec = COPY[lang];
  for (const a of document.querySelectorAll('a[href^="/"]')) {
    a.setAttribute('href', base + a.getAttribute('href').slice(1));
  }
  const img = document.querySelector('img');
  if (img) {
    const src = img.getAttribute('src').slice(1);
    const alt = escape(img.getAttribute('alt'));
    const mobileSrc = src === spec.heroDesktop.src
      ? spec.heroMobile.srcset : src.replace(`-${lang}.webp`, `-mobile-${lang}.webp`);
    const { width, height } = await sharp(join(site, src)).metadata();
    const mobile = await sharp(join(site, mobileSrc)).metadata();
    img.parentNode.outerHTML = `<figure>
  <a class="capture" href="${base}${src}">
    <picture>
      <source media="(max-width: 480px)" srcset="${base}${mobileSrc}" width="${mobile.width}" height="${mobile.height}">
      <img src="${base}${src}" width="${width}" height="${height}" alt="${alt}">
    </picture>
    <span>${spec.text.zoomLabel} ↗</span>
  </a>
  <figcaption>${alt}</figcaption>
</figure>`;
  }
  return document.body.innerHTML.trim();
}

async function renderPage(guide, guides) {
  const { lang, path, url, title, headline, description, slug, index, label } = guide;
  const zh = lang === 'zh';
  const spec = COPY[lang];
  const base = '../'.repeat(path.split('/').length - 1);
  const home = base + (zh ? '?lang=zh' : 'en/');
  const counterpart = guides.find(g => g.lang !== lang && g.slug === slug);
  const zhUrl = zh ? url : counterpart.url;
  const enUrl = zh ? counterpart.url : url;
  const article = await renderArticle(guide, base);
  const image = guide.document.querySelector('figure img');
  const schema = {
    '@context': 'https://schema.org', '@type': 'Article', url, headline, description,
    inLanguage: spec.htmlLang, mainEntityOfPage: url,
    image: image ? new URL(image.getAttribute('src'), url).href : spec.ogImage,
    articleSection: label,
    isPartOf: { '@type': 'WebSite', name: spec.ogSiteName, url: spec.canonicalUrl },
  };
  const more = guides.filter(g => g.lang === lang && g.slug !== slug).map(g =>
    `<a href="../${g.slug}/">${escape(g.headline)}</a>`).join('\n    ');
  return `<!doctype html>
<html lang="${spec.htmlLang}" data-lang="${lang}" data-i18n-ready="1">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description)}">
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">
<meta name="theme-color" content="#faf8f2">
<link rel="canonical" href="${url}">
<link rel="alternate" hreflang="zh-CN" href="${zhUrl}">
<link rel="alternate" hreflang="en" href="${enUrl}">
<link rel="alternate" hreflang="x-default" href="${zhUrl}">
<link rel="alternate" type="text/markdown" href="${origin}llms.txt" title="Qiuyue OS LLMs.txt">
<link rel="alternate" type="text/markdown" href="${origin}llms-full.txt" title="Qiuyue OS Full Documentation for LLMs">
<meta property="og:type" content="article">
<meta property="og:locale" content="${spec.ogLocale}">
<meta property="og:locale:alternate" content="${spec.ogLocaleAlt}">
<meta property="og:site_name" content="${spec.ogSiteName}">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:image" content="${spec.ogImage}">
<meta property="og:image:alt" content="${escape(spec.ogImageAlt)}">
<meta property="og:image:width" content="1280">
<meta property="og:image:height" content="640">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escape(title)}">
<meta name="twitter:description" content="${escape(description)}">
<meta name="twitter:image" content="${spec.ogImage}">
<meta name="twitter:image:alt" content="${escape(spec.ogImageAlt)}">
<script type="application/ld+json">
${JSON.stringify(schema, null, 2).replaceAll('<', '\\u003c')}
</script>
<link rel="icon" href="${base}assets/moon.svg">
<link rel="stylesheet" href="${base}fonts.css">
<link rel="stylesheet" href="${base}styles.css">
<link rel="stylesheet" href="${base}guides.css">
</head>
<body>
<header class="wrap top-row">
  <a class="brand" href="${home}" aria-label="${spec.aria.brandAria}"><img alt="" class="moon" src="${base}assets/moon.svg" width="40" height="36">${spec.ogSiteName}</a>
  <div class="top-end">
    <a class="lang-switch" id="language" lang="${spec.langSwitchLang}" hreflang="${spec.langSwitchLang}" aria-label="${spec.langSwitchAria}" href="${base}${counterpart.path}">${spec.langSwitchLabel}</a>
    <a class="btn btn-primary btn-small" href="${home}#download">${spec.text.navDownload}</a>
  </div>
</header>
<main>
  <p class="label"><b>${String(index + 1).padStart(2, '0')}</b>${label}</p>
  <article>
${article}
  </article>
  <nav aria-labelledby="more">
    <h2 id="more">${zh ? '继续阅读' : 'More guides'}</h2>
    ${more}
  </nav>
  <footer>
    <a href="${home}">${spec.aria.brandAria}</a>
    <a href="${home}#download">${zh ? '下载秋月 OS' : 'Download Qiuyue OS'}</a>
  </footer>
</main>${image ? `
<dialog class="lightbox" aria-label="${spec.text.zoomLabel}">
  <form method="dialog" class="lb-bar">
    <button type="button" aria-pressed="false" data-actual="${spec.lightbox.actual}" data-fit="${spec.lightbox.fit}">${spec.lightbox.actual}</button>
    <button autofocus>${spec.aria.lbCloseAria}</button>
  </form>
  <div class="lb-scroll" tabindex="0"></div>
</dialog>
<script type="module" src="${base}guides.js"></script>` : ''}
</body>
</html>
`;
}

export async function guideFiles() {
  const guides = ['zh', 'en'].flatMap(lang => topics.map((topic, i) => readGuide(lang, topic, i)));
  const files = new Map();
  for (const guide of guides) files.set(guide.path + 'index.html', await renderPage(guide, guides));
  files.set('stories/index.html', storiesPage('zh'));
  files.set('en/stories/index.html', storiesPage('en'));
  for (const [file, body] of Object.entries(references(guides))) files.set(file, body.trimEnd() + '\n');
  return files;
}

if (isMainScript(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--check')) {
    throw new Error('Usage: node scripts/build-website-guides.mjs [--check]');
  }
  const check = args.includes('--check');
  const files = await guideFiles();
  for (const [file, body] of files) {
    const target = join(site, file);
    if (existsSync(target) && readFileSync(target, 'utf8') === body) continue;
    if (check) {
      console.error(`Missing or stale: website/${file}`);
      process.exitCode = 1;
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
  }
  if (!process.exitCode) console.log(`${check ? 'Checked' : 'Generated'} ${files.size} website guide, story and LLM files.`);
}

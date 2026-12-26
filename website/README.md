# Qiuyue OS Project Website

Static, zero-dependency bilingual (Chinese / English) landing page for **Qiuyue OS** with one high-DPI live WebUI capture on the first screen and native HTML/CSS/SVG product sections below.

## Local Preview

Serve `website/` with any static HTTP server (ES modules require HTTP rather than `file://`):

```bash
python3 -m http.server -d website 4173
# or
npx --yes serve website -l 4173
```

Then open `http://127.0.0.1:4173` (Chinese canonical entry; auto-detects browser language) or `http://127.0.0.1:4173/en/` (static English entry; add `?lang=en` or `?lang=zh` to override on `/`).

## Static English Entry & SEO / LLM Files

- `en/index.html` — static English entry page deterministically generated from `index.html` + `i18n.js` so search engines and non-JS LLM crawlers receive complete English HTML, metadata, and JSON-LD without maintaining a second copy by hand. Regenerate with:

```bash
node scripts/build-website-en.mjs
```

- `robots.txt` & `sitemap.xml` — explicit crawl permissions for search engines and AI retrieval bots, plus bilingual `hreflang` sitemap entries (`/` and `/en/`) and `llms*.txt`.
- `llms.txt` & `llms-full.txt` — `llmstxt.org`-compliant index and structured bilingual Markdown reference for RAG, AI search, and coding assistants.

## Deployment

The live site is hosted at [https://qiuyue-os.github.io/](https://qiuyue-os.github.io/) via GitHub Pages from [`Qiuyue-OS/Qiuyue-OS.github.io`](https://github.com/Qiuyue-OS/Qiuyue-OS.github.io), which automatically syncs and publishes `Qiuyue-OS/Qiuyue/website/` with no build step (`.nojekyll` ensures GitHub Pages serves static files verbatim).

## Assets

- `assets/chronicle-{zh,en}-{desktop,mobile}.webp` — pixel-lossless WebP captures of the WebUI Life Chronicle page (desktop 950 CSS px @ 2.6× DPR, mobile 356 CSS px @ 3× DPR).
- `assets/qiuyue-mascot.webp` — cropped from `docs/assets/qiuyue-mascot.png`.
- `assets/favicon.svg`, `assets/first-launch.svg`, `assets/social-preview.png`, `assets/social-preview-zh.png`, and `docker-compose.yml` — mirrored from the repository via:

```bash
node scripts/sync-website-assets.mjs
```

The [self-hosted fonts](assets/fonts/LICENSE.md) include Simplified Chinese subsets generated for the characters used on this page.

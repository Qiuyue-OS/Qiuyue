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

The root prefers an explicit language parameter, then a saved choice, then browser preferences. With no preference it keeps the static Chinese page. The English entry stays English unless the URL requests Chinese. Each entry keeps its own canonical URL.

## Static English Entry & SEO / LLM Files

- `en/index.html` — static English entry page deterministically generated from `index.html` + `i18n.js` so search engines and non-JS LLM crawlers receive complete English HTML, metadata, and JSON-LD without maintaining a second copy by hand. Regenerate with:

```bash
node scripts/build-website-en.mjs
```

The generator writes LF line endings and one final newline. Run it after editing the Chinese entry or translation data, then run the website test below.

修改中文入口或翻译数据后，请运行上面的命令重新生成英文页，再运行下方的官网测试。生成页统一使用 LF，文件末尾只保留一个换行。

- `robots.txt` & `sitemap.xml` — explicit crawl permissions for search engines and AI retrieval bots, plus bilingual `hreflang` sitemap entries (`/` and `/en/`) and `llms*.txt`.
- `llms.txt` & `llms-full.txt` — `llmstxt.org`-compliant index and structured bilingual Markdown reference for RAG, AI search, and coding assistants.

## Deployment

The live site is hosted at [https://qiuyue-os.github.io/](https://qiuyue-os.github.io/) via GitHub Pages from [`Qiuyue-OS/Qiuyue-OS.github.io`](https://github.com/Qiuyue-OS/Qiuyue-OS.github.io), which automatically syncs and publishes `Qiuyue-OS/Qiuyue/website/` with no build step (`.nojekyll` ensures GitHub Pages serves static files verbatim).

### Desktop releases

The [Pages workflow](https://github.com/Qiuyue-OS/Qiuyue-OS.github.io/blob/main/.github/workflows/deploy.yml) checks `main:website/` hourly. A manifest bump may precede the [desktop release](../.github/workflows/desktop-release.yml). After the stable release is public, refresh the static fallback from the repository root and include both HTML files in the next website change.

```bash
node scripts/build-website-en.mjs --refresh-downloads
node --import tsx --test test/website.test.ts
```

The refresh checks the official latest release and follows a HEAD request for each versioned installer to verify the attachment name. A failed check leaves the existing pages intact. Retry after upload or rate limits clear. If filenames change, update `downloads.js`, the links and the tests together. Ordinary English regeneration stays offline.

The static picker works without JavaScript. With JavaScript, the page makes one optional metadata request to GitHub and updates the links only for a complete, newer stable release. Until then, or if the request fails, the verified links remain usable. The browser requests an installer only when the visitor follows a file link.

## Assets

- `assets/chronicle-{zh,en}-{desktop,mobile}.webp` — pixel-lossless WebP captures of the WebUI Life Chronicle page (desktop 950 CSS px @ 2.6× DPR, mobile 356 CSS px @ 3× DPR).
- `assets/qiuyue-mascot.webp` — cropped from `docs/assets/qiuyue-mascot.png`.
- `assets/favicon.svg`, `assets/first-launch.svg`, `assets/social-preview.png`, `assets/social-preview-zh.png`, and `docker-compose.yml` — mirrored from the repository via:

```bash
node scripts/sync-website-assets.mjs
```

The [self-hosted fonts](assets/fonts/LICENSE.md) include Simplified Chinese subsets generated for the characters used on this page.

When updating the Chinese headings, keep the existing glyphs and the font's name and license. If the updated subset is an OpenType file, encode it with `python -m fontTools.ttLib.woff2 compress subset.otf -o website/assets/fonts/song-sc.woff2` (FontTools with Brotli). Run `node --import tsx --test test/website.test.ts` from the project root to verify the WOFF2 file and heading coverage.

更新中文标题时，请保留已有字形、字体名称和许可。若新子集为 OpenType 文件，用上面的 FontTools 命令导出 WOFF2，再从项目根目录运行官网测试，检查文件格式和标题用字。

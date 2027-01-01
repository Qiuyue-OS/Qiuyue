# Qiuyue OS Project Website

Static, zero-dependency bilingual (Chinese / English) landing page for **Qiuyue OS**. The first screen is a three-day interactive story using bundled example artwork. Visitors can step back, replay the story and compare the original photograph with the final cover without signing in or uploading a file.

## Local Preview

Serve `website/` with any static HTTP server (ES modules require HTTP rather than `file://`):

```bash
python3 -m http.server -d website 4173
# or
npx --yes serve website -l 4173
```

Then open `http://127.0.0.1:4173` (Chinese canonical entry; auto-detects browser language) or `http://127.0.0.1:4173/en/` (static English entry; add `?lang=en` or `?lang=zh` to override on `/`).

The root prefers an explicit language parameter, then a saved choice, then browser preferences. With no preference it keeps the static Chinese page. The English entry stays English unless the URL requests Chinese. Each entry keeps its own canonical URL.

## Static pages and search files

Edit the Chinese home, `i18n.js` or the [guide and story sources](../scripts/website-guides/). The stories pages come from `stories.json` (Chinese text) and `stories.mjs` (English text and page template). From the repository root, regenerate and verify the static English home, ten guide pages, two stories pages, both LLM references, sitemap and content inventory.

```sh
npm run website:build
npm run website:check
```

修改首页、翻译、双语专题或小故事的源文件后，请在仓库根目录依次执行以上命令，并将生成结果与源文件一起提交。日常构建离线运行，保留已验证的桌面下载链接。

## Deployment and desktop releases

The [Pages workflow](https://github.com/Qiuyue-OS/Qiuyue-OS.github.io/blob/main/.github/workflows/deploy.yml) checks the committed `main:website/` hourly and publishes the files verbatim at [qiuyue-os.github.io](https://qiuyue-os.github.io/). The opt-in [website workflow](../.github/workflows/website-publish.yml) refreshes both homes after a stable desktop release and validates the public site before search notifications. See [publishing and recovery](../docs/website-publishing.md) for setup, verification and manual refresh instructions.

The static picker works without JavaScript. With JavaScript, the page makes one optional metadata request to GitHub and updates the links only for a complete, newer stable release. Until then, or if the request fails, the verified links remain usable. The browser requests an installer only when the visitor follows a file link.

## Assets

- `assets/chronicle-{zh,en}-{desktop,mobile}.webp` — pixel-lossless WebP captures of the WebUI Life Chronicle page (desktop 950 CSS px @ 2.6× DPR, mobile 356 CSS px @ 3× DPR).
- `assets/qiuyue-mascot.webp` — cropped from `docs/assets/qiuyue-mascot.png`.
- `assets/favicon.svg`, `assets/first-launch.svg`, `assets/social-preview.png`, `assets/social-preview-zh.png`, and `docker-compose.yml` — mirrored from the repository via:

```bash
node scripts/sync-website-assets.mjs
```

The [self-hosted fonts](assets/fonts/LICENSE.md) include Simplified Chinese subsets generated for the characters used on this page.

When updating the Chinese headings, keep the existing glyphs and the font's name and license. If the updated subset is an OpenType file, encode it with `python -m fontTools.ttLib.woff2 compress subset.otf -o website/assets/fonts/song-sc.woff2` (FontTools with Brotli). Run `node --import tsx --test test/website/website.test.ts` from the project root to verify the WOFF2 file and heading coverage.

更新中文标题时，请保留已有字形、字体名称和许可。若新子集为 OpenType 文件，用上面的 FontTools 命令导出 WOFF2，再从项目根目录运行官网测试，检查文件格式和标题用字。

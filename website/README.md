# Qiuyue OS Project Website

Static, zero-dependency bilingual (Chinese / English) landing page for **Qiuyue OS** with light/dark theme support and interactive previews.

## Local Preview

Serve `website/` with any static HTTP server (ES modules require HTTP rather than `file://`):

```bash
python3 -m http.server -d website 4173
# or
npx --yes serve website -l 4173
```

Then open `http://127.0.0.1:4173` (add `?lang=en` or `?lang=zh` to force a language).

## Deployment

The live site is hosted at [https://qiuyue-os.github.io/](https://qiuyue-os.github.io/) via GitHub Pages from [`Qiuyue-OS/Qiuyue-OS.github.io`](https://github.com/Qiuyue-OS/Qiuyue-OS.github.io), which automatically syncs and publishes `Qiuyue-OS/Qiuyue/website/` with no build step (`.nojekyll` ensures GitHub Pages serves static files verbatim).

## Syncing Assets

Shared diagrams, product captures, and the favicon mirror `docs/assets/` and `src/webui/public/favicon.svg`. The train illustrations, diary pages, portraits, bilingual share cards, and additional WebUI captures live in `assets/coast/` and are independent of the sync script. The [self-hosted fonts](assets/fonts/LICENSE.md) include Simplified Chinese subsets for this page.

After updating diagrams or screenshots under `docs/assets/` or the root `docker-compose.yml` offered for download, run

```bash
node scripts/sync-website-assets.mjs
```

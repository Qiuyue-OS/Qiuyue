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

Shared visual assets (architecture SVGs, screenshots, mascot, and favicon) are mirrored from `docs/assets/` and `src/webui/public/favicon.svg` so `website/` can be deployed directly as a standalone static publish directory. Web fonts (JetBrains Mono, Newsreader, Outfit, and Plus Jakarta Sans, SIL OFL 1.1) are self-hosted directly under `website/assets/fonts/` and wired via `website/fonts.css` with zero external font requests.

After updating diagrams or screenshots under `docs/assets/` or the root `docker-compose.yml` offered for download, run

```bash
node scripts/sync-website-assets.mjs
```

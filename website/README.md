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

## Syncing Assets

Shared visual assets (architecture SVGs, screenshots, GIFs, mascot, and favicon) are mirrored from `docs/assets/` and `src/webui/public/favicon.svg` so `website/` can be deployed directly as a standalone publish directory (Cloudflare Pages, Vercel, GitHub Pages, or static hosting) with no build step.

After updating diagrams or screenshots under `docs/assets/` or the root `docker-compose.yml` offered for download, run

```bash
node scripts/sync-website-assets.mjs
```

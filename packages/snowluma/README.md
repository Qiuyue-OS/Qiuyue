# Optional External App: `snowluma` (QQ)

> **Optional third-party dependency & license notice:** This package is **not** installed or enabled by default and is kept separate from the root `qiuyue-digital-life` package. It consumes `@snowluma/sdk` 2.4.0 and a locally prepared API catalog, both of which remain under the upstream **SnowLuma Source-Available Non-Commercial License, version 1.0** (not MIT). Do not redistribute the built catalog or vendored SDK without checking the upstream license terms. See [`../../THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).

This directory is a self-contained **App SDK v3** (`apiVersion: 3`) package that connects a QQ account to Qiuyue through a separately hosted SnowLuma OneBot v11 WebSocket server. It includes per-instance feature flags for stickers (`stickers.sqlite` stored in `data/apps/<instanceId>/`), system faces, and Qzone post sharing ([ADR-0010](../../docs/adr/0010-expose-native-snowluma-actions.md), [ADR-0011](../../docs/adr/0011-perceive-all-snowluma-push-events.md), [ADR-0013](../../docs/adr/0013-share-qzone-posts-through-qzone-share-service.md), [ADR-0032](../../docs/adr/0032-extract-snowluma-as-optional-external-app.md)).

Because canonical identities in SQLite are platform-scoped (`qq:<accountId>:group:<id>`, `person:qq:user:<id>`), existing installations moving from the former built-in `snowluma` app keep all memories, impressions, action receipts, and continuity unchanged.

## Local setup

1. Install the optional SDK locally inside `packages/snowluma/` (root `npm ci` never installs `@snowluma/sdk`):

```bash
npm --prefix packages/snowluma install
```

2. Prepare the pinned local catalog under `.qiuyue-cache/snowluma/` (or set `QIUYUE_SNOWLUMA_CATALOG` to an existing catalog file):

```bash
npm --prefix packages/snowluma run sync
```

3. Build the external App folder into `output/apps/snowluma/` (`@snowluma/sdk` stays external and is not vendored into `index.mjs`):

```bash
npm --prefix packages/snowluma run build
```

4. Copy `output/apps/snowluma/` into your `apps/` directory (configured by `appsDirectory`) and install its runtime dependency there:

```bash
mkdir -p apps
cp -r output/apps/snowluma apps/snowluma
npm --prefix apps/snowluma install --omit=dev
```

5. Add a `qq_main` instance under `apps` in `config.json` (and optional `SNOWLUMA_TOKEN` in `credentials.json`):

```json
"qq_main": {
  "app": "snowluma",
  "accountId": "123456789",
  "tokenEnv": "SNOWLUMA_TOKEN",
  "tools": {
    "allow": "*",
    "deny": []
  },
  "settings": {
    "url": "ws://127.0.0.1:3001",
    "groups": [123456789],
    "maxStreamBytes": 32000000,
    "features": {
      "stickers": true,
      "faces": true,
      "qzoneShare": true
    }
  }
}
```

## Extracting to a standalone repository

This package imports only the public App SDK v3 surface (`../../src/app-sdk.js`, equivalent to `qiuyue-digital-life/app-sdk`), `@snowluma/sdk`, and Node built-ins. To move it into a separate repository (e.g. `qiuyue-app-snowluma`), copy this directory and replace relative `../../src/app-sdk.js` imports with `qiuyue-digital-life/app-sdk`.

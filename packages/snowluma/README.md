# Chat App: `snowluma` (QQ)

English | [简体中文](README.zh.md)

App SDK v3 (`apiVersion: 3`) package connecting a QQ account to Qiuyue OS through a separately hosted SnowLuma OneBot v11 **forward WebSocket** server (`ws://` or `wss://`). It includes per-instance companion capabilities for stickers (`stickers.sqlite` stored under `data/apps/<instanceId>/`), system faces, Qzone post sharing, and UTF-8 chat file reading ([ADR-0010](../../docs/adr/0010-expose-native-snowluma-actions.md), [ADR-0011](../../docs/adr/0011-perceive-all-snowluma-push-events.md), [ADR-0013](../../docs/adr/0013-share-qzone-posts-through-qzone-share-service.md), [ADR-0032](../../docs/adr/0032-extract-snowluma-as-optional-external-app.md)).

> **Isolated dependency & license notice:** Unlike `discord` and `telegram`, this package declares an external npm runtime dependency (`@snowluma/sdk` 2.4.0) in its own `package.json` and builds with a locally synced API catalog so the Qiuyue OS core kernel's root `package.json` stays dependency-free. `@snowluma/sdk` 2.4.0 and its generated catalog remain under the **SnowLuma Source-Available Non-Commercial License, version 1.0** (not MIT). `@snowluma/sdk` is kept external (never vendored into `index.mjs`). See [`../../THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) before redistributing build artifacts or catalogs.

## Prerequisites

- Repository root prepared with the Node.js version in [`.nvmrc`](../../.nvmrc) (needed for `esbuild` and the Qiuyue OS kernel daemon):
  ```bash
  npm ci && npm run build
  ```
- A separately installed and running SnowLuma server with a **forward WebSocket** endpoint enabled (for example `ws://127.0.0.1:3001`), plus its access token if authentication is enabled.
- The logged-in QQ account number (configured as a **string** in `accountId`).

## Install

From the repository root:

```bash
npm run app:install -- snowluma
```

(Equivalently, `npm --prefix packages/snowluma run deploy`.)

This automatically installs `packages/snowluma`'s isolated dependencies, syncs the pinned API catalog into `.qiuyue-cache/snowluma/` if missing, bundles `output/apps/snowluma/` (keeping `@snowluma/sdk` external), safely overwrites `apps/snowluma/` while preserving existing `node_modules/` and `.qiuyue-cache/`, and runs `npm --prefix apps/snowluma install --omit=dev` when runtime dependencies are missing or out of date. `packages/snowluma/package-lock.json` records the exact SDK version and integrity hash, and the build copies it beside the installed `package.json`, so both installs fetch the recorded package. Pass `--dir <path>` if your `config.json` uses a custom `appsDirectory`.

### Manual installation

```bash
npm --prefix packages/snowluma ci
npm --prefix packages/snowluma run sync
npm --prefix packages/snowluma run build
mkdir -p apps/snowluma
cp -R output/apps/snowluma/. apps/snowluma/
npm --prefix apps/snowluma install --omit=dev
```

### Troubleshooting catalog sync

`npm --prefix packages/snowluma run sync` downloads pinned API definitions into gitignored `.qiuyue-cache/snowluma/` (falling back to pinned mirrors on `raw.githubusercontent.com` when the upstream repository is unreachable).

- Behind a restricted network, set `HTTPS_PROXY` (or `HTTP_PROXY`) before running `npm run app:install -- snowluma` or `npm --prefix packages/snowluma run sync`. The `sync` script starts Node with `--use-env-proxy` so the download goes through it; running `node sync-catalog.mjs` directly does not.
- If you already have a synced catalog file on disk, point `QIUYUE_SNOWLUMA_CATALOG` to it:
  ```bash
  QIUYUE_SNOWLUMA_CATALOG=/path/to/catalog.json npm run app:install -- snowluma
  ```
- `packages/snowluma/build.mjs` refuses to build silently without a local catalog so you do not end up with an incomplete package lacking operation schemas. To override that check intentionally during local development, pass `--allow-missing-catalog`.

## Configure

Because `config.example.json` ships with zero chat instances enabled by default, you will not need credentials for any other chat platform. After installing, either start the WebUI (`npm start -- webui --config config.json`) and add the account under **Apps → + Add Instance** (saving `SNOWLUMA_TOKEN` under **Secrets** if your server enforces a token), or add an entry under `apps` in `config.json`:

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

- **`accountId`**: QQ account number as a string (not a JSON number).
- **`tokenEnv`**: Credential name (default `SNOWLUMA_TOKEN`). Provide its value in `credentials.json` (under `credentials`), an environment variable, or WebUI **Secrets** when your SnowLuma server requires authentication; omit or leave unset if your local server allows unauthenticated loopback connections.

### Settings

| Field | Default | Description |
| --- | --- | --- |
| `url` | `"ws://127.0.0.1:3001"` | Forward WebSocket URL of your SnowLuma server (`ws://` or `wss://`). |
| `groups` | `[]` | Group IDs to back-fill recent history from after reconnect; does **not** restrict which live group pushes are received. |
| `maxStreamBytes` | `32000000` | Maximum byte size accepted when streaming media/files through the SDK. |
| `features.stickers` | `true` | Enables `<instanceId>__search_stickers`, optional `desc` metadata on `add_custom_face`, anti-repeat recommendations, and an isolated per-instance vector index in `data/apps/<instanceId>/stickers.sqlite`. |
| `features.faces` | `true` | Enables `<instanceId>__view_face`, system face name resolution, and automatic face image lookup. |
| `features.qzoneShare` | `true` | Enables `<instanceId>__share_qzone_post` (requires `get_qzone_share_ark` and message-send permissions). |

### Companion tools & media notes

- **`<instanceId>__read_chat_file`**: Read-only, review-allowed helper for UTF-8 text and code chat attachments (`[file notes.txt, text]`, up to 256 KB); download URLs are resolved through `get_group_file_url` / `get_private_file_url`, while binary files such as archives or Office documents remain filenames in the chat record.
- **`get_record` & `fetch_ptt_text`**: `get_record` converts incoming QQ voice messages to MP3 on the SnowLuma server for audio-capable models (keep it enabled and ensure the SnowLuma server has its audio converter installed; conversion failures are surfaced in the observation line). Non-audio models can still inspect voice messages with `fetch_ptt_text` when enabled.
- **`get_msg`**: Refreshes lapsed image/video download URLs (QQ media URLs typically expire within a day) when reopening older references; keep permitted.
- **Rich cards & forwards**: Ark/JSON rich cards render their title, summary, and URL directly in chat records with on-demand cover viewing via `view_event_image`, and forwarded messages (`get_forward_msg`) expand into readable transcripts using `timeZone`.
- Supports multiple independent instances (for example `qq_main`, `qq_alt`) with distinct `accountId` values and endpoints. Reload mode is `restart`.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

## Memory continuity for existing installations

Because canonical identities in SQLite are platform-scoped (`qq:<accountId>:group:<id>`, `person:qq:user:<id>`), existing installations keeping the same database, `instanceId`, and `accountId` retain all memories, impressions, action receipts, and history unchanged.

## Extracting to a standalone repository

This package imports only the public App SDK v3 surface (`../../src/app-sdk.js`, equivalent to `qiuyue-digital-life/app-sdk`), `@snowluma/sdk`, and Node built-ins (`node:*`). To maintain it in a separate repository (for example `qiuyue-app-snowluma`), copy `packages/snowluma/` and replace relative `../../src/app-sdk.js` imports with `qiuyue-digital-life/app-sdk`.

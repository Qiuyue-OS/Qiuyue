# Apps

[Back to README](../README.md) · [简体中文](apps.zh.md)

The **App Layer (User Space)** is how Qiuyue OS connects its single unified Agent to external worlds and capabilities while keeping the core kernel strictly platform-neutral ([ADR-0001](adr/0001-one-agent-across-group-environments.md), [ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md), [ADR-0033](adr/0033-move-all-chat-apps-to-packages.md), [ADR-0034](adr/0034-digital-life-operating-system-architecture.md), [Glossary](../GLOSSARY.md)).

Qiuyue OS separates runtime responsibilities into three clear tiers:

1. **Digital Life Kernel (`src/` core runtime):** Platform-neutral identity, long-term memory, continuous perception, single-attention scheduling, task inspection, working context, action ledger, quotas, conversation policies, and Life Snapshot v2 backup/restore—containing no chat or external platform logic.
2. **Pre-installed system apps (`src/apps/`, 5 singletons):** `drawing`, `gallery`, `web-reader`, `web-search`, and `workspace`—platform-neutral, hot-reloadable singleton apps bundled with the OS.
3. **Installed app packages (`packages/` → `apps/`):** First-party chat apps (`local-chat`, `discord`, `telegram`, `qq-bot`), Life & Media apps (`bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, `voice-tts`), governed bridge apps (`mcp-bridge`), and any operator-authored App SDK v3 package installed into `appsDirectory`.

Pre-installed system apps in `src/apps/<appId>/` and installed packages in `apps/<appId>/` implement the **exact same App SDK v3 contract** with zero privilege distinction:

- **App:** A self-contained user-space platform or capability package described by a static manifest (`app.json`, `apiVersion: 3`), an optional static operation catalog (`catalog.json`), and an executable `AppDefinition` entrypoint (`index.mjs` for external apps).
- **App Instance:** A named configuration and running entity of an App (for example `qq_main`, `telegram_main`, `discord_main`, `bili_main`, `bili_alt`, or `drawing`). Multi-instance apps can run multiple independent accounts or endpoints at once under separate tool namespaces and isolated `data/apps/<instanceId>/` directories; singleton apps have one instance whose key equals the App ID.
- **Platform Account:** An external platform identity carried by any App Instance whose manifest declares `traits.account`. Only one enabled instance may use a given `${platform}:${accountId}`, even across different Apps. A disabled standby may keep the same `accountId`. Canonical conversations and contacts remain independent of which App implementation accesses them.

Runtime differences are declared through static `traits` (`multiInstance`, `reload`, `essential`, `account`) rather than hardcoded runtime categories.

- [Built-in pre-installed apps](#built-in-pre-installed-apps)
- [Installable app packages (`packages/`)](#installable-app-packages-packages)
- [Static offline contract and traits](#static-offline-contract-and-traits)
- [Configuration, tool naming, permissions, and credentials](#configuration-tool-naming-permissions-and-credentials)
- [Authoring apps with App SDK v3](#authoring-apps-with-app-sdk-v3)
- [CLI, hot reload, and control operations](#cli-hot-reload-and-control-operations)
- [Upgrading an installation](#upgrading-an-installation)
- [Offline migration](#offline-migration)
- [WebUI management](#webui-management)

## Built-in pre-installed apps

The Qiuyue OS kernel stays platform-neutral and ships **5** hot-reloadable system singleton apps pre-installed in `src/apps/` ([ADR-0033](adr/0033-move-all-chat-apps-to-packages.md), [ADR-0034](adr/0034-digital-life-operating-system-architecture.md)):

| App ID | Category | Multi-instance | Reload | Default enabled | Default credential | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `drawing` | `creative` | No | `hot` | No | `MODEL_API_KEY` | Asynchronous text-to-image generation and reference-guided image editing (`imagen`) via OpenAI-compatible endpoints |
| `gallery` | `creative` | No | `hot` | Yes | — | Persistent gallery (`search_drawings`, `view_drawing`, `update_drawing`), semantic/keyword retrieval, and `drawing:<uuid>` media resolution |
| `web-reader` | `utility` | No | `hot` | Yes | — | SSRF-protected public webpage extraction (`read_webpage`) as clean Markdown with `offset` pagination and article image URLs |
| `web-search` | `utility` | No | `hot` | No | Provider default (e.g. `DEEPSEEK_API_KEY`, `TAVILY_API_KEY`, `BOCHA_API_KEY`, `BRAVE_API_KEY`) | Multi-provider public web search (`search_web`) supporting DeepSeek, self-hosted SearXNG, Tavily, Bocha, and Brave Search |
| `workspace` | `workspace` | No | `hot` | Yes | — | Isolated personal workspace (`workspace_list`, `workspace_read`, `workspace_write`, `workspace_delete`) for Markdown/text/JSON/CSV notes, drafts, and pursuit files, with a read-only WebUI `files` view |

- **`drawing`** (`defaultEnabled: false`): Exposes `imagen` for asynchronous text-to-image generation (`/images/generations`) and reference-guided editing/generation (`/images/edits`, up to 5 reference images from the gallery or viewable events, optional `aspect_ratio`/`size` and `transparent_background`). Uses `tokenEnv` (default `MODEL_API_KEY`, optional fallback `settings.apiKeyEnv`) and `settings`: `baseUrl`, `model`, `timeoutMs` (default `300000`), `dir` (default `"data/drawings"`). Completed or failed jobs enter the event queue as self-originated `drawing` events and persist into the gallery catalog even when gallery tools are disabled.
- **`gallery`** (`defaultEnabled: true`): Exposes `search_drawings` (read-only, review-allowed), `view_drawing` (read-only, review-allowed, attaches local image bytes via `call.attachImageData`), and `update_drawing` (including `reference: true` for reusable character/style anchors), plus `resolveMedia` / `mediaPreviewUrl` / `imageViewer` for permanent `drawing:<uuid>` references and revision-checked operator `manage` commands (`update`, `delete`). When `apps.gallery.settings.dir` is omitted, **`gallery` inherits `apps.drawing.settings.dir`** (falling back to `data/drawings`). Disabling `drawing` still leaves `gallery` fully functional for browsing, searching, viewing, and reusing saved works—and serving saved pictures for drawing events.
- **`web-reader`** (`defaultEnabled: true`): Exposes `read_webpage` (read-only) with SSRF-protected `publicFetch`, `@mozilla/readability` + `linkedom` + `turndown` Markdown extraction, pagination in at most 12,000 UTF-16 units per page (continue at `nextOffset`), plain-text/JSON passthrough, and deduplicated article image URLs for `view_event_image`. Settings: `timeoutMs` (default `15000`), `maxBytes` (default `2000000`).
- **`web-search`** (`defaultEnabled: false`): Exposes `search_web` (read-only) once enabled, with switchable `settings.provider` (`"deepseek"` default for backward compatibility, `"searxng"`, `"tavily"`, `"bocha"`, or `"brave"`), `maxResults` (default `8`, up to `20`), optional `language`, `timeoutMs` (`15000`), `maxBytes` (`2000000`), `requestGapMs` (`1000`), `requestsPerDay` (`200`), and `cooldownMs` (`900000`). Uses `settings.searchUrl` for `deepseek` (default `"https://api.deepseek.com/v1/tools/search"`), `settings.baseUrl` for self-hosted `searxng` (default `"http://127.0.0.1:8080"`, loopback/LAN allowed, redirects refused), and fixed official HTTPS endpoints for `tavily`/`bocha`/`brave`. Resolves credentials via `tokenEnv` (optional fallback `settings.searchKeyEnv`, defaulting per provider to `DEEPSEEK_API_KEY`, `SEARXNG_API_KEY`, `TAVILY_API_KEY`, `BOCHA_API_KEY`, or `BRAVE_API_KEY`; auth is optional for `searxng`). Without a required credential the tool remains visible when enabled and reports the missing credential when called, while `validate` emits a warning unless `apps["web-search"]` is disabled.
  - The inline key editor follows the draft in order of precedence, `tokenEnv`, `settings.searchKeyEnv`, then provider default. Switching providers clears unsaved secret input and keeps explicit names. Keys are saved separately and immediately. Replacing a shared key affects all models and apps using it. Anonymous SearXNG and public YouTube channel browsing work without keys even for essential instances.
- **`workspace`** (`defaultEnabled: true`): Exposes `workspace_list` (read-only, review-allowed), `workspace_read` (read-only, review-allowed, paginated UTF-8 reader returning `sourceId`), `workspace_write` (`overwrite` or `append`), and `workspace_delete` (prunes empty subdirectories). Stores `.md`, `.txt`, `.json`, and `.csv` files safely inside `data/apps/workspace/` (enforcing relative paths without symlinks, `..`, or dotfiles, max depth 4, and configurable `maxFileBytes` default `131072`, `maxFiles` default `500`, `maxTotalBytes` default `20971520`). Declares a read-only WebUI `files` view (`manage('view')`, plus `manage('read')`).

### Canonical conversation and person identity

Platform identifiers are strings, never JavaScript integers. Examples of canonical conversation references:

- `local:default:private:main`
- `discord:1234567890123456789:channel:987654321098765432`
- `telegram:1000000002:private:1000000003`
- `telegram:1000000002:thread:-100123%2F17`
- `qqbot:102030405:group:GRP_OPENID_1`

Conversation identity includes the platform account and excludes the App implementation name. Development scopes use `conversation:<canonical conversation ref>`, `person:<platform>:user:<id>`, and `global`. Reusing an instance ID for a different account is rejected; when switching to another App implementation for the same platform, keep the same database, `accountId`, and `instanceId`.

## Installable app packages (`packages/`)

All first-party chat platform apps, online-life/media apps, and bridge apps live symmetrically under `packages/`. Every package targets App SDK v3 (`apiVersion: 3`), defaults to `defaultEnabled: false`, declares `multiInstance: true`, imports only the public SDK surface (plus Node built-ins and any package-local runtime dependencies), and installs into `apps/` via the OS package manager (`apps install`) or `npm run app:install`:

```sh
npm start -- apps packages --config config.json
npm start -- apps install local-chat discord --config config.json
# Also accepts local directories, .tgz/.tar.gz archives, or git URLs:
npm start -- apps install ./my-app https://example.com/app.git --dir /path/to/apps
# Equivalent shorthand for first-party packages under packages/:
npm run app:install -- --list
npm run app:install -- <id...> [--dir /path/to/apps]
```

Both `apps install` and `scripts/install-app.mjs` validate `app.json` and `catalog.json` statically offline (never executing untrusted code, [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)), check that root build dependencies (`esbuild`) are installed when building from source, install package-local `dependencies` inside `packages/<id>/` (with `npm ci` when a lockfile exists), run `sync` when a required local API catalog is absent, replace files inside `<appsDir>/<id>/` safely in place (refusing symlinks, path traversal, built-in ID shadowing, and directory overlaps while preserving `node_modules/` and `.qiuyue-cache/`), run `npm install --omit=dev` when runtime dependencies are declared, and record source provenance plus a deterministic SHA-256 integrity hash in `<appsDir>/.qiuyue-apps.lock.json` (mode `0600`).

### Chat platforms

All four chat apps declare `category: "chat"`, `multiInstance: true`, and `provides: ["messaging.sendText", "messaging.sendLink", "messaging.sendMedia", "messaging.sendVoice"]`:

| App ID | Platform & transport | Reload / Essential | Account & default credential | Catalog & dependencies | Guide |
| --- | --- | --- | --- | --- | --- |
| `local-chat` | Local social chat via CLI & WebUI (`manage('send')` / `manage('view')`) | `hot` / `false` | `local` (`^[a-zA-Z0-9_-]{1,32}$`), `tokenOptional: true` (no credentials needed) | 2 native operations (`send_message`, `list_messages`, MIT) + read-only WebUI `messages` view; no runtime npm dependencies | [`packages/local-chat/README.md`](../packages/local-chat/README.md) |
| `discord` | Discord Gateway v10 & REST API v10 (built-in `fetch` / `WebSocket`) | `restart` / `true` | `discord` (`^[1-9][0-9]{16,20}$`), `DISCORD_BOT_TOKEN` | 44 native REST operations (`packages/discord/catalog.ts`, MIT); no runtime npm dependencies | [`packages/discord/README.md`](../packages/discord/README.md) |
| `telegram` | Telegram Bot API HTTP, multipart uploads & optional long polling | `restart` / `true` | `telegram` (`^[1-9][0-9]{0,19}$`), `TELEGRAM_BOT_TOKEN` | All 187 `ApiMethods` from `@grammyjs/types` 5.0.0 (`packages/telegram/catalog.json`, MIT; regenerate via `npm run sync:telegram`); no runtime npm dependencies | [`packages/telegram/README.md`](../packages/telegram/README.md) |
| `qq-bot` | Tencent Official QQ Bot OpenAPI v2 (WebSocket Gateway or Ed25519 Webhook; compatible gateways supported) | `restart` / `true` | `qqbot` (`^[0-9]{5,20}$`), `QQ_BOT_SECRET` | 60 native REST operations covering QQ Groups, C2C private chats, and QQ Guilds (`packages/qq-bot/catalog.ts`, MIT); no runtime npm dependencies | [`packages/qq-bot/README.md`](../packages/qq-bot/README.md) |

- **`local-chat`** supports private and group conversations (`local:<accountId>:<private|group>:<roomId>`) without an external account. Messages sent through the CLI (`apps manage <id> send`) or WebUI are ordinary **social requests** ([ADR-0003](adr/0003-separate-runtime-control-from-social-requests.md)). It supports `drawing:<uuid>` and `voice:<uuid>` media references and peer-app capability sharing.
- **`discord`:** Verifies identity against `accountId` via both `GET /users/@me` and Gateway `READY`. Declares 16 frequent operations up front and defers the rest via `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Supports `files: ["drawing:<uuid>"]` / `voice:<uuid>` multipart uploads and Discord CDN image/audio/video/PDF perception.
- **`telegram`:** Verifies identity via `getMe`. By default, each account declares eight common operations up front. Other permitted operations load through `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Setting `model.deferredTools` to `never` sends all permitted schemas on every request and can exhaust the input budget. Long polling persists each update before advancing the saved offset and serializes with `getUpdates`, `setWebhook`, `deleteWebhook`, `close`, and `logOut`. Downloading incoming media requires `getFile` permission; bot-token download URLs stay inside the app. Supports local `{ "file", "filename", "contentType" }` uploads and `drawing:<uuid>` references.
- **`qq-bot`:** Connects Tencent's official QQ Bot OpenAPI (and compatible QQ Bot API v2 gateways) using `accountId` (AppID) and `tokenEnv` (AppSecret, default `QQ_BOT_SECRET`) via OAuth2 `getAppAccessToken` or optional `authMode: "static"`. Supports outbound WebSocket Gateway (default) and local Ed25519 Webhook callback (`receive: "webhook"`), automatic passive `msg_id` backfilling with persisted monotonic `msg_seq`, rich media uploads (`file_data` / multipart `file_image`), and optional shell-free `silkEncoder` voice transcoding. Coexists cleanly alongside third-party `platform: "qq"` apps (such as an externally installed standalone `qiuyue-app-snowluma`).

Telegram 1.0.2 declares the permitted subset of `getChat`, `sendMessage`, `sendPhoto`, `sendSticker`, `sendVoice`, `sendDocument`, `sendVideo` and `setMessageReaction` up front under on-demand loading. For a first-party 1.0.1 installation, update the installed package with **Update official apps** or `npm start -- apps upgrade telegram --config config.json`, then restart the daemon. Updating the kernel alone leaves the installed catalog unchanged.

### Online-life & media apps

All six declare `multiInstance: true`, `reload: "hot"`, and `essential: false` (zero isolated runtime npm dependencies), consume standard `messaging.*` capabilities via `requires`, and expose read-only declarative WebUI `views`:

| App ID | Category | Requires / WebUI view | Account / default credential | Bare operations (e.g. `<instanceId>__<op>`) |
| --- | --- | --- | --- | --- |
| `bilibili` | `social` | `messaging.sendLink` · `history` (`cards`) | `bilibili` (optional `accountId`), `BILIBILI_COOKIE` | `browse`, `following`, `read`, `history`, `keep`, `like`, `share` (e.g. `bili_main__read`, `bili_alt__like`) |
| `xiaohongshu` | `social` | `messaging.sendLink` · `history` (`cards`) | `xiaohongshu` (optional `accountId`), `XIAOHONGSHU_TOKEN` | `browse`, `read`, `history`, `keep`, `like`, `share` (e.g. `xhs_main__read`, `xhs_main__share`) |
| `rss` | `social` | `messaging.sendLink` · `history` (`cards`) | Public RSS, Atom and JSON Feed URLs, no credentials | `feeds`, `browse`, `read`, `history`, `keep`, `share` |
| `youtube` | `social` | `messaging.sendLink` · `history` (`cards`) | Public channel IDs and video links, optional `YOUTUBE_API_KEY` for search and comments | `browse`, `read`, `history`, `keep`, `share` |
| `music` | `social` | `messaging.sendLink` · `library` (`cards`) | — (`MUSIC_API_TOKEN` optional for custom NetEase API) | `search`, `read`, `history`, `keep`, `share` (e.g. `music_main__search`) |
| `voice-tts` | `creative` | `messaging.sendVoice` · `library` (`audio`) | — (`VOICE_TTS_API_KEY`) | `speak`, `library`, `send` (e.g. `voice_main__speak`) |

Install both readers with `npm run app:install -- rss youtube` or select their offline packages in the desktop app. Add `rss_main` with `settings.feeds` and `yt_main` with `settings.channels`. Neither requires an account. Both keep bookmarks and reading positions locally. YouTube playback is off by default. See [Online life](online-life.md#rss-and-youtube) for a working configuration, tool arguments, optional credentials and playback limits.

### Bridge apps

| App ID | Category | Transport & governance | Permissions / WebUI view | Bare operations (`<instanceId>__<op>`) | Guide |
| --- | --- | --- | --- | --- | --- |
| `mcp-bridge` | `bridge` | Streamable HTTP JSON-RPC 2.0 (SSE/sessions, SSRF + redirect guards) or shell-free `stdio` subprocess; `reload: "hot"`, `essential: false`, kernel `ctx.quota('mcp_requests')`, ADR-0008 action ledger | `permissions: { history: "none" }` · `tools` (`list`) | `list_tools`, `call_tool`, `list_resources`, `read_resource` | [`packages/mcp-bridge/README.md`](../packages/mcp-bridge/README.md) |

### Building without installing (`npm run build:apps`)

To build into `output/apps/<id>/` without copying into `apps/`:

```sh
# Build all 11 self-contained packages, also staged for offline desktop installation
npm run build:apps
# Build one or more specific packages:
npm run build:apps -- local-chat discord telegram qq-bot mcp-bridge
```

`packages/build.mjs` validates `app.json` (`apiVersion: 3`) and `catalog.json` (generated from `catalog.ts` for a package that keeps no JSON file), bundles `index.ts` for Node 24 ESM with esbuild, preserves `LICENSE` files when present, and delegates explicit packages with a local `build.mjs` when provided. To copy a built directory manually without nesting into an existing folder, use `mkdir -p apps/<id> && cp -R output/apps/<id>/. apps/<id>/` (and `npm --prefix apps/<id> install --omit=dev` if `output/apps/<id>/package.json` declares `dependencies`).

For a release check, build the kernel and all official apps, then run `npm run check:app-upgrades` (which builds the latest reachable `v*` release tag in a temporary directory; pass `--base-ref <ref>` for a specific baseline, or pass a pre-built directory directly with `node scripts/check-app-upgrades.mjs /path/to/previous/output/apps`). The check installs that baseline in a temporary directory, compares all packaged files (including shared code), refuses shallow-clone or self-comparison no-ops, and verifies the new versions, offline upgrades and lockfile integrity. Changed official bundles need a higher version to appear in the desktop update list.

## Static offline contract and traits

Every external app directory under `apps/<appId>/` contains:

1. `app.json` (**required**, `apiVersion: 3`) — static metadata, `traits`, `defaults`, and `configSchema`.
2. `catalog.json` (optional, or custom relative path via `catalogFile`) — static operation list, `frequent` list, and provenance.
3. `index.mjs` (or ES-module `index.js`) — executable entrypoint, loaded **only** by the daemon.

Built-in apps export the exact same manifest and catalog shapes, so `AppRegistry`, offline `validate`, and the standalone `webui` process use one unified code path without built-in special cases. Following [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md), **`validate` and `webui` read only static JSON manifests and catalogs and never import or execute external app code**, and `webui` never writes the life database.

### `app.json` (`apiVersion: 3`)

```json
{
  "id": "discord",
  "apiVersion": 3,
  "name": "Discord",
  "version": "1.0.0",
  "description": "Connect a Discord Bot via Gateway v10 and REST API v10.",
  "category": "chat",
  "apiVersionLabel": "discord-rest-v10",
  "contextVersion": "1",
  "catalogFile": "catalog.json",
  "defaultEnabled": false,
  "traits": {
    "multiInstance": true,
    "reload": "restart",
    "essential": true,
    "account": {
      "platform": "discord",
      "accountIdPattern": "^[1-9][0-9]{16,20}$",
      "required": true,
      "defaultTokenEnv": "DISCORD_BOT_TOKEN"
    }
  },
  "defaults": {
    "apiBaseUrl": "https://discord.com/api/v10",
    "gatewayUrl": "wss://gateway.discord.gg/?v=10&encoding=json",
    "intents": 65025,
    "allowGuildIds": [],
    "maxFileBytes": 25000000
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "apiBaseUrl": { "type": "string", "minLength": 1, "title": "API Base URL" },
      "gatewayUrl": { "type": "string", "minLength": 1, "title": "Gateway URL" },
      "intents": { "type": "integer", "minimum": 0, "maximum": 131071, "title": "Gateway Intents" },
      "allowGuildIds": { "type": "array", "items": { "type": "string", "pattern": "^\\d{1,20}$" }, "title": "Allowed Guild IDs" },
      "maxFileBytes": { "type": "integer", "minimum": 1, "title": "Max File Bytes" }
    }
  }
}
```

Rules enforced on `app.json`:

- `id` must match the directory name, match `/^[a-z][a-z0-9-]{0,63}$/`, and must not be `all`. External apps cannot shadow built-in IDs.
- `apiVersion` must be `3`.
- `category` is one of 8 OS categories: `"chat"`, `"social"`, `"creative"`, `"utility"`, `"embodiment"`, `"sense"`, `"workspace"`, or `"bridge"`.
- `catalogFile`, if set, must be a safe relative path inside the app directory (no `..`, leading `/`, backslashes, or symlinks).
- `provides` / `requires` declare optional capability IDs matching `/^[a-z][a-zA-Z0-9._-]{0,63}$/` (for example `"messaging.sendLink"`, `"messaging.sendVoice"`).
- `permissions` declares optional least-privilege runtime boundaries enforced by the host when present:
  - `network?: string[]` — allowlist of destination hosts (`"api.example.com"`, `"*.domain.com"`, or `"loopback"`) enforced on `ctx.http.fetch` / `ctx.http.fetchImage`.
  - `history?: "none" | "self"` — `"none"` blocks `ctx.history.*`; `"self"` permits instance-scoped read-only history queries.
  - `peerCapabilities?: string[]` — allowlist of peer capability IDs callable via `call.apps.invokeCapability`.
  - `credentials?: string[]` — allowlist of credential names readable via `ctx.credential(name)` (the instance's own `ctx.tokenEnv` is always permitted).
  - Omitting `permissions` keeps legacy unrestricted behavior for backward compatibility.
- `views` declares optional static read-only WebUI views (`{ id, title, titleZh?, description?, descriptionZh?, layout: "list" | "grid" | "audio" | "cards", manageCommand, mediaCommand?, detail? }`), rendered via `GET /api/apps/:instanceId/view/:viewId` without executing app code in `webui` ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)). Audio views may declare a read-only `mediaCommand` (matching `view*` / `read*`) returning `{ path, kind: "audio", ext, mimeType? }` for items carrying `mediaId`; WebUI resolves `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` inside `data/apps/<instanceId>/` with symlink, hardlink, path-containment, and magic-byte verification (never exposing WebUI HTTP routes to app code or allowing arbitrary file/URL reads).
- `defaultInstancePrefix` suggests a naming prefix in the WebUI add-instance wizard (such as `"local"` or `"mcp"`); `extraOperations` lists non-catalog `ctx.tool()` operation names recognized by `tools.allow`/`tools.deny`.
- Top-level string properties in `configSchema.properties` annotated with `"credential": true` declare credential **environment variable names** (never secret values), enabling automatic credential discovery and redaction.
- Static `app.json` fields are authoritative at load time: if the exported module also specifies manifest fields or `traits`, they must agree with `app.json`.

### WebUI contributions (`contributes`)

Declare optional WebUI features in `app.json`. The WebUI reads static declarations and saved data without executing an installed App. Live views, social input and confirmed management commands use the running instance through the daemon. See the [working manifest and handlers](../sdk/app-sdk/README.md#webui-contributions).

`composer` takes one object. Other keys take arrays of up to 32 entries, except for the larger `operations` catalog. Use a unique, stable `id` within each array matching `/^[a-z][a-z0-9_-]{0,63}$/`. Operations use bare operation names and media rules use a `prefix` instead. Give models, settings, navigation, widgets, actions, operations and collections a bilingual `title` such as `{"en":"Speech synthesis","zh":"语音合成模型"}`. Views keep their string `title` and optional `titleZh`.

| Key | WebUI behavior | Fields |
| --- | --- | --- |
| [`operations`](app-onboarding.md#action-log) | Names a tool or action in diagnostics | `id` is the bare operation. Labels merge with `management.operations`, with up to 512 distinct names. |
| [`activities`](app-execution.md#show-a-live-activity) | Shows a coarse live status | `kind` and at least one of `operation` or `job` |
| [`composer`](app-messages.md#interactive-chat) | Accepts social messages in Conversations | `protocol`, `view`, `bindings`, `groups`, `imageUploads` and `xray` |
| [`media`](app-resources.md#media-references) | Resolves an App's media references | `kind` and `prefix`. Audio requires `view` and may provide `offlineIndex`. |
| [`collections`](app-resources.md#collections) | Lists retained works by instance in Gallery | `kind` matches the resource job. Each kind belongs to one collection in the App. |
| `models` | Adds an editor under **Models** | `capability`, `protocol`, `bindings`, optional `fields` |
| `settings` | Groups instance fields under **App settings** in the configuration page | `fields` |
| `views` | Supplies a read-only view, also available through `manifest.views` | Same descriptor as top-level `views`. Existing declarations continue to work. |
| `navigation` | Opens a view from a shortcut | `view` names a view in the same App |
| `widgets` | Previews a view on **Overview** | `view` names a view in the same App |
| `actions` | Prompts the operator before calling a named `ctx.manage` handler on that instance | Bilingual `confirm` and a `command` matching `/^action_[a-z][a-z0-9_]{0,55}$/`. The handler receives no user arguments. |

Use `operations` to label activity the Agent initiates, `actions` to add buttons for the operator and `composer` for social input. For non-message actions, `ctx.display` can add an `activity` with a target, summary and media. The log uses the recorded action outcome. It can show the saved presentation while offline and combine a tool call with its linked action without inferring a match from timestamps.

A `list` view can offer a [text reader](app-onboarding.md#text-details) with `"detail": {"kind":"text","manageCommand":"read"}`.

For example, a speech App can contribute a model editor with this `contributes` value.

```json
{
  "models": [{
    "id": "speech",
    "title": { "en": "Speech synthesis", "zh": "语音合成模型" },
    "capability": "speech-synthesis",
    "protocol": "openai-compatible",
    "bindings": { "model": "settings.model", "baseUrl": "settings.baseUrl", "credential": "tokenEnv" },
    "fields": ["voice", "speed"]
  }]
}
```

Declare `traits.credential` with `token-first` precedence (the default) and omit `traits.account` for model integrations. Bind the model ID and base URL to **two distinct string properties** under `settings`. Bind the credential name to the instance's `tokenEnv`. Use `openai-compatible` for provider selection and model discovery or `manual` for typed IDs. The App implements the model call using `ctx.settings` and its credential.

In both `models` and `settings`, `fields` lists up to 64 writable, non-credential property names from `configSchema.properties`, without the `settings.` prefix. Omit the two bound properties from a model's extra fields. Saving either form updates the same `apps[instanceId]` configuration.

For an action, register a matching handler such as `ctx.manage('action_reindex', async () => { await rebuildIndex() })`. The host supplies `{}` and ignores the return value. Throw or reject on failure. If the outcome is uncertain, check the instance before trying again.

### Chat history presentation

Chat Apps return [`content`](../sdk/app-sdk/src/chat-presentation.ts) from the `event` and `action` hooks of [`ctx.messages`](app-messages.md). The App interprets its native format at ingestion and dispatch. WebUI reads the saved result even while the daemon is offline. A new native card format only needs a change to the App's parser.

Declare identity rules and permitted hosts in `app.json`.

```json
{
  "chatPresentation": {
    "label": "Example",
    "imageHosts": ["cdn.example.org"],
    "avatars": {
      "user": "https://cdn.example.org/{accountId}/people/{id}",
      "group": "https://cdn.example.org/rooms/{id}"
    },
    "privatePeer": { "nameFields": ["author.name"] },
    "linkHosts": ["posts.example.org"]
  }
}
```

- Declare `privatePeer` when a private room ID identifies the other person. `groupNicknameField` can supply a platform nickname from that person's group messages within the same account and instance. Choose a field independent of group aliases.
- `avatars.userField` and `avatars.groupField` select explicit URLs from event payloads. Templates use the App's own ID namespace. Omit a template when the platform supplies no reliable mapping.
- Use exact public HTTPS hosts in `imageHosts`. If present, `permissions.network` narrows this list. WebUI checks redirects and image bytes, limits downloads to 5 MiB per image and exposes only signed same-origin preview paths to the operator. Expired URLs fall back to a placeholder.
- For expiring image URLs, set `chatPresentation.refreshCommand` to a read-only command such as `read_image_url`. After HTTP 400, 401, 403, 404 or 410, WebUI asks the daemon to pass `{ eventId, index }` to the bound App Instance. Check the retained event, conversation and zero-based index in `content.attachments` before returning `{ url }`. Return `null` if the image cannot be verified. WebUI rechecks the source and event, retries once and does not persist the new URL.
- Received covers use the same `imageHosts` rules as chat images. Only HTTPS links on exact `linkHosts` without credentials, custom ports, query strings or fragments open on click. A card without an eligible link still shows its content.

#### Upgrading chat history

Back up the database and upgrade the chat Apps together. Return content from `ctx.messages` and remove `segments`, `attachments` and `sentDrawingFields` from the manifest. Keep avatar rules, allowed hosts and the read-only refresh command. Older field selectors are no longer supported.

The daemon [backfills history](app-messages.md#upgrading-a-chat-app) once per instance and account, preserving original messages, delivery status and receipts. Interrupted batches resume on restart. Restoring an older snapshot runs the migration at the next startup. Disabled Apps and Apps denied history access do not run the migration. WebUI never executes App code.

### Declarative traits

| Trait | Type | Default | Runtime semantics |
| --- | --- | --- | --- |
| `multiInstance` | `boolean` | `false` | When `true`, `config.apps` may declare any number of named instances and **all tools are strictly namespaced as `<instanceId>__<op>`**. When `false`, the instance key must equal the App ID and tool names remain unprefixed. |
| `reload` | `'hot' \| 'restart'` | `'hot'` | `'hot'` allows between-thought reload via `apps reload` ([ADR-0021](adr/0021-reload-scoped-plugins-between-thoughts.md)). `'restart'` marks apps with persistent connections, long polling, or exclusive update streams (`qq-bot`, `telegram`, `discord`), refusing hot reload so overlapping consumers cannot compete for updates. |
| `essential` | `boolean` | `true` when `account` is set and `reload === 'restart'`; otherwise `false` | When `true`, startup failure aborts daemon boot cleanly instead of continuing with a missing primary social account and resetting working context. When `false`, startup errors stay isolated to that instance. Operators can override `essential` per instance in `config.json`. |
| `account` | `{ platform, accountIdPattern?, required?, defaultTokenEnv?, tokenOptional?, tokenFormat? }` | `undefined` | Binds an instance to an external or local platform identity. `required` defaults to `true` (set `false` for dual anonymous/logged-in apps like `bilibili` and `xiaohongshu`); `tokenOptional: true` marks credential-free accounts such as `local-chat`. `${platform}:${accountId}` must be unique across enabled instances. Use `tokenFormat` to require a nonblank value (`non-empty`) or a decimal ID followed by a colon and a URL-safe token (`id-token`) during static validation. |
| `credential` | `{ aliasField?, defaultEnv?, providerField?, providerDefaultEnvs?, precedence?, policy?, missingDiagnostic? }` | `undefined` | Formally declares how WebUI and validation resolve an instance's credential name and enablement requirement without app-ID hardcoding: `aliasField` links a top-level `credential: true` settings field to `tokenEnv`; `defaultEnv` or `providerField` + `providerDefaultEnvs` supply fallback env names; `precedence` selects `'token-first'` (default), `'settings-first'`, or `'settings-over-default-token'`; and `policy` declares `'optional'`, `'essential'`, or `'required'`. |

### `catalog.json`

Multi-operation and permission-managed apps ship `catalog.json` alongside `app.json`:

```json
{
  "source": {
    "name": "Discord REST API",
    "version": "discord-rest-v10",
    "license": "MIT"
  },
  "frequent": ["createMessage", "getChannelMessages", "createReaction"],
  "actions": [
    {
      "name": "createMessage",
      "category": "messages",
      "summary": "Post a message to a guild text or DM channel.",
      "readOnly": false,
      "inputSchema": { "type": "object", "properties": {}, "required": [] }
    }
  ]
}
```

- `source` records upstream provenance (`name`, `version`, optional `license` and `url`).
- `frequent` lists bare operation names declared up front; remaining catalog actions defer behind `find_tools` where supported ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)).
- `actions` declares each operation's `name`, `readOnly`, `inputSchema` (`type: "object"`), and optional `recordResult` (boolean, default `true`; set `false` on `readOnly` actions to return live query results directly without duplicating them into a separate `events` row), `category`, `summary`, `stream`, `invariants`, `returns`, `returnsSchema`, and `examples`.
- Both offline `validate` and the WebUI **Tool Permissions** panel read `catalog.json` directly without running app code.

### Loading tools within the input budget

With `model.deferredTools` set to `auto`, ask `find_tools` for up to eight permitted names in priority order. Use full instance names such as `telegram_main__getChatMember` when accounts overlap. Permission checks, including explicit denials and catalog `defaultDeny`, still apply. The kernel estimates the next request with the current conversation, full declarations, results and space for a runtime update. A large tool can stay `deferred` while a later small one loads. Use only `loaded` or `available` tools on the next step. Retry deferred names individually after compaction. If a single declaration still cannot fit, the operator can reduce the initial tool set or choose a larger window. With `in-place-only`, routes without incremental additions declare everything up front, just like `never`.

Large documentation stays out of the lookup result. For example, pass `{"names":["telegram_main__answerInlineQuery"],"documentationOffset":0}` to `find_tools` and follow `documentation.nextOffset` until null. Concatenate the returned `documentation.text` fragments to recover the full JSON. A documentation-only request does not load the tool. To load it, omit `documentationOffset`. Existing App SDK v3 catalogs and `documentation()` callbacks need no changes. Older kernels may return the whole document at once and lack the budget check. Upgrade the kernel as well as the package to get both protections.

## Configuration, tool naming, permissions, and credentials

Four top-level keys in `config.json` govern all built-in and external apps:

- `appsDirectory` (default `"apps"`): directory holding external `apps/<appId>/` packages, resolved relative to `config.json`.
- `appsDataDirectory` (default `"data/apps"`): base directory for persistent per-instance storage (`data/apps/<instanceId>/`).
- `appReloadTimeoutMs` (default `120000`, range `100`–`900000`): maximum time in milliseconds to drain active thoughts, reviews, and background work during a hot reload.
- `apps`: object mapping each `instanceId` to `{ app?, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }` (or `true`/`false` boolean shorthand for singleton apps).

Example configuration combining installed chat apps, multi-account online-life apps, and built-in singletons (install each referenced package under `apps/` first via `npm run app:install -- <id>`):

```json
{
  "appsDirectory": "apps",
  "appsDataDirectory": "data/apps",
  "appReloadTimeoutMs": 120000,
  "apps": {
    "qqbot_main": {
      "app": "qq-bot",
      "accountId": "102030405",
      "tokenEnv": "QQ_BOT_SECRET",
      "tools": { "allow": "*", "deny": [] },
      "settings": {
        "receive": "websocket",
        "sandbox": false,
        "allowProactive": true
      }
    },
    "telegram_main": {
      "app": "telegram",
      "enabled": false,
      "accountId": "1000000002",
      "tokenEnv": "TELEGRAM_BOT_TOKEN",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "receive": "polling", "maxFileBytes": 50000000 }
    },
    "discord_main": {
      "app": "discord",
      "enabled": false,
      "accountId": "1234567890123456789",
      "tokenEnv": "DISCORD_BOT_TOKEN",
      "tools": { "allow": "*", "deny": ["bulkDeleteMessages", "modifyChannel", "createWebhook"] },
      "settings": { "intents": 65025, "allowGuildIds": [] }
    },
    "bili_main": {
      "app": "bilibili",
      "accountId": "2334455",
      "tokenEnv": "BILIBILI_COOKIE",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "requestsPerDay": 120 }
    },
    "bili_alt": {
      "app": "bilibili",
      "accountId": "9988776",
      "tokenEnv": "BILIBILI_ALT_COOKIE",
      "tools": { "allow": "*", "deny": ["like"] },
      "settings": { "requestsPerDay": 60 }
    },
    "drawing": {
      "app": "drawing",
      "enabled": false,
      "tokenEnv": "MODEL_API_KEY",
      "settings": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "REPLACE_WITH_AN_IMAGE_MODEL",
        "timeoutMs": 300000,
        "dir": "data/drawings"
      }
    },
    "gallery": true,
    "web-reader": {
      "app": "web-reader",
      "enabled": true,
      "settings": { "timeoutMs": 15000, "maxBytes": 2000000 }
    },
    "web-search": {
      "app": "web-search",
      "enabled": false
    },
    "workspace": true
  }
}
```

### Instance keys and strict tool naming

- **Multi-instance apps (`traits.multiInstance: true`):**
  - Instance keys must match `/^[a-z][a-z0-9_]{0,23}$/`, must not contain `__`, must not be `all`, and must explicitly set `"app": "<appId>"` (boolean shorthand is rejected).
  - **Every tool is always namespaced as `<instanceId>__<op>`**, with no single-instance unprefixed exception (so adding a second account later never renames the first account's tools or invalidates working context). Long or non-identifier native operation names fall back deterministically to a 64-character sanitized/SHA-256 form.
  - Examples: `qq_main__send_group_msg`, `qq_main__search_stickers`, `qq_main__view_face`, `qq_main__share_qzone_post`, `qq_main__read_chat_file`, `telegram_main__sendMessage`, `discord_main__createMessage`, `bili_main__read`, `bili_alt__like`, `xhs_main__share`, `music_main__search`, `voice_main__speak`.
- **Singleton apps (`traits.multiInstance: false`):**
  - The instance key must equal the App ID (`/^[a-z][a-z0-9-]{0,63}$/`), and boolean shorthand (`"gallery": true`, `"workspace": true`) is allowed. Unconfigured singletons declaring `defaultEnabled: true` (`gallery`, `web-reader`, `workspace`) participate automatically with their default settings unless explicitly disabled; `drawing` and `web-search` declare `defaultEnabled: false` and stay off until enabled.
  - Tool names remain unprefixed: `imagen`, `search_drawings`, `view_drawing`, `update_drawing`, `read_webpage`, `search_web`, `workspace_list`, `workspace_read`, `workspace_write`, `workspace_delete`.

### Operation permissions (`tools.allow` and `tools.deny`)

Every instance accepts `tools: { allow, deny }`, using **bare** operation names (without `<instanceId>__`):

- `allow`: `"*"` (default) or an array of permitted bare operation names.
- `deny`: array of denied bare operation names. `deny` always wins over `allow`.
- Operations in a catalog’s `defaultDeny` stay disabled under `allow: "*"`. In the WebUI, switch to **Allowlist only** and select each one you want to enable. Switching modes or allowing a group of operations does not grant these permissions. App authors should declare the same `defaultDeny` in `catalog.json` and `ctx.catalog()` so offline previews match the running App.
- When an app provides `catalog.json`, `loadConfig()` and `validate` reject unknown operation names offline (plus any non-catalog tool names declared in `manifest.extraOperations`).
- `allow: "*"` includes destructive, administrative, paid, and connection-management operations; narrow `allow` or add operations to `deny` before starting. Tool availability also depends on platform-side account permissions.

### Per-instance credentials (`tokenEnv`)

Set `tokenEnv` on any instance to name the credential key in `credentials.json` or external environment variables (must match `/^[A-Za-z_][A-Za-z0-9_]*$/`). When omitted, account-bound apps default to `traits.account.defaultTokenEnv`. Multiple instances of the same app (such as `bili_main` and `bili_alt`, or two Discord bots) simply point `tokenEnv` at different credential names (for example `DISCORD_MAIN_TOKEN` and `DISCORD_ALT_TOKEN`). Never put secret values in `config.json` or `app.json`.

The inline editor shows the key it will write. Drawing uses `tokenEnv`, then `settings.apiKeyEnv`, then `MODEL_API_KEY`. After clearing an override, check the displayed name before saving a secret. Voice and music also prefer the instance override. MCP Bridge prefers `settings.apiKeyEnv` and falls back to `tokenEnv`. Bilibili and Xiaohongshu honor a custom settings name when the instance uses the account default.

## Authoring apps with App SDK v3

The public App SDK v3 contract lives in [`sdk/app-sdk/`](../sdk/app-sdk/) (`@qiuyue-os/app-sdk`, zero external runtime dependencies) and is re-exported by [`src/app-sdk.ts`](../src/app-sdk.ts) (`qiuyue-digital-life/app-sdk`). Both built-in apps (`src/apps/*`), first-party packages (`packages/*`), and standalone third-party apps use the same `defineApp` and `AppContext` interface.

### Minimal external app example

Create `apps/clock/app.json` (see [`examples/apps/clock/`](../examples/apps/clock/)):

```json
{
  "id": "clock",
  "apiVersion": 3,
  "name": "Clock",
  "version": "1.0.0",
  "description": "Read the current local date and time in a configured timezone.",
  "category": "utility",
  "defaultEnabled": false,
  "traits": {
    "multiInstance": false,
    "reload": "hot",
    "essential": false
  },
  "defaults": { "timeZone": "Asia/Shanghai" },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "timeZone": { "type": "string", "title": "Time zone" }
    },
    "required": ["timeZone"]
  }
}
```

And `apps/clock/index.mjs` (a plain default-exported object also works outside the checkout without resolving `qiuyue-digital-life/app-sdk`):

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    // Validate configuration during setup; throwing here keeps the running version intact on reload.
    const format = new Intl.DateTimeFormat('zh-CN', {
      timeZone: ctx.settings.timeZone,
      dateStyle: 'full',
      timeStyle: 'long',
    });

    ctx.tool({
      name: 'clock_read',
      description: 'Read the current local date and time.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      review: true,
      execute(_args, call) {
        return call.record('reading', { time: format.format(new Date()) });
      },
    });
  },
});
```

Then enable `"clock": true` (or `{ "app": "clock", "enabled": true, "settings": { "timeZone": "Asia/Shanghai" } }`) under `config.apps` and run `apps reload clock`.

`setup(ctx)` declares tools, catalogs, activities, and hooks **without side effects**. Do not perform network I/O, write files, or start unmanaged timers at module top level or inside `setup(ctx)`: during a hot reload, candidates are prepared while the old instance is still running. Start connections or recovery work inside `ctx.onStart`, periodic work inside `ctx.every`, and ad-hoc tracked jobs inside `ctx.background`; release owned resources in `ctx.onDispose`. Apps run as trusted local Node code with the daemon's privileges; the SDK is not a sandbox.

### `AppContext` reference

| Member | Behavior |
| --- | --- |
| `ctx.appId`, `ctx.instanceId` | The App package ID and this instance's configured key |
| `ctx.account` | Optional `{ platform, accountId }` when `traits.account` is declared and configured |
| `ctx.tokenEnv` | The effective credential name selected by the instance override, account defaults and `traits.credential`. See [App credentials, sequential reads and activity summaries](app-execution.md). |
| `ctx.settings` | Manifest `defaults` merged with `config.apps[id].settings`, validated against `configSchema` |
| `ctx.permissions` | Normalized `{ allow, deny }` operator tool permissions for this instance |
| `ctx.directory`, `ctx.dataDirectory` | App package directory and persistent per-instance directory (`<appsDataDirectory>/<instanceId>`) |
| `ctx.signal` | Instance lifetime `AbortSignal`, aborted on reload or shutdown |
| `ctx.timeZone`, `ctx.uiLanguage` | The operator's IANA `timeZone` and interface language (`'en'` or `'zh'`). An installed app is bundled with its own copy of the SDK, so nothing the host keeps in module state reaches it: take both from here |
| `ctx.credential(name)` | Reads a named credential from environment variables or `credentialsFile`; never log or store its value |
| `ctx.log(level, message)` | Writes an app-labelled trace entry (`'info' \| 'warn' \| 'error'`) |
| `ctx.storage.get(key, fallback?)`, `set(key, value)` | JSON state in SQLite scoped to `app:<instanceId>:*`, preserved across reloads and disables (writes require activation) |
| `ctx.tool(tool)` | Registers a custom tool; bare `name` is auto-namespaced as `<instanceId>__<name>` when `traits.multiInstance` is `true` |
| `ctx.catalog(catalog)` | Registers a complete native operation catalog (`version`, `source?`, `actions`, `frequent?`, `staleActions?`, `endsThoughtActions?`, `promptNotes?`, `execute`, `conversation?`, `messageReferences?`) |
| `ctx.capability(name, handler)` | Registers a declarative cross-app capability handler (`description?`, `allowed?(permissions)`, `chatTarget?(args)`, `execute(args, call)`) matching `manifest.provides` (such as `messaging.sendText`, `messaging.sendLink`, `messaging.sendMedia`, `messaging.sendVoice`) |
| `ctx.quota(name, options)` | Returns a kernel-managed persistent quota handle backed by `ctx.storage` (`__quota:<name>`) enforcing rolling `limit`/`windowMs`, optional `minGapMs`, and `cooldownMs` (`check`, `consume`, `cooldown`, `status`) |
| `ctx.activity(activity)` | Contributes a life-wake activity and optional stable `instructions` (bare tool names are auto-qualified for multi-instance apps) |
| `ctx.promptNote(note)` | Appends a concise platform/protocol note to system instructions while the instance is enabled |
| `ctx.publish(event)` | Publishes an environment event: pass `origin: 'self' \| 'external'` for app-scoped observations (`app:<instanceId>:<kind>`), or omit `origin` on an account-bound instance for canonical platform events (`message`, `notice:*`, `request:*`, etc.) |
| `ctx.history.lastReceivedAt?.()` | Before accepting live pushes, an App can initialize a recovery checkpoint from the local receipt time (ms) of the latest retained platform event for this instance and account. Returns `undefined` without a previous event. |
| `ctx.publishBacklog?.(messages)` | Atomically publishes offline group, channel or thread messages with their original live keys, times and message IDs. The host deduplicates them, applies conversation policies and batches ordinary messages into a chat record. Directly addressed messages retain their usual priority. |
| `ctx.observe(events => string[])` | Contributes observation hints alongside incoming events |
| `ctx.images(event => AppEventImage[])` | Supplies lazy-loaded images for observations and `view_event_image` |
| `ctx.media(event => EventMedia[])` | Lists `voice`, `audio`, `video`, or `document` media for native multimodal perception ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)) |
| `ctx.display(projector)` | [Project a message or action summary](app-onboarding.md#action-log) with `event` / `action` or `projectEvent` / `projectAction`. The host checks returned URLs. |
| `ctx.messages(projector)` | [Message identity and evidence](app-messages.md) covers incoming messages, backlogs, action receipts and historical queries. Use `ctx.history.latestMessageId?.(room)` for string IDs and `hasSentMessage(id, room)` for confirmation in a conversation. |
| `manifest.management` | [App labels and account setup](app-onboarding.md) describes localized static labels, field guidance and distribution-reviewed setup protocols. |
| `ctx.recordFormatter(formatter)` | Formats canonical chat record lines for this platform. Write times with `recordDay(at, context.timeZone)` and `recordClock(at, context.timeZone)`; the zone argument is required |
| `ctx.encodeMedia(encoder)` | Encodes resolved local media assets (`AppMediaAsset`) into platform upload payloads (e.g. multipart object or `base64://` URI) |
| `ctx.resources`, `call.resources` | [App resources](app-resources.md) provide scoped event images, durable media jobs, declared upload fields and subscriptions to one producer and event kind. |
| `ctx.resolveMedia(resolver)` | Expands app-owned media references (such as `drawing:<uuid>` or `voice:<uuid>`) in outgoing parameters while keeping compact refs in receipts |
| `ctx.imageViewer`, `ctx.mediaPreviewUrl`, `ctx.emojiNames`, `ctx.actionCaption`, `ctx.manage` | Optional hooks for folded-image viewers, browser-safe preview URLs, platform emoji names, custom chat-record action captions, and operator-only `apps manage` handlers (including read-only `manage('view', args)` returning `{ items, total }` for static `manifest.views`) |
| `ctx.onStart`, `ctx.every`, `ctx.background`, `ctx.onDispose` | Host-managed lifecycle hooks: startup runs once after activation/draining, `every(ms, work, label?)` runs non-overlapping periodic work, `background(work, label?)` tracks async jobs with `AbortSignal` (visible in `apps jobs` and `tasks`), and `onDispose` awaits cleanup in reverse order |

### Tool execution (`AppTool` and `AppCall`)

An `AppTool` may declare:

- `readOnly: true` (forbids SDK actions) and `review: true` (exposes a `readOnly: true` tool to memory review; tools are unavailable to review by default).
- `executionMode: 'parallel'` opts an independent `readOnly: true` query into concurrent execution. Keep the default `'sequential'` for tools that update reading positions, caches, quotas or shared history. One sequential tool serializes the whole batch. Results follow call order even when requests finish out of order. Older v3 hosts ignore the optional field. Use updated SDK types to declare it in TypeScript.
- A parallel caller can use `call.apps.query` only for a target that also opts in. Use a sequential caller for other targets. Review also requires the target's review permission. Capturing `ctx.recordAction` during setup does not grant write access to a read-only tool or review. Lifecycle jobs retain their normal action API.
- `defer: true` and `documentation()` to defer seldom-used tools behind `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Tools listed by an active `ctx.activity` are never deferred.
- `experienceKind` mapping `call.record(kind, ...)` to the last actual experience timestamp shown in life wakes.
- Dynamic chat-action hooks (only on non-`readOnly` tools): `available(apps)` to gate visibility on active peer instances and permissions, `chatTarget(args, apps)` returning `{ instance, type, id }` for steering, conversation policy, and action records (a tool that sends through a chat instance returns `apps.chatTarget(instanceId, operation, args)`, which is that app's own answer), `stale: true` (requires `chatTarget`) to skip when a newer addressed message arrived in that conversation, and `endsThought: true` for terminal social actions.

The ledger records chat delivery separately from its outcome. Apps can distinguish sends, edits, reactions and retractions with `ctx.messages`. For older native writes the host uses `staleActions` or `endsThoughtActions`. For custom tools it uses `chatTarget` together with `stale` or `endsThought`. A messaging capability or a dispatch through `call.apps.perform` can also identify delivery when the calling App gives the action its own name. This classification controls the runtime preview limit and health diagnostics. A conversation target alone can also represent an administrative action.

Existing v2 databases gain a nullable `actions.chat_action` column on first open by the runtime. Older records retain their original data. For these records the working context can consult the installed App. Without a declaration, the unqualified legacy `send` kind or a successful receipt with a message ID and a conversation identifies a send. The prior v2 runtime ignores this extra column and can write rows without it. No manual migration or rollback conversion is needed for this field.

Inside `execute(args, call)`, `AppCall` provides (valid only during the tool call):

- `call.signal` and `call.reviewing`.
- `call.record(kind, result, options?)`: persists an experience record (`app:<instanceId>:<kind>`) and returns `{ sourceId, result }` so `read_event` and `remember` can cite it after context compaction.
- Sequential read-only tools can report progress with `call.continuation?.(cursor)` and use `null` at the end. The `activity` option on `call.record` supplies a category, title and first-page marker. The host verifies visibility. See [examples](app-execution.md).
- `await call.attachImages(sourceId, urls)`: downloads and attaches actual images alongside JSON output. Each URL must appear in the payload stored by `call.record` in the same invocation. Host enforces SSRF checks, MIME validation, 5 MB per image, 12 MB total, and `min(limits.maxImages, 20)` images per call; returns `{ attached, failed, omitted }`.
- `call.attachImageData(label, { data, mimeType })`: attaches a local binary image block directly to the tool response without serializing megabytes of base64 into JSON text (used by `gallery`'s `view_drawing`).
- `call.action(kind, args, dispatch)`: records an external write before dispatch, enforces the shared hourly action budget and deduplication, and returns `{ outcome: { id, status, result }, reused }`.
- **Cross-instance calls & capability protocol (`call.apps.*`)** — discover and invoke peer app instances with zero built-in/external distinction:
  - `call.apps.list(filter?)` (`{ platform?, appId? }`) → `readonly AppInstanceInfo[]` (`instanceId`, `appId`, `platform?`, `accountId?`)
  - `call.apps.allowed(instanceId, operation)` → `boolean`
  - `call.apps.chatTarget(instanceId, operation, args)` → the `{ instance, type, id }` a peer instance's own operation addresses with these arguments, or `undefined` when it cannot tell. Only the chat app knows that a Discord channel ID is a DM or which chat a Telegram `@alias` names
  - `call.apps.providers(capability)` → `readonly AppCapabilityProviderInfo[]` listing enabled instances that implement `capability` and currently allow it under operator `tools.allow`/`deny` permissions
  - `call.apps.capabilityTarget(instanceId, capability, args)` → the `{ instance, type, id }` resolved by a capability provider's `chatTarget(args)` hook
  - `call.apps.invokeCapability(instanceId, capability, args, options?)` → invokes a peer instance's `ctx.capability(...)` handler while enforcing caller `permissions.peerCapabilities`, [ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md) `observe-only` policies before dispatch, and the shared [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) action ledger (used by `bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, and `voice-tts` to share into any permitted chat app including `local-chat`, `discord`, `telegram`, and `qq-bot`)
  - `call.apps.query(instanceId, operation, args)` → read-only query against a peer instance under operator permissions
  - `call.apps.action(instanceId, operation, args)` → recorded external action against a peer instance
  - `call.apps.perform(kind, args, run, options?)` → records one composite action keyed by stable `args`, lets `run(dispatch, signal)` prepare via queries, and dispatches at most one peer operation (with optional `{ target?: UserChatTarget }`).

A write dispatched through `call.apps.action`, `call.apps.perform`, or `call.apps.invokeCapability` is checked against `policies.conversations` using the chat the target instance resolves: an `observe-only` conversation refuses it before dispatch and the action records as `failed`, whatever `chatTarget` the calling tool declared ([ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)).

For a target of uncertain type, a native catalog's `conversation()` returns `{ possibleTypes, id? }`. A write is blocked whenever an observe-only policy might apply. Telegram can use `getChat` to resolve the chat before sending. Manual `getUpdates` publishes the full events and returns only update IDs.

History queries can use `messageReferences(operation, args, item)` to return an array of `{ type, id, messageId }` for each result or list item, including embedded quotes. The host scopes these references to the platform account. For legacy deletion markers the host omits affected items or returns `null` for a single match. Weakening, retiring and revising a memory preserve its source messages.

### Preserving unknown action outcomes (ADR-0008)

All external writes through `call.action` and `call.apps.*` share the host's action ledger and [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) semantics:

- Any timeout, cancellation, restart, or unrecognized transport error after dispatch is recorded as **`unknown`** and never retried automatically. Only a confirmed `success` may update local state to reflect an external write.
- A new message in the target conversation can prompt an identical chat reply if it arrived at least five minutes after the unconfirmed send. Replaying a trigger, using the same action key or encountering an in-flight request still reuses a receipt. Other unconfirmed writes stay blocked until resolved.
- To signal a definite pre-dispatch failure (such as invalid arguments, missing local file, or spent local budget before sending a request), throw `ActionNotDispatchedError` (or an `Error` with `dispatched = false`); that attempt records as **`failed`** and does not block retries.
- Native platform apps can throw `NativeApiError` with a structured `response` and `definitelyFailed(action)` method. Because external apps are bundled separately with esbuild, the host classifies both `isActionNotDispatched` and `isNativeApiError` / `definitelyFailed` **structurally** across module realms, defaulting conservatively to `unknown` whenever classification is ambiguous. All six helpers (`ActionNotDispatchedError`, `NativeApiError`, `definitelyFailed`, `isActionNotDispatched`, `isNativeApiError`, `nativeErrorResult`) are exported from `qiuyue-digital-life/app-sdk`.

### Writing a native platform app (`ctx.catalog`)

Custom chat or platform apps use the same `ctx.catalog` + `ctx.publish` + `ctx.onStart` pattern as the first-party chat packages under `packages/` (`qq-bot`, `telegram`, and `discord`):

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'example-chat',
  apiVersion: 3,
  setup(ctx) {
    const client = createClient({
      token: ctx.credential(ctx.tokenEnv ?? 'EXAMPLE_BOT_TOKEN'),
      baseUrl: ctx.settings.apiBaseUrl,
    });

    ctx.catalog({
      version: 'example-api-v1',
      actions: completeCatalog.actions,
      frequent: ['sendMessage', 'getMessages'],
      staleActions: ['sendMessage'],
      endsThoughtActions: ['sendMessage'],
      conversation: (_op, args) =>
        args.channel_id ? { type: 'channel', id: String(args.channel_id) } : undefined,
      execute: (operation, args, signal) => client.call(operation, args, signal),
    });

    ctx.encodeMedia(asset =>
      asset.path ? { file: asset.path, filename: asset.filename, contentType: asset.mimeType } : undefined,
    );

    ctx.onStart(async () => {
      // Verify ctx.account.accountId against the platform before publishing events.
      await client.verifyAccount(ctx.account?.accountId, ctx.signal);
      ctx.background(signal => client.streamEvents(event => ctx.publish(event), signal));
    });

    ctx.onDispose(() => client.close());
  },
});
```

Declare `traits: { multiInstance: true, reload: "restart", essential: true, account: { platform: "example", ... } }` and `catalogFile: "catalog.json"` in `app.json` so offline validation, tool namespacing (`<instanceId>__<op>`), global account uniqueness, and WebUI permissions work out of the box.

### Multimodal media (ADR-0029) and life activities

- **`ctx.media(event => EventMedia[])`:** Lists `voice`, `audio`, `video`, or `document` items in an event, with either `load(maxBytes, signal)` returning bytes or `locate(signal)` returning `{ url, mimeType, headers?, seconds?, bytes? }` (never put credentials in `headers`; resolve expiring URLs inside `locate`). Voice messages arrive automatically with observations up to `limits.maxMedia`; other media is perceived on demand through `view_event_media` within `limits.maxMediaBytes` and `limits.maxMediaSeconds`. Long located videos (such as Bilibili and Xiaohongshu) are range-cut into parts by `ffmpeg` on the daemon's `PATH`, and non-video models receive still frames automatically.
- **`ctx.activity({ activity, tools, instructions?, insertBefore?, currentValue? })`:** Offers an activity at life wakes and appends stable `instructions` to the system prompt while at least one listed tool is available (reviews receive only contributions whose tools are review-allowed). Exact effective instructions participate in working-context identity; bump `contextVersion` in `app.json` for semantic changes not reflected in tool schemas or activity text.

## CLI, hot reload, and control operations

```sh
npm start -- validate --config config.json
npm start -- apps packages --config config.json
npm start -- apps install local-chat discord --config config.json
npm start -- apps upgrade all --config config.json
npm start -- apps remove local-chat --config config.json
npm start -- apps list --config config.json
npm start -- apps status --config config.json
npm start -- apps jobs --config config.json
npm start -- apps reload clock --config config.json
npm start -- apps reload all --config config.json
```

- **`validate`**: Offline check of configuration, all enabled built-in and external apps (`settings` against `configSchema`, `accountIdPattern`, `tools.allow`/`deny` against `catalog.json`, `provides`/`requires`, `permissions`, `views`, global account uniqueness, credentials), models, and budgets without starting connections or executing external code.
- **`apps packages [--dir <dir>]`**: Statically lists every installed package under `appsDirectory` merged with `.qiuyue-apps.lock.json` provenance and SHA-256 `integrityOk` verification, alongside all available first-party packages under `packages/`.
- **`apps install <source...> [--dir <dir>] [--allow-missing-catalog]`**: Installs one or more packages from first-party package IDs, local directories, `.tgz`/`.tar.gz` archives (validated against path traversal and symlinks), or Git URLs, updating `.qiuyue-apps.lock.json` (mode `0600`).
- **`apps upgrade [ID...|all] [--dir <dir>] [--allow-missing-catalog]`**: Re-installs specified or all installed packages from their recorded lockfile sources (falling back to first-party `packages/<id>` if installed pre-lockfile).
- **Update official apps** in the WebUI applies only the bundled, prebuilt packages in the confirmation dialog. The server checks first-party lockfile provenance, installed integrity and both versions. Refresh and review changed versions. Same-ID forks, untracked legacy installs and equal or newer versions are excluded. Use the CLI to install a specific package after verifying its source. A package that fails integrity checks is listed separately and excluded. Other updates can proceed. Preserve local changes before checking the installation source.
- After updating the host, review the offered package updates, then hot-reload or restart as indicated. Retained old packages lack Voice TTS playback links, the Local Chat file identity fix and corrected chat record time zones. For source installations use `npm run app:install -- voice-tts local-chat discord telegram`, listing only the official packages you intend to upgrade.
- Update Bilibili, Xiaohongshu and YouTube from 1.0.0 or 1.0.1 to 1.0.2. Bilibili cookies and Xiaohongshu service tokens are optional at startup even for essential instances. Operations requiring login still require authorization.
- **`apps remove <ID> [--dir <dir>] [--force]`**: Removes package code under `<appsDir>/<ID>/` and its lockfile entry (refusing when any instance in `config.json`—including disabled ones—still references `<ID>` unless `--force` is passed, since startup resolves every configured app). Never deletes `data/apps/<instanceId>/` or SQLite history.
- **`apps list`**: Lists every configured, running, disabled, or failed instance with origin (`builtin`/`external`), version, category, `reload` mode, `restartRequired`, `essential`, account binding, pending changes, and errors.
- **`apps status`**: Full manager snapshot including instances, discovered app packages, registry diagnostics, pending `restartRequired` instances, and `lastReload`.
- **`apps jobs`**: Inspects running and scheduled (`background` / `every`) per-App jobs with run counts, failure counts, timestamps, and last errors.
- **`apps reload [instanceId|all]`**: Hot-reloads one `reload: "hot"` instance (or all hot-reloadable instances) between thoughts; exits non-zero if `status === "failed"`. Targeting a `reload: "restart"` instance returns `status: "restart_required"` without interrupting it; `apps reload all` reloads all hot-reloadable instances and lists changed restart-required instances in `skippedRestartRequired`.
- Additional daemon control-socket subcommands (`apps prompts`, `apps notes`, `apps manage <instanceId> <command> [json]`) support WebUI prompt previews, declarative read-only views (`view`), local-chat social sends (`send`), and built-in operator maintenance (such as revision-checked gallery `update` and `delete`, or workspace `read`).

### Hot-reload lifecycle

For `traits.reload: "hot"` apps:

1. **Snapshot & prepare:** External apps are copied into an isolated snapshot under `<appDir>/.qiuyue-cache/<uuid>/` (excluding `node_modules`, `.git`, and `.qiuyue-cache`), refreshing relative imports and deleted files. Settings, manifest compatibility, permissions, account uniqueness, and tool-name conflicts are validated while the running version stays active; any error aborts preparation without disturbing the daemon.
2. **Drain at thought boundary:** New thought, steering, and review dispatch pauses while chat perception continues saving incoming events. In-flight thoughts, reviews, background tasks, and background compaction drain within `appReloadTimeoutMs`.
3. **Atomic swap & credential refresh:** Candidate instances start, bindings swap together, old tool references are revoked, and replacement instances reread credentials from `credentialsFile` / environment variables. A drain timeout or startup failure rolls back cleanly and resumes the previous instance.
4. **Working context:** Changes that keep tool declarations, effective activity instructions, and `contextVersion` unchanged preserve working context; changes to any of those start a fresh working context while retaining memory, events, pursuits, and commitments.
5. **Restarts still required for:** `traits.reload: "restart"` apps (`qq-bot`, `telegram`, `discord`), core configuration (persona, system prompt, model, database, `appsDirectory`, `appsDataDirectory`), built-in source rebuilds, or updated npm dependencies inside an external app's `node_modules`.

## Upgrading an installation

A configuration that already uses `apps` needs no migration, but two changes to where apps live need a step before the new build starts. `loadConfig()` stops on any instance whose app is neither built in nor installed, including a disabled one, and the error names the command below.

**Chat apps are packages (and SnowLuma is now an external third-party app).** `discord`, `telegram`, and `qq-bot` ship under `packages/` and are installed with `npm run app:install -- <id>`. `snowluma` is no longer included in the main repository ([ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md)); operators continuing to use SnowLuma build the standalone third-party `qiuyue-app-snowluma` repository per its README (`npm install && npm run sync && npm run build`) and install its prepared `dist/` bundle via `apps install /path/to/qiuyue-app-snowluma/dist`, while official QQ Bot deployments use `npm run app:install -- qq-bot`:

```sh
npm ci
npm run app:install -- discord telegram qq-bot   # install whichever first-party chat apps you use; add --dir <appsDirectory> if not apps/
npm run build
npm start -- validate --config config.json
```

Conversation and person references, action kinds, and Telegram and Discord cursors are unchanged. Existing SnowLuma users installing standalone `qiuyue-app-snowluma` retain their `platform: "qq"` history and can run official `qq-bot` (`platform: "qqbot"`) side-by-side.

**`searxng` is part of `web-search`.** An instance with `"app": "searxng"` no longer loads once `apps/searxng/` is gone. Replace it with the built-in singleton and delete the old directory:

```json
"web-search": { "tokenEnv": "SEARXNG_API_KEY", "settings": { "provider": "searxng", "baseUrl": "http://127.0.0.1:8080" } }
```

`provider` is `"searxng"`, `"tavily"`, `"bocha"`, or `"brave"`; the other settings keep their names, except that the credential name moves from `settings.apiKeyEnv` to `tokenEnv`. Only one provider answers `search_web` at a time, so this replaces DeepSeek search if that was in use.

## Offline migration

Qiuyue OS retired the earlier split between separate platform "adapters", "plugins", "extensions", and top-level `web`/`drawing`/`snowluma` sections in favor of the unified App Layer ([ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md)). `loadConfig()` strictly rejects legacy top-level keys (`adapters`, `plugins`, `extensions`, `web`, `drawing`, `snowluma`) and directs the operator to run `apps migrate --config <path>`. The daemon carries zero legacy compatibility branches.

> [!NOTE]
> Installations still on SQLite database `user_version` 1 must run `npm run dev -- identities migrate --config config.json` first before running `apps migrate`.

### Upgrade procedure

Stop the daemon and management page (including any systemd user service that would restart them), then run:

```sh
npm ci
# Install whichever first-party chat platform package(s) your legacy config uses into apps/ (or pass --dir <appsDirectory>):
npm run app:install -- discord telegram
# If migrating a legacy SnowLuma configuration, first build standalone qiuyue-app-snowluma
# (`npm install && npm run sync && npm run build` inside that repo), then install its built dist/:
# npm run dev -- apps install /path/to/qiuyue-app-snowluma/dist
npm run dev -- apps migrate --dry-run --config config.json   # Preview conversion & validate without writing
npm run dev -- apps migrate --config config.json             # Perform offline migration with backups
npm run build
# Also update any online-life/media packages you use:
# npm run app:install -- bilibili xiaohongshu rss youtube music voice-tts
npm start -- validate --config config.json
```

Only pass the package IDs your installation actually uses to `npm run app:install`. If migration preserved `"plugins"` as `appsDirectory`, pass `--dir plugins` (or move installed folders to `apps/` and set `appsDirectory` to `"apps"`). If you had a legacy `plugins/searxng/`, you can remove it—SearXNG/Tavily/Bocha/Brave search providers are built into `src/apps/web-search/`. Then restart the daemon and management page.

### Safety guarantees

`apps migrate` follows the same cutover discipline as `identities migrate`:

1. **Daemon & lock check:** Refuses to run while the SQLite `daemon` lease is held by a running process or while `<database>.identities.lock` exists; acquires an exclusive lock file (`<database>.apps-migrate.lock`).
2. **Private `0600` backups + integrity check:** Writes `<config>.pre-apps-migration.<timestamp>.bak` and a WAL-inclusive SQLite backup `<database>.pre-apps-migration.<timestamp>.bak` (via `node:sqlite` `backup()`), then verifies `PRAGMA integrity_check` before mutating anything.
3. **Atomic validation & commit:** Runs SQLite updates in a single `BEGIN EXCLUSIVE` transaction, checks `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and `user_version === 2`, validates the candidate config through `loadConfig()`, and only then commits SQLite and atomically replaces `config.json`.
4. **Idempotent & non-destructive:** Re-running on an already-migrated installation returns `{ "migrated": false }` without creating extra backups. Historical tables (`events`, `memories`, `sources`, `actions`, `person_links`, `tombstones`) and `adapter:<platform>:<accountId>:*` cursors are untouched (`user_version` remains `2`). `working_context` is archived as a historical `context_records` entry and rebuilt cleanly on next startup.

### Exact conversion mapping

| Legacy configuration or data | Migrated target |
| --- | --- |
| `adapters[]` (`driver: "snowluma"`) or legacy top-level `snowluma` | `apps[id]` (`app: "snowluma"`); `url`/`groups`/`maxStreamBytes` move into `settings`; `<id>-qq-stickers`, `<id>-qq-faces`, and `<id>-qzone-share` fold into `settings.features`; `<id>-snowluma-tools` maps to `enabled` |
| `adapters[]` (`driver: "telegram"`) | `apps[id]` (`app: "telegram"`); `url`/`receive`/`maxFileBytes` move into `settings`; `adapter-<id>` maps to `enabled` |
| `plugins.discord` + `extensions.settings.discord` | `apps[settings.instance ?? "discord_main"]` (`app: "discord"`); `accountId` and `tokenEnv` lift to instance top level; `denyTools` converts to `tools.deny` |
| `plugins.<id>` + `extensions.settings.<id>` | Multi-instance external apps map to canonical keys (`bili_main`, `xhs_main`, `music_main`, `voice_main`, or `<app>_main`); singletons keep their App ID (an enabled legacy `plugins.searxng` folds into built-in `apps["web-search"]`, keeping `SEARXNG_API_KEY` as its credential unless another was named and turning `denyTools: ["search"]` into `tools.deny: ["search_web"]`; a disabled one is dropped with a warning and leaves `web-search` as it was) |
| Top-level `drawing` + `plugins.drawing` / `plugins.gallery` | `apps.drawing` and `apps.gallery` (`drawing.apiKeyEnv` lifts to `apps.drawing.tokenEnv`) |
| Top-level `web` + `plugins["web-reader"]` / `plugins["web-search"]` | `apps["web-reader"]` and `apps["web-search"]` (`web.searchKeyEnv` lifts to `apps["web-search"].tokenEnv`) |
| `extensions.directory` / `dataDirectory` / `reloadTimeoutMs` | `appsDirectory`, `appsDataDirectory`, `appReloadTimeoutMs` (preserves `"plugins"` / `"data/plugins"` with a warning so existing files keep loading until moved) |
| SQLite `settings` keys `plugin:<oldId>:*` | Migrated to `app:<instanceId>:*` (existing `adapter:<platform>:<accountId>:*` cursors preserved unchanged) |

### Upgrading custom external apps from SDK v2 to v3

- Replace `plugin.json` with `app.json` declaring `"apiVersion": 3`, optional `"category"`, and declarative `"traits"`; add `catalog.json` if the app exposes permission-managed operations.
- Update type/SDK imports from `qiuyue-digital-life/plugin-sdk` to `qiuyue-digital-life/app-sdk` and wrap exports with `defineApp(...)`.
- Replace `call.adapters.*` with `call.apps.*` and `ctx.adapter(...)` with `ctx.catalog(...)` + `ctx.publish(...)` + `ctx.onStart(...)`.
- Read per-instance credentials via `ctx.tokenEnv` (falling back to settings/default as needed) instead of hardcoding one env var name.
- If a custom `systemPromptFile` names old unprefixed or `bili_*`/`xhs_*` tool names, update them to the `<instanceId>__<op>` names; migration never rewrites custom code or prompt text.

### Rollback

Stop all processes, retain the migrated files separately, move aside any `-wal` and `-shm` companion files next to the migrated database, and restore the printed `config.json` and SQLite backups together with the previous code and external packages. Never restore only `config.json` while leaving the migrated database in place.

## WebUI management

The process-isolated management shell (`npm start -- webui --config config.json`) groups **Quick launch**, **Apps & accounts** and **App marketplace** under **Apps** in the top bar.

- **Offline access** follows [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md). The WebUI reads static declarations through `GET /api/apps` and `GET /api/apps/:appId/catalog`. The operator can browse saved action presentations and `GET /api/collections/:instanceId/:collectionId` with the daemon stopped. The WebUI never imports external `index.mjs` code.
- **Live access** uses `GET /api/apps/:instanceId/view/:viewId` and `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` for declared content, `POST /api/apps/:instanceId/composer` for social messages, `POST /api/apps/:instanceId/actions/:actionId` for confirmed operator commands and `POST /api/apps/reload` to reload Apps. The existing Local Chat routes remain scoped to Local Chat. Pairing and Mini Chat still use the [primary private conversation](adr/0037-limited-life-access.md).
- **Quick launch** lists running apps with views. Selecting the primary Local Chat instance opens **Conversations**.
- Open **Models & credentials → Models** to configure **Drawing** or **Speech synthesis**. Existing settings carry over. For speech, upgrade the installed `voice-tts` package to 1.1.0 or later and select a configured instance. Set its daily request limit under **App settings**. Reload the affected App or restart the daemon to apply saved changes.
- To list models for an external App, save the endpoint URL and credential name (`tokenEnv` or a configured alias) explicitly. Package defaults alone cannot authorize credential use. You can also enter a model ID directly.
- **App marketplace** lists system apps, installed packages and available official apps. Browse by category, search by name, add instances or install external packages.
- **Apps & accounts** shows live state, accounts, pending changes and errors. Filter by Chat, Social, Creative, Utility, Workspace, Embodiment, Sense or Bridge, or search by name or account. Open **Configure** to review capabilities, permissions and the schema-generated form. Reload supported instances individually or together.
- **App views** support search and refresh. Running instances with static `views` can present `list`, `cards`, `grid` or `audio` layouts.
- In **Conversations → New local group**, choose an account if you have several, enter a name and select **Create group**. The group opens in place. Choose a speaker or enable **@Mention** above the composer. Creating a group saves the room without sending a message. If you have an older installation, update and reload `local-chat` to version 1.1.0 or later first. Select a private chat title to temporarily change your nickname. Switching conversations keeps separate drafts. If delivery is unconfirmed, check the conversation before resending.
- **"+ Add Instance" wizard:** Pick any multi-instance app (`local-chat`, `qq-bot`, `telegram`, `discord`, `bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, `voice-tts`, `mcp-bridge`, or your own external app), enter an instance ID, optional `accountId`, and `tokenEnv`, and configure settings dynamically from `app.json`'s `configSchema`.
  - Edit RSS feeds, YouTube channels and other object arrays row by row or as JSON. Invalid drafts block submission; resetting a field to default (`↺`) clears its local invalid draft and error immediately without disturbing other fields. Enter `[]` to clear a list explicitly.
- **Unified multi-platform Tool Permissions panel:** Local Chat, QQ, Telegram, Discord, Bilibili, Xiaohongshu, Music, Voice TTS, MCP Bridge, and any other app with `catalog.json` share one permission editor with category filter, read-only filter, search, and bulk allow/deny toggles.
- **Automatic credential discovery:** The Models & Credentials page automatically aggregates credential references from `tokenEnv`, `traits.account.defaultTokenEnv`, and `credential: true` schema fields across all configured instances without platform-specific hardcoding.

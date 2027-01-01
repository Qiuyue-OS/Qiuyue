# Apps

[Back to README](../README.md) · [简体中文](apps.zh.md)

The **App Layer (User Space)** is how Qiuyue OS connects its single unified Agent to external worlds and capabilities while keeping the core kernel strictly platform-neutral ([ADR-0001](adr/0001-one-agent-across-group-environments.md), [ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md), [ADR-0033](adr/0033-move-all-chat-apps-to-packages.md), [ADR-0034](adr/0034-digital-life-operating-system-architecture.md), [Glossary](../GLOSSARY.md)).

Qiuyue OS separates runtime responsibilities into three clear tiers:

1. **Digital Life Kernel (`src/` core runtime):** Platform-neutral identity, long-term memory, continuous perception, single-attention scheduling, task inspection, working context, action ledger, quotas, conversation policies, and Life Snapshot v2 backup/restore—containing no chat or external platform logic.
2. **Pre-installed system apps (`src/apps/`, 5 singletons):** `drawing`, `gallery`, `web-reader`, `web-search`, and `workspace`—platform-neutral, hot-reloadable singleton apps bundled with the OS.
3. **Installed app packages (`packages/` → `apps/`):** First-party chat apps (`local-chat`, `discord`, `telegram`, `qq-bot`), Life & Media apps (`bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, `voice-tts`), governed bridge apps (`mcp-bridge`), and any operator-authored App SDK v3 package installed into `appsDirectory`.

Pre-installed system apps in `src/apps/<appId>/` and installed packages in `apps/<appId>/` implement the **exact same App SDK v3 contract** with zero privilege distinction:

- **App:** A self-contained user-space platform or capability package described by a static manifest (`app.json`, `apiVersion: 3`), an optional static operation catalog (`catalog.json`), and an executable `AppDefinition` entrypoint (`index.mjs` for external apps).
- **App Instance:** A named configuration and running entity of an App (for example `qqbot_main`, `telegram_main`, `discord_main`, `bili_main`, `bili_alt`, or `drawing`). Multi-instance apps can run multiple independent accounts or endpoints at once under separate tool namespaces and isolated `data/apps/<instanceId>/` directories; singleton apps have one instance whose key equals the App ID.
- **Platform Account:** An external platform identity carried by any App Instance whose manifest declares `traits.account`. Only one enabled instance may use a given `${platform}:${accountId}`, even across different Apps. A disabled standby may keep the same `accountId`. Canonical conversations and contacts remain independent of which App implementation accesses them.

Runtime differences are declared through static `traits` (`multiInstance`, `reload`, `essential`, `account`) rather than hardcoded runtime categories.

- [Built-in pre-installed apps](#built-in-pre-installed-apps)
- [Installable app packages (`packages/`)](#installable-app-packages-packages)
- [Static offline contract and traits](#static-offline-contract-and-traits)
- [Configuration, tool naming, permissions, and credentials](#configuration-tool-naming-permissions-and-credentials)
- [Authoring apps with App SDK v3](#authoring-apps-with-app-sdk-v3)
- [CLI, hot reload, and control operations](#cli-hot-reload-and-control-operations)
- [Upgrading an installation](#upgrading-an-installation)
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
- **`web-reader`** (`defaultEnabled: true`): Exposes `read_webpage` (read-only).
  - It fetches public pages only (SSRF-protected `publicFetch`) and extracts Markdown with `@mozilla/readability`, `linkedom` and `turndown`. JSON and other text types come back as text.
  - A result carries `url`, `title`, `byline?`, `siteName?`, `excerpt?`, `text`, `images`, `totalChars`, `offset`, `truncated` and `nextOffset`. `images` lists up to 50 distinct public image URLs from the article, which `view_event_image` can open.
  - A page holds at most 12,000 UTF-16 code units. Start at 0, pass the returned `nextOffset` as `offset` and stop at `null`. A page may end one unit early so that a character is not split. Each call fetches the page again, so positions refer to the current content.
  - Settings: `timeoutMs` (default `15000`), `maxBytes` (default `2000000`).
- **`web-search`** (`defaultEnabled: false`): Exposes `search_web` (read-only) once enabled. `settings.provider` picks the backend.
  - `deepseek` (default): calls `settings.searchUrl` (default `"https://api.deepseek.com/v1/tools/search"`) through `publicFetch`. Queries are up to 128 characters, and results carry site names and publish dates.
  - `searxng`: queries your own SearXNG JSON API at `<baseUrl>/search?format=json` (default `baseUrl` `"http://127.0.0.1:8080"`). Loopback and LAN addresses are allowed and redirects refused. The tool also takes a category, a time range and a page number. The credential is optional and sent as a Bearer token.
  - `tavily`, `bocha`, `brave`: call each provider's fixed official HTTPS endpoint with an optional time range. Tavily also takes the `news` category, and Brave maps `language` to its own codes.
  - The other backends accept queries up to 256 characters.
  - Other settings: `maxResults` (default `8`, up to `20`), `language` (SearXNG and Brave), `timeoutMs` (`15000`), `maxBytes` (`2000000`), `requestGapMs` (`1000`), `requestsPerDay` (`200`, counted per UTC day) and `cooldownMs` (`900000`, applied after HTTP 403, 412 or 429). Each search is saved as a `search` experience record.
  - Credential: `tokenEnv`, then `settings.searchKeyEnv`, then the provider default (`DEEPSEEK_API_KEY`, `SEARXNG_API_KEY`, `TAVILY_API_KEY`, `BOCHA_API_KEY` or `BRAVE_API_KEY`). Without a required key the tool stays visible and reports the missing credential when called, and `validate` warns about it.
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

Both `apps install` and `scripts/install-app.mjs` validate `app.json` and `catalog.json` statically offline (never executing untrusted code, [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)), check that root build dependencies (`esbuild`) are installed when building from source, install package-local `dependencies` inside `packages/<id>/` (with `npm ci` when a lockfile exists), run `sync` when a required local API catalog is absent, replace files inside `<appsDir>/<id>/` safely in place (refusing symlinks, path traversal, built-in ID shadowing, and directory overlaps while preserving `node_modules/` and `.qiuyue-cache/`), run `npm install --omit=dev --ignore-scripts` when runtime dependencies are declared, and record source provenance plus a deterministic SHA-256 integrity hash in `<appsDir>/.qiuyue-apps.lock.json` (mode `0600`). For your own packages, see [Packaging and distribution](#packaging-and-distribution).

### Chat platforms

All four chat apps declare `category: "chat"`, `multiInstance: true`, and `provides: ["messaging.sendText", "messaging.sendLink", "messaging.sendMedia", "messaging.sendVoice"]`:

| App ID | Platform & transport | Reload / Essential | Account & default credential | Catalog & dependencies | Guide |
| --- | --- | --- | --- | --- | --- |
| `local-chat` | Local social chat via CLI & WebUI (`manage('send')` / `manage('view')`) | `hot` / `false` | `local` (`^[a-zA-Z0-9_-]{1,32}$`), `tokenOptional: true` (no credentials needed) | 2 native operations (`send_message`, `list_messages`, MIT) + read-only WebUI `messages` view; no runtime npm dependencies | [`packages/local-chat/README.md`](../packages/local-chat/README.md) |
| `discord` | Discord Gateway v10 & REST API v10 (built-in `fetch` / `WebSocket`) | `restart` / `true` | `discord` (`^[1-9][0-9]{16,20}$`), `DISCORD_BOT_TOKEN` | 44 native REST operations (`packages/discord/catalog.ts`, MIT); no runtime npm dependencies | [`packages/discord/README.md`](../packages/discord/README.md) |
| `telegram` | Telegram Bot API HTTP, multipart uploads & optional long polling | `restart` / `true` | `telegram` (`^[1-9][0-9]{0,19}$`), `TELEGRAM_BOT_TOKEN` | All 187 `ApiMethods` from `@grammyjs/types` 5.0.0 (`packages/telegram/catalog.json`, MIT; regenerate via `npm run sync:telegram`); no runtime npm dependencies | [`packages/telegram/README.md`](../packages/telegram/README.md) |
| `qq-bot` | Tencent Official QQ Bot OpenAPI v2 (WebSocket Gateway or Ed25519 Webhook; compatible gateways supported) | `restart` / `true` | `qqbot` (`^[0-9]{5,20}$`), `QQ_BOT_SECRET` | 60 native REST operations covering QQ Groups, C2C private chats, and QQ Guilds (`packages/qq-bot/catalog.ts`, MIT); no runtime npm dependencies | [`packages/qq-bot/README.md`](../packages/qq-bot/README.md) |

The README linked in the Guide column covers each app's setup, settings and behaviour.

### Online-life & media apps

All six declare `multiInstance: true`, `reload: "hot"`, and `essential: false` (zero isolated runtime npm dependencies), consume standard `messaging.*` capabilities via `requires`, and expose read-only declarative WebUI `views`:

| App ID | Category | Requires / WebUI view | Account / default credential | Bare operations (e.g. `<instanceId>__<op>`) | Guide |
| --- | --- | --- | --- | --- | --- |
| `bilibili` | `social` | `messaging.sendLink` · `history` (`cards`) | `bilibili` (optional `accountId`), `BILIBILI_COOKIE` | `browse`, `following`, `read`, `history`, `keep`, `like`, `share` (e.g. `bili_main__read`, `bili_alt__like`) | [Bilibili](online-life.md#bilibili-bilibili) |
| `xiaohongshu` | `social` | `messaging.sendLink` · `history` (`cards`) | `xiaohongshu` (optional `accountId`), `XIAOHONGSHU_TOKEN` | `browse`, `read`, `history`, `keep`, `like`, `share` (e.g. `xhs_main__read`, `xhs_main__share`) | [Xiaohongshu](online-life.md#xiaohongshu-xiaohongshu) |
| `rss` | `social` | `messaging.sendLink` · `history` (`cards`) | Public RSS, Atom and JSON Feed URLs, no credentials | `feeds`, `browse`, `read`, `history`, `keep`, `share` | [RSS and YouTube](online-life.md#rss-and-youtube) |
| `youtube` | `social` | `messaging.sendLink` · `history` (`cards`) | Public channel IDs and video links, optional `YOUTUBE_API_KEY` for search and comments | `browse`, `read`, `history`, `keep`, `share` | [RSS and YouTube](online-life.md#rss-and-youtube) |
| `music` | `social` | `messaging.sendLink` · `library` (`cards`) | — (`MUSIC_API_TOKEN` optional for custom NetEase API) | `search`, `read`, `history`, `keep`, `share` (e.g. `music_main__search`) | [Music & Lyrics](online-life.md#music--lyrics-music) |
| `voice-tts` | `creative` | `messaging.sendVoice` · `library` (`audio`) | — (`VOICE_TTS_API_KEY`) | `speak`, `library`, `send` (e.g. `voice_main__speak`) | [Custom Voice TTS](online-life.md#custom-voice-tts-voice-tts) |

Bilibili cookies and Xiaohongshu service tokens are optional at startup, even for instances marked essential. Operations that need a login still require one.

Install both readers with `npm run app:install -- rss youtube` or select their offline packages in the desktop app. Add `rss_main` with `settings.feeds` and `yt_main` with `settings.channels`. Neither requires an account. Both keep bookmarks and reading positions locally. YouTube playback is off by default. The linked guide has a working configuration, tool arguments, optional credentials and playback limits.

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

`packages/build.mjs` validates `app.json` (`apiVersion: 3`) and `catalog.json` (generated from `catalog.ts` for a package that keeps no JSON file), bundles `index.ts` for Node 24 ESM with esbuild, preserves `LICENSE` files when present, and delegates explicit packages with a local `build.mjs` when provided. To copy a built directory manually without nesting into an existing folder, use `mkdir -p apps/<id> && cp -R output/apps/<id>/. apps/<id>/` (and `npm --prefix apps/<id> install --omit=dev` if `output/apps/<id>/package.json` declares `dependencies`). A hand-copied package has no install record, so **Update official apps** does not offer its updates. `apps upgrade` skips it too. `apps install <id>` installs it from `packages/<id>` and records it.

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
- `permissions` declares optional least-privilege boundaries that the host enforces on what `ctx` and `call` offer:
  - `network?: string[]` — allowlist of destination hosts (`"api.example.com"`, `"*.domain.com"`, or `"loopback"`) enforced on `ctx.http.fetch` / `ctx.http.fetchImage`. Those two reach public addresses only, whatever the list says.
  - `history?: "none" | "self"` — `"none"` blocks `ctx.history.*`; `"self"` permits instance-scoped read-only history queries.
  - `peerCapabilities?: string[]` — allowlist of peer capability IDs callable via `call.apps.invokeCapability`.
  - `credentials?: string[]` — allowlist of credential names readable via `ctx.credential(name)` (the instance's own `ctx.tokenEnv` is always permitted).
  - A boundary you leave out is not restricted.
- `views` declares optional static read-only WebUI views (`{ id, title, titleZh?, description?, descriptionZh?, layout: "list" | "grid" | "audio" | "cards", manageCommand, mediaCommand?, detail? }`), rendered via `GET /api/apps/:instanceId/view/:viewId` without executing app code in `webui` ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)). Audio views may declare a read-only `mediaCommand` (matching `view*` / `read*`) returning `{ path, kind: "audio", ext, mimeType? }` for items carrying `mediaId`; WebUI resolves `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` inside `data/apps/<instanceId>/` with symlink, hardlink, path-containment, and magic-byte verification (never exposing WebUI HTTP routes to app code or allowing arbitrary file/URL reads).
- `defaultInstancePrefix` suggests a naming prefix in the WebUI add-instance wizard (such as `"local"` or `"mcp"`); `extraOperations` lists non-catalog `ctx.tool()` operation names recognized by `tools.allow`/`tools.deny`.
- Top-level string properties in `configSchema.properties` annotated with `"credential": true` declare credential **environment variable names** (never secret values), enabling automatic credential discovery and redaction.
- Static `app.json` fields are authoritative at load time: if the exported module also specifies manifest fields or `traits`, they must agree with `app.json`.

#### `configSchema` keywords

`configSchema` is a subset of JSON Schema with `type: "object"` at the top. The host checks these keywords and ignores the rest, including `$ref` and `patternProperties`.

| Applies to | Keywords |
| --- | --- |
| Any value | `type` (one name or a list), `const`, `enum` |
| Strings | `minLength`, `maxLength`, `pattern`, `format` |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |
| Arrays | `items`, `minItems`, `maxItems`, `uniqueItems` |
| Objects | `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties` |
| Combining | `allOf`, `anyOf`, `oneOf`, `not`, `if` / `then` / `else` |

`format` accepts `http-url` and `ws-url` (no credentials, query or fragment), `http-url-with-query` and `ws-url-with-query` (a query is allowed), and `profile-directory` on a top-level setting (a path resolved against the folder of `config.json`). The settings form also reads `title`, `description` and `enumLabels`. [Declare a credential](app-execution.md#declare-a-credential) covers `credential` and `allowEmptyWhenDisabled`.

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
| `views` | Supplies a read-only view, also available through `manifest.views` | Same descriptor as top-level `views`. |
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

`chatPresentation` accepts only `label`, `imageHosts`, `linkHosts`, `refreshCommand`, `avatars` and `privatePeer`. Any other key stops the App from being discovered.

The host saves the content an App returns from `ctx.messages` with each event and send, so history reads never run App code. A record saved without it shows its own text. See [message projection](app-messages.md).

### Declarative traits

| Trait | Type | Default | Runtime semantics |
| --- | --- | --- | --- |
| `multiInstance` | `boolean` | `false` | When `true`, `config.apps` may declare any number of named instances and **all tools are strictly namespaced as `<instanceId>__<op>`**. When `false`, the instance key must equal the App ID and tool names remain unprefixed. |
| `reload` | `'hot' \| 'restart'` | `'hot'` | `'hot'` allows between-thought reload via `apps reload` ([ADR-0021](adr/0021-reload-scoped-plugins-between-thoughts.md)). `'restart'` marks apps with persistent connections, long polling, or exclusive update streams (`qq-bot`, `telegram`, `discord`), refusing hot reload so overlapping consumers cannot compete for updates. |
| `essential` | `boolean` | `true` when `account` is set and `reload === 'restart'`; otherwise `false` | When `true`, startup failure aborts daemon boot cleanly instead of continuing with a missing primary social account and resetting working context. When `false`, startup errors stay isolated to that instance. Operators can override `essential` per instance in `config.json`. |
| `account` | `{ platform, accountIdPattern?, required?, defaultTokenEnv?, tokenOptional?, tokenFormat? }` | `undefined` | Binds an instance to an external or local platform identity. `required` defaults to `true` (set `false` for dual anonymous/logged-in apps like `bilibili` and `xiaohongshu`); `tokenOptional: true` marks credential-free accounts such as `local-chat`. `${platform}:${accountId}` must be unique across enabled instances. Use `tokenFormat` to require a nonblank value (`non-empty`) or a decimal ID followed by a colon and a URL-safe token (`id-token`) during static validation. |
| `credential` | `{ aliasField?, defaultEnv?, providerField?, providerDefaultEnvs?, precedence?, policy?, missingDiagnostic? }` | `undefined` | Formally declares how WebUI and validation resolve an instance's credential name and enablement requirement without app-ID hardcoding: `aliasField` links a top-level `credential: true` settings field to `tokenEnv`; `defaultEnv` or `providerField` + `providerDefaultEnvs` supply fallback env names; `precedence` selects `'token-first'` (default) or `'settings-first'`; and `policy` declares `'optional'`, `'essential'`, or `'required'`. |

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

Large documentation stays out of the lookup result. For example, pass `{"names":["telegram_main__answerInlineQuery"],"documentationOffset":0}` to `find_tools` and follow `documentation.nextOffset` until null. Concatenate the returned `documentation.text` fragments to recover the full JSON. A documentation-only request does not load the tool. To load it, omit `documentationOffset`.

## Configuration, tool naming, permissions, and credentials

Four top-level keys in `config.json` govern all built-in and external apps (the [configuration reference](configuration.md#apps) covers the rest of the file):

- `appsDirectory` (default `"apps"`): directory holding external `apps/<appId>/` packages, resolved relative to `config.json`.
- `appsDataDirectory` (default `"data/apps"`): base directory for persistent per-instance storage (`data/apps/<instanceId>/`).
- `appReloadTimeoutMs` (default `120000`, range `100`–`900000`): maximum time in milliseconds to drain active thoughts, reviews, and background work during a hot reload.
- `apps`: object mapping each `instanceId` to `{ app?, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }` (or `true`/`false` boolean shorthand for singleton apps).

Example configuration combining installed chat apps, online-life and media apps, and built-in singletons. Install each referenced package first with `npm run app:install -- <id>`. An entry naming an app that is neither built in nor installed stops configuration loading, even when the instance is disabled. The `accountId` values are placeholders. Bilibili's is optional; if you set it, it must be the UID of the cookie's account, or likes and favorites are refused.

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
    "music_main": {
      "app": "music",
      "enabled": false,
      "settings": { "country": "CN", "maxResults": 8 }
    },
    "voice_main": {
      "app": "voice-tts",
      "enabled": false,
      "tokenEnv": "VOICE_TTS_API_KEY",
      "settings": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o-mini-tts",
        "voice": "alloy"
      }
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
  - Examples: `qqbot_main__sendGroupMessage`, `qqbot_main__uploadGroupMedia`, `telegram_main__sendMessage`, `discord_main__createMessage`, `bili_main__read`, `bili_alt__like`, `xhs_main__share`, `music_main__search`, `voice_main__speak`.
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

Set `tokenEnv` on any instance to name its credential in `credentials.json` or the environment (`/^[A-Za-z_][A-Za-z0-9_]*$/`). Leave it out to use the App's default name. Two instances of one App, such as `bili_main` and `bili_alt`, point at different names. Never put secret values in `config.json` or `app.json`.

An App can also take the name in one of its settings; [Declare a credential](app-execution.md#declare-a-credential) gives the lookup order. Among the official packages, `mcp-bridge` prefers `settings.apiKeyEnv` over `tokenEnv`. `bilibili` (`settings.cookieEnv`) and `xiaohongshu` (`settings.tokenEnv`) use their setting when `tokenEnv` is empty or the account default.

The WebUI instance form shows the name it will write. **Save secret** stores the value immediately, separately from the instance settings. Replacing a shared key affects every model and App that uses it, and the form asks you to confirm.

## Authoring apps with App SDK v3

The public App SDK v3 contract lives in [`sdk/app-sdk/`](../sdk/app-sdk/), published as `@qiuyue-os/app-sdk` with no runtime dependencies. Built-in apps (`src/apps/*`), first-party packages (`packages/*`) and third-party apps use the same `AppDefinition` and `AppContext` interface.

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
      "timeZone": {
        "type": "string",
        "title": "Time zone",
        "description": "IANA time zone identifier such as Asia/Shanghai or Europe/London."
      }
    },
    "required": ["timeZone"]
  }
}
```

And `apps/clock/index.mjs`:

```js
/** @type {import('@qiuyue-os/app-sdk').AppDefinition} */
export default {
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    // Validate configuration during setup; throwing here keeps the running version intact on reload.
    const format = new Intl.DateTimeFormat('en-US', {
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
};
```

The entry point is a plain default-exported object that imports nothing; the JSDoc line only gives your editor the types. To call `defineApp` or another SDK helper, import it from `@qiuyue-os/app-sdk` and list that package under `dependencies` in the app's `package.json` ([SDK versions](../sdk/app-sdk/README.md#versions)). Do not import `qiuyue-digital-life/app-sdk`: the daemon runs a copy of the app from `.qiuyue-cache/`, where that name does not resolve.

Enable it under `apps` in `config.json` with `"clock": true` (or `{ "app": "clock", "enabled": true, "settings": { "timeZone": "Asia/Shanghai" } }`), then run `validate` and `apps reload clock`. `validate` reads only the JSON files, so an error in `index.mjs` shows up when the daemon loads the app.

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
| `ctx.http` | `fetch(url, options)` and `fetchImage(url, signal?)` for public HTTP(S) addresses. See [Network and history](#network-and-history). |
| `ctx.history` | Read-only queries over retained events and this instance's recorded actions. See [Network and history](#network-and-history). |
| `ctx.semantics` | The host's embeddings, present only when `embedding.enabled` is `true`: `model`, `config` (`threshold`, `searchThreshold`), `embed(texts, signal?)` and `queries(events)`, which returns the vectors already computed for those events |
| `ctx.recordAction(operation, args, dispatch, options?)` | Records an external write made outside `call.action`, such as in a periodic job. See [Background writes and management commands](#background-writes-and-management-commands). |
| `ctx.manage(command, handler, { readOnly? })` | Operator-only commands behind `apps manage` and WebUI views. See [Background writes and management commands](#background-writes-and-management-commands). |
| `ctx.tool(tool)` | Registers a custom tool; bare `name` is auto-namespaced as `<instanceId>__<name>` when `traits.multiInstance` is `true` |
| `ctx.catalog(catalog)` | Registers a complete native operation catalog (`version`, `source?`, `actions`, `frequent?`, `staleActions?`, `endsThoughtActions?`, `promptNotes?`, `execute`, `conversation?`, `messageReferences?`) |
| `ctx.capability(name, handler)` | Registers a declarative cross-app capability handler (`description?`, `allowed?(permissions)`, `chatTarget?(args)`, `execute(args, call)`) matching `manifest.provides` (such as `messaging.sendText`, `messaging.sendLink`, `messaging.sendMedia`, `messaging.sendVoice`) |
| `ctx.quota(name, options)` | Returns a kernel-managed persistent quota handle backed by `ctx.storage` (`__quota:<name>`) enforcing rolling `limit`/`windowMs`, optional `minGapMs`, and `cooldownMs` (`check`, `consume`, `cooldown`, `status`) |
| `ctx.activity(activity)` | Contributes a life-wake activity and optional stable `instructions` (bare tool names are auto-qualified for multi-instance apps) |
| `ctx.promptNote(note)` | Appends a concise platform/protocol note to system instructions while the instance is enabled |
| `ctx.publish(event)` | Publishes an environment event: pass `origin: 'self' \| 'external'` for app-scoped observations (`app:<instanceId>:<kind>`), or omit `origin` on an account-bound instance for canonical platform events (`message`, `notice:*`, `request:*`, etc.) |
| `ctx.publishBacklog(messages)` | Atomically publishes offline group, channel or thread messages with their original live keys, times and message IDs. The host deduplicates them, applies conversation policies and batches ordinary messages into a chat record. Directly addressed messages retain their usual priority. |
| `ctx.observe(events => string[])` | Contributes observation hints alongside incoming events |
| `ctx.images(event => AppEventImage[])` | Supplies lazy-loaded images for observations and `view_event_image` |
| `ctx.media(event => EventMedia[])` | Lists `voice`, `audio`, `video`, or `document` media for native multimodal perception ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)) |
| `ctx.display(projector)` | [Project a message or action summary](app-onboarding.md#action-log) with `event` / `action` or `projectEvent` / `projectAction`. The host checks returned URLs. |
| `ctx.messages(projector)` | [Message identity and evidence](app-messages.md) covers incoming messages, backlogs, action receipts and historical queries. Use `ctx.history.latestMessageId(room)` for string IDs and `hasSentMessage(id, room)` for confirmation in a conversation. |
| `manifest.management` | [App labels and account setup](app-onboarding.md) describes localized static labels, field guidance and distribution-reviewed setup protocols. |
| `ctx.recordFormatter(formatter)` | Formats canonical chat record lines for this platform. Write times with `recordDay(at, context.timeZone)` and `recordClock(at, context.timeZone)`; the zone argument is required |
| `ctx.encodeMedia(encoder)` | Encodes resolved local media assets (`AppMediaAsset`) into platform upload payloads (e.g. multipart object or `base64://` URI) |
| `ctx.resources`, `call.resources` | [App resources](app-resources.md) provide scoped event images, durable media jobs, declared upload fields and subscriptions to one producer and event kind. |
| `ctx.resolveMedia(resolver)` | Expands app-owned media references (such as `drawing:<uuid>` or `voice:<uuid>`) in outgoing parameters while keeping compact refs in receipts |
| `ctx.imageViewer`, `ctx.mediaPreviewUrl`, `ctx.emojiNames`, `ctx.actionCaption` | Optional hooks for folded-image viewers, browser-safe preview URLs, platform emoji names and custom chat-record action captions |
| `ctx.onStart`, `ctx.every`, `ctx.background`, `ctx.onDispose` | Host-managed lifecycle hooks: startup runs once after activation/draining, `every(ms, work, label?)` runs non-overlapping periodic work, `background(work, label?)` tracks async jobs with `AbortSignal` (visible in `apps jobs` and `tasks`), and `onDispose` awaits cleanup in reverse order |

### Network and history

`ctx.http.fetch(url, options)` returns `{ data, type, url }`. `options` requires `maxBytes` and `timeoutMs` and accepts `signal`, `headers`, `method` (`GET` or `POST`) and `body`. The request goes to public HTTP(S) addresses only; local, private and reserved addresses are refused. It follows up to four redirects (none for `POST`), drops your headers on a redirect to another origin and throws on an HTTP status of 400 or higher or an oversized body. `ctx.http.fetchImage(url, signal?)` accepts PNG, JPEG, WebP and GIF up to 5 MB.

With `permissions.network`, every URL, redirects included, must match the list. For a service on your own machine or LAN, use Node's `fetch`: apps are trusted code, and `permissions` do not sandbox them.

For example, with `"permissions": { "network": ["api.example.com"] }` in `app.json`:

```js
ctx.tool({
  name: 'headline',
  description: 'Fetch the current headline.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  readOnly: true,
  async execute(_args, call) {
    const response = await ctx.http.fetch('https://api.example.com/headline', {
      maxBytes: 200_000,
      timeoutMs: 10_000,
      signal: call.signal,
    });
    return call.record('headline', JSON.parse(response.data.toString('utf8')));
  },
});
```

| `ctx.history` method | Result |
| --- | --- |
| `event(id)` | A retained event, or `undefined` |
| `messageById(conversation, messageId)` | The event carrying that message |
| `latestMessageId(conversation)` | The latest native message ID, as a string |
| `hasSentMessage(messageId, conversation?)` | Whether this instance's account sent it |
| `lastReceivedAt()` | Local receipt time (ms) of the latest retained platform event for this instance and account, or `undefined`. Read it before accepting live pushes to set a recovery checkpoint. |
| `lastSuccessfulAction(operation)` | This instance's latest successful action of that operation |
| `actions(filter?)` | This instance's recorded actions, newest first. Filter by `operations`, `status`, `since`, `until`, `limit` and `order`. A single-instance App gets actions named after its tools; a catalog operation's only when `operations` names it. |
| `subscribeActions(listener)` | Calls `listener` when one of this instance's actions is recorded or finished. Returns an unsubscribe function. |

A `conversation` is a canonical reference string or, on an account-bound instance, `{ type, id }`. Operation names are bare. `permissions.history: "none"` makes every `ctx.history` call throw. With `"self"`, event and message lookups return only what belongs to this instance or its account. Without either, they can read any retained event. The action queries always cover this instance only. For a single-instance App, `lastSuccessfulAction` and `subscribeActions` see only actions named after one of its tools or catalog operations, not other `ctx.recordAction` names.

```js
// Up to five `post` writes whose outcome is still unconfirmed.
const open = ctx.history.actions({ operations: ['post'], status: 'unknown', limit: 5 });
```

### Background writes and management commands

Use `ctx.recordAction` for an external write that no tool call covers. It applies the instance's tool permissions, `observe-only` conversation policies, the hourly action budget and [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md), and resolves to `{ outcome: { id, status, result }, reused }`. An error thrown by `dispatch` becomes a `failed` or `unknown` status instead of a rejection. `options` takes `key`, `signal` and `conversation` (a canonical reference). A repeated `key` returns the first receipt, whatever its status, without dispatching. Keys are shared by every App and instance, and reusing one for a different operation or different arguments throws, so include `ctx.instanceId`.

```js
ctx.every(60 * 60_000, async () => {
  const day = new Date().toISOString().slice(0, 10);
  const { outcome } = await ctx.recordAction(
    'post_digest',
    { day },
    signal => client.postDigest(day, signal),
    { key: `${ctx.instanceId}:digest:${day}` },
  );
  if (outcome.status !== 'success') ctx.log('warn', `digest ${day}: ${outcome.status}`);
});
```

`ctx.manage(command, handler, { readOnly })` registers a command that only the operator can run, through `apps manage <instanceId> <command> [json]` or the WebUI. It is never a model tool. `command` matches `/^[a-z][a-z0-9._-]{0,63}$/`, and `readOnly` defaults to `true` for `view` and `read` only. The WebUI runs view, media, text-detail and image-refresh commands as read-only, so a command with any other name, such as `view_saved`, needs `{ readOnly: true }`. A view handler returns `{ items, total }`. The one-argument form `ctx.manage((command, args) => ...)` receives the remaining commands and never counts as read-only.

### Tool execution (`AppTool` and `AppCall`)

An `AppTool` may declare:

- `readOnly: true` (forbids SDK actions) and `review: true` (exposes a `readOnly: true` tool to memory review; tools are unavailable to review by default).
- `executionMode: 'parallel'` opts an independent `readOnly: true` query into concurrent execution. Keep the default `'sequential'` for tools that update reading positions, caches, quotas or shared history. One sequential tool serializes the whole batch. Results follow call order even when requests finish out of order.
- A parallel caller can use `call.apps.query` only for a target that also opts in. Use a sequential caller for other targets. Review also requires the target's review permission. Capturing `ctx.recordAction` during setup does not grant write access to a read-only tool or review. Lifecycle jobs retain their normal action API.
- `defer: true` and `documentation()` to defer seldom-used tools behind `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Tools listed by an active `ctx.activity` are never deferred.
- `experienceKind` mapping `call.record(kind, ...)` to the last actual experience timestamp shown in life wakes.
- Dynamic chat-action hooks (only on non-`readOnly` tools): `available(apps)` to gate visibility on active peer instances and permissions, `chatTarget(args, apps)` returning `{ instance, type, id }` for steering, conversation policy, and action records (a tool that sends through a chat instance returns `apps.chatTarget(instanceId, operation, args)`, which is that app's own answer), `stale: true` (requires `chatTarget`) to skip when a newer addressed message arrived in that conversation, and `endsThought: true` for terminal social actions.

The ledger records chat delivery separately from its outcome. Apps can distinguish sends, edits, reactions and retractions with `ctx.messages`. Without such a declaration, the host recognizes a native write as a chat action from `staleActions` or `endsThoughtActions`, and a custom tool from `chatTarget` together with `stale` or `endsThought`. A messaging capability or a dispatch through `call.apps.perform` can also identify delivery when the calling App gives the action its own name. This classification controls the runtime preview limit and health diagnostics. A conversation target alone can also represent an administrative action.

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

History queries can use `messageReferences(operation, args, item)` to return an array of `{ type, id, messageId }` for each result or list item, including embedded quotes. The host scopes these references to the platform account. Weakening, retiring and revising a memory preserve its source messages.

### Preserving unknown action outcomes (ADR-0008)

All external writes through `call.action` and `call.apps.*` share the host's action ledger and [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) semantics:

- Any timeout, cancellation, restart, or unrecognized transport error after dispatch is recorded as **`unknown`** and never retried automatically. Only a confirmed `success` may update local state to reflect an external write.
- A new message in the target conversation can prompt an identical chat reply if it arrived at least five minutes after the unconfirmed send. Replaying a trigger, using the same action key or encountering an in-flight request still reuses a receipt. Other unconfirmed writes stay blocked until resolved.
- To signal a definite pre-dispatch failure (such as invalid arguments, missing local file, or spent local budget before sending a request), throw `ActionNotDispatchedError` (or an `Error` with `dispatched = false`); that attempt records as **`failed`** and does not block retries.
- Native platform apps can throw `NativeApiError` with a structured `response` and `definitelyFailed(action)` method. Because external apps are bundled separately with esbuild, the host classifies both `isActionNotDispatched` and `isNativeApiError` / `definitelyFailed` **structurally** across module realms, defaulting conservatively to `unknown` whenever classification is ambiguous. All six helpers (`ActionNotDispatchedError`, `NativeApiError`, `definitelyFailed`, `isActionNotDispatched`, `isNativeApiError`, `nativeErrorResult`) are exported from `@qiuyue-os/app-sdk`.

### Writing a native platform app (`ctx.catalog`)

Custom chat or platform apps use the same `ctx.catalog` + `ctx.publish` + `ctx.onStart` pattern as the first-party chat packages under `packages/` (`qq-bot`, `telegram`, and `discord`):

`createClient` and `completeCatalog` below stand for your own client and operation list.

```js
/** @type {import('@qiuyue-os/app-sdk').AppDefinition} */
export default {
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

    // Only a declared send is kept as a sent message and recognized when someone replies to it.
    ctx.messages({
      action: (operation, args) => operation !== 'sendMessage' ? undefined : {
        effect: 'send',
        content: { body: typeof args.text === 'string' ? [args.text] : [] },
        receipt: result => ({ ids: result?.id ? [String(result.id)] : [] }),
      },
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
};
```

Declare `traits: { multiInstance: true, reload: "restart", essential: true, account: { platform: "example", ... } }` and `catalogFile: "catalog.json"` in `app.json` so offline validation, tool namespacing (`<instanceId>__<op>`), global account uniqueness, and WebUI permissions work out of the box.

### Multimodal media (ADR-0029) and life activities

- **`ctx.media(event => EventMedia[])`:** Lists `voice`, `audio`, `video`, or `document` items in an event, with either `load(maxBytes, signal)` returning bytes or `locate(signal)` returning `{ url, mimeType, headers?, seconds?, bytes? }` (never put credentials in `headers`; resolve expiring URLs inside `locate`). Voice messages arrive automatically with observations up to `limits.maxMedia`; other media is perceived on demand through `view_event_media` within `limits.maxMediaBytes` and `limits.maxMediaSeconds`. Long located videos (such as Bilibili and Xiaohongshu) are range-cut into parts by `ffmpeg` on the daemon's `PATH`, and non-video models receive still frames automatically.
- **`ctx.activity({ activity, tools, instructions?, insertBefore?, currentValue? })`:** Offers an activity at life wakes and appends stable `instructions` to the system prompt while at least one listed tool is available (reviews receive only contributions whose tools are review-allowed). Exact effective instructions participate in working-context identity; bump `contextVersion` in `app.json` for semantic changes not reflected in tool schemas or activity text.

### Packaging and distribution

A package is one directory.

```text
my-app/
  app.json       required
  catalog.json   optional
  index.mjs      entry point, or an ES-module index.js
  package.json   only for npm dependencies
```

- **Sources:** `apps install` takes a local folder, a local `.tgz` or `.tar.gz` (with `app.json` at the root or inside one top-level folder, as `npm pack` produces) or a Git repository with `app.json` at the root. Git URLs are `git+https://...`, `https://....git` or `ssh://...`, optionally ending in `#branch-or-tag`, and need `git` on the `PATH`. Symbolic links are refused, and the ID cannot be a built-in one.
- **Dependencies:** list runtime packages under `dependencies`. The installer runs `npm install --omit=dev --ignore-scripts`, so development dependencies are left out and install scripts, including native builds, do not run.
- **TypeScript:** when there is no `index.mjs` or `index.js`, `apps install` bundles `index.ts` with esbuild and leaves the listed dependencies external. This needs a source checkout with development dependencies (`npm ci`); the Docker image and desktop app ship without esbuild, and WebUI installation accepts built entry points only. Distribute `index.mjs`.
- **Updates:** the installer records the source, and `apps upgrade <id>` installs from it again.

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
- **`apps upgrade [ID...|all] [--dir <dir>] [--allow-missing-catalog]`**: Re-installs specified or all installed packages from their recorded lockfile sources. A package without a recorded source is skipped. Updating Qiuyue OS does not update installed packages, so run this or use [Update official apps](#webui-management), then hot-reload or restart.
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

[Upgrading and rolling back](upgrading.md) covers Docker, source and desktop installations. If an error says an app named in `config.json` is not installed, run the command it gives (`npm run app:install -- <id>`, with `--dir` for another apps folder) and start again.

## WebUI management

The process-isolated management shell (`npm start -- webui --config config.json`) groups **Quick launch**, **Apps & accounts** and **App marketplace** under **Apps** in the top bar.

- **Offline access** follows [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md). The WebUI reads static declarations through `GET /api/apps` and `GET /api/apps/:appId/catalog`. The operator can browse saved action presentations and `GET /api/collections/:instanceId/:collectionId` with the daemon stopped. The WebUI never imports external `index.mjs` code.
- **Live access** uses `GET /api/apps/:instanceId/view/:viewId` and `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` for declared content, `POST /api/apps/:instanceId/composer` for social messages, `POST /api/apps/:instanceId/actions/:actionId` for confirmed operator commands and `POST /api/apps/reload` to reload Apps. The existing Local Chat routes remain scoped to Local Chat. Pairing and Mini Chat still use the [primary private conversation](adr/0037-limited-life-access.md).
- **Quick launch** lists running apps with views. Selecting the primary Local Chat instance opens **Conversations**.
- Open **Models & keys → Models** to configure **Drawing** or **Speech synthesis**. For speech, select a configured `voice-tts` instance and set its daily request limit under **App settings** on the configuration page. Reload the affected App or restart the daemon to apply saved changes.
- To list models for an external App, save the endpoint URL and credential name (`tokenEnv` or a configured alias) explicitly. Package defaults alone cannot authorize credential use. You can also enter a model ID directly.
- **App marketplace** lists system apps, installed packages and available official apps. Browse by category, search by name, add instances or install external packages.
- **Update official apps** appears in builds that ship the official packages (the Docker image and desktop app) and applies only the prebuilt packages listed in its confirmation dialog. The server checks first-party lockfile provenance, installed integrity and both versions; if they changed, refresh and review again. Same-ID forks, hand-copied installs and equal or newer versions are excluded; use the CLI to install a specific package after checking its source. A package that fails the integrity check is listed separately and excluded while the others update. Keep your local changes before checking the installation source.
- **Apps & accounts** shows live state, accounts, pending changes and errors. Filter by Chat, Social, Creative, Utility, Workspace, Embodiment, Sense or Bridge, or search by name or account. Open **Configure** to review capabilities, permissions and the schema-generated form. Reload supported instances individually or together.
- **App views** support search and refresh. Running instances with static `views` can present `list`, `cards`, `grid` or `audio` layouts.
- **Local Chat:** chat in private and group rooms under **Conversations**. The [`local-chat` README](../packages/local-chat/README.md) walks through it.
- **Add instance:** Pick any multi-instance app (`local-chat`, `qq-bot`, `telegram`, `discord`, `bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, `voice-tts`, `mcp-bridge`, or your own external app), enter an instance ID, optional `accountId`, and `tokenEnv`, and configure settings dynamically from `app.json`'s `configSchema`.
  - Edit RSS feeds, YouTube channels and other object arrays row by row or as JSON. Invalid drafts block submission; resetting a field to default (`↺`) clears its local invalid draft and error immediately without disturbing other fields. Enter `[]` to clear a list explicitly.
- **Unified multi-platform Tool Permissions panel:** Local Chat, QQ, Telegram, Discord, Bilibili, Xiaohongshu, Music, Voice TTS, MCP Bridge, and any other app with `catalog.json` share one permission editor with category filter, read-only filter, search, and bulk allow/deny toggles.
- **Automatic credential discovery:** **Models & keys → Credentials** aggregates credential references from `tokenEnv`, `traits.account.defaultTokenEnv`, and `credential: true` schema fields across all configured instances without platform-specific hardcoding.

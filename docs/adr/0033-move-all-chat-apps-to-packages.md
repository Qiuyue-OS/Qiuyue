# Move all chat apps symmetrically into `packages/` for a platform-neutral core

## Status

Accepted. Amends [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md) and [ADR-0032](0032-extract-snowluma-as-optional-external-app.md); amended by [ADR-0034](0034-digital-life-operating-system-architecture.md).

Note of 2027-01-01: [ADR-0035](0035-remove-snowluma-and-add-official-qq-bot.md) also amends this record. `packages/snowluma/` has left the repository, and `packages/qq-bot/` is the first-party QQ App.

## Context

After [ADR-0032](0032-extract-snowluma-as-optional-external-app.md) moved `snowluma` out of `src/apps/` into `packages/snowluma/`, `discord` and `telegram` remained pre-installed inside `src/apps/`, `config.example.json` defaulted to enabling `discord_main`, and `src/eval.ts` hardcoded a mock Discord catalog. Meanwhile:

1. **Core neutrality:** Qiuyue's core runtime is an identity, memory, perception, and scheduling kernel that should not privilege any single messaging platform over another. Leaving `discord` and `telegram` in `src/apps/` made Discord the implicit default platform and introduced two different directory conventions for first-party chat apps.
2. **Remaining chat-specific core code:** `src/config.ts` still contained two hardcoded branches for `entry.id === 'telegram'` and `entry.id === 'discord'` URL validation, and `packages/discord` / `packages/telegram` reached into internal core helpers (`src/display-message.ts`, `Store`) instead of consuming the public App SDK v3 surface exclusively.
3. **Uniform installation ergonomics:** Operators had to assemble manual build and copy steps (with separate instructions for `build:apps` packages vs. `packages/snowluma/`), risking nested directories when re-running `cp -r output/apps/<id> apps/<id>` and silent catalog-less SnowLuma builds when `.qiuyue-cache/snowluma/catalog.json` was missing.

## Decision

Following the pure-neutral-core adapter model (similar to Koishi), **all** chat platform apps live symmetrically as first-party App SDK v3 packages under `packages/`, installed into `apps/` through one uniform command.

### 1. Four platform-neutral built-in singleton apps

`src/apps/` retains only **4** platform-neutral, hot-reloadable singleton apps (`BUILTIN_APP_IDS`) (*amended by [ADR-0034](0034-digital-life-operating-system-architecture.md), which added `workspace` as a 5th platform-neutral built-in singleton*):

- `drawing` (creative, `defaultEnabled: false`)
- `gallery` (creative, `defaultEnabled: true`)
- `web-reader` (utility, `defaultEnabled: true`)
- `web-search` (utility, originally `defaultEnabled: true`; *later revised to `defaultEnabled: false` so fresh installations do not pre-bind a provider-specific search API key*)

Installed chat Apps supply display projectors and chat record formatters through `ctx.display(...)` and `ctx.recordFormatter(...)`. Without a matching formatter, chat records use `GenericChatRecordSession`.

### 2. Symmetric chat packages under `packages/`

`discord` and `telegram` move from `src/apps/` to `packages/discord/` and `packages/telegram/`, alongside `packages/snowluma/` and the online-life/media packages (`bilibili`, `xiaohongshu`, `music`, `voice-tts`).

- `packages/discord/*.ts` and `packages/telegram/*.ts` import **only** `../../src/app-sdk.js`, `node:*`, and relative `./*.js` modules (enforced by tests). `src/app-sdk.ts` adds `displayTextParts` to its public stateless re-exports, and both packages use `ctx.history.legacySetting(...)` for legacy `adapter:<platform>:<accountId>:*` state in production and tests.
- `packages/discord/app.json` and `packages/telegram/app.json` serve as the authoritative static manifests, matching `packages/snowluma/app.json`.
- `packages/snowluma/` remains dependency-isolated with its own `package.json` (`@snowluma/sdk` 2.4.0) and local catalog sync (`.qiuyue-cache/snowluma/` or `QIUYUE_SNOWLUMA_CATALOG`), keeping the root `package.json` and `package-lock.json` free of chat platform SDK dependencies ([ADR-0032](0032-extract-snowluma-as-optional-external-app.md)).

### 3. Mechanism-based building and one uniform installer

- `packages/build.mjs` determines whether a package requires isolated npm installation mechanically via `hasIsolatedDependencies(id)` (checking whether `packages/<id>/package.json` declares non-empty `dependencies`), with no hardcoded platform name. Default `npm run build:apps` builds all self-contained packages (`discord`, `telegram`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`) and preserves package `LICENSE` files. Passing an explicit isolated package ID delegates to `packages/<id>/build.mjs`.
- `packages/snowluma/build.mjs` now fails with actionable guidance when the local catalog is missing unless `--allow-missing-catalog` is explicitly passed.
- `scripts/install-app.mjs` (`npm run app:install -- <id...> [--dir <appsDir>]`) provides a single safe installation and upgrade command for every package under `packages/`: it verifies root `esbuild`, installs missing or mismatched isolated dependencies inside `packages/<id>/`, runs the package's `sync` script when its local catalog is absent, builds `output/apps/<id>/`, replaces files inside `<appsDir>/<id>/` flat in place (refusing symlinks, removing stale files, and preserving `node_modules/` and `.qiuyue-cache/`), and runs `npm --prefix <targetDir> install --omit=dev` when the deployed package declares runtime dependencies.

### 4. Declarative manifest URL formats and static offline inspection

- `src/app-manifest.ts` adds string schema formats `http-url` (HTTP/HTTPS without embedded credentials, query string, or fragment) and `ws-url-with-query` (WS/WSS allowing query parameters while forbidding credentials and fragments).
- `src/config.ts` removes its hardcoded `telegram` and `discord` URL validator branches in favor of declaring those formats directly in `app.json`.
- `src/webui/inspect.ts` (`inspectConfig`) projects the validated static `catalog.json` (respecting `tools.allow`/`tools.deny` and `manifest.extraOperations`) for enabled external apps without ever importing or executing `index.mjs` ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)), while continuing to report `hasExternalApps: true` so the WebUI conservatively treats exact live working-context continuity as runtime-verified when external apps are active.

### 5. Platform-neutral defaults, validation warning, and eval suite

- `config.example.json` configures only the built-in singleton apps (`drawing` and `web-search` disabled by default without pre-bound third-party endpoints or API keys; `gallery`, `web-reader`, and `workspace` enabled) and zero pre-configured chat instances, avoiding credential prompts for an unwanted platform and allowing `loadConfig('config.example.json')` to succeed cleanly before any chat package is installed.
- `credentials.example.json` starts with an empty `"credentials": {}` map (revised from pre-populated `null` placeholders so fresh installations do not display spurious disabled entries before an operator configures credentials).
- `cli validate` succeeds (`valid: true`) when no `category === 'chat'` instance is enabled, emitting a bilingual warning directing operators to run `npm run app:install -- <discord|telegram|snowluma>` and add an instance via `config.json` or WebUI **Apps → + Add Instance**.
- `src/eval.ts` replaces its mock Discord app with a minimal, platform-neutral in-memory synthetic chat app (`app: "chat"`, `instanceId: "chat_main"`, `platform: "chat"`, `conversation: "chat:self:group:general"`, operations `send_message`, `add_reaction`, `get_message`, and deferred `get_pinned_messages`).

## Consequences

- **Symmetric platform model:** Discord, Telegram, QQ (SnowLuma), and any third-party or custom App SDK v3 chat integration share the exact same installation boundary, SDK-only contract, runtime discovery path, and documentation footing.
- **Extra initial step for chat setup:** New operators run `npm run app:install -- <id>` once for whichever chat platform(s) they choose before configuring an instance.
- **Offline migration prerequisite:** Before running `apps migrate` on a legacy installation, operators must install whichever chat packages (`discord`, `telegram`, `snowluma`) their configuration references into `appsDirectory` so offline schema and catalog validation succeed.
- **Offline rendering behavior:** Without an active `AppHost` providing installed app hooks, `ChatRecord` falls back to `GenericChatRecordSession`, preserving canonical timestamps, event refs, actors, and text without embedding platform-specific formatting logic inside core.

Revision of 2027-01-01. `ctx.history.legacySetting` has been removed. The Discord and Telegram packages no longer read `adapter:<platform>:<accountId>:*` state.

# Extract SnowLuma into an optional external app package

> **Superseded by [ADR-0035](0035-remove-snowluma-and-add-official-qq-bot.md):** `packages/snowluma/` has since been removed from the main Qiuyue OS repository (extracted as an independent third-party App depending on `qiuyue-app-sdk`) and replaced as the first-party QQ integration by the MIT-licensed official Tencent QQ Bot package at `packages/qq-bot/` (`platform: "qqbot"`).
>
> **Amended by [ADR-0033](0033-move-all-chat-apps-to-packages.md):** `discord` and `telegram` were subsequently moved from `src/apps/` into `packages/discord/` and `packages/telegram/` so all chat apps live symmetrically as installable App SDK v3 packages (`npm run app:install -- <id>`), leaving **4** platform-neutral built-in singleton apps in `src/apps/`. The dependency isolation, non-vendored build, isolated `stickers.sqlite`, and App SDK v3 capability decisions below remain unchanged.

## Context

Under [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md), seven apps shipped pre-installed in `src/apps/`, including `snowluma` (QQ via SnowLuma OneBot WebSocket API). Keeping `snowluma` pre-installed inside the core runtime carried two ongoing problems:

1. **Dependency & licensing isolation:** The root `package.json` and `package-lock.json` pulled `@snowluma/sdk` 2.4.0 on every `npm ci`, even for operators using only official platforms (Discord or Telegram). `@snowluma/sdk` and its generated API catalog remain under the *SnowLuma Source-Available Non-Commercial License, version 1.0* (see [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)), and the upstream `SnowLuma/SnowLuma` repository has returned HTTP 404 since 2026-11-13.
2. **Remaining built-in privilege gap:** Although ADR-0031 established a unified manifest and runtime contract, `snowluma` still reached into private host internals (`Store`, `SemanticRecall`, `publicFetch`, `fetchImage`, direct SQLite tables in `life.sqlite`) instead of using the public App SDK v3 surface (`src/app-sdk.ts`).

## Decision

We extract `snowluma` out of `src/apps/` into a self-contained, optional external App package at `packages/snowluma/` with its own isolated `package.json`, and remove `@snowluma/sdk` and `sync:snowluma` from the root `package.json` and `package-lock.json`.

### 1. Six pre-installed built-in apps

Core installation (`npm ci && npm run build`) now ships **6** pre-installed built-in apps in `src/apps/`:

- Chat platforms (official APIs): `discord`, `telegram`
- Creative & utility singletons: `drawing`, `gallery`, `web-reader`, `web-search`

`config.example.json` configures only built-in apps (`discord_main` enabled by default, `telegram_main` disabled), so `loadConfig` and `cli validate` succeed out of the box with zero external apps installed and zero `@snowluma/sdk` dependency.

### 2. Platform-neutral App SDK v3 extensions

To eliminate the remaining privilege gap without introducing QQ-specific hooks into core, `src/app-sdk.ts` (`AppContext`) exposes five general host capabilities to every app instance:

- `ctx.timeZone`: configured IANA timezone string.
- `ctx.http`: SSRF-protected public HTTP helpers (`fetch`, `fetchImage`).
- `ctx.history`: strictly instance-scoped read-only queries over persisted events and the instance's own recorded actions (`event`, `messageById`, `hasSentMessage`, `latestConversationMessage`, `lastSuccessfulAction`, `actions`, `subscribeActions` with automatic unsubscribe on `stop()`, and read-only `legacySetting` lookup for pre-App cache migration).
- `ctx.semantics?`: optional host embedding capability (`model`, threshold/limit `config`, `embed`, `queries`) when `embedding.enabled` is true.
- `ctx.recordAction(operation, args, dispatch, options?)`: records and deduplicates companion writes under the host's `actionsPerHour` budget while preserving [ADR-0008](0008-preserve-unknown-action-outcomes.md) unknown-outcome classification.

`src/app-sdk.ts` also re-exports pure stateless helpers (identity ref parsers, catalog/permission helpers, record-time formatters, schema sanitization, and URL/text utilities). `packages/snowluma/*.ts` imports **only** `../../src/app-sdk.js`, `@snowluma/sdk`, `node:*`, and relative `./*.js` modules, enabling a direct move into a standalone external repository (for example, `qiuyue-app-snowluma`) without further core changes.

### 3. Isolated per-instance storage and non-vendored build

- `packages/snowluma/stickers-store.ts` stores derived sticker embedding vectors in an isolated per-instance `<ctx.dataDirectory>/stickers.sqlite` database rather than mutating tables inside the host's `life.sqlite`. Saved sticker state continues to replay deterministically from instance-scoped `ctx.history.actions(...)` receipts.
- System face metadata caches move into instance-scoped `ctx.storage` (`app:<instanceId>:faces`), falling back read-only to `ctx.history.legacySetting('faces')` for warm migration.
- `packages/snowluma/build.mjs` bundles `index.mjs` while keeping `@snowluma/sdk` and `node:*` **external** (never vendoring upstream SDK source). `AppLoader` loads snapshots from `<appsDirectory>/snowluma/.qiuyue-cache/<uuid>/index.mjs`, allowing Node ESM to resolve `@snowluma/sdk` upward from `<appsDirectory>/snowluma/node_modules/`.
- The default `npm run build:apps` command skips `packages/snowluma/`; operators who choose to install SnowLuma opt in explicitly via `npm --prefix packages/snowluma install`, `npm --prefix packages/snowluma run sync` (or `QIUYUE_SNOWLUMA_CATALOG`), and `npm --prefix packages/snowluma run build`.

### 4. Identity continuity and offline migration

- Canonical platform identities (`qq:<accountId>:group:<id>`, `qq:<accountId>:private:<id>`, `qq:user:<id>`) and instance action prefixes (`<instanceId>__<op>`) are unchanged. Existing QQ operators preserve their entire `life.sqlite` history and memories by installing the built `snowluma` package into `appsDirectory` while keeping their existing `apps.<instanceId>` entry and `accountId`.
- Offline `identities migrate` (`src/identity-migration.ts`) parses legacy OneBot CQ strings with a small self-contained pure-TypeScript parser and requires no `@snowluma/sdk` import.
- Offline `apps migrate` and `identities migrate` validate migrated configs via `loadConfig`; operators migrating a legacy config containing `snowluma` must install `<appsDirectory>/snowluma/` (`app.json` and `catalog.json`) first.

## Consequences

- **Amends [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md):** Changes the pre-installed built-in count from 7 to 6 (`snowluma` moves to optional external `packages/snowluma/`) and completes ADR-0031's zero-privilege-gap principle via general SDK v3 capabilities.
- **Amends [ADR-0010](0010-expose-native-snowluma-actions.md) / [ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md) only in packaging:** SnowLuma remains a full native-catalog App with unchanged protocol semantics, shipped outside the default root dependency graph.
- **Clean core & test boundary:** Default `npm ci`, `npm run check`, `npm run build`, `npm run build:apps`, and `npm test` succeed with zero `@snowluma/sdk` installation and zero local SnowLuma catalog (`QIUYUE_SNOWLUMA_CATALOG=/nonexistent`). SnowLuma-specific tests live under `packages/snowluma/test/` and run independently when the optional package is installed.
- **Future repository extraction:** Because `packages/snowluma/` has its own `package.json`, build script, tests, and strict SDK-only imports, it can be extracted into a separate Git repository whenever desired without touching core runtime code.
- **Historical/offline display tradeoff:** Without the `snowluma` app running, historical QQ records fall back to the host's generic chat record formatter (`GenericChatRecordSession`) and raw canonical conversation refs in offline monitoring views; installing and running `snowluma` restores rich QQ record formatting and display projection.

Revision of 2027-01-01. The `identities migrate` and `apps migrate` commands and `latestConversationMessage` have been removed. `legacySetting` remains while the installed SnowLuma App reads through it.

Later on 2027-01-01, `ctx.history.legacySetting` was removed. The cached face names were copied once into `app:<instanceId>:faces`, and SnowLuma reads them only from `ctx.storage`.

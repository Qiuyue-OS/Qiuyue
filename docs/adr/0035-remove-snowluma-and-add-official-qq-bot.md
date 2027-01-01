# Remove SnowLuma from the main repository, extract publishable `qiuyue-app-sdk`, and replace first-party QQ integration with official `qq-bot`

## Status

Accepted. Supersedes [ADR-0032](0032-extract-snowluma-as-optional-external-app.md) and amends [ADR-0033](0033-move-all-chat-apps-to-packages.md) and [ADR-0034](0034-digital-life-operating-system-architecture.md). Historical ADRs ([ADR-0010](0010-expose-native-snowluma-actions.md), [ADR-0011](0011-perceive-all-snowluma-push-events.md), [ADR-0013](0013-share-qzone-posts-through-qzone-share-service.md), [ADR-0032](0032-extract-snowluma-as-optional-external-app.md)) remain as architectural history for operators running SnowLuma as an independent third-party App.

> **Package rename note:** Following the creation of the `Qiuyue-OS` GitHub and `qiuyue-os` npm organizations, the standalone package under `sdk/app-sdk/` was renamed from `qiuyue-app-sdk` to `@qiuyue-os/app-sdk` (`publishConfig.access = "public"`).

## Context

Even after [ADR-0032](0032-extract-snowluma-as-optional-external-app.md) isolated `packages/snowluma/` from the root `package.json` dependency graph:

1. **Upstream provenance and licensing:** `@snowluma/sdk` 2.4.0 is marked unsupported on npm, its upstream `SnowLuma/SnowLuma` repository has returned HTTP 404, and both the SDK and its synced catalog carry the *SnowLuma Source-Available Non-Commercial License, version 1.0* rather than MIT. Shipping `packages/snowluma/` inside the main MIT Qiuyue OS repository kept a source-available non-commercial third-party integration inside the first-party package tree and required special build/tsconfig exclusions.
2. **External third-party App ergonomics:** Third-party Apps living in independent repositories needed a zero-dependency publishable App SDK v3 npm package rather than relative `../../src/app-sdk.js` imports into a `private: true` monorepo checkout.
3. **Official QQ integration:** Qiuyue OS still needs a first-party, MIT-licensed, zero-external-dependency QQ integration targeting Tencent's official QQ Bot OpenAPI (and compatible QQ Bot API v2 gateways) across QQ Groups, C2C private chats, and QQ Guilds.

## Decision

### 1. Publishable zero-dependency `qiuyue-app-sdk` (`sdk/app-sdk/`)

- Extract the public App SDK v3 contract, types, and pure stateless runtime helpers (`defineApp`, ADR-0008 error helpers, canonical identity helpers, manifest/catalog validators, schema sanitization, zoned record formatters, display sanitizers, and semantic vector helpers) into a standalone MIT-licensed package at `sdk/app-sdk/` (`name: "qiuyue-app-sdk"`), with **zero** third-party runtime dependencies and zero `import type` leakage into private kernel modules (`Store`, `Config`, `typebox`).
- Core `src/app-sdk.ts` and shared core modules re-export from `qiuyue-app-sdk` as the single source of truth so host runtime, first-party `packages/`, and independent third-party repositories (including the standalone `qiuyue-app-template` starter and `qiuyue-app-snowluma`) share identical contracts and structural error recognition.

### 2. Remove `packages/snowluma/` from the main repository

- Remove `packages/snowluma/` completely from this repository; SnowLuma moves to an independent third-party repository (`qiuyue-app-snowluma`) depending on `qiuyue-app-sdk` and installed externally via `apps install`.
- Remove the SnowLuma third-party notice from `THIRD_PARTY_NOTICES.md`, remove `packages/tsconfig.json` exclusions, update CLI/WebUI/docs first-party chat listings to `qq-bot`, and delete residual runtime QQ/OneBot special-casing in `src/brain-observation.ts` (replacing hardcoded `QQ system face ` deduplication with the standard platform-neutral `AppEventImage.dedupKey` contract).
- Retain offline legacy migrators (`src/apps-migration.ts`, `src/identity-migration.ts`) so existing v0.x installations migrating to App SDK v3 with an externally installed third-party `snowluma` package continue to upgrade cleanly without data loss.

Revision of 2027-01-01. Both legacy migrators have been removed. An installation that still needs one has to run it with an earlier release.

### 3. First-party official Tencent QQ Bot compatible App (`packages/qq-bot/`)

Add `packages/qq-bot/` as a zero-external-dependency, MIT-licensed App SDK v3 package built by default in `npm run build:apps` and installed via `npm run app:install -- qq-bot` or `apps install qq-bot`:

- **Identity & coexistence (`platform: "qqbot"`):** Binds `accountId` to the bot's numeric `AppID` (`^[0-9]{5,20}$`) and `tokenEnv` (default `QQ_BOT_SECRET`) to `AppSecret`. Uses canonical namespace `platform: "qqbot"` (`qqbot:<appId>:group:<group_openid>`, `qqbot:<appId>:private:<user_openid>`, `qqbot:<appId>:channel:<channel_id>`, `qqbot:<appId>:private:dms%3A<guild_id>` — with `:` inside Guild DM session IDs percent-encoded by `conversationRef`), keeping Tencent's AppID-scoped OpenIDs completely isolated from `platform: "qq"` UINs so official `qq-bot` and any externally installed third-party `snowluma`/OneBot app can coexist without collision and link shared contacts via `person_links`.
- **Dual transport & compatible gateways:**
  - `receive: "websocket"` (default): Outbound Gateway v2 WebSocket long connection (`GET /gateway`, OpCode 10/2/1/11/6/7/9/0, heartbeat, backoff, and Resume) suited to local-first Qiuyue OS deployments without a public IP.
  - `receive: "webhook"`: Local HTTP callback listener (default `127.0.0.1:8090/webhook`) using Node.js 24 native `node:crypto` Ed25519 verification (`X-Signature-Ed25519` / `X-Signature-Timestamp`, replay window, body cap, OpCode 13 URL validation challenge, and OpCode 12 HTTP ACK).
  - Supports OAuth2 (`POST tokenUrl` exchanging `{ appId, clientSecret }` for cached `QQBot <access_token>`), `sandbox: true` shortcut, explicit `apiBaseUrl`/`tokenUrl`/`gatewayUrl` overrides, `authMode: "static"` (`QQBot <token>`), and legacy `authMode: "bot"` (`Bot <AppID>.<token>`) for compatible gateways.
- **Full native REST catalog (ADR-0022 / ADR-0023):** Covers QQ Groups (`/v2/groups/*`), QQ C2C (`/v2/users/*`), and QQ Guilds (`/channels/*`, `/dms/*`, `/guilds/*`, reactions, members, roles, pins, announces, schedules, threads, permissions, audio, interactions, gateway) with 60 static catalog operations (16 frequent, remainder deferred via `find_tools`).
- **Passive reply tracking & proactive policy:** Automatically tracks the latest unexpired incoming `msg_id` per conversation and allocates persisted monotonic `msg_seq` counters per `msg_id` across restarts to avoid duplicate-sequence rejections. `allowProactive` defaults to `true` (allowing autonomous life wakes to degrade cleanly to proactive messages when no passive window exists) and may be set to `false` to reject proactive sends before dispatch with `ActionNotDispatchedError`.
- **Rich media, multimodal perception, & voice (`messaging.*`):** Provides `messaging.sendText`, `messaging.sendLink`, `messaging.sendMedia`, and `messaging.sendVoice`. Encodes local media (`drawing:<uuid>`, `voice:<uuid>`) via `file_data` (base64) for Group/C2C and `multipart/form-data` (`file_image`) for Guilds. `messaging.sendVoice` sends native SILK directly (`file_type: 3`), supports optional shell-free operator-configured `settings.silkEncoder` argv transcoding, and falls back according to `nonSilkVoiceFallback` (`"file"` or `"error"`).

## Consequences

- **100% MIT, zero-chat-SDK main repository:** All 9 first-party installable packages under `packages/` (`discord`, `telegram`, `qq-bot`, `local-chat`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, `mcp-bridge`) are self-contained with zero isolated runtime npm dependencies and build in a single `npm run build:apps` pass.
- **Clean third-party ecosystem boundary:** External third-party apps (including standalone `qiuyue-app-snowluma`) depend on published `qiuyue-app-sdk` and install via `apps install` without modifying the Qiuyue OS repository.
- **No identity breakage:** Existing SnowLuma users keep their `platform: "qq"` history and offline migrators intact by installing the standalone `qiuyue-app-snowluma` package, while official QQ Bot users operate cleanly in `platform: "qqbot"`.

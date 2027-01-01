# Changelog

All notable changes to **Qiuyue OS** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Working context uses text summaries on every model.** The model decides what to carry forward. The default summary limit rises from 2,048 to 8,192 tokens; explicit limits are unchanged. Older provider checkpoints resume from local records ([summary settings](docs/usage.md#inheritance-and-compaction)).
- The website offers the 0.5.0 desktop downloads.

## [0.5.0] - 2027-01-02

**This release cannot open a database from 0.4.0 or any earlier release.** The daemon refuses to start on it, and the management page shows only that error; both name its `user_version` and leave it unchanged. No conversion tool ships. Stay on 0.4.0, or start 0.5.0 with a new database, which begins with no memories, diary or chat history, and without the bookmarks and histories Apps had saved. To start over, stop Qiuyue, back up, and move the database file (`data/life.sqlite` unless `database` in `config.json` names another), with any `-wal` and `-shm` files beside it, somewhere safe before you install or start 0.5.0.

The rest of a 0.4.0 installation needs some manual steps too. Read [Upgrading](docs/upgrading.md#upgrading-from-040-to-the-next-release) before you install.

### Removed

- **Databases from 0.4.0 and earlier.** The database format is now `user_version` 3. Columns and record formats of earlier releases are no longer added or read, so a version 2 database is refused at startup.
- **Permanent deletion of memories.** `memory forget` is gone, along with its artwork deletion step. Weaken, retire, restore or correct a memory instead. Its history and evidence stay ([how memories fade](docs/usage.md#how-memories-fade)).
- **`apps migrate` and `identities migrate`.** An installation older than 0.1.0 can still convert its configuration with 0.4.0 ([how](docs/upgrading.md#installations-older-than-010)), but this release refuses its database all the same.
- **Old snapshot formats.** `backup inspect` and `restore` no longer read version 1 snapshots or snapshots without a recorded source platform, which includes everything made by 0.1.3 or earlier. `restore` also refuses a snapshot made by 0.4.0, whose database this release cannot open, before changing anything. Restore it with 0.4.0.
- **The Life page at `/life`.** Now and Conversations in the WebUI take its place. Browser pairing is on the primary Local Chat card and shared works are in Gallery. The weekly recap, with the summary of what happened while you were away, is under **Past seven days** in Life chronicle. Linked browsers open `/chat`.
- **Old App SDK members:** `AdapterMediaAsset`, `PluginActionResult`, `AppHistory.latestConversationMessage` (use `latestMessageId`), `AppHistory.subscribeForgotten`, `AppHistory.legacySetting` and the sticker fields of `AppSemanticsConfig`.
- **Other older forms:** the `standard` and `dashscope` values of `embedding.searchRerank.api` (now `flat` and `nested`), the `settings-over-default-token` credential precedence, Local Chat packages without a declared composer and the `/api/apps/:instanceId/local-chat` write routes.

### Changed

- **Docker requires an encrypted profile.** An existing plaintext profile does not start until you run the `migrate` step. The unlock key lives in a separate `qiuyue-vault` volume that you must keep ([Docker key storage](docs/usage.md#docker-key-storage)).
- **Credentials are not encrypted beside an old database.** While the database is one this release cannot open, `migrate`, the desktop app and `vault enable` leave the credentials as they are, because older releases could not read them encrypted.
- **Desktop asks to move saved credentials into a vault.** The portable edition needs a vault password of at least 12 characters, and a lost password cannot be recovered ([credential vault](docs/usage.md#credential-vault)).
- **The macOS app requires macOS 13.5 or later.** The bundled Node.js 24 runtime already needed it, although earlier releases declared 11.0.
- **Official App packages have new versions.** Update them together with this release, with **Update official apps** in the App marketplace or with `apps upgrade all`. Until then the Bilibili, Xiaohongshu and Local Chat packages from 0.4.0 do not load, and the daemon does not start while one of them is configured.
- **The default time zone is the host's** instead of `Asia/Shanghai` when `timeZone` is not set. Configurations created by `init` in earlier releases set it explicitly. Pick a zone under **Configuration → Identity & language**.
- **A saved full system prompt still takes precedence.** The WebUI edits behavior preferences under **Persona & prompt → Behavior** instead of a full template. If `systemPromptFile` is set (earlier releases set it when you saved the prompt), choose **Disable full template** to use your preferences and follow built-in rule updates.
- **Built-in behavior rules are shorter.** Daily planning and continuity stay. When to join in, reflect or write a diary is left to the Agent.
- **Stalled calls time out.** By default a model call may go 2 minutes without data (`limits.modelIdleTimeoutMs`) and an App tool call may run for 5 minutes (`limits.toolTimeoutMs`). Raise the first for a slow local model.
- **Backups refuse a symbolic link** as the drawings or App data directory instead of silently leaving out its files.
- **A `socket` path over 107 bytes on Linux, or 103 on macOS, is refused** at startup.
- Recording the outcome of an unconfirmed action no longer requires a reason or evidence, in the WebUI or with `actions resolve`.
- The WebUI keeps **Now, Conversations, Life chronicle, Gallery, Memories and Apps** in the top bar. **Manage** opens the overview, settings and maintenance pages.
- `@qiuyue-os/app-sdk` moves from 0.2.0 to 0.5.0.

### Added

- **Memory fading.** Memories become harder to recall over time and last longer when they are used or confirmed. Tune the curve under **Configuration → Advanced → Memory fading** (`memory.fading`).
- **Credential vault** unlocked by the system account, a password or a key file, with `vault export` and `vault import` to move credentials between computers.
- **Unattended Linux startup** with `service install --autostart` ([guide](docs/usage.md#unattended-linux-startup)).
- **Recovery from failing messages.** The WebUI, tray and TUI show when the model is unavailable. A message that keeps failing is quarantined so the others continue. Retry or dismiss it in **Health & evaluation** or with `events retry` and `events dismiss`.
- **Following a conversation during rest.** After a mention, reply, poke or `watch` match, a resting Agent can keep following that conversation without further mentions and decide when to go back to sleep.
- **Memories → Habits & practices** lists personal habits and shared practices, with links to when they formed.
- **Conversations** can create local groups and shows replies, share cards, mentions and emoji in history.
- **Sign in with GitHub Copilot, Grok or Kimi Code** from setup, Models & keys or the CLI. Approve a device code in your browser instead of entering an API key.
- **Model settings** in the WebUI cover sampling parameters for each model role, embedding dimensions and both memory rerankers.
- **Behavioral evaluations** in the WebUI show each case as it runs, and you choose the models and settings to test apart from the case suite.
- **Native context compaction** for `openai/gpt-6.3-astra` on a ChatGPT plan, unless you assign a separate compaction model or set `compaction.strategy` to `summary`.
- **Apps → Quick launch** opens running Apps that have views.
- **App SDK v3 contracts** for messages, resources, execution and account setup, plus WebUI contributions declared in `app.json` ([Apps guide](docs/apps.md#webui-contributions-contributes)).

### Fixed

- Updated `ws` to 8.23.4, which fixes two denial-of-service problems in its WebSocket handling.
- Setup waits up to 30 seconds for the service to become ready. It no longer reports an unfinished start while a systemd service is still booting.
- Under Docker, QR onboarding, **Diagnose**, **Send test message**, and DeepSeek sign-in and balance now work with the new installer and Compose file, which publish the page on the host's `127.0.0.1` only and say so with `QIUYUE_PUBLISHED_ON_LOOPBACK=1` ([conditions](docs/usage.md#features-that-need-a-local-connection)). Where they are still refused, the page says a local connection is needed instead of reporting an unknown result.
- `restore` refuses a snapshot whose database this release cannot open, instead of replacing a working database with it.
- Local Chat deletes only the pictures it recorded itself, once retention has removed their message. Starting on a new database, or with an older one restored, no longer deletes the pictures that database does not mention.
- One refused tool result or message no longer makes every later thought fail.
- A thought that reaches its time limit keeps its completed turns and action receipts. Only messages still awaiting a decision return.
- Cancelling a thought or a tool timeout keeps action receipts. A lost send receipt no longer blocks a reply to a later message.
- A tool needed again for a different purpose is no longer blocked after several silent thoughts.
- A note the Agent keeps after a silent turn is no longer discarded just because it starts with a closing phrase such as "no tools needed".
- A dropped first packet no longer makes Qiuyue give up on a provider address after 250 ms. It now waits 1.5 seconds before trying the next one.
- An App instance that sets permissions for a tool only the App itself registers is no longer refused.
- Official QQ conversations show nicknames, pictures and avatars. Expired chat image links are renewed where the App supports it.
- The WebUI reports a damaged replay draft or evaluation history file instead of overwriting it.
- If Windows blocks deletion of an open SQLite WAL or SHM file during a **Life Snapshot** restore, Qiuyue now rolls back prompt and policy changes and clears `.restore.lock` after verifying that the database and its companion files are unchanged.

## [0.4.0] - 2026-12-30

### Added

- The digital life can [**recognize someone across platforms**](docs/usage.md#recognizing-someone-across-accounts) by linking accounts they have seen with `link_person` and correct mistakes with `unlink_person`. Memories keep their original sharing context. The model's free-text reason stays out of records and logs.
- In **Apps**, scan a QR code generated on your device to connect an official QQ bot. For Discord and Telegram, you can check permissions before saving and choose to send a single test message.
- **Model setup** detects Ollama and LM Studio on this computer and supports OpenAI-compatible endpoints that need no key. It offers guidance for authentication, quota or rate limits, missing endpoints or models, network errors and server errors. You can export a redacted diagnostics bundle.
- **Sign in with DeepSeek** uses the Open Platform's OAuth flow with a loopback callback and PKCE. You can still select an API key. Both methods show current balances by currency for the selected account.
- The **desktop tray** shows live status and lets you pause or resume the Agent. Open Life chat in a separate mini window in the corner of your screen. Startup shows three stages and offers recovery steps, a retry button and access to logs.
- **Life** greets you with a welcome card at your first meeting. When you return, a summary shows recorded autonomous activity and marks gaps in coverage. Turn a diary entry or the past week into a warm, paper-style PNG card rendered on your device with Canvas.
- **Character cards** keep the portrait you approve from a PNG or CHARX import after validating and re-encoding it. Export a persona as a 640 × 640 PNG adoption card with a paper cover and import it again from that image.
- The **Conversations** page brings Local Chat and read-only history from connected chat apps together. Find a conversation, search loaded messages, see who replied to whom and open authorized local media. A separate activity feed shows autonomous reading, creative work, diary entries and rest.
- The website offers optional third-party download acceleration through GH-Proxy, explains SillyTavern PNG and CHARX imports and presents seven anonymized Qiuyue stories in [Chinese](https://qiuyue-os.github.io/stories/) and [English](https://qiuyue-os.github.io/en/stories/).

### Changed

- **Overview** separates estimated API spending from the API equivalent of ChatGPT plan usage, with daily totals, monthly projections and a count of unpriced calls.
- **Life Chronicle** reads dates in order and counts rest backlogs alongside other events to reduce repeated reads when loading the date picker.
- **Forgetting a source** now follows indirect links to affected records, drawings, edits and pending jobs. One dialog previews the impact and asks for explicit confirmation before permanently deleting artwork. If the list changes, you must review it again.

### Fixed

- Saved model keys are reused only when the configuration on disk identifies one matching destination. The WebUI rejects stale credentials across tabs. Switching DeepSeek accounts during an unfinished multi-step thought can pause the Agent until you resume it, even after a restart.
- Long conversations load in bounded pages without losing messages that share a timestamp or duplicating confirmed Discord and Telegram sends. Local Chat drafts survive temporary connection problems in the same conversation. Open memory details close on disconnect.
- The activity feed includes work from the first wake after startup or enabling autonomous life. It checks the sources of activities so work requested in chat stays out of autonomous highlights.
- First launch creates the SQLite schema and version together and waits for the database to be ready. Tray status refreshes on recovery. Quitting during startup lets the daemon shut down cleanly without leaving a stale `.restore.lock`.
- An interrupted **Life Snapshot** restore leaves a marker on disk that keeps the profile locked. Restores require exclusive access before replacing files. The WebUI also checks for database moves before reading a profile.

## [0.3.0] - 2026-12-30

### Added

- [**Sign in with ChatGPT**](docs/usage.md#sign-in-with-chatgpt) from desktop setup, the WebUI or the CLI. Choose models on your plan for conversations, memory review and context compaction. If you reach a plan limit, Qiuyue waits without switching to a paid API key.
- **Usage reports** show what ChatGPT plan usage would cost at equivalent API rates. Reports flag calls with missing prices and exclude them from estimates. A link opens ChatGPT settings to check your plan limits.
- The website offers a one-command Docker install and a link to the official container image.

### Changed

- **Life Chronicle** previews the selected day before loading the date picker. You can start reading while archived entries load, keep your place as they appear and export the completed day.
- The homepage scrolls through sections in both directions, with extra stops for longer sections and a navigation bar that adapts to each background.

### Fixed

- ChatGPT responses stream even when the content type is missing and the first event is large. Switching accounts or signing out blocks late responses and new tool calls from the previous session.
- Desktop setup keeps the last connection test result when unsaved proxy changes block a retest. Browser launch errors no longer expose the sign-in URL.

## [0.2.0] - 2026-12-27

### Added

- **Life** opens a single private conversation from Now, Chat and Us. Confirmed artwork shares link to their visible sources, including retained photos and earlier versions. The workbench still provides the existing room simulator, diagnostics and recovery tools.
- **Life access** pairs a trusted browser using a single-use code. The browser can continue the same person's primary private chat, with per-session upload claims, scoped media reads and operator revocation.
- **Desk companion** keeps a compact window on top. Optional private message alerts omit the sender and message body.
- **Group participation** previews each policy locally and lets the operator review an exact rule before saving it. Incoming messages are still received and recorded in all modes.

### Changed

- Desktop setup now previews starter personas and imported cards, explains model destinations and costs and opens Life after verifying local chat. Ready desktop profiles can switch their launch preference back to the workbench.
- The public site introduces Qiuyue through a three-day illustrated story with sample data in Chinese and English.
- The bilingual website now offers direct desktop installer downloads with a manual system and Mac chip picker, and highlights long-term memory across apps.

## [0.1.4] - 2026-12-27

Release introducing the compact Windows NSIS installer UI, locked cross-platform desktop builds, standalone system policy snapshots, declarative app credential and view-media contracts (`@qiuyue-os/app-sdk` `0.2.0`), ten upgraded official App bundles, bilingual website English entry with self-hosted fonts, and WebUI/memory reliability improvements.

### Added

- **Automated `@qiuyue-os/app-sdk` npm Trusted Publishing (OIDC)** — Added `.github/workflows/sdk-publish.yml` to build, verify, and idempotently publish `@qiuyue-os/app-sdk` to npm with Sigstore provenance via GitHub Actions OIDC (`id-token: write`, no long-lived npm tokens) on release tags and manual dispatches.
- **Compact Windows NSIS Installer UI, Desktop Lockfile & Hardened Staging** — Added a custom compact icon-plus-progress Windows installer UI (`compact-ui.rc` / `build-nsis-ui.mjs`), embedded WebView2 bootstrapper handling, Restart Manager runtime shutdown checks, conservative staging pruning (`pruneStagedNodeModules`) with portable runtime manifest verification, and a reproducible `desktop/package-lock.json` (`npm ci`) for locked Tauri CLI builds.
- **Standalone System Policy Snapshots, Docker Prompt Gates & Release Checks** — Added Life Snapshot v2 verification, migration, and rollback for standalone `systemPolicyFile` files (`policySha256`), compiled prompt checks (`npm run test:built-prompts`) across CI, desktop release, and Docker builder stages (with hardened `.dockerignore` exclusions), plus executable pre-release gates for official app bundle upgrades (`npm run check:app-upgrades`) and release metadata synchronization (`npm run check:release`).
- **Declarative App Credential Traits & Generic View Media Contract** — Added `traits.credential` (`AppCredentialTrait`, `AppCredentialPolicy`, `AppCredentialPrecedence`, `VALID_CREDENTIAL_POLICIES`, `VALID_CREDENTIAL_PRECEDENCES`) and generic read-only view media playback (`AppDeclarativeView.mediaCommand`, `AppDeclarativeViewItem.mediaId`, `AppMediaDescriptor`, `GET /api/apps/:instanceId/view/:viewId/media/:mediaId`) in `@qiuyue-os/app-sdk` and WebUI, alongside `catalogOperation`, `formatChatRecordLegend`, `Action.chatAction`, and `AppTool.executionMode`.
- **Website English Entry, SEO/LLM Assets & Deterministic Self-Hosted Fonts** — Adopted a minimalist bilingual homepage with static `website/en/index.html` generation (`build-website-en.mjs`), JSON-LD metadata, LLM discovery docs, and verified WOFF2 CJK font subsets.
- **WebUI Local Chat Workbench, Apps Console & Recall Performance** — Redesigned the Local Chat modal with a workbench layout, persistent narrow-screen entry, and tab-safe draft preservation; added inline App secrets, workspace file reader, voice audio playback, array forms, selective official package upgrades, batched recall lookups, paged deliberate reads, parallel read-only tool execution, and eight frequent Telegram tools.

### Changed

- **Fictional Daily Life & Prompt Layering** — Enabled fictional daily life by default, centralized prompt templates under `src/prompts/`, separated kernel and policy layers, removed `uiLanguage` prompt coupling, and unified platform catalogs across official packages.
- **Official App Bundle Releases** — Updated ten modified official App bundles beyond `1.0.0` (`discord`, `local-chat`, `qq-bot` to `1.0.1`; `mcp-bridge`, `music`, `telegram`, `voice-tts` to `1.0.2`; `bilibili`, `xiaohongshu`, `youtube` to `1.0.3`, adopting `traits.credential` and generic view media), while keeping unchanged `rss` at `1.0.0`.
- **Onboarding & Credential Defaults** — Updated default vision model presets, tightened DeepSeek provider catalog scoping, deduplicated app credential forms, improved 32×32 image probes and custom key naming, unified topbar runtime status and restart actions, and synced bilingual WebUI/desktop/cross-OS restore guides.

### Fixed

- **Cross-Platform Paths, Snapshots & Control Ownership** — Normalized portable backslash snapshot paths, preserved same-platform paths via manifest origin with target-conflict guards and retryable atomic replace, unified platform path/credential/filesystem guards (`src/credential-guard.ts`, `src/webui/fs-guards.ts`, `scripts/main-module.mjs`), fixed post-stop Life Snapshot restore 409 conflicts and cross-path profile rebinding, verified control-socket ownership before mutating commands or `logs --follow`, and rejected prompt/policy path role conflicts before writing.
- **Memory Recall, Evidence Lineage, Tools & Revisit Runtime** — Preserved pending seed evidence and `seedActionIds` across pre-acceptance compaction, pruning, and `read_context` handoffs; shared bounded historical backfill across parallel recall queries with remaining-backlog reporting; shortened all parallel pending recalls before overflow compaction splits; persisted final-turn tool declarations and loaded `find_tools` receipts across compaction; prevented in-place `remember` argument mutation and keyed in-flight deduplication by call ID; allowed sequential read-only cursor continuation across turns while guarding repeats and writes; advanced revisit read progress when `read_context` presents a full archived recall; stripped inline base64 images from `context_records`; and kept Unicode characters intact across `web-reader` pages.
- **WebUI Schema Reset, Credentials & Platform Hygiene** — Cleared invalid field drafts on SchemaFields reset (`↺`), tightened 375×568 narrow-screen Local Chat layout, fixed declarative credential fallback ordering, isolated evaluation prompts from operator persona/policy configs, prevented provider/draft switches from overwriting unrelated secret keys, restricted official package upgrades to explicitly confirmed unmodified official bundles, fixed 64-bit NTFS BigInt inode checks, ignored temporary policy save files, and hardened desktop tray shutdown reconciliation and release-note CJK formatting.
- **Windows Path Guards & Live SSE Streaming** — Ignored stale `LiveMirror` display-follower errors during refresh races and called `flushHeaders` on SSE streams, applied target-platform path semantics in `src/credential-guard.ts`, guarded POSIX drive-prefix paths during Windows snapshot restores, and normalized uninstall 409 conflict path-separator messages across platforms.
- **Cross-Platform Desktop Release Packaging (`macOS` & `Windows`)** — Canonicalized temporary baseline directories with `realpathSync` and surfaced subprocess diagnostics in `scripts/check-app-upgrades.mjs` (plus symlink-safe entrypoint detection in `packages/build.mjs`) so macOS `/var` → `/private/var` symlinks no longer cause silent no-op baseline builds, and replaced the invalid Win32 alias `MB_ICONWARNING` with NSIS's canonical `MB_ICONEXCLAMATION` in `desktop/src-tauri/nsis/installer.nsi`.

## [0.1.3] - 2026-12-25

Desktop and WebUI usability release featuring a one-click zero-wizard Windows installer, streamlined navigation and onboarding, hardened desktop recovery, and refreshed bilingual documentation previews.

### Changed

- **One-Click Zero-Wizard Windows Installer** — Converted the Windows NSIS installer to a current-user zero-wizard flow with real extraction progress, automatic launch on completion, and safe previous-runtime protection.
- **WebUI Copy Diet, Navigation Redesign & Onboarding Overhaul** — Streamlined copy across WebUI, CLI, and TUI, reorganized sidebar navigation (`Daily / Manage / Maintain`), redesigned Onboarding Step 2 as a locale-aware provider preset picker, consolidated runtime controls and next steps, added searchable settings (including desktop settings), and enabled damaged-profile repair before loading the overview.
- **Desktop Tray, Startup & Recovery Reliability** — Localized the desktop tray menu, safeguarded first-run resumption with Local Chat verification, hardened startup navigation and sign-in recovery, and preserved starter-profile locale across resumes.
- **Refreshed Documentation & Discovery Assets** — Regenerated all EN/ZH README WebUI screenshots and 14.5s walkthrough demos from the redesigned UI, aligned desktop and panel guides with setup, repair, and navigation, added semantic `<h1>` headings to bilingual READMEs, and expanded `@qiuyue-os/app-sdk` npm keywords and metadata.

### Fixed

- Stripped unnamed tool calls before brain replay and persistence.
- Preserved unsent Local Chat room drafts, browser-history tab routing, and persona/prompt latest-file conflict checks.
- Hardened installer panel validation before runtime replacement and stabilized Windows RSS quota timing tests.

## [0.1.2] - 2026-12-24

Hotfix release resolving Windows desktop first-launch startup failure (`WebUI exited before signaling readiness.`) and self-hosting landing page web fonts.

### Fixed

- **Windows Desktop First-Launch Failure** — Simplified canonicalized `data_dir` and `runtime_dir` paths in the Tauri launcher (`dunce`) so Windows `\\?\` extended-length prefixes are no longer passed to bundled Node.js, Explorer, WebView2, or autostart entries.
- **Windows CLI Entrypoint & Path Normalization** — Hardened `isMainModule()`, `sameConfigPath()`, and `controlEndpoint()` to strip Windows `\\?\` / `\\?\UNC\` verbatim prefixes and compare Windows paths case-insensitively.
- **Desktop Startup Diagnostics & Boot Sequencing** — Flush stderr and report real process exit codes (including Windows NTSTATUS hex codes) on startup failures, keep draining WebUI stdout after readiness to prevent `EPIPE`, and grant exact-port Tauri capabilities before publishing `loginUrl` off the UI thread.

### Changed

- **Website Hosting & Self-Hosted Fonts** — Migrated landing page URLs to `qiuyue-os.github.io` and self-hosted variable WOFF2 fonts for reliable China and global access.
- **Windows Rust CI Coverage** — Added `windows-latest` to the `desktop-rust` CI matrix.

## [0.1.1] - 2026-12-24

Visual & brand refresh, autonomous life enabled by default, 5 built-in bilingual starter personas, WebUI polish, and migration to the `Qiuyue-OS` organization.

### Added

- **Warm Persimmon Palette & Five Selectable Themes** — Made Warm Persimmon the default WebUI and desktop theme alongside four additional selectable Appearance themes, paired with a centered crescent brand mark across desktop app icons, boot screen, favicon, and landing page.
- **5 Built-In Bilingual Starter Personas & Character Card Import** — Added five bilingual starter persona packs (Qiuyue, Xia You, Lin Cheng, Shen Zhou, and Jiang He) and safe WebUI character-card import previews.
- **Prompt & Working Context Token Itemization** — Itemized system prompt sections and saved Working Context token breakdowns directly inside the WebUI.
- **Automated Docker Compose Setup & Illustrated First-Launch Guide** — Streamlined first-run `docker-compose.yml` initialization and added an illustrated unsigned-launch guide (`docs/assets/first-launch.svg`).
- **Dynamic Vision Provider Catalog & Windows Code-Signing Hooks** — Loaded vision-capable providers dynamically from the `@earendil-works/pi-ai` (`1.11.0`) catalog and added optional Windows signing hooks in `desktop-release.yml`.
- **Bilingual Storefront, Website & 14s Product Demos** — Launched the zero-dependency bilingual landing page (`website/`), pure-English and pure-Chinese social preview cards, path-outlined EN & ZH README hero banners, updated architecture diagrams, and full-bleed 14-second EN & ZH WebUI demo loops.

### Changed

- **Autonomous Life On by Default** — New installations start with autonomous daily life enabled out of the box and name the opening life wake cleanly in Life Chronicle.
- **`Qiuyue-OS` Organization & `@qiuyue-os/app-sdk`** — Migrated repository links and GHCR images to `Qiuyue-OS/Qiuyue` and renamed the standalone App SDK package to `@qiuyue-os/app-sdk`.
- **Gender-Neutral Public & WebUI Copy** — Updated bilingual READMEs, landing page, WebUI chrome, and release notes to warm, character-neutral phrasing.
- **Chronological Local Chat & WebUI Ergonomics** — Reordered Local Chat messages chronologically (oldest at top, newest at bottom with auto-scroll) above the composer, suppressed spurious modal close-button focus rings via `:focus-visible`, and fixed English singular/plural labels across Memories, Chronicle, Persona, and Apps.

### Fixed

- **Brain Recall, Steering & Loop Hygiene** — Honored recalls from conversations steered into an active thought, prevented silent-turn tool snowballs and context self-poisoning, debounced group steering, and added `allowed_openai_params` support for reranking and memory descriptions.
- **WebUI Permissions & Status Consistency** — Preserved `defaultDeny` operations when switching App permissions to an allowlist, aligned reply status labels with their detail text, and guarded onboarding catalog fetches against stale preset switches.

## [0.1.0] - 2026-12-22

First full release of **Qiuyue OS** featuring cross-platform desktop installers, portable bundles, 11 bundled zero-dependency official Apps, Thought X-Ray, Life Chronicle, and the open-source Social Benchmark.

### Added

- **Cross-Platform Desktop Client (`desktop/`)** — Lightweight Tauri v2 shell with installers and portable bundles for Windows (x64), macOS (Apple Silicon & Intel), and Linux (x64), bundling Node.js 24, system tray persistence, OS proxy detection/switching, and a 3-step first-run onboarding wizard ([ADR-0036](docs/adr/0036-desktop-distribution-and-managed-runtime.md)).
- **Expanded Onboarding Vision Presets** — Built-in presets for Google Gemini, OpenAI, Anthropic Claude, OpenRouter, Alibaba DashScope (`qwen-vl`), Zhipu BigModel (`glm-4v`), SiliconFlow, local Ollama vision models (`qwen2.5vl` / `gemma3`), and custom OpenAI-compatible vision endpoints, each with isolated credential binding and real image-probe verification.
- **Local Chat Group Rooms, Images & Thought X-Ray** — Simulated multi-participant group rooms inside `local-chat`, native image uploads (PNG/JPEG/WebP/GIF), and a live **Thought X-Ray** inspector tracing recalled memories, active habits/impressions/pursuits, and tool actions back to their evidence.
- **Life Chronicle & Anonymized Journal Exports** — Read-only daily timeline ("A day with …" / "她的一天") summarizing pursuits, diaries, drawings, online reads, rest, and chats, with one-click anonymized export.
- **Open-Source Social Benchmark (`models eval`)** — Reproducible multi-run (`--runs 1..5`) Markdown and JSON evaluation suite measuring restraint (knowing when to stay silent), banter & tone, cross-room continuity, evidence grounding, safety boundaries, and on-demand tool discipline ([docs/benchmark.md](docs/benchmark.md)).
- **Official Zero-Dependency `qq-bot`, `rss`, and `youtube` Apps** — Added official Tencent QQ Bot OpenAPI app (`qq-bot`, WebSocket + Ed25519 Webhook, replacing bundled `snowluma` per [ADR-0035](docs/adr/0035-remove-snowluma-and-add-official-qq-bot.md)) alongside `rss` and `youtube` online-reading apps, bringing the bundled zero-dependency official suite to 11 Apps.
- **Standalone `qiuyue-app-sdk` Package** — Extracted MIT-licensed, zero-runtime-dependency App SDK v3 package under `sdk/app-sdk/`.
- **Docker Compose & GHCR Publishing** — Isolated `qiuyue-daemon` and `qiuyue-webui` Compose services with container-ready `--host 0.0.0.0` binding (loopback-only on host `127.0.0.1:8848`), plus automated multi-arch (`linux/amd64`, `linux/arm64`) GHCR publishing workflow.
- **Operator `unknown` Action Resolution** — Added `actions unknown`, `actions show`, and `actions resolve` CLI commands with durable resolution audit records, and tightened MCP `isError: true` handling under [ADR-0008](docs/adr/0008-preserve-unknown-action-outcomes.md).
- **Community & Storefront Assets** — Added English and Chinese desktop screenshots/GIFs, GitHub Social Preview artwork (`docs/assets/social-preview.png`), `ROADMAP.md`, `CHANGELOG.md`, and `SECURITY.md`.

### Changed

- Reordered starter persona templates so `persona.example.md` is English and `persona.example.zh.md` is Chinese.
- Upgraded memory retrieval with configurable deliberate search reranking and shared chat rerank prompt formatting.

### Fixed

- **Privacy & Deletion Hygiene** — Invalidated stale `Monitor` display replays and refreshed views on `forget`; redacted nested credential headers and action receipts; ensured backups wait for owning Apps to finish forget cleanup; tracked provenance sources for cached readings, bookmarks, and shares.
- **Cross-Platform & Container Reliability** — Hardened SQLite daemon leases and offline restore locks across container PID namespaces; resolved Windows Named Pipe IPC, AV rename retries, and test fixture teardown locks.
- **Onboarding & Desktop Stability** — Fixed wizard draft hydration, credential-target isolation, proxy restart scheduling, and profile-specific login/autostart settings.

## [0.1.0-rc.1] - 2026-12-16

First source release candidate of Qiuyue OS.

### Highlights

- Unified App SDK v3 (`apiVersion: 3`) architecture moving chat platforms and online-life tools to isolated packages while keeping the Kernel platform-neutral and character-neutral ([ADR-0031](docs/adr/0031-unify-adapters-and-plugins-as-apps.md), [ADR-0033](docs/adr/0033-move-all-chat-apps-to-packages.md), [ADR-0034](docs/adr/0034-digital-life-operating-system-architecture.md)).
- Enforced `observe-only` policies before first sends and cross-App dispatches on Telegram, and extended cascading `forget` across commitments, Discord history snapshots, and Telegram caches.
- Hardened offline Life Snapshot restores and hot backups to strictly exclude credentials and reject sensitive custom headers.
- Refreshed bilingual READMEs with light/dark vector architecture diagrams and Qiuyue mascot artwork.

[Unreleased]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Qiuyue-OS/Qiuyue/compare/v0.1.0-rc.1...v0.1.0
[0.1.0-rc.1]: https://github.com/Qiuyue-OS/Qiuyue/releases/tag/v0.1.0-rc.1

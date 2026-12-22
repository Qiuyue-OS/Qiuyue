# Changelog

All notable changes to **Qiuyue OS** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.1.0]: https://github.com/dixiatielu/Qiuyue/compare/v0.1.0-rc.1...v0.1.0
[0.1.0-rc.1]: https://github.com/dixiatielu/Qiuyue/releases/tag/v0.1.0-rc.1

# Desktop distribution and cross-platform managed runtime

> **Note of 2027-01-01:** [ADR-0039](0039-protect-local-credentials-with-a-vault.md) revises the startup flow below: for a profile with a credential vault, the management process holds back normal operations and auto-start until the vault is unlocked.

## Status

Accepted. Builds on [ADR-0003](0003-separate-runtime-control-from-social-requests.md), [ADR-0020](0020-a-management-page-apart-from-the-daemon.md), and [ADR-0034](0034-digital-life-operating-system-architecture.md).

## Context

Previously, running Qiuyue OS required installing Node.js 24 manually, cloning the repository, building from source, launching the daemon (`run`) and WebUI (`webui`) in separate terminals, copying a session token into `/login`, and relying on Linux `systemd --user` (`webui.service`) for in-UI lifecycle controls. On Windows, Unix domain socket paths (`data/control.sock`) and POSIX-only assumptions (`chmodSync`, `/proc`, `SIGTERM` graceful stop) also blocked native execution.

Beginner users on Windows, macOS, and Linux need a zero-terminal desktop experience without sacrificing Qiuyue OS's core architectural invariants:

- Process isolation between the management shell (`webui`) and the resident kernel daemon (`run`) ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)).
- Strict separation between administrative control and social chat ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)).
- Strict platform-neutral kernel with no Rust/desktop coupling in core `package.json`.
- Compliance with upstream license boundaries ([THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).

## Decision

### 1. Lightweight Tauri v2 Desktop Shell (`desktop/`)

We add a thin Tauri v2 wrapper in `desktop/`, completely isolated from the root `package.json` and core `check` / `test` / `build` pipeline. GitHub Actions builds standard installers (Windows x64 NSIS `.exe`, macOS Apple Silicon & Intel `.dmg`, Linux x64 `.AppImage` and `.deb`) plus matching portable archives containing the same binary alongside a `portable.flag` marker.

### 2. Cross-Platform Managed Daemon Supervisor (`ManagedDaemon`)

We keep `webui` and `run` as strictly separate OS processes ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)) and add a cross-platform `ManagedDaemon` controller in `src/webui/daemon.ts` alongside Linux `systemd`:

- `webui --managed` (and `--desktop`) spawns `dist/cli.js run` using the bundled Node.js 24 executable (`windowsHide: true`), streams output to `runtime.log`, and preserves the 15-minute wait-for-idle restart/stop workflow.
- Graceful shutdown uses a dedicated `shutdown` command over the local control endpoint so Windows and POSIX daemons both stop Apps, flush SQLite WAL, and release leases cleanly without relying on POSIX `SIGTERM`.
- The Tauri system tray observes live state and controls pause/resume/shutdown strictly through authenticated loopback WebUI HTTP APIs.

### 3. Zero-Friction Loopback Authentication

On each launch, the Tauri shell generates a high-entropy random `WEBUI_TOKEN` in memory and passes it to the loopback-only (`127.0.0.1:0`) `webui` child process. When the Tauri WebView loads `/login`, `login.js` requests the session token over an origin-checked Tauri IPC command (`consume_session_token`, verifying loopback host and active port) and submits the standard same-origin `POST /login` form to obtain an `HttpOnly; SameSite=Strict` cookie. No token ever appears in a URL query string, and external browsers/processes remain unauthenticated ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)).

### 4. Windows IPC & File Portability

- `src/platform-io.ts` maps relative `config.socket` paths to deterministic Windows Named Pipes (`\\.\pipe\qiuyue-control-<sha256>`) on `win32`, keeping `config.json` and Life Snapshots portable across OSes without triggering Windows Firewall prompts.
- Daemon leases record `startedAt` directly in SQLite (`settings.daemon`) so uptime and stale-config detection work identically on Windows, macOS, and Linux without Linux `/proc`.
- File operations guard `chmodSync` on Windows, retry transient Windows AV rename locks, and fall back cleanly when `linkSync` is unsupported on FAT32/exFAT/synced folders.

### 5. Bundled Runtime, Official Packages, Proxy & Data Layout

- **Data layout:** Installed builds store user data in standard OS application data directories (`%APPDATA%\QiuyueOS`, `~/Library/Application Support/QiuyueOS`, `~/.local/share/qiuyue-os`) so in-place upgrades preserve memories, config, and credentials. Portable builds detect `portable.flag` and store all data under sibling `userdata/`. Multi-life isolation remains separate directories (`--data-dir` or separate portable copies, per [ADR-0034](0034-digital-life-operating-system-architecture.md)).
- **Bundled runtime:** Includes SHA-256 verified Node.js 24 **with bundled `npm`** (invoked shell-free via `node npm-cli.js`) so desktop users without system dev tools can install future external packages with npm dependencies, and all 9 pre-built zero-dependency official App packages (`local-chat`, `discord`, `telegram`, `qq-bot`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, `mcp-bridge`) for offline one-click install. `ffmpeg` is not bundled and is auto-detected from `PATH` when present; third-party apps (such as standalone `qiuyue-app-snowluma`, see [ADR-0035](0035-remove-snowluma-and-add-official-qq-bot.md)) can be installed externally.
- **Vision-capable onboarding & proxy:** First-run desktop onboarding provides a 3-step wizard (language & resident identity → vision-capable model & API key → wake & Local Chat), retaining the core vision requirement for `main` and `review` models. The desktop shell detects OS system proxies (Windows Registry, macOS `scutil`, Linux env), bypasses loopback via `NO_PROXY`, passes `--use-env-proxy` to bundled Node, and supports switching between system, manual, and direct proxy modes.

## Consequences

- Non-technical users on Windows, macOS, and Linux can install and start chatting in minutes with system tray persistence, automatic proxy compatibility, offline official apps, and non-destructive upgrades.
- Core kernel contributors remain free of Rust/Tauri dependencies while CI validates both Ubuntu and Windows tests plus the desktop Rust crate.
- Unsigned initial previews require documenting OS SmartScreen/Gatekeeper prompts until official signing certificates are configured in CI secrets.

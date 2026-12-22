# Roadmap

This roadmap outlines the current status and near-term direction for **Qiuyue OS**. Items reflect architectural priorities rather than fixed release dates; substantial proposals and design discussions happen in [GitHub Issues](https://github.com/dixiatielu/Qiuyue/issues) and [GitHub Discussions](https://github.com/dixiatielu/Qiuyue/discussions).

> See [GLOSSARY.md](GLOSSARY.md) and [docs/adr/](docs/adr/) for the core invariants governing every milestone (platform-neutral and character-neutral Kernel, strict management-vs-social separation, evidence-backed memory, and unknown-action preservation).

---

## Shipped (`v0.1.0`)

- **Digital Life Kernel (`src/`)** — Local-first SQLite state, single cross-platform attention stream, spontaneous and deliberate recall, evidence-backed long-term memory with cascading `forget`, autonomous `Pursuit`s / `Rest` / `Free-time Wake`s, and `Unknown Action Outcome` accounting with operator CLI resolution.
- **Process-Isolated Management Shell** — Independent WebUI, TUI, and CLI communicating over a local control socket / Windows Named Pipe ([ADR-0020](docs/adr/0020-a-management-page-apart-from-the-daemon.md)).
- **Desktop Distribution (`desktop/`)** — Tauri v2 installers and portable bundles for Windows, macOS (Apple Silicon & Intel), and Linux with bundled Node.js 24, system tray controls, OS proxy support, and a 3-step first-run wizard ([ADR-0036](docs/adr/0036-desktop-distribution-and-managed-runtime.md)).
- **11 Official Zero-Dependency Apps (`packages/`)** — `local-chat` (dual-room memory, simulated group chats, native images, Thought X-Ray), `discord`, `telegram`, `qq-bot`, `rss`, `youtube`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, and `mcp-bridge` under [App SDK v3](sdk/app-sdk/README.md).
- **Observability & Evaluation** — Read-only **Life Chronicle** ("A day with …" / "她的一天") with anonymized journal exports, plus the isolated **Social Benchmark** (`models eval`) for restraint, banter, memory grounding, and safety boundaries.
- **Container Deployment** — Multi-arch Docker image workflow (GHCR) and `docker-compose.yml` with loopback-bound WebUI.

---

## Near-Term (`v0.1.x` – `v0.2`)

- **Public Social Benchmark Leaderboard** — Publish reproducible multi-run scores across major cloud and local vision models using `models eval`, and invite community submissions in Discussions.
- **Signed Desktop Releases & Package Managers** — Add official Windows/macOS code signing to remove SmartScreen/Gatekeeper warnings, and distribute via Homebrew Cask, `winget`, and `scoop`.
- **App SDK Ecosystem Bootstrap** — Publish `qiuyue-app-sdk` to npm and ship a minimal third-party App starter template repository for community developers.
- **Read-Only External Embodiment Bridge** — Expose an authenticated, strictly read-only `phase` bridge (`idle`, `thinking`, `acting`, `resting`, `paused`, `reviewing`) outside the Kernel and WebUI so external desktop companions (Live2D / VRM / lightweight sprite widgets) can reflect runtime state without coupling avatar code into the OS.
- **Starter Persona Gallery** — Ship additional optional starter templates alongside the default `persona.example*.md` so first-time users can explore distinct social temperaments out of the box.

---

## Exploring (Longer-Term)

- **Optional Associative / Graph Retrieval Experiments** — Evaluate rebuildable associative indexes alongside local SQLite while keeping SQLite as the authoritative source of truth and preserving full cascading `forget`.
- **Live Audio / Voice Architecture** — Investigate streaming audio capture, barge-in interruption, and playback receipts without compromising single-attention accounting.
- **Broader Platform & Tool Integrations** — Community-maintained chat platforms, calendar/note tools, and MCP workflows built on App SDK v3.

---

## Get Involved

- Share your Agent's **Life Chronicle**, custom personas, or benchmark reports in [Discussions](https://github.com/dixiatielu/Qiuyue/discussions).
- Propose features or report bugs via [Issues](https://github.com/dixiatielu/Qiuyue/issues) (English and Chinese are both welcome — see [CONTRIBUTING.md](CONTRIBUTING.md)).

# Roadmap

This roadmap outlines the current status and near-term direction for **Qiuyue OS**. Items reflect architectural priorities rather than fixed release dates; substantial proposals and design discussions happen in [GitHub Issues](https://github.com/Qiuyue-OS/Qiuyue/issues) and [GitHub Discussions](https://github.com/Qiuyue-OS/Qiuyue/discussions).

> See [GLOSSARY.md](GLOSSARY.md) and [docs/adr/](docs/adr/) for the core invariants governing every milestone (platform-neutral and character-neutral Kernel, strict management-vs-social separation, evidence-backed memory, and unknown-action preservation).

---

## Implemented through `v0.5.0`

- **Model setup and costs** — Sign in with ChatGPT, DeepSeek, GitHub Copilot, Grok or Kimi Code, set sampling and memory rerankers, check DeepSeek balances, discover local Ollama and LM Studio models and compare API spending estimates with the API equivalent of plan usage.

- **Memory and reliability** — Memories fade when unused and can be weakened, retired and restored. Credentials can be kept in an encrypted vault, Linux services can start unattended and a message that keeps failing is quarantined so the others continue.

- **Daily life** — A private chat with shared works, a mini chat window, private alerts and limited browser access for your own devices. See today's records and plans, let a resting Agent keep following a conversation and share a diary entry or a week as an image.

- **Conversations and people** — The WebUI brings Local Chat, local groups and read-only external conversations together. The digital life and the operator can both link a contact's accounts and correct mistakes.

- **Digital Life Kernel (`src/`)** — Persistent SQLite state, single cross-platform attention stream, spontaneous and deliberate recall, evidence-backed long-term memory that fades with disuse and is revised and retired without erasing history, autonomous `Pursuit`s / `Rest` / `Free-time Wake`s (on by default), and `Unknown Action Outcome` accounting with operator CLI resolution.
- **Process-Isolated Management Shell** — Independent WebUI (with five selectable themes, Persimmon default), TUI, and CLI communicating over a local control socket / Windows Named Pipe ([ADR-0020](docs/adr/0020-a-management-page-apart-from-the-daemon.md)).
- **Desktop Distribution (`desktop/`)** — Tauri v2 installers and portable bundles for Windows, macOS (Apple Silicon & Intel), and Linux with bundled Node.js 24, system tray controls, OS proxy support, and a 3-step first-run wizard ([ADR-0036](docs/adr/0036-desktop-distribution-and-managed-runtime.md)).
- **11 Official Zero-Dependency Apps & Published SDK (`packages/`, `sdk/app-sdk/`)** — `local-chat` (dual-room memory, simulated group chats, native images, Thought X-Ray), `discord`, `telegram`, `qq-bot`, `rss`, `youtube`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, and `mcp-bridge`, alongside published [`@qiuyue-os/app-sdk`](https://www.npmjs.com/package/@qiuyue-os/app-sdk) on npm and the standalone [`Qiuyue-OS/qiuyue-app-template`](https://github.com/Qiuyue-OS/qiuyue-app-template) starter repository.
- **Starter personas and character cards** — Five bilingual starter personas (Qiuyue, Xia You, Lin Cheng, Shen Zhou, Jiang He), portrait previews for PNG and CHARX imports and export to a reusable PNG adoption card.
- **Observability & Evaluation** — Read-only **Life Chronicle** ("A day with …" / "TA 的一天") with anonymized journal exports, plus the isolated **Social Benchmark** (`models eval`) for restraint, banter, memory grounding, and safety boundaries.
- **Container Deployment** — Multi-arch Docker image workflow (GHCR) and automated `docker-compose.yml` with loopback-bound WebUI.

---

## Next milestones

- **Public Social Benchmark Leaderboard** — Publish reproducible multi-run scores across major cloud and local vision models using `models eval`, and invite community submissions in Discussions.
- **Signed Desktop Releases & Package Managers** — Add official Windows/macOS code signing to remove SmartScreen/Gatekeeper warnings, and distribute via Homebrew Cask, `winget`, and `scoop`.
- **Read-Only External Embodiment Bridge** — Expose an authenticated, strictly read-only `phase` bridge (`idle`, `thinking`, `acting`, `resting`, `paused`, `reviewing`) outside the Kernel and WebUI so external desktop companions (Live2D / VRM / lightweight sprite widgets) can reflect runtime state without coupling avatar code into the OS.

---

## Exploring (Longer-Term)

- **Optional Associative / Graph Retrieval Experiments** — Evaluate rebuildable associative indexes alongside local SQLite while keeping SQLite as the authoritative source of truth and keeping memory revision and retirement intact.
- **Live Audio / Voice Architecture** — Investigate streaming audio capture, barge-in interruption, and playback receipts without compromising single-attention accounting.
- **Broader Platform & Tool Integrations** — Community-maintained chat platforms, calendar/note tools, and MCP workflows built on App SDK v3.

---

## Get Involved

- Share your Agent's **Life Chronicle**, custom personas, or benchmark reports in [Discussions](https://github.com/Qiuyue-OS/Qiuyue/discussions).
- Propose features or report bugs via [Issues](https://github.com/Qiuyue-OS/Qiuyue/issues) (English and Chinese are both welcome — see [CONTRIBUTING.md](CONTRIBUTING.md)).

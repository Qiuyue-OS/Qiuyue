<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="Qiuyue OS — A Digital Life Operating System" width="100%" />
</picture>

<br />
<br />

[![Checks](https://github.com/dixiatielu/Qiuyue/actions/workflows/ci.yml/badge.svg)](https://github.com/dixiatielu/Qiuyue/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/Node-%5E24.22.1%20%7C%7C%20%3E%3D26.12.1-315f4b)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-213d33)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-b88637)](LICENSE)

<p>
  <strong>A Digital Life Operating System.</strong><br />
  Host one digital life with a <strong>single stream of attention across platforms</strong> and <strong>evidence-backed long-term memory</strong>—define the resident in <code>persona.md</code> and plug in the environments you want through unified <strong>Apps</strong>.
</p>

<p>
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#what-it-is">What it is</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#meet-qiuyue">Meet Qiuyue</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#documentation">Docs</a>
</p>

</div>

---

## What it is

**Qiuyue OS** is the operating-system runtime; the **digital life (Agent)** defined in `persona.md` is the resident living on it. One instance hosts one unified Agent across every connected environment:

- **One soul across worlds:** Shares one identity, long-term memory, and continuing state across platforms, chats, and external feeds.
- **Single stream of attention:** Events from every connected App flow into one stream, letting the resident decide on its own when to respond, act, or stay quiet—and interrupt unfinished thoughts when new addressed events arrive.
- **Grounded growth:** Reviews real external interactions to learn habits, group norms, and impressions without self-reinforcing loops.
- **Personal life:** Carries multi-day pursuits, keeps notes in a private workspace, browses or draws during quiet stretches, and schedules its own rest.
- **Pluggable App ecosystem:** Includes 5 built-in system apps plus optional packages for chat, media, MCP bridges, and custom apps under one permission-scoped App SDK (see [Apps](docs/apps.md)).
- **Isolated management shell:** Keeps runtime control separate from chat via a process-isolated WebUI, live TUI, and local CLI, with backups and provenance-aware memory editing (see [Operations guide](docs/usage.md)).

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
  <img src="docs/assets/architecture-en-light.svg" alt="Qiuyue OS architecture: App Layer (User Space), Digital Life Kernel, and Management Shell (Control Plane)" width="100%" />
</picture>

Apps connect external worlds and capabilities over the App SDK; the kernel maintains the single resident's attention stream and evidence-backed memory; the management shell handles runtime control over a separate control socket.

## Meet Qiuyue

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="Qiuyue, the mascot of Qiuyue OS" width="195" />
    </td>
    <td valign="middle">
      <p><strong>Qiuyue</strong> is the project's mascot and namesake—a cheerful virtual singer and the original character this OS was built for.</p>
      <p>The kernel itself stays persona-neutral. Edit <code>persona.md</code> and <code>identity.name</code> to define your own resident (starter templates: <a href="persona.example.md"><code>persona.example.md</code></a>, <a href="persona.example.zh.md"><code>persona.example.zh.md</code></a>); the database and enabled Apps are configured separately in <code>config.json</code> (see <a href="#quick-start">Quick start</a>).</p>
    </td>
  </tr>
</table>

## Quick start

**Desktop one-click installer (Windows / macOS / Linux):** Download the latest desktop installer or portable bundle from [GitHub Releases](https://github.com/dixiatielu/Qiuyue/releases) — includes Node.js 24, system tray support, a 3-step setup wizard, and 8 offline official apps (see [Desktop guide](docs/desktop.md)).

**From source (CLI / server):** Requires the Node.js version in [`.nvmrc`](.nvmrc) and credentials for a model that supports image input.

1. **Install dependencies and initialize starter files:**

   ```bash
   nvm install && nvm use
   npm ci
   npm run dev -- init --config config.json
   ```

   This creates `config.json`, `persona.md`, and a `0600` `credentials.json` (skipping any existing files), installs [`local-chat`](packages/local-chat/README.md), and enables a `local_main` instance so you can try chatting locally without external platform credentials (pass `--lang zh` for the Chinese starter template, `--name` / `--provider` / `--model` to preset values, or `--no-local-chat` to skip).

   Set `model.provider` and `model.id` in `config.json` (run `npm run dev -- models <provider>` to list models), describe your resident in `persona.md`, and put `MODEL_API_KEY` in `credentials.json` — or configure both visually in WebUI (**Models & keys**).

2. **Optional — install other chat or bridge apps:**

   ```bash
   npm run app:install -- discord
   ```

   Official packages: [`local-chat`](packages/local-chat/README.md) · [`discord`](packages/discord/README.md) · [`telegram`](packages/telegram/README.md) · [`snowluma`](packages/snowluma/README.md) (QQ) · [`mcp-bridge`](packages/mcp-bridge/README.md), plus Life & Media packages (`npm run app:install -- --list`). External or custom sources use `apps install`; see [Apps](docs/apps.md) and add your instance in WebUI (**Apps → + Add Instance**) or `config.json`.

3. **Validate, build, and run:**

   ```bash
   npm run dev -- validate --config config.json
   npm run build
   npm start -- run --config config.json
   ```

   In a separate terminal, open the management interface (`npm start -- webui --config config.json` at `http://127.0.0.1:8848`, or `npm start -- tui --config config.json`) and click **Local chat** on the Overview page to start talking (autonomous life is off by default; run `npm start -- help` for all CLI commands).

> Existing installations: see [Upgrading an installation](docs/apps.md#upgrading-an-installation) and [offline migration](docs/apps.md#offline-migration).

## Documentation

- [Desktop client & portable packages](docs/desktop.md) — Windows/macOS/Linux one-click installers, portable bundles, system tray, and upgrades.
- [Operations guide](docs/usage.md) — configuration, models, credentials, memory, backups, TUI, and WebUI.
- [Apps](docs/apps.md) — built-in apps, installable packages, permissions, App SDK, and migration.
- [Online life](docs/online-life.md) — Bilibili, Xiaohongshu, music, voice TTS, and built-in web tools.
- [Contributing](CONTRIBUTING.md) — issues, pull requests, kernel neutrality, and local checks (English and Chinese welcome).

## Acknowledgments

Thanks to the following projects and their contributors for ideas and inspiration:

- [Letta / MemGPT](https://github.com/letta-ai/letta) & [Letta Code](https://github.com/letta-ai/letta-code) — external memory, consolidation, and compaction.
- [Koishi](https://github.com/koishijs/koishi) — plugin lifecycle, configuration schemas, and platform adapters.
- [Pi](https://github.com/earendil-works/pi) — embedded Agent runtime used by this project, tool interfaces, and skills.
- [OpenClaw](https://github.com/openclaw/openclaw) — layered memory, pre-compaction saving, and skill organization.
- [Generative Agents](https://arxiv.org/abs/2304.03442) — reflection, memory importance, and continuing plans.
- [Mem0](https://github.com/mem0ai/mem0), [Graphiti](https://github.com/getzep/graphiti) & [Hindsight](https://github.com/vectorize-io/hindsight) — memory organization and hybrid retrieval.
- [MaiBot](https://github.com/MaiM-with-u/MaiBot) & [AstrBot](https://docs.astrbot.app/use/skills.html) — social tool use, stickers, and skill/plugin separation.
- [Aurabot](https://github.com/aureth-labs/dsh-aurabot-qq) & [qq-bridge](https://github.com/Derpyu520/qq-bridge) — proactive participation and online activities.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — token budgeting and tool-result pruning.

README SVG diagrams outline text using [Outfit](https://github.com/Outfitio/Outfit-Fonts), [Plus Jakarta Sans](https://github.com/tokotype/PlusJakartaSans), [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), and [Noto Sans CJK SC](https://github.com/notofonts/noto-cjk) (SIL OFL).

## License

[MIT](LICENSE) for original code. Default installation (`npm ci`) contains no chat platform SDKs; per-package isolated dependencies retain their [upstream licenses](THIRD_PARTY_NOTICES.md).

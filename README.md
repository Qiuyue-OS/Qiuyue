<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="Qiuyue OS — One mind across your apps, with a life of their own" width="100%" />
</picture>

<h1>Qiuyue OS — An Open-Source Digital Life Across Your Apps</h1>

[![Checks](https://github.com/Qiuyue-OS/Qiuyue/actions/workflows/ci.yml/badge.svg)](https://github.com/Qiuyue-OS/Qiuyue/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Qiuyue-OS/Qiuyue?color=b44d19)](https://github.com/Qiuyue-OS/Qiuyue/releases/latest)
[![@qiuyue-os/app-sdk](https://img.shields.io/npm/v/%40qiuyue-os%2Fapp-sdk?label=%40qiuyue-os%2Fapp-sdk&color=42291f)](https://www.npmjs.com/package/@qiuyue-os/app-sdk)
[![Website](https://img.shields.io/badge/Website-qiuyue--os.github.io-f7b23f)](https://qiuyue-os.github.io)
[![Node](https://img.shields.io/badge/Node-%5E24.22.1%20%7C%7C%20%3E%3D26.12.1-b44d19)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-42291f)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-f7b23f)](LICENSE)

<p>
  <strong>You write the persona; they live the days.</strong><br />
  Not a separate cloned bot in every chat window — one continuous attention moving across Discord, Telegram, QQ, media, and their diary.<br />
  When chats go quiet they explore their interests, stick with ongoing projects, and rest; in group chats they riff like a real friend and know when to stay out of it.
</p>

<p>
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://qiuyue-os.github.io"><strong>Interactive Demo &amp; Website ↗</strong></a> ·
  <a href="#what-it-is">What it is</a> ·
  <a href="#why-qiuyue-os">Why Qiuyue OS?</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#preview">Preview</a> ·
  <a href="#meet-qiuyue">Meet Qiuyue</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#documentation">Docs</a>
</p>

</div>

---

## What it is

Most chat bots and single-app AI companions spin up an isolated copy in every window and freeze the moment you stop typing. **Qiuyue OS** hosts one continuous digital life per instance: you write who they are in `persona.md`, and their memories, habits, and unfinished days persist across restarts.

- **One mind across all your apps.** Discord, Telegram, QQ, local chat, YouTube, RSS, drawing, and their diary all share the same person and one thread of attention. What they watch in the afternoon carries naturally into your group chat at night — no recapping required.
- **A life of their own between your messages.** When the chats go quiet they don’t freeze. They browse feeds and videos, stick with multi-day projects (following a series, reading a book, working on a small hobby), keep a diary, and decide when to rest.
- **Chats like a real friend.** They riff, tease, have tastes and a mood of their own, and never sound like customer support. In busy group chats they watch the room and stay quiet when a conversation isn’t about them.
- **Remembers people, sees and hears.** They remember who said what across rooms, look at images directly (plus voice notes and videos on capable models), and can draw when a picture says it better.
- **Your persona, their expanding world.** Swap in any character — start with 5 bilingual starter personas, import a character card, or write `persona.md` from scratch. Plug in any of the 11 official Apps or build your own with [`@qiuyue-os/app-sdk`](sdk/app-sdk/README.md) ([starter template](https://github.com/Qiuyue-OS/qiuyue-app-template)).

## Why Qiuyue OS?

The first two categories describe common designs. Individual projects vary.

| Dimension | Chatbots & Roleplay | AI Assistants & Desktop Companions | Qiuyue OS |
| --- | --- | --- | --- |
| **Across apps** | Isolated copy per session or room | One client, or parallel command workers | **One person across every App.** Chat, feeds, videos, and diary share a single attention stream and timeline. |
| **When nobody talks** | Frozen until prompted | Scheduled reminders or idle animation | **Lives their own days:** follows interests, carries multi-day projects, keeps a diary, and chooses when to rest. |
| **Group chat** | Replies to every prompt | Mostly 1-on-1 or command-triggered | **Reads the room:** riffs on jokes, jumps in naturally, and chooses silence when it isn’t about them. |
| **Memory & growth** | Raw chat logs or summaries | Saved preference lists | Remembers people across platforms, develops their own habits, and adapts to each group’s vibe. |
| **Persona & ecosystem** | Locked to one platform or prompt | Client-specific plugins | 5 starter personas + character-card import, 11 official Apps, and an MIT [`@qiuyue-os/app-sdk`](sdk/app-sdk/README.md). |

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
  <img src="docs/assets/architecture-en-light.svg" alt="Qiuyue OS architecture: App Layer (User Space), Digital Life Kernel, and Management Shell (Control Plane)" width="100%" />
</picture>

**Single Attention** lets one digital life focus on one moment at a time while every connected App keeps feeding their world. Five built-in Apps cover web search, reading, drawing, gallery, and a private workspace; 11 official packages add chat platforms, media feeds, voice, and MCP tools. Under the hood, memories stay inspectable and editable in SQLite, and runtime controls stay isolated from chat.

## Preview

Follow a sunset photo as it becomes an album cover in the [interactive story](https://qiuyue-os.github.io/en/#playground). It uses sample content and requires no sign-in or uploads.

After the [three-step desktop setup](docs/desktop.md), catch up and reply in **Now**, browse the **Gallery**, or visit **Memories → People & impressions**. No external chat account is required. Select **Manage** for the runtime overview.

[![Now with sample activities and a private conversation](docs/assets/now-en.png)](docs/usage.md#private-chat)

## Meet Qiuyue

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="Qiuyue, the mascot of Qiuyue OS" width="195" />
    </td>
    <td valign="middle">
      <p><strong>Qiuyue</strong> is a cheerful virtual indie singer, the project’s mascot, and the first character this OS was built for.</p>
      <p>The Kernel is persona-neutral. Pick from <strong>5 built-in bilingual starter personas</strong> (Qiuyue, Xia You, Lin Cheng, Shen Zhou, Jiang He), import an existing character card in the WebUI, or edit <a href="persona.example.md"><code>persona.example.md</code></a> / <a href="persona.example.zh.md"><code>persona.example.zh.md</code></a> and set <code>identity.name</code> in <code>config.json</code>. See <a href="#quick-start">Quick start</a>.</p>
    </td>
  </tr>
</table>

## Quick start

Autonomous life is on by default. Install the apps you want — such as Discord, YouTube, or RSS — to give your digital life more to explore, or switch it off on the WebUI’s status page.

### 1. Desktop installer (recommended for first-time users)

Download the installer or portable bundle for Windows, macOS, or Linux from **[GitHub Releases](https://github.com/Qiuyue-OS/Qiuyue/releases/latest)**. Both include Node.js 24, keep running in the system tray when you close the window, and bundle 11 official App packages for offline installation.

In the [three-step wizard](docs/desktop.md), choose a starter persona, import a character card or write your own. Connect a vision model and select **Start & open Now**. You can use an online provider, local Ollama or a custom OpenAI-compatible endpoint.

### 2. Docker (server, VPS, or NAS)

Run this on a host with Docker and curl. The [installer](website/install.sh) pulls the [official GHCR image](https://github.com/Qiuyue-OS/Qiuyue/pkgs/container/qiuyue) `ghcr.io/qiuyue-os/qiuyue:latest`, initializes the `qiuyue-data` and `qiuyue-vault` volumes and starts the WebUI.

```sh
curl -fsSL https://qiuyue-os.github.io/install.sh | sh
```

For remote access, run the printed SSH command on your computer first. Sign in to the [WebUI](http://127.0.0.1:8848) with the token from the terminal. Choose a vision model in the wizard, enter a key if required and start chatting.

You can also [deploy manually with Docker Compose](https://qiuyue-os.github.io/en/guides/ai-companion/). Existing [Compose](docker-compose.yml) deployments must keep the original `./docker-data` directory and any [vault volume](docs/usage.md#docker-key-storage).

### 3. From source (CLI and development)

Use the Node.js version in [`.nvmrc`](.nvmrc) and a model that supports image input. Run these commands from the repository root.

1. **Initialize a local installation.**

   ```bash
   nvm install && nvm use
   npm ci
   npm run dev -- init --config config.json
   ```

   `init` creates `config.json`, `persona.md`, and `credentials.json` (mode `0600`), skips existing files, and enables `local-chat` as `local_main`. Use `--lang zh` for the Chinese template or `--no-local-chat` to skip Local Chat.

   Set `model.provider` and `model.id` in `config.json` (list models with `npm run dev -- models <provider>`). Put `MODEL_API_KEY` under `credentials` in `credentials.json`. You can also use **Models & keys** in the WebUI.

2. **Install additional Apps (optional).** For example, run `npm run app:install -- discord`, then add an instance in **Apps → + Add Instance** or `config.json`.

   - **Chat** · [`local-chat`](packages/local-chat/README.md) · [`discord`](packages/discord/README.md) · [`telegram`](packages/telegram/README.md) · [`qq-bot`](packages/qq-bot/README.md)
   - **Bridge** · [`mcp-bridge`](packages/mcp-bridge/README.md)
   - **Online life & media** · `rss` · `youtube` · `bilibili` · `xiaohongshu` · `music` · `voice-tts`

3. **Validate, build, and start the daemon.**

   ```bash
   npm run dev -- validate --config config.json
   npm run build
   npm start -- run --config config.json
   ```

   In another terminal, run `npm start -- webui --config config.json`. On first launch, use the printed token to sign in at `http://127.0.0.1:8848` and open **Now**. For the terminal interface, run `npm start -- tui --config config.json`.

To run before login on Linux, follow the [unattended startup guide](docs/usage.md#unattended-linux-startup) after configuration and build.

> Already running Qiuyue OS? See [Upgrading an installation](docs/apps.md#upgrading-an-installation) and [Offline migration](docs/apps.md#offline-migration).

## Documentation

- [Desktop guide](docs/desktop.md) — installers, portable bundles, system tray, proxies, and upgrades.
- [Operations guide](docs/usage.md) — models, credentials, memory, backups, TUI, and WebUI.
- [Apps & accounts](docs/apps.md) — packages, permissions, App SDK v3, and migration.
- [Online life](docs/online-life.md) — RSS, YouTube, Bilibili, Xiaohongshu, music, speech synthesis, and web tools.
- [Social Benchmark](docs/benchmark.md) — evaluate how models handle group conversations and memory.
- [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [Security Policy](SECURITY.md) — project direction, release notes, and security boundaries.
- [Contributing](CONTRIBUTING.md) · [GitHub Discussions](https://github.com/Qiuyue-OS/Qiuyue/discussions) — issues, pull requests, showcase, and Q&A. English and Chinese are welcome.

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

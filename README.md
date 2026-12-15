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

**Qiuyue OS** is the operating-system runtime; the **digital life (Agent)** defined in `persona.md` is the resident living on it. One OS instance hosts one unified Agent across every connected environment ([ADR-0001](docs/adr/0001-one-agent-across-group-environments.md), [ADR-0034](docs/adr/0034-digital-life-operating-system-architecture.md)):

- **One soul across worlds:** Shares a single identity, long-term memory, and continuing state across platforms, group chats, private chats, and external feeds.
- **Autonomous socializing:** Treats incoming events as environmental perceptions, deciding on its own when to chime in, react, send images, or stay silent—and preempts unfinished thoughts when new addressed replies arrive.
- **Grounded growth:** Builds on the operator's core persona through independent memory reviews, learning group norms, expression habits, and impressions from real external evidence without self-reinforcing loops.
- **Personal life:** Carries pursuits across days, keeps personal notes and drafts in its own `workspace`, spends quiet stretches browsing online feeds, communities, and the web or curating its drawing gallery, and schedules its own sleep and rest.
- **Layered App ecosystem:** Pairs a platform-neutral kernel and **5** pre-installed system apps (`drawing`, `gallery`, `web-reader`, `web-search`, `workspace`) with installable packages under [`packages/`](packages/)—chat (`local-chat`, `discord`, `telegram`, `snowluma`), online-life/media (`bilibili`, `xiaohongshu`, `music`, `voice-tts`), and governed MCP bridge (`mcp-bridge`)—plus any custom apps beyond chat and media, all managed via `apps install|upgrade|remove|packages` (or `npm run app:install -- <id>` for packages under `packages/`) under one zero-privilege-gap App SDK contract with declarative `provides`/`requires` capabilities and least-privilege manifest `permissions`.
- **Isolated management shell:** Strictly separates runtime control from social requests, offering a live TUI, a process-isolated WebUI (with declarative read-only app views, kernel task monitor, app health, and Life Snapshot backup summaries), and a local CLI for unified apps & accounts, separate thinking/review/compaction models, conversation policies, `backup`/`restore`, and provenance-aware memory editing.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
  <img src="docs/assets/architecture-en-light.svg" alt="Qiuyue OS architecture: App Layer (User Space), Digital Life Kernel, and Management Shell (Control Plane)" width="100%" />
</picture>

Qiuyue OS runs three cleanly separated layers ([ADR-0034](docs/adr/0034-digital-life-operating-system-architecture.md)): **user-space Apps** connect external worlds and capabilities over the App SDK (`<instanceId>__<operation>`, declarative `provides`/`requires` capabilities, least-privilege `permissions`, and static read-only WebUI `views`), and custom apps join the exact same stream; the **Digital Life Kernel** maintains continuous perception, single-attention scheduling, task inspection, memory, quotas, Life Snapshot backups, and action receipts for one unified Agent; and the **Management Shell** controls the kernel through the control socket without mixing administrative commands into chats or executing external app code in the WebUI.

## Meet Qiuyue

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="Qiuyue, the mascot of Qiuyue OS" width="195" />
    </td>
    <td valign="middle">
      <p><strong>Qiuyue</strong> is the project's mascot and namesake—a bright, warm 15-year-old virtual singer with her crescent-moon hairpin, headphones, and a tiny smiling xiaolongbao charm, carrying one continuous memory and daily life across every connected world. She is the original character this OS was built for.</p>
      <p><strong>Your resident is yours to define.</strong> The Qiuyue OS kernel stays persona-neutral and ships with ready-to-edit starter templates (<a href="persona.example.en.md"><code>persona.example.en.md</code></a> and <a href="persona.example.md"><code>persona.example.md</code></a>). Edit <code>persona.md</code> and <code>identity.name</code> to customize your resident's identity and display name; the database and enabled Apps are configured separately in <code>config.json</code> (see <a href="#quick-start">Quick start</a>).</p>
    </td>
  </tr>
</table>

## Quick start

Existing installations should read [Upgrading an installation](docs/apps.md#upgrading-an-installation) before starting a new version (chat apps are now installed with `npm run app:install`); those still on legacy configs follow the [offline migration instructions](docs/apps.md#offline-migration) (`apps migrate`) first.

### 1. Prepare the environment

Use the Node.js version in [`.nvmrc`](.nvmrc) and prepare credentials for a model that supports image input.

```bash
nvm install
nvm use
npm ci
```

### 2. Configure the kernel and resident

```bash
cp config.example.json config.json
cp persona.example.en.md persona.md
install -m 600 credentials.example.json credentials.json
npm run dev -- models openai
```

Replace `openai` with your provider when listing models, then edit:

- **`config.json`:** Fill in `model.provider` / `model.id`, set `personaFile` to `persona.md`, and optionally set `identity.name` to your resident's display name for TUI/WebUI chrome. `config.example.json` enables only pre-installed system apps and leaves chat platforms unconfigured until you install the one(s) you want. `uiLanguage` defaults to `"en"` (set `"zh"` for a Chinese management interface).
- **`persona.md`:** Describe the identity, personality, and initial preferences of the digital life running on Qiuyue OS (see [`persona.example.en.md`](persona.example.en.md) for English or [`persona.example.md`](persona.example.md) for Chinese).
- **`credentials.json`:** Fill in values under `credentials`, keeping `version` and `changes`: `MODEL_API_KEY`, `DEEPSEEK_API_KEY` for built-in web search (if enabled), and optionally `WEBUI_TOKEN` for management-page login. External environment variables take precedence; `.env` files are not read.

Optional models, semantic recall, image generation, conversation policies, and autonomous life are covered in the [operations guide](docs/usage.md).

### 3. Install one or more chat or bridge apps

Install whichever package(s) you want into `apps/` via `npm run app:install -- <id>` or `npm run dev -- apps install <source...>` (supports first-party package IDs, local directories, `.tgz` archives, and Git URLs; run `npm run app:install -- --list` or `npm run dev -- apps packages` to list available and installed packages):

| App ID | Platform / Role | Setup & configuration guide | Notes |
| --- | --- | --- | --- |
| `local-chat` | Local social chat (CLI & WebUI) | [`packages/local-chat/README.md`](packages/local-chat/README.md) | Zero external credentials (`tokenOptional: true`); talk directly via CLI/WebUI as ordinary social requests ([ADR-0003](docs/adr/0003-separate-runtime-control-from-social-requests.md)) |
| `discord` | Discord (Gateway v10 & REST API v10) | [`packages/discord/README.md`](packages/discord/README.md) | Self-contained bundle; uses `DISCORD_BOT_TOKEN` |
| `telegram` | Telegram (Bot API HTTP & polling) | [`packages/telegram/README.md`](packages/telegram/README.md) | Self-contained bundle; uses `TELEGRAM_BOT_TOKEN` |
| `snowluma` | QQ (SnowLuma OneBot v11 WebSocket) | [`packages/snowluma/README.md`](packages/snowluma/README.md) | Installs isolated `@snowluma/sdk` dependency and local API catalog outside root `package.json`; optional `SNOWLUMA_TOKEN` |
| `mcp-bridge` | Governed MCP Bridge (HTTP / stdio) | [`packages/mcp-bridge/README.md`](packages/mcp-bridge/README.md) | Wraps external MCP JSON-RPC 2.0 servers under SSRF guards, quotas, `permissions.history: "none"`, and ADR-0008 action ledger |

Online-life/media packages (`bilibili`, `xiaohongshu`, `music`, `voice-tts`) and custom App SDK packages install the exact same way (see [Apps](docs/apps.md) and [Online life](docs/online-life.md)). After installing, add your instance either via the WebUI (**Apps → + Add Instance** and **Secrets**) or directly in `config.json` and `credentials.json` following the package guide above.

> Review `tools.allow` / `tools.deny` and `limits` before connecting live chats. Autonomous life is off by default.

### 4. Validate, build, and run

```bash
npm run dev -- validate --config config.json
npm run build
npm start -- run --config config.json
```

Validation checks configuration, apps, models, and credentials offline without connecting to platforms or executing external code (it succeeds with a warning if no chat app is enabled yet). In a separate terminal, open either management interface:

```bash
npm start -- tui --config config.json
# Or open the management page:
npm start -- webui --config config.json
```

The management page defaults to `http://127.0.0.1:8848`. Log in with the `WEBUI_TOKEN` value, or the temporary token printed at startup if none is configured. Exiting either interface leaves the daemon running.

Use `npm start -- help` for CLI commands such as `status`, `tasks`, `apps install|upgrade|remove|packages|list|jobs|reload`, `backup`, `restore`, `pause`, `resume`, and memory management. Core kernel configuration and restart-required chat apps require a daemon restart; see the [operations guide](docs/usage.md) for daily operation.

## Documentation

- [Operations guide](docs/usage.md) — kernel configuration (`identity.name`), models, credentials, memory, policies, Life Snapshot (`backup`/`restore`), `tasks`, TUI, WebUI (declarative views, local-chat bridge, task monitor, embodiment phase), and gallery.
- [Apps](docs/apps.md) — OS App Layer, 5 pre-installed system apps (including `workspace`), installable packages (`local-chat`, `discord`, `telegram`, `snowluma`, `mcp-bridge`, Life & Media), `apps install|upgrade|remove|packages|jobs`, capabilities (`provides`/`requires`), manifest `permissions`, declarative `views`, App SDK, and `apps migrate`.
- [Online life](docs/online-life.md) — first-party Life & Media Apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`) plus built-in web search and webpage reading.
- [Glossary](GLOSSARY.md) · [Architecture decisions](docs/adr/) — domain model and design rationale, including [ADR-0034 (Qiuyue OS Architecture)](docs/adr/0034-digital-life-operating-system-architecture.md).
- [Contributing](CONTRIBUTING.md) — issues, pull requests, kernel neutrality guidelines, and local checks. Chinese and English are welcome.

## Acknowledgments and inspiration

Thanks to the following projects and their contributors for the ideas and design references explored in our [research notes](docs/research/):

- [Letta / MemGPT](https://github.com/letta-ai/letta) and [Letta Code](https://github.com/letta-ai/letta-code): external memory, memory consolidation, and context compaction.
- [Koishi](https://github.com/koishijs/koishi): plugin composition and lifecycle, configuration schemas, platform adapters, and testing tools.
- [Pi](https://github.com/earendil-works/pi): the embedded Agent runtime used by this project, tool interfaces, and on-demand skill loading.
- [OpenClaw](https://github.com/openclaw/openclaw): layered memory, saving memories before compaction, and skill organization.
- [Generative Agents](https://arxiv.org/abs/2304.03442): experience-based reflection, memory importance, and continuing plans.
- [Mem0](https://github.com/mem0ai/mem0), [Graphiti](https://github.com/getzep/graphiti), and [Hindsight](https://github.com/vectorize-io/hindsight): memory organization, hybrid retrieval, and associations between experiences.
- [MaiBot](https://github.com/MaiM-with-u/MaiBot) and [AstrBot](https://docs.astrbot.app/use/skills.html): sticker resources, social tool use, and the separation of skills and plugins.
- [Aurabot](https://github.com/aureth-labs/dsh-aurabot-qq) and [qq-bridge](https://github.com/Derpyu520/qq-bridge): conversational expression, proactive participation, online activities, and plugin design.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): token budgeting, tool-result pruning, and context compaction.

The README SVG diagrams outline text using [Outfit](https://github.com/Outfitio/Outfit-Fonts), [Plus Jakarta Sans](https://github.com/tokotype/PlusJakartaSans), [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), and [Noto Sans CJK SC](https://github.com/notofonts/noto-cjk) (SIL OFL).

## License

[MIT](LICENSE) for this project's original code. Core kernel installation (`npm ci`) contains no chat platform SDKs; per-package isolated dependencies and API catalogs retain their [upstream licenses](THIRD_PARTY_NOTICES.md).

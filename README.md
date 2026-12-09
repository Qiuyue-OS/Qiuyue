# Qiuyue Digital Life

A platform-neutral digital life core with a persistent identity and memory, built with Pi Agent. Unified **Apps** expose native messaging platform APIs and capabilities as tools; one Agent observes whichever platforms you connect and decides when to participate, act, or stay silent.

English | [简体中文](README.zh.md)

## What it is

A locally hosted digital life with a persistent persona and memory:

- **One soul:** Shares a single identity, memory, and ongoing activity across platforms, group chats, and private chats, keeping a unified persona everywhere.
- **Autonomous socializing:** Treats incoming messages as environmental perceptions, deciding on its own when to chime in, react, send images, or stay silent—and preempts unfinished thoughts when new replies arrive.
- **Grounded growth:** Builds on the operator's core persona through independent reviews, learning group norms, expression habits, and impressions from real interaction evidence without self-reinforcing loops.
- **Personal life:** Carries pursuits across days, spends quiet stretches browsing online feeds, communities, and the web or curating its own drawing gallery, and schedules its own sleep and rest.
- **Unified native apps:** Ships a neutral core with 4 built-in singleton apps (`drawing`, `gallery`, `web-reader`, `web-search`). All chat platform apps (`discord`, `telegram`, `snowluma`) and optional online-life/media apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`) live symmetrically under [`packages/`](packages/) and install via one command (`npm run app:install -- <id>`), sharing one SDK v3 contract, per-instance credentials, and operation permissions.
- **Local control:** Separates social requests from runtime management, with a live TUI and standalone WebUI for status, unified Apps & accounts management, separate thinking/review/compaction models, and provenance-aware memory editing.

## Quick start

Existing installations should read [Upgrading an installation](docs/apps.md#upgrading-an-installation) before starting a new version (chat apps are now installed with `npm run app:install`); those still on legacy configs follow the [offline migration instructions](docs/apps.md#offline-migration) (`apps migrate`) first.

### 1. Prepare the environment

Use the Node.js version in [`.nvmrc`](.nvmrc) and prepare credentials for a model that supports image input.

```bash
nvm install
nvm use
npm ci
```

### 2. Configure the core

```bash
cp config.example.json config.json
cp persona.example.en.md persona.md
install -m 600 credentials.example.json credentials.json
npm run dev -- models openai
```

Replace `openai` with your provider when listing models, then edit:

- **`config.json`:** Fill in `model.provider` / `model.id` and set `personaFile` to `persona.md`. `config.example.json` enables only core utility/creative apps and leaves chat platforms unconfigured until you install the one(s) you want. `uiLanguage` defaults to `"en"` (set `"zh"` for a Chinese management interface).
- **`persona.md`:** Describe the identity, personality, and initial preferences you want the digital life to have (see [`persona.example.en.md`](persona.example.en.md) for English or [`persona.example.md`](persona.example.md) for Chinese).
- **`credentials.json`:** Fill in values under `credentials`, keeping `version` and `changes`: `MODEL_API_KEY`, `DEEPSEEK_API_KEY` for built-in web search (if enabled), and optionally `WEBUI_TOKEN` for management-page login. External environment variables take precedence; `.env` files are not read.

Optional models, semantic recall, image generation, and autonomous life are covered in the [usage guide](docs/usage.md).

### 3. Install one or more chat apps

Install whichever chat platform app(s) you want into `apps/` with `npm run app:install -- <id>` (run `npm run app:install -- --list` to see all available packages):

| App ID | Platform | Setup & configuration guide | Notes |
| --- | --- | --- | --- |
| `discord` | Discord (Gateway v10 & REST API v10) | [`packages/discord/README.md`](packages/discord/README.md) | Self-contained bundle; uses `DISCORD_BOT_TOKEN` |
| `telegram` | Telegram (Bot API HTTP & polling) | [`packages/telegram/README.md`](packages/telegram/README.md) | Self-contained bundle; uses `TELEGRAM_BOT_TOKEN` |
| `snowluma` | QQ (SnowLuma OneBot v11 WebSocket) | [`packages/snowluma/README.md`](packages/snowluma/README.md) | Installs isolated `@snowluma/sdk` dependency and local API catalog outside root `package.json`; optional `SNOWLUMA_TOKEN` |

You can also connect any custom App SDK v3 package (see [Apps](docs/apps.md)). After installing, add your account instance either via the WebUI (**Apps → + Add Instance** and **Secrets**) or directly in `config.json` and `credentials.json` following the platform guide above.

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

Use `npm start -- help` for CLI commands such as `status`, `apps list`, `apps reload`, `pause`, `resume`, and memory management. Core configuration and restart-required chat apps require a daemon restart; see the [usage guide](docs/usage.md) for daily operation.

## How it works

```mermaid
flowchart LR
  DC["Discord"] --> AP["Unified Apps"]
  TG["Telegram"] --> AP
  QQ["QQ (SnowLuma)"] --> AP
  EXT["Other Apps"] --> AP
  AP --> DB[(SQLite)]
  DB --> RT["Perception and scheduling"]
  RT --> PI["Single Pi Agent"]
  PI -->|Memory and continuing state| DB
  PI --> Tools["Actions and receipts"]
  Tools --> AP
  CLI["Local management"] --> RT
```

The TypeScript service keeps receiving events while the Agent thinks. Built-in and installed apps share one contract: multi-instance apps expose permitted operations as `<instanceId>__<operation>` with native parameters unchanged, each instance's `tools` controls permissions, and catalogs remain searchable and readable at runtime.

## Documentation

- [Usage guide](docs/usage.md) — models, credentials, optional capabilities, TUI, WebUI, and gallery.
- [Apps](docs/apps.md) — built-in singletons, installable chat and online-life apps (`npm run app:install`), permissions, SDK v3, and `apps migrate`.
- [Online life](docs/online-life.md) — Bilibili, Xiaohongshu, Music, and Voice TTS setup, plus built-in web search and webpage reading details.
- [Glossary](GLOSSARY.md) · [Architecture decisions](docs/adr/) — domain model and design rationale.
- [Contributing](CONTRIBUTING.md) — issues, pull requests, and local checks. Chinese and English are welcome.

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

## License

[MIT](LICENSE) for this project's original code. Core installation (`npm ci`) contains no chat platform SDKs; per-package isolated dependencies and API catalogs retain their [upstream licenses](THIRD_PARTY_NOTICES.md).

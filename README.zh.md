# 秋月·数字生命

基于 Pi Agent 构建的平台中立数字生命核心，拥有持续的人格与记忆。统一的**应用（App）**契约将各聊天平台原生接口与能力暴露为工具；同一个 Agent 感知你接入的任意平台环境，自主决定何时参与、行动或保持沉默。

[English](README.md) | 简体中文

## 它是什么

一个常驻本地、拥有持续人格与记忆的数字生命：

- **单一灵魂：** 跨不同平台、群聊与私聊共享同一个身份、记忆与正在进行的活动，在所有对话中保持完整统一的人格。
- **自主社交：** 将收到的消息视为环境感知，自己决定搭话、贴表情、发图或保持沉默；正在回复时若对方追发新消息，可即时打断重想。
- **真实成长：** 在运营者给定的人设基础上，通过独立复盘从真实互动证据中习得群风气、表达习惯与人际印象，避免自我复读导致的幻觉强化。
- **个人生活：** 拥有跨天推进的日常事项、空闲时的线上冲浪（社交动态、长短视频与图文社区、网页搜索、绘画作品库）以及自主安排的睡眠与休息。
- **统一原生应用：** 核心保持平台中立，仅预装 4 个内置单例应用（`drawing`、`gallery`、`web-reader`、`web-search`）。所有聊天平台应用（`discord`、`telegram`、`snowluma`）与线上生活/媒体应用（`bilibili`、`xiaohongshu`、`music`、`voice-tts`）均对称存放在 [`packages/`](packages/) 下，使用统一命令 `npm run app:install -- <id>` 按需安装，共享同一套 App SDK v3 契约、按实例隔离的凭据与接口权限。
- **本地可控：** 社交发言与运行管理分离；提供实时 TUI 与独立于主进程的 WebUI，支持统一的应用与账号管理、主思考/复盘/压缩模型分离配置与记忆溯源清理。

## 快速开始

既有安装在启动新版前请先阅读[升级既有安装](docs/apps.zh.md#upgrading-an-installation)（聊天应用现需通过 `npm run app:install` 安装）；仍在使用旧版配置的，请先按[停机迁移说明](docs/apps.zh.md#offline-migration)执行 `apps migrate`。

### 1. 准备环境

使用 [`.nvmrc`](.nvmrc) 指定的 Node.js 版本，并准备支持图片输入的模型及其凭据。

```bash
nvm install
nvm use
npm ci
```

### 2. 配置核心

```bash
cp config.example.json config.json
cp persona.example.md persona.md
install -m 600 credentials.example.json credentials.json
npm run dev -- models openai
```

查看其他服务商的模型时，将 `openai` 替换为对应名称，然后编辑：

- **`config.json`：** 填写 `model.provider` / `model.id`，将 `personaFile` 改为 `persona.md`。`config.example.json` 仅启用核心工具与创作应用，不预置任何聊天平台实例，待下一步按需安装后添加。管理界面默认英文（`"en"`），中文界面可设置 `uiLanguage: "zh"`。
- **`persona.md`：** 描述数字生命的身份、性格与初始偏好（中文模板见 [`persona.example.md`](persona.example.md)，英文模板见 [`persona.example.en.md`](persona.example.en.md)）。
- **`credentials.json`：** 在 `credentials` 中填写凭据值，保留 `version` 和 `changes`：模型用 `MODEL_API_KEY`，内置网页搜索用 `DEEPSEEK_API_KEY`（若启用），管理网页登录可设置 `WEBUI_TOKEN`。外部环境变量优先于凭据文件，程序不读取 `.env`。

独立模型、语义记忆、图像生成与自主生活等可选配置见[使用指南](docs/usage.zh.md)。

### 3. 安装聊天平台应用

使用 `npm run app:install -- <id>` 将需要接入的一个或多个聊天平台安装到 `apps/`（运行 `npm run app:install -- --list` 查看全部可安装包）：

| 应用 ID | 平台 | 安装与配置指南 | 说明 |
| --- | --- | --- | --- |
| `discord` | Discord（Gateway v10 & REST API v10） | [`packages/discord/README.zh.md`](packages/discord/README.zh.md) | 自包含产物，使用 `DISCORD_BOT_TOKEN` |
| `telegram` | Telegram（Bot API HTTP & 长轮询） | [`packages/telegram/README.zh.md`](packages/telegram/README.zh.md) | 自包含产物，使用 `TELEGRAM_BOT_TOKEN` |
| `snowluma` | QQ（SnowLuma OneBot v11 WebSocket） | [`packages/snowluma/README.zh.md`](packages/snowluma/README.zh.md) | 在包内独立安装 `@snowluma/sdk` 与本地接口目录，不进入根目录 `package.json`；按需配置 `SNOWLUMA_TOKEN` |

也可按同样契约接入自定义 App SDK v3 应用（见[应用与账号说明](docs/apps.zh.md)）。安装完成后，可在 WebUI（**应用与账号 → + 添加实例** 与 **凭据**）中向导式添加，或按对应平台指南编辑 `config.json` 与 `credentials.json`。

> 接入真实聊天环境前，请按需检查各实例的 `tools.allow` / `tools.deny` 与 `limits`。自主生活默认关闭。

### 4. 校验、构建与启动

```bash
npm run dev -- validate --config config.json
npm run build
npm start -- run --config config.json
```

校验会离线检查配置、应用、模型和凭据，不会连接平台或执行外部代码（若尚未启用任何聊天应用，校验仍会通过并给出安装提示警告）。另开终端，选择一种管理界面：

```bash
npm start -- tui --config config.json
# 或启动管理网页：
npm start -- webui --config config.json
```

管理网页默认位于 `http://127.0.0.1:8848`。使用 `WEBUI_TOKEN` 的值登录；未配置时，使用启动日志中打印的临时令牌。退出管理界面不会停止常驻进程。

执行 `npm start -- help` 查看 `status`、`apps list`、`apps reload`、`pause`、`resume` 和记忆管理等命令。修改核心配置或需重启类聊天应用后需重启常驻进程；日常操作见[使用指南](docs/usage.zh.md)。

## 工作原理

```mermaid
flowchart LR
  DC["Discord"] --> AP["统一应用层 (Apps)"]
  TG["Telegram"] --> AP
  QQ["QQ (SnowLuma)"] --> AP
  EXT["其他应用"] --> AP
  AP --> DB[(SQLite)]
  DB --> RT["感知与调度"]
  RT --> PI["单一 Pi Agent"]
  PI -->|记忆与持续状态| DB
  PI --> Tools["行动与回执"]
  Tools --> AP
  CLI["本地管理"] --> RT
```

TypeScript 服务在 Agent 思考期间持续接收事件。内置与已安装应用遵循同一套契约：多实例应用统一按 `<instanceId>__<operation>` 暴露已放行接口并保持原生参数不变，各实例的 `tools` 控制可用权限，接口目录可在运行时搜索和查阅。

## 文档

- [使用指南](docs/usage.zh.md)：模型、凭据、可选能力、TUI、WebUI 与作品库。
- [应用与账号](docs/apps.zh.md)：内置单例应用、可安装聊天与线上生活应用（`npm run app:install`）、权限、SDK v3 与 `apps migrate`。
- [外部线上生活](docs/online-life.zh.md)：B 站、小红书、音乐与歌词、语音合成，以及内置多后端联网搜索与网页阅读说明。
- [术语表](GLOSSARY.md) · [架构决策](docs/adr/)：领域概念与设计依据。
- [贡献指南](CONTRIBUTING.md)：Issue、PR 与本地检查，欢迎使用中文或英文参与。

## 思路参考与感谢

感谢以下项目及其贡献者提供的思路与设计参考，相关调研记录见 [research 目录](docs/research/)：

- [Letta / MemGPT](https://github.com/letta-ai/letta) 与 [Letta Code](https://github.com/letta-ai/letta-code)：外部记忆、记忆整理与上下文压缩。
- [Koishi](https://github.com/koishijs/koishi)：插件组合与生命周期、配置 Schema、平台适配器和测试工具。
- [Pi](https://github.com/earendil-works/pi)：本项目使用的嵌入式 Agent 运行时，以及工具接口与按需加载技能的设计。
- [OpenClaw](https://github.com/openclaw/openclaw)：分层记忆、压缩前保存记忆与技能组织。
- [Generative Agents](https://arxiv.org/abs/2304.03442)：基于经历的反思、记忆重要性与持续计划。
- [Mem0](https://github.com/mem0ai/mem0)、[Graphiti](https://github.com/getzep/graphiti) 与 [Hindsight](https://github.com/vectorize-io/hindsight)：记忆组织、混合检索与经历之间的关联。
- [MaiBot](https://github.com/MaiM-with-u/MaiBot) 与 [AstrBot](https://docs.astrbot.app/use/skills.html)：表情资源、社交工具使用，以及技能与插件的职责划分。
- [Aurabot](https://github.com/aureth-labs/dsh-aurabot-qq) 与 [qq-bridge](https://github.com/Derpyu520/qq-bridge)：聊天表达、主动参与、线上活动与插件设计。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：Token 预算、工具结果裁剪与上下文压缩。

## 许可证

本项目原创代码采用 [MIT](LICENSE) 许可。默认核心安装（`npm ci`）不包含任何聊天平台 SDK；独立包内的隔离依赖与接口目录保留各自的[上游许可](THIRD_PARTY_NOTICES.md)。

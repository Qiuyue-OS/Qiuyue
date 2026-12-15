<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="秋月 OS（Qiuyue OS）— 数字生命操作系统" width="100%" />
</picture>

<br />
<br />

[![Checks](https://github.com/dixiatielu/Qiuyue/actions/workflows/ci.yml/badge.svg)](https://github.com/dixiatielu/Qiuyue/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/Node-%5E24.22.1%20%7C%7C%20%3E%3D26.12.1-315f4b)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-213d33)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-b88637)](LICENSE)

<p>
  <strong>数字生命操作系统。</strong><br />
  在所有接入环境间托管同一个数字生命，赋予其<strong>跨平台的单一注意力</strong>与<strong>可溯源长期记忆</strong>——在 <code>persona.md</code> 中定义个体，再通过统一<strong>应用（Apps）</strong>层按需接入你想连接的世界。
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#它是什么">它是什么</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#认识秋月">认识秋月</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

</div>

---

## 它是什么

<strong>秋月 OS（Qiuyue OS）</strong>是承载运行的操作系统基础设施，通过 `persona.md` 定义的<strong>数字生命（Agent）</strong>则是生活在其上的唯一主体。一个 OS 实例跨所有接入环境托管同一个统一主体（[ADR-0001](docs/adr/0001-one-agent-across-group-environments.md)、[ADR-0034](docs/adr/0034-digital-life-operating-system-architecture.md)）：

- **跨世界单一主体：** 在不同平台、群聊、私聊与外部动态之间共享同一身份、长期记忆与持续状态，始终保持完整统一的人格。
- **自主社交：** 将收到的事件视为环境感知，自主决定何时搭话、贴表情、发图或保持沉默；正在回复时若对方追发新消息，可即时打断重想。
- **真实成长：** 在运营者给定的人设基础上，通过独立记忆复盘从真实外部证据中习得群风气、表达习惯与人际印象，避免自我复读导致的幻觉强化。
- **个人生活：** 拥有跨天推进的日常事项、独立维护个人笔记与草稿的 `workspace` 工作区、空闲时的线上冲浪（社交动态、长短视频与图文社区、音乐、网页搜索、绘画作品库）以及自主安排的睡眠与休息。
- **分层应用生态：** 平台中立内核预装 **5** 个系统单例应用（`drawing`、`gallery`、`web-reader`、`web-search`、`workspace`）；[`packages/`](packages/) 下提供可安装聊天应用（`local-chat`、`discord`、`telegram`、`snowluma`）、线上生活/媒体应用（`bilibili`、`xiaohongshu`、`music`、`voice-tts`）与受控 MCP 桥接应用（`mcp-bridge`），也支持接入聊天与媒体之外的任意自定义应用；均通过 `apps install|upgrade|remove|packages`（仓库内置包也可用 `npm run app:install -- <id>`）管理，共享零特权差的 App SDK 契约、声明式 `provides`/`requires` 能力协议与最小权限清单 `permissions`。
- **隔离管理界面：** 社交发言与运行管理严格分离；提供实时 TUI、独立于主进程的 WebUI（含声明式只读应用视图、内核任务监控、应用健康诊断与生命快照备份摘要）与本地 CLI，统一管理应用与账号、主思考/复盘/压缩分离模型、会话策略、`backup`/`restore` 生命快照与记忆溯源清理。

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-zh-light.svg" />
  <img src="docs/assets/architecture-zh-light.svg" alt="秋月 OS 架构图：应用层（用户态）、数字生命内核与管理外壳（控制面）" width="100%" />
</picture>

秋月 OS 由清晰隔离的三层构成（[ADR-0034](docs/adr/0034-digital-life-operating-system-architecture.md)）：<strong>用户态应用层（Apps）</strong>通过 App SDK 将外部世界与能力接入系统（`<instanceId>__<operation>` 命名空间、声明式 `provides`/`requires` 能力协议、最小权限 `permissions` 与静态只读 WebUI `views`），自定义应用也以同一方式接入；**数字生命内核**为唯一统一 Agent 提供连续感知、单一注意力调度、任务监控、长期记忆、配额、生命快照与动作回执；<strong>管理外壳（控制面）</strong>仅通过控制套接字和只读视图管理内核，既不把控制指令混入社交聊天，也绝不在 WebUI 中执行外部应用代码。

## 认识秋月

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="秋月 OS 看板娘：秋月" width="195" />
    </td>
    <td valign="middle">
      <p><strong>秋月</strong>是本项目的看板娘与同名角色——一位活泼温暖的 15 岁虚拟女歌手，戴着金色弯月小桂花发卡与挂脖耳机、包上挂着笑脸小小笼包挂件，在各个接入的世界里共享同一份记忆与日常。她是这套操作系统最初为之构建的参考角色。</p>
      <p><strong>居住在系统里的个体完全由你定义。</strong>秋月 OS 内核本身保持人设中立，仓库内置可直接改写的入门模板（<a href="persona.example.md"><code>persona.example.md</code></a> 与 <a href="persona.example.en.md"><code>persona.example.en.md</code></a>）；只需替换 <code>persona.md</code> 与 <code>identity.name</code> 即可自定义角色身份与显示名，数据库与接入应用则在 <code>config.json</code> 中单独配置（见<a href="#快速开始">快速开始</a>）。</p>
    </td>
  </tr>
</table>

## 快速开始

既有安装在启动新版前请先阅读[升级既有安装](docs/apps.zh.md#upgrading-an-installation)（聊天应用现需通过 `npm run app:install` 安装）；仍在使用旧版配置的，请先按[停机迁移说明](docs/apps.zh.md#offline-migration)执行 `apps migrate`。

### 1. 准备环境

使用 [`.nvmrc`](.nvmrc) 指定的 Node.js 版本，并准备支持图片输入的模型及其凭据。

```bash
nvm install
nvm use
npm ci
```

### 2. 配置内核与数字生命

```bash
cp config.example.json config.json
cp persona.example.md persona.md
install -m 600 credentials.example.json credentials.json
npm run dev -- models openai
```

查看其他服务商的模型时，将 `openai` 替换为对应名称，然后编辑：

- **`config.json`：** 填写 `model.provider` / `model.id`，将 `personaFile` 改为 `persona.md`，并可按需设置 `identity.name` 作为 TUI/WebUI 界面中显示的个体名称。`config.example.json` 仅启用预装系统应用，不预置任何聊天平台实例，待下一步按需安装后添加。管理界面默认英文（`"en"`），中文界面可设置 `uiLanguage: "zh"`。
- **`persona.md`：** 描述运行在秋月 OS 上的数字生命的身份、性格与初始偏好（中文模板见 [`persona.example.md`](persona.example.md)，英文模板见 [`persona.example.en.md`](persona.example.en.md)）。
- **`credentials.json`：** 在 `credentials` 中填写凭据值，保留 `version` 和 `changes`：模型用 `MODEL_API_KEY`，内置网页搜索用 `DEEPSEEK_API_KEY`（若启用），管理网页登录可设置 `WEBUI_TOKEN`。外部环境变量优先于凭据文件，程序不读取 `.env`。

独立模型、语义记忆、图像生成、会话策略与自主生活等可选配置见[运维与使用指南](docs/usage.zh.md)。

### 3. 安装聊天或桥接应用包

使用 `npm run app:install -- <id>` 或 `npm run dev -- apps install <来源...>`（支持官方包 ID、本地目录、`.tgz` 压缩包与 Git 地址）将所需应用包安装到 `apps/`（运行 `npm run app:install -- --list` 或 `npm run dev -- apps packages` 查看已安装与可安装包）：

| 应用 ID | 平台 / 用途 | 安装与配置指南 | 说明 |
| --- | --- | --- | --- |
| `local-chat` | 本地社交对话（CLI 与 WebUI） | [`packages/local-chat/README.zh.md`](packages/local-chat/README.zh.md) | 零外部凭据开箱即用（`tokenOptional: true`）；通过 CLI/WebUI 发送普通社交消息（严格遵守 [ADR-0003](docs/adr/0003-separate-runtime-control-from-social-requests.md)） |
| `discord` | Discord（Gateway v10 & REST API v10） | [`packages/discord/README.zh.md`](packages/discord/README.zh.md) | 自包含产物，使用 `DISCORD_BOT_TOKEN` |
| `telegram` | Telegram（Bot API HTTP & 长轮询） | [`packages/telegram/README.zh.md`](packages/telegram/README.zh.md) | 自包含产物，使用 `TELEGRAM_BOT_TOKEN` |
| `snowluma` | QQ（SnowLuma OneBot v11 WebSocket） | [`packages/snowluma/README.zh.md`](packages/snowluma/README.zh.md) | 在包内独立安装 `@snowluma/sdk` 与本地接口目录，不进入根目录 `package.json`；按需配置 `SNOWLUMA_TOKEN` |
| `mcp-bridge` | 受控 MCP 桥接（HTTP / stdio） | [`packages/mcp-bridge/README.zh.md`](packages/mcp-bridge/README.zh.md) | 将外部 MCP JSON-RPC 2.0 服务纳入 SSRF 防护、内核配额、`permissions.history: "none"` 与 ADR-0008 动作账本治理 |

线上生活/媒体应用包（`bilibili`、`xiaohongshu`、`music`、`voice-tts`）与自定义 App SDK 应用包均以同样方式安装（见[应用与账号说明](docs/apps.zh.md)与[外部线上生活](docs/online-life.zh.md)）。安装完成后，可在 WebUI（**应用与账号 → + 添加实例** 与 **凭据**）中向导式添加，或按对应包指南编辑 `config.json` 与 `credentials.json`。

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

执行 `npm start -- help` 查看 `status`、`tasks`、`apps install|upgrade|remove|packages|list|jobs|reload`、`backup`、`restore`、`pause`、`resume` 和记忆管理等命令。修改核心内核配置或需重启类聊天应用后需重启常驻进程；日常运维见[运维与使用指南](docs/usage.zh.md)。

## 文档

- [运维与使用指南](docs/usage.zh.md)：内核配置（`identity.name`）、模型、凭据、记忆、会话策略、生命快照（`backup`/`restore`）、`tasks`、TUI、WebUI（声明式视图、本地社交桥接、内核任务监控、具身状态遥测）与作品库。
- [应用与账号](docs/apps.zh.md)：OS 应用层、5 个内置系统应用（含 `workspace`）、可安装应用包（`local-chat`、`discord`、`telegram`、`snowluma`、`mcp-bridge` 与线上生活/媒体）、`apps install|upgrade|remove|packages|jobs`、能力协议（`provides`/`requires`）、最小权限 `permissions`、声明式 `views`、App SDK 与 `apps migrate`。
- [外部线上生活](docs/online-life.zh.md)：官方生活与媒体应用（`bilibili`、`xiaohongshu`、`music`、`voice-tts`），以及内置联网搜索与网页阅读说明。
- [术语表](GLOSSARY.md) · [架构决策](docs/adr/)：领域模型与设计依据，含 [ADR-0034（秋月 OS 架构）](docs/adr/0034-digital-life-operating-system-architecture.md)。
- [贡献指南](CONTRIBUTING.md)：Issue、PR、内核中立性准则与本地检查，欢迎使用中文或英文参与。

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

README 中的 SVG 图表文字已使用 [Outfit](https://github.com/Outfitio/Outfit-Fonts)、[Plus Jakarta Sans](https://github.com/tokotype/PlusJakartaSans)、[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) 与 [Noto Sans CJK SC](https://github.com/notofonts/noto-cjk)（SIL OFL）转为纯矢量路径。

## 许可证

本项目原创代码采用 [MIT](LICENSE) 许可。默认核心内核安装（`npm ci`）不包含任何聊天平台 SDK；独立包内的隔离依赖与接口目录保留各自的[上游许可](THIRD_PARTY_NOTICES.md)。

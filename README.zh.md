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

<strong>秋月 OS（Qiuyue OS）</strong>是承载运行的操作系统基础设施，通过 `persona.md` 定义的<strong>数字生命（Agent）</strong>则是生活在其上的唯一主体。一个实例跨所有接入环境托管同一个统一主体：

- **跨世界单一主体：** 在不同平台、聊天与外部动态之间共享同一身份、长期记忆与持续状态。
- **单一注意力流：** 来自各接入应用的事件汇入同一条注意力流，自主决定何时回应、采取行动或保持安静；思考途中若有新的直接互动到达，可即时打断重想。
- **真实成长：** 通过独立记忆复盘从真实外部互动中习得表达习惯、群风气与人际印象，避免自我复读。
- **个人生活：** 拥有跨天推进的日常事项、独立个人工作区、空闲时的浏览与绘画，以及自主安排的作息。
- **可插拔应用生态：** 内置 5 个系统应用，并支持按需安装聊天、媒体、MCP 桥接及自定义应用，统一遵循最小权限 App SDK（见[应用与账号](docs/apps.zh.md)）。
- **隔离管理外壳：** 运行控制与社交聊天严格分离，提供独立 WebUI、实时 TUI 与本地 CLI，支持生命快照备份与可溯源记忆编辑（见[运维与使用指南](docs/usage.zh.md)）。

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-zh-light.svg" />
  <img src="docs/assets/architecture-zh-light.svg" alt="秋月 OS 架构图：应用层（用户态）、数字生命内核与管理外壳（控制面）" width="100%" />
</picture>

应用层通过 App SDK 接入外部世界与能力，内核维护唯一主体的注意力流与可溯源记忆，管理外壳通过独立控制套接字负责运维与控制。

## 认识秋月

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="秋月 OS 看板娘：秋月" width="195" />
    </td>
    <td valign="middle">
      <p><strong>秋月</strong>是本项目的看板娘与同名角色——一位活泼的虚拟女歌手，也是这套操作系统最初为之构建的参考角色。</p>
      <p>内核本身保持人设中立。参考内置模板（<a href="persona.example.zh.md"><code>persona.example.zh.md</code></a>、<a href="persona.example.md"><code>persona.example.md</code></a>）编辑 <code>persona.md</code> 与 <code>identity.name</code> 即可自定义角色；数据库与接入应用在 <code>config.json</code> 中单独配置（见<a href="#快速开始">快速开始</a>）。</p>
    </td>
  </tr>
</table>

## 快速开始

**小白桌面一键包（Windows / macOS / Linux）：** 前往 [GitHub Releases](https://github.com/dixiatielu/Qiuyue/releases) 下载桌面安装包或免安装便携版——内嵌 Node.js 24、系统托盘、3 步首次向导与 9 个离线官方应用包，无需命令行即可开箱对话（详见[桌面客户端指南](docs/desktop.zh.md)）。

**源码部署（命令行 / 服务器）：** 需要 [`.nvmrc`](.nvmrc) 指定的 Node.js 版本，以及支持图片输入的模型凭据。

1. **安装依赖并一键初始化：**

   ```bash
   nvm install && nvm use
   npm ci
   npm run dev -- init --lang zh --config config.json
   ```

   该命令会生成 `config.json`、`persona.md` 与 `0600` 权限的 `credentials.json`（自动跳过已存在文件），并默认安装启用 [`local-chat`](packages/local-chat/README.zh.md)（`local_main` 实例），无需任何外部平台账号即可先在本地体验对话（支持 `--name` / `--provider` / `--model` 预设参数，或用 `--no-local-chat` 跳过安装）。

   在 `config.json` 中填写 `model.provider` 与 `model.id`（可用 `npm run dev -- models <provider>` 查看模型），在 `persona.md` 中编写角色设定，并在 `credentials.json` 中填入 `MODEL_API_KEY`——也可以直接打开 WebUI 在**模型与凭据**页面中配置。

2. **可选——安装其他聊天或桥接应用：**

   ```bash
   npm run app:install -- discord
   ```

   官方应用包：[`local-chat`](packages/local-chat/README.zh.md) · [`discord`](packages/discord/README.zh.md) · [`telegram`](packages/telegram/README.zh.md) · [`qq-bot`](packages/qq-bot/README.zh.md)（QQ 官方机器人）· [`mcp-bridge`](packages/mcp-bridge/README.zh.md)，以及生活与媒体应用包（`npm run app:install -- --list`）。外部或自定义来源请使用 `apps install`；详情见[应用与账号](docs/apps.zh.md)，安装后在 WebUI（**应用与账号 → + 添加实例**）或 `config.json` 中添加实例。

3. **校验、构建与启动：**

   ```bash
   npm run dev -- validate --config config.json
   npm run build
   npm start -- run --config config.json
   ```

   另开终端打开管理界面（`npm start -- webui --config config.json`，默认 `http://127.0.0.1:8848`；或 `npm start -- tui --config config.json`），在**状态总览**中点击**本地对话**即可开始交流（自主生活默认关闭，全部 CLI 命令见 `npm start -- help`）。

> 既有安装升级与迁移请见[升级既有安装](docs/apps.zh.md#upgrading-an-installation)与[停机迁移说明](docs/apps.zh.md#offline-migration)。

## 文档

- [桌面客户端与一键包指南](docs/desktop.zh.md)：Windows/macOS/Linux 安装包、便携版、托盘常驻、代理与安全提示放行。
- [运维与使用指南](docs/usage.zh.md)：配置、模型、凭据、记忆、生命快照、TUI 与 WebUI。
- [应用与账号](docs/apps.zh.md)：内置应用、可安装包、权限、App SDK 与迁移说明。
- [外部线上生活](docs/online-life.zh.md)：B 站、小红书、音乐、语音合成与内置网页工具。
- [贡献指南](CONTRIBUTING.md)：Issue、PR、内核中立性与本地检查（欢迎中文或英文）。

## 思路参考与感谢

感谢以下项目及其贡献者提供的思路与启发：

- [Letta / MemGPT](https://github.com/letta-ai/letta) 与 [Letta Code](https://github.com/letta-ai/letta-code)：外部记忆、记忆整理与上下文压缩。
- [Koishi](https://github.com/koishijs/koishi)：插件生命周期、配置 Schema 与平台适配器。
- [Pi](https://github.com/earendil-works/pi)：本项目使用的嵌入式 Agent 运行时、工具接口与技能设计。
- [OpenClaw](https://github.com/openclaw/openclaw)：分层记忆、压缩前保存与技能组织。
- [Generative Agents](https://arxiv.org/abs/2304.03442)：基于经历的反思、记忆重要性与持续计划。
- [Mem0](https://github.com/mem0ai/mem0)、[Graphiti](https://github.com/getzep/graphiti) 与 [Hindsight](https://github.com/vectorize-io/hindsight)：记忆组织与混合检索。
- [MaiBot](https://github.com/MaiM-with-u/MaiBot) 与 [AstrBot](https://docs.astrbot.app/use/skills.html)：社交工具使用、表情资源与技能/插件分离。
- [Aurabot](https://github.com/aureth-labs/dsh-aurabot-qq) 与 [qq-bridge](https://github.com/Derpyu520/qq-bridge)：主动参与与线上活动设计。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：Token 预算与工具结果裁剪。

README 中的 SVG 图表文字已使用 [Outfit](https://github.com/Outfitio/Outfit-Fonts)、[Plus Jakarta Sans](https://github.com/tokotype/PlusJakartaSans)、[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) 与 [Noto Sans CJK SC](https://github.com/notofonts/noto-cjk)（SIL OFL）转为纯矢量路径。

## 许可证

原创代码采用 [MIT](LICENSE) 许可。默认安装（`npm ci`）不包含任何聊天平台 SDK；独立包内的隔离依赖保留各自的[上游许可](THIRD_PARTY_NOTICES.md)。

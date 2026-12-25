<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-zh-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-zh-light.svg" />
  <img src="docs/assets/hero-zh-light.svg" alt="秋月 OS（Qiuyue OS）— 所有 App 里的同一个 TA，过着自己的日子" width="100%" />
</picture>

<h1>秋月 OS（Qiuyue OS）— 跨 App 同一个 TA 的开源数字生命</h1>

[![Checks](https://github.com/Qiuyue-OS/Qiuyue/actions/workflows/ci.yml/badge.svg)](https://github.com/Qiuyue-OS/Qiuyue/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Qiuyue-OS/Qiuyue?color=b44d19)](https://github.com/Qiuyue-OS/Qiuyue/releases/latest)
[![@qiuyue-os/app-sdk](https://img.shields.io/npm/v/%40qiuyue-os%2Fapp-sdk?label=%40qiuyue-os%2Fapp-sdk&color=42291f)](https://www.npmjs.com/package/@qiuyue-os/app-sdk)
[![Website](https://img.shields.io/badge/Website-qiuyue--os.github.io-f7b23f)](https://qiuyue-os.github.io/?lang=zh)
[![Node](https://img.shields.io/badge/Node-%5E24.22.1%20%7C%7C%20%3E%3D26.12.1-b44d19)](.nvmrc)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-42291f)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-f7b23f)](LICENSE)

<p>
  <strong>人设由你写，日子由 TA 过。</strong><br />
  不是每个聊天窗口里各自复制的孤立机器人，而是同一个带着连续注意力的数字生命，在 Discord、Telegram、QQ、媒体订阅与日记之间穿梭。<br />
  聊天安静下来，TA 会看自己感兴趣的内容、推进跨天的小计划、记日记、到点休息；进群后像真朋友一样会接梗，也知道什么时候安静不插嘴。
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://qiuyue-os.github.io/?lang=zh"><strong>官网与在线演示 ↗</strong></a> ·
  <a href="#它是什么">它是什么</a> ·
  <a href="#为什么是秋月-os">为什么是秋月 OS？</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#预览与体验">预览与体验</a> ·
  <a href="#认识秋月">认识秋月</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

</div>

---

## 它是什么

大多数聊天机器人或单应用 AI 伴侣只会在各自的窗口里孤立响应，一旦没人发消息就彻底静止。**秋月 OS**（Qiuyue OS）在一个实例里只住着一位连续存在的数字生命：TA 是谁由你写在 `persona.md` 里；记得的人和事、养成的习惯和没做完的日常都会留下来，重启之后接着过。

- **所有 App，同一个 TA**　Discord、Telegram、QQ、本地对话、B 站、YouTube、RSS、绘图和日记背后，都是同一个 TA 和同一条注意力流。下午看过的视频，晚上在群里能自然聊起，不用反复铺垫背景。
- **你不找 TA，TA 也在过日子**　聊天安静下来，TA 不会定住不动。TA 会刷订阅和视频、推进跨好几天的小计划（追一部剧、啃一本书、攒个爱好）、记日记，自己决定什么时候休息。
- **进群像真朋友，不是抢答客服**　会接梗、会吐槽，有自己的喜好和脾气，从不端客服腔。群里热闹着但跟自己无关的时候，TA 会看懂气氛，安静不插嘴。
- **记得你，能看也能听**　跨房间、跨平台记得谁说过什么；图片直接看，配上支持的模型还能直接听语音、看视频，需要配图时也能自己画一张。
- **人设由你写，世界靠 App 扩展**　内置 5 套中英预置人设、支持角色卡导入，也能自己从头写 `persona.md`。按需安装 11 个官方应用，或用 [`@qiuyue-os/app-sdk`](sdk/app-sdk/README.md) 打造自己的应用（[模板仓库](https://github.com/Qiuyue-OS/qiuyue-app-template)）。

## 为什么是秋月 OS？

前两类列出常见设计，具体实现因项目而异。

| 维度 | 传统 Chatbot / 角色扮演 | AI 助手 / 桌面伴侣 | 秋月 OS |
| --- | --- | --- | --- |
| **跨应用** | 每个会话或房间各是一个分身 | 绑定单一客户端，或并行执行指令 | **所有 App 背后是同一个 TA。** 聊天、订阅、视频和日记共享同一条注意力流与时间线。 |
| **没人说话时** | 彻底静止，等下一句输入 | 定时提醒，或停留在桌面上 | **过自己的日子：** 关注感兴趣的内容、推进跨天的小计划、写日记，想休息就休息。 |
| **群聊** | 有消息就抢答 | 以一对一或指令触发为主 | **看懂气氛：** 顺手接梗、自然插话，跟自己无关时安静旁观。 |
| **记忆与成长** | 原始聊天记录或摘要 | 保存零散偏好清单 | 跨平台记住人与事，养出自己的习惯，摸清每个群的相处分寸。 |
| **人设与生态** | 锁死在单个平台或提示词里 | 客户端专有插件 | 5 套预置人设 + 角色卡导入、11 个官方应用，以及 MIT 开源的 [`@qiuyue-os/app-sdk`](sdk/app-sdk/README.md)。 |

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-zh-light.svg" />
  <img src="docs/assets/architecture-zh-light.svg" alt="秋月 OS 架构图：应用层（用户态）、数字生命内核与管理外壳（控制面）" width="100%" />
</picture>

**单一注意力流**（Single Attention）让同一个数字生命每次专注当下的一件事，同时所有接入的应用持续把世界的变化送进 TA 的视野。5 个内置应用覆盖网页搜索、阅读、绘图、画廊和个人工作区；11 个官方应用包扩展聊天平台、媒体订阅、语音和 MCP 工具。底层记忆存在 SQLite 里随时可查可改，运行控制与聊天通道彼此隔离。

## 预览与体验

不用安装，先打开 **[在线演示](https://qiuyue-os.github.io/?lang=zh#playground)** 看三个日常片段；也可以完成[桌面端 3 步向导](#快速开始)，打开**本地对话**（`local-chat`），无需任何外部聊天账号即可上手。

- **跨房间与跨应用**　在 `main` 里随口说自己喜欢茉莉花茶，切到 `lounge` 聊天，看 TA 自然顺手拿来接梗。
- **真正的群聊分寸**　点**新建模拟群聊**，不勾选 **@TA** 切换发言人：两人约时间时 TA 安静看着，话题变成玩笑才接一句。
- **TA 自己的日常**　翻翻「TA 的一天」时间轴，或打开「思考透视（X-Ray）」，看看聊天安静时 TA 忙了什么、回复前想起了什么。

<p align="center">
  <a href="docs/assets/demo-overview-zh.gif"><img src="docs/assets/demo-overview-zh.gif" alt="秋月 OS 15 秒功能演示：TA 的一天、群聊分寸感与跨应用记忆" width="100%" /></a>
</p>

[![「TA 的一天」时间轴上秋月自己做的事](docs/assets/preview-chronicle-zh.png)](docs/assets/preview-chronicle-zh.png)

<p align="center">
  <a href="docs/assets/preview-local-chat-zh.png"><img src="docs/assets/preview-local-chat-zh.png" alt="本地对话里秋月接梗，右侧是秋月想起的事" width="49%" /></a>
  <a href="docs/assets/preview-memories-zh.png"><img src="docs/assets/preview-memories-zh.png" alt="「记忆与人物」里秋月记得的人和事" width="49%" /></a>
</p>

## 认识秋月

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="秋月 OS 看板娘：秋月" width="195" />
    </td>
    <td valign="middle">
      <p><strong>秋月</strong>是一位活泼的虚拟独立歌手，也是秋月 OS 的看板娘——这套系统最初就是为秋月而写的。</p>
      <p>内核保持人设中立。内置 <strong>5 套中英预置人设</strong>（秋月、夏柚、林澄、沈昼、姜禾），支持在 WebUI 导入角色卡，也可以参考<a href="persona.example.zh.md">中文模板</a>或<a href="persona.example.md">英文模板</a>编辑 <code>persona.md</code>，再用 <code>config.json</code> 中的 <code>identity.name</code> 起名。详见<a href="#快速开始">快速开始</a>。</p>
    </td>
  </tr>
</table>

## 快速开始

自主生活默认开启，按需装上 B 站、RSS 等应用，TA 就有更多事可做；不想要时在 WebUI 的**状态总览**关掉。

### 1. 桌面一键包（新手推荐）

前往 **[GitHub Releases](https://github.com/Qiuyue-OS/Qiuyue/releases/latest)** 下载 Windows、macOS 或 Linux 安装包或便携版。两者均内置 Node.js 24，关闭窗口后会常驻系统托盘，并预置 11 个可离线安装的官方应用包。

跟随[首次启动的 3 步向导](docs/desktop.zh.md)为数字生命取名、连接视觉模型，再唤醒它并打开本地对话。向导动态读取内置 Pi 目录的 30+ 家视觉供应商（涵盖 Gemini、OpenAI、Claude、OpenRouter、DeepSeek、Kimi、通义千问、智谱 Z.AI、MiniMax、OpenCode、xAI 等），同时支持本地 Ollama 与自定义 OpenAI 兼容接口。

### 2. Docker Compose（服务器、VPS 或 NAS 全天候运行）

将 [`docker-compose.yml`](docker-compose.yml) 放进空目录，在该目录运行以下命令。Compose 会拉取 GHCR 多架构镜像，自动创建 `./docker-data` 并生成初始配置。

```bash
QIUYUE_LANG=zh docker compose up -d qiuyue-webui
docker compose logs -f qiuyue-webui
```

复制本次启动的登录令牌，按 `Ctrl+C` 退出日志。管理页仅绑定宿主机的 `127.0.0.1:8848`。远程部署时，在自己的电脑上运行 `ssh -N -L 8848:127.0.0.1:8848 user@server`，替换用户名和主机名并保持连接。

用令牌登录 [WebUI](http://127.0.0.1:8848)，在**模型与凭据**中保存视觉模型和密钥，再回到部署目录运行 `docker compose up -d`。升级时保留原有的 `./docker-data`。

### 3. 源码部署（命令行与开发）

准备好 [`.nvmrc`](.nvmrc) 指定的 Node.js 版本和支持图片输入的模型，在仓库根目录执行以下命令。

1. **初始化本地环境。**

   ```bash
   nvm install && nvm use
   npm ci
   npm run dev -- init --lang zh --config config.json
   ```

   `init` 创建 `config.json`、`persona.md` 和权限为 `0600` 的 `credentials.json`，跳过已有文件，并启用 `local-chat` 的 `local_main` 实例。去掉 `--lang zh` 可使用英文模板，加上 `--no-local-chat` 可跳过本地对话。

   在 `config.json` 中设置 `model.provider` 和 `model.id`（可运行 `npm run dev -- models <provider>` 查看模型列表），在 `credentials.json` 的 `credentials` 下填写 `MODEL_API_KEY`。也可以在 WebUI 的**模型与凭据**中配置。

2. **按需安装其他应用。** 例如，运行 `npm run app:install -- discord`，再通过**应用与账号 → + 添加实例**或 `config.json` 添加实例。

   - **聊天** · [`local-chat`](packages/local-chat/README.zh.md) · [`discord`](packages/discord/README.zh.md) · [`telegram`](packages/telegram/README.zh.md) · [`qq-bot`](packages/qq-bot/README.zh.md)
   - **桥接** · [`mcp-bridge`](packages/mcp-bridge/README.zh.md)
   - **线上生活与媒体** · `rss` · `youtube` · `bilibili` · `xiaohongshu` · `music` · `voice-tts`

3. **校验、构建并启动守护进程。**

   ```bash
   npm run dev -- validate --config config.json
   npm run build
   npm start -- run --config config.json
   ```

   另开终端运行 `npm start -- webui --config config.json`。首次启动时，用终端输出的令牌登录 `http://127.0.0.1:8848`，打开**状态总览 → 本地对话**。如需终端界面，运行 `npm start -- tui --config config.json`。

> 已经在使用秋月 OS？请参阅[升级既有安装](docs/apps.zh.md#升级既有安装)和[停机迁移](docs/apps.zh.md#停机迁移)。

## 文档

- [桌面客户端指南](docs/desktop.zh.md) — 安装包、便携版、托盘常驻、代理与升级。
- [运维与使用指南](docs/usage.zh.md) — 模型、凭据、记忆、备份、TUI 与 WebUI。
- [应用与账号](docs/apps.zh.md) — 应用包、权限、App SDK v3 与迁移。
- [外部线上生活](docs/online-life.zh.md) — RSS、YouTube、B 站、小红书、音乐、语音合成与网页工具。
- [开源社交评测基准（Benchmark）](docs/benchmark.zh.md) — 评测模型如何参与群聊、处理记忆。
- [路线图（Roadmap）](ROADMAP.md) · [更新日志（Changelog）](CHANGELOG.md) · [安全策略（Security）](SECURITY.md) — 项目规划、版本记录与安全边界。
- [贡献指南](CONTRIBUTING.md) · [GitHub 社区讨论（Discussions）](https://github.com/Qiuyue-OS/Qiuyue/discussions) — Issue、PR、角色与编年史展示及问答，欢迎使用中文或英文。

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

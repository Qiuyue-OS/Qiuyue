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
  <strong>本地优先的数字生命操作系统。</strong><br />
  同一个数字生命以<strong>单一注意力流</strong>参与跨平台对话。<br />
  它能适时沉默，自主安排日常与作息，并形成<strong>可追溯到真实外部证据的长期记忆</strong>。
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#它是什么">它是什么</a> ·
  <a href="#为什么是数字生命操作系统">为什么是数字生命操作系统？</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#预览与体验">预览与体验</a> ·
  <a href="#认识秋月">认识秋月</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档">文档</a>
</p>

</div>

---

## 它是什么

每个**秋月 OS**（Qiuyue OS）实例只承载一个**数字生命**（Agent）。你在 `persona.md` 中设定它的核心人设，内核把记忆和进行中的活动保存在本地 SQLite 数据库里。开启自主生活后，即使没人发消息，它也能在重启后接着写昨天的草稿。

## 为什么是数字生命操作系统？

前两类列出常见设计，具体实现因项目而异。

| 维度 | 传统 Chatbot / 角色扮演 | 桌面前台<br>AI&nbsp;伴侣 | 秋月 OS（Qiuyue OS） |
| --- | --- | --- | --- |
| **主体连续性** | 按会话保存状态 | 身份绑定客户端或平台 | 同一个主体在各平台共享记忆和单一注意力流。由你确认哪些账号属于同一个人。 |
| **群聊互动** | 一问一答 | 以一对一互动为主 | 可以顺着气氛接梗，也可以**主动沉默**（Silence）。在正参与的对话中，被 @ 或收到回复时可中断思考，重新判断。 |
| **自主生活** | 用户输入触发 | 定时器或前台活动 | 可在后台 7×24 小时运行，跨天推进**长期活动**（Pursuit）。空闲唤醒间隔随机，数字生命自己决定何时**休息**（Rest），醒来再补看群聊。 |
| **记忆与成长** | 聊天记录或摘要 | 保存事实与偏好 | 独立复盘对话，对照来源回看旧记忆。习惯与印象必须有**外部证据**（External Evidence）。删除记忆时一并清理依赖它的索引、摘要和长期理解。 |
| **控制与可靠性** | 聊天指令 | 窗口内控制 | WebUI 在独立进程中运行。即使是运营者的聊天消息，也只算社交请求（[ADR-0003](docs/adr/0003-separate-runtime-control-from-social-requests.md)）。账本保留**未知动作结果**（Unknown&nbsp;Action&nbsp;Outcome），核实前不盲目重试（[ADR-0008](docs/adr/0008-preserve-unknown-action-outcomes.md)）。 |
| **App&nbsp;生态与迁移** | 平台 API | 客户端扩展 | 内核与平台无关，[MIT 许可的 App SDK v3](sdk/app-sdk/README.md) 运行时零依赖。**生命快照**（Life Snapshot）支持迁移本地状态，不含密钥。 |

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-zh-light.svg" />
  <img src="docs/assets/architecture-zh-light.svg" alt="秋月 OS 架构图：应用层（用户态）、数字生命内核与管理外壳（控制面）" width="100%" />
</picture>

**单一注意力流**（Single Attention）意味着数字生命每次只专注于一件事，内核仍持续接收各应用发来的事件。5 个内置应用提供网页搜索、阅读、绘画、画廊和个人工作区。WebUI、TUI 和 CLI 通过独立的控制套接字管理运行状态。

## 预览与体验

完成[桌面端 3 步向导](#快速开始)后即可打开**本地对话**（`local-chat`），无需外部聊天平台账号。

- **双房间记忆**　在 `main` 里说自己喜欢茉莉花茶，切到 `lounge` 问问该点什么喝。
- **群聊互动**　点击**新建模拟群聊**，在 Alice 和 Bob 之间切换，先不勾选 **@TA（点名）**，看看它会接话还是保持沉默。
- **思考透视窗**　打开「思考透视（X-Ray）」，查看这一轮唤起了哪些记忆、用了哪些工具。点击记忆标题可查看依据。

[从 `lounge` 的回复追溯到 `main` 里的原话（12 秒 GIF）](docs/assets/demo-overview-zh.gif)。桌面演示使用示例数据和预设回复。

[![本地对话与思考透视窗，秋月在 lounge 想起小林喝茉莉花茶不加糖](docs/assets/preview-local-chat-zh.png)](docs/assets/preview-local-chat-zh.png)

<p align="center">
  <a href="docs/assets/preview-chronicle-zh.png"><img src="docs/assets/preview-chronicle-zh.png" alt="「她的一天」时间轴上的写歌进度和日记" width="49%" /></a>
  <a href="docs/assets/preview-memories-zh.png"><img src="docs/assets/preview-memories-zh.png" alt="在「记忆与人物」中搜索茉莉花茶，找到相关印象和经历" width="49%" /></a>
</p>

## 认识秋月

<table>
  <tr>
    <td align="center" valign="middle" width="230">
      <img src="docs/assets/qiuyue-mascot.png" alt="秋月 OS 看板娘：秋月" width="195" />
    </td>
    <td valign="middle">
      <p><strong>秋月</strong>是一位活泼的虚拟女歌手，也是项目的看板娘。这套操作系统最初就是为她设计的。</p>
      <p>内核保持人设中立。参考<a href="persona.example.md">英文模板</a>或<a href="persona.example.zh.md">中文模板</a>编辑 <code>persona.md</code>，再用 <code>config.json</code> 中的 <code>identity.name</code> 为自己的数字生命取名。详见<a href="#快速开始">快速开始</a>。</p>
    </td>
  </tr>
</table>

## 快速开始

### 1. 桌面一键包（新手推荐）

前往 **[GitHub Releases](https://github.com/dixiatielu/Qiuyue/releases)** 下载 Windows、macOS 或 Linux 安装包或便携版。两者均内置 Node.js 24，关闭窗口后会常驻系统托盘，并预置 11 个可离线安装的官方应用包。

跟随[首次启动的 3 步向导](docs/desktop.zh.md)为数字生命取名、连接视觉模型，再唤醒它并打开本地对话。向导动态读取内置 Pi 目录的 30+ 家视觉供应商（涵盖 Gemini、OpenAI、Claude、OpenRouter、DeepSeek、Kimi、通义千问、智谱 Z.AI、MiniMax、OpenCode、xAI 等），同时支持本地 Ollama 与自定义 OpenAI 兼容接口。

### 2. Docker Compose（服务器、VPS 或 NAS 全天候运行）

按 [`docker-compose.yml`](docker-compose.yml) 中的说明创建 `./docker-data`（Linux 下属主 UID 为 `1000`，权限为 `0700`），拉取预构建多架构 GHCR 镜像（或本地构建）、初始化并启动：

```bash
docker compose pull
docker compose run --rm qiuyue-daemon init --lang zh --config /data/config.json
docker compose up -d
```

Compose 会自动在容器内监听 WebUI（`--host 0.0.0.0`），同时在宿主机严格仅绑定 `127.0.0.1:8848`，无需手改 `webui.host`。通过 `docker compose logs qiuyue-webui` 获取临时登录令牌（或在 `docker-data/credentials.json` 中预设 `WEBUI_TOKEN`），打开 `http://127.0.0.1:8848` 在**模型与凭据**中配置视觉模型后，执行 `docker compose restart qiuyue-daemon` 即可。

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

   另开终端运行 `npm start -- webui --config config.json`。首次启动时，用终端输出的令牌登录 `http://127.0.0.1:8848`，打开**状态总览 → 本地对话**。如需终端界面，运行 `npm start -- tui --config config.json`。自主生活默认关闭。

> 已经在使用秋月 OS？请参阅[升级既有安装](docs/apps.zh.md#upgrading-an-installation)和[停机迁移](docs/apps.zh.md#offline-migration)。

## 文档

- [桌面客户端指南](docs/desktop.zh.md) — 安装包、便携版、托盘常驻、代理与升级。
- [运维与使用指南](docs/usage.zh.md) — 模型、凭据、记忆、备份、TUI 与 WebUI。
- [应用与账号](docs/apps.zh.md) — 应用包、权限、App SDK v3 与迁移。
- [外部线上生活](docs/online-life.zh.md) — RSS、YouTube、B 站、小红书、音乐、语音合成与网页工具。
- [开源社交评测基准（Benchmark）](docs/benchmark.zh.md) — 评测模型如何参与群聊、处理记忆。
- [路线图（Roadmap）](ROADMAP.md) · [更新日志（Changelog）](CHANGELOG.md) · [安全策略（Security）](SECURITY.md) — 项目规划、版本记录与安全边界。
- [贡献指南](CONTRIBUTING.md) · [GitHub 社区讨论（Discussions）](https://github.com/dixiatielu/Qiuyue/discussions) — Issue、PR、角色与编年史展示及问答，欢迎使用中文或英文。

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

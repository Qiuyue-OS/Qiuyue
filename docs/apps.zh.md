# 应用与账号（Apps）

[返回 README](../README.zh.md) · [English](apps.md)

**应用层（用户态 / User Space）**负责将秋月 OS 中的唯一统一 Agent 连接到外部世界与各类能力，同时保持核心内核严格平台中立（[ADR-0001](adr/0001-one-agent-across-group-environments.md)、[ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md)、[ADR-0033](adr/0033-move-all-chat-apps-to-packages.md)、[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)、[术语表](../GLOSSARY.md)）。

秋月 OS 将运行时职责划分为清晰的三层边界：

1. **数字生命内核（`src/` 核心运行时）：** 提供平台中立的统一身份、长期记忆、连续感知、单一注意力调度、内核任务监控、工作上下文、动作账本、配额、会话策略与生命快照 v2 备份/恢复，不包含任何聊天或外部平台逻辑。
2. **预装系统单例应用（`src/apps/`，5 个）：** `drawing`、`gallery`、`web-reader`、`web-search` 与 `workspace`——随 OS 预装、平台中立且可热重载的系统单例应用。
3. **已安装应用包（`packages/` → `apps/`）：** 官方聊天应用包（`local-chat`、`discord`、`telegram`、`qq-bot`）、生活与媒体应用包（`bilibili`、`xiaohongshu`、`rss`、`youtube`、`music`、`voice-tts`）、受控桥接应用包（`mcp-bridge`），以及安装到 `appsDirectory` 的任意自定义 App SDK v3 应用包。

`src/apps/<appId>/` 中的预装系统应用与 `apps/<appId>/`（由 `appsDirectory` 配置）中由运营者安装的应用包遵循**完全相同的 App SDK v3 契约**，无任何特权区分：

- **应用（App）：** 由静态清单（`app.json`，`apiVersion: 3`）、可选静态接口目录（`catalog.json`）与可执行 `AppDefinition` 入口（外部应用为 `index.mjs`）组成的用户态自包含平台或能力包。
- **应用实例（App Instance）：** 某个应用的一份具名配置与运行实体（例如 `qq_main`、`telegram_main`、`discord_main`、`bili_main`、`bili_alt` 或 `drawing`）。多实例应用可同时运行多个独立账号或端点，拥有各自独立的工具命名空间与 `data/apps/<instanceId>/` 数据目录；单例应用只有一个键名等于应用 ID 的实例。
- **平台账号（Platform Account）：** 由声明了 `traits.account` 的应用实例承载的外部平台身份。同一个 `${platform}:${accountId}` 只能由一个已启用的实例使用，即使这些实例来自不同应用。停用的备用实例可以保留相同的 `accountId`。规范会话与人物标识均独立于具体应用实现。

运行时行为差异全部通过静态 `traits`（`multiInstance`、`reload`、`essential`、`account`）声明，而非硬编码运行时分类。

- [内置预装应用](#内置预装应用)
- [可安装应用包（`packages/`）](#可安装应用包packages)
- [静态离线契约与特征声明](#静态离线契约与特征声明)
- [配置、工具命名、权限与凭据](#配置工具命名权限与凭据)
- [使用 App SDK v3 开发应用](#使用-app-sdk-v3-开发应用)
- [命令行、热重载与控制接口](#命令行热重载与控制接口)
- [升级既有安装](#升级既有安装)
- [停机迁移](#停机迁移)
- [管理网页（WebUI）](#管理网页webui)

## 内置预装应用

秋月 OS 内核保持平台中立，`src/apps/` 下预装 **5** 个可热重载的系统单例应用（[ADR-0033](adr/0033-move-all-chat-apps-to-packages.md)、[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)）：

| 应用 ID | 分类 | 多实例 | 重载方式 | 默认启用 | 默认凭据 | 简介 |
| --- | --- | --- | --- | --- | --- | --- |
| `drawing` | `creative` | 否 | `hot` | 否 | `MODEL_API_KEY` | 基于 OpenAI 兼容接口的异步文生图与参考图编辑（`imagen`） |
| `gallery` | `creative` | 否 | `hot` | 是 | — | 持久化作品库（`search_drawings`、`view_drawing`、`update_drawing`）、语义/关键词检索与 `drawing:<uuid>` 媒体解析 |
| `web-reader` | `utility` | 否 | `hot` | 是 | — | 带 SSRF 防护的公开网页正文 Markdown 提取（`read_webpage`），支持 `offset` 分页与正文配图提取 |
| `web-search` | `utility` | 否 | `hot` | 否 | 按所选后端默认（如 `DEEPSEEK_API_KEY`、`TAVILY_API_KEY`、`BOCHA_API_KEY`、`BRAVE_API_KEY`） | 多后端公开联网检索（`search_web`），支持 DeepSeek、自建 SearXNG、Tavily、博查与 Brave Search |
| `workspace` | `workspace` | 否 | `hot` | 是 | — | 隔离个人工作区（`workspace_list`、`workspace_read`、`workspace_write`、`workspace_delete`），存放 Markdown/文本/JSON/CSV 笔记、草稿与跨日追求资料，并暴露只读 WebUI `files` 视图 |

- **`drawing`**（`defaultEnabled: false`）：提供 `imagen` 异步文生图（`/images/generations`）与参考图编辑/再创作（`/images/edits`，最多 5 张来自作品库或事件的参考图，支持可选 `aspect_ratio`/`size` 与 `transparent_background`）。使用 `tokenEnv`（默认 `MODEL_API_KEY`，可选回退 `settings.apiKeyEnv`）与 `settings`：`baseUrl`、`model`、`timeoutMs`（默认 `300000`）、`dir`（默认 `"data/drawings"`）。完成或失败的任务作为自源 `drawing` 事件进入队列，即使停用作品库工具也会写入作品目录。
- **`gallery`**（`defaultEnabled: true`）：提供 `search_drawings`（只读、复盘可用）、`view_drawing`（只读、复盘可用，通过 `call.attachImageData` 直接附带本地图片字节）与 `update_drawing`（含 `reference: true` 角色/画风参考锚点标记），同时注册 `resolveMedia` / `mediaPreviewUrl` / `imageViewer` 解析永久 `drawing:<uuid>` 引用及带版本校验的运营管理操作（`update`、`delete`）。省略 `apps.gallery.settings.dir` 时，**`gallery` 自动继承 `apps.drawing.settings.dir`**（缺省回退 `data/drawings`）；停用 `drawing` 后仍可正常浏览、检索、查看和复用既有作品。
- **`web-reader`**（`defaultEnabled: true`）：提供只读 `read_webpage`，经 SSRF 防护的 `publicFetch` 与 `@mozilla/readability` + `linkedom` + `turndown` 提取干净 Markdown，每页最多 12,000 个 UTF-16 代码单元（按 `nextOffset` 续读），支持 `offset` 分页、纯文本/JSON 直读及可供 `view_event_image` 查看的去重正文图片 URL。设置项：`timeoutMs`（默认 `15000`）、`maxBytes`（默认 `2000000`）。
- **`web-search`**（`defaultEnabled: false`）：启用后提供只读 `search_web`，支持在 `settings.provider` 中切换 `"deepseek"`（兼容默认）、`"searxng"`（自建 JSON API）、`"tavily"`、`"bocha"` 或 `"brave"`，并提供 `maxResults`（默认 `8`，上限 `20`）、可选 `language`、`timeoutMs`（`15000`）、`maxBytes`（`2000000`）、`requestGapMs`（`1000`）、`requestsPerDay`（`200`）与 `cooldownMs`（`900000`）限流冷却保护。`deepseek` 请求 `settings.searchUrl`（默认 `"https://api.deepseek.com/v1/tools/search"`），`searxng` 请求 `settings.baseUrl`（默认 `"http://127.0.0.1:8080"`，支持本机/内网地址且不跟随重定向），`tavily`/`bocha`/`brave` 固定请求官方 HTTPS 接口。凭据按 `tokenEnv` → `settings.searchKeyEnv` → 后端默认值（`DEEPSEEK_API_KEY` / `SEARXNG_API_KEY` / `TAVILY_API_KEY` / `BOCHA_API_KEY` / `BRAVE_API_KEY`）解析；自建 `searxng` 鉴权可选。启用状态下缺少必需凭据时工具仍保持可见并在调用时返回缺省提示，`validate` 会在启用状态下给出警告。
  - 编辑供应商时，内联保存按草稿中的 `tokenEnv`、`settings.searchKeyEnv`、供应商默认名依次确定目标。切换会清空未保存的密钥输入，显式指定的名称会保留。密钥立即单独写入，更换共享密钥会影响所有使用它的模型和应用。SearXNG 匿名访问与 YouTube 公开频道浏览无需密钥，设为核心必需不会改变认证要求。
- **`workspace`**（`defaultEnabled: true`）：提供 `workspace_list`（只读、复盘可用）、`workspace_read`（只读、复盘可用，分页读取 UTF-8 文本并返回 `sourceId`）、`workspace_write`（支持 `overwrite` 与 `append`）与 `workspace_delete`（自动清理空子目录）。所有 `.md`、`.txt`、`.json`、`.csv` 文件严格隔离在 `data/apps/workspace/` 内（禁止符号链接、`..` 与点文件，最大路径深度 4，默认限额 `maxFileBytes: 131072`、`maxFiles: 500`、`maxTotalBytes: 20971520`），并声明只读 WebUI `files` 视图（`manage('view')` 与 `manage('read')`）。

### 规范会话与人物标识

平台标识符一律使用字符串而非 JavaScript 整数。规范会话引用示例：

- `local:default:private:main`
- `discord:1234567890123456789:channel:987654321098765432`
- `telegram:1000000002:private:1000000003`
- `telegram:1000000002:thread:-100123%2F17`
- `qqbot:102030405:group:GRP_OPENID_1`

会话身份包含平台账号而不绑定具体应用实现名。个人发展作用域采用 `conversation:<规范会话引用>`、`person:<platform>:user:<id>` 与 `global`。禁止将已有实例 ID 改绑到其他账号；更换同一平台的接入应用时，保留原数据库、`accountId` 与 `instanceId` 即可延续同一社交关系。

## 可安装应用包（`packages/`）

所有官方聊天平台应用、线上生活/媒体应用与桥接应用均对称存放在 `packages/` 下，全部面向 App SDK v3（`apiVersion: 3`），默认关闭（`defaultEnabled: false`），声明 `multiInstance: true`，仅导入公开 SDK 接口（及 Node 内置模块和包内隔离依赖），可通过 OS 包管理器（`apps install`）或 `npm run app:install` 安装到 `apps/`：

```sh
npm start -- apps packages --config config.json
npm start -- apps install local-chat discord --config config.json
# 同样支持本地目录、.tgz/.tar.gz 压缩包或 Git 地址：
npm start -- apps install ./my-app https://example.com/app.git --dir /path/to/apps
# 安装 packages/ 下官方包的快捷方式：
npm run app:install -- --list
npm run app:install -- <id...> [--dir /path/to/apps]
```

`apps install` 与 `scripts/install-app.mjs` 均会离线静态校验 `app.json` 与 `catalog.json`（永不执行外部代码，[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)），在需要源码构建时检查根目录 `esbuild`，安装 `packages/<id>/` 声明的独立依赖（存在锁文件时使用 `npm ci`），缺失本地接口目录时自动执行 `sync`，安全覆写 `<appsDir>/<id>/`（拒绝符号链接、路径穿越、遮蔽内置 ID 及目录重叠，同时保留 `node_modules/` 与 `.qiuyue-cache/`），声明运行时依赖时执行 `npm install --omit=dev`，并将安装来源与确定性 SHA-256 完整性哈希写入 `<appsDir>/.qiuyue-apps.lock.json`（权限 `0600`）。

### 聊天平台应用

四个聊天平台应用均声明 `category: "chat"`、`multiInstance: true` 及标准消息能力 `provides: ["messaging.sendText", "messaging.sendLink", "messaging.sendMedia", "messaging.sendVoice"]`：

| 应用 ID | 平台与传输方式 | 重载 / 关键 | 账号与默认凭据 | 接口目录与依赖 | 指南 |
| --- | --- | --- | --- | --- | --- |
| `local-chat` | 本地社交对话（CLI 与 WebUI `manage('send')` / `manage('view')`） | `hot` / `false` | `local`（`^[a-zA-Z0-9_-]{1,32}$`），`tokenOptional: true`（无需外部凭据） | 2 个原生操作（`send_message`、`list_messages`，MIT）与只读 WebUI `messages` 视图；无运行时 npm 依赖 | [`packages/local-chat/README.zh.md`](../packages/local-chat/README.zh.md) |
| `discord` | Discord Gateway v10 与 REST API v10（Node 内置 `fetch` / `WebSocket`） | `restart` / `true` | `discord`（`^[1-9][0-9]{16,20}$`），`DISCORD_BOT_TOKEN` | 44 个原生 REST 操作（`packages/discord/catalog.ts`，MIT）；无运行时 npm 依赖 | [`packages/discord/README.zh.md`](../packages/discord/README.zh.md) |
| `telegram` | Telegram Bot API HTTP、multipart 上传与可选长轮询 | `restart` / `true` | `telegram`（`^[1-9][0-9]{0,19}$`），`TELEGRAM_BOT_TOKEN` | `@grammyjs/types` 5.0.0 的全部 187 个 `ApiMethods`（`packages/telegram/catalog.json`，MIT；通过 `npm run sync:telegram` 重新生成）；无运行时 npm 依赖 | [`packages/telegram/README.zh.md`](../packages/telegram/README.zh.md) |
| `qq-bot` | 腾讯官方 QQ 机器人 OpenAPI v2（WebSocket 长连接或 Ed25519 Webhook 回调，兼容第三方 QQ Bot 网关） | `restart` / `true` | `qqbot`（`^[0-9]{5,20}$`），`QQ_BOT_SECRET` | 覆盖 QQ 群聊、单聊 C2C 与频道的 60 个原生 REST 操作（`packages/qq-bot/catalog.ts`，MIT）；无运行时 npm 依赖 | [`packages/qq-bot/README.zh.md`](../packages/qq-bot/README.zh.md) |

- **`local-chat`** 无需外部聊天账号，支持本地私聊和群聊（`local:<accountId>:<private|group>:<roomId>`）。通过 CLI（`apps manage <id> send`）或 WebUI 发送的消息属于普通**社交请求**（[ADR-0003](adr/0003-separate-runtime-control-from-social-requests.md)）。支持 `drawing:<uuid>` 和 `voice:<uuid>` 媒体引用及跨应用能力分享。
- **`discord`：** 启动时通过 `GET /users/@me` 与 Gateway `READY` 双重核验机器人身份。预先声明 16 个高频操作，其余操作通过 `find_tools` 按需加载（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。支持 `files: ["drawing:<uuid>"]` / `voice:<uuid>` multipart 上传及 Discord CDN 图片、音频、视频与 PDF 感知。
- **`telegram`：** 启动时通过 `getMe` 核验身份。每个账号默认预先声明 8 个常用操作，其余已获许可的操作通过 `find_tools` 按需加载（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。将 `model.deferredTools` 设为 `never` 会使每次请求携带所有已获许可的工具定义，可能耗尽输入预算。长轮询在推进已保存 offset 前先持久化每条更新，并与 `getUpdates`、`setWebhook`、`deleteWebhook`、`close`、`logOut` 串行化。下载媒体需启用 `getFile` 权限，含 Bot Token 的下载地址不会离开应用内部。支持本地 `{ "file", "filename", "contentType" }` 上传与 `drawing:<uuid>` 引用。
- **`qq-bot`：** 使用 `accountId`（AppID）与 `tokenEnv`（AppSecret，默认 `QQ_BOT_SECRET`）对接腾讯官方 QQ 机器人开放平台（及兼容 QQ Bot API v2 的网关），支持 OAuth2 `getAppAccessToken` 换票刷新与可选 `authMode: "static"`、WebSocket 长连接（默认）与本地 Ed25519 Webhook 回调（`receive: "webhook"`）、自动被动 `msg_id` 回填与持久化递增 `msg_seq`、富媒体上传（`file_data` / multipart `file_image`）及可选无 shell 的 `silkEncoder` 语音转码。独立使用 `platform: "qqbot"`，可与外部安装的第三方 `platform: "qq"` 应用（如独立仓库 `qiuyue-app-snowluma`）无冲突并存。

在按需加载模式下，Telegram 1.0.2 预先声明 `getChat`、`sendMessage`、`sendPhoto`、`sendSticker`、`sendVoice`、`sendDocument`、`sendVideo`、`setMessageReaction` 中已获许可的操作。已安装官方 1.0.1 时，在管理页选择「一键更新官方应用」，或运行 `npm start -- apps upgrade telegram --config config.json`，随后重启守护进程。只升级内核会保留原有的已安装目录。

### 线上生活与媒体应用

以下六个应用均声明 `multiInstance: true`、`reload: "hot"` 与 `essential: false`（无独立运行时 npm 依赖），通过 `requires` 消费标准 `messaging.*` 能力，并暴露声明式只读 WebUI `views`：

| 应用 ID | 分类 | 依赖能力 / WebUI 视图 | 账号 / 默认凭据 | Bare 操作名（运行时为 `<instanceId>__<op>`） |
| --- | --- | --- | --- | --- |
| `bilibili` | `social` | `messaging.sendLink` · `history`（`cards`） | `bilibili`（可选 `accountId`），`BILIBILI_COOKIE` | `browse`、`following`、`read`、`history`、`keep`、`like`、`share`（如 `bili_main__read`、`bili_alt__like`） |
| `xiaohongshu` | `social` | `messaging.sendLink` · `history`（`cards`） | `xiaohongshu`（可选 `accountId`），`XIAOHONGSHU_TOKEN` | `browse`、`read`、`history`、`keep`、`like`、`share`（如 `xhs_main__read`、`xhs_main__share`） |
| `rss` | `social` | `messaging.sendLink` · `history`（`cards`） | 公开的 RSS、Atom 和 JSON Feed 地址，无需凭据 | `feeds`、`browse`、`read`、`history`、`keep`、`share` |
| `youtube` | `social` | `messaging.sendLink` · `history`（`cards`） | 公开频道 ID 与视频链接，搜索和热评可选配 `YOUTUBE_API_KEY` | `browse`、`read`、`history`、`keep`、`share` |
| `music` | `social` | `messaging.sendLink` · `library`（`cards`） | —（自建网易云接口可选 `MUSIC_API_TOKEN`） | `search`、`read`、`history`、`keep`、`share`（如 `music_main__search`） |
| `voice-tts` | `creative` | `messaging.sendVoice` · `library`（`audio`） | —（`VOICE_TTS_API_KEY`） | `speak`、`library`、`send`（如 `voice_main__speak`） |

运行 `npm run app:install -- rss youtube` 安装这两个应用，也可在桌面端选择对应的离线包。添加 `rss_main` 实例并填写 `settings.feeds`，添加 `yt_main` 实例并填写 `settings.channels`。两者均无需账号，收藏和阅读进度保存在本地。YouTube 视频播放默认关闭。配置示例、工具参数、可选凭据与播放限制见[外部线上生活](online-life.zh.md#rss-与-youtube)。

### 桥接应用

| 应用 ID | 分类 | 传输与治理机制 | 权限 / WebUI 视图 | Bare 操作名（`<instanceId>__<op>`） | 指南 |
| --- | --- | --- | --- | --- | --- |
| `mcp-bridge` | `bridge` | Streamable HTTP JSON-RPC 2.0（SSE/会话、SSRF 与重定向防护）或无 Shell `stdio` 子进程；`reload: "hot"`、`essential: false`、内核 `ctx.quota('mcp_requests')`、ADR-0008 动作账本 | `permissions: { history: "none" }` · `tools`（`list`） | `list_tools`、`call_tool`、`list_resources`、`read_resource` | [`packages/mcp-bridge/README.zh.md`](../packages/mcp-bridge/README.zh.md) |

### 仅构建产物不安装（`npm run build:apps`）

如需仅打包到 `output/apps/<id>/` 而不复制到 `apps/`：

```sh
# 构建全部 11 个自包含应用包，桌面端也会预置这些包供离线安装
npm run build:apps
# 按 ID 显式构建指定包：
npm run build:apps -- local-chat discord telegram qq-bot mcp-bridge
```

`packages/build.mjs` 会校验 `app.json`（`apiVersion: 3`）与 `catalog.json`（源码中没有该 JSON 文件的包由 `catalog.ts` 生成），使用 esbuild 打包为 Node 24 ESM，并在存在 `LICENSE` 文件时一并复制；显式指定自带 `build.mjs` 的包时会自动委托执行。手动复制到既有目录且避免嵌套时，请使用 `mkdir -p apps/<id> && cp -R output/apps/<id>/. apps/<id>/`（若产物 `package.json` 声明了 `dependencies`，再执行 `npm --prefix apps/<id> install --omit=dev`）。

发布前，先构建内核和全部官方应用，再执行 `npm run check:app-upgrades`（会在临时目录中自动构建最近可达的 `v*` 发布标签作为基线；也可用 `--base-ref <ref>` 指定基线，或用 `node scripts/check-app-upgrades.mjs /path/to/previous/output/apps` 直接传入预构建目录）。该检查在临时目录安装旧版，比较所有随包文件（含共用代码），显式拒绝浅克隆或自比较空跑，并验证新版版本号、离线升级与锁文件完整性。有变化的官方应用包需要更高的版本号才能出现在桌面端更新列表中。

## 静态离线契约与特征声明

`apps/<appId>/` 下的每个外部应用目录包含：

1. `app.json`（**必需**，`apiVersion: 3`）—— 静态元数据、`traits`、`defaults` 与 `configSchema`。
2. `catalog.json`（可选，也可通过 `catalogFile` 指定包内相对路径）—— 静态操作列表、`frequent` 列表与来源信息。
3. `index.mjs`（或 ES 模块 `index.js`）—— 可执行入口，**仅由常驻进程加载**。

内置应用导出完全一致的清单与目录结构，使 `AppRegistry`、离线 `validate` 与独立 `webui` 进程共用同一套代码路径而无需内置特判。遵循 [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)，**`validate` 与 `webui` 只读取静态 JSON 清单和目录，永不 import 或执行外部应用代码**，且 `webui` 永不写入生命数据库。

### `app.json`（`apiVersion: 3`）

```json
{
  "id": "discord",
  "apiVersion": 3,
  "name": "Discord",
  "version": "1.0.0",
  "description": "Connect a Discord Bot via Gateway v10 and REST API v10.",
  "category": "chat",
  "apiVersionLabel": "discord-rest-v10",
  "contextVersion": "1",
  "catalogFile": "catalog.json",
  "defaultEnabled": false,
  "traits": {
    "multiInstance": true,
    "reload": "restart",
    "essential": true,
    "account": {
      "platform": "discord",
      "accountIdPattern": "^[1-9][0-9]{16,20}$",
      "required": true,
      "defaultTokenEnv": "DISCORD_BOT_TOKEN"
    }
  },
  "defaults": {
    "apiBaseUrl": "https://discord.com/api/v10",
    "gatewayUrl": "wss://gateway.discord.gg/?v=10&encoding=json",
    "intents": 65025,
    "allowGuildIds": [],
    "maxFileBytes": 25000000
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "apiBaseUrl": { "type": "string", "minLength": 1, "title": "API Base URL" },
      "gatewayUrl": { "type": "string", "minLength": 1, "title": "Gateway URL" },
      "intents": { "type": "integer", "minimum": 0, "maximum": 131071, "title": "Gateway Intents" },
      "allowGuildIds": { "type": "array", "items": { "type": "string", "pattern": "^\\d{1,20}$" }, "title": "Allowed Guild IDs" },
      "maxFileBytes": { "type": "integer", "minimum": 1, "title": "Max File Bytes" }
    }
  }
}
```

`app.json` 校验规则：

- `id` 必须与目录名一致，匹配 `/^[a-z][a-z0-9-]{0,63}$/` 且不能为 `all`；外部应用不得遮蔽内置应用 ID。
- `apiVersion` 必须为 `3`。
- `category` 取值为 8 种 OS 分类之一：`"chat"`、`"social"`、`"creative"`、`"utility"`、`"embodiment"`、`"sense"`、`"workspace"` 或 `"bridge"`。
- `catalogFile` 若设置，必须是应用目录内的安全相对路径（禁止 `..`、前导 `/`、反斜杠或符号链接）。
- `provides` / `requires` 声明可选能力 ID，须匹配 `/^[a-z][a-zA-Z0-9._-]{0,63}$/`（如 `"messaging.sendLink"`、`"messaging.sendVoice"`）。
- `permissions` 声明可选的最小权限边界，声明后由宿主在运行时强制执行：
  - `network?: string[]`：限制 `ctx.http.fetch` / `ctx.http.fetchImage` 允许访问的目标主机（精确域名、`"*.domain.com"` 或 `"loopback"`）。
  - `history?: "none" | "self"`：`"none"` 禁用 `ctx.history.*`；`"self"` 允许实例作用域内的只读历史查询。
  - `peerCapabilities?: string[]`：限制可通过 `call.apps.invokeCapability` 调用的对端能力 ID。
  - `credentials?: string[]`：限制 `ctx.credential(name)` 可读取的凭据变量名（实例自身的 `ctx.tokenEnv` 始终放行）。
  - 省略 `permissions` 时保持向后兼容的非限制行为。
- `views` 声明可选的静态只读 WebUI 视图（`{ id, title, titleZh?, description?, descriptionZh?, layout: "list" | "grid" | "audio" | "cards", manageCommand, mediaCommand?, detail? }`），通过 `GET /api/apps/:instanceId/view/:viewId` 渲染而永不在 `webui` 中执行应用代码（[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)）。音频视图可额外声明只读 `mediaCommand`（仅允许 `view*` / `read*`），为携带 `mediaId` 的条目返回 `{ path, kind: "audio", ext, mimeType? }` 描述；WebUI 通过 `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` 在 `data/apps/<instanceId>/` 内完成路径边界、符号链接、硬链接与魔数校验后受控流式播放（应用代码无需硬编码 WebUI 路由，也不引入任意文件或 URL 读取）。
- `defaultInstancePrefix` 为 WebUI 添加实例向导提供默认前缀建议（如 `"local"`、`"mcp"`）；`extraOperations` 声明由 `ctx.tool()` 注册的非目录操作名，供 `tools.allow`/`tools.deny` 离线校验。
- `configSchema.properties` 中标注 `"credential": true` 的顶层字符串属性声明凭据**环境变量/键名**（绝不填密钥明文），供凭据自动发现与脱敏使用。
- 加载时以静态 `app.json` 为准：若可执行模块同时声明了清单字段或 `traits`，必须与 `app.json` 一致。

### WebUI 扩展（`contributes`）

在 `app.json` 的可选字段 `contributes` 中声明各应用实例的 WebUI 功能。WebUI 可以离线读取静态声明和已保存的数据。查看实时内容、发送社交消息或执行经确认的管理操作时，WebUI 通过守护进程调用运行中的实例。参见[可运行的清单和处理函数示例](../sdk/app-sdk/README.md#webui-contributions)。

`composer` 接受一个对象，其余字段接受数组。除 `operations` 外，每个数组最多 32 项。每项的 `id` 在同一数组内必须唯一，保持稳定且匹配 `/^[a-z][a-z0-9_-]{0,63}$/`。其中 `operations` 用原始操作名作为 ID，`media` 用 `prefix` 标识规则。模型、设置、导航、总览组件、管理按钮、操作名和作品集合都需提供双语 `title`，例如 `{"en":"Speech synthesis","zh":"语音合成模型"}`。视图沿用字符串 `title` 和可选的 `titleZh`。

| 字段 | WebUI 功能 | 参数 |
| --- | --- | --- |
| [`operations`](app-onboarding.md#action-log) | 在诊断日志中标明工具或行动名称 | `id` 填写不含实例前缀的操作名。与 `management.operations` 合并后最多 512 个不同名称。 |
| [`activities`](app-execution.md#show-a-live-activity) | 展示正在进行的活动类型 | `kind` 和至少一个触发条件（`operation` 或 `job`） |
| [`composer`](app-messages.md#interactive-chat) | 在对话页接收社交消息 | `protocol`、`view`、`bindings`、`groups`、`imageUploads` 和 `xray` |
| [`media`](app-resources.md#media-references) | 解析应用的媒体引用 | `kind` 和 `prefix`。音频还需要 `view`，可选 `offlineIndex`。 |
| [`collections`](app-resources.md#collections) | 在作品页按实例展示持久保存的作品 | `kind` 对应资源任务类型，同一应用内每种类型只属于一个集合 |
| `models` | 在**模型配置**中添加编辑器 | `capability`、`protocol`、`bindings` 和可选的 `fields` |
| `settings` | 在配置页的**应用设置**中展示一组实例字段 | `fields` |
| `views` | 声明只读视图，也可以通过 `manifest.views` 读取 | 与顶层 `views` 格式相同，原有声明仍然有效 |
| `navigation` | 添加直达某一视图的快捷入口 | `view` 指向本应用的视图 ID |
| `widgets` | 在**总览**页预览视图内容 | `view` 指向本应用的视图 ID |
| `actions` | 经操作者确认后，调用当前实例通过 `ctx.manage` 注册的具名处理函数 | 双语确认提示 `confirm`，以及匹配 `/^action_[a-z][a-z0-9_]{0,55}$/` 的 `command`。调用时不传入用户参数。 |

`operations` 给数字生命主动执行的操作命名，`actions` 为操作者添加管理按钮，`composer` 接收社交消息。对于点赞等非消息行动，`ctx.display` 可返回含对象、摘要和媒体的 `activity`。日志使用行动账本记录的结果，离线时可显示已保存的展示内容。只有显式关联的工具调用和行动才合并展示，不凭时间推断。

`list` 视图可通过 `"detail": {"kind":"text","manageCommand":"read"}` 启用[文本阅读器](app-onboarding.md#text-details)。

例如，语音合成应用可以将 `contributes` 设为以下内容。

```json
{
  "models": [{
    "id": "speech",
    "title": { "en": "Speech synthesis", "zh": "语音合成模型" },
    "capability": "speech-synthesis",
    "protocol": "openai-compatible",
    "bindings": { "model": "settings.model", "baseUrl": "settings.baseUrl", "credential": "tokenEnv" },
    "fields": ["voice", "speed"]
  }]
}
```

声明模型的应用需设置 `traits.credential`，采用默认的 `token-first` 优先级，并且不能声明 `traits.account`。模型 ID 和接口地址分别绑定到 `settings` 下**两个不同的字符串字段**，凭据名绑定到实例的 `tokenEnv`。使用 `openai-compatible` 可选择供应商并获取模型列表，使用 `manual` 可手动输入模型 ID。应用通过 `ctx.settings` 和自身凭据调用模型。

`models` 和 `settings` 中的 `fields` 最多列出 64 个 `configSchema.properties` 下的可写非凭据字段名，省略 `settings.` 前缀。模型的附加字段不能重复列出已绑定的两个字段。两个表单都将修改保存到同一份 `apps[instanceId]` 配置。

为管理操作注册同名处理函数，例如 `ctx.manage('action_reindex', async () => { await rebuildIndex() })`。宿主传入 `{}`，忽略返回值。操作失败时抛出异常或返回被拒绝的 Promise。若结果未确认，先检查实例状态再决定是否重试。

### 聊天记录展示

聊天应用在 [`ctx.messages`](app-messages.md) 的 `event` 和 `action` 中返回 [`content`](../sdk/app-sdk/src/chat-presentation.ts)。应用在收发时解析平台格式。WebUI 从本地记录读取结果，守护进程离线时也可以显示正文、引用和卡片。平台新增一种卡片时，只需修改应用里的解析代码。

在 `app.json` 中声明静态身份规则和允许的图片、链接来源。

```json
{
  "chatPresentation": {
    "label": "Example",
    "imageHosts": ["cdn.example.org"],
    "avatars": {
      "user": "https://cdn.example.org/{accountId}/people/{id}",
      "group": "https://cdn.example.org/rooms/{id}"
    },
    "privatePeer": { "nameFields": ["author.name"] },
    "linkHosts": ["posts.example.org"]
  }
}
```

- 当私聊会话 ID 就是对方的用户 ID 时，声明 `privatePeer`。可用 `groupNicknameField` 指定平台昵称字段，从同账号、同实例下此人在群里的消息补全昵称。该字段应独立于群名片。
- `avatars.userField` 和 `avatars.groupField` 从事件载荷读取明确提供的头像地址。模板按应用自己的 ID 体系构造地址。平台没有可靠映射时，省略相应模板。
- `imageHosts` 逐项列出允许的公网 HTTPS 主机。若同时声明 `permissions.network`，实际可用范围取两者交集。WebUI 校验重定向和图片字节，每张图片最多下载 5 MiB，向管理者提供带签名的同源预览路径。原始链接过期时显示占位。
- 若图片地址会失效，可在 `chatPresentation.refreshCommand` 声明只读命令（例如 `read_image_url`）。原地址返回 HTTP 400、401、403、404 或 410 时，WebUI 通过守护进程向同一应用实例传入 `{ eventId, index }`。应用按历史事件核对会话及 `content.attachments` 中下标为 `index` 的图片（从 0 开始），确认后返回 `{ url }`，否则返回 `null`。WebUI 仍校验图片来源和保留状态，只重试一次，不保存新地址。
- 收到的卡片封面沿用聊天图片的 `imageHosts` 规则。点击卡片时，只能打开主机与 `linkHosts` 精确匹配、没有凭据、自定义端口、查询串和片段的 HTTPS 链接。没有可用链接时仍展示卡片内容。

#### 升级聊天记录

升级前请备份数据库，并同步更新聊天应用。应用在 `ctx.messages` 中返回展示内容，清单中删除 `segments`、`attachments` 和 `sentDrawingFields`，保留头像、域名和只读图片刷新命令。旧版字段选择器已不再受支持。

守护进程首次启动应用时，会按实例和账号分批补齐历史记录，保留原文、发送状态和回执。中断后可继续，恢复旧快照后会在下次启动时补齐。停用或无历史读取权限的应用不会执行迁移。WebUI 不执行应用代码。详见[消息迁移](app-messages.md#upgrading-a-chat-app)。

### 声明式特征（`traits`）

| 特征 | 类型 | 默认值 | 运行时语义 |
| --- | --- | --- | --- |
| `multiInstance` | `boolean` | `false` | 为 `true` 时，`config.apps` 可声明任意数量具名实例，且**所有工具强制命名为 `<instanceId>__<op>`**；为 `false` 时，实例键名必须等于应用 ID，工具名不加前缀。 |
| `reload` | `'hot' \| 'restart'` | `'hot'` | `'hot'` 允许通过 `apps reload` 在思考间隙热重载（[ADR-0021](adr/0021-reload-scoped-plugins-between-thoughts.md)）；`'restart'` 标记持有持久连接、长轮询或独占消费流的应用（`qq-bot`、`telegram`、`discord`），拒绝热重载以避免新旧实例争抢事件流。 |
| `essential` | `boolean` | 声明 `account` 且 `reload === 'restart'` 时默认 `true`，否则 `false` | 为 `true` 时，实例启动失败会干净中止常驻进程启动，避免在缺失主社交账号的情况下继续运行并意外重置工作上下文；为 `false` 时，启动错误隔离在该实例内。可在 `config.json` 按实例覆写 `essential`。 |
| `account` | `{ platform, accountIdPattern?, required?, defaultTokenEnv?, tokenOptional?, tokenFormat? }` | `undefined` | 将实例绑定到外部或本地平台身份。`required` 默认 `true`（`bilibili`、`xiaohongshu` 等支持匿名/登录双模的应用设为 `false`）；`tokenOptional: true` 标记无需凭据的本地账号（如 `local-chat`）。`${platform}:${accountId}` 在所有已启用实例中必须唯一。静态校验可通过 `tokenFormat` 要求非空值（`non-empty`）或数字 ID、冒号和 URL 安全令牌（`id-token`）。 |
| `credential` | `{ aliasField?, defaultEnv?, providerField?, providerDefaultEnvs?, precedence?, policy?, missingDiagnostic? }` | `undefined` | 正式声明 WebUI 与校验逻辑如何解析实例凭据键名与启用策略，避免按应用 ID 硬编码：`aliasField` 将顶层 `credential: true` 设置字段关联为 `tokenEnv` 别名；`defaultEnv` 或 `providerField` + `providerDefaultEnvs` 声明默认凭据名；`precedence` 指定 `'token-first'`（默认）、`'settings-first'` 或 `'settings-over-default-token'` 优先级；`policy` 声明 `'optional'`、`'essential'` 或 `'required'` 启用策略。 |

### `catalog.json`

包含多个操作或需要精细权限管理的应用在 `app.json` 旁附带 `catalog.json`：

```json
{
  "source": {
    "name": "Discord REST API",
    "version": "discord-rest-v10",
    "license": "MIT"
  },
  "frequent": ["createMessage", "getChannelMessages", "createReaction"],
  "actions": [
    {
      "name": "createMessage",
      "category": "messages",
      "summary": "Post a message to a guild text or DM channel.",
      "readOnly": false,
      "inputSchema": { "type": "object", "properties": {}, "required": [] }
    }
  ]
}
```

- `source` 记录上游来源信息（`name`、`version`，可选 `license` 与 `url`）。
- `frequent` 列出预先声明的 bare 操作名；其余操作在支持的模型上按需后置到 `find_tools`（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。
- `actions` 声明每个操作的 `name`、`readOnly`、`inputSchema`（`type: "object"`），以及可选 `recordResult`（布尔值，默认 `true`；在 `readOnly` 操作上设为 `false` 可直接返回实时查询结果，不再复制写入独立的 `events` 记录）、`category`、`summary`、`stream`、`invariants`、`returns`、`returnsSchema` 与 `examples`。
- 离线 `validate` 与 WebUI「接口权限」面板均直接读取 `catalog.json`，无需执行应用代码。

### 输入预算与按需加载

`model.deferredTools` 为 `auto` 时，可按优先级向 `find_tools` 传入最多 8 个已获许可的工具名。多个账号提供同名操作时，应使用 `telegram_main__getChatMember` 这样的完整名称。显式拒绝项和目录 `defaultDeny` 等权限规则继续生效。内核按当前对话、完整声明、结果及运行时更新余量估算下一次请求。某个大工具可能仍为 `deferred`，排在后面的小工具仍可加载。下一步只调用标记为 `loaded` 或 `available` 的工具。可以在压缩后单独重试未加载的名称。如果单个声明仍放不下，操作者可精简初始工具集或选用更大的窗口。设为 `in-place-only` 时，不支持增量声明的路由和 `never` 一样会预先声明全部获准工具。

查找结果不会一次带回超长文档。如需查阅，可向 `find_tools` 传入 `{"names":["telegram_main__answerInlineQuery"],"documentationOffset":0}`，按 `documentation.nextOffset` 继续读取，直到返回 null。依次拼接 `documentation.text` 即可还原原始 JSON。单独查文档不会加载工具，省略 `documentationOffset` 才会尝试加载。原有 App SDK v3 目录和 `documentation()` 回调无需修改。旧内核可能一次返回全部文档，也缺少预算检查。请同时升级内核与应用包。

## 配置、工具命名、权限与凭据

`config.json` 中的四个顶层键统一管理所有内置与外部应用：

- `appsDirectory`（默认 `"apps"`）：存放外部 `apps/<appId>/` 应用包的目录，相对 `config.json` 解析。
- `appsDataDirectory`（默认 `"data/apps"`）：各实例持久化文件目录的根路径（`data/apps/<instanceId>/`）。
- `appReloadTimeoutMs`（默认 `120000`，范围 `100`–`900000`）：热重载时等待在途思考、复盘和后台任务排空的最长毫秒数。
- `apps`：将每个 `instanceId` 映射为 `{ app?, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }`（单例应用也可简写为 `true`/`false`）。

同时组合已安装聊天应用、多账号线上生活应用与内置单例应用的完整配置示例（配置中引用到的每个包需先通过 `npm run app:install -- <id>` 安装到 `apps/`）：

```json
{
  "appsDirectory": "apps",
  "appsDataDirectory": "data/apps",
  "appReloadTimeoutMs": 120000,
  "apps": {
    "qqbot_main": {
      "app": "qq-bot",
      "accountId": "102030405",
      "tokenEnv": "QQ_BOT_SECRET",
      "tools": { "allow": "*", "deny": [] },
      "settings": {
        "receive": "websocket",
        "sandbox": false,
        "allowProactive": true
      }
    },
    "telegram_main": {
      "app": "telegram",
      "enabled": false,
      "accountId": "1000000002",
      "tokenEnv": "TELEGRAM_BOT_TOKEN",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "receive": "polling", "maxFileBytes": 50000000 }
    },
    "discord_main": {
      "app": "discord",
      "enabled": false,
      "accountId": "1234567890123456789",
      "tokenEnv": "DISCORD_BOT_TOKEN",
      "tools": { "allow": "*", "deny": ["bulkDeleteMessages", "modifyChannel", "createWebhook"] },
      "settings": { "intents": 65025, "allowGuildIds": [] }
    },
    "bili_main": {
      "app": "bilibili",
      "accountId": "2334455",
      "tokenEnv": "BILIBILI_COOKIE",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "requestsPerDay": 120 }
    },
    "bili_alt": {
      "app": "bilibili",
      "accountId": "9988776",
      "tokenEnv": "BILIBILI_ALT_COOKIE",
      "tools": { "allow": "*", "deny": ["like"] },
      "settings": { "requestsPerDay": 60 }
    },
    "drawing": {
      "app": "drawing",
      "enabled": false,
      "tokenEnv": "MODEL_API_KEY",
      "settings": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "REPLACE_WITH_AN_IMAGE_MODEL",
        "timeoutMs": 300000,
        "dir": "data/drawings"
      }
    },
    "gallery": true,
    "web-reader": {
      "app": "web-reader",
      "enabled": true,
      "settings": { "timeoutMs": 15000, "maxBytes": 2000000 }
    },
    "web-search": {
      "app": "web-search",
      "enabled": false
    },
    "workspace": true
  }
}
```

### 实例键名与严格工具命名

- **多实例应用（`traits.multiInstance: true`）：**
  - 实例键名须匹配 `/^[a-z][a-z0-9_]{0,23}$/`，不得包含 `__`、不得为 `all`，且必须显式填写 `"app": "<appId>"`（拒绝布尔简写）。
  - **所有工具一律命名为 `<instanceId>__<op>`**，不存在单实例省略前缀的特例（因此日后增加第二个账号绝不会重命名第一个账号的工具或使工作上下文失效）。超长或含非标识符字符的原生操作名会确定性回退为 64 字符清洗/SHA-256 名称。
  - 示例：`qq_main__send_group_msg`、`qq_main__search_stickers`、`qq_main__view_face`、`qq_main__share_qzone_post`、`qq_main__read_chat_file`、`telegram_main__sendMessage`、`discord_main__createMessage`、`bili_main__read`、`bili_alt__like`、`xhs_main__share`、`music_main__search`、`voice_main__speak`。
- **单例应用（`traits.multiInstance: false`）：**
  - 实例键名必须等于应用 ID（`/^[a-z][a-z0-9-]{0,63}$/`），支持布尔简写（`"gallery": true`、`"workspace": true`）。声明 `defaultEnabled: true` 的单例（`gallery`、`web-reader`、`workspace`）在未显式停用时自动按默认设置启用；`drawing` 与 `web-search` 声明 `defaultEnabled: false`，需按需开启。
  - 工具名不加前缀：`imagen`、`search_drawings`、`view_drawing`、`update_drawing`、`read_webpage`、`search_web`、`workspace_list`、`workspace_read`、`workspace_write`、`workspace_delete`。

### 操作权限（`tools.allow` 与 `tools.deny`）

每个实例均接受 `tools: { allow, deny }`，填写不带 `<instanceId>__` 前缀的 **bare 操作名**：

- `allow`：`default` 为 `"*"` 或允许的 bare 操作名数组。
- `deny`：拒绝的 bare 操作名数组，`deny` 始终优先于 `allow`。
- 目录中列入 `defaultDeny` 的接口在 `allow: "*"` 下保持禁用。要启用这些接口，请在 WebUI 切换到**仅允许白名单**并逐项勾选。切换模式或批量允许操作都不会自动授权。应用开发者应在 `catalog.json` 和 `ctx.catalog()` 中声明相同的 `defaultDeny`，使离线预览与运行时一致。
- 应用提供 `catalog.json` 时，`loadConfig()` 与 `validate` 会离线拦截未知操作名（同时识别清单 `extraOperations` 中声明的非目录自定义操作）。
- `allow: "*"` 包含删除、管理、付费及连接控制类接口，启动前请按需收窄 `allow` 或加入 `deny`。接口实际是否可用还取决于平台侧账号权限。

### 按实例隔离凭据（`tokenEnv`）

在任意实例上设置 `tokenEnv` 指定 `credentials.json` 或外部环境变量中的凭据键名（须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`）。省略时，绑定账号的应用默认使用 `traits.account.defaultTokenEnv`。同一应用的多个实例（如 `bili_main` 与 `bili_alt`、或两个 Discord 机器人）只需将 `tokenEnv` 指向不同凭据名（如 `DISCORD_MAIN_TOKEN` 与 `DISCORD_ALT_TOKEN`）。切勿将密钥明文写入 `config.json` 或 `app.json`。

应用页显示内联保存实际写入的名称。绘图依次使用顶层 `tokenEnv`、`settings.apiKeyEnv` 和 `MODEL_API_KEY`。清空覆盖后，先核对显示的名称再保存密钥。语音和音乐也优先使用顶层覆盖。MCP 桥接优先读 `settings.apiKeyEnv`，留空才使用顶层名称。B 站和小红书沿用账号默认名时，设置中的自定义名称优先。

## 使用 App SDK v3 开发应用

公共 App SDK v3 契约定义在独立零依赖子包 [`sdk/app-sdk/`](../sdk/app-sdk/)（`@qiuyue-os/app-sdk`）中，并由 [`src/app-sdk.ts`](../src/app-sdk.ts)（`qiuyue-digital-life/app-sdk`）统一重导出。内置应用（`src/apps/*`）、官方应用包（`packages/*`）与外部独立第三方应用共用完全相同的 `defineApp` 与 `AppContext` 接口。

### 最小外部应用示例

创建 `apps/clock/app.json`（参见 [`examples/apps/clock/`](../examples/apps/clock/)）：

```json
{
  "id": "clock",
  "apiVersion": 3,
  "name": "Clock",
  "version": "1.0.0",
  "description": "Read the current local date and time in a configured timezone.",
  "category": "utility",
  "defaultEnabled": false,
  "traits": {
    "multiInstance": false,
    "reload": "hot",
    "essential": false
  },
  "defaults": { "timeZone": "Asia/Shanghai" },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "timeZone": { "type": "string", "title": "Time zone" }
    },
    "required": ["timeZone"]
  }
}
```

以及 `apps/clock/index.mjs`（在仓库外也可直接默认导出普通对象，无需依赖 `qiuyue-digital-life/app-sdk`）：

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    // 在 setup 阶段校验配置；此处抛错会在热重载时保留旧运行实例不受影响。
    const format = new Intl.DateTimeFormat('zh-CN', {
      timeZone: ctx.settings.timeZone,
      dateStyle: 'full',
      timeStyle: 'long',
    });

    ctx.tool({
      name: 'clock_read',
      description: 'Read the current local date and time.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      review: true,
      execute(_args, call) {
        return call.record('reading', { time: format.format(new Date()) });
      },
    });
  },
});
```

随后在 `config.apps` 中启用 `"clock": true`（或 `{ "app": "clock", "enabled": true, "settings": { "timeZone": "Asia/Shanghai" } }`），执行 `apps reload clock`。

`setup(ctx)` 只声明工具、接口目录、生活活动与钩子，**不得产生外部副作用**。请勿在模块顶层或 `setup(ctx)` 内发起网络请求、写文件或启动不受管定时器：热重载准备候选实例时，旧实例仍在运行。连接建立与恢复请放在 `ctx.onStart`，周期任务放在 `ctx.every`，异步受管任务放在 `ctx.background`，资源释放放在 `ctx.onDispose`。应用以受信任本地 Node 代码身份运行并共享常驻进程权限，SDK 不是安全沙箱。

### `AppContext` 参考

| 成员 | 行为 |
| --- | --- |
| `ctx.appId`、`ctx.instanceId` | 应用包 ID 与当前实例在配置中的键名 |
| `ctx.account` | 声明并配置了 `traits.account` 时的 `{ platform, accountId }` |
| `ctx.tokenEnv` | 当前实例按顶层配置、账号默认值及 `traits.credential` 声明解析的凭据名称。参见[凭据、续读与活动摘要](app-execution.md)。 |
| `ctx.settings` | 清单 `defaults` 与 `config.apps[id].settings` 合并并通过 `configSchema` 校验后的设置对象 |
| `ctx.permissions` | 当前实例规范化后的 `{ allow, deny }` 操作权限 |
| `ctx.directory`、`ctx.dataDirectory` | 应用包目录与实例专属持久化目录（`<appsDataDirectory>/<instanceId>`） |
| `ctx.signal` | 实例生命周期 `AbortSignal`，重载或停机时触发中止 |
| `ctx.timeZone`、`ctx.uiLanguage` | 运营者配置的 IANA `timeZone` 与界面语言（`'en'` 或 `'zh'`）。已安装的应用打包时自带一份 SDK，宿主保存在模块状态里的值传不进去，这两项请从这里读取 |
| `ctx.credential(name)` | 按优先级从环境变量或 `credentialsFile` 读取具名凭据；切勿打印或持久化其明文 |
| `ctx.log(level, message)` | 写入带应用标识的运行追踪日志（`'info' \| 'warn' \| 'error'`） |
| `ctx.storage.get(key, fallback?)`、`set(key, value)` | 作用域隔离在 `app:<instanceId>:*` 的 SQLite JSON 状态，跨重载与停用保留（写入需在激活后进行） |
| `ctx.tool(tool)` | 注册自定义工具；`traits.multiInstance` 为 `true` 时，bare `name` 自动加上 `<instanceId>__` 前缀 |
| `ctx.catalog(catalog)` | 注册完整原生操作目录（`version`、`source?`、`actions`、`frequent?`、`staleActions?`、`endsThoughtActions?`、`promptNotes?`、`execute`、`conversation?`、`messageReferences?`） |
| `ctx.capability(name, handler)` | 注册与 `manifest.provides` 对应的声明式跨应用能力处理器（`description?`、`allowed?(permissions)`、`chatTarget?(args)`、`execute(args, call)`，如 `messaging.sendText`、`messaging.sendLink`、`messaging.sendMedia`、`messaging.sendVoice`） |
| `ctx.quota(name, options)` | 获取基于 `ctx.storage`（`__quota:<name>`）的内核托管持久配额句柄，支持滚动 `limit`/`windowMs`、可选 `minGapMs` 与 `cooldownMs`（`check`、`consume`、`cooldown`、`status`） |
| `ctx.activity(activity)` | 注册生活唤醒活动与可选稳定指令 `instructions`（多实例应用中的 bare 工具名会自动补齐实例前缀） |
| `ctx.promptNote(note)` | 实例启用期间向系统提示词追加简短平台/协议说明 |
| `ctx.publish(event)` | 发布环境事件：传入 `origin: 'self' \| 'external'` 生成应用作用域观察（`app:<instanceId>:<kind>`），或在绑定账号的实例上省略 `origin` 发布规范平台事件（`message`、`notice:*`、`request:*` 等） |
| `ctx.history.lastReceivedAt?.()` | 首次建立恢复进度时，可在接收新推送前查询本实例所绑定账号最近一条已保留平台事件的本地接收时间（毫秒）。没有记录时返回 `undefined`。 |
| `ctx.publishBacklog?.(messages)` | 将离线期间的群、频道或话题消息一次性写入，沿用实时事件的键、时间和消息 ID。宿主去重并执行会话策略，普通消息合并为一份聊天记录，提及或回复仍按正常规则处理。 |
| `ctx.observe(events => string[])` | 随新观察事件注入提示行 |
| `ctx.images(event => AppEventImage[])` | 为观察与 `view_event_image` 提供按需加载图片 |
| `ctx.media(event => EventMedia[])` | 为原生多模态感知列出 `voice`、`audio`、`video` 或 `document` 媒体（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)） |
| `ctx.display(projector)` | 通过 `event` / `action` 或 `projectEvent` / `projectAction` 提供[消息展示和行动摘要](app-onboarding.md#action-log)，宿主校验返回的 URL。 |
| `ctx.messages(projector)` | [消息关系、发送回执与来源](app-messages.md)覆盖推送、断线补收、操作结果和历史查询。使用 `ctx.history.latestMessageId?.(room)` 读取字符串 ID，使用 `hasSentMessage(id, room)` 核对当前会话内的发送。 |
| `manifest.management` | [静态管理文案与账号接入](app-onboarding.md)说明如何提供多语言标签、表单说明及发行版审核的初始化流程。 |
| `ctx.recordFormatter(formatter)` | 格式化该平台的规范聊天记录行。时间用 `recordDay(at, context.timeZone)` 与 `recordClock(at, context.timeZone)` 书写，时区参数必填 |
| `ctx.encodeMedia(encoder)` | 将解析后的本地媒体资产（`AppMediaAsset`）编码为平台上传载荷（如 multipart 对象或 `base64://` URI） |
| `ctx.resources`、`call.resources` | [应用资源指南](app-resources.md)介绍按权限读取事件图片、登记异步媒体任务、声明上传字段和订阅指定来源的事件。 |
| `ctx.resolveMedia(resolver)` | 在外发参数中展开应用自有的媒体引用（如 `drawing:<uuid>` 或 `voice:<uuid>`），同时在动作回执中保留简短引用 |
| `ctx.imageViewer`、`ctx.mediaPreviewUrl`、`ctx.emojiNames`、`ctx.actionCaption`、`ctx.manage` | 折叠图片查看器、浏览器预览地址、平台表情名称、聊天记录动作摘要及仅限运营者调用的 `apps manage` 维护钩子（含供静态 `manifest.views` 调用的只读 `manage('view', args)`，返回 `{ items, total }`） |
| `ctx.onStart`、`ctx.every`、`ctx.background`、`ctx.onDispose` | 宿主托管生命周期钩子：激活排空后执行一次 `onStart`、`every(ms, work, label?)` 执行不重叠周期任务、`background(work, label?)` 跟踪带 `AbortSignal` 的异步任务（可在 `apps jobs` 与 `tasks` 中观测）、`onDispose` 按逆序等待清理完成 |

### 工具执行（`AppTool` 与 `AppCall`）

`AppTool` 可声明：

- `readOnly: true`（禁止执行写入动作）与 `review: true`（允许记忆复盘调用该只读工具；工具默认不对复盘开放）。
- 独立的只读查询可同时声明 `readOnly: true` 和 `executionMode: 'parallel'`。会修改阅读进度、缓存、限额或共享历史的工具应保留默认的 `'sequential'`。同批中只要有一个串行工具，整批就按顺序执行。并行请求即使错峰完成，也按调用顺序返回结果。旧版 v3 宿主会忽略这个可选字段，TypeScript 应使用更新后的 SDK 类型声明它。
- 声明并行的调用方只能通过 `call.apps.query` 查询同样声明并行的目标。需要其他目标时请让调用方保持串行。复盘还要求目标允许复盘查阅。在 setup 中保留 `ctx.recordAction` 引用不会给只读工具或复盘授予写权限。生命周期任务仍可正常调用行动接口。
- `defer: true` 与 `documentation()`：将低频工具后置到 `find_tools` 按需加载（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。处于活动状态的 `ctx.activity` 所列出的工具永不后置。
- `experienceKind`：将 `call.record(kind, ...)` 关联到生活唤醒展示的最近实际执行时间。
- 聊天动作动态钩子（仅限非 `readOnly` 工具）：`available(apps)` 按对端实例与权限动态控制可见性、`chatTarget(args, apps)` 返回 `{ instance, type, id }` 用于抢占转向、会话策略与动作归属（经由聊天实例发送的工具应返回 `apps.chatTarget(instanceId, operation, args)`，即该聊天应用自己的解析结果）、`stale: true`（需配合 `chatTarget`）在目标会话收到新点名消息时跳过过期发送、`endsThought: true` 在社交动作成功后结束当轮思考。

行动账本分别记录聊天行为类别和执行结果。应用可通过 `ctx.messages` 明确区分发送、编辑、回应和撤回。没有声明时，原生写操作依据 `staleActions` 或 `endsThoughtActions` 识别。自定义工具依据 `chatTarget` 配合 `stale` 或 `endsThought` 识别。通过消息能力或 `call.apps.perform` 派发时，即使调用方另取了行动名，也可以按实际发送行为识别。分类用于运行时预览条数限制和健康诊断。仅有会话目标也可能是管理操作。

运行时首次打开旧版 v2 数据库时会添加允许为空的 `actions.chat_action` 列，旧记录保持原样。工作上下文可按已安装应用的声明判断旧记录。没有声明时，兼容无前缀的旧 `send` 类型，以及同时有会话和消息 ID 的成功发送回执。上一版 v2 运行时会忽略新增列，也可以写入不带该字段的记录。此字段升级和回退均无需手工转换。

在 `execute(args, call)` 内，`AppCall`（仅在当次调用期间有效）提供：

- `call.signal` 与 `call.reviewing`。
- `call.record(kind, result, options?)`：持久化经历记录（`app:<instanceId>:<kind>`）并返回 `{ sourceId, result }`，供上下文压缩后通过 `read_event` 读取或在 `remember` 中引用。
- 串行只读工具可使用 `call.continuation?.(cursor)` 报告实际进度，末页传 `null`。通过 `call.record` 的 `activity` 选项提供活动类别、标题及首屏标记。公开范围由宿主核验。见[接口示例](app-execution.md)。
- `await call.attachImages(sourceId, urls)`：随 JSON 结果一并下载并附上图片块；每个 URL 必须出现在同次调用 `call.record` 保存的载荷中。宿主强制执行 SSRF 检查、MIME 校验、单图 5 MB、总计 12 MB 及单次最多 `min(limits.maxImages, 20)` 张限制，返回 `{ attached, failed, omitted }`。
- `call.attachImageData(label, { data, mimeType })`：直接向工具结果附加本地二进制图片块，无需将数 MB Base64 序列化进 JSON 文本（供 `gallery` 的 `view_drawing` 使用）。
- `call.action(kind, args, dispatch)`：在发出外部写操作前先写入动作账本，统一执行每小时动作限额与去重，返回 `{ outcome: { id, status, result }, reused }`。
- **跨实例调用与能力协议（`call.apps.*`）**—— 零内置/外部区分地发现并调用对端实例：
  - `call.apps.list(filter?)`（`{ platform?, appId? }`）→ `readonly AppInstanceInfo[]`（`instanceId`、`appId`、`platform?`、`accountId?`）
  - `call.apps.allowed(instanceId, operation)` → `boolean`
  - `call.apps.chatTarget(instanceId, operation, args)` → 对端实例自身操作在这组参数下指向的 `{ instance, type, id }`，无法判断时为 `undefined`。只有聊天应用知道某个 Discord 频道 ID 其实是私信、某个 Telegram `@别名` 对应哪个会话
  - `call.apps.providers(capability)` → `readonly AppCapabilityProviderInfo[]`，返回已启用且在运营者 `tools.allow`/`deny` 下允许提供该能力的对端实例列表
  - `call.apps.capabilityTarget(instanceId, capability, args)` → 对端能力提供者通过 `chatTarget(args)` 解析出的目标会话 `{ instance, type, id }`
  - `call.apps.invokeCapability(instanceId, capability, args, options?)` → 按能力 ID 调用对端实例的 `ctx.capability(...)` 处理器，自动校验调用方 `permissions.peerCapabilities`、在派发前执行 [ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md) `observe-only` 策略检查并记入共享 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) 动作账本（供 `bilibili`、`xiaohongshu`、`rss`、`youtube`、`music` 与 `voice-tts` 向任意放行聊天应用含 `local-chat`、`discord`、`telegram`、`qq-bot` 分享）
  - `call.apps.query(instanceId, operation, args)` → 在运营者权限下调用对端只读查询
  - `call.apps.action(instanceId, operation, args)` → 调用对端写操作并记入动作账本
  - `call.apps.perform(kind, args, run, options?)` → 以稳定 `args` 记录单条组合动作，允许 `run(dispatch, signal)` 先执行查询准备并最多派发一次对端写操作（可选 `{ target?: UserChatTarget }`）。

经 `call.apps.action`、`call.apps.perform` 或 `call.apps.invokeCapability` 派发的写操作，会按目标实例解析出的会话对照 `policies.conversations` 检查：`observe-only` 会话在派发前即被拒绝，动作记为 `failed`，与调用方工具声明的 `chatTarget` 无关（[ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)）。

原生操作的 `conversation()` 对尚未确定类型的目标返回 `{ possibleTypes, id? }`。只要目标可能受只读策略限制，发送就会被拒绝。Telegram 可以先调用 `getChat` 确认账号、群或频道，再发送。手动调用 `getUpdates` 时，正文留在事件中，回执仅含更新编号。

历史查询可通过 `messageReferences(operation, args, item)` 为单条结果或列表中的每一项返回 `{ type, id, messageId }` 数组，包括嵌入的引用。主机按平台账号隔离这些来源。遇到旧版留下的删除标记时，主机会过滤相应条目，单条命中时返回 `null`。淡化、停用或修正记忆都会保留原始消息。

### 保留未知动作结果（ADR-0008）

所有经由 `call.action` 与 `call.apps.*` 发出的外部写操作共享宿主动作账本与 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) 语义：

- 请求派发后的超时、取消、重启或无法识别的传输错误一律记为 **`unknown`**，绝不自动重发；只有确认 `success` 后才能据此更新本地远端状态缓存。
- 聊天发送结果未确认时，目标会话在该次尝试至少五分钟后收到的新消息可以触发相同回复。重放原触发事件、复用动作键或同一请求仍在执行时，继续复用已有记录。其他未确认的写操作在结果明确前仍会拦截相同请求。
- 若请求尚未派发即确定失败（如参数非法、本地文件缺失或本地配额耗尽），抛出 `ActionNotDispatchedError`（或携带 `dispatched = false` 的 `Error`），该次尝试记为 **`failed`**，不会阻塞后续重试。
- 原生平台应用可抛出带结构化响应与 `definitelyFailed(action)` 判断方法的 `NativeApiError`。由于外部应用经 esbuild 独立打包，宿主跨模块域按**结构特征**识别 `isActionNotDispatched` 与 `isNativeApiError` / `definitelyFailed`，任何模糊情形均保守记为 `unknown`。上述六个辅助工具均由 `qiuyue-digital-life/app-sdk` 导出。

### 编写原生聊天平台应用（`ctx.catalog`）

自定义聊天或社交平台应用可采用与 `packages/` 下官方聊天应用包（`qq-bot`、`telegram`、`discord`）完全一致的 `ctx.catalog` + `ctx.publish` + `ctx.onStart` 模式：

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'example-chat',
  apiVersion: 3,
  setup(ctx) {
    const client = createClient({
      token: ctx.credential(ctx.tokenEnv ?? 'EXAMPLE_BOT_TOKEN'),
      baseUrl: ctx.settings.apiBaseUrl,
    });

    ctx.catalog({
      version: 'example-api-v1',
      actions: completeCatalog.actions,
      frequent: ['sendMessage', 'getMessages'],
      staleActions: ['sendMessage'],
      endsThoughtActions: ['sendMessage'],
      conversation: (_op, args) =>
        args.channel_id ? { type: 'channel', id: String(args.channel_id) } : undefined,
      execute: (operation, args, signal) => client.call(operation, args, signal),
    });

    ctx.encodeMedia(asset =>
      asset.path ? { file: asset.path, filename: asset.filename, contentType: asset.mimeType } : undefined,
    );

    ctx.onStart(async () => {
      // 在发布事件前先向平台核验配置的 ctx.account.accountId。
      await client.verifyAccount(ctx.account?.accountId, ctx.signal);
      ctx.background(signal => client.streamEvents(event => ctx.publish(event), signal));
    });

    ctx.onDispose(() => client.close());
  },
});
```

在 `app.json` 中声明 `traits: { multiInstance: true, reload: "restart", essential: true, account: { platform: "example", ... } }` 与 `catalogFile: "catalog.json"`，即可自动获得离线配置校验、`<instanceId>__<op>` 工具命名空间、全局账号唯一性保护与 WebUI 权限面板支持。

### 多模态媒体（ADR-0029）与生活活动

- **`ctx.media(event => EventMedia[])`：** 列出事件中的 `voice`、`audio`、`video` 或 `document` 条目，提供直接返回字节的 `load(maxBytes, signal)` 或返回 `{ url, mimeType, headers?, seconds?, bytes? }` 的 `locate(signal)`（切勿在 `headers` 中携带凭据；会过期的播放地址请在 `locate` 调用时实时解析）。语音消息在 `limits.maxMedia` 上限内随观察自动送达，其余媒体通过 `view_event_media` 在 `limits.maxMediaBytes` 与 `limits.maxMediaSeconds` 限制内按需感知。较长的可定位视频（如 B 站、小红书）由常驻进程 `PATH` 中的 `ffmpeg` 按范围分段剪切，不支持视频的模型会自动收到静帧。
- **`ctx.activity({ activity, tools, instructions?, insertBefore?, currentValue? })`：** 在生活唤醒中提供可选活动，并在所列工具至少有一个可用时将稳定的 `instructions` 注入系统提示词（记忆复盘仅接收复盘可用工具对应的说明）。生效的活动说明参与工作上下文身份计算；若语义变化未体现在工具 Schema 或活动文案上，请递增 `app.json` 中的 `contextVersion`。

## 命令行、热重载与控制接口

```sh
npm start -- validate --config config.json
npm start -- apps packages --config config.json
npm start -- apps install local-chat discord --config config.json
npm start -- apps upgrade all --config config.json
npm start -- apps remove local-chat --config config.json
npm start -- apps list --config config.json
npm start -- apps status --config config.json
npm start -- apps jobs --config config.json
npm start -- apps reload clock --config config.json
npm start -- apps reload all --config config.json
```

- **`validate`**：离线校验配置、所有已启用内置与外部应用（`settings` 与 `configSchema`、`accountIdPattern`、`tools.allow`/`deny` 与 `catalog.json`、`provides`/`requires`、`permissions`、`views`、全局账号唯一性、凭据）、模型与预算，不建立网络连接、不执行外部代码。
- **`apps packages [--dir <目录>]`**：静态列出 `appsDirectory` 中已安装应用包（合并 `.qiuyue-apps.lock.json` 来源记录与 SHA-256 `integrityOk` 校验结果）及 `packages/` 下全部官方可安装包。
- **`apps install <来源...> [--dir <目录>] [--allow-missing-catalog]`**：支持从官方包 ID、本地目录、`.tgz`/`.tar.gz` 压缩包（拦截路径穿越与符号链接）或 Git 地址安装一个或多个应用包，并写入 `.qiuyue-apps.lock.json`（权限 `0600`）。
- **`apps upgrade [ID...|all] [--dir <目录>] [--allow-missing-catalog]`**：按锁文件记录的来源升级指定或全部已安装包（对锁文件之前的官方包自动回退到 `packages/<id>`）。
- **WebUI 官方应用更新**仅更新确认框中列出的随附预编译包。页面会核对已安装包的官方锁文件来源、完整性和新旧版本。若版本已变，请刷新后重新核对。同名第三方包、未记录来源的旧包及同版或更高版本均不会自动重装。确认过来源后可用 CLI 单独安装指定包。 完整性校验失败的包会单独列出并排除，其他包仍可更新。请先保留本地改动，再核对安装来源。
- 更新主程序后，请在应用页确认可更新的应用包，再按提示热重载或重启。旧包仍保留旧代码，包括不提供试听链接的 Voice TTS、未修复大文件标识的本地对话，以及使用旧时区说明的聊天记录。源码安装可运行 `npm run app:install -- voice-tts local-chat discord telegram`，只列出要升级的官方包。
- B 站、小红书和 YouTube 从 1.0.0 或 1.0.1 升到 1.0.2。B 站的 Cookie 和小红书服务的认证令牌是可选项，标为核心必需也可无密钥启动。需要登录的操作仍需相应授权。
- **`apps remove <ID> [--dir <目录>] [--force]`**：删除 `<appsDir>/<ID>/` 下的包代码并更新锁文件（若 `config.json` 中仍有任何实例——含已停用实例——引用该应用，未传 `--force` 时会拒绝卸载，因为启动时会解析所有已配置应用）；绝不删除 `data/apps/<instanceId>/` 或 SQLite 历史。
- **`apps list`**：列出所有已配置、运行中、已停用或异常的实例，包含来源（`builtin`/`external`）、版本、分类、`reload` 模式、`restartRequired`、`essential`、绑定账号、待生效修改与错误信息。
- **`apps status`**：完整管理器快照，包含实例状态、已发现应用包、注册表诊断、待重启实例与 `lastReload`。
- **`apps jobs`**：查看各应用运行中与定时调度的后台任务（`background` / `every`），含执行次数、失败次数、起止时间与最近错误。
- **`apps reload [instanceId|all]`**：在思考间隙热重载指定 `reload: "hot"` 实例（或全部可热重载实例），失败时以非零退出码返回；若目标是 `reload: "restart"` 实例则返回 `status: "restart_required"` 而不中断连接；`apps reload all` 会重载全部可热重载实例，并在 `skippedRestartRequired` 中列出有改动的需重启实例。
- 其他控制套接字子命令（`apps prompts`、`apps notes`、`apps manage <instanceId> <command> [json]`）供 WebUI 提示词预览、声明式只读视图（`view`）、本地对话发送（`send`）及内置运营维护操作（如作品库带版本校验的 `update` / `delete`、工作区 `read`）使用。

### 热重载生命周期

对于 `traits.reload: "hot"` 的应用：

1. **快照与预检：** 外部应用先复制到 `<appDir>/.qiuyue-cache/<uuid>/` 隔离快照（排除 `node_modules`、`.git` 与 `.qiuyue-cache`），刷新相对模块引用与已删文件。在旧版本继续运行的同时校验设置、清单兼容性、权限、账号唯一性与工具重名；任何错误直接中止预检，不惊动常驻进程。
2. **思考边界排空：** 暂停派发新的思考、转向与记忆复盘，同时聊天感知照常接收并落库事件；在 `appReloadTimeoutMs` 内等待在途思考、复盘、后台任务与后台压缩完成。
3. **原子切换与凭据刷新：** 启动候选实例，原子替换绑定并吊销旧工具引用，新实例从 `credentialsFile` / 环境变量重新读取最新凭据。排空超时或启动失败时干净回滚并恢复原实例。
4. **工作上下文延续：** 工具声明、生效活动指令与 `contextVersion` 未变时延续现有工作上下文；任一变化则开启新工作上下文，同时完整保留长期记忆、事件、跨日追求与未完成承诺。
5. **仍需重启常驻进程的情形：** `traits.reload: "restart"` 类应用（`qq-bot`、`telegram`、`discord`）、核心配置（人格、系统提示词、模型、数据库路径、`appsDirectory`、`appsDataDirectory`）、内置源码重编译，或外部应用 `node_modules` 依赖更新。

<a id="upgrading-an-installation"></a>

## 升级既有安装

已经使用 `apps` 的配置无需迁移，但应用的存放位置有两处变化，启动新构建前需要先处理。`loadConfig()` 遇到既非内置、也未安装的应用实例会直接停止（实例已禁用也一样），报错中会给出下面的命令。

**聊天应用改为应用包（且 SnowLuma 已剥离为独立第三方应用）。** `discord`、`telegram` 与 `qq-bot` 位于 `packages/` 下，通过 `npm run app:install -- <id>` 安装；`snowluma` 不再包含于主仓库中（[ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md)），仍需使用 SnowLuma 的用户请先按独立第三方 `qiuyue-app-snowluma` 仓库的 README 完成目录同步与构建（`npm install && npm run sync && npm run build`），再通过 `apps install /path/to/qiuyue-app-snowluma/dist` 安装其构建产物；接入腾讯官方 QQ 机器人则使用 `npm run app:install -- qq-bot`：

```sh
npm ci
npm run app:install -- discord telegram qq-bot   # 按实际使用选择官方聊天应用；应用目录不是 apps/ 时加 --dir <appsDirectory>
npm run build
npm start -- validate --config config.json
```

会话与人物标识、动作类型以及 Telegram、Discord 的游标均保持不变。原有 SnowLuma 用户安装独立的 `qiuyue-app-snowluma` 包即可完整保留 `platform: "qq"` 历史记录，也可与官方 `qq-bot`（`platform: "qqbot"`）无冲突并行运行。

**`searxng` 并入 `web-search`。** `apps/searxng/` 移除后，`"app": "searxng"` 的实例将无法加载。请改用内置单例，并删除旧目录：

```json
"web-search": { "tokenEnv": "SEARXNG_API_KEY", "settings": { "provider": "searxng", "baseUrl": "http://127.0.0.1:8080" } }
```

`provider` 可取 `"searxng"`、`"tavily"`、`"bocha"` 或 `"brave"`；其余设置项名称不变，只有凭据名从 `settings.apiKeyEnv` 改到 `tokenEnv`。`search_web` 同一时间只由一个提供方应答，因此若原先在用 DeepSeek 搜索，它会被替换。

<a id="offline-migration"></a>

## 停机迁移

秋月 OS 已退役早期将聊天通道与扩展拆分为「平台适配器（`adapters`）」「插件（`plugins` / `extensions`）」以及顶层 `web`/`drawing`/`snowluma` 段的旧结构，全面统一为应用层模型（[ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md)）。`loadConfig()` 严格拒绝旧版顶层键（`adapters`、`plugins`、`extensions`、`web`、`drawing`、`snowluma`），并提示执行 `apps migrate --config <path>`。常驻进程不保留任何旧版配置兼容分支。

> [!NOTE]
> 数据库仍处于 SQLite `user_version` 1 的旧安装，必须先执行 `npm run dev -- identities migrate --config config.json`，再运行 `apps migrate`。

### 升级步骤

先停止常驻进程与管理网页（包括可能自动拉起它们的 systemd 用户服务），然后按顺序执行：

```sh
npm ci
# 先将旧配置实际用到的官方聊天平台应用安装到 apps/（自定义目录可加 --dir <appsDirectory>）：
npm run app:install -- discord telegram
# 如旧配置包含 SnowLuma，请先在独立 qiuyue-app-snowluma 仓库内执行 `npm install && npm run sync && npm run build`，再安装其 dist/：
# npm run dev -- apps install /path/to/qiuyue-app-snowluma/dist
npm run dev -- apps migrate --dry-run --config config.json   # 预览转换结果并离线校验，不写盘
npm run dev -- apps migrate --config config.json             # 生成私有备份并执行原子迁移
npm run build
# 如还使用了线上生活/媒体应用，一并更新：
# npm run app:install -- bilibili xiaohongshu rss youtube music voice-tts
npm start -- validate --config config.json
```

`npm run app:install` 只需传入实际使用的应用 ID。若迁移保留了原 `"plugins"` 目录作为 `appsDirectory`，请附加 `--dir plugins`（或将已安装目录移至 `apps/` 并把 `appsDirectory` 改为 `"apps"`）。原 `plugins/searxng/` 可直接移除——SearXNG/Tavily/Bocha/Brave 搜索后端已整合进内置 `src/apps/web-search/`。完成后重新启动常驻进程与管理网页。

### 安全保障

`apps migrate` 与 `identities migrate` 遵循同样的切换保护规范：

1. **进程与锁检查：** 若 SQLite `daemon` 租约仍由运行中进程持有，或存在 `<database>.identities.lock` 则拒绝执行；迁移期间获取排他锁文件 `<database>.apps-migrate.lock`。
2. **`0600` 私有备份与完整性校验：** 先写出 `<config>.pre-apps-migration.<timestamp>.bak` 与含 WAL 数据的 SQLite 备份 `<database>.pre-apps-migration.<timestamp>.bak`（基于 `node:sqlite` `backup()`），执行 `PRAGMA integrity_check` 通过后才开始修改。
3. **原子校验与提交：** 在单个 `BEGIN EXCLUSIVE` 事务内更新 SQLite，复核 `PRAGMA integrity_check`、`PRAGMA foreign_key_check` 与 `user_version === 2`，并通过 `loadConfig()` 完整校验候选配置后，才提交数据库事务并原子替换 `config.json`。
4. **幂等且无损：** 对已迁移安装重复运行会直接返回 `{ "migrated": false }` 且不重复生成备份。历史表（`events`、`memories`、`sources`、`actions`、`person_links`、`tombstones`）及 `adapter:<platform>:<accountId>:*` 游标保持原样（`user_version` 仍为 `2`）；旧 `working_context` 归档为历史 `context_records` 并在下次启动时干净重建。

### 精确转换对照表

| 旧版配置或数据 | 迁移目标 |
| --- | --- |
| `adapters[]`（`driver: "snowluma"`）或顶层 `snowluma` | `apps[id]`（`app: "snowluma"`）；`url`/`groups`/`maxStreamBytes` 移入 `settings`；`<id>-qq-stickers`、`<id>-qq-faces`、`<id>-qzone-share` 合并进 `settings.features`；`<id>-snowluma-tools` 映射为 `enabled` |
| `adapters[]`（`driver: "telegram"`） | `apps[id]`（`app: "telegram"`）；`url`/`receive`/`maxFileBytes` 移入 `settings`；`adapter-<id>` 映射为 `enabled` |
| `plugins.discord` + `extensions.settings.discord` | `apps[settings.instance ?? "discord_main"]`（`app: "discord"`）；`accountId` 与 `tokenEnv` 提升至实例顶层；`denyTools` 转为 `tools.deny` |
| `plugins.<id>` + `extensions.settings.<id>` | 多实例外部应用映射为规范实例名（`bili_main`、`xhs_main`、`music_main`、`voice_main` 或 `<app>_main`）；单例保持应用 ID（启用状态的旧版 `plugins.searxng` 折叠进内置 `apps["web-search"]`：未另行指定时凭据名保持 `SEARXNG_API_KEY`，`denyTools: ["search"]` 转为 `tools.deny: ["search_web"]`；已禁用的则丢弃并给出警告，`web-search` 保持原样） |
| 顶层 `drawing` + `plugins.drawing` / `plugins.gallery` | `apps.drawing` 与 `apps.gallery`（`drawing.apiKeyEnv` 提升为 `apps.drawing.tokenEnv`） |
| 顶层 `web` + `plugins["web-reader"]` / `plugins["web-search"]` | `apps["web-reader"]` 与 `apps["web-search"]`（`web.searchKeyEnv` 提升为 `apps["web-search"].tokenEnv`） |
| `extensions.directory` / `dataDirectory` / `reloadTimeoutMs` | `appsDirectory`、`appsDataDirectory`、`appReloadTimeoutMs`（保留 `"plugins"` / `"data/plugins"` 并给出迁移提示，使现有文件在手动搬移前继续可用） |
| SQLite `settings` 键 `plugin:<oldId>:*` | 迁移为 `app:<instanceId>:*`（原有 `adapter:<platform>:<accountId>:*` 游标保持不变） |

### 将自定义外部插件从 SDK v2 升级至 SDK v3

- 将 `plugin.json` 替换为声明 `"apiVersion": 3`、可选 `"category"` 与 `"traits"` 的 `app.json`；若暴露受权限管理的操作，补充 `catalog.json`。
- 将类型/SDK 导入从 `qiuyue-digital-life/plugin-sdk` 改为 `qiuyue-digital-life/app-sdk`，并用 `defineApp(...)` 包裹导出。
- 将 `call.adapters.*` 替换为 `call.apps.*`，将 `ctx.adapter(...)` 替换为 `ctx.catalog(...)` + `ctx.publish(...)` + `ctx.onStart(...)`。
- 通过 `ctx.tokenEnv`（按需回退设置或默认值）读取实例凭据，不再硬编码单一环境变量名。
- 若自定义 `systemPromptFile` 中手写了旧版无前缀或 `bili_*`/`xhs_*` 工具名，请手动更新为 `<instanceId>__<op>`；迁移工具不会改写自定义代码或提示词文本。

### 回滚方法

停止全部进程，另行留存已迁移文件，移开迁移后数据库旁的 `-wal` 与 `-shm` 伴生文件，将终端打印的 `config.json` 与 SQLite 备份连同旧版程序与外部包一并恢复。切勿只恢复 `config.json` 而保留迁移后的数据库。

## 管理网页（WebUI）

独立于主进程的管理界面（`npm start -- webui --config config.json`）在顶栏的**应用**中提供「快捷打开」「应用与账号」和「应用市场」。

- **离线访问**遵守 [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)。WebUI 通过 `GET /api/apps` 和 `GET /api/apps/:appId/catalog` 读取静态声明。守护进程停止时，操作者仍可查看已保存的行动摘要和 `GET /api/collections/:instanceId/:collectionId` 提供的作品集合。WebUI 不加载外部应用的 `index.mjs`。
- **在线访问**通过 `GET /api/apps/:instanceId/view/:viewId` 和 `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` 查看已声明的内容。`POST /api/apps/:instanceId/composer` 接收社交消息，`POST /api/apps/:instanceId/actions/:actionId` 执行经操作者确认的管理命令，`POST /api/apps/reload` 重载应用。原有本地对话接口仍然只服务于本地对话。设备配对与 Mini Chat 依然限定在[主账号的私聊](adr/0037-limited-life-access.md)。
- **快捷打开**列出可直接打开的运行中应用。选择默认的本地对话即可进入**对话**。
- 在**模型与凭据 → 模型配置**中设置**画图模型**或**语音合成模型**。原有配置可以直接使用。使用语音合成时，请将已安装的 `voice-tts` 应用包升级到 1.1.0 或更高版本，并选择已配置的实例。每日请求上限可在配置页的**应用设置**中调整。保存后重载对应应用或重启守护进程即可生效。
- 获取外部应用的模型列表前，请显式保存接口地址和凭据名（`tokenEnv` 或已配置的别名）。仅凭应用包默认值无法授权 WebUI 使用凭据。也可以直接输入模型 ID。
- **应用市场**列出系统应用、已安装的应用包和可安装的官方应用。可按分类浏览、搜索名称、添加实例或安装外部应用包。
- 在**应用与账号**列表中查看运行状态、账号、待生效修改和错误。可按聊天、线上生活、创作、工具、工作区、具身、感知和桥接筛选，也可搜索名称或账号。打开**配置**查看声明的能力、权限和自动生成的表单。支持热重载的应用可以单独或一起重载。
- **应用视图**支持搜索和刷新。声明了静态 `views` 的运行中实例可展示 `list`、`cards`、`grid` 或 `audio` 视图。
- 在**对话 → 新建本地群聊**中输入群名，点击**创建群聊**。有多个本地账号时可以先选择账号。群聊会直接在当前页面打开，在输入框上方切换发言人或勾选「@TA（点名）」。建群只保存房间信息，发送第一条消息后才开始交流。若已安装旧版，请先更新并重载 `local-chat` 至 1.1.0 或更高版本。点击本地私聊标题可临时修改自己的昵称。切换会话时各自保留草稿。发送结果未确认时先核对记录再决定是否重发。
- **「+ 添加实例」向导：** 选择任意多实例应用（`local-chat`、`qq-bot`、`telegram`、`discord`、`bilibili`、`xiaohongshu`、`rss`、`youtube`、`music`、`voice-tts`、`mcp-bridge` 或自定义外部应用），填写实例 ID、可选 `accountId` 与 `tokenEnv`，并根据 `app.json` 的 `configSchema` 动态填写设置。
  - RSS、YouTube 等对象数组可以逐条编辑。高级 JSON 必须是有效的对象数组；点击字段旁的恢复默认（`↺`）会立即清除该字段的无效草稿与错误标记，不影响其他字段。清空列表请填写 `[]`，草稿无效时无法提交。
- **跨平台统一「接口权限」面板：** 本地对话、QQ、Telegram、Discord、B 站、小红书、音乐与歌词、自定义语音合成、MCP Bridge 及任意带 `catalog.json` 的应用共用同一套权限面板，支持按分类、只读属性、关键词筛选及批量允许/禁用。
- **凭据自动聚合：** 「模型与凭据」页自动从所有已配置实例的 `tokenEnv`、`traits.account.defaultTokenEnv` 及 `credential: true` Schema 字段收集凭据引用，无需针对特定平台硬编码。

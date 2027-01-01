# 应用与账号（Apps）

[返回 README](../README.zh.md) · [English](apps.md)

**应用层（用户态 / User Space）**负责将秋月 OS 中的唯一统一 Agent 连接到外部世界与各类能力，同时保持核心内核严格平台中立（[ADR-0001](adr/0001-one-agent-across-group-environments.md)、[ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md)、[ADR-0033](adr/0033-move-all-chat-apps-to-packages.md)、[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)、[术语表](../GLOSSARY.md)）。

秋月 OS 将运行时职责划分为清晰的三层边界：

1. **数字生命内核（`src/` 核心运行时）：** 提供平台中立的统一身份、长期记忆、连续感知、单一注意力调度、内核任务监控、工作上下文、动作账本、配额、会话策略与生命快照 v2 备份/恢复，不包含任何聊天或外部平台逻辑。
2. **预装系统单例应用（`src/apps/`，5 个）：** `drawing`、`gallery`、`web-reader`、`web-search` 与 `workspace`——随 OS 预装、平台中立且可热重载的系统单例应用。
3. **已安装应用包（`packages/` → `apps/`）：** 官方聊天应用包（`local-chat`、`discord`、`telegram`、`qq-bot`）、生活与媒体应用包（`bilibili`、`xiaohongshu`、`rss`、`youtube`、`music`、`voice-tts`）、受控桥接应用包（`mcp-bridge`），以及安装到 `appsDirectory` 的任意自定义 App SDK v3 应用包。

`src/apps/<appId>/` 中的预装系统应用与 `apps/<appId>/`（由 `appsDirectory` 配置）中由运营者安装的应用包遵循**完全相同的 App SDK v3 契约**，无任何特权区分：

- **应用（App）：** 由静态清单（`app.json`，`apiVersion: 3`）、可选静态接口目录（`catalog.json`）与可执行 `AppDefinition` 入口（外部应用为 `index.mjs`）组成的用户态自包含平台或能力包。
- **应用实例（App Instance）：** 某个应用的一份具名配置与运行实体（例如 `qqbot_main`、`telegram_main`、`discord_main`、`bili_main`、`bili_alt` 或 `drawing`）。多实例应用可同时运行多个独立账号或端点，拥有各自独立的工具命名空间与 `data/apps/<instanceId>/` 数据目录；单例应用只有一个键名等于应用 ID 的实例。
- **平台账号（Platform Account）：** 由声明了 `traits.account` 的应用实例承载的外部平台身份。同一个 `${platform}:${accountId}` 只能由一个已启用的实例使用，即使这些实例来自不同应用。停用的备用实例可以保留相同的 `accountId`。规范会话与人物标识均独立于具体应用实现。

运行时行为差异全部通过静态 `traits`（`multiInstance`、`reload`、`essential`、`account`）声明，而非硬编码运行时分类。

- [内置预装应用](#内置预装应用)
- [可安装应用包（`packages/`）](#可安装应用包packages)
- [静态离线契约与特征声明](#静态离线契约与特征声明)
- [配置、工具命名、权限与凭据](#配置工具命名权限与凭据)
- [使用 App SDK v3 开发应用](#使用-app-sdk-v3-开发应用)
- [命令行、热重载与控制接口](#命令行热重载与控制接口)
- [升级既有安装](#升级既有安装)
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
- **`web-reader`**（`defaultEnabled: true`）：提供只读工具 `read_webpage`。
  - 只读取公网页面（经带 SSRF 防护的 `publicFetch`），用 `@mozilla/readability`、`linkedom` 和 `turndown` 提取 Markdown。JSON 和其他文本类型按文本返回。
  - 结果包含 `url`、`title`、`byline?`、`siteName?`、`excerpt?`、`text`、`images`、`totalChars`、`offset`、`truncated` 和 `nextOffset`。`images` 是正文里最多 50 个不重复的公网图片地址，可用 `view_event_image` 打开。
  - 每页最多 12,000 个 UTF-16 代码单元。从 0 开始，把返回的 `nextOffset` 作为 `offset` 传入，直到它为 `null`。为避免截断字符，某一页可能提前一个单元结束。每次调用都会重新抓取页面，位置对应当前内容。
  - 设置项：`timeoutMs`（默认 `15000`）、`maxBytes`（默认 `2000000`）。
- **`web-search`**（`defaultEnabled: false`）：启用后提供只读工具 `search_web`，由 `settings.provider` 选择搜索服务。
  - `deepseek`（默认）：经 `publicFetch` 请求 `settings.searchUrl`（默认 `"https://api.deepseek.com/v1/tools/search"`）。查询词最长 128 个字符，结果带站点名和发布日期。
  - `searxng`：请求自建 SearXNG 的 JSON API `<baseUrl>/search?format=json`（`baseUrl` 默认 `"http://127.0.0.1:8080"`）。允许本机和内网地址，不跟随重定向。工具还可以指定分类、时间范围和页码。凭据可选，以 Bearer 令牌发送。
  - `tavily`、`bocha`、`brave`：请求各自固定的官方 HTTPS 接口，可以指定时间范围。Tavily 另支持 `news` 分类，Brave 会把 `language` 换成它自己的语言代码。
  - 后几种服务的查询词最长 256 个字符。
  - 其他设置：`maxResults`（默认 `8`，上限 `20`）、`language`（用于 SearXNG 和 Brave）、`timeoutMs`（`15000`）、`maxBytes`（`2000000`）、`requestGapMs`（`1000`）、`requestsPerDay`（`200`，按 UTC 日计）和 `cooldownMs`（`900000`，收到 HTTP 403、412 或 429 后生效）。每次搜索都会保存一条 `search` 经历记录。
  - 凭据依次取 `tokenEnv`、`settings.searchKeyEnv` 和所选服务的默认名（`DEEPSEEK_API_KEY`、`SEARXNG_API_KEY`、`TAVILY_API_KEY`、`BOCHA_API_KEY` 或 `BRAVE_API_KEY`）。缺少必需的密钥时工具仍然可见，调用时报告缺少凭据，`validate` 也会给出警告。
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

`apps install` 与 `scripts/install-app.mjs` 均会离线静态校验 `app.json` 与 `catalog.json`（永不执行外部代码，[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)），在需要源码构建时检查根目录 `esbuild`，安装 `packages/<id>/` 声明的独立依赖（存在锁文件时使用 `npm ci`），缺失本地接口目录时自动执行 `sync`，安全覆写 `<appsDir>/<id>/`（拒绝符号链接、路径穿越、遮蔽内置 ID 及目录重叠，同时保留 `node_modules/` 与 `.qiuyue-cache/`），声明运行时依赖时执行 `npm install --omit=dev --ignore-scripts`，并将安装来源与确定性 SHA-256 完整性哈希写入 `<appsDir>/.qiuyue-apps.lock.json`（权限 `0600`）。自己开发的应用包见[打包与分发](#打包与分发)。

### 聊天平台应用

四个聊天平台应用均声明 `category: "chat"`、`multiInstance: true` 及标准消息能力 `provides: ["messaging.sendText", "messaging.sendLink", "messaging.sendMedia", "messaging.sendVoice"]`：

| 应用 ID | 平台与传输方式 | 重载 / 关键 | 账号与默认凭据 | 接口目录与依赖 | 指南 |
| --- | --- | --- | --- | --- | --- |
| `local-chat` | 本地社交对话（CLI 与 WebUI `manage('send')` / `manage('view')`） | `hot` / `false` | `local`（`^[a-zA-Z0-9_-]{1,32}$`），`tokenOptional: true`（无需外部凭据） | 2 个原生操作（`send_message`、`list_messages`，MIT）与只读 WebUI `messages` 视图；无运行时 npm 依赖 | [`packages/local-chat/README.zh.md`](../packages/local-chat/README.zh.md) |
| `discord` | Discord Gateway v10 与 REST API v10（Node 内置 `fetch` / `WebSocket`） | `restart` / `true` | `discord`（`^[1-9][0-9]{16,20}$`），`DISCORD_BOT_TOKEN` | 44 个原生 REST 操作（`packages/discord/catalog.ts`，MIT）；无运行时 npm 依赖 | [`packages/discord/README.zh.md`](../packages/discord/README.zh.md) |
| `telegram` | Telegram Bot API HTTP、multipart 上传与可选长轮询 | `restart` / `true` | `telegram`（`^[1-9][0-9]{0,19}$`），`TELEGRAM_BOT_TOKEN` | `@grammyjs/types` 5.0.0 的全部 187 个 `ApiMethods`（`packages/telegram/catalog.json`，MIT；通过 `npm run sync:telegram` 重新生成）；无运行时 npm 依赖 | [`packages/telegram/README.zh.md`](../packages/telegram/README.zh.md) |
| `qq-bot` | 腾讯官方 QQ 机器人 OpenAPI v2（WebSocket 长连接或 Ed25519 Webhook 回调，兼容第三方 QQ Bot 网关） | `restart` / `true` | `qqbot`（`^[0-9]{5,20}$`），`QQ_BOT_SECRET` | 覆盖 QQ 群聊、单聊 C2C 与频道的 60 个原生 REST 操作（`packages/qq-bot/catalog.ts`，MIT）；无运行时 npm 依赖 | [`packages/qq-bot/README.zh.md`](../packages/qq-bot/README.zh.md) |

各应用的安装配置、设置项和行为见「指南」列链接的 README。

### 线上生活与媒体应用

以下六个应用均声明 `multiInstance: true`、`reload: "hot"` 与 `essential: false`（无独立运行时 npm 依赖），通过 `requires` 消费标准 `messaging.*` 能力，并暴露声明式只读 WebUI `views`：

| 应用 ID | 分类 | 依赖能力 / WebUI 视图 | 账号 / 默认凭据 | Bare 操作名（运行时为 `<instanceId>__<op>`） | 指南 |
| --- | --- | --- | --- | --- | --- |
| `bilibili` | `social` | `messaging.sendLink` · `history`（`cards`） | `bilibili`（可选 `accountId`），`BILIBILI_COOKIE` | `browse`、`following`、`read`、`history`、`keep`、`like`、`share`（如 `bili_main__read`、`bili_alt__like`） | [B 站](online-life.zh.md#b-站bilibili) |
| `xiaohongshu` | `social` | `messaging.sendLink` · `history`（`cards`） | `xiaohongshu`（可选 `accountId`），`XIAOHONGSHU_TOKEN` | `browse`、`read`、`history`、`keep`、`like`、`share`（如 `xhs_main__read`、`xhs_main__share`） | [小红书](online-life.zh.md#小红书xiaohongshu) |
| `rss` | `social` | `messaging.sendLink` · `history`（`cards`） | 公开的 RSS、Atom 和 JSON Feed 地址，无需凭据 | `feeds`、`browse`、`read`、`history`、`keep`、`share` | [RSS 与 YouTube](online-life.zh.md#rss-与-youtube) |
| `youtube` | `social` | `messaging.sendLink` · `history`（`cards`） | 公开频道 ID 与视频链接，搜索和热评可选配 `YOUTUBE_API_KEY` | `browse`、`read`、`history`、`keep`、`share` | [RSS 与 YouTube](online-life.zh.md#rss-与-youtube) |
| `music` | `social` | `messaging.sendLink` · `library`（`cards`） | —（自建网易云接口可选 `MUSIC_API_TOKEN`） | `search`、`read`、`history`、`keep`、`share`（如 `music_main__search`） | [音乐与歌词](online-life.zh.md#音乐与歌词music) |
| `voice-tts` | `creative` | `messaging.sendVoice` · `library`（`audio`） | —（`VOICE_TTS_API_KEY`） | `speak`、`library`、`send`（如 `voice_main__speak`） | [语音合成](online-life.zh.md#自定义语音合成与语音库voice-tts) |

B 站的 Cookie 和小红书服务的认证令牌不是启动必需项，标为核心必需的实例没有它们也能启动。需要登录的操作仍然要有授权。

运行 `npm run app:install -- rss youtube` 安装这两个应用，也可在桌面端选择对应的离线包。添加 `rss_main` 实例并填写 `settings.feeds`，添加 `yt_main` 实例并填写 `settings.channels`。两者均无需账号，收藏和阅读进度保存在本地。YouTube 视频播放默认关闭。链接的指南里有可用的配置示例、工具参数、可选凭据与播放限制。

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

`packages/build.mjs` 会校验 `app.json`（`apiVersion: 3`）与 `catalog.json`（源码中没有该 JSON 文件的包由 `catalog.ts` 生成），使用 esbuild 打包为 Node 24 ESM，并在存在 `LICENSE` 文件时一并复制；显式指定自带 `build.mjs` 的包时会自动委托执行。手动复制到既有目录且避免嵌套时，请使用 `mkdir -p apps/<id> && cp -R output/apps/<id>/. apps/<id>/`（若产物 `package.json` 声明了 `dependencies`，再执行 `npm --prefix apps/<id> install --omit=dev`）。手动复制的包没有安装记录，「更新官方应用」不会为它提供更新。`apps upgrade` 也会跳过它。用 `apps install <id>` 从 `packages/<id>` 安装并记下来源。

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
- `permissions` 声明可选的最小权限边界，宿主据此限制 `ctx` 和 `call` 提供的能力：
  - `network?: string[]`：限制 `ctx.http.fetch` / `ctx.http.fetchImage` 允许访问的目标主机（精确域名、`"*.domain.com"` 或 `"loopback"`）。无论列表怎么写，这两个方法都只访问公网地址。
  - `history?: "none" | "self"`：`"none"` 禁用 `ctx.history.*`；`"self"` 允许实例作用域内的只读历史查询。
  - `peerCapabilities?: string[]`：限制可通过 `call.apps.invokeCapability` 调用的对端能力 ID。
  - `credentials?: string[]`：限制 `ctx.credential(name)` 可读取的凭据变量名（实例自身的 `ctx.tokenEnv` 始终放行）。
  - 没有声明的边界不作限制。
- `views` 声明可选的静态只读 WebUI 视图（`{ id, title, titleZh?, description?, descriptionZh?, layout: "list" | "grid" | "audio" | "cards", manageCommand, mediaCommand?, detail? }`），通过 `GET /api/apps/:instanceId/view/:viewId` 渲染而永不在 `webui` 中执行应用代码（[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)）。音频视图可额外声明只读 `mediaCommand`（仅允许 `view*` / `read*`），为携带 `mediaId` 的条目返回 `{ path, kind: "audio", ext, mimeType? }` 描述；WebUI 通过 `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` 在 `data/apps/<instanceId>/` 内完成路径边界、符号链接、硬链接与魔数校验后受控流式播放（应用代码无需硬编码 WebUI 路由，也不引入任意文件或 URL 读取）。
- `defaultInstancePrefix` 为 WebUI 添加实例向导提供默认前缀建议（如 `"local"`、`"mcp"`）；`extraOperations` 声明由 `ctx.tool()` 注册的非目录操作名，供 `tools.allow`/`tools.deny` 离线校验。
- `configSchema.properties` 中标注 `"credential": true` 的顶层字符串属性声明凭据**环境变量/键名**（绝不填密钥明文），供凭据自动发现与脱敏使用。
- 加载时以静态 `app.json` 为准：若可执行模块同时声明了清单字段或 `traits`，必须与 `app.json` 一致。

#### `configSchema` 支持的关键字

`configSchema` 是 JSON Schema 的一个子集，顶层为 `type: "object"`。宿主只检查下列关键字，其余一律忽略，包括 `$ref` 和 `patternProperties`。

| 适用对象 | 关键字 |
| --- | --- |
| 任意值 | `type`（单个名称或数组）、`const`、`enum` |
| 字符串 | `minLength`、`maxLength`、`pattern`、`format` |
| 数字 | `minimum`、`maximum`、`exclusiveMinimum`、`exclusiveMaximum`、`multipleOf` |
| 数组 | `items`、`minItems`、`maxItems`、`uniqueItems` |
| 对象 | `properties`、`required`、`additionalProperties`、`minProperties`、`maxProperties` |
| 组合条件 | `allOf`、`anyOf`、`oneOf`、`not`、`if` / `then` / `else` |

`format` 可取 `http-url` 和 `ws-url`（不允许凭据、查询串和片段）、`http-url-with-query` 和 `ws-url-with-query`（允许查询串），以及用于顶层设置的 `profile-directory`（相对 `config.json` 所在目录解析的路径）。设置表单还会读取 `title`、`description` 和 `enumLabels`。`credential` 和 `allowEmptyWhenDisabled` 见[声明凭据](app-execution.md#declare-a-credential)。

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
| `views` | 声明只读视图，也可以通过 `manifest.views` 读取 | 与顶层 `views` 格式相同 |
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

`chatPresentation` 只接受 `label`、`imageHosts`、`linkHosts`、`refreshCommand`、`avatars` 和 `privatePeer`，出现其他键时应用无法被识别。

宿主把应用在 `ctx.messages` 中返回的展示内容随每条事件和发送一起保存，因此读取历史时不运行应用代码。没有展示内容的记录显示自身文本。详见[消息映射](app-messages.md)。

### 声明式特征（`traits`）

| 特征 | 类型 | 默认值 | 运行时语义 |
| --- | --- | --- | --- |
| `multiInstance` | `boolean` | `false` | 为 `true` 时，`config.apps` 可声明任意数量具名实例，且**所有工具强制命名为 `<instanceId>__<op>`**；为 `false` 时，实例键名必须等于应用 ID，工具名不加前缀。 |
| `reload` | `'hot' \| 'restart'` | `'hot'` | `'hot'` 允许通过 `apps reload` 在思考间隙热重载（[ADR-0021](adr/0021-reload-scoped-plugins-between-thoughts.md)）；`'restart'` 标记持有持久连接、长轮询或独占消费流的应用（`qq-bot`、`telegram`、`discord`），拒绝热重载以避免新旧实例争抢事件流。 |
| `essential` | `boolean` | 声明 `account` 且 `reload === 'restart'` 时默认 `true`，否则 `false` | 为 `true` 时，实例启动失败会干净中止常驻进程启动，避免在缺失主社交账号的情况下继续运行并意外重置工作上下文；为 `false` 时，启动错误隔离在该实例内。可在 `config.json` 按实例覆写 `essential`。 |
| `account` | `{ platform, accountIdPattern?, required?, defaultTokenEnv?, tokenOptional?, tokenFormat? }` | `undefined` | 将实例绑定到外部或本地平台身份。`required` 默认 `true`（`bilibili`、`xiaohongshu` 等支持匿名/登录双模的应用设为 `false`）；`tokenOptional: true` 标记无需凭据的本地账号（如 `local-chat`）。`${platform}:${accountId}` 在所有已启用实例中必须唯一。静态校验可通过 `tokenFormat` 要求非空值（`non-empty`）或数字 ID、冒号和 URL 安全令牌（`id-token`）。 |
| `credential` | `{ aliasField?, defaultEnv?, providerField?, providerDefaultEnvs?, precedence?, policy?, missingDiagnostic? }` | `undefined` | 正式声明 WebUI 与校验逻辑如何解析实例凭据键名与启用策略，避免按应用 ID 硬编码：`aliasField` 将顶层 `credential: true` 设置字段关联为 `tokenEnv` 别名；`defaultEnv` 或 `providerField` + `providerDefaultEnvs` 声明默认凭据名；`precedence` 指定 `'token-first'`（默认）或 `'settings-first'` 优先级；`policy` 声明 `'optional'`、`'essential'` 或 `'required'` 启用策略。 |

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

查找结果不会一次带回超长文档。如需查阅，可向 `find_tools` 传入 `{"names":["telegram_main__answerInlineQuery"],"documentationOffset":0}`，按 `documentation.nextOffset` 继续读取，直到返回 null。依次拼接 `documentation.text` 即可还原原始 JSON。单独查文档不会加载工具，省略 `documentationOffset` 才会尝试加载。

## 配置、工具命名、权限与凭据

`config.json` 中的四个顶层键统一管理所有内置与外部应用（其他配置项见[配置参考](configuration.zh.md#apps)）：

- `appsDirectory`（默认 `"apps"`）：存放外部 `apps/<appId>/` 应用包的目录，相对 `config.json` 解析。
- `appsDataDirectory`（默认 `"data/apps"`）：各实例持久化文件目录的根路径（`data/apps/<instanceId>/`）。
- `appReloadTimeoutMs`（默认 `120000`，范围 `100`–`900000`）：热重载时等待在途思考、复盘和后台任务排空的最长毫秒数。
- `apps`：将每个 `instanceId` 映射为 `{ app?, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }`（单例应用也可简写为 `true`/`false`）。

下面的示例组合了已安装的聊天应用、线上生活与媒体应用和内置单例应用。引用到的每个包需先用 `npm run app:install -- <id>` 安装。只要有条目指向既非内置、也未安装的应用，配置就无法加载，即使该实例已停用。示例中的 `accountId` 都是占位值。B 站的 `accountId` 可以省略；如果填写，必须是 Cookie 所属账号的 UID，否则点赞和收藏会被拒绝。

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
    "music_main": {
      "app": "music",
      "enabled": false,
      "settings": { "country": "CN", "maxResults": 8 }
    },
    "voice_main": {
      "app": "voice-tts",
      "enabled": false,
      "tokenEnv": "VOICE_TTS_API_KEY",
      "settings": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o-mini-tts",
        "voice": "alloy"
      }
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
  - 示例：`qqbot_main__sendGroupMessage`、`qqbot_main__uploadGroupMedia`、`telegram_main__sendMessage`、`discord_main__createMessage`、`bili_main__read`、`bili_alt__like`、`xhs_main__share`、`music_main__search`、`voice_main__speak`。
- **单例应用（`traits.multiInstance: false`）：**
  - 实例键名必须等于应用 ID（`/^[a-z][a-z0-9-]{0,63}$/`），支持布尔简写（`"gallery": true`、`"workspace": true`）。声明 `defaultEnabled: true` 的单例（`gallery`、`web-reader`、`workspace`）在未显式停用时自动按默认设置启用；`drawing` 与 `web-search` 声明 `defaultEnabled: false`，需按需开启。
  - 工具名不加前缀：`imagen`、`search_drawings`、`view_drawing`、`update_drawing`、`read_webpage`、`search_web`、`workspace_list`、`workspace_read`、`workspace_write`、`workspace_delete`。

### 操作权限（`tools.allow` 与 `tools.deny`）

每个实例均接受 `tools: { allow, deny }`，填写不带 `<instanceId>__` 前缀的 **bare 操作名**：

- `allow`：`"*"`（默认）或允许的 bare 操作名数组。
- `deny`：拒绝的 bare 操作名数组，`deny` 始终优先于 `allow`。
- 目录中列入 `defaultDeny` 的接口在 `allow: "*"` 下保持禁用。要启用这些接口，请在 WebUI 切换到**仅允许白名单**并逐项勾选。切换模式或批量允许操作都不会自动授权。应用开发者应在 `catalog.json` 和 `ctx.catalog()` 中声明相同的 `defaultDeny`，使离线预览与运行时一致。
- 应用提供 `catalog.json` 时，`loadConfig()` 与 `validate` 会离线拦截未知操作名（同时识别清单 `extraOperations` 中声明的非目录自定义操作）。
- `allow: "*"` 包含删除、管理、付费及连接控制类接口，启动前请按需收窄 `allow` 或加入 `deny`。接口实际是否可用还取决于平台侧账号权限。

### 按实例隔离凭据（`tokenEnv`）

在任意实例上用 `tokenEnv` 指定它在 `credentials.json` 或环境变量中的凭据名（须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`）。省略时使用应用的默认名。同一应用的两个实例（如 `bili_main` 与 `bili_alt`）各指向不同的凭据名。切勿把密钥明文写入 `config.json` 或 `app.json`。

应用也可以在自己的某个设置项里接收凭据名，解析顺序见[声明凭据](app-execution.md#declare-a-credential)。官方应用包中，`mcp-bridge` 优先使用 `settings.apiKeyEnv`，其次才是 `tokenEnv`；`bilibili`（`settings.cookieEnv`）和 `xiaohongshu`（`settings.tokenEnv`）在 `tokenEnv` 留空或等于账号默认名时使用设置项。

WebUI 的实例表单会显示将要写入的凭据名。点「保存密钥」会立即写入，与实例设置分开保存。更换共享密钥会影响所有使用它的模型和应用，表单会要求确认。

## 使用 App SDK v3 开发应用

公共 App SDK v3 契约定义在 [`sdk/app-sdk/`](../sdk/app-sdk/)，以 `@qiuyue-os/app-sdk` 发布，没有运行时依赖。内置应用（`src/apps/*`）、官方应用包（`packages/*`）与第三方应用使用同一套 `AppDefinition` 和 `AppContext` 接口。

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
      "timeZone": {
        "type": "string",
        "title": "Time zone",
        "description": "IANA time zone identifier such as Asia/Shanghai or Europe/London."
      }
    },
    "required": ["timeZone"]
  }
}
```

以及 `apps/clock/index.mjs`：

```js
/** @type {import('@qiuyue-os/app-sdk').AppDefinition} */
export default {
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    // 在 setup 阶段校验配置；此处抛错会在热重载时保留旧运行实例不受影响。
    const format = new Intl.DateTimeFormat('en-US', {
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
};
```

入口直接默认导出一个普通对象，不导入任何东西，JSDoc 那一行只是让编辑器识别类型。如果要调用 `defineApp` 等 SDK 辅助函数，请从 `@qiuyue-os/app-sdk` 导入，并把它写进应用 `package.json` 的 `dependencies`（版本见 [SDK 版本](../sdk/app-sdk/README.md#versions)）。不要导入 `qiuyue-digital-life/app-sdk`：守护进程运行的是 `.qiuyue-cache/` 下的应用副本，那里解析不到这个名字。

在 `config.json` 的 `apps` 下启用（`"clock": true`，或 `{ "app": "clock", "enabled": true, "settings": { "timeZone": "Asia/Shanghai" } }`），然后执行 `validate` 和 `apps reload clock`。`validate` 只读 JSON 文件，`index.mjs` 里的错误要到守护进程加载应用时才会出现。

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
| `ctx.http` | 访问公网 HTTP(S) 地址的 `fetch(url, options)` 和 `fetchImage(url, signal?)`。见[网络与历史](#网络与历史)。 |
| `ctx.history` | 只读查询已保留的事件和本实例记录的行动。见[网络与历史](#网络与历史)。 |
| `ctx.semantics` | 宿主的嵌入能力，仅当 `embedding.enabled` 为 `true` 时存在：`model`、`config`（`threshold`、`searchThreshold`）、`embed(texts, signal?)`，以及返回这些事件已算好向量的 `queries(events)` |
| `ctx.recordAction(operation, args, dispatch, options?)` | 记录 `call.action` 之外发出的外部写操作，例如周期任务里的写入。见[后台写入与管理命令](#后台写入与管理命令)。 |
| `ctx.manage(command, handler, { readOnly? })` | 仅运营者可调用的命令，供 `apps manage` 和 WebUI 视图使用。见[后台写入与管理命令](#后台写入与管理命令)。 |
| `ctx.tool(tool)` | 注册自定义工具；`traits.multiInstance` 为 `true` 时，bare `name` 自动加上 `<instanceId>__` 前缀 |
| `ctx.catalog(catalog)` | 注册完整原生操作目录（`version`、`source?`、`actions`、`frequent?`、`staleActions?`、`endsThoughtActions?`、`promptNotes?`、`execute`、`conversation?`、`messageReferences?`） |
| `ctx.capability(name, handler)` | 注册与 `manifest.provides` 对应的声明式跨应用能力处理器（`description?`、`allowed?(permissions)`、`chatTarget?(args)`、`execute(args, call)`，如 `messaging.sendText`、`messaging.sendLink`、`messaging.sendMedia`、`messaging.sendVoice`） |
| `ctx.quota(name, options)` | 获取基于 `ctx.storage`（`__quota:<name>`）的内核托管持久配额句柄，支持滚动 `limit`/`windowMs`、可选 `minGapMs` 与 `cooldownMs`（`check`、`consume`、`cooldown`、`status`） |
| `ctx.activity(activity)` | 注册生活唤醒活动与可选稳定指令 `instructions`（多实例应用中的 bare 工具名会自动补齐实例前缀） |
| `ctx.promptNote(note)` | 实例启用期间向系统提示词追加简短平台/协议说明 |
| `ctx.publish(event)` | 发布环境事件：传入 `origin: 'self' \| 'external'` 生成应用作用域观察（`app:<instanceId>:<kind>`），或在绑定账号的实例上省略 `origin` 发布规范平台事件（`message`、`notice:*`、`request:*` 等） |
| `ctx.publishBacklog(messages)` | 将离线期间的群、频道或话题消息一次性写入，沿用实时事件的键、时间和消息 ID。宿主去重并执行会话策略，普通消息合并为一份聊天记录，提及或回复仍按正常规则处理。 |
| `ctx.observe(events => string[])` | 随新观察事件注入提示行 |
| `ctx.images(event => AppEventImage[])` | 为观察与 `view_event_image` 提供按需加载图片 |
| `ctx.media(event => EventMedia[])` | 为原生多模态感知列出 `voice`、`audio`、`video` 或 `document` 媒体（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)） |
| `ctx.display(projector)` | 通过 `event` / `action` 或 `projectEvent` / `projectAction` 提供[消息展示和行动摘要](app-onboarding.md#action-log)，宿主校验返回的 URL。 |
| `ctx.messages(projector)` | [消息关系、发送回执与来源](app-messages.md)覆盖推送、断线补收、操作结果和历史查询。使用 `ctx.history.latestMessageId(room)` 读取字符串 ID，使用 `hasSentMessage(id, room)` 核对当前会话内的发送。 |
| `manifest.management` | [静态管理文案与账号接入](app-onboarding.md)说明如何提供多语言标签、表单说明及发行版审核的初始化流程。 |
| `ctx.recordFormatter(formatter)` | 格式化该平台的规范聊天记录行。时间用 `recordDay(at, context.timeZone)` 与 `recordClock(at, context.timeZone)` 书写，时区参数必填 |
| `ctx.encodeMedia(encoder)` | 将解析后的本地媒体资产（`AppMediaAsset`）编码为平台上传载荷（如 multipart 对象或 `base64://` URI） |
| `ctx.resources`、`call.resources` | [应用资源指南](app-resources.md)介绍按权限读取事件图片、登记异步媒体任务、声明上传字段和订阅指定来源的事件。 |
| `ctx.resolveMedia(resolver)` | 在外发参数中展开应用自有的媒体引用（如 `drawing:<uuid>` 或 `voice:<uuid>`），同时在动作回执中保留简短引用 |
| `ctx.imageViewer`、`ctx.mediaPreviewUrl`、`ctx.emojiNames`、`ctx.actionCaption` | 可选钩子：折叠图片查看器、浏览器预览地址、平台表情名称、聊天记录动作摘要 |
| `ctx.onStart`、`ctx.every`、`ctx.background`、`ctx.onDispose` | 宿主托管生命周期钩子：激活排空后执行一次 `onStart`、`every(ms, work, label?)` 执行不重叠周期任务、`background(work, label?)` 跟踪带 `AbortSignal` 的异步任务（可在 `apps jobs` 与 `tasks` 中观测）、`onDispose` 按逆序等待清理完成 |

### 网络与历史

`ctx.http.fetch(url, options)` 返回 `{ data, type, url }`。`options` 必须给出 `maxBytes` 和 `timeoutMs`，另可传 `signal`、`headers`、`method`（`GET` 或 `POST`）和 `body`。请求只发往公网 HTTP(S) 地址，本机、内网和保留地址会被拒绝。最多跟随四次重定向（`POST` 不跟随），跳到其他源时丢弃自定义请求头；HTTP 状态码 400 及以上或响应超限时抛出异常。`ctx.http.fetchImage(url, signal?)` 接受 PNG、JPEG、WebP 和 GIF，最大 5 MB。

声明了 `permissions.network` 时，每个地址（包括重定向目标）都必须在列表内。要访问本机或局域网里的服务，请用 Node 自带的 `fetch`：应用是受信任代码，`permissions` 不是沙箱。

例如在 `app.json` 声明 `"permissions": { "network": ["api.example.com"] }` 后：

```js
ctx.tool({
  name: 'headline',
  description: 'Fetch the current headline.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  readOnly: true,
  async execute(_args, call) {
    const response = await ctx.http.fetch('https://api.example.com/headline', {
      maxBytes: 200_000,
      timeoutMs: 10_000,
      signal: call.signal,
    });
    return call.record('headline', JSON.parse(response.data.toString('utf8')));
  },
});
```

| `ctx.history` 方法 | 结果 |
| --- | --- |
| `event(id)` | 一条已保留的事件，或 `undefined` |
| `messageById(conversation, messageId)` | 携带该消息的事件 |
| `latestMessageId(conversation)` | 最新的原生消息 ID（字符串） |
| `hasSentMessage(messageId, conversation?)` | 本实例的账号是否发过这条消息 |
| `lastReceivedAt()` | 本实例及账号最近一条已保留平台事件的本地接收时间（毫秒），没有则为 `undefined`。可在接收实时推送前读取，用来建立恢复进度。 |
| `lastSuccessfulAction(operation)` | 本实例该操作最近一次成功的行动 |
| `actions(filter?)` | 本实例记录的行动，默认从新到旧。可按 `operations`、`status`、`since`、`until`、`limit` 和 `order` 过滤。单实例应用默认只列出与自己工具同名的行动，目录操作的行动要在 `operations` 里点名才会返回。 |
| `subscribeActions(listener)` | 本实例有行动被记录或结束时调用 `listener`，返回取消订阅函数 |

`conversation` 可以是规范会话引用字符串，绑定账号的实例也可以传 `{ type, id }`。操作名用 bare 形式。`permissions.history: "none"` 时所有 `ctx.history` 调用都会抛出异常；`"self"` 时事件和消息查询只返回属于本实例或其账号的内容；两者都没声明时可以读到任意已保留事件。行动查询始终只覆盖本实例。单实例应用的 `lastSuccessfulAction` 和 `subscribeActions` 只认与自己工具或目录操作同名的行动，看不到以其他名称记录的 `ctx.recordAction`。

```js
// 最多五条结果仍未确认的 `post` 写操作
const open = ctx.history.actions({ operations: ['post'], status: 'unknown', limit: 5 });
```

### 后台写入与管理命令

不经过工具调用的外部写操作用 `ctx.recordAction`。它会套用实例的工具权限、`observe-only` 会话策略、每小时动作限额和 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md)，返回 `{ outcome: { id, status, result }, reused }`。`dispatch` 抛出的错误不会让 Promise 被拒绝，而是记为 `failed` 或 `unknown` 状态。`options` 接受 `key`、`signal` 和 `conversation`（规范会话引用）。重复使用同一个 `key` 会直接返回第一次的回执（无论结果如何），不再发送。`key` 在所有应用和实例之间共用，同一个 `key` 用于不同的操作或参数会抛出异常，所以请带上 `ctx.instanceId`。

```js
ctx.every(60 * 60_000, async () => {
  const day = new Date().toISOString().slice(0, 10);
  const { outcome } = await ctx.recordAction(
    'post_digest',
    { day },
    signal => client.postDigest(day, signal),
    { key: `${ctx.instanceId}:digest:${day}` },
  );
  if (outcome.status !== 'success') ctx.log('warn', `digest ${day}: ${outcome.status}`);
});
```

`ctx.manage(command, handler, { readOnly })` 注册只有运营者能执行的命令，入口是 `apps manage <instanceId> <command> [json]` 或 WebUI，永远不会成为模型工具。`command` 须匹配 `/^[a-z][a-z0-9._-]{0,63}$/`，`readOnly` 只对 `view` 和 `read` 默认为 `true`。WebUI 以只读方式执行视图、媒体、文本详情和图片刷新命令，所以用了其他名字的命令（如 `view_saved`）需要声明 `{ readOnly: true }`。视图处理函数返回 `{ items, total }`。单参数形式 `ctx.manage((command, args) => ...)` 接收其余命令，且一律视为非只读。

### 工具执行（`AppTool` 与 `AppCall`）

`AppTool` 可声明：

- `readOnly: true`（禁止执行写入动作）与 `review: true`（允许记忆复盘调用该只读工具；工具默认不对复盘开放）。
- 独立的只读查询可同时声明 `readOnly: true` 和 `executionMode: 'parallel'`。会修改阅读进度、缓存、限额或共享历史的工具应保留默认的 `'sequential'`。同批中只要有一个串行工具，整批就按顺序执行。并行请求即使错峰完成，也按调用顺序返回结果。
- 声明并行的调用方只能通过 `call.apps.query` 查询同样声明并行的目标。需要其他目标时请让调用方保持串行。复盘还要求目标允许复盘查阅。在 setup 中保留 `ctx.recordAction` 引用不会给只读工具或复盘授予写权限。生命周期任务仍可正常调用行动接口。
- `defer: true` 与 `documentation()`：将低频工具后置到 `find_tools` 按需加载（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。处于活动状态的 `ctx.activity` 所列出的工具永不后置。
- `experienceKind`：将 `call.record(kind, ...)` 关联到生活唤醒展示的最近实际执行时间。
- 聊天动作动态钩子（仅限非 `readOnly` 工具）：`available(apps)` 按对端实例与权限动态控制可见性、`chatTarget(args, apps)` 返回 `{ instance, type, id }` 用于抢占转向、会话策略与动作归属（经由聊天实例发送的工具应返回 `apps.chatTarget(instanceId, operation, args)`，即该聊天应用自己的解析结果）、`stale: true`（需配合 `chatTarget`）在目标会话收到新点名消息时跳过过期发送、`endsThought: true` 在社交动作成功后结束当轮思考。

行动账本分别记录聊天行为类别和执行结果。应用可通过 `ctx.messages` 明确区分发送、编辑、回应和撤回。没有这类声明时，宿主根据 `staleActions` 或 `endsThoughtActions` 判断原生写操作是否属于聊天行为，根据 `chatTarget` 配合 `stale` 或 `endsThought` 判断自定义工具。通过消息能力或 `call.apps.perform` 派发时，即使调用方另取了行动名，也可以按实际发送行为识别。分类用于运行时预览条数限制和健康诊断。仅有会话目标也可能是管理操作。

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

历史查询可通过 `messageReferences(operation, args, item)` 为单条结果或列表中的每一项返回 `{ type, id, messageId }` 数组，包括嵌入的引用。主机按平台账号隔离这些来源。淡化、停用或修正记忆都会保留原始消息。

### 保留未知动作结果（ADR-0008）

所有经由 `call.action` 与 `call.apps.*` 发出的外部写操作共享宿主动作账本与 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) 语义：

- 请求派发后的超时、取消、重启或无法识别的传输错误一律记为 **`unknown`**，绝不自动重发；只有确认 `success` 后才能据此更新本地远端状态缓存。
- 聊天发送结果未确认时，目标会话在该次尝试至少五分钟后收到的新消息可以触发相同回复。重放原触发事件、复用动作键或同一请求仍在执行时，继续复用已有记录。其他未确认的写操作在结果明确前仍会拦截相同请求。
- 若请求尚未派发即确定失败（如参数非法、本地文件缺失或本地配额耗尽），抛出 `ActionNotDispatchedError`（或携带 `dispatched = false` 的 `Error`），该次尝试记为 **`failed`**，不会阻塞后续重试。
- 原生平台应用可抛出带结构化响应与 `definitelyFailed(action)` 判断方法的 `NativeApiError`。由于外部应用经 esbuild 独立打包，宿主跨模块域按**结构特征**识别 `isActionNotDispatched` 与 `isNativeApiError` / `definitelyFailed`，任何模糊情形均保守记为 `unknown`。六个辅助工具 `ActionNotDispatchedError`、`NativeApiError`、`definitelyFailed`、`isActionNotDispatched`、`isNativeApiError` 和 `nativeErrorResult` 均由 `@qiuyue-os/app-sdk` 导出。

### 编写原生聊天平台应用（`ctx.catalog`）

自定义聊天或社交平台应用可采用与 `packages/` 下官方聊天应用包（`qq-bot`、`telegram`、`discord`）完全一致的 `ctx.catalog` + `ctx.publish` + `ctx.onStart` 模式：

下面的 `createClient` 和 `completeCatalog` 代表你自己的客户端和操作列表。

```js
/** @type {import('@qiuyue-os/app-sdk').AppDefinition} */
export default {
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

    // 只有声明为 send 的操作才计为已发送消息，别人回复时也才认得出来。
    ctx.messages({
      action: (operation, args) => operation !== 'sendMessage' ? undefined : {
        effect: 'send',
        content: { body: typeof args.text === 'string' ? [args.text] : [] },
        receipt: result => ({ ids: result?.id ? [String(result.id)] : [] }),
      },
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
};
```

在 `app.json` 中声明 `traits: { multiInstance: true, reload: "restart", essential: true, account: { platform: "example", ... } }` 与 `catalogFile: "catalog.json"`，即可自动获得离线配置校验、`<instanceId>__<op>` 工具命名空间、全局账号唯一性保护与 WebUI 权限面板支持。

### 多模态媒体（ADR-0029）与生活活动

- **`ctx.media(event => EventMedia[])`：** 列出事件中的 `voice`、`audio`、`video` 或 `document` 条目，提供直接返回字节的 `load(maxBytes, signal)` 或返回 `{ url, mimeType, headers?, seconds?, bytes? }` 的 `locate(signal)`（切勿在 `headers` 中携带凭据；会过期的播放地址请在 `locate` 调用时实时解析）。语音消息在 `limits.maxMedia` 上限内随观察自动送达，其余媒体通过 `view_event_media` 在 `limits.maxMediaBytes` 与 `limits.maxMediaSeconds` 限制内按需感知。较长的可定位视频（如 B 站、小红书）由常驻进程 `PATH` 中的 `ffmpeg` 按范围分段剪切，不支持视频的模型会自动收到静帧。
- **`ctx.activity({ activity, tools, instructions?, insertBefore?, currentValue? })`：** 在生活唤醒中提供可选活动，并在所列工具至少有一个可用时将稳定的 `instructions` 注入系统提示词（记忆复盘仅接收复盘可用工具对应的说明）。生效的活动说明参与工作上下文身份计算；若语义变化未体现在工具 Schema 或活动文案上，请递增 `app.json` 中的 `contextVersion`。

### 打包与分发

一个应用包就是一个目录。

```text
my-app/
  app.json       必需
  catalog.json   可选
  index.mjs      入口，也可以是 ES 模块 index.js
  package.json   只有用到 npm 依赖时需要
```

- **安装来源：** `apps install` 接受本地目录、本地 `.tgz` 或 `.tar.gz`（`app.json` 在根目录，或在唯一的顶层目录里，如 `npm pack` 的产物），以及根目录放有 `app.json` 的 Git 仓库。Git 地址写作 `git+https://...`、`https://....git` 或 `ssh://...`，末尾可加 `#分支或标签`，需要 `PATH` 上有 `git`。不接受符号链接，应用 ID 不能与内置应用重名。
- **依赖：** 运行时依赖写在 `dependencies` 里。安装器执行 `npm install --omit=dev --ignore-scripts`，开发依赖不会安装，安装脚本（包括原生编译）也不会运行。
- **TypeScript：** 没有 `index.mjs` 和 `index.js` 时，`apps install` 用 esbuild 打包 `index.ts`，声明过的依赖保持外部引用。这要求源码检出里装有开发依赖（`npm ci`）；Docker 镜像和桌面端不带 esbuild，WebUI 安装也只接受构建好的入口。分发时请带上 `index.mjs`。
- **更新：** 安装器记录来源，`apps upgrade <id>` 会从同一来源重新安装。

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
- **`apps upgrade [ID...|all] [--dir <目录>] [--allow-missing-catalog]`**：按锁文件记录的来源重新安装指定或全部已安装包。没有记录来源的包会跳过。更新秋月 OS 不会更新已安装的应用包，请执行这条命令或使用[更新官方应用](#管理网页webui)，再热重载或重启。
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

Docker、源码和桌面端的升级与回滚见[升级与回滚](upgrading.zh.md)。如果报错说 `config.json` 里引用的应用没有安装，执行报错给出的命令（`npm run app:install -- <id>`，应用目录不是默认位置时加 `--dir`）后重新启动。

## 管理网页（WebUI）

独立于主进程的管理界面（`npm start -- webui --config config.json`）在顶栏的**应用**中提供「快捷打开」「应用与账号」和「应用市场」。

- **离线访问**遵守 [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)。WebUI 通过 `GET /api/apps` 和 `GET /api/apps/:appId/catalog` 读取静态声明。守护进程停止时，操作者仍可查看已保存的行动摘要和 `GET /api/collections/:instanceId/:collectionId` 提供的作品集合。WebUI 不加载外部应用的 `index.mjs`。
- **在线访问**通过 `GET /api/apps/:instanceId/view/:viewId` 和 `GET /api/apps/:instanceId/view/:viewId/media/:mediaId` 查看已声明的内容。`POST /api/apps/:instanceId/composer` 接收社交消息，`POST /api/apps/:instanceId/actions/:actionId` 执行经操作者确认的管理命令，`POST /api/apps/reload` 重载应用。原有本地对话接口仍然只服务于本地对话。设备配对与 Mini Chat 依然限定在[主账号的私聊](adr/0037-limited-life-access.md)。
- **快捷打开**列出可直接打开的运行中应用。选择默认的本地对话即可进入**对话**。
- 在**模型与凭据 → 模型配置**中设置**画图模型**或**语音合成模型**。设置语音合成时选择一个已配置的 `voice-tts` 实例，每日请求上限在配置页的**应用设置**中调整。保存后重载对应应用或重启守护进程生效。
- 获取外部应用的模型列表前，请显式保存接口地址和凭据名（`tokenEnv` 或已配置的别名）。仅凭应用包默认值无法授权 WebUI 使用凭据。也可以直接输入模型 ID。
- **应用市场**列出系统应用、已安装的应用包和可安装的官方应用。可按分类浏览、搜索名称、添加实例或安装外部应用包。
- **更新官方应用**出现在随附官方应用包的版本里（Docker 镜像和桌面端），只更新确认框中列出的预编译包。服务端会核对官方锁文件来源、已安装包的完整性和新旧版本号，版本有变化时请刷新后重新确认。同名第三方包、手动复制的包以及同版或更高版本不会被更新；确认过来源后可以用 CLI 单独安装。完整性校验失败的包单独列出并排除，其他包照常更新。核对安装来源前请先保留本地改动。
- 在**应用与账号**列表中查看运行状态、账号、待生效修改和错误。可按聊天、线上生活、创作、工具、工作区、具身、感知和桥接筛选，也可搜索名称或账号。打开**配置**查看声明的能力、权限和自动生成的表单。支持热重载的应用可以单独或一起重载。
- **应用视图**支持搜索和刷新。声明了静态 `views` 的运行中实例可展示 `list`、`cards`、`grid` 或 `audio` 视图。
- **本地对话：**在**对话**中进行私聊和群聊，用法见 [`local-chat` README](../packages/local-chat/README.zh.md)。
- **添加实例：**选择任意多实例应用（`local-chat`、`qq-bot`、`telegram`、`discord`、`bilibili`、`xiaohongshu`、`rss`、`youtube`、`music`、`voice-tts`、`mcp-bridge` 或自定义外部应用），填写实例 ID、可选 `accountId` 与 `tokenEnv`，并根据 `app.json` 的 `configSchema` 动态填写设置。
  - RSS、YouTube 等对象数组可以逐条编辑。高级 JSON 必须是有效的对象数组；点击字段旁的恢复默认（`↺`）会立即清除该字段的无效草稿与错误标记，不影响其他字段。清空列表请填写 `[]`，草稿无效时无法提交。
- **跨平台统一「接口权限」面板：** 本地对话、QQ、Telegram、Discord、B 站、小红书、音乐与歌词、自定义语音合成、MCP Bridge 及任意带 `catalog.json` 的应用共用同一套权限面板，支持按分类、只读属性、关键词筛选及批量允许/禁用。
- **凭据自动聚合：**「模型与凭据 → 凭据」自动从所有已配置实例的 `tokenEnv`、`traits.account.defaultTokenEnv` 及 `credential: true` Schema 字段收集凭据引用，无需针对特定平台硬编码。

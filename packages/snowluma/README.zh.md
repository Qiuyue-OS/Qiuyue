# 聊天应用：`snowluma`（QQ）

[English](README.md) | 简体中文

基于 App SDK v3（`apiVersion: 3`）的 QQ 聊天平台应用，通过独立部署的 SnowLuma OneBot v11 **正向 WebSocket** 服务端（`ws://` 或 `wss://`）接入秋月 OS，内置按实例隔离的收藏表情索引（`data/apps/<instanceId>/stickers.sqlite`）、系统表情查看、QQ 空间分享与 UTF-8 群聊文本文件读取能力（[ADR-0010](../../docs/adr/0010-expose-native-snowluma-actions.md)、[ADR-0011](../../docs/adr/0011-perceive-all-snowluma-push-events.md)、[ADR-0013](../../docs/adr/0013-share-qzone-posts-through-qzone-share-service.md)、[ADR-0032](../../docs/adr/0032-extract-snowluma-as-optional-external-app.md)）。

> **独立依赖与许可说明：** 本包在自身的 `package.json` 中声明了运行时依赖 `@snowluma/sdk` 2.4.0，并在构建时结合本地同步的接口目录生成产物，因此不会进入秋月 OS 核心内核的根目录 `package.json`。`@snowluma/sdk` 2.4.0 及其生成的接口目录沿用上游 **SnowLuma Source-Available Non-Commercial License, version 1.0**（非 MIT）。打包时 `@snowluma/sdk` 保持外部引用，不会内联进 `index.mjs`。如需再分发构建产物或目录，请先阅读 [`../../THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成基础依赖安装与秋月 OS 内核构建（打包需要根目录的 `esbuild`）：
  ```bash
  npm ci && npm run build
  ```
- 已独立安装并运行 SnowLuma 服务端，且开启了**正向 WebSocket** 监听地址（例如 `ws://127.0.0.1:3001`）；若服务端启用了鉴权，准备好访问令牌。
- 已登录的 QQ 号（在 `accountId` 中需填写为**字符串**）。

## 安装

在仓库根目录执行一条命令即可：

```bash
npm run app:install -- snowluma
```

（也可在包内通过 `npm --prefix packages/snowluma run deploy` 触发同一脚本。）

该命令会自动完成以下步骤：检查并安装 `packages/snowluma` 的独立依赖；若本地尚无接口目录则拉取并生成到 `.qiuyue-cache/snowluma/`；构建 `output/apps/snowluma/`（保持 `@snowluma/sdk` 为外部依赖）；安全覆写 `apps/snowluma/`（清理旧产物、避免嵌套目录，同时保留既有 `node_modules/` 与 `.qiuyue-cache/`）；在运行时依赖缺失或版本不匹配时执行 `npm --prefix apps/snowluma install --omit=dev`。`packages/snowluma/package-lock.json` 记录了 SDK 的确切版本与完整性哈希，构建时会随 `package.json` 一并复制到安装目录，两处安装取到的都是所记录的包。如果 `config.json` 自定义了 `appsDirectory`，可附加 `--dir <路径>`。

### 手动分步安装

```bash
npm --prefix packages/snowluma ci
npm --prefix packages/snowluma run sync
npm --prefix packages/snowluma run build
mkdir -p apps/snowluma
cp -R output/apps/snowluma/. apps/snowluma/
npm --prefix apps/snowluma install --omit=dev
```

### 接口目录同步排查

`npm --prefix packages/snowluma run sync` 会将固定版本的接口定义同步到 Git 忽略的 `.qiuyue-cache/snowluma/`（上游仓库不可达时会自动回退到固定的 `raw.githubusercontent.com` 镜像）。

- 若当前网络访问 GitHub Raw 受限，请先配置 `HTTPS_PROXY`（或 `HTTP_PROXY`）环境变量，再运行 `npm run app:install -- snowluma` 或 `npm --prefix packages/snowluma run sync`。`sync` 脚本以 `--use-env-proxy` 启动 Node，下载才会走代理；直接执行 `node sync-catalog.mjs` 不会。
- 若本地已有同步好的目录文件，可通过 `QIUYUE_SNOWLUMA_CATALOG` 直接指定：
  ```bash
  QIUYUE_SNOWLUMA_CATALOG=/path/to/catalog.json npm run app:install -- snowluma
  ```
- 默认情况下，缺少本地接口目录时 `packages/snowluma/build.mjs` 会直接报错退出，避免静默产出缺少接口 Schema 的不完整应用包。仅在本地开发明确需要跳过目录时，才传入 `--allow-missing-catalog`。

## 配置

`config.example.json` 默认不预置任何聊天平台实例，因此仅接入 QQ 时无需填写其他平台的令牌。安装完成后，推荐启动管理网页（`npm start -- webui --config config.json`），在 **应用与账号 → + 添加实例** 中向导式添加（服务端需要鉴权时在 **凭据** 页面保存 `SNOWLUMA_TOKEN`）；也可以手动在 `config.json` 的 `apps` 下添加实例：

```json
"qq_main": {
  "app": "snowluma",
  "accountId": "123456789",
  "tokenEnv": "SNOWLUMA_TOKEN",
  "tools": {
    "allow": "*",
    "deny": []
  },
  "settings": {
    "url": "ws://127.0.0.1:3001",
    "groups": [123456789],
    "maxStreamBytes": 32000000,
    "features": {
      "stickers": true,
      "faces": true,
      "qzoneShare": true
    }
  }
}
```

- **`accountId`**：QQ 号字符串（请加引号，勿写成 JSON 数字）。
- **`tokenEnv`**：凭据变量名（默认 `SNOWLUMA_TOKEN`）。如果 SnowLuma 服务端开启了鉴权，在 `credentials.json` 的 `credentials` 对象、环境变量或 WebUI **凭据** 页面填入令牌；若本机回环连接未设鉴权，可留空或省略。

### 设置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | `"ws://127.0.0.1:3001"` | SnowLuma 正向 WebSocket 地址（`ws://` 或 `wss://`）。 |
| `groups` | `[]` | 断线重连后用于补拉历史消息的群号列表；**不会**限制实时推送接收哪些群的消息。 |
| `maxStreamBytes` | `32000000` | 通过 SDK 流式读取媒体/文件时的大小上限（字节）。 |
| `features.stickers` | `true` | 开启 `<instanceId>__search_stickers`、为 `add_custom_face` 补充可选 `desc` 描述、防复读表情推荐，并在 `data/apps/<instanceId>/stickers.sqlite` 维护按实例隔离的表情向量库。 |
| `features.faces` | `true` | 开启 `<instanceId>__view_face`、系统表情名称解析与自动查图。 |
| `features.qzoneShare` | `true` | 开启 `<instanceId>__share_qzone_post`（依赖 `get_qzone_share_ark` 与发消息权限）。 |

### 伴生工具与媒体说明

- **`<instanceId>__read_chat_file`**：只读、复盘可用的辅助工具，用于读取 UTF-8 文本与代码类聊天附件（`[file notes.txt, text]`，上限 256 KB）；文件下载地址通过 `get_group_file_url` / `get_private_file_url` 获取，压缩包与 Office 文档等二进制文件在聊天记录中保留文件名。
- **`get_record` 与 `fetch_ptt_text`**：`get_record` 由 SnowLuma 服务端将收到的 QQ 语音转为 MP3 供支持音频的模型直接听（需保持放行且服务端安装音频转换工具，转换失败会在观察行注明）；不收音频的模型在启用 `fetch_ptt_text` 时仍可查看语音转写。
- **`get_msg`**：用于查询单条消息并在旧图片/视频下载链接过期时（QQ 链接通常一天内失效）刷新媒体地址，请保持放行。
- **富文本卡片与合并转发**：Ark/JSON 卡片会在聊天记录中展开标题、摘要与链接，封面可通过 `view_event_image` 按需查看；合并转发消息（`get_forward_msg`）会按 `timeZone` 展开为可读记录。
- 支持多实例并行（如 `qq_main`、`qq_alt`），各实例独立配置 `accountId` 与服务地址。重载模式为 `restart`。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

## 既有安装的记忆延续

SQLite 中的规范身份与平台账号绑定（`qq:<accountId>:group:<id>`、`person:qq:user:<id>`），不绑定应用安装位置。从旧版本升级时，只需保留原数据库、`instanceId` 与 `accountId`，即可完整延续既有记忆、印象、动作回执与聊天记录。

## 迁移至独立仓库

本包仅依赖公开的 App SDK v3 接口（`../../src/app-sdk.js`，等价于 `qiuyue-digital-life/app-sdk`）、`@snowluma/sdk` 与 Node 内置模块（`node:*`）。如需拆分为独立仓库（如 `qiuyue-app-snowluma`），直接复制 `packages/snowluma/` 并将相对导入 `../../src/app-sdk.js` 替换为 `qiuyue-digital-life/app-sdk` 即可。

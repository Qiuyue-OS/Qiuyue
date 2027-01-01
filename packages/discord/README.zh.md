# 聊天应用：`discord`

[English](README.md) | 简体中文

基于 App SDK v3（`apiVersion: 3`）的 Discord 聊天平台应用，将 Discord 机器人接入秋月 OS，直接使用 Node 内置 `fetch` 与 `WebSocket` 连接 Discord Gateway v10 和 REST API v10。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成秋月 OS 内核依赖安装与构建：
  ```bash
  npm ci && npm run build
  ```
- 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建机器人应用：
  - 如需读取服务器频道消息，在 **Bot** 设置中开启 **Message Content Intent**。
  - 将机器人邀请到目标服务器。
  - 记录机器人的 **User ID**（64 位 Snowflake 字符串）与 **Bot Token**。

## 安装

在仓库根目录执行：

```bash
npm run app:install -- discord
```

该命令会构建 `output/apps/discord/` 并安全覆写到 `apps/discord/`（自动清理旧产物并保留 `.qiuyue-cache/`）。如果 `config.json` 自定义了 `appsDirectory`，可附加 `--dir <路径>`。

如需手动复制构建产物，见[仅构建产物不安装](../../docs/apps.zh.md#仅构建产物不安装npm-run-buildapps)。手动复制的包没有安装记录，「更新官方应用」不会为它提供更新。

## 配置

安装完成后，可直接启动管理网页（`npm start -- webui --config config.json`），在 **应用 → 应用与账号 → 添加实例** 中添加账号（并在 **模型与凭据 → 凭据** 里保存 `DISCORD_BOT_TOKEN`）；也可以手动在 `config.json` 的 `apps` 下添加实例：

```json
"discord_main": {
  "app": "discord",
  "accountId": "1234567890123456789",
  "tokenEnv": "DISCORD_BOT_TOKEN",
  "tools": {
    "allow": "*",
    "deny": ["bulkDeleteMessages", "modifyChannel", "createWebhook"]
  },
  "settings": {
    "intents": 65025,
    "allowGuildIds": [],
    "maxFileBytes": 25000000
  }
}
```

在 `credentials.json` 的 `credentials` 对象中（或环境变量中）设置 `DISCORD_BOT_TOKEN`。启动前请按需调整 `tools.allow` / `tools.deny`。

在管理网页的实例表单里填入新令牌时，**自检**会检查令牌和消息内容权限，不保存令牌；**发测试消息**会向指定的频道 ID 发一条消息。两者都要求本地连接（用 `localhost` 或 `127.0.0.1` 访问，本机直接访问，或经 SSH 隧道访问）。Docker 部署需要使用当前的一键安装脚本或 Compose 文件，见[需要本机连接的功能](../../docs/usage.zh.md#需要本机连接的功能)。即使这两项被拒绝，保存令牌和添加实例也不受影响。

### 设置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `apiBaseUrl` | `"https://discord.com/api/v10"` | Discord REST API 基地址（`http-url`，禁止包含凭据、查询参数与锚点）。 |
| `gatewayUrl` | `"wss://gateway.discord.gg/?v=10&encoding=json"` | Discord Gateway WebSocket 地址（`ws-url-with-query`，允许查询参数，禁止凭据与锚点）。 |
| `intents` | `65025` | Gateway Intents 掩码（`0`–`131071`，默认涵盖服务器、消息、反应、输入状态与 `MESSAGE_CONTENT`）。 |
| `allowGuildIds` | `[]` | 可选服务器 Snowflake 白名单；留空表示感知全部已加入服务器，私信始终感知。 |
| `maxFileBytes` | `25000000` | 单次附件上传大小上限（字节）。 |

## 目录与行为特性

- 内含 44 个原生 Discord REST API v10 操作（`catalog.json`，MIT）。16 个高频操作预先声明，其余操作通过 `find_tools` 按需加载（[ADR-0023](../../docs/adr/0023-load-seldom-used-tools-on-demand.md)）。
- 启动时会同时通过 `GET /users/@me` 与 Gateway `READY` 核验机器人身份是否与 `accountId` 一致。
- 支持通过 `files` 做 multipart 文件上传（含永久 `drawing:<uuid>` 与 `voice:<uuid>` 引用），以及 Discord CDN 图片、音频、视频与 PDF 感知。
- 支持多实例并行（如 `discord_main`、`discord_alt`），各实例独立配置 `accountId` 与 `tokenEnv`。
- 重载模式为 `restart`：修改实例配置或更新应用包后需重启常驻进程生效。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

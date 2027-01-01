# 聊天应用：`qq-bot`（腾讯官方 QQ 机器人）

[English](README.md) | 简体中文

零第三方运行时依赖的 **App SDK v3**（`apiVersion: 3`）官方应用包，对接**腾讯官方 QQ 机器人开放平台 OpenAPI**（以及兼容 QQ Bot API v2 协议的网关/代理），完整覆盖 **QQ 群聊**、**QQ 单聊（C2C）** 与 **QQ 频道（子频道与频道私信）**。

## 核心特性

- **纯 Node.js 24、MIT 许可、零第三方运行时依赖**：纳入默认 `npm run build:apps`，一键执行 `npm run app:install -- qq-bot`（或 `apps install qq-bot`）即可安装。
- **双事件接收模式**：
  - `receive: "websocket"`（默认）：主动发起 Gateway v2 WebSocket 长连接（`GET /gateway`、OpCode 10/2/1/11/6/7/9/0、心跳、退避重连与会话 Resume），无需公网 IP，最适合本地部署的 Qiuyue OS。
  - `receive: "webhook"`：内置本地 HTTP 回调服务（默认监听 `127.0.0.1:8090/webhook`），使用 Node 原生 Ed25519 校验 `X-Signature-Ed25519` / `X-Signature-Timestamp`、时间窗防重放、自动应答 OpCode 13 URL 校验与 OpCode 12 HTTP ACK，前端配合 Nginx / Caddy / Cloudflare Tunnel / frp 暴露 HTTPS 即可。
- **标准 OAuth2 与兼容网关**：以 `accountId`（AppID）+ `tokenEnv`（AppSecret，默认 `QQ_BOT_SECRET`）向 `https://bots.qq.com/app/getAppAccessToken` 换取并自动刷新 `QQBot <access_token>`。支持 `sandbox: true` 沙箱一键切换、显式覆盖 `apiBaseUrl`/`tokenUrl`/`gatewayUrl`，以及面向直接令牌代理的 `authMode: "static"`（`QQBot <token>`）与传统兼容网关的 `authMode: "bot"`（`Bot <AppID>.<token>`）。
- **完整原生 REST 目录（ADR-0022 / ADR-0023）**：高频核心群聊/单聊/频道收发、富媒体上传、撤回与表情表态常驻；频道管理、成员、角色、精华、日程、帖子、权限与音频控制等原生接口通过 `find_tools` 按需加载。
- **被动回复与 `msg_seq` 自动治理**：自动按会话追踪最近未过期的 `msg_id` 并在持久化存储中单调递增 `msg_seq`，防止同 `msg_id` 多条消息或跨应用分享触发腾讯去重拒绝。`allowProactive` 默认 `true`（需要严格保护月度主动消息额度时可设为 `false`）。
- **富媒体与语音发送**：群聊/单聊支持本地媒体（画廊画作、文件等）自动 `file_data`（base64）上传换 `file_info` 发 `msg_type=7`，频道图片走 `multipart/form-data`（`file_image`）；`messaging.sendVoice` 原生直发 SILK 语音条，非 SILK 音频支持配置无 shell 外部转码命令（`settings.silkEncoder`），未配置时按 `nonSilkVoiceFallback`（`file` 降级音频文件 / `error` 报错）处理。
- **独立 `qqbot` 身份命名空间**：使用 `platform: "qqbot"`（`qqbot:<appId>:group:<group_openid>`、`qqbot:<appId>:private:<user_openid>`、`qqbot:<appId>:channel:<channel_id>`、`qqbot:<appId>:private:dms%3A<guild_id>`——频道私信 ID 中的冒号由 `conversationRef` 按规范进行百分号编码），可与外部安装的第三方 `platform: "qq"` 应用（如 `qiuyue-app-snowluma`）无冲突并存，并通过 `person_links` 关联同一联系人。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成依赖安装与构建：
  ```bash
  npm ci && npm run build
  ```
- 在 [QQ 开放平台](https://q.qq.com) 注册一个 QQ 机器人。手动配置时，需要从**开发设置**里复制它的 **AppID** 和 **AppSecret**。
- 想用的群聊、单聊和频道功能需要先开通给机器人，[`intents`](#设置项说明) 要与已开通的权限一致。
- 如果平台给机器人设了出口 IP 白名单，请把本机的公网 IP 加进去。错误码 `40023002` 指的就是这个名单。

## 安装

```bash
npm run app:install -- qq-bot
```

## 配置

可以扫码接入，也可以手动配置。

### 扫码接入

在管理网页打开 **应用 → 应用市场**，点 QQ 机器人卡片上的**扫码接入**；或者在**添加实例**里选中 QQ Bot，再点**扫码接入**。五分钟内用手机 QQ 扫码。管理网页会把 AppID 存为 `accountId`，把 AppSecret 存为凭据 `QQ_BOT_SECRET_<AppID>`，并添加一个已启用的实例，使用 OAuth 2.0 和 WebSocket（默认叫 `qqbot_main`）。之后点**启动服务**或**空闲时重启**。

已安装的应用包必须是未经修改的官方包。内置了离线应用包的版本（例如桌面应用）可以在扫码时顺带安装。

扫码只能在本地连接下使用：浏览器要用 `localhost`、`127.0.0.1` 或 `[::1]` 访问，可以是本机访问，也可以经 SSH 隧道访问。Docker 部署需要使用当前的一键安装脚本或 Compose 文件，见[需要本机连接的功能](../../docs/usage.zh.md#需要本机连接的功能)。扫码被拒绝时对话框会说明原因，什么都不会保存，请改用手动配置。

### 手动配置

1. 把 **AppSecret** 存为 `QQ_BOT_SECRET`：可以在管理网页的 **模型与凭据 → 凭据** 里保存，也可以写进 `credentials.json` 或设为环境变量。
2. 在 `config.json` 的 `apps` 下添加实例，或在管理网页 **应用 → 应用与账号 → 添加实例** 中添加：

```json
"qqbot_main": {
  "app": "qq-bot",
  "enabled": true,
  "accountId": "102030405",
  "tokenEnv": "QQ_BOT_SECRET",
  "tools": { "allow": "*", "deny": [] },
  "settings": {
    "receive": "websocket",
    "sandbox": false,
    "allowProactive": true
  }
}
```

`accountId` 填 AppID。QQ Bot 不支持热重载，修改实例后要重启常驻进程。

### Webhook 模式配置示例

```json
"qqbot_main": {
  "app": "qq-bot",
  "enabled": true,
  "accountId": "102030405",
  "tokenEnv": "QQ_BOT_SECRET",
  "settings": {
    "receive": "webhook",
    "webhookHost": "127.0.0.1",
    "webhookPort": 8090,
    "webhookPath": "/webhook"
  }
}
```

通过反向代理或内网穿透将 `http://127.0.0.1:8090/webhook` 以 HTTPS 暴露到 QQ 开放平台支持的回调端口（443 / 8443 / 80 / 8080），再到开放平台后台填入回调地址。在容器里运行时，要把 `webhookHost` 设为 `0.0.0.0`，并在常驻进程的服务上发布该端口。

### 设置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `receive` | `"websocket"` | `"websocket"` 主动连接 QQ Gateway，`"webhook"` 监听 HTTP 回调。 |
| `sandbox` | `false` | `apiBaseUrl` 为空时使用沙箱地址 `https://sandbox.api.sgroup.qq.com`。 |
| `authMode` | `"oauth2"` | `"oauth2"` 用 AppID 和 AppSecret 换取访问令牌。`"static"` 时凭据里直接放 `QQBot` 令牌。`"bot"` 发送 `Bot <AppID>.<token>`。 |
| `apiBaseUrl` | `""` | OpenAPI 基地址（HTTP 或 HTTPS，不能带凭据、查询参数和锚点）。留空时用 `https://api.sgroup.qq.com` 或沙箱地址。 |
| `tokenUrl` | `"https://bots.qq.com/app/getAppAccessToken"` | `oauth2` 模式的令牌接口。 |
| `gatewayUrl` | `""` | WebSocket 模式下覆盖网关地址（`ws://` 或 `wss://`）。留空时请求 `GET /gateway` 获取。 |
| `intents` | `1107301379` | Gateway 事件订阅掩码（`0`–`2147483647`），见下文。 |
| `webhookHost` | `"127.0.0.1"` | Webhook 监听地址。 |
| `webhookPort` | `8090` | Webhook 监听端口。 |
| `webhookPath` | `"/webhook"` | Webhook 回调路径，以 `/` 开头。 |
| `webhookRequireSignedValidation` | `false` | OpCode 13 URL 校验请求也必须带签名头。其他回调一律验签。 |
| `allowProactive` | `true` | 没有可用的被动 `msg_id` 时是否允许发送。设为 `false` 可保护月度主动消息额度。 |
| `passiveWindowMs` | `300000` | 最近收到的 `msg_id` 在多长时间内用于回复（`1000`–`3600000` 毫秒）。 |
| `allowGuildIds` | `[]` | 只接收这些频道的事件，留空表示全部接收。群聊和单聊不受影响。 |
| `maxFileBytes` | `20000000` | 单个文件上传、下载的大小上限（最大 `104857600` 字节）。 |
| `silkEncoder` | `[]` | 把其他音频转成 SILK 的命令（参数数组），供 `messaging.sendVoice` 使用。 |
| `nonSilkVoiceFallback` | `"file"` | 没有可用的转码器时怎么办：`"file"` 改发音频文件，`"error"` 不发送。 |

默认的 `intents` 是这几位相加：`GUILDS`（1）、`GUILD_MEMBERS`（2）、`GUILD_MESSAGE_REACTIONS`（1024）、`DIRECT_MESSAGE`（4096）、`GROUP_AND_C2C_EVENT`（33554432）、`PUBLIC_GUILD_MESSAGES`（1073741824）。机器人没有开通的权限，就减掉对应的值。订阅了未获授权的事件时，Gateway 会以 `4014` 关闭连接，应用不再重连。实例默认是关键实例（essential），启动时出错（例如 AppSecret 不对或订阅被拒）会让常驻进程一起停下。想让其他功能照常运行，可以在实例上设置 `"essential": false`。

`silkEncoder` 不经过 shell 执行，限时 30 秒。应用会把 `{input}` 和 `{output}` 换成临时文件路径，例如 `["/usr/local/bin/to-silk", "{input}", "{output}"]`，其中 `to-silk` 代表你自己的转码程序。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

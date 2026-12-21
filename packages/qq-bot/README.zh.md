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

## 安装

```bash
npm run app:install -- qq-bot
```

## 配置

1. 在 `credentials.json`（或 WebUI「**凭据**」页）中保存机器人的 **AppSecret** 到 `QQ_BOT_SECRET`。
2. 在 `config.json`（或 WebUI「**应用与账号 → + 添加实例**」）中添加实例：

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

通过反向代理或内网穿透将 `http://127.0.0.1:8090/webhook` 以 HTTPS 暴露到 QQ 开放平台支持的回调端口，在开放平台后台填入回调地址即可自动完成 Ed25519 校验。

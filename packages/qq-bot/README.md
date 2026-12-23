# Chat App: `qq-bot` (Tencent Official QQ Bot)

English | [简体中文](README.zh.md)

Zero-dependency App SDK v3 (`apiVersion: 3`) package connecting **Tencent Official QQ Bot OpenAPI** (or any QQ Bot API v2 compatible gateway) to Qiuyue OS across **QQ Groups**, **QQ C2C private chats**, and **QQ Guilds (channels & DMs)**.

## Highlights

- **Pure Node.js 24, MIT licensed, zero third-party runtime dependencies:** Built by default in `npm run build:apps` and installed via `npm run app:install -- qq-bot` (or `apps install qq-bot`).
- **Dual transport modes:**
  - `receive: "websocket"` (default): Outbound Gateway v2 WebSocket long connection (`GET /gateway`, OpCode 10/2/1/11/6/7/9/0, automatic heartbeat, exponential backoff, and session Resume) — ideal when Qiuyue OS runs on a machine without a public IP.
  - `receive: "webhook"`: Built-in local HTTP callback server (default `127.0.0.1:8090/webhook`) with native Node.js Ed25519 signature verification (`X-Signature-Ed25519` / `X-Signature-Timestamp`), replay window protection, OpCode 13 URL validation, and OpCode 12 HTTP ACK — place behind Nginx, Caddy, Cloudflare Tunnel, or frp with HTTPS.
- **Standard OAuth2 + compatible gateway support:** Exchanges `AppID` (`accountId`) and `AppSecret` (`tokenEnv`, default `QQ_BOT_SECRET`) at `https://bots.qq.com/app/getAppAccessToken` for cached `QQBot <access_token>` credentials. Supports `sandbox: true`, custom `apiBaseUrl`/`tokenUrl`/`gatewayUrl`, `authMode: "static"` (`QQBot <token>`) for direct-token proxies, and `authMode: "bot"` (`Bot <AppID>.<token>`) for legacy compatible gateways.
- **Full native REST catalog (ADR-0022 / ADR-0023):** Eager tools for Group, C2C, Guild channel, Guild DM messaging, rich media upload, recalls, and reactions; full Guild management/roles/pins/schedules/threads/permissions/audio APIs loaded on demand via `find_tools`.
- **Automatic passive reply & `msg_seq` management:** Automatically backfills the latest unexpired `msg_id` per conversation and increments persisted `msg_seq` counters to prevent Tencent duplicate-sequence rejections. `allowProactive` defaults to `true` (set `false` to strictly protect monthly proactive quotas).
- **Rich media & voice:** Uploads local images/videos/files via `file_data` (base64) for Group/C2C and `multipart/form-data` (`file_image`) for Guilds; supports `messaging.sendVoice` natively for SILK audio, optional shell-free `settings.silkEncoder` transcoding, and configurable `nonSilkVoiceFallback` (`"file"` or `"error"`).
- **Isolated `qqbot` identity namespace:** Uses `platform: "qqbot"` (`qqbot:<appId>:group:<group_openid>`, `qqbot:<appId>:private:<user_openid>`, `qqbot:<appId>:channel:<channel_id>`, `qqbot:<appId>:private:dms%3A<guild_id>` — note that `:` in Guild DM IDs is percent-encoded by `conversationRef`), coexisting cleanly alongside any third-party `platform: "qq"` App (such as an externally installed `qiuyue-app-snowluma`). Link shared contacts via `person_links`.

## Install

```bash
npm run app:install -- qq-bot
```

## Configure

1. Save your bot's **AppSecret** in `credentials.json` (or WebUI **Secrets**) under `QQ_BOT_SECRET`.
2. Add an instance in `config.json` (or WebUI **Apps → + Add Instance**):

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

### Webhook Mode Example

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

Expose `http://127.0.0.1:8090/webhook` over HTTPS (ports 443 / 8443 / 80 / 8080 as accepted by QQ Open Platform) and configure the callback URL in the QQ Bot developer console.

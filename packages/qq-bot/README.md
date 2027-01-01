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

## Prerequisites

- A repository checkout built with the Node.js version in [`.nvmrc`](../../.nvmrc):
  ```bash
  npm ci && npm run build
  ```
- A QQ bot registered on [QQ Open Platform](https://q.qq.com). For manual setup, copy its **AppID** and **AppSecret** from **Development Settings** (开发设置).
- The group, private chat and guild features you want must be granted to the bot. [`intents`](#settings) has to match them.
- If the platform restricts the bot to an outbound IP allowlist, add this host's public IP. Error `40023002` points to that list.

## Install

```bash
npm run app:install -- qq-bot
```

## Configure

Scan a QR code, or set the bot up by hand.

### Scan a QR code

In the WebUI, open **Apps → App marketplace** and select **Scan QR** on the QQ Bot card, or choose QQ Bot under **Add instance** and select **Scan QR**. Scan the code with mobile QQ within five minutes. The WebUI saves the AppID as `accountId`, stores the AppSecret as `QQ_BOT_SECRET_<AppID>` and adds an enabled instance with OAuth 2.0 and WebSocket (named `qqbot_main` by default). Then select **Start service** or **Restart when idle**.

The installed package has to be the unmodified official one. A build that bundles it offline, such as the desktop app, can install it during the scan.

Scanning works only over a local connection. The browser must use `localhost`, `127.0.0.1` or `[::1]` and connect from a loopback address, either on the same machine or through an SSH tunnel to an installation running directly on the host. **Docker deployments do not meet this, even through an SSH tunnel**, because the container sees the Docker gateway as the client. The dialog then reports **Result unknown** and saves nothing. Set the bot up by hand instead.

### Set up by hand

1. Save the **AppSecret** as `QQ_BOT_SECRET`, in the WebUI under **Models & keys → Credentials**, in `credentials.json` or as an environment variable.
2. Add an instance under `apps` in `config.json`, or in the WebUI under **Apps → Apps & accounts → Add instance**:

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

`accountId` is the AppID. Restart the daemon after changing the instance, because QQ Bot does not hot-reload.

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

Expose `http://127.0.0.1:8090/webhook` over HTTPS (ports 443 / 8443 / 80 / 8080 as accepted by QQ Open Platform) and configure the callback URL in the QQ Bot developer console. In a container, set `webhookHost` to `0.0.0.0` and publish the port on the daemon service.

### Settings

| Field | Default | Description |
| --- | --- | --- |
| `receive` | `"websocket"` | `"websocket"` connects out to the QQ Gateway. `"webhook"` listens for HTTP callbacks. |
| `sandbox` | `false` | Use `https://sandbox.api.sgroup.qq.com` when `apiBaseUrl` is empty. |
| `authMode` | `"oauth2"` | `"oauth2"` exchanges AppID and AppSecret for an access token. With `"static"` the credential holds the `QQBot` token itself. `"bot"` sends `Bot <AppID>.<token>`. |
| `apiBaseUrl` | `""` | OpenAPI base URL (HTTP or HTTPS, no credentials, query or fragment). Empty means `https://api.sgroup.qq.com`, or the sandbox URL. |
| `tokenUrl` | `"https://bots.qq.com/app/getAppAccessToken"` | Token endpoint for `oauth2`. |
| `gatewayUrl` | `""` | `ws://` or `wss://` override for WebSocket mode. Empty asks `GET /gateway`. |
| `intents` | `1107301379` | Gateway event bitmask (`0`–`2147483647`). See below. |
| `webhookHost` | `"127.0.0.1"` | Webhook listen address. |
| `webhookPort` | `8090` | Webhook listen port. |
| `webhookPath` | `"/webhook"` | Webhook callback path, starting with `/`. |
| `webhookRequireSignedValidation` | `false` | Also require signature headers on the OpCode 13 URL validation. Other callbacks are always verified. |
| `allowProactive` | `true` | Allow sends when no passive `msg_id` is available. `false` protects the monthly proactive quota. |
| `passiveWindowMs` | `300000` | How long the last received `msg_id` is reused for replies (`1000`–`3600000`). |
| `allowGuildIds` | `[]` | Guild IDs whose events the App accepts. Empty accepts all. Group and C2C chats are not affected. |
| `maxFileBytes` | `20000000` | Largest file the App uploads or downloads (up to `104857600`). |
| `silkEncoder` | `[]` | Command that converts other audio to SILK for `messaging.sendVoice`, as an argument array. |
| `nonSilkVoiceFallback` | `"file"` | What happens without a working encoder: `"file"` sends an audio file, `"error"` sends nothing. |

The default `intents` adds up these bits: `GUILDS` (1), `GUILD_MEMBERS` (2), `GUILD_MESSAGE_REACTIONS` (1024), `DIRECT_MESSAGE` (4096), `GROUP_AND_C2C_EVENT` (33554432) and `PUBLIC_GUILD_MESSAGES` (1073741824). Subtract any your bot was not granted. The Gateway closes with code `4014` for a refused intent and the App stops reconnecting. The instance is essential by default, so a startup failure such as a wrong AppSecret or a refused intent also stops the daemon. Set `"essential": false` on the instance to keep the rest running.

`silkEncoder` runs without a shell and has 30 seconds. The App replaces `{input}` and `{output}` with temporary file paths, for example `["/usr/local/bin/to-silk", "{input}", "{output}"]`, where `to-silk` stands for your own encoder.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

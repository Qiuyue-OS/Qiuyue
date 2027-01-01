# Chat App: `discord`

English | [简体中文](README.zh.md)

App SDK v3 (`apiVersion: 3`) package connecting a Discord bot to Qiuyue OS over Discord Gateway v10 and REST API v10 using Node's built-in `fetch` and `WebSocket`.

## Prerequisites

- Repository root prepared with the Node.js version in [`.nvmrc`](../../.nvmrc) (Qiuyue OS kernel dependencies and build):
  ```bash
  npm ci && npm run build
  ```
- A Discord bot created in the [Discord Developer Portal](https://discord.com/developers/applications):
  - Enable **Message Content Intent** under **Bot** settings to read server channel messages.
  - Invite the bot to your target server(s).
  - Record the bot's **User ID** (64-bit Snowflake string) and **Bot Token**.

## Install

From the repository root:

```bash
npm run app:install -- discord
```

This builds `output/apps/discord/` and updates `apps/discord/` safely in place (removing stale bundle files while preserving `.qiuyue-cache/`). Pass `--dir <path>` if your `config.json` uses a custom `appsDirectory`.

To copy a build by hand instead, see [Building without installing](../../docs/apps.md#building-without-installing-npm-run-buildapps). A hand-copied package has no install record, so **Update official apps** does not offer its updates.

## Configure

Once installed, either start the WebUI (`npm start -- webui --config config.json`) and add the account under **Apps → Apps & accounts → Add instance** (with `DISCORD_BOT_TOKEN` stored under **Models & keys → Credentials**), or add an entry under `apps` in `config.json`:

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

Set `DISCORD_BOT_TOKEN` in `credentials.json` (under `credentials`) or as an environment variable. Adjust `tools.allow` / `tools.deny` as needed before starting.

When you enter a new token in the WebUI instance form, **Diagnose** checks the token and Message Content access without saving it, and **Send test message** sends one message to a channel ID. Both need a local connection (a `localhost` or `127.0.0.1` address, on the same machine or through an SSH tunnel). Under Docker this needs the current installer or Compose file; see [features that need a local connection](../../docs/usage.md#features-that-need-a-local-connection). Where they are refused, saving the token and adding the instance still work.

### Settings

| Field | Default | Description |
| --- | --- | --- |
| `apiBaseUrl` | `"https://discord.com/api/v10"` | Discord REST API base URL (`http-url`, no credentials/query/fragment). |
| `gatewayUrl` | `"wss://gateway.discord.gg/?v=10&encoding=json"` | Discord Gateway WebSocket URL (`ws-url-with-query`, query allowed, no credentials/fragment). |
| `intents` | `65025` | Gateway intents bitmask (`0`–`131071`; default covers guilds, messages, reactions, typing, and `MESSAGE_CONTENT`). |
| `allowGuildIds` | `[]` | Optional list of guild Snowflake strings to observe. Empty observes all joined guilds; DMs are always observed. |
| `maxFileBytes` | `25000000` | Maximum file upload size in bytes. |

## Catalog & behavior

- Exposes 44 native Discord REST API v10 operations (`catalog.json`, MIT). Sixteen frequent operations are declared up front; the rest load on demand via `find_tools` ([ADR-0023](../../docs/adr/0023-load-seldom-used-tools-on-demand.md)).
- Verifies bot identity via both `GET /users/@me` and Gateway `READY` against `accountId` on startup.
- Supports multipart attachment uploads through `files`, including permanent `drawing:<uuid>` and `voice:<uuid>` references, as well as Discord CDN image, audio, video, and PDF perception.
- Supports multiple independent instances (for example `discord_main`, `discord_alt`) with distinct `accountId` values and `tokenEnv` names.
- Reload mode is `restart`: configuration or package updates take effect after restarting the daemon.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

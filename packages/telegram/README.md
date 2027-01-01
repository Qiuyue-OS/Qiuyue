# Chat App: `telegram`

English | [简体中文](README.zh.md)

App SDK v3 (`apiVersion: 3`) package connecting a Telegram Bot to Qiuyue OS via the Telegram Bot API over HTTP, supporting multipart file uploads and optional long polling.

## Prerequisites

- Repository root prepared with the Node.js version in [`.nvmrc`](../../.nvmrc) (Qiuyue OS kernel dependencies and build):
  ```bash
  npm ci && npm run build
  ```
- A Telegram bot created through `@BotFather`:
  - Record the **Bot Token** and the numeric **Bot ID** (the digits before `:` in the token, configured as a string in `accountId`).
  - If you want the bot to observe all group messages (not only replies and `/` commands), disable privacy mode in `@BotFather` with `/setprivacy`, then add the bot to the group again.

## Install

From the repository root:

```bash
npm run app:install -- telegram
```

This builds `output/apps/telegram/` (including `LICENSE`) and updates `apps/telegram/` safely in place while preserving `.qiuyue-cache/`. Pass `--dir <path>` if your `config.json` uses a custom `appsDirectory`.

To copy a build by hand instead, see [Building without installing](../../docs/apps.md#building-without-installing-npm-run-buildapps). A hand-copied package has no install record, so **Update official apps** does not offer its updates.

## Configure

Once installed, either start the WebUI (`npm start -- webui --config config.json`) and add the account under **Apps → Apps & accounts → Add instance** (with `TELEGRAM_BOT_TOKEN` stored under **Models & keys → Credentials**), or add an entry under `apps` in `config.json`:

```json
"telegram_main": {
  "app": "telegram",
  "accountId": "123456789",
  "tokenEnv": "TELEGRAM_BOT_TOKEN",
  "tools": {
    "allow": "*",
    "deny": []
  },
  "settings": {
    "receive": "polling",
    "maxFileBytes": 50000000
  }
}
```

Set `TELEGRAM_BOT_TOKEN` in `credentials.json` (under `credentials`) or as an environment variable.

When you enter a new token in the WebUI instance form, **Diagnose** checks the token and group privacy mode without saving it, and **Send test message** sends one message to a chat ID. Both need a local connection (a `localhost` or `127.0.0.1` address, on the same machine or through an SSH tunnel). Under Docker this needs the current installer or Compose file; see [features that need a local connection](../../docs/usage.md#features-that-need-a-local-connection). Where they are refused, saving the token and adding the instance still work.

### Settings

| Field | Default | Description |
| --- | --- | --- |
| `url` | `"https://api.telegram.org"` | Telegram Bot API base URL (`http-url`, no credentials/query/fragment). |
| `receive` | `"polling"` | Update intake mode: `"polling"` (long polling via `getUpdates`) or `"manual"` (explicit tool calls only). |
| `maxFileBytes` | `50000000` | Maximum media download/upload byte limit. |
| `pollTimeoutSeconds` | `30` | Optional long-polling timeout in seconds (`0`–`60`). |

## Catalog & behavior

- Exposes all 187 `ApiMethods` members (including aliases) generated from MIT-licensed `@grammyjs/types` 5.0.0 (`catalog.json` and `LICENSE`; regenerate from the repository root with `npm run sync:telegram`).
- Verifies bot identity against `accountId` via `getMe` on startup.
- Declares eight common operations up front, as far as permissions allow: `getChat`, `sendMessage`, `sendPhoto`, `sendSticker`, `sendVoice`, `sendDocument`, `sendVideo` and `setMessageReaction`. Other permitted operations load through `find_tools` ([ADR-0023](../../docs/adr/0023-load-seldom-used-tools-on-demand.md)). Setting `model.deferredTools` to `never` sends every permitted schema with every request and can exhaust the input budget.
- Long polling stores each update before advancing the saved offset. It never runs at the same time as `getUpdates`, `setWebhook`, `deleteWebhook`, `close` or `logOut` calls. While the bot has a webhook, the App does not poll; `deleteWebhook` resumes polling.
- Downloading incoming photos, image documents, sticker thumbnails, voice, audio, video, or PDFs requires permitting `getFile`; bot-token download URLs stay inside the app and are never surfaced in history or UI feeds.
- Supports local uploads via `{ "file": "/absolute/path/image.png", "filename": "image.png", "contentType": "image/png" }` as well as permanent `drawing:<uuid>` references.
- Tool declarations omit repetitive parameter prose to conserve context; call `find_tools` on a specific operation (e.g. `telegram_main__sendMessage`) for full documentation.
- Supports multiple independent instances with distinct `accountId` values and `tokenEnv` names. Reload mode is `restart`.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

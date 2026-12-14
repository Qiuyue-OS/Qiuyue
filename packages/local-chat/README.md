# Chat App: `local-chat`

English | [简体中文](README.zh.md)

App SDK v3 (`apiVersion: 3`) package providing a local-first social chat channel on Qiuyue OS so you can talk directly with the resident digital life via the CLI or WebUI without configuring Discord, Telegram, or QQ first.

> **ADR-0003 boundary:** Messages sent through `local-chat` are ordinary **social requests**, never runtime control commands. Pause, resume, persona edits, configuration changes, and memory management remain strictly in the administrative CLI/WebUI.

## Prerequisites

- Repository root prepared with the Node.js version in [`.nvmrc`](../../.nvmrc):
  ```bash
  npm ci && npm run build
  ```
- No external bot account, API key, or network service is required (`tokenOptional: true`).

## Install

From the repository root:

```bash
npm run app:install -- local-chat
```

This builds `output/apps/local-chat/` and updates `apps/local-chat/` safely in place. Pass `--dir <path>` if your `config.json` uses a custom `appsDirectory`.

For manual installation:

```bash
npm run build:apps -- local-chat
mkdir -p apps/local-chat
cp -R output/apps/local-chat/. apps/local-chat/
```

## Configure

Start the WebUI (`npm start -- webui --config config.json`) and add an instance under **Apps → + Add Instance**, or add an entry under `apps` in `config.json`:

```json
"local_main": {
  "app": "local-chat",
  "accountId": "default",
  "tools": {
    "allow": "*",
    "deny": []
  },
  "settings": {
    "defaultRoom": "main",
    "defaultSenderId": "owner",
    "defaultSenderName": "User",
    "maxHistory": 200
  }
}
```

### Settings

| Field | Default | Description |
| --- | --- | --- |
| `defaultRoom` | `"main"` | Default room ID (`^[a-zA-Z0-9_-]{1,64}$`) used when `room_id` / `roomId` is omitted. |
| `defaultSenderId` | `"owner"` | Default social actor ID (`^[a-zA-Z0-9_-]{1,64}$`) for incoming local messages when `senderId` is omitted. |
| `defaultSenderName` | `"User"` | Default display name for incoming local messages when `senderName` is omitted. |
| `maxHistory` | `200` | Maximum recent messages retained in app storage (`1`–`5000`). |

## Usage

Send an ordinary local social message via CLI control socket (or from the WebUI **Apps → Local Chat → View** drawer):

```bash
npm start -- apps manage local_main send '{"text":"Hello! How is your evening going?"}'
npm start -- apps manage local_main view '{"roomId":"main","limit":20}'
```

Optional fields for `send`: `roomId`, `senderId`, and `senderName`.

## Catalog & behavior

- Exposes two native operations (`catalog.json`): `send_message` (write; marks `staleActions` and `endsThoughtActions`, supports `drawing:<uuid>` and `voice:<uuid>` media references) and `list_messages` (read-only).
- Maps rooms to canonical private conversations: `local:<accountId>:private:<roomId>`.
- Provides standard capabilities `messaging.sendText`, `messaging.sendLink`, `messaging.sendMedia`, and `messaging.sendVoice`, so peer apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`) can share links and voice clips directly into `local-chat` while respecting operator `tools.allow`/`deny` and ADR-0030 `observe-only` policies.
- Declares a read-only WebUI view (`messages` → `manage('view')`) alongside TUI/WebUI display projection and `read_chat_record` formatting.
- Reload mode is `hot` and `essential` is `false`: configuration updates reload cleanly between thoughts without restarting the daemon.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

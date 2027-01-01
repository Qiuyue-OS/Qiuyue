# Chat App: `local-chat`

English | [简体中文](README.zh.md)

Use private rooms and simulated groups to talk to the same Agent through the CLI or WebUI. This App SDK v3 package shares the Agent's long-term memory, continuing state and single attention stream across all rooms.

> Every message, including one sent as the operator, is an ordinary **Social Request** (ADR-0003). Use the administrative CLI or WebUI to pause, resume, edit the persona, change settings or manage memory. Messages sent while paused are saved for later.

## Prerequisites

- Repository root prepared with the Node.js version in [`.nvmrc`](../../.nvmrc):
  ```bash
  npm ci && npm run build
  ```
- Local Chat needs no external bot account or bot token. The Agent uses your configured model for replies and image understanding.

## Install

From the repository root:

```bash
npm run app:install -- local-chat
```

This builds `output/apps/local-chat/` and updates `apps/local-chat/` safely in place. Pass `--dir <path>` if your `config.json` uses a custom `appsDirectory`.

To copy a build by hand instead, see [Building without installing](../../docs/apps.md#building-without-installing-npm-run-buildapps). A hand-copied package has no install record, so **Update official apps** does not offer its updates.

## Configure

Start the WebUI (`npm start -- webui --config config.json`) and add an instance under **Apps → Apps & accounts → Add instance**, or add an entry under `apps` in `config.json`:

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
| `identityName` | `"Digital Life"` | Optional name for literal `@name` mentions in direct CLI messages. Set this to your custom resident name or use `addressed: true`. The WebUI recognizes the configured `identity.name` automatically. |
| `maxHistory` | `200` | Maximum recent messages retained in app storage (`1`–`5000`). |

## Try it in the WebUI

With the daemon running, open **Conversations**. If upgrading, first update and reload `local-chat` to version 1.2.0 or later in **Apps & accounts**.

1. Open the pinned private chat. Select its title to temporarily change your nickname. Send a message or choose, drop or paste an image.
2. Select **New local group** in the conversation list. Choose an account if you have several, enter a name and select **Create group**. The group opens in place and stays in the list, and creating it sends no message.
3. Above the composer, switch between Alice, Bob and Me, or edit their names and distinct sender IDs. Send a few lines with **@Mention** off, then switch it on and ask a question.
4. Open **Thought X-Ray** for up to five recent thoughts across rooms. Inspect spontaneous recall, active habits, practices, impressions, pursuits, tools and newly written memories. Select a memory title for its evidence. The drawer uses structured summaries and omits model reasoning, raw tool arguments and image bytes.

Group chatter waits for `limits.groupDebounceMs` or `limits.groupMaxDelayMs`. A completed thought may stay silent. Rest holds ordinary group messages for a later `rest_backlog`. An addressed message can preempt an unfinished decision in an Engaged Conversation. The status distinguishes silence, pause, an error and an unconfirmed action. Each conversation keeps its own draft. If delivery is unconfirmed, check the conversation before sending again.

## CLI and room types

```bash
npm start -- apps manage local_main send '{"text":"I like tea."}'
npm start -- apps manage local_main send '{"roomId":"cafe_group","roomType":"group","senderId":"alice","senderName":"Alice","text":"Tea?"}'
npm start -- apps manage local_main send '{"roomId":"cafe_group","senderId":"bob","senderName":"Bob","text":"Coffee!"}'
npm start -- apps manage local_main send '{"roomId":"cafe_group","addressed":true,"text":"What would you pick?"}'
npm start -- apps manage local_main view '{"roomId":"cafe_group","limit":20}'
```

- `defaultRoom` is private. A room ID keeps its type after its first message. Private messages always count as addressed. Each group speaker has a distinct person reference such as `local:user:alice`.
- Native `send_message` and read-only `list_messages` infer the type from `room_id`. Set `room_type` when opening a group. Conflicts are rejected. Unknown targets are checked against both possible types before dispatch (ADR-0030).
- `messaging.sendText`, `sendLink`, `sendMedia` and `sendVoice` accept `local:<accountId>:private:<roomId>` and `local:<accountId>:group:<roomId>`. Replies can show a `drawing:<uuid>` thumbnail or play a saved `voice:<uuid>` clip.
- The read-only `messages` view returns `roomDetails` and newest-first items. Use `roomId: "*"` to inspect all rooms. Configuration changes support hot reload. After upgrading the host and the App together, rebuild and restart the daemon and WebUI.

## Images and history

The authenticated WebUI stages up to four PNG, JPEG, WebP or GIF files per message. Each `POST /api/apps/:instanceId/composer/uploads` accepts JSON with the composer `binding`, `mimeType`, `dataBase64` and optional `filename` (8 MiB JSON, 5 MiB decoded). Files still unclaimed after ten minutes are removed: the App checks at startup and every minute, and each new upload checks too. Only `uploadTokens` and social fields go through `POST /api/apps/:instanceId/composer` to the daemon.

The App moves claimed files from `.staging/` into `uploads/` under its private data directory. Events hold references. The model sees native images, which fold after the thought and can be reopened using `view_event_image` while the source event is retained. `maxHistory` limits the recent list, independently of evidence retention.

Weakening, retiring or correcting a memory leaves messages and uploads intact. On startup the App deletes an upload it recorded once the message that held it is gone. Uploads have no additional thumbnails.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```

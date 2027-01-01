# App labels and account setup

Apps can provide the text shown in the management shell through the optional
`management` field in `app.json`. The shell validates this data during static
discovery and can use it while the daemon is stopped. It does not import the
installed package's entry point.

These features need `@qiuyue-os/app-sdk` 0.3.0 or later. Enum labels and the
translation check need 0.4.0. Action titles in `contributes`, action summaries
and text details need 0.5.0. See [SDK versions](../sdk/app-sdk/README.md#versions)
for what npm serves and how to build the SDK from this repository.

## Static labels

A chat App could include this fragment in its manifest.

```json
{
  "management": {
    "nameZh": "示例聊天",
    "descriptionZh": "接入示例会话。",
    "label": { "en": "Example", "zh": "示例" },
    "operations": {
      "postReply": { "en": "Post reply", "zh": "回复消息" }
    },
    "account": {
      "placeholder": { "en": "Example ID", "zh": "示例账号" },
      "help": { "en": "Copy the ID from your profile.", "zh": "从个人资料复制账号。" },
      "invalidError": { "en": "Check the account ID.", "zh": "请核对账号。" }
    },
    "fieldsZh": {
      "channels.id": { "title": "频道标识", "description": "从频道设置中复制。" }
    },
    "serviceHint": { "en": "Needs a running Example server.", "zh": "需要先运行示例服务器。" }
  }
}
```

- `label` is the short App name. `operations` maps bare operation names to
  labels. The host adds the instance name or position when needed. Labels
  describe intent. The action ledger supplies the outcome.
- `nameZh` and `descriptionZh` supplement the manifest name and description.
  `fieldsZh` supplements JSON Schema text. Use dotted paths for nested fields
  and skip array indices. An empty description hides the default description.
- An account guide, `management.account`, requires `placeholder`, `help` and
  `invalidError`. An optional `secretPlaceholder` can describe the value format.
  Each is an English and Chinese pair, and no other key is accepted there.
- `management.serviceHint` is a separate English and Chinese pair for a service
  the App depends on. It sits directly under `management`. WebUI marks the App
  **External service** and shows the text when the operator adds an instance.
- This text cannot grant permissions, mark an operation as a confirmed send,
  declare a token destination or add a WebUI endpoint. Runtime Apps use
  `ctx.display` to project messages and `ctx.manage` for instance commands.

## Action log

Supply a bilingual title for each operation in `app.json`. For example, a
bookmarking App might have a tool called `star_post`.

```json
{
  "contributes": {
    "operations": [
      { "id": "star_post", "title": { "en": "Star post", "zh": "收藏动态" } }
    ]
  }
}
```

Use the bare operation name, without an instance prefix. Validation merges
`contributes.operations` into `management.operations`. The combined map can
hold 512 names. A name present in both places must have identical labels.
Declaring a label leaves tool registration and permissions unchanged.

To show which post an action concerns, register an instance-scoped display
hook in `setup`. Here `publicTitles` is the App's local map of post IDs to
titles approved for the operator's log. The callback runs synchronously.

```ts
ctx.display({
  action(operation, args) {
    if (operation !== 'star_post' || typeof args.postId !== 'string') return
    const target = publicTitles.get(args.postId)
    if (target) return { activity: { target } }
  },
})
```

The host keeps up to 120 characters per language for `activity.title`,
256 for `target` and 1,000 for `summary`. It accepts up to eight `media`
parts of kind `image`, `face`, `record`, `video`, `file`, `card` or
`attachment`. Saved previews omit external URLs. For a chat send, return `message` with
`direction: 'outgoing'` and the visible `parts`. Keep credentials, private
quotes, native request objects and unverified delivery claims out of all
display fields. The host supplies time and status from the action ledger.
An unknown outcome remains unconfirmed. `ctx.actionCaption` formats chat
records for the Agent, while `ctx.display` controls the operator presentation.

The operator can review saved action summaries after a restart or while the
daemon is offline. Viewing a saved entry requires no App code. In the live
feed an explicit tool-call link lets the UI show an action once and retain
the related tool information under technical details. The feed preserves
separate receipts and a tool error following a successful action. Independent
calls stay separate even when they have the same name and timestamp. Older records
may lack both the link and a saved summary.

## Text details

A `list` view can open a paginated reader. Give each item a safe relative
path as its `id`. This example uses a fixed list in memory.

```json
{
  "contributes": {
    "views": [{
      "id": "notes", "title": "Notes", "titleZh": "笔记", "layout": "list",
      "manageCommand": "view",
      "detail": { "kind": "text", "manageCommand": "read" }
    }]
  }
}
```

```ts
const notes = new Map([['notes/first.md', '# First note']])
ctx.manage('view', () => ({
  items: [...notes.keys()].map(path => ({ id: path, title: path })),
  total: notes.size,
}), { readOnly: true })
ctx.manage('read', ({ path, offset = 0, limit = 4096 }) => {
  const text = notes.get(path)
  if (text === undefined) throw new Error('Note unavailable')
  const content = text.slice(offset, offset + limit)
  const end = offset + content.length
  return {
    path, content, totalChars: text.length, bytes: Buffer.byteLength(text),
    truncated: end < text.length, nextOffset: end < text.length ? end : null,
  }
}, { readOnly: true })
```

The reader calls `read` through the daemon and uses `nextOffset` for the
next page. It renders `.md` as Markdown. Always verify the requested path
belongs to this instance, including when the caller supplies it directly.

## Settings in English and Chinese

WebUI uses the operator's `uiLanguage` for both new and existing instances.
Put English titles and help in `configSchema`. Supply Chinese text in
`management.fieldsZh`, including a separate entry for each group and each
child field. For an array of objects, use paths such as `channels.id`.
Without a Chinese title or description, that piece of text falls back to
the schema. A missing schema title falls back to the property name.

For a string enum, put `enumLabels` next to `enum` on the field itself.

```json
{
  "management": {
    "fieldsZh": { "mode": { "title": "同步方式" } }
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "mode": {
        "type": "string",
        "title": "Sync mode",
        "enum": ["auto", "manual"],
        "enumLabels": {
          "auto": { "en": "Automatic", "zh": "自动" },
          "manual": { "en": "Manual", "zh": "手动" }
        }
      }
    }
  }
}
```

Selecting “手动” saves `"manual"`. The enum controls the order and allowed
values. Each label must refer to a declared value and contain both languages.
An option without a label displays its stored value. Older WebUI versions
also display the stored values.

To catch missing text in an App's tests, check the validated manifest with
the SDK. The check returns dotted field paths for missing titles, missing
Chinese help, or unlabeled string choices. Translation coverage is optional at
install time.

```ts
import assert from 'node:assert/strict';
import { missingAppFieldTranslations, validateAppManifest } from '@qiuyue-os/app-sdk';
import manifest from './app.json' with { type: 'json' };

assert.deepEqual(missingAppFieldTranslations(validateAppManifest(manifest)), []);
```

## Before the first instance exists

The SDK defines `AppSetupProbe` for checking a **pasted** credential and sending
one fixed connection test. `AppSetupScan` supplies a QR binding protocol. Both
are operator interfaces. Neither is a model tool, and neither receives the
credential store. A setup request is confined to the reviewed HTTPS origin.
The host sets deadlines, disallows redirects and checks pause and account
identity before a test send. An unconfirmed result stays unknown.

WebUI serves these setup routes only over a local connection, where the
browser connects from a loopback address using `localhost`, `127.0.0.1` or
`[::1]`. A container sees the Docker gateway as the client instead. The shipped
installer and Compose file publish the page on the host's `127.0.0.1` only and
set `QIUYUE_PUBLISHED_ON_LOOPBACK=1`, and the routes then also accept that
gateway (`src/local-peer.ts`). Every other requirement stays. See the
[conditions](usage.md#features-that-need-a-local-connection).

The platform implementations live beside the corresponding App in
`packages/<id>/account-setup.ts` and `account-form.json`. Only the explicit
distribution build list in `src/webui/account-providers.mjs` and
`src/webui/bundled-management.mjs` supplies setup protocols and forms.
`npm run build` bundles them into the shell. Installing or updating an App
does not replace those trusted protocols. A distribution adding a new one
must review the provider and its fixed origin, include it in both lists,
rebuild the shell and check the operator route inventory. Independently
installed Apps can always use manual credential setup and static help.

The shell owns cancellation, session expiry, profile binding, package
integrity, configuration revisions, credential storage and rollback. A scan
may save a new instance only if the official package still matches its
installation record and the profile has not changed. The setup code never
runs as part of static discovery or validation. These rules preserve
[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md) and
[ADR-0008](adr/0008-preserve-unknown-action-outcomes.md).

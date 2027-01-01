# Message identity and evidence in App SDK v3

The optional [message interfaces](../sdk/app-sdk/src/messages.ts) let a chat App interpret its own native events and receipts. The host stores the resulting relationships when it saves the event or action. Reading the history after an upgrade or during downtime requires no installed App code.

## Declare a projector

Register one projector during setup on an account-bound instance. Return `undefined` for unrelated operations. The following example describes a service where an incoming post carries a copy of a previous post in `parent`. Publishing an album returns an array of new IDs in `accepted`.

```ts
ctx.messages?.({
  event(event) {
    if (!event.conversation) return
    if (event.kind === 'notice:removed' && event.messageId) return { type: 'retract' }
    if (event.kind !== 'message') return
    const parent = event.payload?.parent as { key?: string } | undefined
    return {
      type: 'message',
      quotes: parent?.key ? [{ messageId: parent.key, copies: [['parent']] }] : [],
      semanticText: event.text,
    }
  },
  action(operation) {
    if (operation === 'star') return { effect: 'reaction' }
    if (operation !== 'publishAlbum') return
    return {
      effect: 'send',
      receipt(value) {
        const result = value as { accepted?: string[] }
        return { ids: result?.accepted ?? [] }
      },
    }
  },
})
```

- Use an opaque string for each native `messageId`. Pass the edited or retracted message's ID on an edit or retraction. The same projection applies to `ctx.publish` and `ctx.publishBacklog`. An individual event can supply `message` directly instead. In a callback carrying a snapshot, `snapshotOwn` describes the original author independently of the actor who triggered the callback.
- A quote identifies a message **within the same canonical conversation**. Check native topic, channel and account identity before emitting it. The first quote is the immediate parent. Additional entries can describe copies nested under it. Use `own` when the quoted author is known. Keep the sender's own words separate from quoted text both in `text` and in the optional `semanticText`. Supply display-only attachment descriptions in `attachments`. A description cannot authorize a media download.
- A copy path contains object keys and numeric array indices from the root of the payload, saved request, or returned result. Declare the exact copied subtrees. For example, `[['blocks', 2, 'snapshot']]` identifies a snapshot inside the third block. Do not declare an opaque routing or recipient ID as copied text. Return the reference in `quotes` even when the platform supplies no copied text.
- Use `effect: 'edit'` and `targetId` when updating an earlier message. Only sends can add to the confirmed send history. A capability implemented without native dispatch can declare its capability ID in `action`. For a capability delegating to a native operation, the actual dispatch determines the sending instance, conversation and native IDs. Keep any included native receipt intact when nesting it in a wrapper.
- Each projected ID remains subject to the ledger outcome. Unknown results can be shown as unverified and never authorize an automatic retry. A successful audited resolution can confirm an existing receipt. The App still supplies its target before sending for policy enforcement. A service that learns a canonical room ID on first send should update its cache before returning.
- Use `ctx.history.latestMessageId?.(room)` for the latest message ID and `ctx.history.hasSentMessage(id, room)` for scoped confirmation. The older `latestConversationMessage` retains its numeric result for lossless decimal integers. Account-wide lookup remains available for older callers.

## Display a retained message

Use [`ChatContent`](../sdk/app-sdk/src/chat-presentation.ts) for rich history. Parse the platform format in the App and share that parser with the live display. For example, a post with a tagged speaker and a photo can return this value from its `event` hook.

```ts
return {
  type: 'message',
  quotes: [{ messageId: parentId }],
  content: {
    body: [{ kind: 'mention', id: speakerId }, ' here is the photo'],
    attachments: [{ kind: 'image', target: photoUrl }],
    cards: [{ title: 'Park guide', url: publicLink, target: coverUrl }],
  },
}
```

- Strings in `body` are literal. Supply inline objects for mentions, emoji and other typed parts. Use an empty array for a photo without a caption. Keep copies of the parent out of `content`. WebUI resolves the first quote within the same conversation and instance.
- The host accepts up to 160 body parts and 64,000 text characters, four cards and ten incoming attachments. Only images and card covers can have private HTTPS fetch targets. Never include media bytes or credentials. [Static host permissions](apps.md#chat-history-presentation) apply on every read, including refreshed URLs.
- A send can supply `content` alongside `effect: 'send'` and `receipt`. Use `drawings` for up to ten gallery references. A drawing preview requires a successful send with a message ID. A saved caption cannot establish delivery.
- The host keeps display data separate from model input, semantic search and receipts. WebUI only reads the saved fields. It can show an incoming event's own text while waiting for its App to migrate older records.

## Interactive chat

An App can offer a composer in the operator's Conversations page. Use `category: "chat"`, `traits.multiInstance: true` and an account trait. The following `app.json` fragment declares a text-only composer with group support.

```json
{
  "defaults": { "lobby": "main", "speaker": "owner", "nickname": "Robin" },
  "configSchema": {
    "type": "object",
    "properties": {
      "lobby": { "type": "string" },
      "speaker": { "type": "string" },
      "nickname": { "type": "string" }
    }
  },
  "contributes": {
    "views": [{
      "id": "messages", "title": "Messages", "titleZh": "消息",
      "layout": "list", "manageCommand": "view"
    }],
    "composer": {
      "protocol": "social-chat-v1", "view": "messages",
      "groups": true, "imageUploads": false, "xray": false,
      "bindings": { "room": "lobby", "senderId": "speaker", "senderName": "nickname" }
    }
  }
}
```

The bindings name three distinct top-level string settings with nonempty defaults. Keep credentials out of these fields. Each default is at most 64 characters. Use letters, digits, underscores and hyphens for room and sender IDs.

Implement the fixed social commands with `ctx.manage` on the running instance.

- `view` returns the read-only message list, newest first. Include `roomId` and `roomType` (`private` or `group`) on each item. Support room selection and pagination.
- `send` accepts `text` and optional `roomId`, `roomType`, `senderId`, `senderName`, `addressed` and `uploadTokens`. Validate them in the App and publish the incoming social event. On acceptance, return `{ ok: true, conversation, messageId, roomId, roomType }`. This acknowledges input and makes no promise of a reply.
- With `groups: true`, `create_group` accepts `{ title }` and returns `{ roomId }`. Store a map of room IDs to [`AppComposerRoom`](../sdk/app-sdk/src/composer.ts) entries under `ctx.storage` key `roomsMeta`. For a newly created empty group, include its account ID, creation time, group type, title and `empty: true`. Creating a room sends no message.
- With `imageUploads: true`, declare an upload [media rule](app-resources.md#media-references). Validate each token and staged image in the instance's `.staging` directory before accepting the message. The WebUI allows up to four images of 5 MiB each and up to 4,000 text characters. See [Local Chat](../packages/local-chat/index.ts) for the upload and recovery workflow.

The WebUI checks that the instance and account still match before dispatch. A composer only accepts [social requests](adr/0003-separate-runtime-control-from-social-requests.md). The operator's `xray` option concerns diagnostic details. Device pairing and Mini Chat stay restricted to the [primary Local Chat private conversation](adr/0037-limited-life-access.md).

## Record sources when presenting history

For a native query with `recordResult: false`, supply `querySources(operation, args, result)` returning `{ eventIds, sent: [{ conversation, messageId }] }`. The host checks retained events against the caller and looks up confirmed sends in the account's canonical conversation. For queries that create a snapshot, keep using `messageReferences` per item.

A `ChatRecordFormatter` can add `sources` to its `ChatRecordPage`. Supply one array of full event or action IDs per line. Give headings an empty list and include all items merged into a line. Only IDs from the query and the retained page participate. The host resolves action evidence. Existing formatters without this field retain the older line-based fallback.

## Upgrading a chat App

Provide synchronous, side-effect-free `event` and `action` projectors for both incoming messages and sends. On the first daemon start with an upgraded App, the host uses those same functions to fill missing display data for that account and instance. They run before the App connects. Do not require a live connection, send requests, or load credentials to interpret a message. Existing display data wins. The host preserves action outcomes and receipt IDs without executing receipt callbacks.

Stop the daemon and back up the database before upgrading. The migration commits batches of 256 rows per stream and saves its version and progress in the database. An interrupted migration resumes at the last commit. Restoring a pre-upgrade snapshot repeats the migration on the next daemon start. Disabled Apps wait until enabled. An App denied history access cannot backfill messages. Only the daemon loads Apps. Offline restore and WebUI never run their projectors.

## Compatibility

The runtime adds `action_messages` and `sent_message_ids` to the life database and saves normalized inbound fields in the existing event source. No offline import of a third-party App is needed. Older rows keep their original data. Legacy readers remain for older receipts and message formats. When reading history the runtime still honors deletion markers saved by older versions. [Memory changes](adr/0042-revise-and-retire-memories-without-erasing-history.md) preserve messages, evidence and action outcomes.

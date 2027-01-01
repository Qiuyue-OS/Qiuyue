# Message identity and evidence in App SDK v3

The optional [message interfaces](../sdk/app-sdk/src/messages.ts) let a chat App interpret its own native events and receipts. The host stores the resulting relationships when it saves the event or action. Reading the history after an upgrade or during downtime requires no installed App code.

Message interfaces need `@qiuyue-os/app-sdk` 0.3.0 or later. Retained rich content needs 0.4.0 and the composer needs 0.5.0. See [SDK versions](../sdk/app-sdk/README.md#versions) for what npm serves and how to build the SDK from this repository.

## Declare a projector

Register one projector during setup on an account-bound instance. Return `undefined` for unrelated operations. The following example describes a service where an incoming post carries a copy of a previous post in `parent`. Publishing an album returns an array of new IDs in `accepted`.

```ts
ctx.messages({
  event(event) {
    if (!event.conversation) return
    if (event.kind === 'notice:removed' && event.messageId) return { type: 'retract' }
    if (event.kind !== 'message') return
    const parent = event.payload?.parent as { key?: string } | undefined
    return {
      type: 'message',
      quotes: parent?.key ? [{ messageId: parent.key }] : [],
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

- Use an opaque string for each native `messageId`. Pass the edited or retracted message's ID on an edit or retraction. The same projection applies to `ctx.publish` and `ctx.publishBacklog`. An individual event can supply `message` directly instead.
- A quote identifies a message **within the same canonical conversation**. Check native topic, channel and account identity before emitting it. The first quote is the immediate parent, including when the platform supplies no copied text. Additional entries can describe the quotes nested under it. Use `own` when the quoted author is known. Keep the sender's own words separate from quoted text both in `text` and in the optional `semanticText`. Supply display-only attachment descriptions in `attachments`. A description cannot authorize a media download.
- Use `effect: 'edit'` and `targetId` when updating an earlier message. Only sends can add to the confirmed send history. A capability implemented without native dispatch can declare its capability ID in `action`. For a capability delegating to a native operation, the actual dispatch determines the sending instance, conversation and native IDs.
- Each projected ID remains subject to the ledger outcome. Unknown results can be shown as unverified and never authorize an automatic retry. A successful audited resolution can confirm an existing receipt. The App still supplies its target before sending for policy enforcement. A service that learns a canonical room ID on first send should update its cache before returning.
- Declare every operation that delivers a chat message. Only a declared `send` appears in conversation history, counts as a reply in the chronicle and can be recognized when someone replies to it. Only a projected event carries quoted-message context.
- Use `ctx.history.latestMessageId(room)` for the latest message ID and `ctx.history.hasSentMessage(id, room)` for scoped confirmation. `hasSentMessage` without a conversation looks across the account.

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
- The host keeps display data separate from model input, semantic search and receipts. WebUI only reads the saved fields. An incoming event saved without them shows its own text.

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

For a native query with `recordResult: false`, supply `querySources(operation, args, result)` returning `{ eventIds, sent: [{ conversation, messageId }] }`; without it the query cites nothing. The host checks retained events against the caller and looks up confirmed sends in the account's canonical conversation. For queries that create a snapshot, keep using `messageReferences` per item.

A `ChatRecordFormatter` can add `sources` to its `ChatRecordPage`. Supply one array of full event or action IDs per line. Give headings an empty list and include all items merged into a line. Only IDs from the query and the retained page participate. The host resolves action evidence. Existing formatters without this field retain the older line-based fallback.

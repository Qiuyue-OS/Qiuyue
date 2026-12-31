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
- A copy path contains object keys and numeric array indices from the root of the payload, saved request, or returned result. Declare the exact copied subtrees. For example, `[['blocks', 2, 'snapshot']]` identifies a snapshot inside the third block. Do not declare an opaque routing or recipient ID as copied text. If the App already declares `chatPresentation.segments.reply` and supplies no event projection, the host recognizes that whole reply segment as a reference at ingestion.
- Use `effect: 'edit'` and `targetId` when updating an earlier message. Only sends can add to the confirmed send history. A capability implemented without native dispatch can declare its capability ID in `action`. For a capability delegating to a native operation, the actual dispatch determines the sending instance, conversation and native IDs. Keep any included native receipt intact when nesting it in a wrapper.
- Each projected ID remains subject to the ledger outcome. Unknown results can be shown as unverified and never authorize an automatic retry. A successful audited resolution can confirm an existing receipt. The App still supplies its target before sending for policy enforcement. A service that learns a canonical room ID on first send should update its cache before returning.
- Use `ctx.history.latestMessageId?.(room)` for the latest message ID and `ctx.history.hasSentMessage(id, room)` for scoped confirmation. The older `latestConversationMessage` retains its numeric result for lossless decimal integers. Account-wide lookup remains available for older callers.

## Record sources when presenting history

For a native query with `recordResult: false`, supply `querySources(operation, args, result)` returning `{ eventIds, sent: [{ conversation, messageId }] }`. The host checks retained events against the caller and looks up confirmed sends in the account's canonical conversation. For queries that create a snapshot, keep using `messageReferences` per item.

A `ChatRecordFormatter` can add `sources` to its `ChatRecordPage`. Supply one array of full event or action IDs per line. Give headings an empty list and include all items merged into a line. Only IDs from the query and the retained page participate. The host resolves action evidence. Existing formatters without this field retain the older line-based fallback.

## Compatibility

The runtime adds `action_messages` and `sent_message_ids` to the life database and saves normalized inbound fields in the existing event source. No offline import of a third-party App is needed. Older rows keep their original data. Legacy readers remain for older receipts and message formats. The runtime's existing explicit removal operation honors declared copies even when the App is absent, preserving separate reply text and action outcomes. These relationships do not grant Apps deletion authority. Weakening, revising or retiring a memory does not remove its evidence. See [ADR-0042](adr/0042-revise-and-retire-memories-without-erasing-history.md) for the separate transition away from permanent memory deletion.

# App resources

An App can prepare an image from a retained event, create a persistent media resource in the background, and send it through another App. Both `call.resources` and `ctx.resources` are optional App SDK v3 interfaces. Check for them before offering tools that depend on them. The definitions live in [resources.ts](../sdk/app-sdk/src/resources.ts).

## Creating a resource

For example, a creative App can take a reference image from an event and create a PNG preview. In this example `renderPreview` is an App-supplied local renderer.

```ts
const assets = ctx.resources
if (!assets) return

ctx.tool({
  name: 'render_preview',
  description: 'Create a preview from one retained event image.',
  parameters: {
    type: 'object',
    required: ['event', 'index'],
    properties: { event: { type: 'string' }, index: { type: 'integer', minimum: 0 } },
  },
  execute({ event, index }, call) {
    const resources = call.resources
    if (!resources) throw new Error('Resource support is unavailable.')
    const reference = resources.image({ id: event, index })
    const id = resources.begin('preview', {
      eventIds: [reference.event.id],
      state: { step: 'render' },
    })
    ctx.background(async signal => {
      try {
        const input = await reference.load(signal)
        const data = await renderPreview(input.data, signal)
        signal.throwIfAborted()
        assets.finish(id, {
          text: 'Preview ready ' + id,
          media: { data, mimeType: 'image/png', filename: 'preview.png' },
        })
      } catch {
        if (!signal.aborted) assets.finish(id, { text: 'Preview unavailable' })
      }
    })
    return { resourceId: id }
  },
})
```

- `image({ id, index })` and `image({ id, url })` use the same image lookup as `view_event_image`. A URL must appear in the retained source. History scope, network permissions, and host fetch checks still apply. Lookup validates the selection synchronously. The deferred loader checks the retained event again before and after reading and stops with its owning App.
- `begin(kind, options)` requires a writable tool. It records the current triggers, any explicit `eventIds`, and any `parents` owned by the same App instance. The ID has the form `resource:<uuid>`. Explicit events enter the thought's sources after the whole list has passed validation. An App with its own existing job format can instead call `sources(eventIds)` for the visible creation sources.
- `pending()` lists only this App instance's unfinished jobs. On restart, reconcile them with local evidence. Preserve uncertainty about remote actions. A pending job alone never authorizes a retry.
- `finish(id, result)` saves optional media and emits one self-origin event with kind `app:<instance>:<kind>`, `payload.resourceId`, and optional `payload.data`. Both changes commit together. Duplicate completions and callbacks for missing jobs return `false`.
- `read(id)` returns the instance's completed media. `uses(id)` returns the recorded action IDs, timestamps and outcomes for that resource. A recorded attempt may have an unknown outcome.
- Pending state and completion metadata each have a 128 KiB JSON limit. Supply at most 20 MiB of media per resource. Keep credentials, external file paths and raw bytes out of JSON. The host stores the media bytes in the life database, separately from action arguments and working context. They count towards snapshot size.

## Collections

To make completed works available in the operator's Gallery, declare a collection in `app.json`. The `kind` matches the first argument to `call.resources.begin`. Pick a unique collection ID and job kind within this App.

```json
{
  "contributes": {
    "collections": [
      { "id": "proofs", "kind": "preview", "title": { "en": "Proofs", "zh": "样图" } }
    ]
  }
}
```

In the preview example above, replace the successful `finish` call with this one.

```ts
assets.finish(id, {
  text: 'Preview ready ' + id,
  media: { data, mimeType: 'image/png', filename: 'preview.png' },
  work: { title: 'Garden plan', description: 'First draft' },
})
```

The optional `work` field opts that completion into the collection. Use a nonempty title of up to 160 characters and an optional description of up to 2,000. The host commits the work, resource and event together. Omitting `work` keeps a normal completion out of the collection.

Call `ctx.resources.list('preview', { query: 'garden', limit: 24, offset: 0 })` to search this instance's titles and descriptions, newest first. Use a query of up to 200 characters and a page size of 1–96. The result contains `items`, `total` and `nextOffset`, which is `null` at the end. An item includes its ID, kind, title, creation time, optional description and optional preview type. The App receives no private source list.

With the collection still declared, the operator can browse saved works even if the App is disabled or the daemon is stopped. The operator can inspect origin IDs and recorded uses and preview verified PNG, JPEG, GIF, WebP, MP3, Ogg, WAV and FLAC content. A collection declaration cannot select another instance's data, a database table or a filesystem directory. Life Snapshots include resource data and collection metadata in the life database. The existing Gallery retains its original file layout and `drawing:` identifiers.

## Media references

Use `contributes.media` to explain an App's existing chat references to the WebUI. Each rule names a unique local prefix. The host constructs the media links. It reserves `resource` for host resources and keeps `voice` bound to Voice TTS. The following fragment describes a producer of short audio clips.

```json
{
  "contributes": {
    "views": [{
      "id": "clips", "title": "Clips", "titleZh": "片段", "layout": "audio",
      "manageCommand": "view", "mediaCommand": "read_media"
    }],
    "media": [
      { "kind": "audio", "prefix": "clip", "view": "clips", "offlineIndex": "clips" }
    ]
  }
}
```

- Audio uses `clip:<uuid>` in this example. Register the view's read-only `mediaCommand` to return an [audio descriptor](../sdk/app-sdk/src/types.ts) for a known ID. For offline playback, store a list of `{ id, ext }` under the optional `offlineIndex` key in `ctx.storage`. Use the full reference as `id` and save the audio as `<uuid>.<ext>` in `ctx.dataDirectory`. An enabled producer with an index can serve verified local files while the daemon is stopped. Ambiguous ownership prevents playback.
- A chat account can declare `{"kind":"upload","prefix":"photo"}`. The form `photo:<instanceId>:<token>` identifies a retained image. Keep the file in the instance's `uploads` directory, include `{ ref }` in the incoming event's `payload.images` array and save `{ messageId, conversation }` under that token in the `uploadOwners` storage map. See [interactive chat](app-messages.md#interactive-chat).
- The built-in Gallery uses `artwork` for saved works. External Apps use the host's `resource:<uuid>` IDs for new collections.

In a composer's read-only view, return attachments in `item.media`. For example, return `media: [{ ref: id, mimeType: "audio/mpeg", filename: "note.mp3" }]` for a recorded audio resource. Supply the MIME type for each `resource:` reference. The host uses it to choose an image or audio control and verifies the original bytes before serving them. A chat view cannot supply a download URL.

In an [action summary](app-onboarding.md#action-log), an image or recording can use a completed work's `resource:<uuid>` as its media part's `url`. The host resolves it to the authenticated collection preview. A private completion without `work` has no collection preview.

For chat playback, the sending App retains outgoing entries in its `messages` storage array. Include `direction: 'outgoing'`, the account as `senderId`, the canonical `conversation`, message `id` and `media: [{ ref }]`. The host checks the corresponding successful action, receipt `message_id` and media reference. A host resource also needs the reference recorded by the ledger through a declared [media field](#receiving-media). An unresolved action cannot authorize playback.

The [paired browser](adr/0037-limited-life-access.md) remains confined to its own private conversation.

## Receiving media

During setup, a sending App declares the argument paths it interprets as media.

```ts
ctx.resources?.fields(['illustration', 'attachments.*.image'])
ctx.encodeMedia(asset => ({
  dataBase64: Buffer.from(asset.data).toString('base64'),
  contentType: asset.mimeType,
  filename: asset.filename,
}))
```

A path starts at an operation's argument object. Each `*` selects array items. These paths apply to operations of the registering instance. Use the same field consistently across operations. For native and peer dispatch, the host resolves declared slots and calls the receiving App's encoder with the original reference in `asset.ref`. A text field can mention a resource without implying it was sent. Custom tools that use `call.action` supply the stable arguments for the ledger and still implement their own dispatch. Applications without declarations retain legacy media handling for pre-existing reference formats.

## Listening for a particular producer

```ts
ctx.resources?.watch(
  { appId: 'camera', instanceId: 'camera_north', kind: 'snapshot' },
  event => refreshIndex(event.id),
)
```

Register subscriptions in setup. The producer App, instance and local event kind must match. The optional listener receives committed events while the subscriber runs. The same declaration lets image and media hooks handle that producer's matching events. The host removes subscriptions when the instance stops. A restricted history policy still applies. Use `ctx.imageViewer` to identify a tool for reopening an attached image. The host retains a bounded single-line hint when archiving the image and can restore that hint without running an App offline.

## Retention and compatibility

Sources document how a resource was created. [Memory changes](adr/0042-revise-and-retire-memories-without-erasing-history.md) leave pending jobs, completed media, their events and recorded uses intact. Each App manages its own caches. The deprecated `ctx.history.subscribeForgotten` hook serves only outstanding cleanup from earlier releases.

The existing [Gallery](adr/0018-draw-apart-from-the-thought-and-send-drawings-by-their-id.md) keeps its `drawing:<uuid>` IDs, original files, thumbnails, catalog, pending jobs and version-checked deletion workflow. The same action ledger records uses of both formats. Old ledgers keep their historical media field interpretation. The host adds the resource table and a nullable list of media references on each action when opening an existing profile.

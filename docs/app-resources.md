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
- `finish(id, result)` saves optional media and emits one self-origin event with kind `app:<instance>:<kind>`, `payload.resourceId`, and optional `payload.data`. Both changes commit together. Duplicate completions and late callbacks for forgotten jobs return `false`.
- `read(id)` returns the instance's completed media. `uses(id)` returns the recorded action IDs, timestamps and outcomes for that resource. A recorded attempt may have an unknown outcome.
- Pending state and completion metadata each have a 128 KiB JSON limit. Supply at most 20 MiB of media per resource. Keep credentials, external file paths and raw bytes out of JSON. The host stores the media bytes in the life database, separately from action arguments and working context. They count towards snapshot size.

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

Forgetting a source follows the saved dependencies into pending jobs, completed media, their completion events and recorded uses. It works even if the producing App has been removed. Independent sources of a derived resource survive. App-owned caches outside this interface still require cleanup through `ctx.history.subscribeForgotten`.

The existing [Gallery](adr/0018-draw-apart-from-the-thought-and-send-drawings-by-their-id.md) keeps its `drawing:<uuid>` IDs, original files, thumbnails, catalog, pending jobs and version-checked deletion workflow. The same action ledger records uses of both formats. Old ledgers keep their historical media field interpretation. The host adds the resource table and a nullable list of media references on each action when opening an existing profile.

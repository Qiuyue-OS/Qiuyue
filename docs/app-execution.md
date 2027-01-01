# App credentials, sequential reads and activity summaries

These interfaces are available to external and built-in Apps. They use the App SDK v3 manifest and tool call. No access to a Kernel object or database is required.

They need `@qiuyue-os/app-sdk` 0.3.0 or later, and live activity declarations need 0.5.0. See [SDK versions](../sdk/app-sdk/README.md#versions) for what npm serves and how to build the SDK from this repository.

## Declare a credential

An App without a platform account can use the same credential settings as an account-bound App. This fragment selects a key by provider and validates its endpoint only for the remote provider.

```json
{
  "id": "books",
  "apiVersion": 3,
  "traits": {
    "credential": {
      "providerField": "backend",
      "providerDefaultEnvs": { "remote": "BOOKS_API_KEY" },
      "aliasField": "keyEnv",
      "precedence": "token-first",
      "policy": "optional",
      "missingDiagnostic": { "remote": "warning" }
    }
  },
  "defaults": { "backend": "local" },
  "configSchema": {
    "type": "object",
    "properties": {
      "backend": { "type": "string", "enum": ["local", "remote"] },
      "keyEnv": { "type": "string", "credential": true },
      "url": { "type": "string" }
    },
    "if": { "properties": { "backend": { "const": "remote" } } },
    "then": { "required": ["url"], "properties": { "url": { "format": "http-url" } } }
  }
}
```

`resolveAppCredential(manifest, tokenEnv, settings)` is a pure SDK function. It returns the effective credential **name**, its fallback, the alias field, the policy and any missing-key diagnostic. During setup, read the credential with `ctx.tokenEnv && ctx.credential(ctx.tokenEnv)`. The operator can override the name per instance. Keep credential values out of settings and tool results.

- `token-first` prefers the top-level override. If omitted, fallback order is the alias field, account default, credential default and provider-specific default.
- `settings-first` prefers the alias. `settings-over-default-token` prefers the alias when the top-level value matches the account default, preserving older configurations.
- `required` checks every enabled instance. `essential` checks only instances marked essential. `optional` supports anonymous access. With an explicit policy, the manager checks required credentials before instance setup and on reload. A failed replacement leaves the running instance in place.
- `missingDiagnostic` sets an offline validation message independently of startup criticality. Use `"warning"`, `"error"`, or a map selected by `providerField`. It cannot downgrade a required credential.
- Settings support `if`, `then` and `else` within the existing schema subset. `http-url` rejects credentials, query parameters and fragments. `http-url-with-query` additionally permits queries. A top-level `profile-directory` setting resolves relative to the configuration directory when loading a profile. `allowEmptyWhenDisabled: true` validates an empty string against the manifest default while the instance is disabled.

## Report reading progress

When a sequential read-only tool advances a stored position, call `call.continuation?.(cursor)` after saving the position. Provide a non-empty opaque string of at most 4096 characters. Use `null` for the last page, a pinned page, a restart or any attempt that did not advance. A saved position can mark the end of a book even when there is no next page.

```ts
ctx.tool({
  name: 'read_book',
  description: 'Read the next page',
  parameters: { type: 'object', properties: { book: { type: 'string' } }, required: ['book'] },
  readOnly: true,
  async execute({ book }, call) {
    const page = await readPage(book, call.signal)
    const entry = call.record('chapter', page.text, {
      activity: { kind: 'reading', title: page.title, firstPage: page.number === 1 }
    })
    ctx.storage.set(book, page.position)
    call.continuation?.(page.nextPosition ?? null)
    return entry
  }
})
```

The host compares cursor fingerprints within the same observation and argument set. A repeated cursor ends continuation. Duplicate calls in the same batch remain blocked. Parallel reads and writes do not receive this method.

## Show a live activity

Declare when the host may show a coarse activity indicator. A reading App could use the following `app.json` fragment.

```json
{
  "contributes": {
    "activities": [
      { "id": "books", "kind": "reading", "operation": "read_book" },
      { "id": "narration", "kind": "speaking", "job": "narrate" }
    ]
  }
}
```

Use a bare `operation` name, the exact job label from `ctx.background(work, 'narrate')`, or both if an operation hands work to a background job. Keep each operation and job label unique within the App. Available kinds are `reading`, `searching`, `drawing`, `speaking`, `writing`, `listening` and `watching`. Limited chat receives only the kind. Keep arguments, private activity details and user names out of job labels.

Use `ctx.activity` to offer an activity at a life wake, `contributes.activities` to indicate work in progress and `call.record` to describe a completed observation. For the operator's action log, see [operation labels and action summaries](app-onboarding.md#action-log).

## Give a record a title

`call.record(kind, result, { activity })` accepts a short `title`, a `kind` of `reading`, `browsing`, `listening`, `watching` or `creating`, and an optional boolean `firstPage`. The Chronicle prefers this title to guesses about the structure of the tool result. Use a title appropriate for display. Never put credentials, private message text or temporary media links in it.

A reading can be considered for the Life feed and away summary only on a successful first page. The host records the actual triggers and checks independent sources, successful processing, autonomous life context and redaction. Chat requests, continuations, uncertain origins and missing or conflicting evidence are excluded. Declare cached origins with `derivedFrom` and referenced evidence with `sourceIds`. A summary does not grant a new audience or alter evidence ownership.

Older stored first pages with a title, zero offset and positive character count remain readable. The management UI can render retained records without loading an App.

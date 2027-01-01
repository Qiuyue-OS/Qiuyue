# `@qiuyue-os/app-sdk`

App SDK v3 (`apiVersion: 3`) TypeScript types and zero-dependency stateless runtime helpers for building **Qiuyue OS** Apps.

## Install

```bash
npm install @qiuyue-os/app-sdk
```

Keep `@qiuyue-os/app-sdk` in `dependencies` when distributing a source-installable Qiuyue OS App (for example via `qiuyue apps install git+https://...`). It has **zero** transitive npm dependencies and uses only Node.js built-in modules (`node:crypto`, `node:net`, `node:path`). Building the SDK from source requires TypeScript and `@types/node` (declared in `devDependencies`).

## Quick Example

```ts
import { defineApp } from '@qiuyue-os/app-sdk';

export default defineApp({
  id: 'hello-world',
  apiVersion: 3,
  name: 'Hello World',
  version: '0.1.0',
  category: 'utility',
  setup(ctx) {
    ctx.tool({
      name: 'say_hello',
      description: 'Return a friendly greeting.',
      readOnly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: 'Person to greet.' },
        },
        required: ['name'],
      },
      execute(args) {
        return { greeting: `Hello, ${String(args.name)}!` };
      },
    });
  },
});
```

## WebUI contributions

Declare `contributes` in the static `app.json`. The WebUI can edit instance settings while the daemon is offline. Views and confirmed operator actions use handlers in the running instance. Only the daemon loads `index.mjs`.

For a chat, reading or creative App, see the [contribution guide](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/apps.md#webui-contributions-contributes) for all fields and limits.

| Goal | Declaration or hook |
| --- | --- |
| Name an operation in diagnostics | `contributes.operations` or `management.operations` |
| Describe a specific action | `ctx.display({ action })` returning `activity` or `message` |
| Indicate current work | `contributes.activities` matches a tool or a named background job |
| Offer text details or audio in a view | `detail` on a list view or `mediaCommand` on an audio view |
| Accept messages from the operator | `contributes.composer` binds an account, defaults and a message view |
| Resolve media or browse saved works | `contributes.media` for references, `contributes.collections` for resource jobs |

### A model editor and a management button

This example lets the operator enter a model ID, save a local bookmark of the active model and see it in a view. It makes no network requests. Save these files in an App directory named `model-notes`.

`app.json`

```json
{
  "id": "model-notes",
  "apiVersion": 3,
  "version": "1.0.0",
  "traits": {
    "multiInstance": false,
    "credential": { "precedence": "token-first", "policy": "optional" }
  },
  "defaults": { "model": "demo", "endpoint": "https://example.org/v1", "label": "Favorite" },
  "configSchema": {
    "type": "object",
    "properties": {
      "model": { "type": "string", "minLength": 1 },
      "endpoint": { "type": "string" },
      "label": { "type": "string", "title": "Bookmark label" }
    }
  },
  "contributes": {
    "models": [{
      "id": "image", "title": { "en": "Image model", "zh": "图像模型" },
      "capability": "image-generation", "protocol": "manual",
      "bindings": { "model": "settings.model", "baseUrl": "settings.endpoint", "credential": "tokenEnv" }
    }],
    "settings": [{ "id": "bookmark", "title": { "en": "Bookmark", "zh": "书签" }, "fields": ["label"] }],
    "views": [{ "id": "saved", "title": "Saved model", "titleZh": "已收藏的模型", "layout": "list", "manageCommand": "view" }],
    "navigation": [{ "id": "open", "title": { "en": "Bookmarks", "zh": "书签" }, "view": "saved" }],
    "widgets": [{ "id": "preview", "title": { "en": "Saved model", "zh": "已收藏的模型" }, "view": "saved" }],
    "actions": [{
      "id": "save", "title": { "en": "Bookmark model", "zh": "收藏模型" },
      "command": "action_bookmark",
      "confirm": { "en": "Replace the bookmark with the active model?", "zh": "用当前生效的模型替换书签？" }
    }]
  }
}
```

`index.mjs`

```js
export default {
  id: 'model-notes',
  apiVersion: 3,
  setup(ctx) {
    ctx.manage('view', () => {
      const saved = ctx.storage.get('bookmark');
      const items = saved ? [{ id: 'saved', title: saved, subtitle: ctx.settings.label }] : [];
      return { items, total: items.length };
    }, { readOnly: true });
    ctx.manage('action_bookmark', () => {
      ctx.storage.set('bookmark', ctx.settings.model);
    }, { readOnly: false });
  },
};
```

Enable the instance, save and reload it before selecting **Bookmark model**. The model editor and the App form update the same `apps["model-notes"].settings`.

For endpoints that support model discovery, use `protocol: "openai-compatible"`. The operator saves the URL and credential name explicitly before listing models. Keep API keys in the credential store and bind only the credential name through `tokenEnv`.

### Describe an action

Suppose an App already registers `star_post`. Add this field to `app.json` so the operator sees a localized operation name. The host merges the labels with `management.operations`. An operation name can have only one translation pair.

```json
{
  "contributes": {
    "operations": [{ "id": "star_post", "title": { "en": "Star post", "zh": "收藏动态" } }]
  }
}
```

In `setup(ctx)`, return a short summary from an App-owned map of public titles. This synchronous callback can also provide a bilingual `title` and `media` parts.

```ts
ctx.display({
  action(operation, args) {
    if (operation !== 'star_post' || typeof args.postId !== 'string') return
    const target = publicTitles.get(args.postId)
    if (target) return { activity: { target } }
  },
})
```

Keep credentials and private material out of display fields. For a chat send use `message` with the visible message parts. The host records the outcome independently and can show saved entries offline. Only an explicit link lets diagnostics fold a tool call into its action. The `actions` declaration in the model example creates an operator button.

## App guides

- [Message IDs, quotes, edits and receipts](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-messages.md) covers `ctx.messages`, the social composer, scoped history and record sources.
- [App resources](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-resources.md) covers `ctx.resources`, `call.resources`, media references and persistent collections.
- [Credentials, sequential reads and activity summaries](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-execution.md) covers `resolveAppCredential`, `call.continuation`, `call.record` and live activity indicators.
- [Labels and account setup](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-onboarding.md) covers action summaries, text details, static `management` metadata and operator-only setup.

## Exports

- WebUI contribution types include `AppContributions`, `AppModelContribution`, `AppSettingsContribution`, `AppViewLinkContribution`, `AppActionContribution`, `AppOperationContribution`, `AppActivityContribution`, `AppMediaReferenceContribution`, `AppComposerContribution`, `AppCollectionContribution` and `AppLabel`.
- Related types include `ActionActivity`, `AppActivityKind`, `AppComposerRoom`, `AppResourceWork` and `AppResourceQuery`. Use `isAppActivityKind` to validate the kind of a presence signal.
- **App authoring & traits:** `defineApp`, `AppDefinition`, `AppManifest`, `AppTraits`, `AppAccountTrait`, `AppCredentialTrait`, `AppCredentialPolicy`, `AppCredentialPrecedence`, `AppContext`, `AppTool` (with optional `executionMode`), `AppCall`, `Action` (with optional `chatAction`), `AppNativeCatalog`, `AppCapabilityHandler`, `AppQuota`, `AppDeclarativeView` (with optional `mediaCommand`), `AppDeclarativeViewData`, `AppDeclarativeViewItem` (with optional `mediaId`), `AppMediaDescriptor`
- **Action outcome errors (ADR-0008):** `ActionNotDispatchedError`, `NativeApiError`, `isActionNotDispatched`, `isNativeApiError`, `definitelyFailed`, `nativeErrorResult`
- **Canonical identity (ADR-0001):** `conversationRef`, `parseConversationRef`, `requireConversationRef`, `personRef`, `parsePersonRef`, `validateSource`
- **Manifest, catalog & permissions:** `catalogOperation`, `formatAppToolName`, `permitsOperation`, `validAppId`, `validateAppManifest`, `validateAppCatalog`, `sanitizeToolSchema`, `VALID_CREDENTIAL_POLICIES`, `VALID_CREDENTIAL_PRECEDENCES`
- **Chat records & display:** `formatChatRecordLegend`, `recordClock`, `recordDay`, `recordOffset`, `recordDetails`, `clipRecordText`, `emojiLabel`, `actionOperation`, `displayImageUrl`, `displayTextParts`, `sanitizeDisplayMessage`, `eventRef`, `digest`
- **Semantic vector helpers:** `unit`, `closestLine`, `Line`, `SemanticSource`

## License

MIT

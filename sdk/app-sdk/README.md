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

## App guides

- [Message IDs, quotes, edits and receipts](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-messages.md) covers `ctx.messages`, scoped history and record sources.
- [App resources](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-resources.md) covers `ctx.resources`, `call.resources` and media handling.
- [Credentials, sequential reads and activity summaries](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-execution.md) covers `resolveAppCredential`, `call.continuation` and `call.record`.
- [Labels and account setup](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/app-onboarding.md) covers static `management` metadata and operator-only setup.

## Exports

- **App authoring & traits:** `defineApp`, `AppDefinition`, `AppManifest`, `AppTraits`, `AppAccountTrait`, `AppCredentialTrait`, `AppCredentialPolicy`, `AppCredentialPrecedence`, `AppContext`, `AppTool` (with optional `executionMode`), `AppCall`, `Action` (with optional `chatAction`), `AppNativeCatalog`, `AppCapabilityHandler`, `AppQuota`, `AppDeclarativeView` (with optional `mediaCommand`), `AppDeclarativeViewData`, `AppDeclarativeViewItem` (with optional `mediaId`), `AppMediaDescriptor`
- **Action outcome errors (ADR-0008):** `ActionNotDispatchedError`, `NativeApiError`, `isActionNotDispatched`, `isNativeApiError`, `definitelyFailed`, `nativeErrorResult`
- **Canonical identity (ADR-0001):** `conversationRef`, `parseConversationRef`, `requireConversationRef`, `personRef`, `parsePersonRef`, `validateSource`
- **Manifest, catalog & permissions:** `catalogOperation`, `formatAppToolName`, `permitsOperation`, `validAppId`, `validateAppManifest`, `validateAppCatalog`, `sanitizeToolSchema`, `VALID_CREDENTIAL_POLICIES`, `VALID_CREDENTIAL_PRECEDENCES`
- **Chat records & display:** `formatChatRecordLegend`, `recordClock`, `recordDay`, `recordOffset`, `recordDetails`, `clipRecordText`, `emojiLabel`, `actionOperation`, `displayImageUrl`, `displayTextParts`, `sanitizeDisplayMessage`, `eventRef`, `digest`
- **Semantic vector helpers:** `unit`, `closestLine`, `Line`, `SemanticSource`

## License

MIT

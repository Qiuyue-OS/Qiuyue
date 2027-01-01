import type * as sdk from '@qiuyue-os/app-sdk';

// Compile these consumer examples in the test project without executing them in the test runner.
({
  id: 'clip-1',
  title: 'Greeting',
  mediaId: 'clip-1',
} satisfies sdk.AppDeclarativeViewItem);
({
  path: 'clips/clip-1.mp3',
  kind: 'audio',
  ext: 'mp3',
  mimeType: 'audio/mpeg',
} satisfies sdk.AppMediaDescriptor);
({
  id: 'act-1',
  key: 'reply-1',
  fingerprint: 'fp-1',
  kind: 'reply',
  args: {},
  sources: [],
  status: 'success',
  result: null,
  createdAt: 0,
  chatAction: true,
} satisfies sdk.Action);
({
  name: 'read',
  description: 'Read item',
  parameters: { type: 'object' },
  readOnly: true,
  executionMode: 'parallel',
  execute: () => null,
} satisfies sdk.AppTool);

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import * as sdk from '@qiuyue-os/app-sdk';
import * as hostManifest from '../src/app-manifest.js';
import * as hostSdk from '../src/app-sdk.js';

const sdkRoot = resolve(process.cwd(), 'sdk/app-sdk');

test('@qiuyue-os/app-sdk package manifest is publishable with zero external runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(sdkRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.name, '@qiuyue-os/app-sdk');
  assert.equal(pkg.license, 'MIT');
  assert.equal((pkg.publishConfig as Record<string, unknown>)?.access, 'public');
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'git+https://github.com/Qiuyue-OS/Qiuyue.git',
    directory: 'sdk/app-sdk',
  });
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.equal((pkg.scripts as Record<string, unknown>)?.prepack, 'npm run build');
  assert.ok(existsSync(join(sdkRoot, 'LICENSE')));
  assert.ok(existsSync(join(sdkRoot, 'README.md')));
  assert.ok(existsSync(join(sdkRoot, 'dist/index.js')));
  assert.ok(existsSync(join(sdkRoot, 'dist/index.d.ts')));
});

test('@qiuyue-os/app-sdk sources import only relative modules and node:* built-ins', () => {
  const srcDir = join(sdkRoot, 'src');
  const files = readdirSync(srcDir).filter(name => name.endsWith('.ts'));
  assert.ok(files.length >= 8);
  const importPattern = /\b(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]/g;
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), 'utf8');
    for (const match of content.matchAll(importPattern)) {
      const spec = match[1]!;
      assert.ok(
        spec.startsWith('./') || spec.startsWith('node:'),
        `sdk/app-sdk/src/${file} must not import external or repo-internal specifier "${spec}"`,
      );
    }
  }
});

test('src/app-sdk.ts re-exports the exact @qiuyue-os/app-sdk runtime surface', () => {
  assert.deepEqual(Object.keys(hostSdk).sort(), Object.keys(sdk).sort());
  assert.equal(hostSdk.defineApp, sdk.defineApp);
  assert.equal(hostSdk.ActionNotDispatchedError, sdk.ActionNotDispatchedError);
  assert.equal(hostSdk.NativeApiError, sdk.NativeApiError);
  assert.equal(hostSdk.conversationRef, sdk.conversationRef);
  assert.equal(hostSdk.personRef, sdk.personRef);
  assert.equal(hostSdk.validateAppManifest, sdk.validateAppManifest);
  assert.equal(hostManifest.validateAppManifest, sdk.validateAppManifest);
  assert.equal(hostManifest.VALID_CREDENTIAL_POLICIES, sdk.VALID_CREDENTIAL_POLICIES);
  assert.equal(hostManifest.VALID_CREDENTIAL_PRECEDENCES, sdk.VALID_CREDENTIAL_PRECEDENCES);
  assert.deepEqual(sdk.VALID_CREDENTIAL_POLICIES, ['optional', 'essential', 'required']);
  assert.deepEqual(sdk.VALID_CREDENTIAL_PRECEDENCES, ['token-first', 'settings-first', 'settings-over-default-token']);
  assert.equal(sdk.validateAppManifest({ id: 'sample-app', apiVersion: 3 }).id, 'sample-app');
  assert.throws(() => sdk.validateAppManifest({ id: 'Bad_ID', apiVersion: 3 }), /must match/);
  assert.equal(hostSdk.formatAppToolName, sdk.formatAppToolName);
  assert.equal(hostSdk.permitsOperation, sdk.permitsOperation);
  assert.equal(hostSdk.validateAppCatalog, sdk.validateAppCatalog);
  assert.equal(hostSdk.catalogOperation, sdk.catalogOperation);
  assert.equal(hostSdk.sanitizeToolSchema, sdk.sanitizeToolSchema);
  assert.equal(hostSdk.recordClock, sdk.recordClock);
  assert.equal(hostSdk.formatChatRecordLegend, sdk.formatChatRecordLegend);
  assert.equal(hostSdk.displayImageUrl, sdk.displayImageUrl);
  assert.equal(hostSdk.closestLine, sdk.closestLine);

  const projected = sdk.catalogOperation({
    actions: [{
      name: 'lookup',
      summary: 'Look up a record.',
      readOnly: true,
      review: true,
      inputSchema: { type: 'object', properties: {} },
    }],
  }, 'lookup');
  assert.deepEqual(projected, {
    name: 'lookup',
    description: 'Look up a record.',
    parameters: { type: 'object', properties: {} },
    readOnly: true,
    review: true,
  });
  assert.throws(() => sdk.catalogOperation({ actions: [] }, 'missing'), /missing operation/);

  const legend = sdk.formatChatRecordLegend({
    conversation: 'local:room:demo',
    people: ['me', 'Alice'],
    timeZone: 'UTC',
    referenceAt: Date.UTC(2026, 0, 1, 12, 0, 0),
  });
  assert.equal(
    legend,
    'Conversation: local:room:demo. People: me, Alice; "me" is you. Times are +00:00 (UTC). #xxxxxxxx refs can be cited as sources and opened with read_event or view_event_image.',
  );

  const credentialTrait: sdk.AppCredentialTrait = {
    aliasField: 'apiKeyEnv',
    defaultEnv: 'DEMO_API_KEY',
    providerField: 'provider',
    providerDefaultEnvs: { primary: 'DEMO_API_KEY', alt: 'DEMO_ALT_KEY' },
    precedence: 'settings-over-default-token',
    policy: 'essential',
  };
  const declarativeView: sdk.AppDeclarativeView = {
    id: 'clips',
    title: 'Audio Clips',
    layout: 'audio',
    manageCommand: 'view',
    mediaCommand: 'read_media',
  };
  const manifestWithContracts = sdk.validateAppManifest({
    id: 'media-demo',
    apiVersion: 3,
    traits: { credential: credentialTrait },
    views: [declarativeView],
    configSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['primary', 'alt'] },
        apiKeyEnv: { type: 'string', credential: true },
      },
    },
  }, 'media-demo');
  assert.deepEqual(manifestWithContracts.traits?.credential, credentialTrait);
  assert.equal(manifestWithContracts.views?.[0]?.mediaCommand, 'read_media');

  assert.throws(
    () => sdk.validateAppManifest({
      id: 'bad-media',
      apiVersion: 3,
      views: [{ id: 'clips', title: 'Clips', layout: 'audio', manageCommand: 'view', mediaCommand: 'delete_media' }],
    }),
    /mediaCommand must match/,
  );
  assert.throws(
    () => sdk.validateAppManifest({
      id: 'bad-cred',
      apiVersion: 3,
      traits: { credential: { aliasField: 'apiKeyEnv', policy: 'optional' } },
      configSchema: { type: 'object', properties: { apiKeyEnv: { type: 'string' } } },
    }),
    /credential: true/,
  );

  const viewItem: sdk.AppDeclarativeViewItem = {
    id: 'clip-1',
    title: 'Greeting',
    mediaId: 'clip-1',
  };
  const mediaDescriptor: sdk.AppMediaDescriptor = {
    path: 'clips/clip-1.mp3',
    kind: 'audio',
    ext: 'mp3',
    mimeType: 'audio/mpeg',
  };
  const actionSample: sdk.Action = {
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
  };
  const toolSample: sdk.AppTool = {
    name: 'read',
    description: 'Read item',
    parameters: { type: 'object' },
    readOnly: true,
    executionMode: 'parallel',
    execute: () => null,
  };
  assert.equal(viewItem.mediaId, 'clip-1');
  assert.equal(mediaDescriptor.kind, 'audio');
  assert.equal(actionSample.chatAction, true);
  assert.equal(toolSample.executionMode, 'parallel');

  const readme = readFileSync(join(sdkRoot, 'README.md'), 'utf8');
  for (const symbol of [
    '`catalogOperation`',
    '`formatChatRecordLegend`',
    '`AppCredentialTrait`',
    '`AppCredentialPolicy`',
    '`AppCredentialPrecedence`',
    '`VALID_CREDENTIAL_POLICIES`',
    '`VALID_CREDENTIAL_PRECEDENCES`',
    '`AppDeclarativeView`',
    '`mediaCommand`',
    '`AppDeclarativeViewItem`',
    '`mediaId`',
    '`AppMediaDescriptor`',
    '`executionMode`',
    '`chatAction`',
  ]) {
    assert.ok(readme.includes(symbol), `sdk/app-sdk/README.md must document ${symbol}`);
  }
});

test('chat presentation validates static selectors, avatar templates and image origins', () => {
  const manifest = { id: 'example', apiVersion: 3, category: 'chat', traits: { account: { platform: 'example' } } };
  const rules = {
    imageHosts: ['images.example.org'],
    avatars: { user: 'https://images.example.org/{accountId}/{id}' },
    segments: {
      path: 'post.blocks', kindField: 'format', imageKinds: ['photo'], imageFields: ['preview.src'],
      textKind: 'caption', textField: 'body', drawingField: 'asset', imageMarkers: ['<pic>'],
    },
  };
  const parsed = sdk.validateAppManifest({ ...manifest, chatPresentation: rules }).chatPresentation!;
  assert.deepEqual(parsed, rules);
  assert.equal(sdk.chatAvatarTarget(parsed, 'user', 'account', 'person', 'group'), 'https://images.example.org/account/person');
  assert.equal(sdk.chatAvatarTarget(parsed, 'user', 'account', 'thread:one', 'private'), undefined);
  const post = { blocks: [
    { format: 'photo', preview: { src: 'https://images.example.org/test' }, asset: 'drawing:fixture' },
    { format: 'caption', body: 'hello' },
  ] };
  const photos = sdk.chatAttachments(parsed, { post });
  assert.equal(photos[0]?.target, 'https://images.example.org/test');
  assert.equal(sdk.chatImageOnly(parsed, '<pic>', photos), true);
  assert.equal(sdk.chatImageOnly(parsed, '<pic> hello', photos), false);
  assert.deepEqual(sdk.chatSendContent(parsed, { post }), { caption: 'hello', drawings: ['drawing:fixture'] });
  for (const chatPresentation of [
    { linkHosts: ['*.example.org'] },
    { refreshCommand: 'send_image' },
    { ...rules, imageHosts: ['*.example.org'] },
    { ...rules, avatars: { user: 'https://{id}.example.org/file' } },
    { ...rules, segments: { ...rules.segments, refreshCommand: 'send_image' } },
    { ...rules, avatars: { user: 'https://unlisted.example.org/{id}' } },
    { ...rules, attachments: { path: 'post.blocks' } },
    { ...rules, segments: { ...rules.segments, imageFields: ['__proto__.url'] } },
    { ...rules, privatePeer: { groupNicknameField: 'invalid[0]' } },
  ]) assert.throws(() => sdk.validateAppManifest({ ...manifest, chatPresentation }), /chatPresentation/);
  assert.throws(() => sdk.validateAppManifest({ ...manifest, category: 'utility', chatPresentation: rules }), /chatPresentation/);
});

test('inline rules only replace aligned generated markers and validate selectors', () => {
  const rule = { kind: 'emote', as: 'face', marker: '<icon:{id}>', idField: 'value.key', symbols: { '0': '😮' } };
  const validate = (inline: unknown) => sdk.validateAppManifest({
    id: 'example', apiVersion: 3, category: 'chat', traits: { account: { platform: 'example' } },
    chatPresentation: { segments: { path: 'parts', kindField: 'type', textKind: 'words', textField: 'text', inline } },
  }).chatPresentation!;
  const p = validate([rule]);
  const literal = { type: 'words', text: '📓<icon:0>' };
  const data = { parts: [literal, { type: 'emote', value: { key: 0 } }] };
  const result = sdk.chatSegmentContent(p, data, literal.text + '<icon:0>');
  assert.equal(result.text, literal.text);
  assert.equal(result.inline[0]?.offset, literal.text.length);
  assert.equal(result.inline[0]?.symbol, '😮');
  assert.deepEqual(sdk.chatSegmentContent(p, data), result);
  const mismatch = sdk.chatSegmentContent(p, data, literal.text + '<icon:7>');
  assert.equal(mismatch.text, literal.text + '<icon:7>');
  assert.deepEqual(mismatch.inline, []);
  for (const invalid of [[], [rule, rule], [{ ...rule, as: 'html' }], [{ ...rule, nameField: 'prototype.name' }],
    [{ ...rule, symbols: { '0': 5 } }], [{ ...rule, idField: undefined }]]) {
    assert.throws(() => validate(invalid), /chatPresentation/);
  }
});

test('static rich segments distinguish reply and card markers from literal user text', () => {
  const app = { id: 'inbox', apiVersion: 3, category: 'chat', traits: { account: { platform: 'inbox' } } };
  const card = { kind: 'embed', marker: '<post>', dataField: 'value', titleFields: ['name', 'post.title'],
    imageFields: ['photo'], urlFields: ['link'], linkHosts: ['posts.example.org'] };
  const segments = { path: 'blocks', kindField: 'format', textKind: 'words', textField: 'value',
    reply: { kind: 'ref', idField: 'target.key', marker: '<reply:{id}>' }, card };
  const validate = (rules: unknown) => sdk.validateAppManifest({ ...app,
    chatPresentation: { imageHosts: ['cdn.example.org'], segments: rules } }).chatPresentation!;
  const rules = validate(segments);
  const ref = { format: 'ref', target: { key: -42 } };
  const literal = { format: 'words', value: '<reply:-42><post>' };
  const embed = { format: 'embed', value: JSON.stringify({ post: { title: 'A walk' },
    photo: 'https://cdn.example.org/thumb', link: 'https://posts.example.org/post/5' }) };
  const result = sdk.chatSegmentContent(rules, { blocks: [ref, literal, embed] }, '<reply:-42><reply:-42><post><post>');
  assert.equal(result.text, literal.value);
  assert.equal(result.replyId, '-42');
  assert.equal(result.cards[0]?.title, 'A walk');
  assert.equal(result.cards[0]?.target, 'https://cdn.example.org/thumb');
  assert.equal(result.cards[0]?.url, 'https://posts.example.org/post/5');
  assert.equal(sdk.chatSegmentContent(rules, { blocks: [literal] }, literal.value).replyId, undefined);
  for (const value of ['{', null, [], 'x'.repeat(70000)]) {
    const bad = sdk.chatSegmentContent(rules, { blocks: [{ format: 'embed', value }] }, '<post>');
    assert.equal(bad.text, '<post>');
    assert.equal(bad.cards.length, 0);
  }
  for (const link of ['javascript:alert(1)', 'https://evil.example.org/', 'https://user@posts.example.org/',
    'https://posts.example.org/s?token=secret', 'https://posts.example.org/#secret']) {
    const entry = sdk.chatSegmentContent(rules, { blocks: [{ format: 'embed', value: {
      name: 'post', link, photo: 'https://evil.example.org/p' } }] }, '<post>').cards[0]!;
    assert.equal(entry.url, undefined);
    assert.equal(entry.target, undefined);
  }
  for (const invalid of [
    { ...segments, reply: { kind: 'ref' } },
    { ...segments, card: { ...card, titleFields: ['constructor.key'] } },
    { ...segments, card: { ...card, linkHosts: ['*.example.org'] } },
    { ...segments, card: { ...card, html: 'raw' } },
  ]) assert.throws(() => validate(invalid), /chatPresentation/);
});

test('static projection and ingestion agree about opaque message IDs', () => {
  const rules = { segments: { path: 'parts', kindField: 'type', reply: { kind: 'quote', idField: 'target', marker: '[{id}]' } } };
  for (const target of ['m/2', 'id+1==', '$&', '频道-4']) {
    const data = { parts: [{ type: 'quote', target }] };
    const projection = sdk.chatSegmentContent(rules, data, '[' + target + ']ok');
    assert.equal(projection.replyId, target);
    assert.equal(projection.text, 'ok');
    assert.equal(sdk.chatSegmentQuotes(rules, data)?.[0]?.messageId, target);
  }
});

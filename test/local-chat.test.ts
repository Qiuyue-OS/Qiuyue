import { legacyV04 } from './legacy-v04/store.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import {
  defineApp,
  type AppContext,
  type AppDefinition,
  type AppNativeCatalog,
  type ResolvedMedia,
} from '../src/app-sdk.js';
import {
  loadAppCatalogFromFile,
  validateAccountId,
  validateAppManifest,
  validateSettings,
} from '../src/app-manifest.js';
import { AppRegistry, type BuiltinAppRegistration } from '../src/app-registry.js';
import { loadExternalAppModule } from '../src/app-loader.js';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { createBackup, restoreBackup } from '../src/backup.js';
import { listPackageApps, packageApp } from '../packages/build.mjs';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { ChatRecord } from '../src/record.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { inspectHealth } from '../src/health.js';
import { handleControl, serveControl } from '../src/control.js';
import { loadConfig } from '../src/config.js';
import { WebUi } from '../src/webui/server.js';
import { createTools } from '../src/tools.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import {
  LOCAL_CHAT_API_VERSION,
  LOCAL_CHAT_ENDS_THOUGHT_ACTIONS,
  LOCAL_CHAT_FREQUENT_OPERATIONS,
  LOCAL_CHAT_MANIFEST,
  LOCAL_CHAT_STALE_ACTIONS,
  createLocalChatApp,
  createLocalChatRegistration,
  loadLocalChatStaticCatalog,
  type LocalChatManageSendResult,
  type LocalChatMessage,
  type LocalChatViewResult,
} from '../packages/local-chat/index.js';
import {
  asToolsHost,
  installPackagedApp,
  installStaticPackageApp,
  makeAppTestConfig,
} from './packaged-apps.js';
import { deferCleanup } from './cleanup.js';
import { config as makeBaseConfig, deferred, toPublishedInboundEvent } from './helpers.js';

function makeTempDir(t: TestContext, prefix = 'qiuyue-local-chat-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeThought(store: Store, reviewing = false): ThoughtContext {
  return {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
    reviewing,
  };
}

function allEvents(store: Store) {
  const rows = store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[];
  return rows.map(row => store.event(row.id)!).filter(Boolean);
}

function bindAppHost(store: Store, host: AppHost) {
  const cfg = makeBaseConfig();
  cfg.apps = {};
  const thought = makeThought(store);
  const runtime = new ToolRuntime(cfg, store, () => thought, host);
  const tools = host.bind(runtime)([]);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, `tool ${name} not found`);
    const res = await tool.execute('test', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { run, tools, thought, runtime };
}

function parseJsonToolResult(result: { content: { type: string; text?: string }[] }): any {
  const text = result.content.find(block => block.type === 'text')?.text ?? '';
  return JSON.parse(text);
}

/** Minimal valid PCM WAV buffer (16 kHz, mono, 16-bit, 1s). */
function sampleWav(): Buffer {
  const byteRate = 32_000;
  const buf = Buffer.alloc(44 + byteRate);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + byteRate, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(byteRate, 40);
  return buf;
}

// ============================================================================
// 1. Offline static manifest, catalog, SDK isolation, and external bundling
// ============================================================================

test('local-chat static manifest, catalog, accountIdPattern, settings schema, and SDK isolation validate offline (ADR-0020)', async t => {
  const rawManifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('../packages/local-chat/app.json', import.meta.url)), 'utf8'),
  );
  const manifest = validateAppManifest(rawManifest, 'local-chat');

  assert.equal(manifest.id, 'local-chat');
  assert.equal(manifest.apiVersion, 3);
  assert.equal(manifest.name, 'Local Chat');
  assert.equal(manifest.version, '1.0.2');
  assert.equal(manifest.category, 'chat');
  assert.equal(manifest.apiVersionLabel, LOCAL_CHAT_API_VERSION);
  assert.equal(manifest.catalogFile, 'catalog.json');
  assert.equal(manifest.defaultInstancePrefix, 'local');
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(manifest.provides, [
    'messaging.sendText',
    'messaging.sendLink',
    'messaging.sendMedia',
    'messaging.sendVoice',
  ]);
  assert.equal(manifest.views?.length, 1);
  assert.deepEqual(manifest.views?.[0], {
    id: 'messages',
    title: 'Local Chat',
    titleZh: '本地对话',
    description: 'Local private and group chat messages.',
    descriptionZh: '本地私聊与模拟群聊记录。',
    layout: 'list',
    manageCommand: 'view',
  });
  assert.deepEqual(manifest.defaults, {
    defaultRoom: 'main',
    defaultSenderId: 'owner',
    defaultSenderName: 'User',
    maxHistory: 200,
  });

  const registry = new AppRegistry({ builtins: [createLocalChatRegistration()] });
  assert.deepEqual(registry.diagnostics(), []);
  const entry = registry.get('local-chat')!;
  assert.equal(entry.traits.multiInstance, true);
  assert.equal(entry.traits.reload, 'hot');
  assert.equal(entry.traits.essential, false);
  assert.equal(entry.traits.account?.platform, 'local');
  assert.equal(entry.traits.account?.accountIdPattern, '^[a-zA-Z0-9_-]{1,32}$');
  assert.equal(entry.traits.account?.required, true);
  assert.equal(entry.traits.account?.tokenOptional, true);

  // Catalog validation
  const catalogFromDisk = loadAppCatalogFromFile(
    fileURLToPath(new URL('../packages/local-chat/catalog.json', import.meta.url)),
  );
  const catalogFromMod = loadLocalChatStaticCatalog();
  assert.deepEqual(catalogFromDisk, catalogFromMod);
  assert.deepEqual(catalogFromDisk.actions.map(a => a.name), ['send_message', 'list_messages']);
  assert.deepEqual(catalogFromDisk.frequent, LOCAL_CHAT_FREQUENT_OPERATIONS);
  assert.equal(catalogFromDisk.actions[0]!.readOnly, false);
  assert.equal(catalogFromDisk.actions[1]!.readOnly, true);
  assert.equal(catalogFromDisk.actions[1]!.recordResult, false);
  assert.deepEqual(LOCAL_CHAT_STALE_ACTIONS, ['send_message']);
  assert.deepEqual(LOCAL_CHAT_ENDS_THOUGHT_ACTIONS, ['send_message']);

  // accountIdPattern validation
  const accountTrait = LOCAL_CHAT_MANIFEST.traits!.account!;
  for (const good of ['default', 'desk_1', 'home-pc', 'A0_b-9']) {
    assert.equal(validateAccountId(good, accountTrait), good);
  }
  for (const bad of ['', 'has space', 'bad/id', 'bad:id', 'a'.repeat(33)]) {
    assert.throws(() => validateAccountId(bad, accountTrait), /does not match|non-empty/);
  }

  // Strict configSchema validation
  assert.equal(validateSettings(manifest.configSchema!, manifest.defaults).valid, true);
  assert.equal(validateSettings(manifest.configSchema!, { defaultRoom: 'study', maxHistory: 50 }).valid, true);
  assert.equal(validateSettings(manifest.configSchema!, { unknownKey: true }).valid, false);
  assert.equal(validateSettings(manifest.configSchema!, { maxHistory: 0 }).valid, false);
  assert.equal(validateSettings(manifest.configSchema!, { maxHistory: 5001 }).valid, false);
  assert.equal(validateSettings(manifest.configSchema!, { defaultRoom: '../escape' }).valid, false);

  // Zero forbidden core imports (strict App SDK v3 package isolation)
  const importPattern = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const pkgDir = fileURLToPath(new URL('../packages/local-chat/', import.meta.url));
  for (const file of readdirSync(pkgDir)) {
    if (!file.endsWith('.ts')) continue;
    const content = readFileSync(join(pkgDir, file), 'utf8');
    for (const match of content.matchAll(importPattern)) {
      const spec = match[1] ?? match[2] ?? '';
      const allowed = spec === '../../src/app-sdk.js' || spec.startsWith('node:') || spec.startsWith('./');
      assert.ok(allowed, `packages/local-chat/${file} has disallowed import "${spec}"`);
    }
  }

  // Auto-discovered by packages/build.mjs and bundles cleanly into external SDK v3 package
  assert.ok(listPackageApps({ includeIsolated: false }).includes('local-chat'));
  const dir = makeTempDir(t, 'qiuyue-local-chat-pkg-');
  const appsDir = join(dir, 'apps');
  const outDir = join(appsDir, 'local-chat');
  await packageApp('local-chat', outDir);
  assert.ok(existsSync(join(outDir, 'index.mjs')));
  assert.ok(existsSync(join(outDir, 'app.json')));
  assert.ok(existsSync(join(outDir, 'catalog.json')));

  const extRegistry = new AppRegistry({ appsDirectory: appsDir });
  assert.deepEqual(extRegistry.diagnostics(), []);
  assert.equal(extRegistry.get('local-chat')?.origin, 'external');
  assert.ok(extRegistry.findByCapability('messaging.sendLink').some(item => item.id === 'local-chat'));

  const loaded = await loadExternalAppModule('local-chat', outDir, new AbortController().signal);
  try {
    assert.equal(loaded.definition.id, 'local-chat');
    assert.equal(loaded.definition.apiVersion, 3);
    assert.equal(typeof loaded.definition.setup, 'function');
  } finally {
    loaded.cleanup();
  }
});

// ============================================================================
// 2. manage('send') ADR-0003 social events, send_message, list_messages, media, view, display, record
// ============================================================================

test('local-chat runs without credentials, publishes ADR-0003 social events, resolves drawing media, renders view/display/record, and hot reloads', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const drawingId = 'drawing:11111111-2222-3333-4444-555555555555';
  const drawingUuid = drawingId.slice('drawing:'.length);
  const drawingPath = join(dir, `${drawingUuid}.png`);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  writeFileSync(drawingPath, pngBytes);

  const galleryStub: AppDefinition = defineApp({
    id: 'test-gallery',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'hot', essential: false },
    setup(ctx) {
      ctx.resolveMedia(ref =>
        ref === drawingId
          ? { data: pngBytes, mimeType: 'image/png', path: drawingPath, filename: `${drawingUuid}.png` } satisfies ResolvedMedia
          : undefined,
      );
    },
  });

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      'test-gallery': true,
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: {
          defaultRoom: 'main',
          defaultSenderId: 'owner',
          defaultSenderName: 'User',
          maxHistory: 5,
        },
      },
    },
  });

  const registry = new AppRegistry({
    builtins: [
      { manifest: galleryStub, definition: galleryStub },
      createLocalChatRegistration(),
    ],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    // Intentionally return undefined for every credential to verify tokenOptional: true.
    credential: () => undefined,
  });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  const h = bindAppHost(store, host);

  // Strict multi-instance tool naming, review/stale/endsThought hooks, and canonical chatTarget
  assert.ok(h.tools.some(tool => tool.name === 'local_main__send_message'));
  assert.ok(h.tools.some(tool => tool.name === 'local_main__list_messages'));
  assert.equal(host.reviewAllowed('local_main__list_messages'), true);
  assert.equal(host.reviewAllowed('local_main__send_message'), false);
  assert.equal(host.endsThought('local_main__send_message', { outcome: 'success' }), true);
  assert.equal(host.endsThought('local_main__send_message', { outcome: 'failed' }), false);
  assert.equal(host.chatTarget('local_main__send_message', {}, true), 'local:desk:private:main');
  // An uncreated room can be either type. A first social message establishes the target.
  assert.equal(host.chatTarget('local_main__send_message', { room_id: 'study' }, true), undefined);

  // Incoming local message via manage('send') — strictly an ordinary external social request (ADR-0003)
  const beforeSettings = store.settings();
  const sent1 = manager.request([
    'manage',
    'local_main',
    'send',
    JSON.stringify({ text: '/pause please also say hi' }),
  ]) as LocalChatManageSendResult;
  assert.equal(sent1.ok, true);
  assert.equal(sent1.roomId, 'main');
  assert.equal(sent1.conversation, 'local:desk:private:main');
  assert.ok(sent1.messageId.startsWith('lmsg_'));

  // ADR-0003: chat text never changes runtime control state!
  assert.equal(store.settings().paused, beforeSettings.paused);
  assert.equal(store.settings().lifeEnabled, beforeSettings.lifeEnabled);

  const events = allEvents(store);
  assert.equal(events.length, 1);
  const incomingEvent = events[0]!;
  assert.equal(incomingEvent.kind, 'message');
  assert.equal(incomingEvent.text, '/pause please also say hi');
  assert.equal(incomingEvent.source?.platform, 'local');
  assert.equal(incomingEvent.source?.accountId, 'desk');
  assert.equal(incomingEvent.source?.instance, 'local_main');
  assert.equal(incomingEvent.source?.conversation, 'local:desk:private:main');
  assert.equal(incomingEvent.source?.conversationType, 'private');
  assert.equal(incomingEvent.source?.actor, 'local:user:owner');
  assert.equal(incomingEvent.source?.actorName, 'User');
  assert.equal(incomingEvent.source?.messageId, sent1.messageId);
  assert.equal(incomingEvent.source?.own, false);
  assert.equal(incomingEvent.source?.addressed, true);
  assert.equal(incomingEvent.source?.attention, 'normal');

  // Custom room & sender on manage('send')
  const sentStudy = host.manage('local_main', 'send', {
    text: 'Studying together?',
    roomId: 'study',
    senderId: 'alice',
    senderName: 'Alice',
  }) as LocalChatManageSendResult;
  assert.equal(sentStudy.roomId, 'study');
  assert.equal(sentStudy.conversation, 'local:desk:private:study');
  assert.equal(host.chatTarget('local_main__send_message', { room_id: 'study' }, true), 'local:desk:private:study');
  const studyEvent = allEvents(store).find(e => e.source?.messageId === sentStudy.messageId)!;
  assert.equal(studyEvent.source?.actor, 'local:user:alice');
  assert.equal(studyEvent.source?.actorName, 'Alice');

  // Input validation on manage('send')
  assert.throws(() => host.manage('local_main', 'send', { text: '   ' }), /non-empty/);
  assert.throws(() => host.manage('local_main', 'send', { text: 'x'.repeat(4001) }), /4000/);
  assert.throws(() => host.manage('local_main', 'send', { text: 'hi', roomId: '../bad' }), /roomId/);
  assert.throws(() => host.manage('local_main', 'send', { text: 'hi', senderId: 'bad id' }), /senderId/);

  // Outgoing send_message with reply_to + drawing:<uuid> media resolution
  const replyRes = await h.run('local_main__send_message', {
    text: 'Hi! Here is my sketch.',
    media: [drawingId],
    reply_to: sent1.messageId,
  });
  assert.equal(replyRes.outcome.status, 'success');
  assert.equal(replyRes.outcome.result.ok, true);
  assert.equal(replyRes.outcome.result.room_id, 'main');
  assert.equal(replyRes.outcome.result.conversation, 'local:desk:private:main');
  assert.equal(replyRes.outcome.result.reply_to, sent1.messageId);
  assert.deepEqual(replyRes.outcome.result.media, [{
    ref: drawingId,
    filename: `${drawingUuid}.png`,
    mimeType: 'image/png',
    bytes: pngBytes.byteLength,
    resolved: true,
  }]);

  // Action ledger retains compact drawing:<uuid> ref (never raw base64)
  const sentAction = store.actionById(replyRes.outcome.id)!;
  assert.equal(sentAction.conversation, 'local:desk:private:main');
  assert.deepEqual(sentAction.args.media, [drawingId]);
  assert.ok(!JSON.stringify(sentAction.args).includes('base64://'));

  // Blank text + no media fails pre-dispatch (ADR-0008 definite failure)
  const emptySend = await h.run('local_main__send_message', { text: '   ' });
  assert.equal(emptySend.outcome.status, 'failed');

  // list_messages returns chronological order scoped by room_id
  const listedMain = await h.run('local_main__list_messages', { limit: 10 });
  assert.equal(listedMain.result.room_id, 'main');
  assert.equal(listedMain.result.total, 2);
  assert.equal(listedMain.result.messages.length, 2);
  assert.equal(listedMain.result.messages[0].direction, 'incoming');
  assert.equal(listedMain.result.messages[0].id, sent1.messageId);
  assert.equal(listedMain.result.messages[1].direction, 'outgoing');
  assert.equal(listedMain.result.messages[1].reply_to, sent1.messageId);
  assert.ok(!JSON.stringify(listedMain.result).includes(drawingPath), 'list_messages must not leak host filesystem paths');

  const listedStudy = await h.run('local_main__list_messages', { room_id: 'study' });
  assert.equal(listedStudy.result.total, 1);
  assert.equal(listedStudy.result.messages[0].sender_name, 'Alice');

  // Declarative WebUI manage('view') payload (newest-first, read-only, filters, numeric string limit/offset)
  const mainView = manager.request(['manage', 'local_main', 'view']) as LocalChatViewResult;
  assert.equal(mainView.roomId, 'main');
  assert.deepEqual(mainView.rooms, ['main', 'study']);
  assert.equal(mainView.total, 2);
  assert.equal(mainView.items.length, 2);
  // Newest first: outgoing sketch reply first, then incoming user message
  assert.equal(mainView.items[0]!.id, replyRes.outcome.result.id);
  assert.match(mainView.items[0]!.title, /Hi! Here is my sketch\./);
  assert.equal(mainView.items[0]!.subtitle, 'Digital Life');
  assert.match(mainView.items[0]!.meta ?? '', /outgoing/);
  assert.equal(mainView.items[0]!.mediaRef, drawingId);
  assert.ok(typeof mainView.items[0]!.createdAt === 'string');
  assert.equal(mainView.items[1]!.id, sent1.messageId);
  assert.equal(mainView.items[1]!.subtitle, 'User (owner)');
  assert.match(mainView.items[1]!.meta ?? '', /incoming/);
  assert.ok(!JSON.stringify(mainView).includes(drawingPath), 'manage view must not leak host filesystem paths');

  // Query, roomId, and pagination with string numbers (matching URL query forwarding from WebUI)
  const filteredView = host.manage('local_main', 'view', { roomId: '*', query: 'studying', limit: '10', offset: '0' }) as LocalChatViewResult;
  assert.equal(filteredView.roomId, '*');
  assert.equal(filteredView.total, 1);
  assert.equal(filteredView.items[0]!.id, sentStudy.messageId);

  // Display projection for incoming event & outgoing action (with drawing preview URL)
  const projectedIn = projectEventDisplay(incomingEvent, host.displayProjectors());
  assert.equal(projectedIn.sender, 'User');
  assert.equal(projectedIn.sourceName, 'main');
  assert.equal(projectedIn.message?.direction, 'incoming');
  assert.equal(projectedIn.message?.parts[0]?.text, '/pause please also say hi');

  const projectedOut = projectActionDisplay(sentAction, host.displayProjectors());
  assert.equal(projectedOut.source, 'local:desk:private:main');
  assert.equal(projectedOut.message?.direction, 'outgoing');
  assert.ok(projectedOut.message?.parts.some(p => p.kind === 'reply' && p.text === sent1.messageId));
  assert.ok(projectedOut.message?.parts.some(p => p.kind === 'text' && p.text === 'Hi! Here is my sketch.'));
  assert.ok(
    projectedOut.message?.parts.some(p => p.kind === 'image' && p.url === `/api/gallery/${encodeURIComponent(drawingId)}/image`),
  );

  // Chat record formatting via host.recordFormatters()
  const recordText = new ChatRecord(
    store,
    'local:desk:private:main',
    {},
    undefined,
    undefined,
    host.recordFormatters(),
  ).page(0, 50).text;
  assert.match(recordText, /Chat record of local chat room main/);
  assert.match(recordText, /User: \/pause please also say hi/);
  assert.match(recordText, /me: \[reply to #\w{8} \(User: \/pause please also say hi\)\] Hi! Here is my sketch\. \[image: drawing:/);

  // maxHistory cap (configured as 5) trims oldest messages deterministically
  for (let i = 0; i < 6; i++) {
    host.manage('local_main', 'send', { text: `msg-${i}` });
  }
  const cappedView = host.manage('local_main', 'view', { roomId: '*' }) as LocalChatViewResult;
  assert.equal(cappedView.total, 5);
  assert.equal(cappedView.items[0]!.title, 'msg-5');
  assert.equal(cappedView.items[4]!.title, 'msg-1');

  // Hot reload works without restart (traits.reload === 'hot')
  const reloaded = await manager.reload('local_main');
  assert.equal(reloaded.status, 'done');
  assert.equal(reloaded.restartRequired, false);
});

async function localSandbox(t: TestContext, settings: Record<string, unknown> = {}) {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());
  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: { local_main: { app: 'local-chat', enabled: true, accountId: 'desk', settings } },
  });
  const registry = new AppRegistry({ builtins: [createLocalChatRegistration()] });
  const host = new AppHost();
  const manager = new AppManager({ config: cfg, registry, host, store });
  await manager.start();
  deferCleanup(t, () => manager.stop());
  const send = (args: Record<string, unknown>) => host.manage('local_main', 'send', args) as LocalChatManageSendResult;
  const view = (roomId = '*') => host.manage('local_main', 'view', { roomId }) as LocalChatViewResult;
  return { store, manager, host, send, view, dataDirectory: join(dir, 'data', 'local_main') };
}

test('local group actors, addressing and stable room types survive history eviction and reload', async t => {
  const { store, manager, host, send, view } = await localSandbox(t, { maxHistory: 5, identityName: 'Leaf' });
  const group = 'local:desk:group:cafe';
  send({ roomId: 'cafe', roomType: 'group', senderId: 'alice', senderName: 'Alice', text: 'Tea?' });
  send({ roomId: 'cafe', senderId: 'bob', senderName: 'Bob', text: 'Yes!', addressed: false });
  send({ roomId: 'cafe', text: 'Join us?', addressed: true });
  send({ roomId: 'cafe', text: '@Leaf, a cup?', addressed: false });
  send({ text: '/pause', addressed: false });
  assert.deepEqual(store.db.prepare('SELECT conversation_ref,actor_ref,addressed FROM events ORDER BY rowid').all()
    .map(row => [row.conversation_ref, row.actor_ref, row.addressed]), [
    [group, 'local:user:alice', 0], [group, 'local:user:bob', 0], [group, 'local:user:owner', 1],
    [group, 'local:user:owner', 1], ['local:desk:private:main', 'local:user:owner', 1],
  ]);
  assert.equal(store.settings().paused, false);
  assert.throws(() => send({ roomId: 'cafe', roomType: 'private', text: 'clash' }), /roomType/);
  assert.throws(() => send({ roomType: 'group', text: 'clash' }), /roomType/);
  assert.throws(() => send({ roomId: 'cafe', addressed: 'true', text: 'invalid' }), /addressed/);
  assert.deepEqual(view().roomDetails.map(r => [r.roomId, r.roomType, r.messageCount]), [
    ['main', 'private', 1], ['cafe', 'group', 4],
  ]);
  assert.deepEqual(view('cafe').items.map(item => [item.roomType, item.addressed]), [
    ['group', true], ['group', true], ['group', false], ['group', false],
  ]);
  const { run } = bindAppHost(store, host);
  assert.equal(host.chatTarget('local_main__send_message', { room_id: 'cafe' }, true), group);
  assert.equal((await run('local_main__list_messages', { room_id: 'cafe' })).result.conversation, group);
  const reply = await run('local_main__send_message', { room_id: 'cafe', text: 'Thanks!' });
  assert.equal(store.actionById(reply.outcome.id)?.conversation, group);
  assert.equal((await run('local_main__send_message', { room_id: 'cafe', room_type: 'private', text: 'bad' })).outcome.status, 'failed');
  const opening = await run('local_main__send_message', { room_id: 'dev', room_type: 'group', text: 'Hi!' });
  assert.equal(store.actionById(opening.outcome.id)?.conversation, 'local:desk:group:dev');
  for (let i = 0; i < 5; i++) send({ text: 'newer' });
  assert.equal((await manager.reload('local_main')).status, 'done');
  assert.equal(view('cafe').total, 0);
  assert.equal(send({ roomId: 'cafe', text: 'Back!' }).conversation, group);
  assert.equal(send({ roomId: '__proto__', roomType: 'group', text: 'valid ID' }).conversation, 'local:desk:group:__proto__');
});

test('the resident batches ordinary local group messages, reacts faster to mentions and delivers resting chatter as rest_backlog', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-10T04:00:00Z') });
  const { store, send } = await localSandbox(t);
  const cfg = makeBaseConfig();
  cfg.life.freeTime.enabled = false;
  cfg.limits.debounceMs = 1000;
  cfg.limits.maxDelayMs = 4000;
  cfg.limits.groupDebounceMs = 8000;
  cfg.limits.groupMaxDelayMs = 20000;
  const runs: string[][] = [];
  const backlog: unknown[] = [];
  const runtime = new LifeRuntime(cfg, store, {
    streaming: true, thought: makeThought(store),
    run: async observation => {
      runs.push(observation.events.map(item => item.kind === 'message' ? item.text : item.kind));
      for (const item of observation.events) if (item.kind === 'rest_backlog') backlog.push(item.payload.chats);
      store.acknowledge(observation.batchId);
    },
    review: async () => {}, steer: async () => false, consolidate: async () => {},
    abort: () => {}, cancelCompaction: () => false, cancelThought: () => {},
  });
  const step = async (ms: number) => {
    t.mock.timers.tick(ms);
    await runtime.tick();
    await new Promise(resolve => setImmediate(resolve));
    await runtime.idle();
  };
  const room = { roomId: 'cafe', roomType: 'group' };
  try {
    runtime.start();
    await step(0);
    send({ ...room, text: 'Tea?', senderId: 'alice' });
    await step(1000);
    send({ ...room, text: 'Coffee!', senderId: 'bob' });
    await step(7999);
    assert.deepEqual(runs, []);
    await step(1);
    assert.deepEqual(runs, [['Tea?', 'Coffee!']]);
    send({ ...room, text: 'Your choice?', addressed: true });
    await step(1000);
    assert.deepEqual(runs[1], ['Your choice?']);
    store.setSetting('lifeEnabled', true);
    store.schedule('Wake', 'life', Date.now() + 60_000, [], true);
    await step(1000);
    const from = Date.now();
    send({ ...room, text: 'Quiet chat' });
    await step(30000);
    assert.equal(runs.length, 2);
    await step(30000);
    await step(cfg.limits.debounceMs);
    assert.deepEqual(runs[2], ['wake', 'rest_backlog']);
    assert.deepEqual(backlog, [[{ conversation: 'local:desk:group:cafe', from, messages: 1, notices: 0 }]]);
  } finally { await runtime.stop(); }
});

function picture() {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: '#fabada' } });
}

test('local-chat sweeps expired drafts on startup and periodically without touching fresh or sent images', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { manager, send, dataDirectory } = await localSandbox(t);
  const staging = join(dataDirectory, '.staging');
  mkdirSync(staging, { recursive: true });
  const data = await picture().png().toBuffer();
  const stage = () => {
    const token = crypto.randomUUID() + '.png';
    writeFileSync(join(staging, token), data);
    return token;
  };
  const sent = stage();
  send({ uploadTokens: [sent] });
  const uploaded = join(dataDirectory, 'uploads', sent);
  const expired = join(staging, stage());
  const fresh = join(staging, stage());
  utimesSync(uploaded, 0, 0);
  const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000);
  utimesSync(expired, elevenMinutesAgo, elevenMinutesAgo);

  assert.equal((await manager.reload('local_main')).status, 'done');
  assert.equal(existsSync(expired), false);
  assert.deepEqual(readFileSync(fresh), data);
  assert.deepEqual(readFileSync(uploaded), data);

  utimesSync(fresh, 0, 0);
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(fresh), false, 'no further upload or restart is needed');
  assert.deepEqual(readFileSync(uploaded), data);
});

test('image-only local messages use native event images and stay viewable after eviction until their evidence is forgotten', async t => {
  const { store, manager, host, send, view, dataDirectory } = await localSandbox(t, { maxHistory: 1 });
  const staging = join(dataDirectory, '.staging');
  mkdirSync(staging, { recursive: true });
  const data = await picture().png().toBuffer();
  const token = `${crypto.randomUUID()}.png`;
  const uploaded = join(dataDirectory, 'uploads', token);
  writeFileSync(join(staging, token), data, { mode: 0o600 });
  const sent = send({ roomId: 'cafe', roomType: 'group', uploadTokens: [token] });
  const event = store.messageById(sent.conversation, sent.messageId)!;
  const ref = `local-upload:local_main:${token}`;
  const url = `/api/apps/local_main/local-chat/media/${token}`;
  assert.equal(existsSync(join(staging, token)), false);
  assert.deepEqual(readFileSync(uploaded), data);
  assert.equal((event.payload.images as { ref: string }[])[0]?.ref, ref);
  assert.ok(!JSON.stringify(event.payload).includes(data.toString('base64')));
  assert.equal(host.mediaPreviewUrl(ref), url);
  assert.equal(host.mediaPreviewUrl(`local-upload:other:${token}`), undefined);
  assert.equal(view().items[0]?.media?.[0]?.url, url);
  const image = host.images(event)[0]!;
  assert.ok(image.dedupKey);
  assert.deepEqual(await image.load(), { data, mimeType: 'image/png' });
  assert.equal(projectEventDisplay(event, host.displayProjectors(), value => host.mediaPreviewUrl(value)).message?.parts[0]?.url, url);
  assert.throws(() => send({ uploadTokens: [token] }));
  const memory = store.writeMemory({ kind: 'experience', title: 'A photo', content: 'Café', importance: 5, sources: [event.id] }, false);
  send({ text: 'evict the photo from maxHistory' });
  assert.equal(view().items[0]?.media, undefined);
  assert.equal((await manager.reload('local_main')).status, 'done');
  assert.deepEqual((await host.images(event)[0]!.load())?.data, data);
  const stale = host.images(event)[0]!;
  legacyV04(store).forget(memory.id);
  assert.equal(existsSync(uploaded), false);
  assert.equal(await stale.load(), undefined);
  assert.ok(!JSON.stringify(view()).includes(token));
  assert.ok(!JSON.stringify(store.setting('app:local_main:uploadOwners', {})).includes(token));
});

async function localWebUi(t: TestContext) {
  const dir = makeTempDir(t);
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const configPath = join(dir, 'config.json');
  raw.identity = { name: 'Leaf' };
  raw.appsDataDirectory = 'private-data';
  raw.apps = {
    local_main: { app: 'local-chat', accountId: 'desk' },
    local_off: { app: 'local-chat', accountId: 'off', enabled: false },
    voice_local: { app: 'voice-tts', enabled: true },
    workspace: true,
  };
  writeFileSync(join(dir, raw.personaFile), 'A leaf.');
  writeFileSync(configPath, JSON.stringify(raw));
  installStaticPackageApp(join(dir, 'apps'), 'local-chat');
  installStaticPackageApp(join(dir, 'apps'), 'voice-tts');
  const config = loadConfig(configPath);
  const store = new Store(config.database);
  deferCleanup(t, () => store.close());
  const host = new AppHost();
  const registry = new AppRegistry({ builtins: [createLocalChatRegistration()] });
  const manager = new AppManager({ config: { ...config, apps: { local_main: config.apps.local_main! } }, registry, host, store });
  await manager.start();
  deferCleanup(t, () => manager.stop());
  const frames: string[] = [];
  const control = await serveControl(config.socket, req => {
    frames.push(JSON.stringify(req));
    return handleControl(store, req, undefined, manager);
  }, undefined, { configPath, database: config.database });
  deferCleanup(t, async () => {
    control.closeClients();
    await new Promise<void>(resolve => control.close(() => resolve()));
  });
  const ui = new WebUi(configPath, 'local-test-token', WebUi.paths(configPath));
  deferCleanup(t, () => ui.closeAsync());
  const server = await ui.listen('127.0.0.1', 0);
  deferCleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = '/api/apps/local_main/local-chat';
  const request = (route: string, body?: unknown, headers?: Record<string, string>) => fetch(origin + route, {
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-test-token', ...headers },
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  return { origin, path, request, store, host, frames, manager, config, configPath, root: config.appsDataDirectory, dataDirectory: join(config.appsDataDirectory, 'local_main') };
}

test('welcome and default away time follow only the primary Local Chat participant', async t => {
  const { request, host, store } = await localWebUi(t);
  const welcome = async () => (await request('/api/life/welcome')).json();
  const away = async () => (await request('/api/life/away-summary')).json();
  host.manage('local_main', 'send', { senderId: 'visitor', text: 'unrelated visitor' });
  const greeting = await welcome();
  assert.equal(greeting.name, 'Leaf');
  assert.equal(greeting.tagline, 'A leaf.');
  assert.equal(greeting.timeZone, 'Asia/Shanghai');
  assert.equal(greeting.configured, true);
  assert.equal(greeting.firstEncounter, true);
  assert.equal(greeting.avatarUrl, null);
  assert.equal((await away()).awayMs, 0);
  const sent = host.manage('local_main', 'send', { text: 'personal first message' }) as { messageId: string };
  const at = store.messageById('local:desk:private:main', sent.messageId)!.at;
  host.manage('local_main', 'send', { roomId: 'other', text: 'unrelated room' });
  assert.equal((await welcome()).firstEncounter, false);
  const summary = await away();
  assert.equal(summary.since, at);
  assert.equal(summary.awayMs, summary.now - at);
  assert.deepEqual(summary.highlights, []);
  assert.equal(summary.hasHighlights, false);
  assert.doesNotMatch(JSON.stringify(summary), /unrelated|personal first message/);
});

test('Life browser grants isolate controls, media, staging tokens, logout and profile changes', async t => {
  const { origin, request, configPath, store, host, root } = await localWebUi(t);
  const issue = async () => {
    const response = await request('/api/life-access/issue', { label: 'A tablet' });
    assert.equal(response.status, 200);
    return (await response.json()).code as string;
  };
  const redeem = (code: string, site = origin) => fetch(origin + '/life/connect', {
    method: 'POST', headers: { Origin: site }, body: new URLSearchParams({ code }), redirect: 'manual',
  });
  const pair = async () => {
    const code = await issue();
    assert.equal((await redeem(code, 'https://other.example')).status, 403);
    const response = await redeem(code);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/life');
    const cookie = response.headers.get('set-cookie')!;
    assert.match(cookie, /^qiuyue_life=[^;]+; HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(cookie, /local-test-token/);
    assert.equal((await redeem(code)).status, 401);
    return (path: string, body?: unknown) => request(path, body, { Cookie: cookie.split(';')[0]!, Authorization: '' });
  };
  assert.equal((await fetch(origin + '/api/life-access/issue', { method: 'POST' })).status, 401);
  const a = await pair();
  const b = await pair();
  assert.equal((await a('/life')).status, 200);
  for (const path of ['/api/overview', '/api/live', '/api/life-access', '/api/chronicle', '/api/gallery', '/api/config',
    '/api/life/welcome', '/api/life/away-summary', '/api/life/share-card?kind=week', '/api/persona/avatar']) {
    assert.equal((await a(path)).status, 403, path);
  }
  for (const path of ['/api/life-access/issue', '/api/control', '/api/apps/local_main/local-chat', '/api/onboarding/init',
    '/api/persona/export-card-png']) {
    assert.equal((await a(path, {})).status, 403, path);
  }
  assert.equal((await a('/app/life/%2e%2e%2fmain.js')).status, 401);
  const read = async () => (await a('/api/life')).json();
  const { revision, operator } = await read();
  assert.equal(operator, false);
  assert.equal((await (await request('/api/life')).json()).operator, true);
  const data = await picture().png().toBuffer();
  const { token } = await (await a('/api/life/uploads', { revision, mimeType: 'image/png', dataBase64: data.toString('base64') })).json();
  assert.ok(token);
  const other = await (await b('/api/life')).json();
  assert.equal((await b('/api/life/messages', { revision: other.revision, uploadTokens: [token] })).status, 403);
  const sent = await a('/api/life/messages', { revision, uploadTokens: [token], text: 'Dusk' });
  assert.equal(sent.status, 200);
  assert.equal((await a('/api/life/messages', { revision, uploadTokens: [token] })).status, 403);
  const event = store.messageById('local:desk:private:main', (await sent.json()).messageId)!;
  const gallery = new DrawingLibrary(store.db, join(root, 'pictures'));
  const drawing = 'drawing:' + crypto.randomUUID();
  await gallery.save(drawing, data, 'png', {
    prompt: 'private prompt', model: 'fixture', createdAt: Date.now(), sources: [], references: [{ eventId: event.id, index: 0 }],
  });
  const { run, thought } = bindAppHost(store, host);
  thought.sources.add(event.id);
  await run('local_main__send_message', { text: 'One light', media: [drawing] });
  const snapshot = await read();
  assert.deepEqual(snapshot.stories[0].entries, snapshot.messages);
  assert.doesNotMatch(JSON.stringify(snapshot), /private prompt|api\/gallery|api\/apps|desk:private/);
  for (const message of snapshot.messages) {
    assert.match(message.media[0].url, /^\/api\/life\/media\/[a-f0-9]{64}$/);
    assert.equal((await a(message.media[0].url)).status, 200);
  }
  assert.equal((await a('/api/gallery/' + encodeURIComponent(drawing) + '/image')).status, 403);
  assert.equal((await a('/api/apps/local_main/local-chat/media/' + token)).status, 403);
  assert.equal((await a('/api/life/media/' + '0'.repeat(64))).status, 404);
  legacyV04(store).forget(event.id, { planVersion: legacyV04(store).forgetPreview(event.id).planVersion, deleteDrawings: true });
  assert.equal(gallery.get(drawing), undefined);
  assert.equal((await a(snapshot.messages[0].media[0].url)).status, 404);
  assert.equal((await a(snapshot.messages[1].media[0].url)).status, 404);
  assert.equal((await a('/api/life/messages', { revision, text: 'Old' })).status, 409);
  assert.equal((await b('/api/life/logout', {})).status, 200);
  assert.equal((await b('/api/life')).status, 401);
  const status = await (await request('/api/life-access')).json();
  assert.equal(status.devices.length, 1);
  assert.equal((await request('/api/life-access/revoke', { id: status.devices[0].id })).status, 200);
  assert.equal((await a('/api/life')).status, 401);
  const c = await pair();
  const pendingCode = await issue();
  const saved = readFileSync(configPath, 'utf8');
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  raw.apps.local_main.settings = { defaultRoom: 'study' };
  writeFileSync(configPath, JSON.stringify(raw));
  // The browser is asleep throughout the switch and cannot keep its old grant.
  const switched = await (await request('/api/life-access')).json();
  assert.deepEqual(switched.devices, []);
  assert.equal(switched.pending, null);
  writeFileSync(configPath, saved);
  assert.equal((await c('/api/life')).status, 401);
  assert.equal((await redeem(pendingCode)).status, 401);
});

test('unrelated policy changes invalidate stale sends while retaining the private draft identity', async t => {
  const { request, configPath } = await localWebUi(t);
  const read = async () => (await request('/api/life')).json();
  const before = await read();
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  raw.policies = { conversations: { group: 'addressed-only' } };
  writeFileSync(configPath, JSON.stringify(raw));
  const after = await read();
  assert.ok(after.viewKey);
  assert.equal(before.viewKey, after.viewKey);
  assert.notEqual(before.revision, after.revision);
  assert.equal((await request('/api/life/messages', { revision: before.revision, text: 'stale' })).status, 409);
  raw.apps.local_main.settings = { defaultRoom: 'other' };
  writeFileSync(configPath, JSON.stringify(raw));
  assert.notEqual((await read()).viewKey, before.viewKey);
});

test('Life refuses a new sender under the same account until Local Chat loads the new settings', async t => {
  const { request, configPath, store } = await localWebUi(t);
  const before = await (await request('/api/life')).json();
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  raw.apps.local_main.settings = { defaultSenderId: 'guest' };
  writeFileSync(configPath, JSON.stringify(raw));
  const after = await (await request('/api/life')).json();
  assert.notEqual(after.revision, before.revision);
  for (const revision of [before.revision, after.revision]) {
    const response = await request('/api/life/messages', { revision, text: 'Whose room?' });
    assert.equal(response.status, 409);
  }
  assert.equal(allEvents(store).length, 0);
});

test('Life binds uploads and social sends to one private room, then invalidates data and drafts on forget', async t => {
  const { request, host, store, frames, root, manager } = await localWebUi(t);
  for (const route of ['/life', '/api/life', '/app/life/main.js', '/app/life/studio.webp']) {
    assert.equal((await request(route, undefined, { Authorization: '' })).status, 401);
  }
  const page = await request('/life');
  assert.match(page.headers.get('content-security-policy')!, /script-src 'self' 'sha256-/);
  assert.match(await page.text(), /src="\/app\/life\/main.js"/);
  assert.match((await request('/app/life/day.webp')).headers.get('content-type')!, /image\/webp/);
  const read = async () => (await request('/api/life')).json();
  const { revision, name, configured } = await read();
  assert.equal(name, 'Leaf');
  assert.equal(configured, true);
  assert.equal(typeof revision, 'string');
  const send = (extra: object) => request('/api/life/messages', { revision, ...extra });
  assert.equal((await send({ text: 'hello', roomId: 'other' })).status, 400);
  assert.equal((await send({ text: 'hello', senderId: 'other' })).status, 400);
  assert.equal((await send({ text: 'hello', roomType: 'group' })).status, 400);
  assert.throws(() => manager.request(['manage', '--expect-binding', 'stale', 'local_main', 'send', '{"text":"wrong"}']), /settings/);
  assert.equal(allEvents(store).length, 0);
  const data = await picture().png().toBuffer();
  const upload = () => request('/api/life/uploads', { revision, mimeType: 'image/png', dataBase64: data.toString('base64') });
  const { token } = await (await upload()).json();
  const { messageId } = await (await send({ text: 'A window', uploadTokens: [token] })).json();
  assert.ok(messageId);
  assert.ok(frames.some(raw => raw.includes('--expect-binding') && !raw.includes('dataBase64')));
  const event = store.messageById('local:desk:private:main', messageId)!;
  assert.equal(event.source?.actor, 'local:user:owner');
  host.manage('local_main', 'send', { roomId: 'other', text: 'elsewhere' });
  const gallery = new DrawingLibrary(store.db, join(root, 'pictures'));
  const id = 'drawing:' + crypto.randomUUID();
  await gallery.save(id, data, 'png', {
    prompt: 'hidden prompt', model: 'example', sources: [], createdAt: Date.now(),
    references: [{ eventId: event.id, index: 0 }],
  });
  const { run, thought } = bindAppHost(store, host);
  thought.sources.add(event.id);
  const sent = await run('local_main__send_message', { text: 'Still lit', media: [id] });
  assert.equal(sent.outcome.status, 'success');
  const life = await read();
  assert.deepEqual(life.messages.map((m: any) => m.text), ['A window', 'Still lit']);
  assert.deepEqual(life.stories[0].entries, life.messages);
  assert.doesNotMatch(JSON.stringify(life), /hidden prompt|elsewhere/);
  const url = life.messages[0].media[0].url;
  assert.equal((await request(url)).status, 200);
  assert.equal((await request(life.messages[1].media[0].url)).status, 200);
  legacyV04(store).forget(event.id, { planVersion: legacyV04(store).forgetPreview(event.id).planVersion, deleteDrawings: true });
  assert.equal(gallery.get(id), undefined);
  assert.equal((await request(url)).status, 404);
  const after = await read();
  assert.notEqual(after.revision, revision);
  assert.notEqual(after.viewKey, life.viewKey);
  assert.deepEqual(after.messages, []);
  assert.deepEqual(after.stories, []);
  assert.equal((await send({ text: 'stale' })).status, 409);
  assert.equal((await upload()).status, 409);
});

test('authenticated WebUI stages four image formats, sends only tokens, previews retained images and purges them on forget', async t => {
  const { path, request, store, host, frames, dataDirectory } = await localWebUi(t);
  const tokens: string[] = [];
  const images = await Promise.all([picture().png().toBuffer(), picture().jpeg().toBuffer(), picture().webp().toBuffer(), picture().gif().toBuffer()]);
  const formats = ['png', 'jpeg', 'webp', 'gif'];
  for (const [i, bytes] of images.entries()) {
    const mimeType = 'image/' + formats[i];
    const filename = 'sample.' + formats[i];
    const result = await request(path + '/uploads', { filename, mimeType, dataBase64: bytes.toString('base64') });
    assert.equal(result.status, 200);
    const file = await result.json();
    assert.match(file.token, /^[\da-f-]{36}\.(png|jpg|webp|gif)$/);
    assert.deepEqual(file, { filename, mimeType, token: file.token, bytes: bytes.byteLength });
    const pending = join(dataDirectory, '.staging', file.token);
    if (process.platform !== 'win32') assert.equal(statSync(pending).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(pending), bytes);
    assert.equal((await request(path + '/media/' + file.token)).status, 404);
    tokens.push(file.token);
  }
  const result = await request(path, { roomId: 'cafe', roomType: 'group', senderId: 'alice', senderName: 'Alice', addressed: false, text: '@Leaf photo', uploadTokens: tokens });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).addressed, true);
  const frame = frames.find(line => line.includes('uploadTokens'))!;
  assert.ok(frame.length < 1000 && !frame.includes('dataBase64'));
  const event = allEvents(store)[0]!;
  assert.equal(event.source?.conversation, 'local:desk:group:cafe');
  assert.equal(event.source?.actor, 'local:user:alice');
  for (const [i, token] of tokens.entries()) {
    const route = path + '/media/' + token;
    const response = await request(route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Security-Policy'), "default-src 'none'");
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Content-Type'), 'image/' + formats[i]);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), images[i]);
    assert.deepEqual((await host.images(event)[i]!.load())?.data, images[i]);
    assert.equal((await request(route, undefined, { Authorization: '' })).status, 401);
    assert.equal(existsSync(join(dataDirectory, '.staging', token)), false);
  }
  legacyV04(store).forget(event.id);
  assert.deepEqual(readdirSync(join(dataDirectory, 'uploads')), []);
  assert.equal((await request(path + '/media/' + tokens[0])).status, 404);
  assert.equal((host.manage('local_main', 'view', { roomId: '*' }) as LocalChatViewResult).items.length, 0);
});

test('offline forget revokes access before startup reconciles the cache, uploads and missing-file ownership', async t => {
  const { path, request, store, manager, config, dataDirectory } = await localWebUi(t);
  const upload = { mimeType: 'image/png', dataBase64: (await picture().png().toBuffer()).toString('base64') };
  const tokens: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { token } = await (await request(path + '/uploads', upload)).json();
    tokens.push(token);
  }
  const sent = await (await request(path, { text: 'Do not retain', uploadTokens: tokens })).json();
  const source = store.messageById(sent.conversation, sent.messageId)!;
  await manager.stop();
  rmSync(join(dataDirectory, 'uploads', tokens[1]!));
  const offline = new Store(config.database);
  try { legacyV04(offline).forget(source.id); } finally { offline.close(); }
  assert.ok(existsSync(join(dataDirectory, 'uploads', tokens[0]!)));
  assert.equal((await request(path + '/media/' + tokens[0])).status, 404);
  const host = new AppHost();
  const registry = new AppRegistry({ builtins: [createLocalChatRegistration()] });
  const restarted = new AppManager({ config: { ...config, apps: { local_main: config.apps.local_main! } }, registry, host, store });
  try {
    await restarted.start();
    assert.deepEqual(readdirSync(join(dataDirectory, 'uploads')), []);
    assert.deepEqual(store.setting('app:local_main:uploadOwners', {}), {});
    assert.deepEqual(store.setting('app:local_main:messages', []), []);
    assert.deepEqual((host.manage('local_main', 'view', {}) as LocalChatViewResult).items, []);
  } finally { await restarted.stop(); }
});

async function packagedChatWithPhoto(t: TestContext, instanceId = 'local') {
  const dir = makeTempDir(t);
  await installPackagedApp(join(dir, 'apps'), 'local-chat');
  const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  raw.apps = { [instanceId]: { app: 'local-chat', accountId: 'desk' } };
  const configPath = join(dir, 'config.json');
  writeFileSync(join(dir, raw.personaFile), 'A leaf.');
  writeFileSync(configPath, JSON.stringify(raw));
  const config = loadConfig(configPath);
  const store = new Store(config.database);
  const registry = new AppRegistry({ appsDirectory: config.appsDirectory });
  const host = new AppHost();
  const manager = new AppManager({ config, registry, host, store });
  await manager.start();
  const token = crypto.randomUUID() + '.png';
  const dataDirectory = join(config.appsDataDirectory, instanceId);
  const png = await picture().png().toBuffer();
  mkdirSync(join(dataDirectory, '.staging'), { recursive: true });
  writeFileSync(join(dataDirectory, '.staging', token), png);
  const text = 'Forgotten photo 6b2f8f';
  const sent = host.manage(instanceId, 'send', { text, uploadTokens: [token] }) as LocalChatManageSendResult;
  const event = store.messageById(sent.conversation, sent.messageId)!;
  const uploaded = join(dataDirectory, 'uploads', token);
  assert.deepEqual(readFileSync(uploaded), png);
  const withProbe = (probe: AppDefinition) => new AppManager({
    config: { ...config, apps: { [probe.id]: true, ...config.apps } }, host: new AppHost(), store,
    registry: new AppRegistry({ appsDirectory: config.appsDirectory, builtins: [{ manifest: probe, definition: probe }] }),
  });
  const assertCleanSnapshot = (backupDir: string) => {
    assert.ok(existsSync(join(backupDir, 'life.sqlite')));
    for (const file of readdirSync(backupDir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const contents = readFileSync(join(file.parentPath, file.name));
      assert.notEqual(file.name, token);
      assert.ok(!contents.includes(text), `forgotten text in ${file.name}`);
      assert.ok(!contents.includes(token), `forgotten image reference in ${file.name}`);
      assert.ok(!contents.includes(png), `forgotten PNG in ${file.name}`);
    }
  };
  return { dir, configPath, config, store, registry, manager, event, text, uploaded, assertCleanSnapshot, withProbe };
}

function assertLegacyCleanupFinished(store: Store) {
  assert.equal(store.setting('appsForgetCleanupSeq', null), null);
  assert.equal(store.setting('forgetSeq', null), null);
}

test('memory controls keep Local Chat uploads, trigger no App cleanup and allow snapshots even after the App stops', async t => {
  const { configPath, config, store, manager, event, uploaded, withProbe, text } = await packagedChatWithPhoto(t);
  await manager.stop();
  let calls = 0;
  const restarted = withProbe(defineApp({
    id: 'probe', apiVersion: 3,
    setup(ctx) { ctx.history.subscribeForgotten?.(() => { calls++; }); },
  }));
  try {
    // A legacy pair already acknowledged by the old daemon must be retired without replay.
    store.setSetting('forgetSeq', 7);
    store.setSetting('appsForgetCleanupSeq', 7);
    await restarted.start();
    assertLegacyCleanupFinished(store);
    const memory = store.writeMemory({ kind: 'note', title: 'Photo', content: text, sources: [event.id], importance: 4 }, false);
    for (const op of ['weaken', 'retire', 'restore']) {
      handleControl(store, { args: ['memory', op, memory.id] });
      assertLegacyCleanupFinished(store);
      assert.equal(calls, 0);
      assert.equal(store.event(event.id)?.text, event.text);
      assert.ok(existsSync(uploaded));
    }
    await restarted.stop();
    handleControl(store, { args: ['memory', 'correct', memory.id, 'Revised'] });
    assertLegacyCleanupFinished(store);
    const backup = createBackup(configPath, config, undefined, undefined, store);
    assert.ok(backup.manifest.appsData.count > 0);
    assert.ok(existsSync(uploaded));
  } finally {
    await restarted.stop();
    store.close();
  }
});

test('offline forget blocks snapshots and pre-restore safety backups until packaged Local Chat cleans up', async t => {
  const { dir, configPath, config, store, registry, manager, event, text, uploaded, assertCleanSnapshot } = await packagedChatWithPhoto(t);
  const old = createBackup(configPath, config, join(dir, 'old'), undefined, store);
  await manager.stop();
  store.close();
  const offline = new Store(config.database);
  try {
    legacyV04(offline).forget(event.id);
    assert.equal(offline.event(event.id), undefined);
    assert.ok(JSON.stringify(offline.setting('app:local:messages', [])).includes(text));
    assert.ok(existsSync(uploaded));
    assert.ok(inspectHealth(config, offline).warnings.some(w => w.includes('Legacy App cleanup is pending')));
  } finally { offline.close(); }

  const pending = /forget cleanup.*pending.*start the daemon/i;
  assert.throws(() => createBackup(configPath, config), pending);
  for (const dryRun of [true, false]) {
    assert.throws(() => restoreBackup(old.backupDir, configPath, { dryRun }), pending);
  }
  assert.equal(existsSync(join(dir, 'data', 'backups')), false);

  const reopened = new Store(config.database);
  const restarted = new AppManager({ config, registry, host: new AppHost(), store: reopened });
  try {
    await restarted.start();
    assert.deepEqual(reopened.setting('app:local:messages', []), []);
    assert.equal(existsSync(uploaded), false);
    assertLegacyCleanupFinished(reopened);
    assert.ok(!inspectHealth(config, reopened).warnings.some(w => w.includes('Legacy App cleanup')));
  } finally {
    await restarted.stop();
    reopened.close();
  }
  assertCleanSnapshot(createBackup(configPath, config).backupDir);
});

test('online forget cleans packaged Local Chat before an immediate hot backup', async t => {
  const { configPath, config, store, manager, event, uploaded, assertCleanSnapshot } = await packagedChatWithPhoto(t);
  try {
    legacyV04(store).forget(event.id);
    assertLegacyCleanupFinished(store);
    assert.deepEqual(store.setting('app:local:messages'), []);
    assert.equal(existsSync(uploaded), false);
    assertCleanSnapshot(createBackup(configPath, config, undefined, undefined, store).backupDir);
  } finally {
    await manager.stop();
    store.close();
  }
});

test('a failed Local Chat unlink blocks hot and pre-restore backups until reload deletes the forgotten image', async t => {
  const { dir, configPath, config, store, manager, event, uploaded, assertCleanSnapshot } = await packagedChatWithPhoto(t);
  try {
    const old = createBackup(configPath, config, join(dir, 'old'), undefined, store);
    const image = manager.host.images(event)[0]!;
    const uploads = dirname(uploaded);
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(uploads, 0o500);
      try { legacyV04(store).forget(event.id); } finally { chmodSync(uploads, 0o700); }
    } else {
      // Windows and root can still unlink in a read-only directory.
      const unlink = fs.unlinkSync;
      t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
        if (file === uploaded) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        unlink(file);
      });
      syncBuiltinESMExports();
      try { legacyV04(store).forget(event.id); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    }
    assert.ok(existsSync(uploaded));
    assert.deepEqual(store.setting('app:local:uploadOwners'), {});
    assert.deepEqual(store.setting('app:local:messages'), []);
    assert.equal(await image.load(), undefined);
    assert.ok(store.logs().some(log => log.kind === 'app_error' && (log.data as { instance: string }).instance === 'local'));
    assert.ok(store.setting('appsForgetCleanupSeq', 0) < store.setting('forgetSeq', 0));
    const pending = /forget cleanup.*pending/i;
    assert.throws(() => createBackup(configPath, config, undefined, undefined, store), pending);
    for (const dryRun of [true, false]) {
      assert.throws(() => restoreBackup(old.backupDir, configPath, { dryRun }), pending);
    }
    assert.equal(existsSync(join(dir, 'data', 'backups')), false);
    assert.equal((await manager.reload('local')).status, 'done');
    assert.equal(existsSync(uploaded), false);
    assertLegacyCleanupFinished(store);
    assertCleanSnapshot(createBackup(configPath, config, undefined, undefined, store).backupDir);
  } finally {
    await manager.stop();
    store.close();
  }
});

test('orphan upload deletion tries every file, reports the first error and tolerates concurrent removal', async t => {
  const { host, dataDirectory } = await localSandbox(t);
  const uploads = join(dataDirectory, 'uploads');
  mkdirSync(uploads);
  for (let i = 0; i < 3; i++) writeFileSync(join(uploads, crypto.randomUUID() + '.png'), 'orphan');
  const purge = () => host.manage('local_main', 'purge_orphan_uploads', {});
  const unlink = fs.unlinkSync;
  let attempts = 0;
  t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    if (attempts === 2) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    if (attempts > 3) unlink(file); // Another cleanup won the race after lstat.
    unlink(file);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(purge, { code: 'EBUSY' });
    assert.equal(readdirSync(uploads).length, 2);
    assert.deepEqual(purge(), { removed: 0 });
    assert.deepEqual(readdirSync(uploads), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('disabled Local Chat keeps offline cleanup pending until it is enabled by hot reload', async t => {
  const { dir, configPath, config, store, registry, manager, event, uploaded, assertCleanSnapshot } = await packagedChatWithPhoto(t);
  await manager.stop();
  legacyV04(store).forget(event.id);
  const disabled = structuredClone(config);
  disabled.apps.local!.enabled = false;
  const restarted = new AppManager({
    config: disabled, registry, host: new AppHost(), store, readConfig: () => config,
  });
  try {
    await restarted.start();
    assert.equal(store.setting('appsForgetCleanupSeq', 0), 0);
    assert.equal(store.setting('forgetSeq'), 1);
    assert.throws(() => createBackup(configPath, config, undefined, undefined, store), /forget cleanup.*pending/i);
    assert.equal(existsSync(join(dir, 'data', 'backups')), false);
    assert.ok(existsSync(uploaded));

    assert.equal((await restarted.reload('local')).status, 'done');
    assertLegacyCleanupFinished(store);
    assert.equal(existsSync(uploaded), false);
    assertCleanSnapshot(createBackup(configPath, config, undefined, undefined, store).backupDir);
  } finally {
    await restarted.stop();
    store.close();
  }
});

test('RSS reusing a removed Local Chat instance ID cannot acknowledge its offline forget', async t => {
  const { configPath, config, store, registry, manager, event, text, uploaded, assertCleanSnapshot } = await packagedChatWithPhoto(t, 'main');
  await manager.stop();
  legacyV04(store).forget(event.id);
  const removed = new AppManager({ config: { ...config, apps: {} }, registry, host: new AppHost(), store });
  await removed.start();
  await removed.stop();

  await installPackagedApp(config.appsDirectory, 'rss');
  const original = readFileSync(configPath, 'utf8');
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(original), apps: { main: { app: 'rss' } } }));
  const replacement = loadConfig(configPath);
  const restarted = new AppManager({ config: replacement, registry, host: new AppHost(), store, readConfig: () => loadConfig(configPath) });
  try {
    await restarted.start();
    assert.equal(restarted.host.get('main')?.appId, 'rss');
    assert.ok(JSON.stringify(store.setting('app:main:messages')).includes(text));
    assert.ok(existsSync(uploaded));
    assert.ok(store.setting('appsForgetCleanupSeq', 0) < store.setting('forgetSeq', 0));
    assert.throws(() => createBackup(configPath, replacement, undefined, undefined, store), /forget cleanup.*pending/i);
    assert.equal((await restarted.reload('main')).status, 'done');
    assert.throws(() => createBackup(configPath, replacement), /forget cleanup.*pending/i);

    writeFileSync(configPath, original);
    assert.equal((await restarted.reload('main')).status, 'done');
    assert.equal(restarted.host.get('main')?.appId, 'local-chat');
    assert.deepEqual(store.setting('app:main:messages'), []);
    assert.equal(existsSync(uploaded), false);
    assertLegacyCleanupFinished(store);
    assertCleanSnapshot(createBackup(configPath, config).backupDir);
  } finally {
    await restarted.stop();
    store.close();
  }
});

async function instanceReplacement(t: TestContext, ids: string[], start: (ctx: AppContext) => void) {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  const original = defineApp({ id: 'old', apiVersion: 3, traits: { multiInstance: true }, setup() {} });
  const replacement = defineApp({
    id: 'new', apiVersion: 3, traits: { multiInstance: true },
    setup(ctx) { ctx.onStart(() => start(ctx)); },
  });
  const registry = new AppRegistry({ builtins: [original, replacement].map(definition => ({ manifest: definition, definition })) });
  const configFor = (app: string) => makeAppTestConfig({
    appsDirectory: join(dir, 'apps'), appsDataDirectory: join(dir, 'data'),
    apps: Object.fromEntries(ids.map(id => [id, { app }])),
  });
  const manager = new AppManager({ config: configFor('old'), registry, host: new AppHost(), store, readConfig: () => configFor('new') });
  deferCleanup(t, async () => {
    await manager.stop();
    store.close();
  });
  await manager.start();
  return { dir, manager, store };
}

test('instance ownership follows stored settings and files but excludes only top-level drafts', async t => {
  const { dir, manager, store } = await instanceReplacement(t, ['main_1', 'mainx1', 'files'], ctx => ctx.storage.set('initialized', true));
  const source = store.receive({ key: 'source', kind: 'app:old:note', at: Date.now(), text: 'forgotten', payload: {} }, true)!;
  store.setSetting('app:mainx1:cache', source.text);
  for (const path of [join('main_1', '.staging'), join('files', 'nested', '.staging')]) {
    const folder = join(dir, 'data', path);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'image'), 'data');
  }
  assert.equal((await manager.reload('all')).status, 'done');
  // The underscore is literal. The new App may initialize its own empty namespace.
  assert.deepEqual(store.setting('appInstanceOwners'), { main_1: 'new', mainx1: 'old', files: 'old' });
  legacyV04(store).forget(source.id);
  assert.equal(store.setting('appsForgetCleanupSeq', 0), 0);
});

test('a failed cross-App reload returns instance ownership only when the candidate left no data', async t => {
  const { manager, store } = await instanceReplacement(t, ['empty', 'written'], ctx => {
    if (ctx.instanceId === 'written') ctx.storage.set('cache', 'pending');
    throw new Error('failed to start');
  });
  for (const id of ['empty', 'written']) {
    assert.equal((await manager.reload(id)).status, 'failed');
    assert.equal(manager.host.get(id)?.appId, 'old');
  }
  assert.deepEqual(store.setting('appInstanceOwners'), { empty: 'old', written: 'new' });
});

test('startup replays offline forget for an App that only cleans its cache in subscribeForgotten', async t => {
  const { configPath, config, store, manager, event, text, assertCleanSnapshot, withProbe } = await packagedChatWithPhoto(t);
  await manager.stop();
  let notified = 0;
  const probe = defineApp({
    id: 'probe', apiVersion: 3,
    setup(ctx) {
      ctx.manage?.('cache', () => ctx.storage.set('cache', ctx.history.event(event.id)!.text));
      ctx.history.subscribeForgotten?.(() => {
        notified++;
        ctx.storage.set('cache', '');
      });
    },
  });
  const running = withProbe(probe);
  const restarted = withProbe(probe);
  try {
    await running.start();
    running.host.manage('probe', 'cache', {});
    await running.stop();
    const offline = new Store(config.database);
    try { legacyV04(offline).forget(event.id); } finally { offline.close(); }
    assert.equal(notified, 0);
    assert.equal(store.setting('app:probe:cache'), text);
    assert.throws(() => createBackup(configPath, config), /forget cleanup.*pending/i);

    await restarted.start();
    assert.equal(notified, 1);
    assert.equal(store.setting('app:probe:cache'), '');
    assertLegacyCleanupFinished(store);
    assertCleanSnapshot(createBackup(configPath, config).backupDir);
  } finally {
    await restarted.stop();
    store.close();
  }
});

test('a failed forget listener leaves backups blocked until reload retries it without interrupting other Apps or later listeners', async t => {
  const { configPath, config, store, manager, event, text, uploaded, assertCleanSnapshot, withProbe } = await packagedChatWithPhoto(t);
  await manager.stop();
  let attempts = 0;
  let notified = 0;
  const probe = defineApp({
    id: 'probe', apiVersion: 3,
    setup(ctx) {
      ctx.manage?.('cache', () => ctx.storage.set('cache', ctx.history.event(event.id)!.text));
      ctx.history.subscribeForgotten?.(() => {
        if (++attempts === 1) throw new Error('cleanup failed');
        ctx.storage.set('cache', '');
      });
      const observe = () => { notified++; };
      const unsubscribe = ctx.history.subscribeForgotten?.(observe);
      ctx.history.subscribeForgotten?.(observe);
      unsubscribe?.();
    },
  });
  const restarted = withProbe(probe);
  try {
    await restarted.start();
    restarted.host.manage('probe', 'cache', {});
    legacyV04(store).forget(event.id);
    assert.equal(attempts, 1);
    assert.equal(notified, 1);
    assert.equal(store.setting('app:probe:cache'), text);
    assert.equal(existsSync(uploaded), false);
    assert.deepEqual(store.setting('app:local:messages'), []);
    assert.equal(store.setting('appsForgetCleanupSeq', 0), 0);
    assert.throws(() => createBackup(configPath, config, undefined, undefined, store), /forget cleanup.*pending/i);
    assert.equal((await restarted.reload('local')).status, 'done');
    assert.throws(() => createBackup(configPath, config), /forget cleanup.*pending/i);
    assert.equal((await restarted.reload('probe')).status, 'done');
    assert.equal(attempts, 2);
    assert.equal(notified, 2);
    assert.equal(store.setting('app:probe:cache'), '');
    assertLegacyCleanupFinished(store);
    assertCleanSnapshot(createBackup(configPath, config).backupDir);
  } finally {
    await restarted.stop();
    store.close();
  }
});

test('a failed startup with only App files cannot acknowledge cleanup, even while another App is running', async t => {
  const { configPath, config, store, manager, event, withProbe } = await packagedChatWithPhoto(t);
  await manager.stop();
  legacyV04(store).forget(event.id);
  const cache = join(config.appsDataDirectory, 'probe', 'nested');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'cache'), 'pending');
  let fail = true;
  const probe = defineApp({
    id: 'probe', apiVersion: 3,
    setup(ctx) {
      ctx.onStart(() => {
        if (fail) throw new Error('failed to start');
        rmSync(cache, { recursive: true });
      });
    },
  });
  const restarted = withProbe(probe);
  try {
    await restarted.start();
    assert.equal(restarted.list().find(instance => instance.instanceId === 'probe')?.state, 'failed');
    assert.equal(store.setting('appsForgetCleanupSeq', 0), 0);
    assert.throws(() => createBackup(configPath, config), /forget cleanup.*pending/i);
    fail = false;
    assert.equal((await restarted.reload('probe')).status, 'done');
    assertLegacyCleanupFinished(store);
    assert.equal(createBackup(configPath, config).manifest.appsData.count, 0);
  } finally {
    await restarted.stop();
    store.close();
  }
});

test('a second forget cannot acknowledge an earlier cleanup that is still in progress', async t => {
  const { configPath, config, store, manager, event, withProbe, assertCleanSnapshot } = await packagedChatWithPhoto(t);
  await manager.stop();
  const gate = deferred();
  let calls = 0;
  const restarted = withProbe(defineApp({
    id: 'probe', apiVersion: 3,
    setup(ctx) {
      ctx.history.subscribeForgotten?.(() => { if (++calls === 1) return gate.promise; });
    },
  }));
  try {
    await restarted.start();
    const other = store.receive({ key: 'other', kind: 'app:probe:note', at: Date.now(), text: 'other', payload: {} }, true)!;
    legacyV04(store).forget(event.id);
    legacyV04(store).forget(other.id);
    assert.equal(store.setting('appsForgetCleanupSeq', 0), 0);
    assert.throws(() => createBackup(configPath, config), /forget cleanup.*pending/i);
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    assertLegacyCleanupFinished(store);
    assertCleanSnapshot(createBackup(configPath, config).backupDir);
  } finally {
    gate.resolve();
    await restarted.stop();
    store.close();
  }
});

for (const fail of [false, true]) test(`a forget during ${fail ? 'failed' : 'successful'} hot reload stays pending until the replacement cache is clean`, async t => {
  const { configPath, config, store, manager, event, text, withProbe, assertCleanSnapshot } = await packagedChatWithPhoto(t);
  await manager.stop();
  const starting = deferred();
  const resume = deferred();
  let starts = 0;
  const restarted = withProbe(defineApp({
    id: 'probe', apiVersion: 3,
    setup(ctx) {
      ctx.onStart(async () => {
        const cached = ctx.history.event(event.id)?.text;
        if (++starts === 2) {
          starting.resolve();
          await resume.promise;
        }
        ctx.storage.set('cache', cached ?? '');
        if (starts === 2 && fail) throw new Error('failed after writing cache');
      });
      ctx.history.subscribeForgotten?.(() => ctx.storage.set('cache', ''));
    },
  }));
  try {
    await restarted.start();
    assert.equal(store.setting('app:probe:cache'), text);
    const reload = restarted.reload('probe');
    await starting.promise;
    legacyV04(store).forget(event.id);
    assert.throws(() => createBackup(configPath, config), /forget cleanup.*pending/i);
    resume.resolve();
    assert.equal((await reload).status, fail ? 'failed' : 'done');
    if (fail) {
      assert.equal((await restarted.reload('local')).status, 'done');
      assert.throws(() => createBackup(configPath, config), /forget cleanup.*pending/i);
      assert.equal((await restarted.reload('probe')).status, 'done');
    }
    assert.equal(store.setting('app:probe:cache'), '');
    assertLegacyCleanupFinished(store);
    assertCleanSnapshot(createBackup(configPath, config).backupDir);
  } finally {
    resume.resolve();
    await restarted.stop();
    store.close();
  }
});

test('local uploads enforce credentials, type, size and claim boundaries and sweep expired staging files', async t => {
  const { path, request, store, host, dataDirectory } = await localWebUi(t);
  const route = path + '/uploads';
  const bytes = await picture().png().toBuffer();
  const upload = { mimeType: 'image/png', dataBase64: bytes.toString('base64') };
  assert.equal((await request(route, upload, { Authorization: '' })).status, 401);
  assert.equal((await request(route, upload, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await request(route.replace('local_main', 'workspace'), upload)).status, 400);
  assert.equal((await request(route.replace('local_main', 'local_off'), upload)).status, 409);
  assert.equal((await request(route.replace('local_main', 'missing'), upload)).status, 404);
  for (const invalid of [
    { mimeType: 'image/svg+xml' }, { mimeType: 'image/jpeg' }, { filename: '../fake.png' },
    { dataBase64: 'invalid***' }, { dataBase64: Buffer.from('<html><script>alert(0)</script>').toString('base64') },
  ]) assert.equal((await request(route, { ...upload, ...invalid })).status, 400);
  const limit = 5 * 1024 * 1024;
  const large = Buffer.alloc(limit + 1);
  bytes.copy(large);
  assert.equal((await request(route, { ...upload, dataBase64: large.toString('base64') })).status, 413);
  assert.equal((await request(route, { ...upload, dataBase64: 'x'.repeat(8 * 1024 * 1024) })).status, 413);
  const staging = join(dataDirectory, '.staging');
  const old = join(staging, (await (await request(route, upload)).json()).token);
  utimesSync(old, 0, 0);
  const { token } = await (await request(route, { ...upload, dataBase64: large.subarray(0, limit).toString('base64') })).json();
  assert.equal(existsSync(old), false);
  assert.equal(statSync(join(staging, token)).size, limit);
  for (const uploadTokens of [['../outside.png'], [token, token], [1], Array.from({ length: 5 }, () => crypto.randomUUID() + '.png')]) {
    assert.equal((await request(path, { uploadTokens })).status, 400);
    assert.throws(() => host.manage('local_main', 'send', { uploadTokens }), /uploadTokens/);
  }
  assert.equal((await request(path, { uploadTokens: [token, crypto.randomUUID() + '.png'] })).status, 400);
  assert.equal(existsSync(join(staging, token)), true, 'a bad batch leaves valid tokens unclaimed');
  assert.equal(allEvents(store).length, 0);
  assert.equal((await request(path, { uploadTokens: [token] })).status, 200);
  assert.equal((await request(path, { uploadTokens: [token] })).status, 400);
  assert.equal((await request(path + '/media/..%2F' + token)).status, 404);
  const orphan = join(dataDirectory, 'uploads', crypto.randomUUID() + '.png');
  writeFileSync(orphan, bytes);
  assert.deepEqual(host.manage('local_main', 'purge_orphan_uploads', {}), { removed: 1 });
  assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(join(dataDirectory, 'uploads', token)), true);
});

test('local-chat refuses symlinked staging, image files and preview paths', { skip: process.platform === 'win32' }, async t => {
  const { path, request, dataDirectory, root, store, host, manager } = await localWebUi(t);
  const bytes = await picture().png().toBuffer();
  const outside = join(root, crypto.randomUUID() + '.png');
  writeFileSync(outside, bytes);
  utimesSync(outside, 0, 0);
  const upload = { mimeType: 'image/png', dataBase64: bytes.toString('base64') };
  const staging = join(dataDirectory, '.staging');
  symlinkSync(root, staging);
  assert.equal((await manager.reload('local_main')).status, 'done');
  assert.deepEqual(readFileSync(outside), bytes, 'startup cleanup must not follow a symlinked staging directory');
  assert.equal((await request(path + '/uploads', upload)).status, 400);
  rmSync(staging);
  const { token } = await (await request(path + '/uploads', upload)).json();
  const link = crypto.randomUUID() + '.png';
  symlinkSync(outside, join(staging, link));
  assert.equal((await request(path, { uploadTokens: [link] })).status, 400);
  assert.equal((await request(path, { uploadTokens: [token] })).status, 200);
  const target = join(dataDirectory, 'uploads', token);
  rmSync(target);
  symlinkSync(outside, target);
  assert.equal((await request(path + '/media/' + token)).status, 404);
  assert.equal(await host.images(allEvents(store)[0]!)[0]!.load(), undefined);
  legacyV04(store).forget(allEvents(store)[0]!.id);
  assert.deepEqual(readFileSync(outside), bytes);
});

test('local-chat media preview and upload loader distinguish 64-bit NTFS-style inodes that collide in IEEE-754 Number', async t => {
  const { path, request, dataDirectory, store, host } = await localWebUi(t);
  const bytes = await picture().png().toBuffer();
  const { token } = await (await request(path + '/uploads', { mimeType: 'image/png', dataBase64: bytes.toString('base64') })).json();
  assert.equal((await request(path, { uploadTokens: [token] })).status, 200);
  const target = join(fs.realpathSync(dataDirectory), 'uploads', token);
  const event = allEvents(store)[0]!;
  const beforeIno = 0x0040_0000_0001_2344n;
  const afterIno = 0x0040_0000_0001_2345n;
  assert.notEqual(beforeIno, afterIno);
  assert.equal(Number(beforeIno), Number(afterIno));
  const realLstat = fs.lstatSync;
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  const realClose = fs.closeSync;
  const withPatch = <T extends fs.Stats | fs.BigIntStats>(stat: T, patch: Record<string, unknown>): T =>
    Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, patch);
  let targetFd: number | undefined;
  let fstatIno = afterIno;
  let growOnSecondFstat = false;
  let fstatCallsForFd = 0;
  let inspected = 0;
  let checkedFd = 0;
  t.mock.method(fs, 'lstatSync', (filePath: fs.PathLike, options?: fs.StatSyncOptions) => {
    const result = realLstat(filePath, options);
    if (result && filePath === target) {
      inspected++;
      return withPatch(result, { ino: options?.bigint ? beforeIno : Number(beforeIno) });
    }
    return result;
  });
  t.mock.method(fs, 'openSync', (filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = realOpen(filePath, flags, mode);
    if (filePath === target) {
      targetFd = fd;
      fstatCallsForFd = 0;
    }
    return fd;
  });
  t.mock.method(fs, 'fstatSync', (fd: number, options?: fs.StatOptions) => {
    const result = realFstat(fd, options);
    if (fd === targetFd) {
      checkedFd++;
      fstatCallsForFd++;
      const patch: Record<string, unknown> = { ino: options?.bigint ? fstatIno : Number(fstatIno) };
      if (growOnSecondFstat && fstatCallsForFd >= 2) {
        patch.size = options?.bigint ? (result.size as bigint) + 1n : Number(result.size) + 1;
      }
      return withPatch(result, patch);
    }
    return result;
  });
  t.mock.method(fs, 'closeSync', (fd: number) => {
    if (fd === targetFd) targetFd = undefined;
    realClose(fd);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  // Distinct 64-bit BigInt inodes that collide in Number must be rejected by both readLocalMedia and readUpload.
  assert.equal((await request(path + '/media/' + token)).status, 404);
  assert.equal(inspected, 1);
  assert.equal(checkedFd, 1);
  assert.equal(await host.images(event)[0]!.load(), undefined);
  assert.equal(inspected, 2);
  assert.equal(checkedFd, 2);

  // Matching 64-bit BigInt inodes above MAX_SAFE_INTEGER still load cleanly.
  fstatIno = beforeIno;
  const ok = await request(path + '/media/' + token);
  assert.equal(ok.status, 200);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes);
  assert.deepEqual(await host.images(event)[0]!.load(), { data: bytes, mimeType: 'image/png' });

  // A file that grows during read must be rejected on post-read fstat verification.
  growOnSecondFstat = true;
  assert.equal((await request(path + '/media/' + token)).status, 404);
  assert.equal(await host.images(event)[0]!.load(), undefined);
});

test('local-chat resolves drawing thumbnails and previews only sent, unredacted voice clips', async t => {
  const { path, request, host, store, root } = await localWebUi(t);
  const id = crypto.randomUUID();
  const voice = 'voice:' + id;
  const drawing = 'drawing:' + crypto.randomUUID();
  const bytes = sampleWav();
  mkdirSync(join(root, 'voice_local'));
  writeFileSync(join(root, 'voice_local', id + '.wav'), bytes);
  store.setSetting('app:voice_local:library', [{ id: voice, ext: 'wav', mimeType: 'audio/wav' }]);
  const route = path + '/media/' + encodeURIComponent(voice);
  assert.equal((await request(route)).status, 404);
  const { run, thought } = bindAppHost(store, host);
  host.manage('local_main', 'send', { text: 'Any music?' });
  const source = allEvents(store)[0]!;
  thought.sources.add(source.id);
  const sent = await run('local_main__send_message', { media: [drawing, voice] });
  assert.equal(sent.outcome.status, 'success');
  const [item] = (host.manage('local_main', 'view', {}) as LocalChatViewResult).items;
  assert.equal(item?.media?.[0]?.url, '/api/gallery/' + encodeURIComponent(drawing) + '/image');
  assert.equal(item?.media?.[1]?.url, route);
  const res = await request(route);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'audio/wav');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  legacyV04(store).forget(source.id);
  assert.equal((await request(route)).status, 404);
});

test('bundled local-chat recordFormatter respects configured timezone and never mislabels incoming senderId === accountId as me', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-zone-');
  const outDir = join(dir, 'local-chat');
  await packageApp('local-chat', outDir);
  const bundle = await import(pathToFileURL(join(outDir, 'index.mjs')).href);

  const at = Date.parse('2026-10-01T12:59:00Z'); // 08:59 in America/New_York, 20:59 in Asia/Shanghai
  const store = new Store(':memory:', false, 'America/New_York');
  deferCleanup(t, () => store.close());

  const event = store.receive(
    toPublishedInboundEvent(
      {
        key: 'local-zone',
        kind: 'message',
        at,
        text: 'Good morning locally',
        actor: 'owner',
        actorName: 'Owner',
        messageId: 'lmsg_zone_1',
        conversation: { type: 'private', id: 'main' },
      },
      // Intentionally set accountId === actorId ('owner') to confirm own:false stays labeled Owner, not 'me'.
      { platform: 'local', accountId: 'owner' },
      'local_main',
    ),
    true,
  )!;

  const record = new ChatRecord(
    store,
    event.source!.conversation!,
    {},
    undefined,
    undefined,
    [bundle.localChatRecordFormatter],
    'America/New_York',
  );
  const page = record.page(at - 60_000, 10).text;
  assert.match(page, /^— 2026-10-01 —$/m);
  assert.match(page, /^08:59:00 #\w{8} Owner: Good morning locally$/m);
  assert.doesNotMatch(page, /20:59:00/);
  assert.match(page, /Times are -04:00 \(America\/New_York\)\./);
});

// ============================================================================
// 3. Capabilities (messaging.*), operator permissions, and cross-app E2E sharing
// ============================================================================

test('local-chat messaging capabilities support conversation refs, room_id, defaultRoom fallback, operator permissions, and cross-app sharing', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-caps-');
  const appsDir = join(dir, 'apps');
  const dataDir = join(dir, 'data');

  await Promise.all([
    installPackagedApp(appsDir, 'local-chat'),
    installPackagedApp(appsDir, 'bilibili'),
    installPackagedApp(appsDir, 'xiaohongshu'),
    installPackagedApp(appsDir, 'music'),
    installPackagedApp(appsDir, 'voice-tts'),
  ]);

  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  // Seed voice clip, music track, bilibili video, and xiaohongshu note so cross-app sharing requires zero external network.
  const voiceId = `voice:${crypto.randomUUID()}`;
  const voiceUuid = voiceId.slice('voice:'.length);
  const voiceDir = join(dataDir, 'voice_main');
  mkdirSync(voiceDir, { recursive: true });
  const wavBytes = sampleWav();
  writeFileSync(join(voiceDir, `${voiceUuid}.wav`), wavBytes);
  store.setSetting('app:voice_main:library', [{
    id: voiceId,
    text: 'Hello local room',
    voice: 'alloy',
    model: 'gpt-4o-mini-tts',
    format: 'wav',
    mimeType: 'audio/wav',
    ext: 'wav',
    bytes: wavBytes.byteLength,
    durationSeconds: 1,
    speed: 1,
    createdAt: Date.now(),
    uses: [],
  }]);
  store.setSetting('app:music_main:history', [{
    id: 'itunes:1440857781',
    source: 'itunes',
    title: 'Haru',
    artist: 'Yorushika',
    url: 'https://music.apple.com/cn/album/haru/1440857781',
    discoveredAt: 1_700_000_000_000,
    saved: true,
  }]);
  store.setSetting('app:bili_main:history', [{
    id: 'BV1xx411c7mD',
    title: 'Clouds Tutorial',
    author: 'Painter',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    discoveredAt: 1_700_000_000_000,
  }]);
  const noteId = '64f1a2b3c4d5e6f7a8b9c0d1';
  store.setSetting('app:xhs_main:history', [{
    id: noteId,
    title: 'Sky Watercolor',
    author: 'Sketcher',
    url: `https://www.xiaohongshu.com/explore/${noteId}`,
    locator: { token: 'xhs-test-token', source: 'pc_share' },
    discoveredAt: 1_700_000_000_000,
  }]);

  const drawingId = 'drawing:22222222-3333-4444-5555-666666666666';
  const drawingUuid = drawingId.slice('drawing:'.length);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const callerApp: BuiltinAppRegistration = {
    manifest: { id: 'cap-caller', apiVersion: 3 },
    definition: () => defineApp({
      id: 'cap-caller',
      apiVersion: 3,
      setup(ctx) {
        ctx.resolveMedia(ref =>
          ref === drawingId
            ? { data: pngBytes, mimeType: 'image/png', filename: `${drawingUuid}.png` } satisfies ResolvedMedia
            : undefined,
        );
        ctx.tool({
          name: 'invoke',
          description: 'Invoke a peer capability',
          parameters: {
            type: 'object',
            properties: {
              instance: { type: 'string' },
              capability: { type: 'string' },
              payload: { type: 'object' },
            },
            required: ['instance', 'capability', 'payload'],
          },
          execute: (args: { instance: string; capability: string; payload: Record<string, unknown> }, call) =>
            call.apps.invokeCapability!(args.instance, args.capability, args.payload),
        });
      },
    }),
  };

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: dataDir,
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'main' },
      },
      local_readonly: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk_ro',
        tools: { allow: '*', deny: ['send_message'] },
      },
      bili_main: { app: 'bilibili', enabled: true },
      xhs_main: { app: 'xiaohongshu', enabled: true },
      music_main: { app: 'music', enabled: true },
      voice_main: { app: 'voice-tts', enabled: true },
      'cap-caller': { app: 'cap-caller', enabled: true },
    },
  });

  const registry = new AppRegistry({ appsDirectory: appsDir, builtins: [callerApp] });
  const host = new AppHost();
  const manager = new AppManager({ config: cfg, registry, host, store });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  // Operator tools.deny:['send_message'] hides local_readonly from all messaging capability providers
  for (const cap of ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice']) {
    assert.deepEqual(
      host.listCapabilityProviders(cap).map(p => p.instanceId),
      ['local_main'],
      `${cap} should advertise only local_main`,
    );
  }

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const byName = new Map(tools.current().map(tool => [tool.name, tool]));

  // All 4 peer apps dynamically activate share/send tools solely via local_main's capabilities!
  assert.ok(byName.has('bili_main__share'));
  assert.ok(byName.has('xhs_main__share'));
  assert.ok(byName.has('music_main__share'));
  assert.ok(byName.has('voice_main__send'));

  const targetConv = 'local:desk:private:main';

  // 1. Direct capability invocations (defaultRoom fallback, room_id, canonical conversation, and mismatch rejection)
  const capTextDefault = parseJsonToolResult(await byName.get('invoke')!.execute('c1', {
    instance: 'local_main',
    capability: 'messaging.sendText',
    payload: { text: 'Hello default room' },
  }));
  assert.equal(capTextDefault.outcome.status, 'success');
  assert.equal(capTextDefault.outcome.result.room_id, 'main');

  const capMediaByRoom = parseJsonToolResult(await byName.get('invoke')!.execute('c2', {
    instance: 'local_main',
    capability: 'messaging.sendMedia',
    payload: { room_id: 'gallery_room', mediaRef: drawingId, caption: 'Fresh sketch' },
  }));
  assert.equal(capMediaByRoom.outcome.status, 'success');
  assert.equal(capMediaByRoom.outcome.result.room_id, 'gallery_room');
  assert.equal(capMediaByRoom.outcome.result.media[0].ref, drawingId);
  assert.equal(capMediaByRoom.outcome.result.media[0].resolved, true);

  const capBadAccount = parseJsonToolResult(await byName.get('invoke')!.execute('c3', {
    instance: 'local_main',
    capability: 'messaging.sendText',
    payload: { conversation: 'local:wrong_account:private:main', text: 'Should fail' },
  }));
  assert.equal(capBadAccount.outcome.status, 'failed');

  const capDeniedInstance = parseJsonToolResult(await byName.get('invoke')!.execute('c4', {
    instance: 'local_readonly',
    capability: 'messaging.sendText',
    payload: { text: 'Denied by tools.deny' },
  }));
  assert.equal(capDeniedInstance.outcome.status, 'failed');

  // 2. Cross-app sharing from bilibili, xiaohongshu, music, and voice-tts into local_main!
  const biliRes = parseJsonToolResult(await byName.get('bili_main__share')!.execute('b1', {
    input: 'BV1xx411c7mD',
    conversation: targetConv,
  }));
  assert.equal(biliRes.outcome, 'success');
  assert.equal(biliRes.instance, 'local_main');
  assert.ok(String(biliRes.message_id).startsWith('lmsg_'));

  const xhsRes = parseJsonToolResult(await byName.get('xhs_main__share')!.execute('x1', {
    id: noteId,
    conversation: targetConv,
  }));
  assert.equal(xhsRes.outcome, 'success');
  assert.equal(xhsRes.instance, 'local_main');

  const musicRes = parseJsonToolResult(await byName.get('music_main__share')!.execute('m1', {
    id: 'itunes:1440857781',
    conversation: targetConv,
  }));
  assert.equal(musicRes.outcome, 'success');
  assert.equal(musicRes.instance, 'local_main');

  const voiceRes = parseJsonToolResult(await byName.get('voice_main__send')!.execute('v1', {
    voiceId,
    conversation: targetConv,
    caption: 'Listen to this!',
  }));
  assert.equal(voiceRes.outcome, 'success');
  assert.equal(voiceRes.instance, 'local_main');

  // All shared messages + voice clip are persisted and visible in local_main's declarative view!
  const mainView = host.manage('local_main', 'view', { roomId: 'main' }) as LocalChatViewResult;
  assert.equal(mainView.total, 5); // capTextDefault + bili + xhs + music + voice
  assert.equal(mainView.items[0]!.mediaRef, voiceId);
  assert.match(mainView.items[0]!.title, /Listen to this!/);
  assert.ok(mainView.items.some(item => item.title.includes('BV1xx411c7mD')));
  assert.ok(mainView.items.some(item => item.title.includes(noteId)));
  assert.ok(mainView.items.some(item => item.title.includes('Haru')));

  const group = 'local:desk:group:cafe';
  for (const [capability, fields] of [
    ['messaging.sendText', { text: 'Hi cafe' }],
    ['messaging.sendLink', { url: 'https://example.com/cafe' }],
    ['messaging.sendMedia', { mediaRef: drawingId }],
    ['messaging.sendVoice', { mediaRef: voiceId }],
  ] as const) {
    const sent = parseJsonToolResult(await byName.get('invoke')!.execute(capability, {
      instance: 'local_main', capability, payload: { conversation: group, ...fields },
    }));
    assert.equal(sent.outcome.status, 'success');
    assert.equal(sent.outcome.result.conversation, group);
    assert.equal(store.actionById(sent.outcome.id)?.conversation, group);
  }
  assert.equal((host.manage('local_main', 'view', { roomId: 'cafe' }) as LocalChatViewResult).total, 4);
  const mismatch = parseJsonToolResult(await byName.get('invoke')!.execute('mismatch', {
    instance: 'local_main', capability: 'messaging.sendText',
    payload: { conversation: 'local:desk:private:cafe', text: 'wrong type' },
  }));
  assert.equal(mismatch.outcome.status, 'failed');
});

// ============================================================================
// 4. ADR-0030 observe-only enforcement (direct tool + cross-app capability)
// ============================================================================

test('local-chat honors ADR-0030 observe-only policies: perceives incoming messages while blocking direct and capability sends before dispatch', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-policy-');
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const callerApp: BuiltinAppRegistration = {
    manifest: { id: 'policy-caller', apiVersion: 3 },
    definition: () => defineApp({
      id: 'policy-caller',
      apiVersion: 3,
      setup(ctx) {
        ctx.tool({
          name: 'cap_send',
          description: 'Invoke messaging.sendText directly',
          parameters: {
            type: 'object',
            properties: {
              conversation: { type: 'string' },
              room_id: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['text'],
          },
          execute: (args: Record<string, unknown>, call) =>
            call.apps.invokeCapability!('local_main', 'messaging.sendText', args),
        });
      },
    }),
  };

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'quiet' },
      },
      'policy-caller': { app: 'policy-caller', enabled: true },
    },
  });

  const registry = new AppRegistry({
    builtins: [createLocalChatRegistration(), callerApp],
  });
  const host = new AppHost();
  const manager = new AppManager({ config: cfg, registry, host, store });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  const runtimeCfg = makeBaseConfig();
  runtimeCfg.apps = {};
  runtimeCfg.policies = {
    conversations: {
      'local:desk:private:quiet': { mode: 'observe-only' },
      'local:desk:group:lobby': { mode: 'observe-only' },
    },
    ignoredActors: [],
  };
  const thought = makeThought(store);
  const tools = createTools(runtimeCfg, store, () => thought, undefined, asToolsHost(host));
  const byName = new Map(tools.current().map(tool => [tool.name, tool]));
  const runTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = byName.get(name);
    assert.ok(tool, `tool ${name} not found`);
    return parseJsonToolResult(await tool.execute('policy-test', args));
  };

  // Incoming local messages in an observe-only room are STILL perceived and persisted (ADR-0030)
  const incoming = host.manage('local_main', 'send', { roomId: 'quiet', text: 'Quiet room note' }) as LocalChatManageSendResult;
  assert.equal(incoming.ok, true);
  assert.equal(allEvents(store).length, 1);

  // Direct send_message to observe-only defaultRoom (both omitted and explicit room_id) is blocked pre-dispatch!
  await assert.rejects(
    () => runTool('local_main__send_message', { text: 'Should not send' }),
    /observe-only/i,
  );
  await assert.rejects(
    () => runTool('local_main__send_message', { room_id: 'quiet', text: 'Still blocked' }),
    /observe-only/i,
  );

  // Cross-app capability call targeting observe-only room (via conversation ref, room_id, or defaultRoom fallback) is blocked pre-dispatch!
  const blockedCapRef = await runTool('cap_send', {
    conversation: 'local:desk:private:quiet',
    text: 'Cap blocked by conversation ref',
  });
  assert.equal(blockedCapRef.outcome.status, 'failed');
  assert.match(JSON.stringify(blockedCapRef.outcome.result), /observe-only/i);

  const blockedCapDefault = await runTool('cap_send', {
    text: 'Cap blocked by defaultRoom fallback',
  });
  assert.equal(blockedCapDefault.outcome.status, 'failed');
  assert.match(JSON.stringify(blockedCapDefault.outcome.result), /observe-only/i);

  // Confirm ZERO outgoing messages were written to the quiet room!
  const quietView = host.manage('local_main', 'view', { roomId: 'quiet' }) as LocalChatViewResult;
  assert.equal(quietView.total, 1);
  assert.equal(quietView.items[0]!.id, incoming.messageId);

  // Another room ('open') without observe-only still allows sending normally
  const allowedOpen = await runTool('local_main__send_message', { room_id: 'open', text: 'Open room reply' });
  assert.equal(allowedOpen.outcome.status, 'success');
  const openView = host.manage('local_main', 'view', { roomId: 'open' }) as LocalChatViewResult;
  assert.equal(openView.total, 1);
  assert.equal(openView.items[0]!.title, 'Open room reply');

  // Unknown rooms are checked against both candidate types. An established group
  // cannot be reached through a capability or by inventing a private room_type.
  await assert.rejects(() => runTool('local_main__send_message', { room_id: 'lobby', text: 'blocked' }), /observe-only/i);
  host.manage('local_main', 'send', { roomId: 'lobby', roomType: 'group', text: 'public' });
  await assert.rejects(() => runTool('local_main__send_message', { room_id: 'lobby', room_type: 'private', text: 'blocked' }), /observe-only/i);
  for (const target of [{ room_id: 'lobby' }, { conversation: 'local:desk:group:lobby' }]) {
    const blocked = await runTool('cap_send', { ...target, text: 'no' });
    assert.equal(blocked.outcome.status, 'failed');
    assert.match(JSON.stringify(blocked.outcome.result), /observe-only/i);
  }
  assert.equal((host.manage('local_main', 'view', { roomId: 'lobby' }) as LocalChatViewResult).total, 1);
});

// ============================================================================
// 5. ADR-0003 memory forget hygiene (reconciling & physically erasing ctx.storage)
// ============================================================================

test('local-chat drops and physically erases forgotten incoming events, memory-linked events, and redacted outgoing replies (ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-forget-');
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const callerApp: BuiltinAppRegistration = {
    manifest: { id: 'forget-cap-caller', apiVersion: 3 },
    definition: () => defineApp({
      id: 'forget-cap-caller',
      apiVersion: 3,
      setup(ctx) {
        ctx.tool({
          name: 'cap_send',
          description: 'Invoke messaging.sendText directly',
          parameters: {
            type: 'object',
            properties: {
              room_id: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['text'],
          },
          execute: (args: Record<string, unknown>, call) =>
            call.apps.invokeCapability!('local_main', 'messaging.sendText', args),
        });
      },
    }),
  };

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'main' },
      },
      'forget-cap-caller': { app: 'forget-cap-caller', enabled: true },
    },
  });

  const registry = new AppRegistry({
    builtins: [createLocalChatRegistration(), callerApp],
  });
  const host = new AppHost();
  const manager = new AppManager({ config: cfg, registry, host, store });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  const h = bindAppHost(store, host);

  const keepIn = host.manage('local_main', 'send', { text: 'Keep this ordinary greeting' }) as LocalChatManageSendResult;
  const secretIn = host.manage('local_main', 'send', { roomId: 'secret_room', text: 'Top secret passcode ALPHA-999' }) as LocalChatManageSendResult;
  const memIn = host.manage('local_main', 'send', { text: 'Memory-linked secret BETA-888' }) as LocalChatManageSendResult;

  const events = allEvents(store);
  const evSecret = events.find(e => e.source?.messageId === secretIn.messageId)!;
  const evMem = events.find(e => e.source?.messageId === memIn.messageId)!;
  assert.ok(evSecret && evMem);

  const linkedMemory = store.writeMemory({
    kind: 'experience',
    title: 'Sensitive detail',
    content: 'Heard BETA-888',
    importance: 5,
    sources: [evMem.id],
    subjects: ['local:user:owner'],
  }, false);

  // Send direct and capability-dispatched outgoing replies citing evSecret (without reading view/list first).
  h.thought.sources.add(evSecret.id);
  const secretOut = await h.run('local_main__send_message', {
    room_id: 'secret_room',
    text: 'Direct reply echoing ALPHA-999',
    reply_to: secretIn.messageId,
  });
  assert.equal(secretOut.outcome.status, 'success');
  const secretOutId = secretOut.outcome.result.message_id as string;

  const secretCapOut = await h.run('cap_send', {
    room_id: 'secret_room',
    text: 'Capability reply echoing ALPHA-999',
  });
  assert.equal(secretCapOut.outcome.status, 'success');
  const secretCapOutId = secretCapOut.outcome.result.message_id as string;

  // Send an unrelated outgoing message that must remain intact.
  h.thought.sources.clear();
  const keepOut = await h.run('local_main__send_message', { text: 'Unrelated kept reply' });
  assert.equal(keepOut.outcome.status, 'success');
  const keepOutId = keepOut.outcome.result.message_id as string;

  const storedBefore = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  assert.equal(storedBefore.length, 6);
  for (const id of [keepIn.messageId, secretIn.messageId, memIn.messageId, secretOutId, secretCapOutId, keepOutId]) {
    const entry = storedBefore.find(m => m.id === id);
    assert.ok(entry, `expected ${id} in ctx.storage`);
    assert.equal(entry.trackedInHistory, true, `expected ${id} to be trackedInHistory before any read`);
  }

  // 1. Forget the incoming event -> deletes evSecret and redacts both replying actions.
  legacyV04(store).forget(evSecret.id);
  h.thought.generation = store.settings().generation;

  const secretListed = await h.run('local_main__list_messages', { room_id: 'secret_room' });
  assert.equal(secretListed.result.total, 0);
  assert.deepEqual(secretListed.result.messages, []);

  // Raw ctx.storage must physically erase the forgotten incoming message and both redacted replies.
  const storedAfterEventForget = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  const serializedAfterEventForget = JSON.stringify(storedAfterEventForget);
  assert.equal(storedAfterEventForget.length, 3);
  assert.ok(!serializedAfterEventForget.includes('ALPHA-999'));
  assert.ok(!serializedAfterEventForget.includes(secretIn.messageId));
  assert.ok(!serializedAfterEventForget.includes(secretOutId));
  assert.ok(!serializedAfterEventForget.includes(secretCapOutId));
  assert.ok(!serializedAfterEventForget.includes('secret_room'));

  const viewAfterEventForget = host.manage('local_main', 'view', { roomId: '*' }) as LocalChatViewResult;
  assert.equal(viewAfterEventForget.total, 3);
  assert.deepEqual(viewAfterEventForget.rooms, ['main']);
  assert.ok(!JSON.stringify(viewAfterEventForget).includes('ALPHA-999'));

  // 2. Forget the derived memory -> cascades to evMem; calling manage('view') first also prunes & persists.
  legacyV04(store).forget(linkedMemory.id);
  h.thought.generation = store.settings().generation;

  const viewAfterMemoryForget = host.manage('local_main', 'view', { roomId: '*' }) as LocalChatViewResult;
  assert.equal(viewAfterMemoryForget.total, 2);
  assert.deepEqual(viewAfterMemoryForget.items.map(item => item.id), [keepOutId, keepIn.messageId]);
  assert.ok(!JSON.stringify(viewAfterMemoryForget).includes('BETA-888'));

  const storedAfterMemoryForget = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  assert.equal(storedAfterMemoryForget.length, 2);
  assert.ok(!JSON.stringify(storedAfterMemoryForget).includes('BETA-888'));
  assert.ok(!JSON.stringify(storedAfterMemoryForget).includes(memIn.messageId));

  const mainListed = await h.run('local_main__list_messages', { room_id: 'main' });
  assert.equal(mainListed.result.total, 2);
  assert.deepEqual(mainListed.result.messages.map((m: any) => m.id), [keepIn.messageId, keepOutId]);
});

test('local-chat keeps untracked messages on an empty stub ctx.history and promotes lazily once observed', async () => {
  const backing = new Map<string, unknown>();
  const controller = new AbortController();
  const knownEvents = new Set<string>();
  const manageHandlers = new Map<string, (args: Record<string, any>) => unknown>();
  let registeredCatalog: AppNativeCatalog | undefined;

  const stubCtx = {
    appId: 'local-chat',
    instanceId: 'local_stub',
    account: { platform: 'local', accountId: 'stub' },
    settings: { defaultRoom: 'main' },
    permissions: { allow: '*', deny: [] },
    directory: '/tmp',
    dataDirectory: '/tmp',
    timeZone: 'UTC',
    uiLanguage: 'en',
    signal: controller.signal,
    credential: () => undefined,
    log: () => {},
    storage: {
      get: <T = unknown>(key: string, fallback?: T) => (backing.has(key) ? structuredClone(backing.get(key)) as T : fallback),
      set: (key: string, value: unknown) => { backing.set(key, structuredClone(value)); },
    },
    http: { fetch: async () => { throw new Error('unused'); }, fetchImage: async () => { throw new Error('unused'); } },
    history: {
      event: () => undefined,
      messageById: (_conv: unknown, messageId: string | number) =>
        knownEvents.has(String(messageId)) ? ({ id: 'e:stub', kind: 'message', at: 0, text: '', payload: {} }) : undefined,
      hasSentMessage: () => false,
      latestConversationMessage: () => undefined,
      lastSuccessfulAction: () => undefined,
      actions: () => [],
      subscribeActions: () => () => {},
      legacySetting: () => undefined,
    },
    recordAction: async () => { throw new Error('unused'); },
    tool: () => {},
    catalog: (cat: AppNativeCatalog) => { registeredCatalog = cat; },
    capability: () => {},
    activity: () => {},
    promptNote: () => {},
    publish: () => {},
    observe: () => {},
    images: () => {},
    media: () => {},
    display: () => {},
    recordFormatter: () => {},
    encodeMedia: () => {},
    resolveMedia: () => {},
    manage: (cmd: string, fn: (args: Record<string, any>) => unknown) => { manageHandlers.set(cmd, fn); },
    onStart: () => {},
    every: () => {},
    background: () => {},
    onDispose: () => {},
  } as unknown as AppContext;

  await createLocalChatApp().setup(stubCtx);
  const sendManage = manageHandlers.get('send')!;
  const viewManage = manageHandlers.get('view')!;

  const incoming = sendManage({ text: 'stub incoming' }) as LocalChatManageSendResult;
  await registeredCatalog!.execute('send_message', { text: 'stub outgoing' }, controller.signal);
  await new Promise(resolve => setImmediate(resolve));

  // Empty stub history never confirmed persistence -> both messages remain intact.
  const view1 = viewManage({}) as LocalChatViewResult;
  assert.equal(view1.total, 2);

  // Once observed in history on a read, history is confirmed real: incoming is lazily promoted,
  // the unbacked outgoing entry is pruned, and removing incoming prunes it as well.
  knownEvents.add(incoming.messageId);
  const promotedView = viewManage({}) as LocalChatViewResult;
  assert.equal(promotedView.total, 1);
  assert.equal(promotedView.items[0]!.id, incoming.messageId);
  assert.equal((backing.get('messages') as LocalChatMessage[]).find(m => m.id === incoming.messageId)?.trackedInHistory, true);

  knownEvents.delete(incoming.messageId);
  const view2 = viewManage({}) as LocalChatViewResult;
  assert.equal(view2.total, 0);
  assert.equal((backing.get('messages') as LocalChatMessage[]).length, 0);
  controller.abort();
});

test('local-chat immediately purges forgotten messages from storage when a legacy deletion commits and prunes pre-flag legacy entries (ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-forget-now-');
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const makeManager = () => {
    const cfg = makeAppTestConfig({
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      apps: {
        local_main: {
          app: 'local-chat',
          enabled: true,
          accountId: 'desk',
          settings: { defaultRoom: 'main' },
        },
      },
    });
    const host = new AppHost();
    const manager = new AppManager({
      config: cfg,
      registry: new AppRegistry({ builtins: [createLocalChatRegistration()] }),
      host,
      store,
    });
    return { host, manager };
  };

  const first = makeManager();
  await first.manager.start();
  const h = bindAppHost(store, first.host);

  const keepIn = first.host.manage('local_main', 'send', { text: 'Keep immediately' }) as LocalChatManageSendResult;
  const secretIn = first.host.manage('local_main', 'send', { text: 'Immediate secret GAMMA-777' }) as LocalChatManageSendResult;
  const evSecret = allEvents(store).find(e => e.source?.messageId === secretIn.messageId)!;
  assert.ok(evSecret);

  h.thought.sources.add(evSecret.id);
  const secretOut = await h.run('local_main__send_message', { text: 'Reply leaking GAMMA-777' });
  assert.equal(secretOut.outcome.status, 'success');

  // Forget and inspect raw storage IMMEDIATELY without calling list_messages or manage('view').
  legacyV04(store).forget(evSecret.id);
  const afterForget = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  assert.equal(afterForget.length, 1);
  assert.equal(afterForget[0]!.id, keepIn.messageId);
  assert.ok(!JSON.stringify(afterForget).includes('GAMMA-777'));
  await first.manager.stop();

  // Seed pre-flag legacy entries (no trackedInHistory) ahead of the backed entry; restarting
  // discovers real history on the backed entry and prunes both unbacked legacy rows on onStart().
  store.setSetting('app:local_main:messages', [
    {
      id: 'lmsg_legacy_in',
      roomId: 'main',
      direction: 'incoming',
      senderId: 'owner',
      senderName: 'User',
      text: 'Legacy forgotten incoming DELTA-111',
      at: Date.now() - 2_000,
    },
    {
      id: 'lmsg_legacy_out',
      roomId: 'main',
      direction: 'outgoing',
      senderId: 'desk',
      senderName: 'Digital Life',
      text: 'Legacy forgotten outgoing DELTA-222',
      at: Date.now() - 1_000,
    },
    ...afterForget,
  ]);

  const second = makeManager();
  await second.manager.start();
  deferCleanup(t, () => second.manager.stop());

  const afterRestart = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  assert.equal(afterRestart.length, 1);
  assert.equal(afterRestart[0]!.id, keepIn.messageId);
  assert.ok(!JSON.stringify(afterRestart).includes('DELTA-'));
});

test('local-chat list_messages skips duplicate tool event recording, exposes canonical event_id, and leaves zero trace after a legacy deletion (H9, ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-h9-');
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'main' },
      },
    },
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry: new AppRegistry({ builtins: [createLocalChatRegistration()] }),
    host,
    store,
  });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  const h = bindAppHost(store, host);
  const secretText = 'Top secret phrase OMEGA-4242';
  const keepText = 'Ordinary keepable hello';

  const secretIn = host.manage('local_main', 'send', { text: secretText }) as LocalChatManageSendResult;
  const keepIn = host.manage('local_main', 'send', { text: keepText }) as LocalChatManageSendResult;

  const eventsBefore = allEvents(store);
  const evSecret = eventsBefore.find(e => e.source?.messageId === secretIn.messageId)!;
  const evKeep = eventsBefore.find(e => e.source?.messageId === keepIn.messageId)!;
  assert.ok(evSecret && evKeep);

  const outRes = await h.run('local_main__send_message', { text: 'Kept outgoing note' });
  assert.equal(outRes.outcome.status, 'success');
  const outMsgId = outRes.outcome.result.message_id as string;

  const listed = await h.run('local_main__list_messages', { limit: 10 });
  assert.equal(listed.sourceId, undefined);
  assert.equal('sourceId' in listed, false);
  assert.equal(
    allEvents(store).some(e => e.kind === 'app:local_main:list_messages'),
    false,
    'list_messages must not record a duplicate app:local_main:list_messages event',
  );

  const listedSecret = listed.result.messages.find((m: any) => m.id === secretIn.messageId);
  const listedKeep = listed.result.messages.find((m: any) => m.id === keepIn.messageId);
  const listedOut = listed.result.messages.find((m: any) => m.id === outMsgId);
  assert.ok(listedSecret && listedKeep && listedOut);
  assert.equal(listedSecret.event_id, evSecret.id);
  assert.equal(listedKeep.event_id, evKeep.id);
  assert.equal(listedOut.event_id, undefined);

  const savedMemory = store.writeMemory({
    kind: 'experience',
    title: 'Saved from local_main list_messages',
    content: `User mentioned ${secretText}`,
    importance: 5,
    sources: [listedSecret.event_id],
    subjects: ['local:user:owner'],
  }, false);
  assert.ok(store.memory(savedMemory.id));

  legacyV04(store).forget(evSecret.id);

  assert.equal(store.event(evSecret.id), undefined);
  assert.equal(store.memory(savedMemory.id), undefined);
  assert.deepEqual(store.search('OMEGA-4242', 10, [], true), []);
  assert.equal(store.recallableIds().has(savedMemory.id), false);

  const storedMessages = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  assert.equal(JSON.stringify(storedMessages).includes('OMEGA-4242'), false);
  assert.equal(JSON.stringify(allEvents(store)).includes('OMEGA-4242'), false);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM events').all()).includes('OMEGA-4242'), false);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM memories').all()).includes('OMEGA-4242'), false);
  assert.equal(
    store.db.prepare("SELECT id FROM events WHERE kind = 'app:local_main:list_messages'").all().length,
    0,
  );

  // Unrelated message remains intact.
  assert.equal(store.event(evKeep.id)?.text, keepText);
  h.thought.generation = store.settings().generation;
  const listedAfter = await h.run('local_main__list_messages', { limit: 10 });
  assert.equal(listedAfter.sourceId, undefined);
  assert.deepEqual(listedAfter.result.messages.map((m: any) => m.id), [keepIn.messageId, outMsgId]);
  assert.equal(listedAfter.result.messages[0].event_id, evKeep.id);
  assert.equal(
    allEvents(store).some(e => e.kind === 'app:local_main:list_messages'),
    false,
  );
});

test('local-chat list_messages registers verified event_id into thought.sources (normal, truncated, cross-app query) and apps.action/perform reject readOnly (ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-sources-');
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const peerDef = defineApp({
    id: 'peer-probe',
    name: 'Peer Probe',
    version: '1.0.0',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'probe_query',
        description: 'Query local_main list_messages',
        parameters: { type: 'object', properties: { room_id: { type: 'string' } } },
        readOnly: true,
        execute: async (args: { room_id?: string }, call) => call.apps.query('local_main', 'list_messages', args),
      });
      ctx.tool({
        name: 'probe_action',
        description: 'Attempt apps.action on readOnly list_messages',
        parameters: { type: 'object', properties: {} },
        execute: async (_args, call) => call.apps.action('local_main', 'list_messages', {}),
      });
      ctx.tool({
        name: 'probe_perform',
        description: 'Attempt apps.perform on readOnly list_messages',
        parameters: { type: 'object', properties: {} },
        execute: async (_args, call) => call.apps.perform('read_bypass', {}, dispatch => dispatch('local_main', 'list_messages', {})),
      });
    },
  });

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'main' },
      },
      'peer-probe': true,
    },
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry: new AppRegistry({
      builtins: [
        createLocalChatRegistration(),
        {
          manifest: {
            id: 'peer-probe',
            name: 'Peer Probe',
            version: '1.0.0',
            apiVersion: 3,
            category: 'utility',
            traits: { multiInstance: false, reload: 'hot' },
          },
          definition: peerDef,
        },
      ],
    }),
    host,
    store,
  });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  const secretText = 'HIDDEN-7788-SECRET';
  const keepText = 'KEEP-1122-MSG';
  const secretIn = host.manage('local_main', 'send', { roomId: 'main', text: secretText }) as LocalChatManageSendResult;
  const keepIn = host.manage('local_main', 'send', { roomId: 'main', text: keepText }) as LocalChatManageSendResult;
  // Push secretIn well past recent 30 events using another room.
  for (let i = 0; i < 34; i++) {
    host.manage('local_main', 'send', { roomId: 'other', text: `filler-${i}-${'x'.repeat(400)}` });
  }
  const evSecret = allEvents(store).find(e => e.source?.messageId === secretIn.messageId)!;
  const evKeep = allEvents(store).find(e => e.source?.messageId === keepIn.messageId)!;
  const evOtherFirst = allEvents(store).find(e => e.text.startsWith('filler-0-'))!;
  assert.ok(evSecret && evKeep && evOtherFirst);

  // 1. Fresh thought reads old room via list_messages -> event_ids enter thought.sources, so reply + activity + wake cascade on forget.
  let thought = makeThought(store);
  const runtimeCfg = makeBaseConfig();
  runtimeCfg.apps = {};
  const tools = createTools(runtimeCfg, store, () => thought, undefined, host);
  const runTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.current().find(item => item.name === name);
    assert.ok(tool, `tool ${name} not found`);
    return parseJsonToolResult(await tool.execute('t', args) as any);
  };

  assert.equal(thought.sources.size, 0);
  const listed = await runTool('local_main__list_messages', { room_id: 'main', limit: 10 });
  assert.equal(listed.sourceId, undefined);
  assert.equal(thought.sources.has(evSecret.id), true);
  assert.equal(thought.sources.has(evKeep.id), true);

  // Send reply without reply_to; record activity & wake sharing thought.sources.
  const replyRes = await runTool('local_main__send_message', { room_id: 'main', text: `Replying to ${secretText}` });
  assert.equal(replyRes.outcome.status, 'success');
  await runTool('set_activity', { activity: `Thinking about ${secretText}` });
  const wakeAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const wakeRes = await runTool('schedule_activity', { title: `Follow up on ${secretText}`, kind: 'commitment', at: wakeAt });
  assert.ok(wakeRes.id || wakeRes.wake?.id);

  // 2. Truncated (>12,000 chars) list_messages also registers event_ids into thought.sources.
  thought = makeThought(store);
  const truncated = await runTool('local_main__list_messages', { room_id: 'other', limit: 50 });
  assert.equal(truncated.truncated, true);
  assert.equal(thought.sources.has(evOtherFirst.id), true);

  // 3. Cross-app call.apps.query populates thought.sources; apps.action & apps.perform reject readOnly without executing/storing result.
  thought = makeThought(store);
  const queried = await runTool('probe_query', { room_id: 'main' });
  assert.ok(Array.isArray(queried.messages));
  assert.equal(thought.sources.has(evSecret.id), true);

  const actionsBefore = store.db.prepare('SELECT id FROM actions').all().length;
  await assert.rejects(() => runTool('probe_action', {}), /read-only/i);
  assert.equal(store.db.prepare('SELECT id FROM actions').all().length, actionsBefore);

  const performRes = await runTool('probe_perform', {});
  assert.equal(performRes.outcome.status, 'failed');
  assert.match(JSON.stringify(performRes.outcome.result), /read-only/i);
  assert.equal(JSON.stringify(performRes).includes(secretText), false);

  // 4. Forgetting evSecret cascades to activity, wake, reply action, and local-chat outgoing cache while leaving evKeep intact.
  legacyV04(store).forget(evSecret.id);
  assert.equal(store.setting<string>('activity', ''), '');
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM wakes').all()).includes(secretText), false);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM actions').all()).includes(secretText), false);
  assert.equal(JSON.stringify(store.setting<LocalChatMessage[]>('app:local_main:messages', [])).includes(secretText), false);
  assert.equal(store.event(evKeep.id)?.text, keepText);
});

test('local-chat list_messages(limit=1) reading only an outgoing reply merges its verified send-action sources into thought.sources (H1, ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-out-sources-');
  const store = new Store(':memory:');
  deferCleanup(t, () => store.close());

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'main' },
      },
    },
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry: new AppRegistry({ builtins: [createLocalChatRegistration()] }),
    host,
    store,
  });
  await manager.start();
  deferCleanup(t, () => manager.stop());

  const secretText = 'SECOND-HOP-9911';
  const incoming = host.manage('local_main', 'send', { roomId: 'main', text: secretText }) as LocalChatManageSendResult;
  const evE = allEvents(store).find(e => e.source?.messageId === incoming.messageId)!;
  assert.ok(evE);

  // Thought 1: read E via list_messages and send outgoing reply A containing E's text.
  let thought = makeThought(store);
  const runtimeCfg = makeBaseConfig();
  runtimeCfg.apps = {};
  const tools = createTools(runtimeCfg, store, () => thought, undefined, host);
  const runTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.current().find(item => item.name === name);
    assert.ok(tool, `tool ${name} not found`);
    return parseJsonToolResult(await tool.execute('t', args) as any);
  };

  await runTool('local_main__list_messages', { room_id: 'main', limit: 10 });
  assert.equal(thought.sources.has(evE.id), true);
  const replyA = await runTool('local_main__send_message', { room_id: 'main', text: `Reply A quoting ${secretText}` });
  assert.equal(replyA.outcome.status, 'success');

  // Thought 2 (completely fresh empty sources): read ONLY outgoing A (limit=1, E is NOT in the page).
  thought = makeThought(store);
  const onlyA = await runTool('local_main__list_messages', { room_id: 'main', limit: 1 });
  assert.equal(onlyA.result.messages.length, 1);
  assert.equal(onlyA.result.messages[0].direction, 'outgoing');
  assert.equal(thought.sources.has(evE.id), true, 'verified source_ids of outgoing A must merge into thought.sources');

  await runTool('set_activity', { activity: `Activity referencing ${secretText}` });
  const wakeAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await runTool('schedule_activity', { title: `Reminder referencing ${secretText}`, kind: 'commitment', at: wakeAt });
  const replyB = await runTool('local_main__send_message', { room_id: 'main', text: `Reply B referencing ${secretText}` });
  assert.equal(replyB.outcome.status, 'success');

  // Forgetting E must erase activity, wake, both actions A & B, and both cached outgoing messages.
  legacyV04(store).forget(evE.id);
  assert.equal(store.setting<string>('activity', ''), '');
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM wakes').all()).includes(secretText), false);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM actions').all()).includes(secretText), false);
  assert.equal(JSON.stringify(store.setting<LocalChatMessage[]>('app:local_main:messages', [])).includes(secretText), false);
});

test('Store.sentMessageSources without conversation matches account prefix literally and case-sensitively (no SQLite LIKE wildcard leak)', () => {
  const store = new Store(':memory:');
  try {
    const ev1 = store.receive({ key: 'k:1', kind: 'wake', at: 1, text: 'one', payload: {} }, true)!;
    const evX = store.receive({ key: 'k:x', kind: 'wake', at: 2, text: 'x', payload: {} }, true)!;
    const evU = store.receive({ key: 'k:u', kind: 'wake', at: 3, text: 'u', payload: {} }, true)!;
    for (const [acct, ev] of [['desk_1', ev1], ['deskX1', evX], ['DESK_1', evU]] as const) {
      const conv = `local:${acct}:private:main`;
      const attempt = store.beginAction(`send:${acct}`, 'local__send', {}, [ev.id], [], null, conv);
      store.finishAction(attempt.action.id, 'success', { message_id: 'shared-msg-1' }, conv);
    }
    assert.deepEqual(store.sentMessageSources('shared-msg-1', { platform: 'local', accountId: 'desk_1' }), [ev1.id]);
    assert.deepEqual(store.sentMessageSources('shared-msg-1', { platform: 'local', accountId: 'deskX1' }), [evX.id]);
    assert.deepEqual(store.sentMessageSources('shared-msg-1', { platform: 'local', accountId: 'DESK_1' }), [evU.id]);
  } finally {
    store.close();
  }
});

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
import { listPackageApps, packageApp } from '../packages/build.mjs';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { ChatRecord } from '../src/record.js';
import { Store } from '../src/store.js';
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
  makeAppTestConfig,
} from './packaged-apps.js';
import { config as makeBaseConfig, toPublishedInboundEvent } from './helpers.js';

function makeTempDir(t: TestContext, prefix = 'qiuyue-local-chat-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  assert.equal(manifest.version, '1.0.0');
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
    description: 'Direct local social conversations (ordinary social requests, ADR-0003).',
    descriptionZh: '本地直接社交对话记录（普通社交请求，非运行控制，ADR-0003）。',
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
  t.after(() => store.close());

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
  t.after(() => manager.stop());

  const h = bindAppHost(store, host);

  // Strict multi-instance tool naming, review/stale/endsThought hooks, and canonical chatTarget
  assert.ok(h.tools.some(tool => tool.name === 'local_main__send_message'));
  assert.ok(h.tools.some(tool => tool.name === 'local_main__list_messages'));
  assert.equal(host.reviewAllowed('local_main__list_messages'), true);
  assert.equal(host.reviewAllowed('local_main__send_message'), false);
  assert.equal(host.endsThought('local_main__send_message', { outcome: 'success' }), true);
  assert.equal(host.endsThought('local_main__send_message', { outcome: 'failed' }), false);
  assert.equal(host.chatTarget('local_main__send_message', {}, true), 'local:desk:private:main');
  assert.equal(host.chatTarget('local_main__send_message', { room_id: 'study' }, true), 'local:desk:private:study');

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

test('bundled local-chat recordFormatter respects configured timezone and never mislabels incoming senderId === accountId as me', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-zone-');
  const outDir = join(dir, 'local-chat');
  await packageApp('local-chat', outDir);
  const bundle = await import(pathToFileURL(join(outDir, 'index.mjs')).href);

  const at = Date.parse('2026-10-01T12:59:00Z'); // 08:59 in America/New_York, 20:59 in Asia/Shanghai
  const store = new Store(':memory:', false, 'America/New_York');
  t.after(() => store.close());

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
  t.after(() => store.close());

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
  t.after(() => manager.stop());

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
});

// ============================================================================
// 4. ADR-0030 observe-only enforcement (direct tool + cross-app capability)
// ============================================================================

test('local-chat honors ADR-0030 observe-only policies: perceives incoming messages while blocking direct and capability sends before dispatch', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-policy-');
  const store = new Store(':memory:');
  t.after(() => store.close());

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
  t.after(() => manager.stop());

  const runtimeCfg = makeBaseConfig();
  runtimeCfg.apps = {};
  runtimeCfg.policies = {
    conversations: {
      'local:desk:private:quiet': { mode: 'observe-only' },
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
});

// ============================================================================
// 5. ADR-0003 memory forget hygiene (reconciling & physically erasing ctx.storage)
// ============================================================================

test('local-chat drops and physically erases forgotten incoming events, memory-linked events, and redacted outgoing replies (ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-forget-');
  const store = new Store(':memory:');
  t.after(() => store.close());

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
  t.after(() => manager.stop());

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
  store.forget(evSecret.id);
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
  store.forget(linkedMemory.id);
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

test('local-chat immediately purges forgotten messages from storage on store.forget() and prunes pre-flag legacy entries (ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-forget-now-');
  const store = new Store(':memory:');
  t.after(() => store.close());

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
  store.forget(evSecret.id);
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
  t.after(() => second.manager.stop());

  const afterRestart = store.setting<LocalChatMessage[]>('app:local_main:messages', []);
  assert.equal(afterRestart.length, 1);
  assert.equal(afterRestart[0]!.id, keepIn.messageId);
  assert.ok(!JSON.stringify(afterRestart).includes('DELTA-'));
});

test('local-chat list_messages skips duplicate tool event recording, exposes canonical event_id, and leaves zero trace after store.forget() (H9, ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-h9-');
  const store = new Store(':memory:');
  t.after(() => store.close());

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
  t.after(() => manager.stop());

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

  store.forget(evSecret.id);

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
  t.after(() => store.close());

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
  t.after(() => manager.stop());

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
  store.forget(evSecret.id);
  assert.equal(store.setting<string>('activity', ''), '');
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM wakes').all()).includes(secretText), false);
  assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM actions').all()).includes(secretText), false);
  assert.equal(JSON.stringify(store.setting<LocalChatMessage[]>('app:local_main:messages', [])).includes(secretText), false);
  assert.equal(store.event(evKeep.id)?.text, keepText);
});

test('local-chat list_messages(limit=1) reading only an outgoing reply merges its verified send-action sources into thought.sources (H1, ADR-0003)', async t => {
  const dir = makeTempDir(t, 'qiuyue-local-out-sources-');
  const store = new Store(':memory:');
  t.after(() => store.close());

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
  t.after(() => manager.stop());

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
  store.forget(evE.id);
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

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  ActionNotDispatchedError,
  NativeApiError,
  defineApp,
  parseConversationRef,
  permitsOperation,
  type AppCategory,
  type AppDeclarativeViewData,
  type AppManifest,
  type AppQuota,
  type ResolvedMedia,
} from '../src/app-sdk.js';
import {
  VALID_APP_CATEGORIES,
  matchesNetworkPermission,
  validateAppManifest,
} from '../src/app-manifest.js';
import { AppRegistry, type BuiltinAppRegistration } from '../src/app-registry.js';
import { AppHost, createAppInstance } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { Store } from '../src/store.js';
import { createTools } from '../src/tools.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { createDiscordRegistration, DISCORD_MANIFEST } from '../packages/discord/index.js';
import { createTelegramRegistration, TELEGRAM_MANIFEST } from '../packages/telegram/index.js';
import { createSnowlumaRegistration, SNOWLUMA_MANIFEST } from '../packages/snowluma/index.js';
import {
  asToolsHost,
  installPackagedApp,
  installStaticPackageApp,
  makeAppTestConfig,
} from './packaged-apps.js';
import { config as makeBaseConfig, deferred } from './helpers.js';

function makeTempDir(t: TestContext, prefix = 'qiuyue-app-cap-'): string {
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

/** Build a brand-new 4th synthetic chat app (platform: "matrix") using ONLY ctx.capability(). */
function createSyntheticMatrixChatApp(options: {
  onSend?: (capability: string, args: Record<string, unknown>, resolvedMedia?: unknown) => unknown | Promise<unknown>;
  allowSendLink?: boolean;
  allowSendVoice?: boolean;
} = {}): BuiltinAppRegistration {
  const manifest: AppManifest = {
    id: 'matrix-synth',
    apiVersion: 3,
    name: 'Matrix Synthetic Chat',
    version: '1.0.0',
    category: 'chat',
    provides: ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice'],
    traits: {
      multiInstance: true,
      reload: 'hot',
      essential: false,
      account: {
        platform: 'matrix',
        required: true,
        tokenOptional: true,
      },
    },
  };

  return {
    manifest,
    definition: () => defineApp({
      ...manifest,
      setup(ctx) {
        const accountId = ctx.account!.accountId;
        const resolveTarget = (args: Record<string, unknown>) => {
          if (typeof args.conversation !== 'string') return undefined;
          const parsed = parseConversationRef(args.conversation);
          if (!parsed || parsed.platform !== 'matrix' || parsed.accountId !== accountId) return undefined;
          return { instance: ctx.instanceId, type: parsed.type, id: parsed.id };
        };

        ctx.capability?.('messaging.sendText', {
          description: 'Send text via synthetic Matrix chat app',
          chatTarget: resolveTarget,
          execute: async args => {
            if (!resolveTarget(args)) throw new ActionNotDispatchedError('Invalid matrix conversation.');
            return options.onSend ? await options.onSend('messaging.sendText', args) : { id: 'mx-txt-1' };
          },
        });

        ctx.capability?.('messaging.sendLink', {
          description: 'Send link via synthetic Matrix chat app',
          allowed: perms => (options.allowSendLink ?? true) && permitsOperation(perms, 'send_link'),
          chatTarget: resolveTarget,
          execute: async args => {
            if (!resolveTarget(args)) throw new ActionNotDispatchedError('Invalid matrix conversation.');
            return options.onSend ? await options.onSend('messaging.sendLink', args) : { id: 'mx-link-1' };
          },
        });

        ctx.capability?.('messaging.sendVoice', {
          description: 'Send voice via synthetic Matrix chat app',
          allowed: perms => (options.allowSendVoice ?? true) && permitsOperation(perms, 'send_voice'),
          chatTarget: resolveTarget,
          execute: async (args, call) => {
            if (!resolveTarget(args)) throw new ActionNotDispatchedError('Invalid matrix conversation.');
            const resolved = typeof args.mediaRef === 'string' ? call.resolveMedia(args.mediaRef) : undefined;
            return options.onSend ? await options.onSend('messaging.sendVoice', args, resolved) : { id: 'mx-voice-1' };
          },
        });

        // Register minimal read-only operation so tools.allow/deny validation recognizes send_link / send_voice if configured.
        ctx.tool({
          name: 'send_link',
          description: 'Internal link permission anchor',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ ok: true }),
        });
        ctx.tool({
          name: 'send_voice',
          description: 'Internal voice permission anchor',
          parameters: { type: 'object', properties: {} },
          execute: () => ({ ok: true }),
        });
      },
    }),
  };
}

// ============================================================================
// 1. Expanded AppCategory, provides/requires, permissions, and views offline validation
// ============================================================================

test('AppManifest validates all 8 OS categories, provides/requires, permissions, and declarative views offline', t => {
  const expectedCategories: AppCategory[] = [
    'chat', 'social', 'creative', 'utility', 'embodiment', 'sense', 'workspace', 'bridge',
  ];
  assert.deepEqual(VALID_APP_CATEGORIES, expectedCategories);

  for (const category of expectedCategories) {
    const validated = validateAppManifest({
      id: `test-${category}`,
      apiVersion: 3,
      category,
      provides: ['messaging.sendText', 'messaging.sendText', 'sense.screen_capture'],
      requires: ['messaging.sendLink', 'messaging.sendVoice'],
      permissions: {
        network: ['API.Example.com', '*.cdn.example.com', 'loopback', '127.0.0.1'],
        history: 'none',
        peerCapabilities: ['messaging.sendLink'],
        credentials: ['CUSTOM_SECRET_KEY'],
      },
      views: [
        {
          id: 'main_list',
          title: 'Main Items',
          titleZh: '主列表',
          description: 'Read-only items',
          descriptionZh: '只读条目',
          layout: 'cards',
          manageCommand: 'view',
        },
        {
          id: 'audio_panel',
          title: 'Audio Clips',
          layout: 'audio',
          manageCommand: 'view.audio',
        },
      ],
    });
    assert.equal(validated.category, category);
    assert.deepEqual(validated.provides, ['messaging.sendText', 'sense.screen_capture']);
    assert.deepEqual(validated.requires, ['messaging.sendLink', 'messaging.sendVoice']);
    assert.deepEqual(validated.permissions, {
      network: ['api.example.com', '*.cdn.example.com', 'loopback', '127.0.0.1'],
      history: 'none',
      peerCapabilities: ['messaging.sendLink'],
      credentials: ['CUSTOM_SECRET_KEY'],
    });
    assert.equal(validated.views?.length, 2);
  }

  // Reject malformed fields strictly offline
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, category: 'unknown' }), /category/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, provides: ['BadCap'] }), /provides/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, requires: ['has space'] }), /requires/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, permissions: { unknownKey: true } }), /unknown field/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, permissions: { network: ['https://api.example.com'] } }), /network host pattern/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, permissions: { network: ['*.com'] } }), /network host pattern/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, permissions: { history: 'all' } }), /permissions\.history/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, permissions: { peerCapabilities: ['123bad'] } }), /peerCapabilities/);
  assert.throws(() => validateAppManifest({ id: 'bad', apiVersion: 3, permissions: { credentials: ['bad-env-name'] } }), /credentials/);
  assert.throws(() => validateAppManifest({
    id: 'bad',
    apiVersion: 3,
    views: [{ id: 'v1', title: 'X', layout: 'table', manageCommand: 'view' }],
  }), /layout/);
  assert.throws(() => validateAppManifest({
    id: 'bad',
    apiVersion: 3,
    views: [
      { id: 'dup', title: 'A', layout: 'list', manageCommand: 'view' },
      { id: 'dup', title: 'B', layout: 'grid', manageCommand: 'view' },
    ],
  }), /duplicate view id/);
  assert.throws(() => validateAppManifest({
    id: 'bad',
    apiVersion: 3,
    views: [{ id: 'v1', title: 'A', layout: 'list', manageCommand: 'bad cmd' }],
  }), /manageCommand/);
  assert.throws(() => validateAppManifest({
    id: 'bad',
    apiVersion: 3,
    views: [{ id: 'v1', title: 'A', layout: 'list', manageCommand: 'view', script: 'alert(1)' }],
  }), /unknown field/);

  // Network permission matcher unit assertions
  assert.equal(matchesNetworkPermission('https://api.example.com/v1', ['api.example.com']), true);
  assert.equal(matchesNetworkPermission('https://sub.cdn.example.com/a.png', ['*.cdn.example.com']), true);
  assert.equal(matchesNetworkPermission('https://a.b.cdn.example.com/a.png', ['*.cdn.example.com']), true);
  assert.equal(matchesNetworkPermission('https://cdn.example.com/a.png', ['*.cdn.example.com']), false);
  assert.equal(matchesNetworkPermission('https://evilcdn.example.com/a.png', ['*.cdn.example.com']), false);
  assert.equal(matchesNetworkPermission('http://127.0.0.1:8080/x', ['loopback']), true);
  assert.equal(matchesNetworkPermission('http://localhost:3000/x', ['loopback']), true);
  assert.equal(matchesNetworkPermission('http://[::1]:3000/x', ['loopback']), true);
  assert.equal(matchesNetworkPermission('http://169.254.169.254/latest', ['loopback']), false);

  // Offline static discovery of first-party packages' provides / requires / views without executing index.mjs (ADR-0020)
  const dir = makeTempDir(t, 'qiuyue-static-os-meta-');
  const appsDir = join(dir, 'apps');
  for (const id of ['discord', 'telegram', 'snowluma', 'bilibili', 'xiaohongshu', 'music', 'voice-tts']) {
    installStaticPackageApp(appsDir, id);
  }
  const registry = new AppRegistry({ appsDirectory: appsDir });
  assert.deepEqual(registry.diagnostics(), []);

  assert.deepEqual(
    registry.findByCapability('messaging.sendLink').map(e => e.id).sort(),
    ['discord', 'snowluma', 'telegram'],
  );
  assert.deepEqual(
    registry.findByCapability('messaging.sendVoice').map(e => e.id).sort(),
    ['discord', 'snowluma', 'telegram'],
  );
  assert.deepEqual(DISCORD_MANIFEST.provides, ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice']);
  assert.deepEqual(TELEGRAM_MANIFEST.provides, ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice']);
  assert.deepEqual(SNOWLUMA_MANIFEST.provides, ['messaging.sendText', 'messaging.sendLink', 'messaging.sendMedia', 'messaging.sendVoice']);

  for (const id of ['bilibili', 'xiaohongshu', 'music']) {
    const entry = registry.get(id)!;
    assert.deepEqual(entry.manifest.requires, ['messaging.sendLink']);
    assert.ok(entry.manifest.views && entry.manifest.views.length === 1);
    assert.equal(entry.manifest.views[0]!.manageCommand, 'view');
  }
  const voiceEntry = registry.get('voice-tts')!;
  assert.deepEqual(voiceEntry.manifest.requires, ['messaging.sendVoice']);
  assert.equal(voiceEntry.manifest.views?.[0]?.layout, 'audio');
  assert.equal(voiceEntry.manifest.views?.[0]?.manageCommand, 'view');
});

// ============================================================================
// 2. Cross-app capability discovery & 4th synthetic chat app E2E sharing
// ============================================================================

test('bilibili, xiaohongshu, music, and voice-tts discover and share to a brand-new 4th synthetic chat app with zero hardcoded platform names', async t => {
  const dir = makeTempDir(t, 'qiuyue-4th-chat-');
  const appsDir = join(dir, 'apps');
  const dataDir = join(dir, 'data');
  await Promise.all([
    installPackagedApp(appsDir, 'bilibili'),
    installPackagedApp(appsDir, 'xiaohongshu'),
    installPackagedApp(appsDir, 'music'),
    installPackagedApp(appsDir, 'voice-tts'),
  ]);

  const delivered: { capability: string; args: Record<string, unknown>; media?: unknown }[] = [];
  const matrixReg = createSyntheticMatrixChatApp({
    onSend: (capability, args, media) => {
      delivered.push({ capability, args, media });
      return { id: `mx-${delivered.length}` };
    },
  });

  const store = new Store(':memory:');
  t.after(() => store.close());

  // Seed one voice clip so voice-tts can send directly to the 4th synthetic chat app.
  const voiceId = `voice:${crypto.randomUUID()}`;
  const voiceUuid = voiceId.slice('voice:'.length);
  const voiceDir = join(dataDir, 'voice_main');
  mkdirSync(voiceDir, { recursive: true });
  const wavBytes = sampleWav();
  writeFileSync(join(voiceDir, `${voiceUuid}.wav`), wavBytes);
  store.setSetting('app:voice_main:library', [{
    id: voiceId,
    text: 'Hello Matrix room',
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

  // Seed one music track and one bilibili video in local caches so share needs zero external network.
  store.setSetting('app:music_main:history', [{
    id: 'itunes:1440857781',
    source: 'itunes',
    title: 'Haru',
    artist: 'Yorushika',
    album: 'Haru - Single',
    url: 'https://music.apple.com/cn/album/haru/1440857781',
    discoveredAt: 1_700_000_000_000,
    saved: true,
    note: 'Favorite spring track',
  }]);
  store.setSetting('app:bili_main:history', [{
    id: 'BV1xx411c7mD',
    title: 'Clouds Tutorial',
    author: 'Painter',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    discoveredAt: 1_700_000_000_000,
    platformFavorite: { saved: true, checkedAt: 1_700_000_100_000 },
  }]);
  const noteId = '64f1a2b3c4d5e6f7a8b9c0d1';
  store.setSetting('app:xhs_main:history', [{
    id: noteId,
    title: 'Sky Watercolor',
    author: 'Sketcher',
    url: `https://www.xiaohongshu.com/explore/${noteId}`,
    locator: { token: 'secret-xsec-token-must-not-leak', source: 'pc_share' },
    discoveredAt: 1_700_000_000_000,
  }]);

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: dataDir,
    apps: {
      matrix_main: { app: 'matrix-synth', enabled: true, accountId: 'bot42' },
      bili_main: { app: 'bilibili', enabled: true },
      xhs_main: { app: 'xiaohongshu', enabled: true },
      music_main: { app: 'music', enabled: true },
      voice_main: { app: 'voice-tts', enabled: true },
    },
  });

  const registry = new AppRegistry({ appsDirectory: appsDir, builtins: [matrixReg] });
  const host = new AppHost();
  const manager = new AppManager({ config: cfg, registry, host, store });
  await manager.start();
  t.after(() => manager.stop());

  // Verify capability provider discovery reports ONLY matrix_main
  assert.deepEqual(
    host.listCapabilityProviders('messaging.sendLink').map(p => ({ instanceId: p.instanceId, platform: p.platform })),
    [{ instanceId: 'matrix_main', platform: 'matrix' }],
  );
  assert.deepEqual(
    host.listCapabilityProviders('messaging.sendVoice').map(p => ({ instanceId: p.instanceId, platform: p.platform })),
    [{ instanceId: 'matrix_main', platform: 'matrix' }],
  );

  const thought = makeThought(store);
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const current = tools.current();
  const byName = new Map(current.map(tool => [tool.name, tool]));

  // All 4 share/send tools dynamically activate because matrix_main provides the capabilities!
  assert.ok(byName.has('bili_main__share'));
  assert.ok(byName.has('xhs_main__share'));
  assert.ok(byName.has('music_main__share'));
  assert.ok(byName.has('voice_main__send'));

  const targetConv = 'matrix:bot42:group:room9';

  // 1. Bilibili share -> matrix_main messaging.sendLink
  assert.equal(host.chatTarget('bili_main__share', { input: 'BV1xx411c7mD', conversation: targetConv }, true), targetConv);
  const biliRes = parseJsonToolResult(await byName.get('bili_main__share')!.execute('b1', {
    input: 'BV1xx411c7mD',
    conversation: targetConv,
  }));
  assert.equal(biliRes.outcome, 'success');
  assert.equal(biliRes.instance, 'matrix_main');
  assert.equal(biliRes.message_id, 'mx-1');
  assert.equal(delivered[0]!.capability, 'messaging.sendLink');
  assert.equal(delivered[0]!.args.conversation, targetConv);
  assert.equal(delivered[0]!.args.url, 'https://www.bilibili.com/video/BV1xx411c7mD');
  assert.equal(store.actionById(biliRes.actionId)?.conversation, targetConv);

  // 2. Xiaohongshu share -> matrix_main messaging.sendLink
  const xhsRes = parseJsonToolResult(await byName.get('xhs_main__share')!.execute('x1', {
    id: noteId,
    conversation: targetConv,
  }));
  assert.equal(xhsRes.outcome, 'success');
  assert.equal(xhsRes.instance, 'matrix_main');
  assert.equal(delivered[1]!.capability, 'messaging.sendLink');
  assert.match(String(delivered[1]!.args.url), /xsec_token=secret-xsec-token-must-not-leak/);

  // 3. Music share -> matrix_main messaging.sendLink
  const musicRes = parseJsonToolResult(await byName.get('music_main__share')!.execute('m1', {
    id: 'itunes:1440857781',
    conversation: targetConv,
  }));
  assert.equal(musicRes.outcome, 'success');
  assert.equal(musicRes.instance, 'matrix_main');
  assert.equal(delivered[2]!.capability, 'messaging.sendLink');
  assert.equal(delivered[2]!.args.url, 'https://music.apple.com/cn/album/haru/1440857781');
  assert.match(String(delivered[2]!.args.text), /Haru - Yorushika/);

  // 4. Voice TTS send -> matrix_main messaging.sendVoice with media resolution
  assert.equal(host.chatTarget('voice_main__send', { voiceId, conversation: targetConv }, true), targetConv);
  const voiceRes = parseJsonToolResult(await byName.get('voice_main__send')!.execute('v1', {
    voiceId,
    conversation: targetConv,
    caption: 'Listening check',
  }));
  assert.equal(voiceRes.outcome, 'success');
  assert.equal(voiceRes.instance, 'matrix_main');
  assert.equal(delivered[3]!.capability, 'messaging.sendVoice');
  assert.equal(delivered[3]!.args.mediaRef, voiceId);
  assert.equal(delivered[3]!.args.caption, 'Listening check');
  assert.equal(delivered[3]!.media, `base64://${wavBytes.toString('base64')}`);
  assert.equal(store.actionById(voiceRes.actionId)?.conversation, targetConv);
  assert.ok(!JSON.stringify(store.actionById(voiceRes.actionId)?.args).includes('base64://'));

  // 5. Declarative read-only manage('view') outputs on all 4 packages (never leaking private locator tokens!)
  const voiceView = host.manage('voice_main', 'view', {}) as AppDeclarativeViewData;
  assert.equal(voiceView.total, 1);
  assert.equal(voiceView.items[0]!.id, voiceId);
  assert.equal(voiceView.items[0]!.mediaRef, voiceId);
  assert.match(voiceView.items[0]!.title, /Hello Matrix room/);

  const musicView = host.manage('music_main', 'view', { favoritesOnly: true }) as AppDeclarativeViewData;
  assert.equal(musicView.total, 1);
  assert.equal(musicView.items[0]!.id, 'itunes:1440857781');
  assert.equal(musicView.items[0]!.title, 'Haru');
  assert.match(musicView.items[0]!.subtitle ?? '', /Yorushika/);

  const biliView = host.manage('bili_main', 'view', {}) as AppDeclarativeViewData;
  assert.equal(biliView.total, 1);
  assert.equal(biliView.items[0]!.id, 'BV1xx411c7mD');
  assert.equal(biliView.items[0]!.title, 'Clouds Tutorial');

  const xhsView = manager.request(['manage', 'xhs_main', 'view']) as AppDeclarativeViewData;
  assert.equal(xhsView.total, 1);
  assert.equal(xhsView.items[0]!.id, noteId);
  assert.equal(xhsView.items[0]!.title, 'Sky Watercolor');
  assert.ok(!JSON.stringify(xhsView).includes('secret-xsec-token-must-not-leak'), 'manage view must never expose private locator tokens');
});

test('providers() filters out disabled instances and capability handlers rejected by operator permissions', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const matrixReg = createSyntheticMatrixChatApp();
  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      matrix_ok: { app: 'matrix-synth', enabled: true, accountId: 'bot1' },
      matrix_no_link: { app: 'matrix-synth', enabled: true, accountId: 'bot2', tools: { allow: '*', deny: ['send_link'] } },
      matrix_disabled: { app: 'matrix-synth', enabled: false, accountId: 'bot3' },
    },
  });

  const registry = new AppRegistry({ builtins: [matrixReg] });
  const host = new AppHost();
  const manager = new AppManager({ config: cfg, registry, host, store });
  await manager.start();
  t.after(() => manager.stop());

  assert.deepEqual(
    host.listCapabilityProviders('messaging.sendLink').map(p => p.instanceId),
    ['matrix_ok'],
  );
  assert.deepEqual(
    host.listCapabilityProviders('messaging.sendVoice').map(p => p.instanceId),
    ['matrix_ok', 'matrix_no_link'],
  );
});

// ============================================================================
// 3. First-party chat apps (Discord, Telegram, SnowLuma) capability registration
// ============================================================================

test('Discord, Telegram, and SnowLuma register messaging capabilities supporting both canonical conversation refs and legacy targets', async t => {
  const dir = makeTempDir(t, 'qiuyue-chat-caps-');
  const store = new Store(':memory:');
  t.after(() => store.close());

  const tgCalls: { method: string; body: any }[] = [];
  const tgReg = createTelegramRegistration({
    store,
    fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      const method = href.split('/').pop()!;
      let body: any = {};
      if (typeof init?.body === 'string') {
        body = JSON.parse(init.body);
      } else if (init?.body instanceof FormData) {
        body = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, v instanceof File ? v.name : v]));
      }
      tgCalls.push({ method, body });
      if (method === 'getMe') return new Response(JSON.stringify({ ok: true, result: { id: 1000000002 } }), { headers: { 'content-type': 'application/json' } });
      if (method === 'getWebhookInfo') return new Response(JSON.stringify({ ok: true, result: { url: '' } }), { headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 700 + tgCalls.length, chat: { id: -100123, type: 'supergroup' } } }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });

  const qqCalls: { operation: string; args: Record<string, unknown> }[] = [];
  const snowlumaReg = createSnowlumaRegistration({
    store,
    social: {
      async execute(operation, args) {
        qqCalls.push({ operation, args });
        return { message_id: 800 + qqCalls.length };
      },
    },
  });

  const callerDef = defineApp({
    id: 'cap-caller',
    apiVersion: 3,
    setup(ctx) {
      ctx.resolveMedia(ref => (ref === 'sample:voice'
        ? { data: sampleWav(), mimeType: 'audio/wav', filename: 'sample.wav' } satisfies ResolvedMedia
        : undefined));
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
  });

  const cfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      tg_main: {
        app: 'telegram',
        enabled: true,
        accountId: '1000000002',
        tokenEnv: 'TG_TOKEN',
        settings: { receive: 'manual' },
      },
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: '1000000001',
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
      'cap-caller': { app: 'cap-caller', enabled: true },
    },
  });

  // Skip SnowLuma live test only if local snowluma catalog is absent; test Discord + Telegram regardless.
  const DISCORD_ID = '1234567890123456789';
  const DISCORD_TOKEN = 'DISCORD_CAP_TEST_TOKEN';
  const discordPosts: { path: string; contentType: string; body: string }[] = [];
  const wsSockets = new Set<WsSocket>();
  const discordServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && req.url === '/api/v10/users/@me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: DISCORD_ID, username: 'cap_bot', bot: true }));
      return;
    }
    if (req.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages$/.test(req.url ?? '')) {
      discordPosts.push({ path: req.url!, contentType: String(req.headers['content-type'] ?? ''), body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `dc-${discordPosts.length}`, channel_id: req.url!.split('/')[4] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const discordWss = new WebSocketServer({ server: discordServer, path: '/gateway' });
  discordWss.on('connection', socket => {
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString('utf8'));
      if (frame.op === 2) {
        socket.send(JSON.stringify({
          op: 0,
          s: 1,
          t: 'READY',
          d: { v: 10, user: { id: DISCORD_ID, username: 'cap_bot', bot: true }, session_id: 's1' },
        }));
      }
    });
  });
  discordServer.listen(0, '127.0.0.1');
  await once(discordServer, 'listening');
  const discordPort = (discordServer.address() as { port: number }).port;
  t.after(async () => {
    for (const socket of wsSockets) socket.terminate();
    await new Promise<void>(resolve => discordWss.close(() => discordServer.close(() => resolve())));
  });

  cfg.apps.dc_main = {
    app: 'discord',
    enabled: true,
    accountId: DISCORD_ID,
    tokenEnv: 'DC_TOKEN',
    settings: {
      apiBaseUrl: `http://127.0.0.1:${discordPort}/api/v10`,
      gatewayUrl: `ws://127.0.0.1:${discordPort}/gateway?v=10&encoding=json`,
    },
  };

  const hasSnowlumaCatalog = Boolean(snowlumaReg.catalog());
  const builtins: BuiltinAppRegistration[] = [
    tgReg,
    createDiscordRegistration({ connectTimeoutMs: 5000 }),
    { manifest: { id: 'cap-caller', apiVersion: 3 }, definition: callerDef },
  ];
  if (hasSnowlumaCatalog) builtins.push(snowlumaReg);
  else delete cfg.apps.qq_main;

  const registry = new AppRegistry({ builtins });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'TG_TOKEN' ? '1000000002:secret_token' : name === 'DC_TOKEN' ? DISCORD_TOKEN : undefined),
  });
  await manager.start();
  t.after(() => manager.stop());

  assert.ok(host.listCapabilityProviders('messaging.sendLink').some(p => p.instanceId === 'dc_main'));
  assert.ok(host.listCapabilityProviders('messaging.sendVoice').some(p => p.instanceId === 'dc_main'));
  assert.ok(host.listCapabilityProviders('messaging.sendLink').some(p => p.instanceId === 'tg_main'));

  const thought = makeThought(store);
  const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
  const invokeTool = host.bind(runtime)([]).find(item => item.name === 'invoke')!;

  // Discord via canonical conversation ref
  const dcLink = parseJsonToolResult(await invokeTool.execute('d1', {
    instance: 'dc_main',
    capability: 'messaging.sendLink',
    payload: { conversation: `discord:${DISCORD_ID}:channel:987654321098765432`, url: 'https://example.com/dc' },
  }));
  assert.equal(dcLink.outcome.status, 'success');
  assert.equal(discordPosts.at(-1)!.path, '/api/v10/channels/987654321098765432/messages');
  assert.deepEqual(JSON.parse(discordPosts.at(-1)!.body), { content: 'https://example.com/dc' });

  // Discord via legacy channel_id with voice mediaRef upload
  const dcVoice = parseJsonToolResult(await invokeTool.execute('d2', {
    instance: 'dc_main',
    capability: 'messaging.sendVoice',
    payload: { channel_id: '987654321098765432', mediaRef: 'sample:voice', caption: 'Voice note' },
  }));
  assert.equal(dcVoice.outcome.status, 'success');
  assert.match(discordPosts.at(-1)!.contentType, /multipart\/form-data/);
  assert.match(discordPosts.at(-1)!.body, /Voice note/);
  assert.match(discordPosts.at(-1)!.body, /sample\.wav/);

  // Telegram via canonical conversation ref (including thread topic)
  const tgText = parseJsonToolResult(await invokeTool.execute('t1', {
    instance: 'tg_main',
    capability: 'messaging.sendText',
    payload: { conversation: 'telegram:1000000002:thread:-100123%2F42', text: 'Hello topic!' },
  }));
  assert.equal(tgText.outcome.status, 'success');
  assert.deepEqual(tgCalls.at(-1), { method: 'sendMessage', body: { chat_id: -100123, message_thread_id: 42, text: 'Hello topic!' } });

  // Telegram via legacy chat_id
  const tgLink = parseJsonToolResult(await invokeTool.execute('t2', {
    instance: 'tg_main',
    capability: 'messaging.sendLink',
    payload: { chat_id: -100123, url: 'https://example.com', title: 'Example' },
  }));
  assert.equal(tgLink.outcome.status, 'success');
  assert.deepEqual(tgCalls.at(-1), { method: 'sendMessage', body: { chat_id: -100123, text: 'Example\nhttps://example.com' } });

  if (hasSnowlumaCatalog) {
    // SnowLuma via canonical conversation ref
    const qqLink = parseJsonToolResult(await invokeTool.execute('q1', {
      instance: 'qq_main',
      capability: 'messaging.sendLink',
      payload: { conversation: 'qq:1000000001:group:555', url: 'https://example.com/v' },
    }));
    assert.equal(qqLink.outcome.status, 'success');
    assert.deepEqual(qqCalls.at(-1), {
      operation: 'send_group_msg',
      args: { group_id: 555, message: [{ type: 'text', data: { text: 'https://example.com/v' } }] },
    });

    // SnowLuma via legacy user_id for voice
    const qqVoice = parseJsonToolResult(await invokeTool.execute('q2', {
      instance: 'qq_main',
      capability: 'messaging.sendVoice',
      payload: { user_id: 777, mediaRef: 'sample:voice' },
    }));
    assert.equal(qqVoice.outcome.status, 'success');
    assert.equal(qqCalls.at(-1)!.operation, 'send_private_msg');
    assert.equal(qqCalls.at(-1)!.args.user_id, 777);
    assert.match(String((qqCalls.at(-1)!.args.message as any)[0].data.file), /^base64:\/\//);
  }
});

// ============================================================================
// 4. ADR-0030 observe-only & ADR-0008 unknown outcome on invokeCapability
// ============================================================================

test('invokeCapability enforces ADR-0030 observe-only before dispatch and preserves ADR-0008 unknown outcomes', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  let mode: 'ok' | 'not-dispatched' | 'definite-api-error' | 'timeout' = 'ok';
  const calls: Record<string, unknown>[] = [];
  const matrixReg = createSyntheticMatrixChatApp({
    onSend: (_cap, args) => {
      calls.push(args);
      if (mode === 'not-dispatched') throw new ActionNotDispatchedError('Bad payload before send');
      if (mode === 'definite-api-error') throw new NativeApiError({ code: 400 }, 'Invalid target', 'failed');
      if (mode === 'timeout') throw new Error('network timeout after dispatch');
      return { id: `mx-${calls.length}` };
    },
  });

  const callerDef = defineApp({
    id: 'caller',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'blind_cap_send',
        description: 'Invoke messaging.sendLink directly without declaring tool chatTarget',
        parameters: {
          type: 'object',
          properties: { conversation: { type: 'string' }, url: { type: 'string' } },
          required: ['conversation', 'url'],
        },
        execute: (args: { conversation: string; url: string }, call) =>
          call.apps.invokeCapability!('matrix_main', 'messaging.sendLink', args),
      });
    },
  });

  const host = new AppHost();
  const base = { settings: {}, directory: dir, store, credential: () => undefined, host };
  const matrixInst = await createAppInstance({
    ...base,
    definition: await (matrixReg.definition as () => any)(),
    instanceId: 'matrix_main',
    account: { platform: 'matrix', accountId: 'bot42' },
    dataDirectory: join(dir, 'data', 'matrix_main'),
  });
  const callerInst = await createAppInstance({
    ...base,
    definition: callerDef,
    instanceId: 'caller',
    dataDirectory: join(dir, 'data', 'caller'),
  });
  await matrixInst.start();
  await callerInst.start();
  host.install([matrixInst, callerInst]);
  t.after(() => host.stop());

  const cfg = makeBaseConfig();
  cfg.policies = {
    conversations: { 'matrix:bot42:group:quiet': { mode: 'observe-only' } },
    ignoredActors: [],
  };
  const thought = makeThought(store);
  const runtime = new ToolRuntime(cfg, store, () => thought, host);
  const tool = host.bind(runtime)([]).find(item => item.name === 'blind_cap_send')!;

  // 1. ADR-0030: observe-only blocks BEFORE handler.execute and records status: 'failed'
  const blocked = parseJsonToolResult(await tool.execute('c1', {
    conversation: 'matrix:bot42:group:quiet',
    url: 'https://example.com/blocked',
  }));
  assert.equal(blocked.outcome.status, 'failed');
  assert.match(JSON.stringify(blocked.outcome), /Blocked by operator conversation policy.*matrix:bot42:group:quiet.*observe-only/);
  assert.equal(calls.length, 0, 'observe-only must block before invoking capability handler');

  // 2. Normal conversation succeeds
  const ok = parseJsonToolResult(await tool.execute('c2', {
    conversation: 'matrix:bot42:group:open',
    url: 'https://example.com/ok',
  }));
  assert.equal(ok.outcome.status, 'success');
  assert.equal(calls.length, 1);

  // 3. ActionNotDispatchedError -> status: 'failed' (retryable)
  mode = 'not-dispatched';
  const failedPre = parseJsonToolResult(await tool.execute('c3', {
    conversation: 'matrix:bot42:group:open',
    url: 'https://example.com/pre',
  }));
  assert.equal(failedPre.outcome.status, 'failed');

  // 4. Definite NativeApiError -> status: 'failed'
  mode = 'definite-api-error';
  const failedApi = parseJsonToolResult(await tool.execute('c4', {
    conversation: 'matrix:bot42:group:open',
    url: 'https://example.com/api',
  }));
  assert.equal(failedApi.outcome.status, 'failed');

  // 5. ADR-0008: Transport timeout after dispatch -> status: 'unknown', identical repeat reuses unknown outcome without re-dispatch!
  mode = 'timeout';
  const unknown = parseJsonToolResult(await tool.execute('c5', {
    conversation: 'matrix:bot42:group:open',
    url: 'https://example.com/uncertain',
  }));
  assert.equal(unknown.outcome.status, 'unknown');
  assert.equal(unknown.reused, false);
  const callsBeforeRetry = calls.length;

  mode = 'ok';
  const repeated = parseJsonToolResult(await tool.execute('c6', {
    conversation: 'matrix:bot42:group:open',
    url: 'https://example.com/uncertain',
  }));
  assert.equal(repeated.outcome.status, 'unknown');
  assert.equal(repeated.reused, true);
  assert.equal(calls.length, callsBeforeRetry, 'unknown capability outcome must never blindly re-dispatch');
});

// ============================================================================
// 5. Manifest least-privilege permissions enforcement (network, history, peerCapabilities, credentials)
// ============================================================================

test('manifest permissions enforce least privilege on network, history, peerCapabilities, and credentials while keeping omitted permissions backward-compatible', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const fetchedUrls: string[] = [];
  let redirectTarget: string | undefined;
  const mockFetch = async (url: string) => {
    fetchedUrls.push(url);
    return {
      data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=', 'base64'),
      type: 'image/png',
      url: redirectTarget ?? url,
    };
  };

  const matrixReg = createSyntheticMatrixChatApp();
  const secrets: Record<string, string> = {
    OWN_APP_TOKEN: 'own-secret',
    ALLOWED_EXTRA_KEY: 'allowed-extra',
    FORBIDDEN_KEY: 'top-secret',
  };

  const restrictedDef = defineApp({
    id: 'restricted',
    apiVersion: 3,
    permissions: {
      network: ['api.allowed.example', '*.cdn.example.com', 'loopback'],
      history: 'none',
      peerCapabilities: ['messaging.sendLink'],
      credentials: ['ALLOWED_EXTRA_KEY'],
    },
    setup(ctx) {
      ctx.tool({
        name: 'probe_http',
        description: 'Fetch URL via ctx.http',
        parameters: { type: 'object', properties: { url: { type: 'string' }, image: { type: 'boolean' } }, required: ['url'] },
        readOnly: true,
        execute: async (args: { url: string; image?: boolean }) => {
          const res = args.image
            ? await ctx.http.fetchImage(args.url)
            : await ctx.http.fetch(args.url, { maxBytes: 1024, timeoutMs: 5000 });
          return { url: res.url, bytes: res.data.byteLength };
        },
      });
      ctx.tool({
        name: 'probe_history',
        description: 'Read ctx.history',
        parameters: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] },
        readOnly: true,
        execute: (args: { op: string }) => {
          if (args.op === 'event') return ctx.history.event('e1') ?? null;
          if (args.op === 'actions') return ctx.history.actions();
          if (args.op === 'legacy') return ctx.history.legacySetting('k') ?? null;
          if (args.op === 'subscribe') return ctx.history.subscribeActions(() => {});
          return ctx.history.lastSuccessfulAction('probe_http') ?? null;
        },
      });
      ctx.tool({
        name: 'probe_cred',
        description: 'Read ctx.credential',
        parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        readOnly: true,
        execute: (args: { name: string }) => ({ value: ctx.credential(args.name) ?? null }),
      });
      ctx.tool({
        name: 'probe_cap',
        description: 'Invoke peer capability',
        parameters: { type: 'object', properties: { cap: { type: 'string' } }, required: ['cap'] },
        execute: (args: { cap: string }, call) =>
          call.apps.invokeCapability!('matrix_main', args.cap, {
            conversation: 'matrix:bot42:group:room1',
            url: 'https://example.com',
            mediaRef: 'voice:00000000-0000-4000-8000-000000000001',
          }),
      });
    },
  });

  const legacyDef = defineApp({
    id: 'legacy-open',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'legacy_probe',
        description: 'Unrestricted legacy app probe',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        execute: async () => {
          const res = await ctx.http.fetch('https://any.unlisted.example/ok', { maxBytes: 1024, timeoutMs: 5000 });
          const actions = ctx.history.actions();
          const secret = ctx.credential('FORBIDDEN_KEY');
          return { url: res.url, actionCount: actions.length, secret };
        },
      });
    },
  });

  const host = new AppHost();
  const base = {
    settings: {},
    directory: dir,
    store,
    credential: (name: string) => secrets[name],
    host,
    fetchUrl: mockFetch,
  };
  const matrixInst = await createAppInstance({
    ...base,
    definition: await (matrixReg.definition as () => any)(),
    instanceId: 'matrix_main',
    account: { platform: 'matrix', accountId: 'bot42' },
    dataDirectory: join(dir, 'data', 'matrix_main'),
  });
  const restrictedInst = await createAppInstance({
    ...base,
    definition: restrictedDef,
    instanceId: 'restricted',
    tokenEnv: 'OWN_APP_TOKEN',
    dataDirectory: join(dir, 'data', 'restricted'),
  });
  const legacyInst = await createAppInstance({
    ...base,
    definition: legacyDef,
    instanceId: 'legacy-open',
    dataDirectory: join(dir, 'data', 'legacy-open'),
  });
  await matrixInst.start();
  await restrictedInst.start();
  await legacyInst.start();
  host.install([matrixInst, restrictedInst, legacyInst]);
  t.after(() => host.stop());

  const cfg = makeBaseConfig();
  const thought = makeThought(store);
  const runtime = new ToolRuntime(cfg, store, () => thought, host);
  const tools = new Map(host.bind(runtime)([]).map(tool => [tool.name, tool]));
  const run = async (name: string, args: Record<string, unknown> = {}) =>
    parseJsonToolResult(await tools.get(name)!.execute('test', args));

  // 1. Network allowlist: exact, wildcard, loopback allowed; others blocked BEFORE fetch
  assert.equal((await run('probe_http', { url: 'https://api.allowed.example/data' })).url, 'https://api.allowed.example/data');
  assert.equal((await run('probe_http', { url: 'https://img.cdn.example.com/pic.png', image: true })).url, 'https://img.cdn.example.com/pic.png');
  assert.equal((await run('probe_http', { url: 'http://127.0.0.1:8080/health' })).url, 'http://127.0.0.1:8080/health');
  assert.equal((await run('probe_http', { url: 'http://[::1]:8080/health' })).url, 'http://[::1]:8080/health');
  assert.equal((await run('probe_http', { url: 'http://localhost:8080/health' })).url, 'http://localhost:8080/health');

  const countBeforeBlocked = fetchedUrls.length;
  await assert.rejects(run('probe_http', { url: 'https://evil.example/steal' }), /Permission denied.*network/);
  await assert.rejects(run('probe_http', { url: 'https://cdn.example.com/apex', image: true }), /Permission denied.*network/);
  await assert.rejects(run('probe_http', { url: 'http://169.254.169.254/latest' }), /Permission denied.*network/);
  assert.equal(fetchedUrls.length, countBeforeBlocked, 'disallowed hosts must be blocked before calling host fetcher');

  // Redirect to disallowed host is also blocked
  redirectTarget = 'https://evil.example/redirected';
  await assert.rejects(run('probe_http', { url: 'https://api.allowed.example/redirect' }), /Permission denied.*network/);
  redirectTarget = undefined;

  // 2. History: 'none' blocks every ctx.history method
  for (const op of ['event', 'actions', 'legacy', 'subscribe', 'last']) {
    await assert.rejects(run('probe_history', { op }), /Permission denied.*history = "none"/);
  }

  // 3. Credentials: allows own tokenEnv + listed permissions.credentials, rejects unlisted names
  assert.equal((await run('probe_cred', { name: 'OWN_APP_TOKEN' })).value, 'own-secret');
  assert.equal((await run('probe_cred', { name: 'ALLOWED_EXTRA_KEY' })).value, 'allowed-extra');
  await assert.rejects(run('probe_cred', { name: 'FORBIDDEN_KEY' }), /Permission denied.*credential "FORBIDDEN_KEY"/);

  // 4. peerCapabilities: allows listed capability, rejects unlisted capability before dispatch
  const okCap = await run('probe_cap', { cap: 'messaging.sendLink' });
  assert.equal(okCap.outcome.status, 'success');
  await assert.rejects(run('probe_cap', { cap: 'messaging.sendVoice' }), /Permission denied.*peer capability "messaging.sendVoice"/);

  // 5. Backward compatibility: app omitting `permissions` keeps unrestricted access
  const legacyRes = await run('legacy_probe');
  assert.equal(legacyRes.url, 'https://any.unlisted.example/ok');
  assert.equal(legacyRes.secret, 'top-secret');
});

// ============================================================================
// 6. Kernel-managed ctx.quota persistence, sliding window, minGapMs, and cooldown
// ============================================================================

test('ctx.quota enforces sliding-window limits, minGapMs, cooldown, and persists state in __quota:<name>', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  let quota!: AppQuota;
  const def = defineApp({
    id: 'quota-app',
    apiVersion: 3,
    setup(ctx) {
      quota = ctx.quota!('api_calls', { limit: 2, windowMs: 10_000, minGapMs: 1_000, cooldownMs: 5_000 });
    },
  });

  const inst1 = await createAppInstance({
    definition: def,
    instanceId: 'quota-app',
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data'),
    store,
    credential: () => undefined,
  });
  await inst1.start();

  // Initial status
  const s0 = quota.status(1000);
  assert.equal(s0.allowed, true);
  assert.equal(s0.used, 0);
  assert.equal(s0.remaining, 2);

  // 1st consume succeeds
  const c1 = quota.consume(1000);
  assert.equal(c1.allowed, true);
  assert.equal(c1.used, 1);
  assert.equal(c1.remaining, 1);
  assert.ok(store.setting('app:quota-app:__quota:api_calls'), 'quota persists under __quota:<name>');

  // Within minGapMs (1000ms) -> blocked without mutating used count
  const gapBlocked = quota.consume(1500);
  assert.equal(gapBlocked.allowed, false);
  assert.equal(gapBlocked.reason, 'min_gap');
  assert.equal(gapBlocked.retryAfterMs, 500);
  assert.equal(gapBlocked.used, 1);

  // After minGapMs -> 2nd consume succeeds
  const c2 = quota.consume(2000);
  assert.equal(c2.allowed, true);
  assert.equal(c2.used, 2);
  assert.equal(c2.remaining, 0);

  // Limit reached -> blocked until earliest timestamp expires at 1000 + 10_000 = 11_000
  const limBlocked = quota.check(3500);
  assert.equal(limBlocked.allowed, false);
  assert.equal(limBlocked.reason, 'limit');
  assert.equal(limBlocked.retryAfterMs, 7500);
  assert.equal(quota.consume(3500).allowed, false);

  // Restart/reload new instance against same store -> quota state survives!
  await inst1.stop();
  const inst2 = await createAppInstance({
    definition: def,
    instanceId: 'quota-app',
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'data'),
    store,
    credential: () => undefined,
  });
  await inst2.start();
  t.after(() => inst2.stop());

  assert.equal(quota.check(4000).allowed, false);
  assert.equal(quota.check(4000).used, 2);

  // Once window advances past 11_000, slot 1 expires and consume succeeds again
  assert.equal(quota.check(11_000).allowed, true);
  assert.equal(quota.check(11_000).used, 1);

  // Cooldown overrides everything and expires cleanly
  const cd = quota.cooldown(11_000, 'HTTP 429');
  assert.equal(cd.allowed, false);
  assert.equal(cd.reason, 'cooldown');
  assert.equal(cd.cooldownReason, 'HTTP 429');
  assert.equal(cd.retryAfterMs, 5000);
  assert.equal(quota.consume(13_000).reason, 'cooldown');
  assert.equal(quota.check(16_000).allowed, true);
});

// ============================================================================
// 7. Job telemetry (listJobs / appHealth) & non-essential every() backoff
// ============================================================================

test('AppHost and AppManager track background/every jobs, apply automatic backoff on failing non-essential every(), and report appHealth()', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const bgGate = deferred<void>();
  let everyTicks = 0;
  let shouldFailEvery = true;

  const workerDef = defineApp({
    id: 'worker-app',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'hot', essential: false },
    setup(ctx) {
      ctx.every(100, async () => {
        everyTicks++;
        if (shouldFailEvery) throw new Error(`transient tick failure #${everyTicks}`);
      }, 'poll-feed');
      ctx.onStart(() => {
        ctx.background(async () => {
          await bgGate.promise;
        }, 'warmup-task');
      });
    },
  });

  const brokenOptionalDef = defineApp({
    id: 'broken-opt',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'hot', essential: false },
    setup(ctx) {
      ctx.onStart(() => { throw new Error('optional startup down'); });
    },
  });

  const restartAppDef = defineApp({
    id: 'restart-app',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'restart', essential: false },
    setup() {},
  });

  let currentCfg = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      'worker-app': { app: 'worker-app', enabled: true },
      'broken-opt': { app: 'broken-opt', enabled: true },
      'restart-app': { app: 'restart-app', enabled: true },
    },
  });

  const registry = new AppRegistry({
    builtins: [
      { manifest: { id: 'worker-app', apiVersion: 3, traits: { reload: 'hot', essential: false } }, definition: workerDef },
      { manifest: { id: 'broken-opt', apiVersion: 3, traits: { reload: 'hot', essential: false } }, definition: brokenOptionalDef },
      { manifest: { id: 'restart-app', apiVersion: 3, traits: { reload: 'restart', essential: false } }, definition: restartAppDef },
    ],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: currentCfg,
    readConfig: () => currentCfg,
    registry,
    host,
    store,
  });
  await manager.start();
  t.after(() => manager.stop());

  // Background task is reported as running
  const initialJobs = manager.listJobs();
  const warmup = initialJobs.find(job => job.label === 'warmup-task')!;
  assert.ok(warmup);
  assert.equal(warmup.kind, 'background');
  assert.equal(warmup.running, true);
  assert.equal(warmup.runs, 1);
  assert.equal(typeof warmup.lastStartedAt, 'number');

  // Complete warmup task
  bgGate.resolve();
  await delay(30);
  const afterWarmup = host.listJobs().find(job => job.label === 'warmup-task')!;
  assert.equal(afterWarmup.running, false);
  assert.equal(typeof afterWarmup.lastFinishedAt, 'number');

  // Wait ~420ms: without backoff a 100ms timer would fire ~4 times; with 2x exponential backoff (200ms after 1st, 400ms after 2nd), it fires at most 2 times!
  await delay(420);
  const everyJob = manager.listJobs().find(job => job.label === 'poll-feed')!;
  assert.ok(everyJob);
  assert.equal(everyJob.kind, 'every');
  assert.ok(everyJob.failures >= 1 && everyJob.failures <= 2, `expected 1-2 backed-off failures in 420ms, got ${everyJob.failures}`);
  assert.match(everyJob.lastError ?? '', /transient tick failure/);

  // appHealth() reports job failures, failed optional startup, and restartRequired=false for clean restart-only apps
  const healthBefore = manager.appHealth();
  const workerHealth = healthBefore.find(h => h.instanceId === 'worker-app')!;
  assert.equal(workerHealth.state, 'running');
  assert.ok(workerHealth.failures >= 1);
  assert.match(workerHealth.error ?? '', /transient tick failure/);

  const brokenHealth = healthBefore.find(h => h.instanceId === 'broken-opt')!;
  assert.equal(brokenHealth.state, 'failed');
  assert.equal(brokenHealth.essential, false);
  assert.match(brokenHealth.error ?? '', /optional startup down/);

  const restartHealthClean = healthBefore.find(h => h.instanceId === 'restart-app')!;
  assert.equal(restartHealthClean.state, 'running');
  assert.equal(restartHealthClean.reload, 'restart');
  assert.equal(restartHealthClean.restartRequired, false, 'healthy restart-only app with no pending config change must not warn restartRequired');

  // Mutating saved config for restart-app marks restartRequired=true in appHealth()
  currentCfg = structuredClone(currentCfg);
  currentCfg.apps['restart-app'] = { app: 'restart-app', enabled: true, settings: { changed: true } };
  const restartHealthPending = manager.appHealth().find(h => h.instanceId === 'restart-app')!;
  assert.equal(restartHealthPending.restartRequired, true);

  // Stopping manager cleans up timers without error
  shouldFailEvery = false;
  await manager.stop();
  const ticksAtStop = everyTicks;
  await delay(180);
  assert.equal(everyTicks, ticksAtStop, 'every() timer must stop cleanly on ctx.signal');
});

// ============================================================================
// 8. ctx.manage supports both 1-arg dispatcher and 2-arg named commands
// ============================================================================

test('ctx.manage supports both single-handler dispatcher and named command registration', async t => {
  const dir = makeTempDir(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  const namedDef = defineApp({
    id: 'named-manage',
    apiVersion: 3,
    setup(ctx) {
      ctx.manage?.('view', args => ({ items: [{ id: '1', title: `q=${args.query ?? ''}` }], total: 1 }));
      ctx.manage?.('read', args => ({ id: args.id, content: 'hello' }));
    },
  });
  const legacyDef = defineApp({
    id: 'legacy-manage',
    apiVersion: 3,
    setup(ctx) {
      ctx.manage?.((command, args) => ({ command, args }));
    },
  });

  const host = new AppHost();
  const i1 = await createAppInstance({
    definition: namedDef,
    instanceId: 'named-manage',
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'd1'),
    store,
    credential: () => undefined,
    host,
  });
  const i2 = await createAppInstance({
    definition: legacyDef,
    instanceId: 'legacy-manage',
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'd2'),
    store,
    credential: () => undefined,
    host,
  });
  await i1.start();
  await i2.start();
  host.install([i1, i2]);
  t.after(() => host.stop());

  assert.deepEqual(host.manage('named-manage', 'view', { query: 'notes' }), {
    items: [{ id: '1', title: 'q=notes' }],
    total: 1,
  });
  assert.deepEqual(host.manage('named-manage', 'read', { id: 'a.md' }), { id: 'a.md', content: 'hello' });
  assert.throws(() => host.manage('named-manage', 'unknown', {}), /Unknown management command/);
  assert.deepEqual(host.manage('legacy-manage', 'ping', { x: 1 }), { command: 'ping', args: { x: 1 } });
});

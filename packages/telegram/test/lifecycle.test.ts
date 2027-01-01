import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defineApp,
  NativeApiError,
  type AppDefinition,
} from '../../../src/app-sdk.js';
import { AppRegistry } from '../../../src/app-registry.js';
import { AppHost } from '../../../src/app-host.js';
import { AppManager, type AppsRuntimeConfig } from '../../../src/app-manager.js';
import { projectActionDisplay, projectEventDisplay } from '../../../src/display-message.js';
import { ChatRecord } from '../../../src/record.js';
import { Store } from '../../../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../../../src/tool-runtime.js';
import {
  createTelegramRegistration, TelegramClient
} from '../index.js';
import { config as makeBaseConfig } from '../../../test/helpers/runtime.js';

const TELEGRAM_MAIN_ID = '1000000002';
const TELEGRAM_MAIN_TOKEN = '1000000002:FAKE_TELEGRAM_BOT_SECRET_TOKEN';

function makeTempDir(prefix = 'qiuyue-chat-builtins-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function tgJsonResponse(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    headers: { 'content-type': 'application/json' },
  });
}

function bindAppHost(store: Store, host: AppHost) {
  const cfg = makeBaseConfig();
  cfg.apps = {};
  const thought: ThoughtContext = {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
  };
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

function allEvents(store: Store) {
  const rows = store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[];
  return rows.map(row => store.event(row.id)!).filter(Boolean);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('Telegram App runs via AppManager/AppHost with strict namespacing, offset continuity, polling, media, display, record, and ADR-0008 errors', async t => {
  const dir = makeTempDir('qiuyue-app-tg-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Seed a stored cursor to verify polling resumes from it.
  store.setSetting('app:telegram_main:offset', 44);

  const drawingPath = join(dir, 'starry.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  writeFileSync(drawingPath, pngBytes);
  const fakeDrawingId = 'drawing:11111111-2222-3333-4444-555555555555';

  const photoUpdate = {
    update_id: 44,
    message: {
      date: Math.floor(Date.parse('2026-10-28T13:00:00Z') / 1000),
      message_id: 101,
      chat: { id: -100555, type: 'supergroup', title: 'Stargazers' },
      from: { id: 7, first_name: 'Lin' },
      photo: [{ file_id: 'photo_1', width: 64, height: 64 }],
      caption: '@qiuyue_tg_bot Look at the sky',
      entities: [],
      caption_entities: [{ type: 'mention', offset: 0, length: 14 }],
    },
  };
  const voiceUpdate = {
    update_id: 45,
    message: {
      date: Math.floor(Date.parse('2026-10-28T13:00:05Z') / 1000),
      message_id: 102,
      chat: { id: -100555, type: 'supergroup', title: 'Stargazers' },
      message_thread_id: 17,
      from: { id: 7, first_name: 'Lin' },
      voice: { file_id: 'voice_1', duration: 4, file_size: 2048, mime_type: 'audio/ogg' },
    },
  };

  let pollReturnedFirst = false;
  let inFlightPolls = 0;
  let maxConcurrentPolls = 0;
  let sendMode: 'ok' | 'rejected' | 'unknown' = 'ok';
  let sendRequests = 0;
  let lastUploadForm: FormData | undefined;
  const pollOffsets: number[] = [];

  const fetcher = (async (url, init) => {
    const rawUrl = String(url);
    if (rawUrl.includes('/file/bot')) {
      if (rawUrl.endsWith('photos/p1.png')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } });
      }
      if (rawUrl.endsWith('voice/v1.ogg')) {
        return new Response(new Uint8Array([9, 8, 7]), { headers: { 'content-type': 'application/octet-stream' } });
      }
    }
    const op = rawUrl.split('/').at(-1)!;
    if (op === 'getMe') return tgJsonResponse({ id: Number(TELEGRAM_MAIN_ID), username: 'qiuyue_tg_bot' });
    if (op === 'getWebhookInfo') return tgJsonResponse({ url: '' });
    if (op === 'getFile') {
      const body = JSON.parse(String(init?.body));
      if (body.file_id === 'photo_1') return tgJsonResponse({ file_id: 'photo_1', file_path: 'photos/p1.png', file_size: 4 });
      return tgJsonResponse({ file_id: 'voice_1', file_path: 'voice/v1.ogg', file_size: 3 });
    }
    if (op === 'getUpdates') {
      const body = JSON.parse(String(init?.body));
      inFlightPolls++;
      maxConcurrentPolls = Math.max(maxConcurrentPolls, inFlightPolls);
      try {
        if (body.timeout > 0) {
          pollOffsets.push(body.offset);
          if (!pollReturnedFirst) {
            pollReturnedFirst = true;
            return tgJsonResponse([photoUpdate, voiceUpdate]);
          }
          return await new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('poll aborted')), { once: true });
          });
        }
        return tgJsonResponse([]);
      } finally {
        inFlightPolls--;
      }
    }
    if (op === 'sendPhoto') {
      lastUploadForm = init?.body as FormData;
      return tgJsonResponse({ message_id: 201, chat: { id: -100555, type: 'supergroup', title: 'Stargazers' } });
    }
    if (op === 'sendMessage') {
      sendRequests++;
      if (sendMode === 'rejected') {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: `Bad Request (${TELEGRAM_MAIN_TOKEN})` }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      if (sendMode === 'unknown') {
        throw new Error(`network fail https://api.telegram.org/bot${TELEGRAM_MAIN_TOKEN}/sendMessage`);
      }
      return tgJsonResponse({ message_id: 200 + sendRequests, chat: { id: -100555, type: 'supergroup', title: 'Stargazers' } });
    }
    if (op === 'setMessageReaction') return tgJsonResponse(true);
    return tgJsonResponse(true);
  }) as typeof fetch;

  const drawingResolverApp: AppDefinition = defineApp({
    id: 'test-gallery',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'hot', essential: false },
    setup(ctx) {
      ctx.resolveMedia(ref =>
        ref === fakeDrawingId
          ? { data: pngBytes, mimeType: 'image/png', path: drawingPath, filename: 'starry.png' }
          : undefined,
      );
    },
  });

  const registry = new AppRegistry({
    builtins: [
      { manifest: drawingResolverApp, definition: drawingResolverApp },
      createTelegramRegistration({ fetcher, pollIdleDelayMs: 20, pollErrorDelayMs: 50, webhookWaitDelayMs: 50 }),
    ],
  });
  const host = new AppHost();
  const cfg: AppsRuntimeConfig = {
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    appReloadTimeoutMs: 5000,
    apps: {
      'test-gallery': true,
      telegram_main: {
        app: 'telegram',
        enabled: true,
        accountId: TELEGRAM_MAIN_ID,
        tokenEnv: 'TELEGRAM_BOT_TOKEN',
        tools: { allow: '*', deny: ['deleteChatPhoto'] },
        settings: { receive: 'polling', maxFileBytes: 1_000_000, pollTimeoutSeconds: 10 },
      },
    },
  };
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'TELEGRAM_BOT_TOKEN' ? TELEGRAM_MAIN_TOKEN : undefined),
  });

  await manager.start();
  t.after(async () => {
    await manager.stop();
  });

  // Strict <instanceId>__<op> naming & permissions
  const h = bindAppHost(store, host);
  assert.ok(h.tools.some(tool => tool.name === 'telegram_main__sendMessage'));
  assert.ok(!h.tools.some(tool => tool.name === 'telegram_main__deleteChatPhoto'));
  assert.equal(host.reviewAllowed('telegram_main__getMe'), true);
  assert.equal(host.reviewAllowed('telegram_main__sendMessage'), false);
  assert.equal(host.endsThought('telegram_main__sendMessage', { outcome: 'success' }), true);
  assert.equal(host.endsThought('telegram_main__sendMessage', { outcome: 'failed' }), false);

  // reload: 'restart' gating
  const reloadRes = await manager.reload('telegram_main');
  assert.equal(reloadRes.status, 'restart_required');
  assert.equal(reloadRes.restartRequired, true);

  // Wait for background polling to consume updates starting from stored offset 44 and advance to 46
  await waitUntil(() => allEvents(store).some(ev => ev.source?.messageId === '102'));
  assert.equal(pollOffsets[0], 44, 'resumes polling from the stored offset');
  assert.equal(store.setting('app:telegram_main:offset'), 46);
  assert.equal(maxConcurrentPolls, 1);

  const events = allEvents(store);
  const photoEvent = events.find(ev => ev.source?.messageId === '101')!;
  const voiceEvent = events.find(ev => ev.source?.messageId === '102')!;
  assert.equal(photoEvent.source?.conversation, `telegram:${TELEGRAM_MAIN_ID}:group:-100555`);
  assert.equal(photoEvent.source?.conversationName, 'Stargazers');
  assert.equal(photoEvent.source?.actor, 'telegram:user:7');
  assert.equal(photoEvent.source?.addressed, true);
  assert.equal(voiceEvent.source?.conversation, `telegram:${TELEGRAM_MAIN_ID}:thread:-100555%2F17`);

  // Image & multimodal media perception (ADR-0029) without token leakage
  const imgs = host.images(photoEvent);
  assert.equal(imgs.length, 1);
  assert.ok(!imgs[0]!.label.includes(TELEGRAM_MAIN_TOKEN));
  const loadedImg = await imgs[0]!.load();
  assert.equal(loadedImg?.mimeType, 'image/png');

  const media = host.media(voiceEvent);
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, 'voice');
  assert.equal(media[0]!.seconds, 4);
  const loadedVoice = await media[0]!.load!(100_000);
  assert.equal(loadedVoice.mimeType, 'audio/ogg');

  // Multipart upload via drawing:<uuid> preserves compact ref in ledger
  const photoSent = await h.run('telegram_main__sendPhoto', {
    chat_id: -100555,
    photo: fakeDrawingId,
    caption: 'My drawing!',
  });
  assert.equal(photoSent.outcome.status, 'success');
  assert.equal(store.actionById(photoSent.outcome.id)!.args.photo, fakeDrawingId);
  assert.ok(lastUploadForm instanceof FormData);
  assert.equal(lastUploadForm.get('photo'), 'attach://upload_0');

  // Display projection (incoming + outgoing)
  const projectedIn = projectEventDisplay(photoEvent, host.displayProjectors());
  assert.equal(projectedIn.sender, 'Lin');
  assert.equal(projectedIn.sourceName, 'Stargazers');
  assert.equal(projectedIn.message?.direction, 'incoming');
  assert.ok(projectedIn.message?.parts.some(p => p.kind === 'image'));

  const sentAction = store.actionById(photoSent.outcome.id)!;
  const projectedOut = projectActionDisplay(sentAction, host.displayProjectors());
  assert.equal(projectedOut.source, `telegram:${TELEGRAM_MAIN_ID}:group:-100555`);
  assert.equal(projectedOut.message?.direction, 'outgoing');
  assert.ok(projectedOut.message?.parts.some(p => p.kind === 'image' && p.url === `/api/gallery/${encodeURIComponent(fakeDrawingId)}/image`));

  // Record formatting through host.recordFormatters()
  const tgReply = await h.run('telegram_main__sendMessage', {
    chat_id: -100555,
    text: 'So clear tonight!',
    reply_parameters: { message_id: 101 },
  });
  assert.equal(tgReply.outcome.status, 'success');
  const conv = `telegram:${TELEGRAM_MAIN_ID}:group:-100555`;
  const recordPage = new ChatRecord(store, conv, {}, undefined, undefined, host.recordFormatters()).page(0, 50).text;
  assert.match(recordPage, /Chat record of group -100555 \(Stargazers\)/);
  assert.match(recordPage, /Lin: \[image\] @qiuyue_tg_bot Look at the sky/);
  assert.match(recordPage, /me: \[reply to #\w{8} \(Lin: \[image\] @qiuyue_tg_bot Look at the sky\)\] So clear tonight!/);

  // ADR-0008 error handling & token redaction
  const countBeforeMissing = sendRequests;
  const missingFile = await h.run('telegram_main__sendPhoto', {
    chat_id: -100555,
    photo: { file: join(dir, 'does-not-exist.png') },
  });
  assert.equal(missingFile.outcome.status, 'failed');
  assert.equal(sendRequests, countBeforeMissing);

  sendMode = 'rejected';
  const rejected = await h.run('telegram_main__sendMessage', { chat_id: -100555, text: 'bad-req' });
  assert.equal(rejected.outcome.status, 'failed');
  assert.ok(!JSON.stringify(rejected).includes(TELEGRAM_MAIN_TOKEN), 'token must be scrubbed from 4xx receipt');

  sendMode = 'unknown';
  const countBeforeUnknown = sendRequests;
  const unknown = await h.run('telegram_main__sendMessage', { chat_id: -100555, text: 'maybe-sent' });
  assert.equal(unknown.outcome.status, 'unknown');
  assert.ok(!JSON.stringify(unknown).includes(TELEGRAM_MAIN_TOKEN), 'token must be scrubbed from transport error');
  const retryUnknown = await h.run('telegram_main__sendMessage', { chat_id: -100555, text: 'maybe-sent' });
  assert.equal(retryUnknown.reused, true);
  assert.equal(sendRequests, countBeforeUnknown + 1, 'unknown outcome must not re-dispatch');

  // Direct TelegramClient transport check
  const brokenClient = new TelegramClient('https://api.telegram.org', TELEGRAM_MAIN_TOKEN, (async () => {
    throw new Error(`https://api.telegram.org/bot${TELEGRAM_MAIN_TOKEN}/sendMessage`);
  }) as typeof fetch);
  await assert.rejects(
    brokenClient.call('sendMessage', { chat_id: 1, text: 'x' }),
    error => error instanceof NativeApiError && !error.definitelyFailed() && !error.message.includes(TELEGRAM_MAIN_TOKEN),
  );
});

test('Telegram polling yields to setWebhook/deleteWebhook, resolves @alias channels, respects getFile deny, and classifies PDF/audio/video documents', async t => {
  const dir = makeTempDir('qiuyue-app-tg-edge-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let pollCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let onPollStarted!: () => void;
  let pollStarted = new Promise<void>(resolve => { onPollStarted = resolve; });

  const fetcher = (async (url, init) => {
    const op = String(url).split('/').at(-1)!;
    const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (op === 'getMe') return tgJsonResponse({ id: Number(TELEGRAM_MAIN_ID), username: 'edge_bot' });
    if (op === 'getWebhookInfo') return tgJsonResponse({ url: '' });
    if (op === 'getUpdates') {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (body.timeout > 0) {
          pollCount++;
          onPollStarted();
          return await new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('poll aborted')), { once: true });
          });
        }
        return tgJsonResponse([
          {
            update_id: 10,
            message: {
              message_id: 1,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 77, type: 'private' },
              from: { id: 77, first_name: 'Sam' },
              document: { file_id: 'pdf_1', file_name: 'paper.pdf', mime_type: 'application/pdf', file_size: 4096 },
            },
          },
        ]);
      } finally {
        inFlight--;
      }
    }
    if (op === 'sendMessage') {
      return tgJsonResponse({ message_id: 99, chat: { id: -100777, type: 'channel' } });
    }
    return tgJsonResponse(true);
  }) as typeof fetch;

  // Instance 1: polling enabled + getFile allowed
  const registry = new AppRegistry({
    builtins: [createTelegramRegistration({ fetcher, pollIdleDelayMs: 15, pollErrorDelayMs: 25, webhookWaitDelayMs: 30 })],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        tg_poll: {
          app: 'telegram',
          enabled: true,
          accountId: TELEGRAM_MAIN_ID,
          tokenEnv: 'TELEGRAM_BOT_TOKEN',
          settings: { receive: 'polling', pollTimeoutSeconds: 10 },
        },
      },
    },
    registry,
    host,
    store,
    credential: () => TELEGRAM_MAIN_TOKEN,
  });

  await manager.start();
  try {
    const h = bindAppHost(store, host);
    await pollStarted;
    assert.equal(pollCount, 1);

    // Explicit getUpdates yields running long poll and persists PDF document event
    const manualUpdates = await h.run('tg_poll__getUpdates', { timeout: 0 });
    assert.equal(manualUpdates.outcome.status, 'success');
    assert.equal(maxInFlight, 1, 'no overlapping update consumers');
    const pdfEvent = allEvents(store).find(ev => ev.source?.messageId === '1')!;
    const pdfMedia = host.media(pdfEvent);
    assert.equal(pdfMedia.length, 1);
    assert.equal(pdfMedia[0]!.kind, 'document');

    // @channel alias resolves canonical conversation after sendMessage
    const channelSend = await h.run('tg_poll__sendMessage', { chat_id: '@night_sky', text: 'hello channel' });
    assert.equal(channelSend.outcome.status, 'success');
    assert.equal(store.actionById(channelSend.outcome.id)!.conversation, `telegram:${TELEGRAM_MAIN_ID}:channel:-100777`);

    // setWebhook suspends polling; deleteWebhook resumes it
    assert.equal((await h.run('tg_poll__setWebhook', { url: 'https://example.com/hook' })).outcome.status, 'success');
    const countAfterWebhook = pollCount;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(pollCount, countAfterWebhook, 'webhook suspends polling');

    pollStarted = new Promise<void>(resolve => { onPollStarted = resolve; });
    assert.equal((await h.run('tg_poll__deleteWebhook', {})).outcome.status, 'success');
    await pollStarted;
    assert.equal(pollCount, countAfterWebhook + 1, 'deleteWebhook resumes polling');
  } finally {
    await manager.stop();
    assert.equal(inFlight, 0);
  }

  // Instance 2: denying getFile suppresses image/media hooks
  const store2 = new Store(':memory:');
  t.after(() => store2.close());
  const host2 = new AppHost();
  const manager2 = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data2'),
      appReloadTimeoutMs: 5000,
      apps: {
        tg_no_file: {
          app: 'telegram',
          enabled: true,
          accountId: TELEGRAM_MAIN_ID,
          tokenEnv: 'TELEGRAM_BOT_TOKEN',
          tools: { allow: '*', deny: ['getFile'] },
          settings: { receive: 'manual' },
        },
      },
    },
    registry,
    host: host2,
    store: store2,
    credential: () => TELEGRAM_MAIN_TOKEN,
  });
  await manager2.start();
  try {
    const h2 = bindAppHost(store2, host2);
    await h2.run('tg_no_file__getUpdates', { timeout: 0 });
    const pdfEv2 = allEvents(store2).find(ev => ev.source?.messageId === '1')!;
    assert.deepEqual(host2.media(pdfEv2), [], 'denying getFile suppresses Telegram media downloads');
  } finally {
    await manager2.stop();
  }
});

test('Telegram essential startup aborts cleanly on missing token or mismatched getMe bot ID', async t => {
  const dir = makeTempDir('qiuyue-app-tg-fail-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const makeManager = (token: string | undefined, meId: number) => {
    const fetcher = (async url => {
      const op = String(url).split('/').at(-1);
      if (op === 'getMe') return tgJsonResponse({ id: meId, username: 'wrong_bot' });
      return tgJsonResponse({ url: '' });
    }) as typeof fetch;
    const registry = new AppRegistry({ builtins: [createTelegramRegistration({ fetcher })] });
    const host = new AppHost();
    return new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data'),
        appReloadTimeoutMs: 5000,
        apps: {
          telegram_main: {
            app: 'telegram',
            enabled: true,
            accountId: TELEGRAM_MAIN_ID,
            tokenEnv: 'TELEGRAM_BOT_TOKEN',
            settings: { receive: 'manual' },
          },
        },
      },
      registry,
      host,
      store,
      credential: () => token,
    });
  };

  await assert.rejects(makeManager(undefined, Number(TELEGRAM_MAIN_ID)).start(), /TELEGRAM_BOT_TOKEN/);
  await assert.rejects(makeManager(TELEGRAM_MAIN_TOKEN, 999999999).start(), /does not match app instance/);
});

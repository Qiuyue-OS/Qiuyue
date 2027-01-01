import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, makeTestAppInstance } from '../../../test/helpers/runtime.js';
import { loadConfig } from '../../../src/config.js';
import { Store } from '../../../src/store.js';
import { defineApp } from '../../../src/app-sdk.js';
import { AppHost, createAppInstance } from '../../../src/app-host.js';
import { telegramChatRecordFormatter, TelegramClient } from '../index.js';
import { installStaticPackageApp } from '../../../test/helpers/packaged-apps.js';
import { createGalleryApp } from '../../../src/apps/gallery/index.js';
import { DrawingLibrary } from '../../../src/apps/gallery/store.js';
import { NativeApiError } from '../../../src/platform.js';
import { ChatRecord, observationText } from '../../../src/record.js';
import { projectEventDisplay } from '../../../src/display-message.js';
import { spawnSync } from 'node:child_process';
import { tgSettings, response, bind, makeTelegramInstance } from './fixture.js';

test('Telegram multipart preserves nested media and file IDs; transport errors redact credentials and remain unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-telegram-upload-')); const path = join(dir, 'photo.png'); writeFileSync(path, 'image bytes');
  let request: RequestInit | undefined;
  const client = new TelegramClient('https://api.telegram.org', '900:secret', (async (_url, init) => { request = init; return response({ message_id: 1 }); }) as typeof fetch);
  try {
    await client.call('sendMediaGroup', { chat_id: '-100123', media: [{ type: 'photo', media: { file: path, filename: 'photo.png' }, caption: 'caption' }, { type: 'photo', media: 'existing_file_id' }], disable_notification: true });
    assert.ok(request!.body instanceof FormData);
    const form = request!.body as FormData;
    assert.deepEqual(JSON.parse(String(form.get('media'))), [{ type: 'photo', media: 'attach://upload_0', caption: 'caption' }, { type: 'photo', media: 'existing_file_id' }]);
    assert.equal(await (form.get('upload_0') as File).text(), 'image bytes');
    assert.equal(form.get('disable_notification'), 'true');
    await client.call('sendPhoto', { chat_id: '-100123', photo: {
      file: 'base64://' + Buffer.from('in-memory image').toString('base64'), filename: 'host.png', contentType: 'image/png',
    } });
    const memory = request!.body as FormData;
    assert.equal(memory.get('photo'), 'attach://upload_0');
    assert.equal(await (memory.get('upload_0') as File).text(), 'in-memory image');
    const broken = new TelegramClient('https://api.telegram.org', '900:secret', (async () => { throw new Error('http://secret/900:secret'); }) as typeof fetch);
    await assert.rejects(broken.call('sendMessage', { text: 'x' }), error => error instanceof NativeApiError && !error.definitelyFailed() && !JSON.stringify(error.response).includes('secret') && !error.message.includes('secret'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Telegram updates preserve raw payloads and string identities, persist offsets, and feed conversation review', async () => {
  const store = new Store(':memory:');
  const update = { update_id: 44, message: { date: Math.floor(Date.now() / 1000), message_id: 9, chat: { id: -100123, type: 'supergroup' }, message_thread_id: 17, from: { id: 4_503_599_627_370_111, first_name: 'Friend' }, text: '@example_bot hello', entities: [{ type: 'mention', offset: 0, length: 12 }] }, future_field: { untouched: true } };
  const requests: any[] = [];
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, (async (url, init) => {
    const operation = String(url).split('/').at(-1); requests.push({ operation, args: JSON.parse(String(init?.body)) });
    return response(operation === 'getMe' ? { id: 900, username: 'example_bot' } : operation === 'getWebhookInfo' ? { url: '' } : [update]);
  }) as typeof fetch);
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start();
    const result = await h.run('tg_main__getUpdates', { timeout: 0, offset: 44 }); assert.equal(result.outcome.status, 'success');
    const event = store.claim(20)!.events.find(event => event.kind === 'message')!;
    assert.deepEqual(event.payload, update); assert.equal(event.source!.actor, 'telegram:user:4503599627370111'); assert.equal(event.source!.addressed, true);
    assert.equal(event.source!.conversation, 'telegram:900:thread:-100123%2F17');
    assert.equal(store.setting('app:tg_main:offset'), 45);
    assert.equal(store.reviewBacklog().find(chat => chat.conversation === event.source!.conversation)?.messages, 1);
    assert.match(new ChatRecord(store, event.source!.conversation!).page(0, 20).text, /Friend.*hello/);
    await h.run('tg_main__getUpdates', { timeout: 0, offset: 44 });
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='message'").get()!.n, 1, 'update replay deduplicates');
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('Telegram-only config and core inspection do not require SnowLuma credentials or a catalog', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-telegram-config-'));
  installStaticPackageApp(join(dir, 'apps'), 'telegram');
  const raw = JSON.parse(readFileSync(new URL('../../../config.example.json', import.meta.url), 'utf8'));
  raw.personaFile = 'persona.md';
  raw.apps = {
    tg_main: { app: 'telegram', enabled: true, accountId: '900', tokenEnv: 'TG_TOKEN', settings: { receive: 'manual' } },
  };
  writeFileSync(join(dir, 'persona.md'), 'A continuing identity.'); writeFileSync(join(dir, 'config.json'), JSON.stringify(raw));
  try {
    const cfg = loadConfig(join(dir, 'config.json'));
    assert.equal(cfg.apps.qq_main, undefined);
    assert.equal(cfg.apps.tg_main?.accountId, '900');
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import { loadConfig } from './src/config.ts'; import { inspectConfig } from './src/webui/inspect.ts'; console.log(inspectConfig(loadConfig(${JSON.stringify(join(dir, 'config.json'))}), () => undefined).tools.includes('tg_main__sendMessage'));`], { cwd: new URL('../../../', import.meta.url), env: { ...process.env, QIUYUE_SNOWLUMA_CATALOG: '/does-not-exist/catalog.json' }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr); assert.equal(run.stdout.trim(), 'true');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('polling yields to native update and webhook calls and shutdown drains the consumer', async () => {
  const store = new Store(':memory:'); let inFlight = 0, maxInFlight = 0, pollCount = 0;
  let started!: () => void; const firstPoll = new Promise<void>(resolve => { started = resolve; });
  const fetcher = (async (url, init) => {
    const operation = String(url).split('/').at(-1)!; const args = JSON.parse(String(init?.body));
    if (operation === 'getMe') return response({ id: 900, username: 'example_bot' });
    if (operation === 'getWebhookInfo') return response({ url: '' });
    if (operation === 'getUpdates') {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      if (args.timeout === 30) {
        pollCount++; assert.ok(args.allowed_updates.includes('message_reaction')); started();
        try { return await new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('poll cancelled')), { once: true })); }
        finally { inFlight--; }
      }
      inFlight--; return response([]);
    }
    return response(true);
  }) as typeof fetch;
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, fetcher, { settings: { receive: 'polling' } });
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start(); await firstPoll;
    assert.equal((await h.run('tg_main__getUpdates', { timeout: 0 })).outcome.status, 'success');
    assert.equal(maxInFlight, 1, 'no two update consumers overlap');
    assert.equal((await h.run('tg_main__setWebhook', { url: 'https://example.com/hook' })).outcome.status, 'success');
    await new Promise(resolve => setTimeout(resolve, 1100)); assert.equal(pollCount, 1, 'a webhook suspends polling');
    const restarted = new Promise<void>(resolve => { started = resolve; });
    assert.equal((await h.run('tg_main__deleteWebhook')).outcome.status, 'success');
    await Promise.race([restarted, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('poll did not resume')), 2500).unref())]);
    assert.equal(pollCount, 2);
  } finally { await host.stop(); assert.equal(inFlight, 0); store.close(); built.cleanupDir(); }
});

test('native failures retain explicit rejection versus unknown outcomes and permissions remain enforced', async () => {
  const store = new Store(':memory:'); let requests = 0; let mode = 'rejected';
  const fetcher = (async url => {
    const operation = String(url).split('/').at(-1)!;
    if (operation === 'getMe') return response({ id: 900 }); if (operation === 'getWebhookInfo') return response({ url: '' });
    requests++; if (mode === 'rejected') return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad request' }), { status: 400 });
    throw new Error('Transport disappeared');
  }) as typeof fetch;
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, fetcher, { permissions: { allow: ['sendMessage'], deny: [] } });
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start();
    assert.equal((await h.run('tg_main__sendMessage', { chat_id: 7, text: 'one' })).outcome.status, 'failed');
    mode = 'unknown'; const lost = await h.run('tg_main__sendMessage', { chat_id: 7, text: 'two' }); assert.equal(lost.outcome.status, 'unknown');
    const again = await h.run('tg_main__sendMessage', { chat_id: 7, text: 'two' }); assert.equal(again.reused, true); assert.equal(requests, 2);
    // Denied operations are excluded from exposed tools and refused even on direct execution.
    const deniedStore = new Store(':memory:');
    const deniedHost = new AppHost();
    const deniedBuilt = await makeTelegramInstance(deniedStore, deniedHost, fetcher, {
      instanceId: 'tg_denied',
      accountId: '900',
      permissions: { allow: ['sendMessage'], deny: ['sendMessage'] },
    });
    deniedHost.install([deniedBuilt.instance]);
    try {
      await deniedHost.start();
      const hd = bind(deniedStore, deniedHost);
      assert.ok(!hd.tools.some(t => t.name === 'tg_denied__sendMessage'));
      await assert.rejects(() => deniedBuilt.instance.nativeExecute('tg_denied__sendMessage', { chat_id: 7, text: 'three' }), /disabled|not enabled/);
      assert.equal(requests, 2);
    } finally { await deniedHost.stop(); deniedStore.close(); deniedBuilt.cleanupDir(); }
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('native media reaches image perception without exposing token URLs', async () => {
  const store = new Store(':memory:'); const payload = { update_id: 51, message: { message_id: 4, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: Math.floor(Date.now() / 1000), photo: [{ file_id: 'photo_file', width: 40, height: 40 }] } };
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, (async url => {
    const value = String(url); if (value.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
    const method = value.split('/').at(-1);
    return response(method === 'getMe' ? { id: 900 } : method === 'getWebhookInfo' ? { url: '' } : method === 'getFile' ? { file_id: 'photo_file', file_path: 'photos/file_1.png' } : [payload]);
  }) as typeof fetch);
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start(); await h.run('tg_main__getUpdates');
    const event = store.claim(10)!.events.find(event => event.kind === 'message')!; const image = host.images(event)[0]!;
    assert.ok(!image.label.includes('900:test')); assert.equal((await image.load())!.mimeType, 'image/png');
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('a Telegram reply brings the picture it quotes, named after the event that holds it when there is one', async () => {
  const store = new Store(':memory:');
  const date = Math.floor(Date.now() / 1000);
  const chat = { id: 7, type: 'private' };
  const photo = { message_id: 5, chat, from: { id: 7 }, date, photo: [{ file_id: 'sky_file', width: 40, height: 40 }], caption: 'sky' };
  const updates = [
    { update_id: 60, message: photo },
    { update_id: 61, message: { message_id: 6, chat, from: { id: 7 }, date, text: 'what is this', reply_to_message: photo } },
    { update_id: 62, message: { message_id: 7, chat, from: { id: 7 }, date, text: 'and this', reply_to_message: { message_id: 99, chat, from: { id: 8 }, date, photo: [{ file_id: 'old_file', width: 40, height: 40 }] } } },
    { update_id: 63, message: { message_id: 8, chat, from: { id: 7 }, date, text: 'yours', reply_to_message: { message_id: 3, chat, from: { id: 900 }, date, photo: [{ file_id: 'mine_file', width: 40, height: 40 }] } } },
  ];
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, (async url => {
    const value = String(url); if (value.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
    const method = value.split('/').at(-1);
    return response(method === 'getMe' ? { id: 900 } : method === 'getWebhookInfo' ? { url: '' } : method === 'getFile' ? { file_id: 'f', file_path: 'photos/file_1.png' } : updates);
  }) as typeof fetch);
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start(); await h.run('tg_main__getUpdates');
    const messages = store.claim(10)!.events.filter(event => event.kind === 'message');
    const [held, reply, oldReply, ownReply] = [5, 6, 7, 8].map(id => messages.find(event => event.source?.messageId === String(id))!);
    assert.deepEqual(host.images(held!).map(image => [image.label, image.viewLabel, image.priority]), [[`Telegram photo from event ${held!.id}`, `Telegram photo from event ${held!.id}`, 'message']]);
    const quoted = host.images(reply!);
    assert.equal(quoted[0]!.dedupKey, host.images(held!)[0]!.dedupKey);
    assert.deepEqual(quoted.map(image => [image.label, image.viewLabel, image.priority]), [[`Telegram photo from event ${held!.id} (quoted in event ${reply!.id})`, `Telegram photo from event ${held!.id}`, 'quoted']]);
    assert.equal((await quoted[0]!.load())!.mimeType, 'image/png');
    assert.deepEqual(host.images(oldReply!).map(image => image.label), [`Telegram photo from message 99 (quoted in event ${oldReply!.id})`]);
    assert.deepEqual(host.images(ownReply!), []);
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('Telegram quotes keep the selected excerpt and snapshot together across edits and chat-local message IDs', async () => {
  const store = new Store(':memory:');
  const date = Math.floor(Date.now() / 1000) - 20;
  const chat = { id: -100555, type: 'supergroup' };
  const original = { message_id: 5, chat, from: { id: 7, first_name: 'Lin' }, date, photo: [{ file_id: 'early' }], caption: 'early sky, then the sunrise' };
  const edited = { ...original, edit_date: date + 2, photo: [{ file_id: 'late' }], caption: 'noon clouds' };
  const reply = { message_id: 6, chat, from: { id: 8 }, date: date + 1, text: 'pretty', reply_to_message: original };
  const updates = [
    { update_id: 70, message: original },
    { update_id: 71, message: reply },
    { update_id: 72, edited_message: edited },
    { update_id: 73, message: { ...reply, message_id: 7, date: date + 3, reply_to_message: edited, quote: { text: 'noon', position: 0 } } },
    { update_id: 74, message: { ...reply, message_id: 8, quote: { text: 'the sunrise', position: 16, is_manual: true } } },
    { update_id: 75, message: { ...reply, message_id: 9, reply_to_message: { ...original, chat: { ...chat, id: -100888 } } } },
  ];
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, (async url => {
    const method = String(url).split('/').at(-1);
    return response(method === 'getMe' ? { id: 900 } : method === 'getWebhookInfo' ? { url: '' } : updates);
  }) as typeof fetch);
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start(); await h.run('tg_main__getUpdates');
    const conv = 'telegram:900:group:-100555';
    const byId = (id: number) => store.messageById(conv, id)!;
    const observed = (id: number) => observationText(store, [byId(id)], {}, 300, host.recordFormatters());
    assert.match(observed(6), /reply to message 5 \(Lin\(7\): \[image\] early sky, then the sunrise\)/);
    assert.doesNotMatch(observed(6), /noon/);
    assert.match(host.images(byId(6))[0]!.label, /from message 5 \(quoted in event /);
    assert.match(observed(7), /reply to #\w{8} \(Lin\(7\): .*\[image 0\] noon\)/);
    assert.match(observed(8), /\[image\] the sunrise\)/);
    assert.doesNotMatch(observed(8), /early sky|noon/);
    const projected = (id: number) => projectEventDisplay(byId(id), host.displayProjectors()).message?.parts.find(part => part.kind === 'reply')?.text;
    assert.equal(projected(8), 'the sunrise');
    assert.equal(projected(9), undefined);
    assert.doesNotMatch(observed(9), /early sky|noon/);
    assert.deepEqual(host.images(byId(9)), []);
    const outgoing = (key: string, params: Record<string, unknown>) => {
      const action = store.beginAction(key, 'tg_main__sendMessage', { chat_id: chat.id, text: key, reply_parameters: { message_id: 5, ...params } }, [], [], null, conv).action;
      store.finishAction(action.id, 'success', { message_id: 10 });
      return new ChatRecord(store, conv, {}, undefined, undefined, host.recordFormatters()).page(0, 30).text.split('\n').find(line => line.endsWith(key))!;
    };
    assert.match(outgoing('same chat', { quote: 'clouds' }), /\[image\] clouds\)/);
    assert.doesNotMatch(outgoing('other chat', { chat_id: -100888 }), /noon|#\w{8}|Lin/);
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('Telegram quoted pictures use their source and attachment, not the quoting event, for the observation budget', async () => {
  const { buildObservationMessage } = await import('../../../src/brain-observation.js');
  const { createTools } = await import('../../../src/tools.js');
  const { fauxProvider } = await import('@earendil-works/pi-ai');
  const store = new Store(':memory:');
  const date = Math.floor(Date.now() / 1000) - 15;
  const files: string[] = [];
  const updates = ['expired', 'renewed', 'renewed', 'renewed', 'new-version', 'another-chat', 'last'].map((file, i) => {
    const chat = { id: file === 'another-chat' ? 8 : 7, type: 'private' };
    const photo = [{ file_id: file, file_unique_id: file === 'new-version' ? 'replacement' : 'cloud' }];
    return { update_id: 80 + i, message: {
      chat, message_id: 10 + i, date: date + i, from: { id: chat.id }, text: 'pretty',
      reply_to_message: { message_id: file === 'last' ? 2 : 1, chat, from: { id: chat.id }, date, photo },
    } };
  });
  const host = new AppHost();
  const built = await makeTelegramInstance(store, host, (async (url, init) => {
    const value = String(url);
    if (value.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
    const method = value.split('/').at(-1);
    if (method === 'getFile') {
      const file = JSON.parse(String(init?.body)).file_id;
      files.push(file);
      return response(file === 'expired' ? {} : { file_id: file, file_path: 'photos/file_1.png' });
    }
    return response(method === 'getMe' ? { id: 900 } : method === 'getWebhookInfo' ? { url: '' } : updates);
  }) as typeof fetch);
  host.install([built.instance]);
  try {
    const h = bind(store, host); await host.start(); await h.run('tg_main__getUpdates');
    const cfg = config(); cfg.limits.maxImages = 4;
    const result = await buildObservationMessage({
      store, config: cfg, tools: createTools(cfg, store, () => h.thought, undefined, host), thought: h.thought,
      observation: store.claim(20)!, contextTokens: 64_000, signal: new AbortController().signal, model: fauxProvider().getModel(),
    });
    assert.deepEqual(files, ['expired', 'renewed', 'new-version', 'another-chat', 'last']);
    assert.equal(result.content.filter(part => part.type === 'image').length, 4);
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('Telegram social actions end a thought only on success, skip stale sends, and validate operation lists', async () => {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import('@earendil-works/pi-ai');
  const { PiBrain } = await import('../../../src/brain.js');
  const { createTools: createAllTools } = await import('../../../src/tools.js');
  const store = new Store(':memory:');
  try {
    assert.throws(() => makeTestAppInstance(defineApp({
      id: 'bad-stale',
      apiVersion: 3,
      traits: { multiInstance: true, account: { platform: 'example', required: true } },
      setup(ctx) {
        ctx.catalog({
          version: 'v1',
          actions: [{ name: 'sendMessage', inputSchema: { type: 'object' }, readOnly: false }],
          staleActions: ['unknownOp'],
          execute: async () => ({}),
        });
      },
    }), { instanceId: 'bad_adapter', account: { platform: 'example', accountId: '1' }, store }), /must list operations/i);
    assert.throws(() => makeTestAppInstance(defineApp({
      id: 'bad-ends',
      apiVersion: 3,
      traits: { multiInstance: true, account: { platform: 'example', required: true } },
      setup(ctx) {
        ctx.catalog({
          version: 'v1',
          actions: [{ name: 'sendMessage', inputSchema: { type: 'object' }, readOnly: false }],
          endsThoughtActions: ['unknownOp'],
          execute: async () => ({}),
        });
      },
    }), { instanceId: 'bad_adapter', account: { platform: 'example', accountId: '1' }, store }), /must list operations/i);

    let failNext: 'failed' | 'unknown' | false = false;
    let firstSendStarted!: () => void;
    const started = new Promise<void>(resolve => { firstSendStarted = resolve; });
    let releaseFirstSend!: () => void;
    const hold = new Promise<void>(resolve => { releaseFirstSend = resolve; });
    let sendCalls = 0;

    const host = new AppHost();
    const built = await makeTelegramInstance(store, host, (async (url, init) => {
      const op = String(url).split('/').at(-1);
      if (op === 'getMe') return response({ id: 900, username: 'qiuyue_bot' });
      if (op === 'getWebhookInfo') return response({ url: '' });
      if (op === 'sendMessage') {
        sendCalls++;
        const body = JSON.parse(String(init?.body));
        if (body.text === 'hold') { firstSendStarted(); await hold; }
        if (failNext === 'failed') {
          failNext = false;
          return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        if (failNext === 'unknown') {
          failNext = false;
          throw new Error('socket hang up');
        }
        return response({ message_id: 100 + sendCalls, chat: { id: 7, type: 'private' } });
      }
      return response({});
    }) as typeof fetch, { permissions: { allow: ['sendMessage', 'setMessageReaction'], deny: [] } });
    host.install([built.instance]);
    await host.start();

    const cfg = config();
    cfg.apps = { tg_main: { app: 'telegram', enabled: true, accountId: '900', tokenEnv: 'TG_TOKEN', tools: { allow: ['sendMessage', 'setMessageReaction'], deny: [] }, settings: tgSettings() } };
    const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
    let brain!: InstanceType<typeof PiBrain>;
    const tools = createAllTools(cfg, store, () => brain.thought, undefined, host);
    brain = new PiBrain(cfg, store, tools, { model: faux.getModel(), stream: (m, c, o) => models.streamSimple(m, c, { ...o, cacheRetention: 'none' }) });

    try {
      // 1. A successful Telegram sendMessage ends the thought in one model call (no extra follow-up turn).
      store.receive({ key: 'tg:1', kind: 'message', at: Date.now(), text: 'Hi', payload: { update_id: 1 }, source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:7', conversationType: 'private', actor: 'telegram:user:7', own: false, addressed: true, attention: 'normal' } });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('tg_main__sendMessage', { chat_id: 7, text: 'Hello!' })]),
        fauxAssistantMessage('Should not be called'),
      ]);
      await brain.run(store.claim(10)!);
      assert.equal(faux.state.callCount, 1);

      // 2. A failed or unknown Telegram sendMessage does NOT end the thought, so the model sees the outcome and decides again (ADR-0008).
      for (const mode of ['failed', 'unknown'] as const) {
        const beforeCalls: number = faux.state.callCount;
        failNext = mode;
        store.receive({ key: `tg:${mode}`, kind: 'message', at: Date.now() + 1, text: `Try ${mode}`, payload: { update_id: mode === 'failed' ? 2 : 3 }, source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:7', conversationType: 'private', actor: 'telegram:user:7', own: false, addressed: true, attention: 'normal' } });
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall('tg_main__sendMessage', { chat_id: 7, text: `Will ${mode}` })]),
          fauxAssistantMessage(`Observed ${mode} outcome`),
        ]);
        await brain.run(store.claim(10)!);
        assert.equal(faux.state.callCount, beforeCalls + 2);
      }

      // 3. While the first send runs, a newer addressed Telegram message marks the second send stale and skips it.
      store.receive({ key: 'tg:4', kind: 'message', at: Date.now() + 2, text: 'Wait', payload: { update_id: 4 }, source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:7', conversationType: 'private', actor: 'telegram:user:7', own: false, addressed: true, attention: 'normal' } });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall('tg_main__sendMessage', { chat_id: 7, text: 'hold' }),
          fauxToolCall('tg_main__sendMessage', { chat_id: 7, text: 'stale-second' }),
        ]),
        fauxAssistantMessage('Decided again after newer message'),
      ]);
      const running = brain.run(store.claim(10)!);
      await started;
      const newer = store.receive({ key: 'tg:5', kind: 'message', at: Date.now() + 3, text: 'Actually never mind', payload: { update_id: 5 }, source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:7', conversationType: 'private', actor: 'telegram:user:7', own: false, addressed: true, attention: 'normal' } })!;
      assert.equal(await brain.steer({ batchId: 'b:steer', events: [newer] }), true);
      releaseFirstSend();
      await running;
      assert.equal(store.actions().some(action => action.args.text === 'stale-second'), false);
    } finally {
      await host.stop(); built.cleanupDir();
    }
  } finally { store.close(); }
});

test('drawing:<uuid> resolves to a Telegram multipart upload and records gallery usage without counting text mentions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-tg-drawing-'));
  const store = new Store(':memory:');
  const library = new DrawingLibrary(store.db, dir);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const drawingId = `drawing:${crypto.randomUUID()}`;
  let uploadForm: FormData | undefined;
  let textBody: Record<string, unknown> | undefined;
  const host = new AppHost();
  const galleryInst = await createAppInstance({
    definition: createGalleryApp({ store, defaultDir: dir }),
    instanceId: 'gallery',
    settings: { dir },
    permissions: { allow: '*', deny: [] },
    directory: dir,
    dataDirectory: join(dir, 'gallery-data'),
    store,
    credential: () => undefined,
    host,
  });
  const tgBuilt = await makeTelegramInstance(store, host, (async (url, init) => {
    const op = String(url).split('/').at(-1);
    if (op === 'getMe') return response({ id: 900, username: 'qiuyue_bot' });
    if (op === 'getWebhookInfo') return response({ url: '' });
    if (op === 'sendPhoto') {
      uploadForm = init?.body as FormData;
      return response({ message_id: 77, chat: { id: -100123, type: 'supergroup' } });
    }
    if (op === 'sendMessage') {
      textBody = JSON.parse(String(init?.body));
      return response({ message_id: 78, chat: { id: -100123, type: 'supergroup' } });
    }
    return response({});
  }) as typeof fetch, { dataDir: dir });
  host.install([galleryInst, tgBuilt.instance]);
  try {
    await library.save(drawingId, png, 'png', { prompt: 'starry sky', model: 'test', createdAt: Date.now(), sources: [] });
    const h = bind(store, host);
    await host.start();
    const sent = await h.run('tg_main__sendPhoto', { chat_id: -100123, photo: drawingId, caption: 'Look!' });
    assert.equal(sent.outcome.status, 'success');
    // Persisted action keeps the compact permanent ID; outbound request carries multipart upload bytes.
    assert.equal(store.actionById(sent.outcome.id)!.args.photo, drawingId);
    assert.ok(uploadForm instanceof FormData);
    assert.equal(uploadForm.get('photo'), 'attach://upload_0');
    const uploaded = uploadForm.get('upload_0') as File;
    assert.equal(uploaded.name, `${drawingId.slice('drawing:'.length)}.png`);
    assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), png);
    // Mentioning the ID inside text leaves the text intact and does not count as sharing the picture.
    await h.run('tg_main__sendMessage', { chat_id: -100123, text: `I drew ${drawingId}` });
    assert.equal(textBody?.text, `I drew ${drawingId}`);
    const uses = library.detail(drawingId)!.uses;
    assert.equal(uses.length, 1);
    assert.equal(uses[0]!.kind, 'tg_main__sendPhoto');
  } finally { await host.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Telegram chat records format replies, media, reactions, echo dedup, and conversation names cleanly', async () => {
  const store = new Store(':memory:');
  const conv = 'telegram:900:group:-100555';
  const t = Date.parse('2026-10-28T13:00:00Z');
  try {
    const first = store.receive({
      key: 'tg:rec:1', kind: 'message', at: t, text: 'Look at the sky',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: conv, conversationType: 'group', conversationName: 'Stargazers', actor: 'telegram:user:7', actorName: 'Lin', messageId: '101', own: false, addressed: true, attention: 'normal' },
      payload: { update_id: 1, message: { message_id: 101, chat: { id: -100555, type: 'supergroup', title: 'Stargazers' }, from: { id: 7, first_name: 'Lin' }, photo: [{ file_id: 'f1' }], caption: 'Look at the sky' } },
    })!;
    const reply = store.beginAction('tg:reply', 'tg_main__sendMessage', { chat_id: -100555, text: 'So clear tonight!', reply_parameters: { message_id: 101 } }, [first.id], [], null, conv).action;
    store.finishAction(reply.id, 'success', { message_id: 102, chat: { id: -100555, type: 'supergroup' } });
    store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(t + 1000, reply.id);
    // Echo of own send with same message_id must be deduplicated in the record.
    store.receive({
      key: 'tg:rec:2', kind: 'message', at: t + 1000, text: 'So clear tonight!',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: conv, conversationType: 'group', conversationName: 'Stargazers', actor: 'telegram:user:900', actorName: 'Qiuyue', messageId: '102', own: true, addressed: false, attention: 'ambient' },
      payload: { update_id: 2, message: { message_id: 102, chat: { id: -100555, type: 'supergroup', title: 'Stargazers' }, from: { id: 900, first_name: 'Qiuyue' }, text: 'So clear tonight!' } },
    });
    // Reaction from another user folds onto message 102.
    store.receive({
      key: 'tg:rec:3', kind: 'notice:message_reaction', at: t + 2000, text: '[message_reaction]',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: conv, conversationType: 'group', conversationName: 'Stargazers', actor: 'telegram:user:7', actorName: 'Lin', own: false, addressed: false, attention: 'ambient' },
      payload: { update_id: 3, message_reaction: { message_id: 102, user: { id: 7, first_name: 'Lin' }, new_reaction: [{ type: 'emoji', emoji: '✨' }] } },
    });
    // Own reaction action folds onto message 101.
    const react = store.beginAction('tg:react', 'tg_main__setMessageReaction', { chat_id: -100555, message_id: 101, reaction: [{ type: 'emoji', emoji: '👍' }] }, [first.id], [], null, conv).action;
    store.finishAction(react.id, 'success', true);
    store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(t + 2500, react.id);

    const page = new ChatRecord(store, conv, {}, undefined, undefined, [telegramChatRecordFormatter], 'Asia/Shanghai').page(t, 50).text;
    assert.match(page, /^Chat record of group -100555 \(Stargazers\), from 2026-10-28T21:00:00\.000\+08:00:/);
    assert.match(page, /People: Lin=telegram:user:7; "me" is you/);
    assert.match(page, /Lin: \[image\] Look at the sky\n  ↳ me reacted 👍/);
    assert.match(page, /me: \[reply to #\w{8} \(Lin: \[image\] Look at the sky\)\] So clear tonight!\n  ↳ Lin reacted ✨/);
    assert.equal(page.match(/So clear tonight!/g)?.length, 1, 'echoed send is not repeated');
    assert.ok(!page.includes('tg_main__sendMessage'), 'concise me: caption instead of raw action JSON');

    const observed = observationText(store, [first], {}, 300, [telegramChatRecordFormatter]);
    assert.match(observed, /^Group -100555 \(Stargazers\): \[telegram:900:group:-100555\]/);
    assert.match(observed, /\[message_id 101\] Lin\(7\): \[image 0\] Look at the sky/);
  } finally { store.close(); }
});

test('Telegram conversation names in LifeReader and ephemeral events work without QQ assumptions', async t => {
  const { LifeReader } = await import('../../../src/webui/reader.js');
  const now = Date.parse('2026-11-26T10:40:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-tg-names-'));
  const dbPath = join(dir, 'life.sqlite');
  const store = new Store(dbPath);
  const host = new AppHost();
  const tgBuilt = await makeTelegramInstance(store, host, (async url => {
    const op = String(url).split('/').at(-1);
    if (op === 'getMe') return response({ id: 900, username: 'qiuyue_bot' });
    if (op === 'getWebhookInfo') return response({ url: '' });
    return response([]);
  }) as typeof fetch, { dataDir: dir, permissions: { allow: ['sendMessage'], deny: [] } });
  const customEphemeral = await createAppInstance({
    definition: defineApp({
      id: 'ext',
      apiVersion: 3,
      traits: { multiInstance: true, account: { platform: 'ext', required: true } },
      setup(ctx) {
        ctx.catalog({
          version: 'ext-1',
          actions: [{ name: 'send', readOnly: false, inputSchema: { type: 'object', properties: {} } }],
          execute: async () => ({ ok: true }),
        });
        ctx.onStart(() => {
          ctx.publish({ key: 'typing:1', kind: 'notice:typing', at: now - 5_000, text: 'typing', payload: {}, conversation: { type: 'channel', id: 'room1' }, conversationName: 'Lounge', actor: 'u1', actorName: 'Kai', attention: 'ambient', ephemeral: true });
          ctx.publish({ key: 'msg:1', kind: 'message', at: now - 4_000, text: 'hello room', payload: {}, conversation: { type: 'channel', id: 'room1' }, conversationName: 'Lounge', actor: 'u1', actorName: 'Kai', messageId: 'm-1', attention: 'normal' });
        });
      },
    }),
    instanceId: 'ext_main',
    account: { platform: 'ext', accountId: '1' },
    settings: {},
    directory: dir,
    dataDirectory: join(dir, 'ext_main'),
    store,
    credential: () => undefined,
    host,
  });
  host.install([tgBuilt.instance, customEphemeral]);
  try {
    await host.start();
    // Ephemeral presence event is excluded from ChatRecord without any platform-specific SQL kind check.
    const extRecord = new ChatRecord(store, 'ext:1:channel:room1').page(0, 20).text;
    assert.ok(extRecord.includes('hello room'));
    assert.ok(!extRecord.includes('notice:typing'));
    assert.equal(store.conversationName('ext:1:channel:room1'), 'Lounge');

    const tgConv = 'telegram:900:group:-100888';
    const msg = store.receive({
      key: 'tg:names:1', kind: 'message', at: now, text: 'anyone up?',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: tgConv, conversationType: 'group', conversationName: 'Night Owls', actor: 'telegram:user:7', actorName: 'Lin', messageId: '1', own: false, addressed: false, attention: 'normal' },
      payload: { update_id: 10 },
    }, true)!;
    store.writeMemory({ kind: 'habit', title: 'Stay concise', content: 'Keep late-night notes brief.', importance: 3, sources: [msg.id], scope: `conversation:${tgConv}` }, false);
    const reader = new LifeReader(dbPath);
    assert.equal(reader.development()[0]?.scopeName, 'Night Owls');
  } finally { await host.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Telegram guards uncached numeric targets, aliases, topics and cross-App dispatch before sending', async () => {
  const store = new Store(':memory:');
  const host = new AppHost();
  const sent: string[] = [];
  const chat = { id: -100123, type: 'supergroup', username: 'example_group' };
  const built = await makeTelegramInstance(store, host, async url => {
    const method = String(url).split('/').at(-1)!;
    if (method === 'getMe') return response({ id: 900, username: 'example_bot' });
    if (method === 'getWebhookInfo') return response({ url: '' });
    if (method === 'getChat') return response(chat);
    sent.push(method);
    return response({ message_id: 999, chat });
  });
  host.install([built.instance]);
  try {
    await host.start();
    const { run, runtime } = bind(store, host);
    const send = (chat_id: number | string, message_thread_id?: number) => ({
      chat_id, text: 'first send', ...(message_thread_id ? { message_thread_id } : {}),
    });
    for (const pattern of ['*', 'group', 'telegram:900:channel:*', 'telegram:900:group:-100123']) {
      runtime.config.policies = { conversations: { [pattern]: { mode: 'observe-only' } }, ignoredActors: [] };
      for (const target of [chat.id, '-100123', '@Example_Group']) {
        await assert.rejects(run('tg_main__sendMessage', send(target)), /observe-only/);
        assert.throws(() => host.prepareDispatch('tg_main', 'sendMessage', send(target), runtime), /observe-only/);
      }
    }
    runtime.config.policies = { conversations: { 'telegram:900:thread:-100123%2F9': { mode: 'observe-only' } }, ignoredActors: [] };
    for (const target of [chat.id, '@example_group']) {
      await assert.rejects(run('tg_main__sendMessage', send(target, 9)), /observe-only/);
    }
    assert.deepEqual(sent, []);
    assert.deepEqual(store.actions(), []);
    const blocked = await host.executeActionOperation('tg_main', 'sendMessage', send('@example_group', 9), runtime, new AbortController().signal);
    assert.equal(blocked.outcome.status, 'failed');
    assert.match(JSON.stringify(blocked.outcome.result), /observe-only/);
    assert.deepEqual(sent, []);
    await run('tg_main__getChat', { chat_id: '@example_group' });
    await assert.rejects(run('tg_main__sendMessage', send('@Example_Group', 9)), /observe-only/);
    runtime.config.policies.conversations = { '*': { mode: 'observe-only' }, 'telegram:900:group:-100123': { mode: 'normal' } };
    assert.equal((await run('tg_main__sendMessage', send('@Example_Group'))).outcome.status, 'success');
    runtime.config.policies.conversations = { 'telegram:901:group:*': { mode: 'observe-only' } };
    assert.equal((await run('tg_main__sendMessage', send(-200123))).outcome.status, 'success');
    assert.deepEqual(sent, ['sendMessage', 'sendMessage']);
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

test('Telegram getUpdates publishes a message and its callback and records only the update IDs', async () => {
  const store = new Store(':memory:');
  const host = new AppHost();
  const message = { date: Math.floor(Date.now() / 1000), chat: { id: -100123, type: 'supergroup' }, message_id: 12, from: { id: 88 }, text: 'Press the button' };
  const updates = [{ update_id: 55, message }, { update_id: 56, callback_query: { id: 'btn', from: { id: 77 }, message } }];
  const built = await makeTelegramInstance(store, host, async url => {
    const method = String(url).split('/').at(-1);
    return response(method === 'getMe' ? { id: 900, username: 'example_bot' } : method === 'getWebhookInfo' ? { url: '' } : updates);
  });
  host.install([built.instance]);
  try {
    await host.start();
    const { run } = bind(store, host);
    const receipt = await run('tg_main__getUpdates', { timeout: 0, offset: 55 });
    assert.deepEqual(store.actionById(receipt.outcome.id)?.result, [{ update_id: 55 }, { update_id: 56 }]);
    const events = store.claim(20)!.events;
    const callback = events.find(e => e.kind === 'notice:callback_query')!;
    assert.ok(events.some(e => e.kind === 'message'));
    assert.equal(callback.source?.messageId, '12');
  } finally { await host.stop(); store.close(); built.cleanupDir(); }
});

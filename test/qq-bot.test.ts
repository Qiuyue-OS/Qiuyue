import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  conversationRef,
  defineApp,
  parseConversationRef,
} from '../src/app-sdk.js';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppsRuntimeConfig } from '../src/app-manager.js';
import { validateAccountId } from '../src/app-manifest.js';
import { AppRegistry } from '../src/app-registry.js';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { ChatRecord } from '../src/record.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { packageApp } from '../packages/build.mjs';
import {
  DEFAULT_QQ_BOT_PROD_API_URL,
  DEFAULT_QQ_BOT_SANDBOX_API_URL,
  QQ_BOT_MANIFEST,
  QqBotGatewayClient,
  QqBotRestClient,
  QqBotTokenManager,
  QqBotWebhookServer,
  createQqBotApp,
  createQqBotChatRecordFormatter,
  deriveEd25519KeyPair,
  isSilkAudio,
  loadQqBotStaticCatalog,
  resolveQqBotApiBaseUrl,
  safeQqBotAttachmentUrl,
  signWebhookValidation,
  verifyWebhookSignature,
} from '../packages/qq-bot/index.js';
import { deferCleanup } from './cleanup.js';
import { caption, checkReopenedDelivery, drawForDelivery } from './forget-media.js';
import { createGalleryRegistration } from '../src/apps/gallery/index.js';
import { config as makeBaseConfig } from './helpers.js';

const APP_ID = '102030405';
const APP_SECRET = 'my_qq_bot_secret_key';

function makeTempDir(t: TestContext, prefix = 'qiuyue-qqbot-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeQqBotRegistration(deps?: Parameters<typeof createQqBotApp>[0]) {
  const def = createQqBotApp(deps);
  return {
    id: def.id,
    origin: 'external' as const,
    directory: join(process.cwd(), 'packages/qq-bot'),
    manifest: QQ_BOT_MANIFEST,
    catalog: loadQqBotStaticCatalog(),
    definition: def,
  };
}

function makeMediaHelperRegistration() {
  const manifest = {
    id: 'test-media-helper',
    apiVersion: 3 as const,
    name: 'Test Media Helper',
    category: 'utility' as const,
    traits: { multiInstance: false, reload: 'hot' as const, essential: false },
  };
  const def = defineApp({
    ...manifest,
    setup(ctx) {
      ctx.resolveMedia(ref => {
        if (ref === 'drawing:abc-123') {
          return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), mimeType: 'image/png', filename: 'art.png' };
        }
        if (ref === 'drawing:jpeg-1') {
          // Valid JPEG magic header whose base64 starts with "/9j/"
          return { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), mimeType: 'image/jpeg', filename: 'photo.jpg' };
        }
        if (ref === 'voice:silk-1') {
          return { data: Buffer.from('#!SILK_V3_VOICE_PAYLOAD'), mimeType: 'audio/silk', filename: 'clip.silk' };
        }
        if (ref === 'voice:mp3-1') {
          return { data: Buffer.from('ID3_MP3_BYTES'), mimeType: 'audio/mpeg', filename: 'clip.mp3' };
        }
        return undefined;
      });
      ctx.tool({
        name: 'invoke_cap',
        description: 'Invoke a peer capability for testing.',
        readOnly: false,
        parameters: {
          type: 'object',
          properties: {
            instanceId: { type: 'string' },
            capability: { type: 'string' },
            args: { type: 'object' },
          },
          required: ['instanceId', 'capability', 'args'],
        },
        async execute(args: { instanceId: string; capability: string; args: Record<string, unknown> }, call) {
          return call.apps.invokeCapability!(args.instanceId, args.capability, args.args);
        },
      });
    },
  });
  return {
    id: def.id,
    origin: 'builtin' as const,
    manifest,
    definition: def,
  };
}

function bindTools(store: Store, host: AppHost) {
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
    const res = await tool.execute('call-1', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { run, tools, thought, runtime };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

async function waitForMessage(store: Store, conversation: string, messageId: string) {
  const find = () => store.messageById(conversation, messageId);
  await waitUntil(() => find() !== undefined);
  return find()!;
}

function signRequest(secret: string, timestamp: string, body: Buffer): string {
  const { privateKey } = deriveEd25519KeyPair(secret);
  return cryptoSign(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), body]), privateKey).toString('hex');
}

interface RecordedReq {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyBuffer: Buffer;
}

async function createMockQqBotServer(t: TestContext, opts?: { secret?: string; closeCodeOnIdentify?: number }) {
  const secret = opts?.secret ?? APP_SECRET;
  const requests: RecordedReq[] = [];
  const wsFrames: any[] = [];
  const sockets = new Set<WsSocket>();
  let tokenCount = 0;
  let msgCounter = 1;
  let forceNextStatus: number | null = null;
  let forceNextDrop = false;
  const closeCodeOnIdentify = opts?.closeCodeOnIdentify ?? 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const bodyBuffer = Buffer.concat(chunks);
    const bodyText = bodyBuffer.toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rec: RecordedReq = { method: req.method ?? 'GET', path: url.pathname + url.search, headers: req.headers, bodyText, bodyBuffer };
    requests.push(rec);

    if (url.pathname === '/app/getAppAccessToken') {
      const parsed = JSON.parse(bodyText || '{}');
      if (parsed.clientSecret !== secret) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 4001, message: 'invalid clientSecret' }));
        return;
      }
      tokenCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: `tok_${tokenCount}`, expires_in: 7200 }));
      return;
    }

    if (forceNextDrop) {
      forceNextDrop = false;
      req.socket.destroy();
      return;
    }
    if (forceNextStatus !== null) {
      const status = forceNextStatus;
      forceNextStatus = null;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: status * 100, message: `forced HTTP ${status}` }));
      return;
    }

    if (url.pathname === '/users/@me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'bot_guild_uid', username: 'QiuyueBot', bot: true }));
      return;
    }

    if (url.pathname === '/gateway') {
      const addr = server.address() as { port: number };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ url: `ws://127.0.0.1:${addr.port}/ws` }));
      return;
    }

    if (url.pathname === '/cdn/pic.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return;
    }

    if (/^\/v2\/(groups|users)\/[^/]+\/files$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ file_uuid: `uuid_${msgCounter}`, file_info: `file_info_${msgCounter++}`, ttl: 3600 }));
      return;
    }

    if (/^\/(v2\/(groups|users)\/[^/]+\/messages|channels\/[^/]+\/messages|dms\/[^/]+\/messages)$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `sent_${msgCounter++}`, timestamp: new Date().toISOString() }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', ws => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    // Leave room for the bulk message test's SQLite writes on busy runners.
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 5000 } }));
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw));
      wsFrames.push(frame);
      if (frame.op === 2) {
        if (closeCodeOnIdentify) {
          ws.close(closeCodeOnIdentify, 'fatal');
          return;
        }
        ws.send(JSON.stringify({
          op: 0,
          s: 1,
          t: 'READY',
          d: { version: 1, session_id: 'sess-qq-1', user: { id: 'bot_guild_uid', username: 'QiuyueBot', bot: true } },
        }));
      } else if (frame.op === 1) {
        ws.send(JSON.stringify({ op: 11 }));
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  deferCleanup(t, async () => {
    for (const ws of sockets) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  return {
    baseUrl,
    tokenUrl: `${baseUrl}/app/getAppAccessToken`,
    requests,
    wsFrames,
    setForceStatus(status: number) { forceNextStatus = status; },
    setForceDrop() { forceNextDrop = true; },
    dispatch(eventName: string, data: unknown, s = 2, id = `evt_${s}`) {
      const recipients = [...sockets].filter(ws => ws.readyState === ws.OPEN);
      assert.ok(recipients.length, `No connected QQ Bot client for ${eventName}`);
      for (const ws of recipients) {
        ws.send(JSON.stringify({ op: 0, s, t: eventName, d: data, id }));
      }
    },
  };
}

test('QQ Bot manifest, catalog.json, accountIdPattern, URLs, and Ed25519 crypto helpers validate cleanly', async t => {
  const dir = makeTempDir(t, 'qiuyue-qqbot-pkg-');
  const outDir = join(dir, 'apps', 'qq-bot');
  await packageApp('qq-bot', outDir);
  assert.ok(existsSync(join(outDir, 'index.mjs')));
  assert.ok(existsSync(join(outDir, 'app.json')));
  assert.ok(existsSync(join(outDir, 'catalog.json')));

  const registry = new AppRegistry({ appsDirectory: join(dir, 'apps') });
  assert.deepEqual(registry.diagnostics(), []);
  const entry = registry.get('qq-bot')!;
  assert.equal(entry.manifest.category, 'chat');
  assert.equal(entry.traits.account?.platform, 'qqbot');
  assert.equal(entry.traits.account?.defaultTokenEnv, 'QQ_BOT_SECRET');
  assert.ok(entry.catalog && entry.catalog.actions.length >= 50);

  const accountTrait = QQ_BOT_MANIFEST.traits!.account!;
  assert.equal(validateAccountId('102030405', accountTrait), '102030405');
  assert.throws(() => validateAccountId('1234', accountTrait), /does not match/);
  assert.throws(() => validateAccountId('not_numeric', accountTrait), /does not match/);

  assert.equal(resolveQqBotApiBaseUrl('', false), DEFAULT_QQ_BOT_PROD_API_URL);
  assert.equal(resolveQqBotApiBaseUrl('', true), DEFAULT_QQ_BOT_SANDBOX_API_URL);
  assert.equal(resolveQqBotApiBaseUrl('https://proxy.example.com/qq/', true), 'https://proxy.example.com/qq');

  for (const secret of ['short', APP_SECRET, 'a_very_long_secret_exceeding_thirty_two_bytes_123456']) {
    const sig13 = signWebhookValidation(secret, '1725442341', 'plain_tok_xyz');
    assert.match(sig13, /^[0-9a-f]{128}$/);
    const body = Buffer.from(JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { id: 'm1' } }));
    const sig0 = signRequest(secret, '1725442341', body);
    assert.equal(verifyWebhookSignature(secret, '1725442341', body, sig0), true);
    assert.equal(verifyWebhookSignature(secret, '1725442342', body, sig0), false);
    assert.equal(verifyWebhookSignature('wrong_secret', '1725442341', body, sig0), false);
  }

  assert.equal(isSilkAudio(Buffer.from('#!SILK_V3abcdef')), true);
  assert.equal(isSilkAudio(Buffer.from('\x02#!SILK_V3abcdef')), true);
  assert.equal(isSilkAudio(Buffer.from('ID3not-silk')), false);
});

test('QqBotTokenManager exchanges OAuth2 token, caches, refreshes before expiry, and supports static mode', async () => {
  let clock = 1_000_000;
  let calls = 0;
  const fetcher: typeof fetch = async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body ?? '{}'));
    assert.equal(body.appId, APP_ID);
    assert.equal(body.clientSecret, APP_SECRET);
    return new Response(JSON.stringify({ access_token: `token_${calls}`, expires_in: 120 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const manager = new QqBotTokenManager({
    appId: APP_ID,
    secret: APP_SECRET,
    fetcher,
    now: () => clock,
    refreshBufferMs: 30_000,
  });

  assert.equal(await manager.authorizationHeader(), 'QQBot token_1');
  clock += 50_000;
  assert.equal(await manager.authorizationHeader(), 'QQBot token_1');
  assert.equal(calls, 1);

  clock += 50_000;
  assert.equal(await manager.authorizationHeader(), 'QQBot token_2');
  assert.equal(calls, 2);

  const staticMgr = new QqBotTokenManager({ appId: APP_ID, secret: 'static_tok', authMode: 'static' });
  assert.equal(await staticMgr.authorizationHeader(), 'QQBot static_tok');
});

test('QQ Bot WebSocket mode connects, receives Group/C2C/Guild events, auto-backfills passive msg_id with monotonic msg_seq, and handles rich media, voice, display, records, and ADR-0008 errors', async t => {
  const dir = makeTempDir(t, 'qiuyue-qqbot-ws-');
  const mock = await createMockQqBotServer(t);
  let clock = 1_760_000_000_000;

  const store = new Store(join(dir, 'life.sqlite'));
  deferCleanup(t, () => store.close());

  const registry = new AppRegistry({
    appsDirectory: join(dir, 'apps'),
    builtins: [
      makeQqBotRegistration({ now: () => clock, connectTimeoutMs: 5000 }),
      makeMediaHelperRegistration(),
    ],
  });
  const host = new AppHost();
  const runtimeCfg: AppsRuntimeConfig = {
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    appReloadTimeoutMs: 5000,
    apps: {
      'test-media-helper': { app: 'test-media-helper', enabled: true, settings: {}, tools: { allow: '*', deny: [] } },
      qqbot_main: {
        app: 'qq-bot',
        enabled: true,
        accountId: APP_ID,
        tokenEnv: 'QQ_BOT_SECRET',
        settings: {
          receive: 'websocket',
          apiBaseUrl: mock.baseUrl,
          tokenUrl: mock.tokenUrl,
          allowProactive: false,
          passiveWindowMs: 60_000,
          nonSilkVoiceFallback: 'file',
        },
        tools: { allow: '*', deny: [] },
      },
    },
  };
  const manager = new AppManager({
    config: runtimeCfg,
    registry,
    host,
    store,
    credential: name => (name === 'QQ_BOT_SECRET' ? APP_SECRET : undefined),
  });
  deferCleanup(t, () => manager.stop());
  await manager.start();

  // 1. Inbound Group @ message with attachment + C2C message + Guild channel message
  mock.dispatch('GROUP_AT_MESSAGE_CREATE', {
    id: 'grp_msg_1',
    group_openid: 'GRP_OPENID_1',
    content: 'hi bot!',
    timestamp: new Date(clock).toISOString(),
    author: { member_openid: 'USER_GRP_1' },
    attachments: [{ content_type: 'image/png', filename: 'pic.png', url: `${mock.baseUrl}/cdn/pic.png` }],
  }, 2);
  mock.dispatch('C2C_MESSAGE_CREATE', {
    id: 'c2c_msg_1',
    content: 'private hello',
    timestamp: new Date(clock + 1000).toISOString(),
    author: { user_openid: 'USER_C2C_1' },
  }, 3);
  mock.dispatch('AT_MESSAGE_CREATE', {
    id: 'guild_msg_1',
    guild_id: 'G_100',
    channel_id: 'CH_200',
    content: '<@!bot_guild_uid> guild ping',
    timestamp: new Date(clock + 2000).toISOString(),
    author: { id: 'GUILD_USER_1', username: 'Alice' },
  }, 4);

  await waitUntil(() => (store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n === 3);
  const events = (store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[]).map(r => store.event(r.id)!);
  assert.equal(events[0]!.source?.conversation, `qqbot:${APP_ID}:group:GRP_OPENID_1`);
  assert.equal(events[0]!.source?.addressed, true);
  assert.equal(events[1]!.source?.conversation, `qqbot:${APP_ID}:private:USER_C2C_1`);
  assert.equal(events[2]!.source?.conversation, `qqbot:${APP_ID}:channel:CH_200`);

  // Inbound image hook fetches attachment bytes safely
  const imgs = host.images(events[0]!);
  assert.equal(imgs.length, 1);
  const loadedImg = await imgs[0]!.load();
  assert.equal(loadedImg?.mimeType, 'image/png');

  // Display projector & ChatRecordFormatter with timezone
  const projected = projectEventDisplay(events[0]!, host.displayProjectors());
  assert.ok(projected.message?.parts.some(p => p.kind === 'image'));
  const record = new ChatRecord(
    store,
    events[0]!.source!.conversation!,
    {},
    undefined,
    undefined,
    host.recordFormatters(),
    'Asia/Tokyo',
  );
  const page = record.page(0, 10);
  assert.ok(page.text.includes('hi bot!'));
  assert.match(page.text, /\+09:00/);

  // 2. Passive reply auto-backfill + incrementing msg_seq (1, 2)
  const { run } = bindTools(store, host);
  await run('qqbot_main__sendGroupMessage', { group_openid: 'GRP_OPENID_1', content: 'first reply' });
  await run('qqbot_main__sendGroupMessage', { group_openid: 'GRP_OPENID_1', content: 'second reply' });

  const recordedSends = store.actions().filter(action => action.kind === 'qqbot_main__sendGroupMessage');
  assert.equal(recordedSends.length, 2);
  assert.ok(recordedSends.every(action => action.chatAction === true));

  const grpSends = mock.requests.filter(r => r.path === '/v2/groups/GRP_OPENID_1/messages');
  assert.equal(grpSends.length, 2);
  const body1 = JSON.parse(grpSends[0]!.bodyText);
  const body2 = JSON.parse(grpSends[1]!.bodyText);
  assert.equal(body1.msg_id, 'grp_msg_1');
  assert.equal(body1.msg_seq, 1);
  assert.equal(body1.msg_type, 0);
  assert.equal(body2.msg_id, 'grp_msg_1');
  assert.equal(body2.msg_seq, 2);

  // 3. Local drawing media upload (file_data base64 -> file_info -> msg_type=7)
  const mediaRes = await run('qqbot_main__sendGroupMessage', { group_openid: 'GRP_OPENID_1', media_ref: 'drawing:abc-123' });
  assert.equal(mediaRes.outcome.status, 'success', `media_ref send failed: ${JSON.stringify(mediaRes)}`);
  const uploadReq = mock.requests.find(r => r.path === '/v2/groups/GRP_OPENID_1/files');
  assert.ok(uploadReq);
  const uploadJson = JSON.parse(uploadReq.bodyText);
  assert.equal(uploadJson.file_type, 1);
  assert.equal(uploadJson.srv_send_msg, false);
  assert.equal(uploadJson.file_data, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'));
  const mediaSend = JSON.parse(mock.requests.filter(r => r.path === '/v2/groups/GRP_OPENID_1/messages')[2]!.bodyText);
  assert.equal(mediaSend.msg_type, 7);
  assert.equal(mediaSend.msg_seq, 3);
  assert.ok(mediaSend.media?.file_info);

  // 4. Guild multipart image upload
  await run('qqbot_main__sendChannelMessage', { channel_id: 'CH_200', content: 'art!', file_image: 'drawing:abc-123' });
  const chReq = mock.requests.find(r => r.path === '/channels/CH_200/messages');
  assert.ok(chReq);
  assert.match(String(chReq.headers['content-type'] ?? ''), /multipart\/form-data/);

  // 5. Cross-app messaging.sendVoice via AppHost capability pipeline: SILK -> file_type=3; non-SILK MP3 -> file_type=4 fallback
  const providers = host.listCapabilityProviders('messaging.sendVoice');
  assert.equal(providers.length, 1);
  assert.equal(providers[0]!.instanceId, 'qqbot_main');

  const silkRes = await run('invoke_cap', {
    instanceId: 'qqbot_main',
    capability: 'messaging.sendVoice',
    args: { conversation: `qqbot:${APP_ID}:private:USER_C2C_1`, mediaRef: 'voice:silk-1' },
  });
  assert.equal(silkRes.outcome.status, 'success');

  const mp3Res = await run('invoke_cap', {
    instanceId: 'qqbot_main',
    capability: 'messaging.sendVoice',
    args: { conversation: `qqbot:${APP_ID}:private:USER_C2C_1`, mediaRef: 'voice:mp3-1' },
  });
  assert.equal(mp3Res.outcome.status, 'success');
  assert.equal(store.actionById(mp3Res.outcome.id)?.chatAction, true);

  const c2cUploads = mock.requests.filter(r => r.path === '/v2/users/USER_C2C_1/files').map(r => JSON.parse(r.bodyText));
  assert.equal(c2cUploads[0].file_type, 3);
  assert.equal(c2cUploads[1].file_type, 4);

  // 6. allowProactive=false blocks after passiveWindowMs expires (definite failed / not dispatched), while C2C is_wakeup=true still succeeds
  clock += 120_000;
  const blocked = await run('qqbot_main__sendGroupMessage', { group_openid: 'GRP_OPENID_1', content: 'late' });
  assert.equal(blocked.outcome.status, 'failed');
  assert.match(JSON.stringify(blocked.outcome.result), /allowProactive=false/);

  const wakeup = await run('qqbot_main__sendC2CMessage', { openid: 'USER_C2C_1', content: 'wakeup', is_wakeup: true });
  assert.equal(wakeup.outcome.status, 'success');

  // 7. ADR-0008 error classification: HTTP 400 -> definite failed; HTTP 500 & transport drop -> unknown
  mock.setForceStatus(400);
  const res400 = await run('qqbot_main__sendC2CMessage', { openid: 'USER_C2C_1', content: 'bad', is_wakeup: true });
  assert.equal(res400.outcome.status, 'failed');

  mock.setForceStatus(500);
  const res500 = await run('qqbot_main__sendC2CMessage', { openid: 'USER_C2C_1', content: 'err500', is_wakeup: true });
  assert.equal(res500.outcome.status, 'unknown');

  mock.setForceDrop();
  const resDrop = await run('qqbot_main__sendC2CMessage', { openid: 'USER_C2C_1', content: 'drop', is_wakeup: true });
  assert.equal(resDrop.outcome.status, 'unknown');

  // Action display projection works
  const actProj = projectActionDisplay({
    id: 'a:1',
    key: 'k',
    fingerprint: 'f',
    kind: 'qqbot_main__sendGroupMessage',
    args: { group_openid: 'GRP_OPENID_1', content: 'hello' },
    sources: [],
    status: 'success',
    result: { id: 'sent_1' },
    createdAt: clock,
    conversation: `qqbot:${APP_ID}:group:GRP_OPENID_1`,
  }, host.displayProjectors());
  assert.equal(actProj.message?.parts[0]?.text, 'hello');
});

test('QQ Bot Webhook mode validates Ed25519 challenge (OpCode 13), rejects forged callbacks (401), dispatches signed events (OpCode 0 -> OpCode 12 ACK), and runs shell-free silkEncoder', async t => {
  const dir = makeTempDir(t, 'qiuyue-qqbot-webhook-');
  const mock = await createMockQqBotServer(t);
  const store = new Store(join(dir, 'life.sqlite'));
  deferCleanup(t, () => store.close());

  const nowSec = Math.floor(Date.now() / 1000);
  const registry = new AppRegistry({
    appsDirectory: join(dir, 'apps'),
    builtins: [
      makeQqBotRegistration({ now: () => nowSec * 1000 }),
      makeMediaHelperRegistration(),
    ],
  });
  const host = new AppHost();

  const encoderScript = "import('node:fs').then(fs => fs.writeFileSync(process.argv[2], Buffer.concat([Buffer.from('#!SILK_V3'), fs.readFileSync(process.argv[1])])))";
  const manager = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        'test-media-helper': { app: 'test-media-helper', enabled: true, settings: {}, tools: { allow: '*', deny: [] } },
        qqbot_hook: {
          app: 'qq-bot',
          enabled: true,
          accountId: APP_ID,
          tokenEnv: 'QQ_BOT_SECRET',
          settings: {
            receive: 'webhook',
            webhookHost: '127.0.0.1',
            webhookPort: 0,
            webhookPath: '/qq-callback',
            apiBaseUrl: mock.baseUrl,
            tokenUrl: mock.tokenUrl,
            silkEncoder: [process.execPath, '-e', encoderScript, '{input}', '{output}'],
          },
          tools: { allow: '*', deny: [] },
        },
      },
    },
    registry,
    host,
    store,
    credential: name => (name === 'QQ_BOT_SECRET' ? APP_SECRET : undefined),
  });
  deferCleanup(t, () => manager.stop());
  await manager.start();

  const status = (await host.manage('qqbot_hook', 'status', {}, true)) as {
    webhook: { host: string; port: number; path: string };
  };
  assert.ok(status.webhook && status.webhook.port > 0);
  const webhookUrl = `http://${status.webhook.host}:${status.webhook.port}${status.webhook.path}`;

  // 1. OpCode 13 URL validation
  const challengeRes = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 13, d: { plain_token: 'abc_token', event_ts: String(nowSec) } }),
  });
  assert.equal(challengeRes.status, 200);
  const challengeJson = (await challengeRes.json()) as { plain_token: string; signature: string };
  assert.equal(challengeJson.plain_token, 'abc_token');
  assert.equal(challengeJson.signature, signWebhookValidation(APP_SECRET, String(nowSec), 'abc_token'));

  // 2. Reject missing/invalid/stale signatures and wrong paths
  const eventBody = Buffer.from(JSON.stringify({
    op: 0,
    s: 7,
    id: 'wh_evt_1',
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'wh_msg_1', content: 'from webhook', timestamp: new Date().toISOString(), author: { user_openid: 'WH_USER_1' } },
  }));

  assert.equal((await fetch(webhookUrl, { method: 'POST', body: eventBody })).status, 401);
  assert.equal((await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'x-signature-timestamp': String(nowSec), 'x-signature-ed25519': '0'.repeat(128) },
    body: eventBody,
  })).status, 401);
  assert.equal((await fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'x-signature-timestamp': String(nowSec - 9999),
      'x-signature-ed25519': signRequest(APP_SECRET, String(nowSec - 9999), eventBody),
    },
    body: eventBody,
  })).status, 401);
  assert.equal((await fetch(`http://${status.webhook.host}:${status.webhook.port}/wrong`, { method: 'POST', body: eventBody })).status, 404);

  // 3. Valid signed OpCode 0 callback -> 200 { op: 12, d: 0 } and persisted event
  const validSig = signRequest(APP_SECRET, String(nowSec), eventBody);
  const okRes = await fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-timestamp': String(nowSec),
      'x-signature-ed25519': validSig,
    },
    body: eventBody,
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { op: 12, d: 0 });
  await waitUntil(() => (store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n === 1);

  // 3b. Webhook mode learned botGuildUserId via GET /users/@me and strips leading <@!bot_guild_uid> in summary, display, and record
  const guildWebhookBody = Buffer.from(JSON.stringify({
    op: 0,
    s: 8,
    id: 'wh_evt_2',
    t: 'AT_MESSAGE_CREATE',
    d: {
      id: 'wh_gmsg_1',
      guild_id: 'G_WH',
      channel_id: 'CH_WH',
      content: '<@!bot_guild_uid> ping via webhook',
      timestamp: new Date().toISOString(),
      author: { id: 'U_WH', username: 'Eve' },
    },
  }));
  const guildWebhookRes = await fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-timestamp': String(nowSec),
      'x-signature-ed25519': signRequest(APP_SECRET, String(nowSec), guildWebhookBody),
    },
    body: guildWebhookBody,
  });
  assert.equal(guildWebhookRes.status, 200);
  await waitUntil(() => (store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n === 2);
  const whGuildEv = (store.db.prepare('SELECT id FROM events ORDER BY rowid DESC LIMIT 1').all() as { id: string }[]).map(r => store.event(r.id)!)[0]!;
  assert.equal(whGuildEv.text, 'ping via webhook');
  assert.equal(projectEventDisplay(whGuildEv, host.displayProjectors()).message?.parts[0]?.text, 'ping via webhook');

  // 4. Shell-free silkEncoder converts non-SILK audio into file_type=3 SILK upload
  const { run } = bindTools(store, host);
  const res = await run('invoke_cap', {
    instanceId: 'qqbot_hook',
    capability: 'messaging.sendVoice',
    args: { conversation: `qqbot:${APP_ID}:private:WH_USER_1`, mediaRef: 'voice:mp3-1' },
  });
  assert.equal(res.outcome.status, 'success');

  const upload = mock.requests.find(r => r.path === '/v2/users/WH_USER_1/files');
  assert.ok(upload);
  const uploadPayload = JSON.parse(upload.bodyText);
  assert.equal(uploadPayload.file_type, 3);
  assert.equal(isSilkAudio(Buffer.from(uploadPayload.file_data, 'base64')), true);
});

test('QQ Bot security & protocol regression suite: media path restriction, JPEG base64, Op13 oracle defense, route/policy alignment, forgotten reads, receipts, permissions, auth modes, passive seq, allowlists, events, and attachment indexing', async t => {
  const dir = makeTempDir(t, 'qiuyue-qqbot-sec-');
  const store = new Store(join(dir, 'life.sqlite'));
  deferCleanup(t, () => store.close());

  // --- L1 & L3: catalog fields & canonical Guild DM conversationRef ---
  const staticCatalog = loadQqBotStaticCatalog();
  const sendGroupAction = staticCatalog.actions.find(a => a.name === 'sendGroupMessage')!;
  const uploadGroupAction = staticCatalog.actions.find(a => a.name === 'uploadGroupMedia')!;
  assert.ok((sendGroupAction.inputSchema.properties as Record<string, unknown>).embed);
  assert.ok((uploadGroupAction.inputSchema.properties as Record<string, unknown>).file_name);

  const dmRef = conversationRef({ platform: 'qqbot', accountId: APP_ID }, 'private', 'dms:G_DM_1');
  assert.equal(dmRef, `qqbot:${APP_ID}:private:dms%3AG_DM_1`);
  assert.deepEqual(parseConversationRef(dmRef), { platform: 'qqbot', accountId: APP_ID, type: 'private', id: 'dms:G_DM_1' });

  // --- M9: multimedia.nt.qq.com.cn allowlist ---
  assert.equal(safeQqBotAttachmentUrl('multimedia.nt.qq.com.cn/download?a=1'), 'https://multimedia.nt.qq.com.cn/download?a=1');
  assert.equal(safeQqBotAttachmentUrl('https://multimedia.nt.qq.com.cn/file.png'), 'https://multimedia.nt.qq.com.cn/file.png');
  assert.equal(safeQqBotAttachmentUrl('https://evil.example.com/file.png'), undefined);

  // --- M10 & M1 & R2-07: legacy Bot auth mode, no 401 retry on fixed credentials, secret redaction in REST & OAuth error receipts ---
  const oauthRedactionMgr = new QqBotTokenManager({
    appId: APP_ID,
    secret: 'oauth_secret_xyz',
    authMode: 'oauth2',
    fetcher: async () => new Response(JSON.stringify({
      code: 'ERR_oauth_secret_xyz',
      message: 'Bad oauth_secret_xyz',
    }), { status: 400, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(
    () => oauthRedactionMgr.getAccessToken(),
    (err: any) => {
      const serialized = JSON.stringify(err.response);
      assert.ok(!serialized.includes('oauth_secret_xyz'), 'OAuth error code and message must both redact secret');
      return true;
    },
  );

  const botAuthMgr = new QqBotTokenManager({ appId: APP_ID, secret: 'legacy_secret_99', authMode: 'bot' });
  assert.equal(botAuthMgr.supportsRefresh, false);
  assert.equal(await botAuthMgr.authorizationHeader(), `Bot ${APP_ID}.legacy_secret_99`);

  let fixed401Calls = 0;
  const fixedClient = new QqBotRestClient({
    apiBaseUrl: 'https://api.sgroup.qq.com',
    tokenManager: botAuthMgr,
    fetcher: async (_url, init) => {
      fixed401Calls++;
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      return new Response(JSON.stringify({
        code: 11200,
        message: `Rejected header ${auth} with secret legacy_secret_99`,
        echoedAuthorization: auth,
      }), { status: 401, headers: { 'content-type': 'application/json' } });
    },
  });
  await assert.rejects(
    () => fixedClient.call('getMe', {}),
    (err: any) => {
      assert.equal(err.outcome, 'failed');
      const serialized = JSON.stringify(err.response);
      assert.ok(!serialized.includes('legacy_secret_99'), 'secret must be redacted from error receipt');
      assert.ok(!serialized.includes('echoedAuthorization'), 'raw unknown error fields must not be persisted');
      return true;
    },
  );
  assert.equal(fixed401Calls, 1, 'fixed credentials must not retry HTTP 401');

  // --- H6: missing message id / upload receipt on 2xx becomes ADR-0008 unknown ---
  const oauthMgr = new QqBotTokenManager({ appId: APP_ID, secret: APP_SECRET, authMode: 'static' });
  for (const [label, responseFactory] of [
    ['200 HTML', () => new Response('<html>proxy ok</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['202 empty JSON', () => new Response(JSON.stringify({ status: 'queued' }), { status: 202, headers: { 'content-type': 'application/json' } })],
    ['204 no body', () => new Response(null, { status: 204 })],
  ] as const) {
    const client = new QqBotRestClient({
      apiBaseUrl: 'https://api.sgroup.qq.com',
      tokenManager: oauthMgr,
      fetcher: async () => responseFactory(),
    });
    await assert.rejects(
      () => client.call('sendC2CMessage', { openid: 'U1', content: 'hi' }),
      (err: any) => err.outcome === 'unknown',
      `sendC2CMessage with ${label} must preserve unknown outcome`,
    );
  }
  const missingFileInfoClient = new QqBotRestClient({
    apiBaseUrl: 'https://api.sgroup.qq.com',
    tokenManager: oauthMgr,
    fetcher: async () => new Response(JSON.stringify({ file_uuid: 'u1' }), { status: 200 }),
  });
  await assert.rejects(
    () => missingFileInfoClient.call('uploadGroupMedia', { group_openid: 'G1', file_type: 1, file_data: Buffer.from('abc').toString('base64') }),
    (err: any) => err.outcome === 'unknown',
    'uploadGroupMedia without file_info must preserve unknown outcome',
  );

  // --- M1: silkEncoder error must not leak argv or raw stderr ---
  const leakEncoderClient = new QqBotRestClient({
    apiBaseUrl: 'https://api.sgroup.qq.com',
    tokenManager: oauthMgr,
    silkEncoder: [process.execPath, '-e', 'console.error("LEAK_STDERR_TOKEN"); process.exit(7)', '--secret-flag=TOP_SECRET_ARG', '{input}', '{output}'],
    nonSilkVoiceFallback: 'error',
  });
  await assert.rejects(
    () => leakEncoderClient.prepareVoiceUpload('data:audio/mpeg;base64,SUQz'),
    (err: any) => {
      assert.ok(!String(err.message).includes('TOP_SECRET_ARG'), 'argv must not leak in error');
      assert.ok(!String(err.message).includes('LEAK_STDERR_TOKEN'), 'stderr must not leak in error');
      return true;
    },
  );

  // --- H2 & M2: Webhook Op 13 rejects JSON forgery payloads, supports requireSignedValidation, and fails with 500 on dispatch throw ---
  const nowSec = 1_760_000_000;
  let shouldThrowDispatch = true;
  const strictWebhook = new QqBotWebhookServer({
    host: '127.0.0.1',
    port: 0,
    path: '/hook',
    secret: APP_SECRET,
    nowSeconds: () => nowSec,
    onDispatch: () => {
      if (shouldThrowDispatch) throw new Error('disk full');
    },
  });
  const bound = await strictWebhook.start();
  deferCleanup(t, () => strictWebhook.close());
  const hookUrl = `http://${bound.host}:${bound.port}${bound.path}`;

  // Attempt to abuse Op 13 to sign a forged Op 0 JSON payload -> MUST be rejected (400)
  const forgedOp0 = JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { id: 'forged' } });
  const oracleRes = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 13, d: { plain_token: forgedOp0, event_ts: String(nowSec) } }),
  });
  assert.equal(oracleRes.status, 400, 'Op 13 must reject JSON/non-token plain_token');

  // Stale event_ts in Op 13 -> rejected (401)
  const staleOp13Res = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 13, d: { plain_token: 'valid_tok', event_ts: String(nowSec - 1000) } }),
  });
  assert.equal(staleOp13Res.status, 401, 'Op 13 must reject stale event_ts');

  // Signed-only Op 13 mode rejects unsigned challenge with 401 and accepts valid signed challenge
  const signedOnlyWebhook = new QqBotWebhookServer({
    host: '127.0.0.1',
    port: 0,
    path: '/strict',
    secret: APP_SECRET,
    requireSignedValidation: true,
    nowSeconds: () => nowSec,
    onDispatch: () => {},
  });
  const strictBound = await signedOnlyWebhook.start();
  deferCleanup(t, () => signedOnlyWebhook.close());
  const strictUrl = `http://${strictBound.host}:${strictBound.port}${strictBound.path}`;
  const challengePayload = Buffer.from(JSON.stringify({ op: 13, d: { plain_token: 'signed_only_tok', event_ts: String(nowSec) } }));
  assert.equal((await fetch(strictUrl, { method: 'POST', body: challengePayload })).status, 401);
  const signedChallengeRes = await fetch(strictUrl, {
    method: 'POST',
    headers: {
      'x-signature-timestamp': String(nowSec),
      'x-signature-ed25519': signRequest(APP_SECRET, String(nowSec), challengePayload),
    },
    body: challengePayload,
  });
  assert.equal(signedChallengeRes.status, 200);

  // Failing onDispatch on valid signed Op 0 -> HTTP 500 { op: 12, d: 1 } (never 200 ACK!)
  const op0Body = Buffer.from(JSON.stringify({ op: 0, s: 9, t: 'C2C_MESSAGE_CREATE', d: { id: 'm1' } }));
  const op0Sig = signRequest(APP_SECRET, String(nowSec), op0Body);
  const failAckRes = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'x-signature-timestamp': String(nowSec), 'x-signature-ed25519': op0Sig },
    body: op0Body,
  });
  assert.equal(failAckRes.status, 500);
  const failAckJson = (await failAckRes.json()) as { op: number; d: number };
  assert.equal(failAckJson.op, 12);
  assert.equal(failAckJson.d, 1);

  shouldThrowDispatch = false;
  const okAckRes = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'x-signature-timestamp': String(nowSec), 'x-signature-ed25519': op0Sig },
    body: op0Body,
  });
  assert.equal(okAckRes.status, 200);
  assert.deepEqual(await okAckRes.json(), { op: 12, d: 0 });

  // --- Full AppHost / AppManager tests for H1, H3, H4, H5, M3, M4, M5, M7, M8, M9 ---
  const mock = await createMockQqBotServer(t);
  let clock = 1_760_000_000_000;
  let customGetChannelMessage: unknown = {
    message: { id: 'gmsg_secret', channel_id: 'CH_ALLOWED', content: 'sensitive deleted text' },
  };
  const customFetcher: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (urlStr.includes('/channels/CH_ALLOWED/messages/gmsg_secret')) {
      return new Response(JSON.stringify(customGetChannelMessage), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return fetch(input, init);
  };

  const registry = new AppRegistry({
    appsDirectory: join(dir, 'apps'),
    builtins: [
      makeQqBotRegistration({ now: () => clock, connectTimeoutMs: 5000, fetcher: customFetcher }),
      makeMediaHelperRegistration(),
    ],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        'test-media-helper': { app: 'test-media-helper', enabled: true, settings: {}, tools: { allow: '*', deny: [] } },
        qqbot_sec: {
          app: 'qq-bot',
          enabled: true,
          accountId: APP_ID,
          tokenEnv: 'QQ_BOT_SECRET',
          settings: {
            receive: 'websocket',
            apiBaseUrl: mock.baseUrl,
            tokenUrl: mock.tokenUrl,
            allowProactive: false,
            passiveWindowMs: 60_000,
            allowGuildIds: ['G_ALLOWED'],
            maxFileBytes: 1024,
          },
          tools: { allow: '*', deny: ['uploadC2CMedia'] },
        },
      },
    },
    registry,
    host,
    store,
    credential: name => (name === 'QQ_BOT_SECRET' ? APP_SECRET : undefined),
  });
  deferCleanup(t, () => manager.stop());
  await manager.start();

  const cfg = makeBaseConfig();
  cfg.apps = {};
  cfg.policies = {
    ignoredActors: [],
    conversations: {
      [`qqbot:${APP_ID}:private:OBS_USER`]: { mode: 'observe-only' },
      [`qqbot:${APP_ID}:channel:CH_OBS`]: { mode: 'observe-only' },
      [`qqbot:${APP_ID}:group:GRP_OBS`]: { mode: 'observe-only' },
    },
  };
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const runtime = new ToolRuntime(cfg, store, () => thought, host);
  const tools = host.bind(runtime)([]);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, `tool ${name} not found`);
    const res = await tool.execute('call-sec', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };

  // M3: Guild DM from disallowed src_guild_id is ignored; allowed src_guild_id is accepted
  mock.dispatch('DIRECT_MESSAGE_CREATE', {
    id: 'dm_blocked_1',
    guild_id: 'DM_SESS_BAD',
    src_guild_id: 'G_OTHER',
    content: 'blocked dm',
    timestamp: new Date(clock).toISOString(),
    author: { id: 'U_BAD', username: 'Mallory' },
  }, 2);
  mock.dispatch('DIRECT_MESSAGE_CREATE', {
    id: 'dm_ok_1',
    guild_id: 'DM_SESS_OK',
    src_guild_id: 'G_ALLOWED',
    content: '<@!bot_guild_uid> allowed dm',
    timestamp: new Date(clock + 1000).toISOString(),
    author: { id: 'U_OK', username: 'Bob' },
  }, 3);

  // M4 & R2-10: Subscribed GUILD_MEMBER_ADD / GUILD_MEMBER_REMOVE (not dated at 2024 joined_at!) & INTERACTION_CREATE (kind=notice:interaction obeys observe-only + appears in record)
  mock.dispatch('GUILD_MEMBER_ADD', {
    guild_id: 'G_ALLOWED',
    user: { id: 'NEW_MEM_1', username: 'Charlie' },
    joined_at: new Date(clock + 2000).toISOString(),
  }, 4);
  mock.dispatch('GUILD_MEMBER_REMOVE', {
    guild_id: 'G_ALLOWED',
    user: { id: 'OLD_MEM_1', username: 'Dave' },
    joined_at: '2024-01-01T00:00:00.000Z',
    timestamp: new Date(clock + 2500).toISOString(),
  }, 41);
  mock.dispatch('INTERACTION_CREATE', {
    id: 'inter_42',
    group_openid: 'GRP_OBS',
    group_member_openid: 'U_INTER',
    data: { resolved: { button_id: 'btn_ok', button_data: 'confirm' } },
    timestamp: new Date(clock + 3000).toISOString(),
  }, 5);

  // M5 & R2-04 & M7 & M9: GROUP_MESSAGE_CREATE with is_you=true vs another bot (bot=true, is_you=false) + mixed attachments
  mock.dispatch('GROUP_MESSAGE_CREATE', {
    id: 'grp_other_bot',
    group_openid: 'GRP_1',
    content: '<@!other_bot_id> hey other bot',
    timestamp: new Date(clock + 4000).toISOString(),
    author: { member_openid: 'U_GRP' },
    mentions: [{ id: 'other_bot_id', bot: true, is_you: false }],
  }, 55);
  mock.dispatch('GROUP_MESSAGE_CREATE', {
    id: 'grp_newer',
    group_openid: 'GRP_1',
    content: '<@!bot_guild_uid> hello group',
    timestamp: new Date(clock + 5000).toISOString(),
    author: { member_openid: 'U_GRP' },
    mentions: [{ id: 'unrelated_opaque_id', is_you: true }],
    attachments: [
      { content_type: 'audio/silk', filename: 'note.silk', url: `${mock.baseUrl}/cdn/note.silk` },
      { content_type: 'video/mp4', filename: 'clip.mp4', url: `${mock.baseUrl}/cdn/clip.mp4` },
    ],
  }, 6);
  // Out-of-order delayed message with OLDER timestamp must NOT regress passive window
  mock.dispatch('GROUP_AT_MESSAGE_CREATE', {
    id: 'grp_older',
    group_openid: 'GRP_1',
    content: 'delayed',
    timestamp: new Date(clock + 1000).toISOString(),
    author: { member_openid: 'U_GRP' },
  }, 7);

  await waitUntil(() => (store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n === 7);
  const allEvents = (store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[]).map(r => store.event(r.id)!);
  assert.ok(!allEvents.some(e => e.source?.messageId === 'dm_blocked_1'), 'disallowed src_guild_id DM must be filtered');
  assert.ok(allEvents.some(e => e.source?.messageId === 'dm_ok_1'), 'allowed src_guild_id DM must be published');
  assert.ok(allEvents.some(e => e.kind === 'notice:guild_member_add'));
  const memberRemEv = allEvents.find(e => e.kind === 'notice:guild_member_remove')!;
  assert.equal(memberRemEv.at, clock + 2500, 'GUILD_MEMBER_REMOVE must use event timestamp, not 2024 joined_at');
  const interEv = allEvents.find(e => e.kind === 'notice:interaction')!;
  assert.ok(interEv && interEv.text.includes('inter_42'));
  // R2-02: observe-only policy suppresses notice:interaction from waking while keeping it in conversation history
  store.applyPolicies(cfg.policies);
  const pendingAfterPolicy = store.claim(50);
  assert.ok(!(pendingAfterPolicy?.events ?? []).some(e => e.id === interEv.id), 'observe-only interaction must not wake agent');
  const obsRec = new ChatRecord(store, interEv.source!.conversation!, {}, { limit: 1000 }, undefined, host.recordFormatters()).page(0, 10);
  assert.ok(obsRec.text.includes('inter_42'), 'interaction must remain visible in conversation record');

  const otherBotEv = allEvents.find(e => e.source?.messageId === 'grp_other_bot')!;
  assert.equal(otherBotEv.source?.addressed, false, 'mention of another bot (bot=true, is_you=false) must NOT set addressed=true');

  const grpNewerEv = allEvents.find(e => e.source?.messageId === 'grp_newer')!;
  assert.equal(grpNewerEv.source?.addressed, true, 'is_you=true mention in GROUP_MESSAGE_CREATE must set addressed=true');
  assert.ok(!grpNewerEv.text.includes('<@!bot_guild_uid>'), 'leading bot mention stripped in summary');
  const grpDisp = projectEventDisplay(grpNewerEv, host.displayProjectors());
  assert.equal(grpDisp.message?.parts[0]?.text, 'hello group', 'leading bot mention stripped in display');
  assert.equal((grpNewerEv.payload as any).d.content, '<@!bot_guild_uid> hello group', 'raw evidence preserved');

  // M9: SILK (unnumbered) + MP4 (video 0) aligns 1-to-1 with host.media(event)
  const mediaList = host.media(grpNewerEv);
  assert.equal(mediaList.length, 1);
  assert.equal(mediaList[0]!.kind, 'video');
  const recPage = new ChatRecord(store, grpNewerEv.source!.conversation!, {}, { limit: 1000 }, undefined, host.recordFormatters()).page(0, 10);
  assert.ok(recPage.text.includes('[audio: note.silk]'), 'unsupported SILK must be unnumbered');
  assert.ok(recPage.text.includes('[video 0: clip.mp4]'), 'downloadable video index 0 must match host.media[0]');
  assert.ok(!recPage.text.includes('<@!bot_guild_uid>'), 'leading bot mention stripped in record');

  // M9: SILK audio WITH voice_wav_url exposes audio index 0 in both record and host.media(event)
  mock.dispatch('C2C_MESSAGE_CREATE', {
    id: 'c2c_wav_1',
    content: 'voice note',
    timestamp: new Date(clock + 6000).toISOString(),
    author: { user_openid: 'U_WAV' },
    attachments: [
      { content_type: 'audio/silk', filename: 'voice.silk', url: `${mock.baseUrl}/cdn/voice.silk`, voice_wav_url: 'https://multimedia.nt.qq.com.cn/voice.wav' },
    ],
  }, 8);
  const wavEv = await waitForMessage(store, `qqbot:${APP_ID}:private:U_WAV`, 'c2c_wav_1');
  assert.equal(host.media(wavEv).length, 1);
  assert.equal(host.media(wavEv)[0]!.kind, 'audio');
  const wavRec = new ChatRecord(store, wavEv.source!.conversation!, {}, { limit: 1000 }, undefined, host.recordFormatters()).page(0, 10);
  assert.ok(wavRec.text.includes('[audio 0: voice.silk]'), 'SILK with voice_wav_url must be numbered 0');

  // M7: explicit msg_seq=1 advances counter; next auto send gets msg_seq=2 (using grp_newer, NOT grp_older!); duplicate msg_seq=1 rejected
  const seq1Res = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', content: 'explicit 1', msg_seq: 1 });
  assert.equal(seq1Res.outcome.status, 'success');
  const seqAutoRes = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', content: 'auto 2' });
  assert.equal(seqAutoRes.outcome.status, 'success');
  const dupSeqRes = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', content: 'dup 1', msg_seq: 1 });
  assert.equal(dupSeqRes.outcome.status, 'failed');

  const grpMsgs = mock.requests.filter(r => r.path === '/v2/groups/GRP_1/messages').map(r => JSON.parse(r.bodyText));
  assert.equal(grpMsgs.length, 2);
  assert.equal(grpMsgs[0].msg_id, 'grp_newer');
  assert.equal(grpMsgs[0].msg_seq, 1);
  assert.equal(grpMsgs[1].msg_id, 'grp_newer');
  assert.equal(grpMsgs[1].msg_seq, 2);

  // R2-06: duplicate explicit msg_seq on a media_ref send must fail BEFORE any /files upload HTTP call!
  const uploadsBeforeDupMedia = mock.requests.filter(r => r.path === '/v2/groups/GRP_1/files').length;
  const dupMediaSeqRes = await run('qqbot_sec__sendGroupMessage', {
    group_openid: 'GRP_1',
    media_ref: 'drawing:jpeg-1',
    msg_seq: 1,
  });
  assert.equal(dupMediaSeqRes.outcome.status, 'failed');
  assert.equal(
    mock.requests.filter(r => r.path === '/v2/groups/GRP_1/files').length,
    uploadsBeforeDupMedia,
    'duplicate msg_seq on media_ref must not upload media bytes',
  );

  // R2-05: 205 distinct replyable messages within 1s must not evict active msg_seq counter for the 1st message
  for (let i = 0; i < 205; i++) {
    const r = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', content: `bulk ${i}`, msg_id: `bulk_msg_${i}` });
    assert.equal(r.outcome.status, 'success');
  }
  const followupFirst = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', content: 'followup 0', msg_id: 'bulk_msg_0' });
  assert.equal(followupFirst.outcome.status, 'success');
  const followupFirstBody = JSON.parse(mock.requests.filter(r => r.path === '/v2/groups/GRP_1/messages').at(-1)!.bodyText);
  assert.equal(followupFirstBody.msg_seq, 2, 'active msg_seq counter for bulk_msg_0 must not be evicted');

  // H1 & M8: arbitrary local file paths rejected with zero HTTP calls; JPEG (/9j/) succeeds cleanly; direct file_data strips data URI prefix
  const reqCountBeforePath = mock.requests.length;
  const badPath1 = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', media_ref: '/etc/passwd' });
  const badPath2 = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', media_ref: 'file:///etc/passwd' });
  const badPath3 = await run('qqbot_sec__uploadGroupMedia', { group_openid: 'GRP_1', file_type: 1, file_data: '/etc/passwd' });
  const badBoth = await run('qqbot_sec__uploadGroupMedia', { group_openid: 'GRP_1', file_type: 1, url: 'https://example.com/a.png', file_data: 'AQID' });
  assert.equal(badPath1.outcome.status, 'failed');
  assert.equal(badPath2.outcome.status, 'failed');
  assert.equal(badPath3.outcome.status, 'failed');
  assert.equal(badBoth.outcome.status, 'failed');
  assert.equal(mock.requests.length, reqCountBeforePath, 'rejected media inputs must not issue HTTP requests');

  // JPEG via media_ref (base64 begins with "/9j/") succeeds cleanly!
  const jpegRes = await run('qqbot_sec__sendGroupMessage', { group_openid: 'GRP_1', media_ref: 'drawing:jpeg-1' });
  assert.equal(jpegRes.outcome.status, 'success', `JPEG media_ref failed: ${JSON.stringify(jpegRes)}`);
  const jpegUpload = JSON.parse(mock.requests.filter(r => r.path === '/v2/groups/GRP_1/files').at(-1)!.bodyText);
  assert.ok(jpegUpload.file_data.startsWith('/9j/'), 'JPEG upload must send bare base64');
  assert.ok(!jpegUpload.file_data.startsWith('data:'), 'direct upload must not keep data URI prefix');

  // Direct uploadGroupMedia with resolved drawing:abc-123 strips data: prefix
  const directUploadRes = await run('qqbot_sec__uploadGroupMedia', { group_openid: 'GRP_1', file_type: 1, file_data: 'drawing:abc-123', srv_send_msg: false });
  assert.equal(directUploadRes.outcome.status, 'success');
  const directUploadBody = JSON.parse(mock.requests.filter(r => r.path === '/v2/groups/GRP_1/files').at(-1)!.bodyText);
  assert.ok(!directUploadBody.file_data.startsWith('data:'));

  // H5: srv_send_msg=true blocked when allowProactive=false; denied uploadC2CMedia blocks both sendC2CMessage(media_ref) and messaging.sendVoice without HTTP upload
  const reqCountBeforeH5 = mock.requests.length;
  const directProactiveUpload = await run('qqbot_sec__uploadGroupMedia', {
    group_openid: 'GRP_1',
    file_type: 1,
    file_data: 'drawing:abc-123',
    srv_send_msg: true,
  });
  assert.equal(directProactiveUpload.outcome.status, 'failed');

  const deniedC2cMediaRef = await run('qqbot_sec__sendC2CMessage', {
    openid: 'U_C2C',
    is_wakeup: true,
    media_ref: 'drawing:abc-123',
  });
  assert.equal(deniedC2cMediaRef.outcome.status, 'failed');

  const deniedVoice = await run('invoke_cap', {
    instanceId: 'qqbot_sec',
    capability: 'messaging.sendVoice',
    args: { conversation: `qqbot:${APP_ID}:private:U_C2C`, mediaRef: 'voice:silk-1' },
  });
  assert.equal(deniedVoice.outcome.status, 'failed');
  assert.equal(mock.requests.length, reqCountBeforeH5, 'blocked uploads/voice must not issue HTTP requests');

  // H3 & R2-03: conflicting destination fields rejected; observe-only blocks C2C AND createGuildAnnounce targeting observe-only source channel
  const reqCountBeforeH3 = mock.requests.length;
  await assert.rejects(
    () => run('qqbot_sec__sendC2CMessage', { group_openid: 'GRP_1', openid: 'OBS_USER', content: 'spoof', is_wakeup: true }),
    /Unexpected destination parameter|observe-only/,
  );
  await assert.rejects(
    () => run('qqbot_sec__sendC2CMessage', { openid: 'OBS_USER', content: 'blocked', is_wakeup: true }),
    /observe-only/,
  );
  await assert.rejects(
    () => run('qqbot_sec__createGuildAnnounce', { guild_id: 'G_ALLOWED', channel_id: 'CH_OBS', message_id: 'm1' }),
    /observe-only/,
  );
  assert.equal(mock.requests.length, reqCountBeforeH3);

  const okAnnounce = await run('qqbot_sec__createGuildAnnounce', { guild_id: 'G_ALLOWED', channel_id: 'CH_ALLOWED', message_id: 'm1' });
  assert.equal(okAnnounce.outcome.status, 'success');
  const okAnnounceRec = store.actionById(okAnnounce.outcome.id);
  assert.equal(okAnnounceRec?.conversation, conversationRef({ platform: 'qqbot', accountId: APP_ID }, 'channel', 'CH_ALLOWED'));

  // R2-09: multi-account ChatRecordFormatter matches its own accountId regardless of registration order
  const fmtA = createQqBotChatRecordFormatter(mock.baseUrl, () => ['111111', 'bot_A'], '111111');
  const fmtB = createQqBotChatRecordFormatter(mock.baseUrl, () => ['222222', 'bot_B'], '222222');
  const convB = conversationRef({ platform: 'qqbot', accountId: '222222' }, 'channel', 'CH_MULTI');
  store.receive({
    key: 'qqbot:222222:channel:CH_MULTI:msg:mb1',
    kind: 'message',
    at: clock + 6500,
    text: 'hi B',
    payload: { t: 'AT_MESSAGE_CREATE', d: { id: 'mb1', channel_id: 'CH_MULTI', content: '<@!bot_B> hi B', author: { id: 'u1', username: 'U1' } } },
    source: { instance: 'qqbot_b', platform: 'qqbot', accountId: '222222', conversation: convB, conversationType: 'channel', messageId: 'mb1', actor: 'qqbot:user:u1', actorName: 'U1', own: false, addressed: true, attention: 'normal' },
  });
  const recB = new ChatRecord(store, convB, {}, { limit: 1000 }, undefined, [fmtA, fmtB]).page(0, 10);
  assert.ok(recB.text.includes('hi B') && !recB.text.includes('<@!bot_B>'), 'formatter for account B must strip bot_B even when registered after A');

  // H4: ADR-0003 forgotten Guild message — read before deletion carries messageReferences so deletion purges the recorded read AND subsequent reads return null
  mock.dispatch('AT_MESSAGE_CREATE', {
    id: 'gmsg_secret',
    guild_id: 'G_ALLOWED',
    channel_id: 'CH_ALLOWED',
    content: 'sensitive deleted text',
    timestamp: new Date(clock + 7000).toISOString(),
    author: { id: 'U_SEC', username: 'Secret' },
  }, 9);
  const secretEv = await waitForMessage(store, `qqbot:${APP_ID}:channel:CH_ALLOWED`, 'gmsg_secret');
  const readBefore = await run('qqbot_sec__getChannelMessage', { channel_id: 'CH_ALLOWED', message_id: 'gmsg_secret' });
  assert.ok(readBefore.sourceId, 'getChannelMessage should record its read source');
  assert.equal(readBefore.result?.message?.id, 'gmsg_secret');

  legacyV04(store).forget(secretEv.id);
  assert.equal(store.event(secretEv.id), undefined, 'original event must be deleted');
  assert.equal(store.event(readBefore.sourceId), undefined, 'recorded getChannelMessage copy must also be purged by ADR-0003 forgetting');

  thought.generation = store.settings().generation;
  const forgottenRead = await run('qqbot_sec__getChannelMessage', { channel_id: 'CH_ALLOWED', message_id: 'gmsg_secret' });
  assert.equal(forgottenRead.result, null, 'forgotten Guild message must be filtered out on subsequent native read');
});

test('QQ Bot Gateway recovers from initial & post-READY 4004/4006/4009, enforces reconnect handshake timeout, never skips failed dispatch seq, and reports fatal close', async t => {
  const receivedFrames: any[] = [];
  let connectionIndex = 0;
  let tokenCounter = 0;

  const server = http.createServer((_req, res) => {
    tokenCounter++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: `oauth_tok_${tokenCounter}`, expires_in: 7200 }));
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  const sockets = new Set<WsSocket>();
  wss.on('connection', ws => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    const idx = ++connectionIndex;
    if (idx === 5) {
      // Connection 5: stall without HELLO to verify reconnect handshake deadline (M6)
      return;
    }
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 5000 } }));
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw));
      receivedFrames.push({ idx, frame });
      if (frame.op === 2) {
        if (idx === 1) {
          // R2-08: Initial 4004 before first READY -> must refresh OAuth token and retry startup cleanly!
          ws.close(4004, 'initial stale token');
          return;
        }
        ws.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: `sess_${idx}`, user: { id: 'bot1' } } }));
        if (idx === 2) {
          // R2-01: Send OK s=2, then THROW s=3, then OK s=4 on same socket -> client must abort socket on s=3 and RESUME from s=2 (never skipping s=3!)
          ws.send(JSON.stringify({ op: 0, s: 2, t: 'OK_EVENT', d: {} }));
          ws.send(JSON.stringify({ op: 0, s: 3, t: 'THROW_EVENT', d: {} }));
          ws.send(JSON.stringify({ op: 0, s: 4, t: 'OK_AFTER_THROW', d: {} }));
        } else if (idx === 4) {
          // After 4006 re-identify, close 4004 (should refresh OAuth token and re-identify after conn 5 stalls!)
          setTimeout(() => ws.close(4004, 'auth expired'), 20);
        } else if (idx === 6) {
          // After 4004 recovery succeeds with refreshed token, send fatal 4014
          setTimeout(() => ws.close(4014, 'disallowed intents'), 20);
        }
      } else if (frame.op === 6) {
        ws.send(JSON.stringify({ op: 0, s: 2, t: 'RESUMED', d: {} }));
        // Now close 4006 (invalid session -> MUST clear session and send Op 2 IDENTIFY on conn 4!)
        setTimeout(() => ws.close(4006, 'invalid session'), 20);
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  deferCleanup(t, async () => {
    for (const ws of sockets) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const tokenManager = new QqBotTokenManager({
    appId: APP_ID,
    secret: APP_SECRET,
    authMode: 'oauth2',
    tokenUrl: `http://127.0.0.1:${port}/token`,
  });

  let fatalCode: number | null = null;
  let logThrows = true;
  const acceptedEvents: string[] = [];
  const gw = new QqBotGatewayClient({
    resolveGatewayUrl: async () => `ws://127.0.0.1:${port}/ws`,
    tokenManager,
    intents: 0,
    connectTimeoutMs: 250,
    reconnectBaseDelayMs: 15,
    onDispatch: eventName => {
      if (eventName === 'THROW_EVENT') throw new Error('SQLITE_FULL');
      acceptedEvents.push(eventName);
    },
    onLog: () => {
      // R3-01: simulate SQLite log failure coinciding with dispatch failure; must never crash or prevent resume!
      if (logThrows) throw new Error('SQLITE_FULL in logger');
    },
    onFatalClose: code => {
      fatalCode = code;
    },
  });
  deferCleanup(t, () => gw.close());

  await gw.connect();
  await waitUntil(() => fatalCode === 4014, 5000);

  // Conn 1: IDENTIFY with oauth_tok_1 -> 4004
  assert.equal(receivedFrames[0]?.idx, 1);
  assert.equal(receivedFrames[0]?.frame.op, 2);
  assert.equal(receivedFrames[0]?.frame.d.token, 'QQBot oauth_tok_1');
  // Conn 2: recovered initial startup IDENTIFY with refreshed oauth_tok_2!
  assert.equal(receivedFrames[1]?.idx, 2);
  assert.equal(receivedFrames[1]?.frame.op, 2);
  assert.equal(receivedFrames[1]?.frame.d.token, 'QQBot oauth_tok_2');
  // Conn 3 (after s=3 throw aborted conn 2): RESUME with seq=2 (s=4 was discarded so s=3 is NOT skipped!)
  assert.equal(receivedFrames[2]?.idx, 3);
  assert.equal(receivedFrames[2]?.frame.op, 6);
  assert.equal(receivedFrames[2]?.frame.d.session_id, 'sess_2');
  assert.equal(receivedFrames[2]?.frame.d.seq, 2);
  assert.ok(!acceptedEvents.includes('OK_AFTER_THROW'), 'frames arriving after a failed dispatch must be discarded on that socket');
  // Conn 4 (after 4006): fresh IDENTIFY (NOT RESUME)
  assert.equal(receivedFrames[3]?.idx, 4);
  assert.equal(receivedFrames[3]?.frame.op, 2);
  // Conn 5 stalled without HELLO and timed out -> Conn 6 connected with refreshed oauth_tok_3!
  assert.equal(receivedFrames[4]?.idx, 6);
  assert.equal(receivedFrames[4]?.frame.op, 2);
  assert.equal(receivedFrames[4]?.frame.d.token, 'QQBot oauth_tok_3');
  assert.equal(fatalCode, 4014);
});

test('QQ Bot voice send prepares reply mode once before upload and does not adopt messages arriving mid-upload', async t => {
  // R3-02: Voice capability reserves reply mode ONCE before upload — an incoming message during upload does NOT hijack an initially proactive voice send
  let voiceUploadArrived: (() => void) | undefined;
  let releaseVoiceUpload: (() => void) | undefined;
  const slowUploadMock = await createMockQqBotServer(t);
  const voiceDir = makeTempDir(t, 'qiuyue-qqbot-voice-r3-');
  const voiceStore = new Store(join(voiceDir, 'life.sqlite'));
  deferCleanup(t, () => voiceStore.close());
  const voiceHost = new AppHost();
  const voiceRegistry = new AppRegistry({
    appsDirectory: join(voiceDir, 'apps'),
    builtins: [
      makeQqBotRegistration({
        connectTimeoutMs: 5000,
        fetcher: async (input, init) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (urlStr.includes('/v2/groups/GRP_PROACTIVE/files')) {
            voiceUploadArrived?.();
            await new Promise<void>(resolve => { releaseVoiceUpload = resolve; });
          }
          return fetch(input, init);
        },
      }),
      makeMediaHelperRegistration(),
    ],
  });
  const voiceManager = new AppManager({
    config: {
      appsDirectory: join(voiceDir, 'apps'),
      appsDataDirectory: join(voiceDir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        'test-media-helper': { app: 'test-media-helper', enabled: true, settings: {}, tools: { allow: '*', deny: [] } },
        qqbot_voice: {
          app: 'qq-bot',
          enabled: true,
          accountId: APP_ID,
          tokenEnv: 'QQ_BOT_SECRET',
          settings: {
            receive: 'websocket',
            apiBaseUrl: slowUploadMock.baseUrl,
            tokenUrl: slowUploadMock.tokenUrl,
            allowProactive: true,
          },
          tools: { allow: '*', deny: [] },
        },
      },
    },
    registry: voiceRegistry,
    host: voiceHost,
    store: voiceStore,
    credential: name => (name === 'QQ_BOT_SECRET' ? APP_SECRET : undefined),
  });
  deferCleanup(t, () => voiceManager.stop());
  await voiceManager.start();

  const { run: runVoice } = bindTools(voiceStore, voiceHost);
  const uploadStarted = new Promise<void>(resolve => { voiceUploadArrived = resolve; });
  const voicePromise = runVoice('invoke_cap', {
    instanceId: 'qqbot_voice',
    capability: 'messaging.sendVoice',
    args: { conversation: `qqbot:${APP_ID}:group:GRP_PROACTIVE`, mediaRef: 'voice:silk-1' },
  });
  await uploadStarted;
  // Deliver an unrelated group message WHILE upload is in flight!
  slowUploadMock.dispatch('GROUP_AT_MESSAGE_CREATE', {
    id: 'late_msg_during_upload',
    group_openid: 'GRP_PROACTIVE',
    content: 'unrelated message',
    timestamp: new Date().toISOString(),
    author: { member_openid: 'U_LATE' },
  }, 2);
  await waitUntil(() => (voiceStore.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n === 1);
  releaseVoiceUpload?.();
  const voiceResult = await voicePromise;
  assert.equal(voiceResult.outcome.status, 'success');
  const voiceSentBody = JSON.parse(slowUploadMock.requests.filter(r => r.path === '/v2/groups/GRP_PROACTIVE/messages').at(-1)!.bodyText);
  assert.equal(voiceSentBody.msg_id, undefined, 'initially proactive voice send must not hijack a message arriving mid-upload');
  assert.equal(voiceSentBody.msg_seq, undefined);
});

test('QQ native drawing sends and uploads lose media and captions without retrying a 503 outcome', async t => {
  const dir = makeTempDir(t, 'qq-drawing-forget-');
  const file = join(dir, 'life.sqlite'), gallery = join(dir, 'pictures');
  const store = new Store(file);
  const mock = await createMockQqBotServer(t);
  const host = new AppHost();
  const manager = new AppManager({
    store, host, registry: new AppRegistry({ builtins: [
      makeQqBotRegistration({ connectTimeoutMs: 5000 }),
      createGalleryRegistration({ store, defaultDir: gallery }),
    ] }),
    config: {
      appsDirectory: join(dir, 'apps'), appsDataDirectory: join(dir, 'data'), appReloadTimeoutMs: 5000,
      apps: {
        gallery: { app: 'gallery', enabled: true, settings: { dir: gallery }, tools: { allow: '*', deny: [] } },
        qqbot_main: { app: 'qq-bot', accountId: APP_ID, enabled: true, tokenEnv: 'QQ_BOT_SECRET',
          settings: { receive: 'websocket', apiBaseUrl: mock.baseUrl, tokenUrl: mock.tokenUrl, allowProactive: true },
          tools: { allow: '*', deny: [] } },
      },
    },
    credential: name => name === 'QQ_BOT_SECRET' ? APP_SECRET : undefined,
  });
  try {
    await manager.start();
    const { run } = bindTools(store, host);
    const { id, root } = await drawForDelivery(store, gallery);
    const group_openid = 'GRP_OPENID_1';
    const send = async (op: string, args: Record<string, unknown>, expected = 'success') => {
      const outcome = (await run('qqbot_main__' + op, args)).outcome;
      assert.equal(outcome.status, expected, JSON.stringify(outcome));
      const action = store.actionById(outcome.id)!;
      assert.ok(JSON.stringify(action.args).includes(id));
      return action;
    };
    const group = await send('sendGroupMessage', { group_openid, media_ref: id, content: caption });
    const channel = await send('sendChannelMessage', { channel_id: 'CH_200', file_image: id, content: caption });
    const upload = await send('uploadGroupMedia', { group_openid, file_type: 1, file_data: id, file_name: caption });
    const privateUpload = await send('uploadC2CMedia', { openid: 'USER_C2C_1', file_type: 1, file_data: id });
    mock.setForceStatus(503);
    const uncertain = await send('sendChannelMessage', { channel_id: 'CH_200', file_image: id, content: caption + ' timeout' }, 'unknown');
    const actions = [group, channel, upload, privateUpload, uncertain];
    for (const action of actions) {
      assert.ok(store.db.prepare('SELECT 1 FROM sources WHERE owner_id=? AND source_id=?').get(action.id, id));
      store.db.prepare('DELETE FROM sources WHERE owner_id=?').run(action.id);
    }
    const preview = legacyV04(store).forgetPreview(root.id);
    legacyV04(store).forget(root.id, { planVersion: preview.planVersion, deleteDrawings: true });
    for (const action of actions) {
      const current = store.actionById(action.id)!;
      assert.deepEqual(current.result, { redacted: true });
      assert.equal(current.status, action.status);
      assert.equal(current.fingerprint, action.fingerprint);
    }
    assert.equal(store.beginAction('repeat', uncertain.kind, uncertain.args, []).fresh, false);
    for (const action of [group, channel]) {
      assert.ok(!new ChatRecord(store, action.conversation!, {}, undefined, undefined, host.recordFormatters()).page(0, 20).text.includes(caption));
    }
    await manager.stop();
    store.close();
    await checkReopenedDelivery(file, actions.map(action => action.id), group.conversation!);
  } finally {
    if (store.db.isOpen) { await manager.stop(); store.close(); }
  }
});

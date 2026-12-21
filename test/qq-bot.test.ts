import assert from 'node:assert/strict';
import { sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { defineApp } from '../src/app-sdk.js';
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
  QqBotTokenManager,
  createQqBotApp,
  deriveEd25519KeyPair,
  isSilkAudio,
  loadQqBotStaticCatalog,
  resolveQqBotApiBaseUrl,
  signWebhookValidation,
  verifyWebhookSignature,
} from '../packages/qq-bot/index.js';
import { config as makeBaseConfig } from './helpers.js';

const APP_ID = '102030405';
const APP_SECRET = 'my_qq_bot_secret_key';

function makeTempDir(t: TestContext, prefix = 'qiuyue-qqbot-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
          return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png', filename: 'art.png' };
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
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60 } }));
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

  t.after(async () => {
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
      for (const ws of sockets) {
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
  t.after(() => store.close());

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
  await manager.start();
  t.after(() => manager.stop());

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
  assert.equal(uploadJson.file_data, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'));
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
  t.after(() => store.close());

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
  await manager.start();
  t.after(() => manager.stop());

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

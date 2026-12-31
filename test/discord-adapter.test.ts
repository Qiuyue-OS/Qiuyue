import { legacyV04 } from './legacy-v04/store.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { defineApp } from '../src/app-sdk.js';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppInstanceConfig } from '../src/app-manager.js';
import { AppRegistry, type BuiltinAppRegistration } from '../src/app-registry.js';
import {
  DISCORD_API_VERSION,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_MANIFEST,
  DISCORD_OPERATIONS,
  createDiscordRegistration,
  type DiscordAppDeps,
} from '../packages/discord/index.js';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { Store } from '../src/store.js';
import { caption, checkReopenedDelivery, drawForDelivery } from './forget-media.js';
import { createGalleryRegistration } from '../src/apps/gallery/index.js';
import { ChatRecord, observationText } from '../src/record.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { config as syntheticConfig } from './helpers.js';
import { createTools } from '../src/tools.js';
import { makeAppTestConfig } from './packaged-apps.js';

const BOT_ID = '112233445566778899';
const BOT_TOKEN = 'MTExMjIyMzMz.FAKE_DISCORD_TOKEN.SECRET_SIG';

interface RecordedRestRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyBuffer: Buffer;
}

async function createMockDiscordServer(t: TestContext) {
  const restRequests: RecordedRestRequest[] = [];
  const wsReceived: any[] = [];
  const sockets = new Set<WsSocket>();
  const state = {
    meId: BOT_ID,
    meUsername: 'qiuyue_bot',
    readyUserId: BOT_ID,
    heartbeatInterval: 60,
    closeCodeOnIdentify: 0,
    restOverride: null as ((req: RecordedRestRequest) => { status: number; body?: unknown; drop?: boolean } | null) | null,
    nextSeq: 1,
    nextMsgId: 900001,
  };

  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const bodyBuffer = Buffer.concat(chunks);
    const record: RecordedRestRequest = {
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers: request.headers,
      bodyText: bodyBuffer.toString('utf8'),
      bodyBuffer,
    };
    restRequests.push(record);

    const override = state.restOverride?.(record);
    if (override) {
      if (override.drop) { request.socket.destroy(); return; }
      if (override.status === 204) { response.writeHead(204); response.end(); return; }
      response.writeHead(override.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(override.body ?? {}));
      return;
    }

    if (record.headers.authorization !== `Bot ${BOT_TOKEN}`) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ code: 0, message: '401: Unauthorized' }));
      return;
    }

    if (record.method === 'GET' && record.path === '/api/v10/users/@me') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: state.meId, username: state.meUsername, bot: true }));
      return;
    }

    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages$/.test(record.path)) {
      const channelId = record.path.split('/')[4]!;
      const msgId = String(state.nextMsgId++);
      let content = '';
      if ((record.headers['content-type'] ?? '').includes('application/json')) {
        try { content = JSON.parse(record.bodyText).content ?? ''; } catch { /* ignore */ }
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: msgId, channel_id: channelId, content, author: { id: BOT_ID, username: state.meUsername } }));
      return;
    }

    if (record.method === 'GET' && /^\/api\/v10\/channels\/\d+\/messages/.test(record.path)) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify([{ id: '800001', channel_id: '555', content: 'Older message' }]));
      return;
    }

    if (record.method === 'PUT' && /\/reactions\/.+\/@me$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'DELETE' && /\/reactions\/.+\/@me$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'DELETE' && /^\/api\/v10\/channels\/\d+\/messages\/\d+$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/typing$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'POST' && record.path === '/api/v10/users/@me/channels') {
      const recipientId = JSON.parse(record.bodyText).recipient_id;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: `dm_${recipientId}`.replace(/\D/g, '7'), type: 1, recipients: [{ id: recipientId }] }));
      return;
    }
    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages\/\d+\/threads$/.test(record.path)) {
      const name = JSON.parse(record.bodyText).name;
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: '777777', type: 11, name, guild_id: '1001' }));
      return;
    }

    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 10003, message: 'Unknown Channel' }));
  });

  const wss = new WebSocketServer({ server, path: '/gateway' });
  wss.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: state.heartbeatInterval } }));
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString('utf8'));
      wsReceived.push(frame);
      if (frame.op === 1) {
        socket.send(JSON.stringify({ op: 11, d: null }));
        return;
      }
      if (frame.op === 2) {
        if (state.closeCodeOnIdentify) {
          socket.close(state.closeCodeOnIdentify, 'Rejected');
          return;
        }
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        socket.send(JSON.stringify({
          op: 0,
          s: state.nextSeq++,
          t: 'READY',
          d: {
            v: 10,
            user: { id: state.readyUserId, username: state.meUsername, bot: true },
            session_id: 'sess-abc-123',
            resume_gateway_url: `ws://127.0.0.1:${port}/gateway`,
          },
        }));
        return;
      }
      if (frame.op === 6) {
        socket.send(JSON.stringify({ op: 0, s: state.nextSeq++, t: 'RESUMED', d: {} }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
  });

  const dispatch = (eventName: string, data: unknown) => {
    const frame = JSON.stringify({ op: 0, s: state.nextSeq++, t: eventName, d: data });
    for (const socket of sockets) if (socket.readyState === 1) socket.send(frame);
  };
  const sendOp = (op: number, d: unknown) => {
    const frame = JSON.stringify({ op, d });
    for (const socket of sockets) if (socket.readyState === 1) socket.send(frame);
  };

  return {
    apiBaseUrl: `http://127.0.0.1:${port}/api/v10`,
    gatewayUrl: `ws://127.0.0.1:${port}/gateway?v=10&encoding=json`,
    state,
    restRequests,
    wsReceived,
    sockets,
    dispatch,
    sendOp,
  };
}

function makeDiscordHarness(
  store: Store,
  mock: { apiBaseUrl: string; gatewayUrl: string },
  options: {
    token?: string;
    instanceConfig?: Partial<AppInstanceConfig>;
    settings?: Record<string, unknown>;
    deps?: DiscordAppDeps;
    extraBuiltins?: BuiltinAppRegistration[];
    extraApps?: Record<string, AppInstanceConfig>;
  } = {},
) {
  const cfg = makeAppTestConfig({
    apps: {
      discord_main: {
        app: 'discord',
        enabled: true,
        accountId: BOT_ID,
        tokenEnv: 'DISCORD_BOT_TOKEN',
        ...options.instanceConfig,
        settings: {
          apiBaseUrl: mock.apiBaseUrl,
          gatewayUrl: mock.gatewayUrl,
          intents: 65025,
          allowGuildIds: [],
          maxFileBytes: 25_000_000,
          ...options.settings,
        },
      },
      ...options.extraApps,
    },
  });
  const registry = new AppRegistry({
    builtins: [
      createDiscordRegistration(options.deps),
      ...(options.extraBuiltins ?? []),
    ],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'DISCORD_BOT_TOKEN' ? options.token : undefined),
  });
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const bind = () => {
    const runtime = new ToolRuntime(cfg as any, store, () => thought, host);
    const tools = host.bind(runtime)([]);
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find(item => item.name === name);
      assert.ok(tool, `tool ${name} not found`);
      const res = await tool.execute('test', args);
      return JSON.parse((res.content[0] as { text: string }).text);
    };
    return { run, tools, thought, runtime };
  };
  return { cfg, registry, host, manager, bind };
}

function allEvents(store: Store) {
  const rows = store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[];
  return rows.map(row => store.event(row.id)!).filter(Boolean);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('built-in Discord app verifies bot identity via GET /users/@me and Gateway READY before allowing dispatch', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  // Missing token fails cleanly.
  const noToken = makeDiscordHarness(store, mock, { token: undefined });
  await assert.rejects(noToken.manager.start(), /DISCORD_BOT_TOKEN/);
  await noToken.manager.stop();

  // Mismatched /users/@me ID fails startup.
  mock.state.meId = '999999999999999999';
  const badMe = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  await assert.rejects(badMe.manager.start(), /does not match configured accountId/);
  await badMe.manager.stop();
  mock.state.meId = BOT_ID;

  // Mismatched Gateway READY user ID fails startup.
  mock.state.readyUserId = '888888888888888888';
  const badReady = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  await assert.rejects(badReady.manager.start(), /READY user.*does not match/);
  await badReady.manager.stop();
  mock.state.readyUserId = BOT_ID;

  // Fatal close code 4004 fails without leaking bot token.
  mock.state.closeCodeOnIdentify = 4004;
  const authFail = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  await assert.rejects(authFail.manager.start(), error => /4004/.test(String(error)) && !String(error).includes(BOT_TOKEN));
  await authFail.manager.stop();
});

test('built-in Discord gateway lifecycle: HELLO, IDENTIFY, HEARTBEAT, RECONNECT/RESUME, INVALID_SESSION, and clean shutdown', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, {
    token: BOT_TOKEN,
    deps: { reconnectBaseDelayMs: 25 },
  });
  try {
    await harness.manager.start();
    const identify = mock.wsReceived.find(frame => frame.op === 2);
    assert.ok(identify);
    assert.equal(identify.d.token, BOT_TOKEN);
    assert.equal(identify.d.intents, 65025);

    // Wait for at least one heartbeat to fire automatically.
    await waitFor(() => mock.wsReceived.some(frame => frame.op === 1));

    // Server-initiated Op 7 RECONNECT triggers Op 6 RESUME with session_id and seq.
    mock.sendOp(7, null);
    await waitFor(() => mock.wsReceived.some(frame => frame.op === 6));
    const resume = mock.wsReceived.find(frame => frame.op === 6);
    assert.equal(resume.d.session_id, 'sess-abc-123');
    assert.equal(typeof resume.d.seq, 'number');

    // Non-resumable Op 9 INVALID_SESSION clears session and re-IDENTIFYs, publishing a perception_gap.
    const identifiesBefore = mock.wsReceived.filter(frame => frame.op === 2).length;
    mock.sendOp(9, false);
    await waitFor(() => mock.wsReceived.filter(frame => frame.op === 2).length > identifiesBefore);
    await waitFor(() => allEvents(store).some(ev => ev.kind === 'perception_gap' && ev.text.includes('reconnected')));

    // Non-resumable close codes 4007 (invalid seq) and 4009 (session timed out) must reset session and re-IDENTIFY rather than looping RESUME.
    for (const closeCode of [4007, 4009]) {
      const identifiesBeforeClose = mock.wsReceived.filter(frame => frame.op === 2).length;
      const resumesBeforeClose = mock.wsReceived.filter(frame => frame.op === 6).length;
      for (const socket of mock.sockets) socket.close(closeCode, 'Session reset');
      await waitFor(() => mock.wsReceived.filter(frame => frame.op === 2).length > identifiesBeforeClose);
      assert.equal(mock.wsReceived.filter(frame => frame.op === 6).length, resumesBeforeClose, `close code ${closeCode} must not send RESUME`);
    }
  } finally {
    await harness.manager.stop();
    await waitFor(() => mock.sockets.size === 0);
    store.close();
  }
});

test('built-in Discord events map canonical conversations, addressing, ambient/ephemeral flags, guild allowlist, display, and media', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  // A thread known to the old adapter may be absent from the initial gateway snapshot.
  store.setSetting(`adapter:discord:${BOT_ID}:channel:3002`, { type: 'thread', name: 'older-thread', guildId: '1001' });
  const harness = makeDiscordHarness(store, mock, {
    token: BOT_TOKEN,
    settings: { allowGuildIds: ['1001'] },
  });
  try {
    await harness.manager.start();
    const h = harness.bind();

    mock.dispatch('GUILD_CREATE', {
      id: '1001',
      channels: [{ id: '2001', type: 0, name: 'general' }],
      threads: [{ id: '3001', type: 11, name: 'sketch-thread' }],
    });

    const sent = await h.run('discord_main__createMessage', { channel_id: '2001', content: 'Hi everyone' });
    assert.equal(sent.outcome.status, 'success');
    const botMsgId = sent.outcome.result.id as string;

    // 1. Ordinary guild channel message (not addressed).
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm1', channel_id: '2001', guild_id: '1001', content: 'hello channel',
      timestamp: '2026-12-01T12:00:00.000Z',
      author: { id: '4001', username: 'alice', global_name: 'Alice G' },
      member: { nick: 'AliceNick' },
      attachments: [
        { id: 'a1', filename: 'voice.ogg', content_type: 'audio/ogg', size: 12000, duration_secs: 5, url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg' },
        { id: 'a2', filename: 'evil.ogg', content_type: 'audio/ogg', size: 1000, url: 'https://evil.example/evil.ogg' },
      ],
      flags: 1 << 13,
    });
    // 2. Guild message mentioning bot -> addressed: true.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm2', channel_id: '2001', guild_id: '1001', content: `hey <@${BOT_ID}> look`,
      author: { id: '4001', username: 'alice' },
      mentions: [{ id: BOT_ID }],
    });
    // 3. Thread message replying to bot's sent message -> conversation type thread, addressed: true.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm3', channel_id: '3001', guild_id: '1001', content: 'replied in thread',
      author: { id: '4002', username: 'bob' },
      message_reference: { message_id: botMsgId, channel_id: '2001' },
      referenced_message: { id: botMsgId, content: 'Hi everyone', author: { id: BOT_ID } },
    });
    mock.dispatch('MESSAGE_CREATE', {
      id: 'older', channel_id: '3002', guild_id: '1001', content: 'another reply',
      author: { id: '4002', username: 'bob' },
    });
    // 4. Direct message (no guild_id) -> conversation type private, addressed: true.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm4', channel_id: '9001', content: 'secret dm',
      author: { id: '4003', username: 'carol' },
    });
    // 5. Disallowed guild -> ignored by allowGuildIds.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm5', channel_id: '8001', guild_id: '9999', content: 'other guild',
      author: { id: '4004', username: 'dave' },
    });
    // 6. Bot's own echo -> own: true, ambient.
    mock.dispatch('MESSAGE_CREATE', {
      id: botMsgId, channel_id: '2001', guild_id: '1001', content: 'Hi everyone',
      author: { id: BOT_ID, username: 'qiuyue_bot' },
    });
    // 7. Reactions, edit, delete, typing.
    mock.dispatch('MESSAGE_REACTION_ADD', { channel_id: '2001', guild_id: '1001', message_id: 'm1', user_id: '4001', emoji: { name: '🔥', id: null } });
    mock.dispatch('MESSAGE_REACTION_REMOVE', { channel_id: '2001', guild_id: '1001', message_id: 'm1', user_id: '4001', emoji: { name: '🔥', id: null } });
    mock.dispatch('MESSAGE_UPDATE', { id: 'm1', channel_id: '2001', guild_id: '1001', content: 'edited hello', edited_timestamp: '2026-12-01T12:01:00.000Z', author: { id: '4001', username: 'alice' } });
    mock.dispatch('MESSAGE_DELETE', { id: 'm1', channel_id: '2001', guild_id: '1001' });
    mock.dispatch('TYPING_START', { channel_id: '2001', guild_id: '1001', user_id: '4001', timestamp: 1764590400 });

    await waitFor(() => allEvents(store).some(ev => ev.kind === 'notice:typing'));
    const events = allEvents(store);

    const byMsg = (id: string) => events.find(ev => ev.kind === 'message' && ev.source?.messageId === id);
    const m1 = byMsg('m1')!;
    assert.equal(m1.source?.conversation, `discord:${BOT_ID}:channel:2001`);
    assert.equal(m1.source?.conversationName, 'general');
    assert.equal(m1.source?.actor, 'discord:user:4001');
    assert.equal(m1.source?.actorName, 'AliceNick');
    assert.equal(m1.source?.addressed, false);
    assert.equal(m1.source?.attention, 'normal');

    // Media hook exposes only Discord CDN attachments and labels voice messages as voice.
    const media = harness.host.media(m1);
    assert.equal(media.length, 1);
    assert.equal(media[0]!.kind, 'voice');
    assert.equal(media[0]!.seconds, 5);

    // Display projector renders structured incoming & outgoing Discord messages.
    const projectedIn = projectEventDisplay(m1, harness.host.displayProjectors());
    assert.equal(projectedIn.sender, 'AliceNick');
    assert.equal(projectedIn.sourceName, 'general');
    assert.equal(projectedIn.message?.direction, 'incoming');
    assert.ok(projectedIn.message?.parts.some(p => p.kind === 'text' && p.text === 'hello channel'));

    const m2 = byMsg('m2')!;
    assert.equal(m2.source?.addressed, true);
    const m3 = byMsg('m3')!;
    assert.equal(m3.source?.conversation, `discord:${BOT_ID}:thread:3001`);
    assert.equal(m3.source?.conversationName, 'sketch-thread');
    assert.equal(m3.source?.addressed, true);
    assert.equal(byMsg('older')!.source?.conversation, `discord:${BOT_ID}:thread:3002`);
    const m4 = byMsg('m4')!;
    assert.equal(m4.source?.conversation, `discord:${BOT_ID}:private:9001`);
    assert.equal(m4.source?.addressed, true);
    assert.equal(byMsg('m5'), undefined, 'disallowed guild events are filtered');
    const ownEcho = byMsg(botMsgId)!;
    assert.equal(ownEcho.source?.own, true);
    assert.equal(ownEcho.source?.attention, 'ambient');

    const reactAdd = events.find(ev => ev.kind === 'notice:reaction_add')!;
    assert.equal(reactAdd.source?.attention, 'ambient');
    assert.equal(reactAdd.source?.addressed, false);
    assert.ok(events.some(ev => ev.kind === 'notice:reaction_remove' && ev.source?.attention === 'ambient'));
    assert.ok(events.some(ev => ev.kind === 'notice:message_update'));
    assert.ok(events.some(ev => ev.kind === 'notice:message_delete' && ev.source?.attention === 'normal' && ev.source?.message?.type === 'retract'));
    const typing = events.find(ev => ev.kind === 'notice:typing')!;
    assert.equal(typing.source?.attention, 'ambient');
    assert.equal(typing.source?.ephemeral, true);

    const sentAction = store.actions().find(a => a.kind === 'discord_main__createMessage')!;
    const projectedOut = projectActionDisplay(sentAction, harness.host.displayProjectors());
    assert.equal(projectedOut.message?.direction, 'outgoing');
    assert.equal(projectedOut.message?.parts[0]?.text, 'Hi everyone');
  } finally {
    await harness.manager.stop();
    store.close();
  }
});

test('a Discord reply brings the images it quotes, named after the event that holds them when there is one', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, { token: BOT_TOKEN, settings: { allowGuildIds: ['1001'] } });
  try {
    await harness.manager.start();
    mock.dispatch('GUILD_CREATE', { id: '1001', channels: [{ id: '2001', type: 0, name: 'general' }] });
    const sky = { id: 'p1', filename: 'sky.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/2/sky.png' };
    const original = { id: 'm10', channel_id: '2001', guild_id: '1001', content: 'look', author: { id: '4001', username: 'alice' }, attachments: [sky] };
    mock.dispatch('MESSAGE_CREATE', original);
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm11', channel_id: '2001', guild_id: '1001', content: 'what is it', author: { id: '4002', username: 'bob' },
      message_reference: { message_id: 'm10' }, referenced_message: original,
    });
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm12', channel_id: '2001', guild_id: '1001', content: 'and this', author: { id: '4002', username: 'bob' },
      message_reference: { message_id: 'm99' }, referenced_message: { id: 'm99', content: '', author: { id: '4003' }, attachments: [{ ...sky, filename: 'old.png' }] },
    });
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm13', channel_id: '2001', guild_id: '1001', content: 'yours', author: { id: '4002', username: 'bob' },
      message_reference: { message_id: 'm98' }, referenced_message: { id: 'm98', content: '', author: { id: BOT_ID }, attachments: [sky] },
    });
    await waitFor(() => allEvents(store).some(ev => ev.source?.messageId === 'm13'));
    const byMsg = (id: string) => allEvents(store).find(ev => ev.kind === 'message' && ev.source?.messageId === id)!;
    const [held, reply, oldReply, ownReply] = ['m10', 'm11', 'm12', 'm13'].map(byMsg);
    const name = `Discord image 0 (sky.png) from event ${held!.id}`;
    assert.deepEqual(harness.host.images(held!).map(image => [image.label, image.viewLabel, image.priority]), [[name, name, 'message']]);
    assert.deepEqual(harness.host.images(reply!).map(image => [image.label, image.viewLabel, image.priority]), [[`${name} (quoted in event ${reply!.id})`, name, 'quoted']]);
    assert.deepEqual(harness.host.images(oldReply!).map(image => image.label), [`Discord image 0 (old.png) from message m99 (quoted in event ${oldReply!.id})`]);
    assert.deepEqual(harness.host.images(ownReply!), []);
    legacyV04(store).forget(held!.id);
    const after = store.event(reply!.id)!;
    assert.deepEqual(harness.host.images(after), []);
    assert.doesNotMatch(JSON.stringify(after), /sky.png|look/);
    assert.deepEqual(projectEventDisplay(after, harness.host.displayProjectors()).message?.parts, [{ kind: 'text', text: 'what is it' }]);
    assert.equal(harness.host.images(oldReply!).length, 1, 'never received is not forgotten');
  } finally {
    await harness.manager.stop();
    store.close();
  }
});

test('Discord renders a reply from its edited snapshot, not the older message-create event', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  try {
    await harness.manager.start();
    const image = { id: 'p1', filename: 'sky.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/2/sky.png' };
    const original = { id: 'm10', channel_id: '2001', content: 'sunrise', author: { id: '4001', username: 'alice' }, attachments: [image] };
    const edited = { ...original, content: 'sunset', edited_timestamp: '2026-12-01T12:01:00.000Z', attachments: [{ ...image, id: 'p2', url: 'https://cdn.discordapp.com/attachments/1/3/sky.png' }] };
    const reply = { id: 'm11', channel_id: '2001', content: 'nice', author: { id: '4002' }, message_reference: { message_id: 'm10' }, referenced_message: edited };
    mock.dispatch('MESSAGE_CREATE', original);
    mock.dispatch('MESSAGE_UPDATE', edited);
    mock.dispatch('MESSAGE_CREATE', reply);
    mock.dispatch('MESSAGE_CREATE', { ...reply, id: 'm12' });
    mock.dispatch('MESSAGE_CREATE', { ...reply, id: 'm13', referenced_message: null });
    mock.dispatch('MESSAGE_CREATE', { ...reply, id: 'm14', message_reference: { message_id: 'm10', channel_id: '3001' } });
    await waitFor(() => allEvents(store).some(ev => ev.source?.messageId === 'm14'));
    const byId = (id: string) => allEvents(store).find(ev => ev.kind === 'message' && ev.source?.messageId === id)!;
    const line = observationText(store, [byId('m11')], {}, 300, harness.host.recordFormatters());
    assert.match(line, /reply to message m10 \(alice\(4001\): sunset \[image: sky.png\]\)/);
    assert.doesNotMatch(line, /sunrise/);
    const picture = (id: string) => harness.host.images(byId(id))[0]!;
    assert.match(picture('m11').label, /from message m10 \(quoted in event /);
    assert.notEqual(picture('m10').dedupKey, picture('m11').dedupKey);
    assert.equal(picture('m11').dedupKey, picture('m12').dedupKey);
    for (const id of ['m13', 'm14']) {
      assert.doesNotMatch(observationText(store, [byId(id)], {}, 300, harness.host.recordFormatters()), /sunrise|sunset/);
      assert.deepEqual(harness.host.images(byId(id)), []);
      assert.ok(!projectEventDisplay(byId(id), harness.host.displayProjectors()).message?.parts.some(part => part.kind === 'reply'));
    }
  } finally { await harness.manager.stop(); store.close(); }
});

test('Discord still names the held event when a reply quotes it after a link preview or a thread was added', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  try {
    await harness.manager.start();
    const image = { id: 'p1', filename: 'sky.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/attachments/1/2/sky.png' };
    const original = { id: 'm20', channel_id: '2001', content: 'look https://example.com', flags: 0, embeds: [], author: { id: '4001', username: 'alice' }, attachments: [image] };
    // Discord unfurls the link in a MESSAGE_UPDATE that is not an edit, and sets HAS_THREAD when a thread starts from it.
    const current = { ...original, flags: 1 << 5, embeds: [{ title: 'Example', description: 'A page' }], edited_timestamp: null };
    mock.dispatch('MESSAGE_CREATE', original);
    mock.dispatch('MESSAGE_CREATE', { id: 'm21', channel_id: '2001', content: 'nice', author: { id: '4002' }, message_reference: { message_id: 'm20' }, referenced_message: current });
    await waitFor(() => allEvents(store).some(ev => ev.source?.messageId === 'm21'));
    const byId = (id: string) => allEvents(store).find(ev => ev.kind === 'message' && ev.source?.messageId === id)!;
    const held = byId('m20');
    assert.match(observationText(store, [byId('m21')], {}, 300, harness.host.recordFormatters()), new RegExp(`reply to #${held.id.slice(2, 10)}`));
    const name = `Discord image 0 (sky.png) from event ${held.id}`;
    assert.deepEqual(harness.host.images(byId('m21')).map(image => image.viewLabel), [name]);
  } finally { await harness.manager.stop(); store.close(); }
});

test('Discord does not name the held event for a message without words whose embed has changed since', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  try {
    await harness.manager.start();
    const original = { id: 'm30', channel_id: '2001', content: '', embeds: [{ title: 'Old title' }], author: { id: '4001', username: 'alice' }, attachments: [] };
    mock.dispatch('MESSAGE_CREATE', original);
    mock.dispatch('MESSAGE_CREATE', { id: 'm31', channel_id: '2001', content: 'nice', author: { id: '4002' }, message_reference: { message_id: 'm30' }, referenced_message: { ...original, embeds: [{ title: 'New title' }] } });
    await waitFor(() => allEvents(store).some(ev => ev.source?.messageId === 'm31'));
    const reply = allEvents(store).find(ev => ev.kind === 'message' && ev.source?.messageId === 'm31')!;
    const line = observationText(store, [reply], {}, 300, harness.host.recordFormatters());
    assert.match(line, /reply to message m30 \(alice\(4001\): \[embed: New title\]\)/);
    assert.doesNotMatch(line, /Old title/);
  } finally { await harness.manager.stop(); store.close(); }
});

test('built-in Discord REST v10 catalog, multipart drawing:<uuid> uploads, and ADR-0008 failed vs unknown classification', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-discord-upload-'));
  const drawingPath = join(dir, 'sketch.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  writeFileSync(drawingPath, pngBytes);

  // Lightweight media resolver App exercising encodeMedia on the built-in Discord App.
  const fakeDrawingId = 'drawing:11111111-2222-3333-4444-555555555555';
  const resolverReg: BuiltinAppRegistration = {
    manifest: { id: 'test-drawing-resolver', apiVersion: 3, traits: { multiInstance: false, reload: 'hot', essential: false } },
    definition: defineApp({
      id: 'test-drawing-resolver',
      apiVersion: 3,
      setup(ctx) {
        ctx.resolveMedia(value => (value === fakeDrawingId
          ? { data: pngBytes, mimeType: 'image/png', path: drawingPath, filename: 'sketch.png' }
          : undefined));
      },
    }),
  };

  const harness = makeDiscordHarness(store, mock, {
    token: BOT_TOKEN,
    extraBuiltins: [resolverReg],
    extraApps: { 'test-drawing-resolver': { app: 'test-drawing-resolver', enabled: true } },
  });
  try {
    await harness.manager.start();
    const h = harness.bind();

    // Verify frequent vs deferred split (ADR-0023) and reviewTools (readOnly only).
    assert.equal(h.tools.length, DISCORD_OPERATIONS.length);
    for (const op of DISCORD_FREQUENT_OPERATIONS) {
      const tool = h.tools.find(item => item.name === `discord_main__${op}`);
      assert.ok(tool, op);
      assert.equal((tool as { defer?: boolean }).defer, undefined, `${op} should be frequent (not deferred)`);
    }
    const bulkDelete = h.tools.find(item => item.name === 'discord_main__bulkDeleteMessages') as { defer?: boolean };
    assert.equal(bulkDelete.defer, true, 'non-frequent operation should be deferred');
    assert.equal(harness.host.reviewAllowed('discord_main__getChannelMessages'), true);
    assert.equal(harness.host.reviewAllowed('discord_main__createMessage'), false);
    assert.equal(harness.host.endsThought('discord_main__createMessage', { outcome: 'success' }), true);
    assert.equal(harness.host.endsThought('discord_main__createMessage', { outcome: 'failed' }), false);

    // Read-only query records experience provenance.
    const history = await h.run('discord_main__getChannelMessages', { channel_id: '555', limit: 10 });
    assert.ok(history.sourceId);
    assert.equal(history.result[0].content, 'Older message');
    assert.ok(h.thought.sources.has(history.sourceId));

    // Reaction URL-encodes Unicode emoji and handles 204 No Content.
    const reacted = await h.run('discord_main__createReaction', { channel_id: '555', message_id: '800001', emoji: '🔥' });
    assert.equal(reacted.outcome.status, 'success');
    assert.equal(mock.restRequests.at(-1)!.path, '/api/v10/channels/555/messages/800001/reactions/%F0%9F%94%A5/@me');

    // Audit log reason header on deleteMessage.
    const deleted = await h.run('discord_main__deleteMessage', { channel_id: '555', message_id: '800001', audit_log_reason: 'cleanup test' });
    assert.equal(deleted.outcome.status, 'success');
    assert.equal(mock.restRequests.at(-1)!.headers['x-audit-log-reason'], 'cleanup%20test');

    // Multipart upload via drawing:<uuid> -> resolveMedia -> Discord encodeMedia -> FormData with payload_json + files[0].
    const uploaded = await h.run('discord_main__createMessage', {
      channel_id: '555',
      content: 'Here is my sketch',
      files: [fakeDrawingId],
    });
    assert.equal(uploaded.outcome.status, 'success');
    const uploadReq = mock.restRequests.at(-1)!;
    assert.match(String(uploadReq.headers['content-type']), /^multipart\/form-data;/);
    assert.ok(uploadReq.bodyText.includes('name="payload_json"'));
    assert.ok(uploadReq.bodyText.includes('"content":"Here is my sketch"'));
    assert.ok(uploadReq.bodyText.includes('"filename":"sketch.png"'));
    assert.ok(uploadReq.bodyText.includes('name="files[0]"'));
    assert.ok(uploadReq.bodyBuffer.includes(pngBytes));
    // Action ledger keeps compact drawing:<uuid> reference, not file bytes!
    const storedUploadAction = store.actionById(uploaded.outcome.id)!;
    assert.deepEqual(storedUploadAction.args.files, [fakeDrawingId]);

    // Pre-dispatch unreadable file fails definitely without sending HTTP request.
    const countBeforeMissing = mock.restRequests.length;
    const badFile = await h.run('discord_main__createMessage', {
      channel_id: '555',
      files: [{ file: join(dir, 'does-not-exist.png') }],
    });
    assert.equal(badFile.outcome.status, 'failed');
    assert.equal(mock.restRequests.length, countBeforeMissing);

    // ADR-0008: 400/403/404 are definite failures; 500 and dropped connections remain unknown and deduplicate retries.
    mock.state.restOverride = () => ({ status: 403, body: { code: 50013, message: `Missing Permissions (${BOT_TOKEN})` } });
    const forbidden = await h.run('discord_main__createMessage', { channel_id: '555', content: 'denied' });
    assert.equal(forbidden.outcome.status, 'failed');
    assert.ok(!JSON.stringify(forbidden).includes(BOT_TOKEN), 'bot token must be scrubbed from error receipts');

    mock.state.restOverride = () => ({ status: 503, body: { message: 'Service Unavailable' } });
    const countBefore503 = mock.restRequests.length;
    const unknown503 = await h.run('discord_main__createMessage', { channel_id: '555', content: 'maybe-sent' });
    assert.equal(unknown503.outcome.status, 'unknown');
    const retry503 = await h.run('discord_main__createMessage', { channel_id: '555', content: 'maybe-sent' });
    assert.equal(retry503.reused, true);
    assert.equal(mock.restRequests.length, countBefore503 + 1, 'unknown outcome must not be re-dispatched');

    mock.state.restOverride = () => ({ status: 0, drop: true });
    const dropped = await h.run('discord_main__createMessage', { channel_id: '555', content: 'dropped-conn' });
    assert.equal(dropped.outcome.status, 'unknown');
    assert.ok(!JSON.stringify(store.actions()).includes(BOT_TOKEN));
  } finally {
    await harness.manager.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('built-in Discord app exposes static SDK v3 manifest/catalog/credentials, enforces tools.deny, and gates hot reload', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, {
    token: BOT_TOKEN,
    instanceConfig: {
      tools: { allow: '*', deny: ['bulkDeleteMessages', 'executeWebhook'] },
    },
  });

  // Static ADR-0020 registry inspection (built-in Discord follows the exact same contract as external Apps).
  const entry = harness.registry.get('discord');
  assert.ok(entry);
  assert.equal(entry.origin, 'builtin');
  assert.equal(entry.manifest.apiVersion, 3);
  assert.equal(entry.manifest.defaultEnabled, false);
  assert.equal(entry.traits.multiInstance, true);
  assert.equal(entry.traits.reload, 'restart');
  assert.equal(entry.traits.essential, true);
  assert.equal(DISCORD_MANIFEST.apiVersionLabel, DISCORD_API_VERSION);
  assert.equal(DISCORD_API_VERSION, 'discord-rest-v10');
  assert.equal(harness.registry.catalog('discord')?.actions.length, DISCORD_OPERATIONS.length);
  assert.ok(harness.registry.credentialReferences().some(ref => ref.appId === 'discord' && ref.name === 'DISCORD_BOT_TOKEN'));

  try {
    await harness.manager.start();
    const h = harness.bind();

    // reload: 'restart' refuses hot reload cleanly.
    const reload = await harness.manager.reload('discord_main');
    assert.equal(reload.status, 'restart_required');
    assert.equal(reload.restartRequired, true);
    assert.deepEqual(reload.skippedRestartRequired, ['discord_main']);

    assert.ok(h.tools.some(tool => tool.name === 'discord_main__createMessage'));
    assert.ok(!h.tools.some(tool => tool.name === 'discord_main__bulkDeleteMessages'));
    assert.ok(!h.tools.some(tool => tool.name === 'discord_main__executeWebhook'));

    mock.dispatch('MESSAGE_CREATE', {
      id: 'pkg_m1', channel_id: '6001', content: 'ping from built-in test',
      author: { id: '5001', username: 'tester' },
    });
    await waitFor(() => allEvents(store).some(ev => ev.source?.messageId === 'pkg_m1'));
    const reply = await h.run('discord_main__createMessage', { channel_id: '6001', content: 'pong!' });
    assert.equal(reply.outcome.status, 'success');
    assert.equal(harness.host.listInstances({ platform: 'discord' })[0]?.accountId, BOT_ID);
  } finally {
    await harness.manager.stop();
    store.close();
  }
});

test('Discord forget removes history snapshots and their memories, and filters future reads', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const harness = makeDiscordHarness(store, mock, { token: BOT_TOKEN });
  try {
    await harness.manager.start();
    const h = harness.bind();
    const msg = {
      id: '111222333444555666', channel_id: '222333444555666777', guild_id: '123123123123123123',
      content: 'BLUEBIRDMARKER', author: { id: '500111111111111111', username: 'tester' },
    };
    const keep = { ...msg, id: '111222333444555667', content: 'unrelated' };
    const quoted = { ...keep, id: '111222333444555668', referenced_message: msg };
    mock.state.restOverride = req => {
      const path = '/api/v10/channels/' + msg.channel_id;
      if (req.path === path + '/messages/' + msg.id) return { status: 200, body: msg };
      if (req.path === path + '/messages' || req.path === path + '/pins') return { status: 200, body: [msg, keep, quoted] };
      return null;
    };
    mock.dispatch('MESSAGE_CREATE', msg);
    const findOriginal = () => allEvents(store).find(ev => ev.source?.messageId === msg.id);
    await waitFor(() => Boolean(findOriginal()));
    const original = findOriginal()!;
    h.thought.sources.add(original.id);
    h.thought.triggers.add(original.id);
    const { sourceId, result } = await h.run('discord_main__getChannelMessage', {
      channel_id: msg.channel_id, message_id: msg.id,
    });
    assert.equal(result.content, msg.content);
    assert.ok(sourceId);
    store.writeMemory({
      kind: 'experience', title: 'blue bird', content: 'remembered BLUEBIRDMARKER',
      importance: 5, sources: [sourceId],
    }, false);
    const args = { channel_id: msg.channel_id };
    const batch = await h.run('discord_main__getChannelMessages', args);
    assert.equal(batch.result.length, 3);
    const legacy = h.runtime.record('app:discord_main:getPinnedMessages', [quoted]);
    store.bindPlatformAccount('discord_other', { platform: 'discord', accountId: '222222222222222222' });
    const other = h.runtime.record('app:discord_other:getChannelMessage', msg);
    const removed = legacyV04(store).forget(original.id);
    for (const id of [original.id, sourceId, batch.sourceId, legacy.sourceId]) {
      assert.ok(removed.includes(id), id);
      assert.equal(store.event(id), undefined);
    }
    assert.ok(store.event(other.sourceId));
    assert.equal(store.search(msg.content).length, 0);
    h.thought.generation = store.settings().generation;
    h.thought.sources.clear();
    assert.equal((await h.run('discord_main__getChannelMessage', { ...args, message_id: msg.id })).result, null);
    for (const op of ['getChannelMessages', 'getPinnedMessages']) {
      assert.deepEqual((await h.run('discord_main__' + op, args)).result, [keep]);
    }
  } finally {
    await harness.manager.stop();
    store.close();
  }
});

for (const echoState of ['kept', 'expired', 'missing']) test(`forget follows Discord files and quoted copies across restart with a ${echoState} gateway echo`, async t => {
  const mock = await createMockDiscordServer(t);
  const dir = mkdtempSync(join(tmpdir(), 'discord-forget-'));
  const file = join(dir, 'life.sqlite');
  const store = new Store(file);
  const gallery = join(dir, 'pictures');
  const harness = makeDiscordHarness(store, mock, {
    token: BOT_TOKEN,
    extraBuiltins: [createGalleryRegistration({ store, defaultDir: gallery })],
    extraApps: { gallery: { app: 'gallery', enabled: true, settings: { dir: gallery } } },
  });
  try {
    await harness.manager.start();
    const { run, thought } = harness.bind();
    mock.dispatch('GUILD_CREATE', { id: '1001', channels: [{ id: '2001', type: 0, name: 'general' }], threads: [] });
    const { id, root, receipt, bytes } = await drawForDelivery(store, gallery);
    const send = (text: string) => run('discord_main__createMessage', { channel_id: '2001', content: text, files: [id] });
    thought.sources.add(receipt);
    const delivered = (await send(caption)).outcome;
    assert.equal(delivered.status, 'success');
    assert.ok(mock.restRequests.at(-1)!.bodyBuffer.includes(bytes));
    const chat = store.actionById(delivered.id)!.conversation!;
    thought.sources.clear();
    const message = { id: delivered.result.id, channel_id: '2001', guild_id: '1001', content: caption, author: { id: BOT_ID, username: 'artist' } };
    if (echoState !== 'missing') mock.dispatch('MESSAGE_CREATE', message);
    mock.dispatch('MESSAGE_CREATE', {
      ...message, id: '998877', author: { id: '4002', username: 'independent' }, content: 'Keep this reply',
      message_reference: { message_id: message.id, channel_id: '2001' }, referenced_message: message,
    });
    await waitFor(() => !!store.messageById(chat, '998877'));
    const echo = store.messageById(chat, message.id);
    const reply = store.messageById(chat, '998877')!;
    assert.equal(!!echo?.source?.own, echoState !== 'missing');
    const note = (source: string, title: string) => store.writeMemory({
      title, content: title, kind: 'note', importance: 5, sources: [source],
    }, false);
    note(root.id, 'keep source');
    note(receipt, 'keep receipt');
    const diary = echo && echoState === 'kept' ? note(echo.id, caption) : undefined;
    const localTools = (db: Store) => {
      const context = { generation: db.settings().generation, lifeOnly: false, triggers: new Set([reply.id]), sources: new Set([reply.id]) };
      const tools = createTools(syntheticConfig(), db, () => context);
      return async (name: string, args: Record<string, unknown>) => {
        const result = await tools.current().find(tool => tool.name === name)!.execute(crypto.randomUUID(), args);
        const block = result.content[0]!;
        assert.equal(block.type, 'text');
        return JSON.parse(block.text);
      };
    };
    const before = localTools(store);
    assert.ok((await before('read_event', { id: reply.id })).text.includes(caption));
    const quoteDiary = await before('remember', { title: 'quote', content: caption, kind: 'note' });
    assert.deepEqual(store.memory(quoteDiary.id)?.sources, [reply.id]);
    mock.state.restOverride = req => req.method === 'POST' ? { status: 503, body: { message: 'outage' } }
      : req.path.endsWith('/messages/' + message.id) ? { status: 200, body: message } : null;
    const read = () => run('discord_main__getChannelMessage', { channel_id: '2001', message_id: message.id });
    const history = await read();
    assert.equal(history.result.content, caption);
    store.writeMemory({ kind: 'note', title: 'history', content: caption, importance: 5, sources: [history.sourceId] }, false);
    const uncertain = (await send(caption + ' uncertain')).outcome;
    assert.equal(uncertain.status, 'unknown');
    const old = store.actionById(uncertain.id)!;
    assert.ok(store.db.prepare('SELECT 1 FROM sources WHERE owner_id=? AND source_id=?').get(old.id, id));
    // Exercise the pre-upgrade ledger path independently of the new normalized edge.
    store.db.prepare('DELETE FROM sources WHERE owner_id=?').run(old.id);
    while (store.pending()) store.acknowledge(store.claim(50)!.batchId);
    if (echoState === 'expired') store.retain(90, Date.now() + 91 * 86_400_000);
    assert.equal(!!store.messageById(chat, message.id), echoState === 'kept');
    assert.ok(store.event(reply.id) && store.memory(quoteDiary.id));
    assert.ok(store.db.prepare('SELECT id FROM memories_fts WHERE memories_fts MATCH ?').get(caption));
    const plan = legacyV04(store).forgetPreview(root.id);
    if (diary && echo) assert.ok(plan.affectedIds.includes(echo.id) && plan.affectedIds.includes(diary.id));
    assert.ok(plan.affectedIds.includes(quoteDiary.id));
    assert.ok(plan.affectedIds.includes(history.sourceId));
    assert.ok(!plan.affectedIds.includes(reply.id));
    legacyV04(store).forget(root.id, { planVersion: plan.planVersion, deleteDrawings: true });
    assert.equal(store.messageById(chat, message.id), undefined);
    thought.generation = store.settings().generation;
    assert.equal((await read()).result, null);
    assert.equal(store.event(reply.id)!.text, 'Keep this reply');
    assert.ok(!JSON.stringify(store.event(reply.id)).includes(caption));
    assert.equal(store.beginAction('repeat', old.kind, old.args, []).fresh, false);
    assert.equal(store.actionById(old.id)?.status, 'unknown');
    assert.equal(store.actionById(old.id)?.fingerprint, old.fingerprint);
    assert.ok(!new ChatRecord(store, chat, {}, undefined, undefined, harness.host.recordFormatters()).page(0, 30).text.includes(caption));
    await harness.manager.stop();
    store.close();
    await checkReopenedDelivery(file, [delivered.id, old.id], chat);
    const check = new Store(file);
    try {
      const after = localTools(check);
      assert.ok(!(await after('read_event', { id: reply.id })).text.includes(caption));
      assert.ok(!JSON.stringify(await after('recall', { query: caption })).includes(caption));
      assert.equal(check.db.prepare('SELECT id FROM memories_fts WHERE memories_fts MATCH ?').get(caption), undefined);
      assert.equal(check.messageById(chat, message.id), undefined);
      if (diary) assert.equal(check.memory(diary.id), undefined);
      assert.equal(check.memory(quoteDiary.id), undefined);
      assert.equal(check.event(reply.id)?.text, 'Keep this reply');
      assert.ok(!JSON.stringify(check.event(reply.id)).includes(caption));
      if (echo) assert.equal(check.receive(echo), undefined);
      const late = check.receive({ ...reply, key: crypto.randomUUID() })!;
      assert.equal(late.text, reply.text);
      assert.ok(!JSON.stringify(late).includes(caption));
    } finally { check.close(); }
  } finally {
    if (store.db.isOpen) { await harness.manager.stop(); store.close(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

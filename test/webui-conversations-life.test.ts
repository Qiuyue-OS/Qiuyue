import type { ChatContent } from '../src/app-sdk.js';
import { migrateChatHistory } from '../src/chat-migration.js';
import { writeActionMessage } from '../src/store/messages.js';
import { qqBotContent } from '../packages/qq-bot/display.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleControl, serveControl } from '../src/control.js';
import { Store } from '../src/store.js';
import { initStoreSchema } from '../src/store/schema.js';
import { OPENING_LIFE_WAKES } from '../src/domain.js';
import { conversationRef, personRef } from '../src/identity.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { WebUi, type WebUiOptions } from '../src/webui/server.js';
import { encodeConversationKey } from '../src/webui/conversations-life.js';
import { installStaticPackageApp } from './packaged-apps.js';
import { installStaticMockQqApp } from './mock-qq-app.js';

const TOKEN = 'test-webui-token-synthetic-only';

interface TestEnv {
  dir: string;
  configPath: string;
  dbPath: string;
  drawingsDir: string;
  credsPath: string;
  url: string;
  webui: WebUi;
  close: () => Promise<void>;
  req: (path: string, init?: RequestInit & { auth?: 'operator' | 'none' | string }) => Promise<{ status: number; json: any; headers: Headers }>;
  writeConfig: (mutate: (cfg: Record<string, any>) => void) => void;
}

function makeBaseConfig(dir: string, dbPath: string, drawingsDir: string, credsPath: string) {
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  return {
    ...base,
    uiLanguage: 'en',
    database: dbPath,
    socket: join(dir, 'control.sock'),
    credentialsFile: credsPath,
    personaFile: join(dir, 'persona.md'),
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'apps-data'),
    embedding: { ...base.embedding, enabled: false },
    apps: {
      local_main: {
        app: 'local-chat',
        enabled: true,
        accountId: 'desk',
        settings: { defaultRoom: 'main', defaultSenderId: 'owner', defaultSenderName: 'Owner', maxHistory: 200 },
      },
      qq_day: {
        app: 'qq-bot',
        enabled: true,
        accountId: '10001',
        settings: { receive: 'websocket', authMode: 'static' },
      },
      qq_studio: {
        app: 'qq-bot',
        enabled: true,
        accountId: '10002',
        settings: { receive: 'websocket', authMode: 'static' },
      },
      discord_main: {
        app: 'discord',
        enabled: true,
        accountId: '200011234567890123',
        settings: {},
      },
      tg_main: {
        app: 'telegram',
        enabled: true,
        accountId: '30001',
        settings: {},
      },
      qq_disabled: {
        app: 'qq-bot',
        enabled: false,
        accountId: '99999',
        settings: {},
      },
      drawing: {
        app: 'drawing',
        enabled: true,
        settings: { dir: drawingsDir, baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-1' },
      },
    },
  };
}

async function createEnv(options: WebUiOptions = {}): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-conv-life-'));
  const dbPath = join(dir, 'life.sqlite');
  const drawingsDir = join(dir, 'drawings');
  const credsPath = join(dir, 'credentials.json');
  const configPath = join(dir, 'config.json');
  mkdirSync(drawingsDir, { recursive: true });
  const appsDir = join(dir, 'apps');
  mkdirSync(appsDir, { recursive: true });
  for (const appId of ['local-chat', 'qq-bot', 'discord', 'telegram']) {
    installStaticPackageApp(appsDir, appId);
  }
  mkdirSync(join(dir, 'apps-data'), { recursive: true });
  writeFileSync(join(dir, 'persona.md'), '# Qiuyue\nA synthetic test persona.\n', 'utf8');
  writeFileSync(credsPath, JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-synthetic-secret-value-999' }, changes: [] }), 'utf8');

  const cfg = makeBaseConfig(dir, dbPath, drawingsDir, credsPath);
  writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');

  const db = new DatabaseSync(dbPath);
  initStoreSchema(db, true);
  db.close();

  const webui = new WebUi(configPath, TOKEN, WebUi.paths(configPath), options);
  const server = await webui.listen('127.0.0.1', 0);
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}`;

  const req: TestEnv['req'] = async (path, init = {}) => {
    const auth = init.auth ?? 'operator';
    const headers = new Headers(init.headers);
    if (auth === 'operator') headers.set('cookie', `qiuyue_webui=${encodeURIComponent(TOKEN)}`);
    else if (auth !== 'none') headers.set('cookie', auth);
    const res = await fetch(`${url}${path}`, { ...init, headers });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, headers: res.headers };
  };

  return {
    dir,
    configPath,
    dbPath,
    drawingsDir,
    credsPath,
    url,
    webui,
    req,
    writeConfig: mutate => {
      const next = makeBaseConfig(dir, dbPath, drawingsDir, credsPath);
      mutate(next);
      writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
    },
    close: async () => {
      webui.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function enableQq(env: TestEnv) {
  installStaticMockQqApp(join(env.dir, 'apps'));
  env.writeConfig(cfg => {
    cfg.apps.qq_main = { app: 'snowluma', enabled: true, accountId: '12345', settings: {} };
  });
}

function insertEvent(db: DatabaseSync, opts: {
  id: string;
  key?: string;
  kind?: string;
  at: number;
  text: string;
  conversation?: string | null;
  actor?: string | null;
  source?: Record<string, any> | null;
  payload?: Record<string, any>;
  content?: ChatContent;
  quote?: string;
}) {
  db.prepare(`
    INSERT INTO events(id, source_key, kind, at, text, payload, status, received_at, addressed, source, conversation_ref, actor_ref, ambient_flag)
    VALUES (?, ?, ?, ?, ?, ?, 'processed', ?, 0, ?, ?, ?, 0)
  `).run(
    opts.id,
    opts.key ?? `key:${opts.id}`,
    opts.kind ?? 'message',
    opts.at,
    opts.text,
    JSON.stringify(opts.payload ?? {}),
    opts.at,
    opts.source === null ? null : JSON.stringify({ ...opts.source,
      ...(opts.quote && { message: { type: 'message', quotes: [{ messageId: opts.quote }] } }) }),
    opts.conversation ?? null,
    opts.actor ?? null,
  );
  if (opts.content) db.prepare('UPDATE events SET chat_content=? WHERE id=?').run(JSON.stringify(opts.content), opts.id);
}

function insertAction(db: DatabaseSync, opts: {
  id: string;
  kind: string;
  at: number;
  conversation?: string | null;
  status: 'success' | 'failed' | 'unknown' | 'pending';
  args?: Record<string, any>;
  result?: Record<string, any> | null;
  chatAction?: number | null;
  content?: ChatContent | null;
  quote?: string;
}) {
  db.prepare(`
    INSERT INTO actions(id, action_key, fingerprint, kind, args, source_ids, status, result, created_at, conversation, chat_action)
    VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)
  `).run(
    opts.id,
    `akey:${opts.id}`,
    `fp:${opts.id}`,
    opts.kind,
    JSON.stringify(opts.args ?? {}),
    opts.status,
    opts.result === null ? null : JSON.stringify(opts.result ?? {}),
    opts.at,
    opts.conversation ?? null,
    opts.chatAction ?? 1,
  );
  const text = opts.args?.text ?? opts.args?.content;
  const content = opts.content === undefined && typeof text === 'string' ? { body: [text] } : opts.content;
  if (content) db.prepare('UPDATE actions SET chat_content=? WHERE id=?').run(JSON.stringify(content), opts.id);
  if (opts.quote) writeActionMessage(db, opts.id, { instance: opts.kind.split('__')[0]!, effect: 'send',
    quotes: [{ messageId: opts.quote }], ids: [String(opts.result?.message_id)] });
}

async function pairLife(env: TestEnv) {
  const issued = await env.req('/api/life-access/issue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'Phone' }),
  });
  assert.equal(issued.status, 200);
  const redeemRes = await fetch(`${env.url}/chat/connect`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.url },
    body: `code=${encodeURIComponent(issued.json.code)}`,
  });
  assert.equal(redeemRes.status, 303);
  return redeemRes.headers.get('set-cookie')!.split(';')[0]!;
}

test('Life exposes only the coarse unavailable phase for model_unavailable, even to the paired browser', async t => {
  const env = await createEnv();
  t.after(env.close);
  const auth = await pairLife(env);
  const read = async (auth: string) => {
    const result = await env.req('/api/life', { auth });
    assert.equal(result.status, 200);
    return result.json;
  };
  const limited = await read(auth);
  const operator = await read('operator');
  t.mock.method(env.webui.mirror, 'snapshot', () => ({
    type: 'snapshot', connected: true, message: 'private error', items: [],
    status: {
      model: 'private provider', activity: 'private work', modelCallsToday: 42, cost: 12,
      health: { state: 'model_unavailable', category: 'auth', since: 100, resumesAt: 800, quarantined: 7 },
    },
  }));
  for (const [session, baseline] of [[auth, limited], ['operator', operator]]) {
    assert.deepEqual(await read(session), {
      revision: baseline.revision, viewKey: baseline.viewKey, name: 'Qiuyue', lang: 'en', phase: 'unavailable',
      configured: true, operator: session === 'operator', messages: [], stories: [],
    });
  }
  assert.equal((await env.req('/api/life/welcome')).json.phase, 'unavailable');
  const denied = await env.req('/api/not-a-route', { auth });
  assert.equal(denied.status, 403);
  assert.deepEqual((await env.req('/api/events/quarantined', { auth })).json, denied.json);
});

test('empty Local Chat default DM is pinned, unconfigured/disabled excluded, non-GET 405, auth 401/403', async () => {
  const env = await createEnv();
  try {
    const paths = [
      '/api/conversations', '/api/life-feed', '/api/conversations/room/images/token',
      `/api/conversations/${encodeConversationKey(['local', 'local_main', 'desk', 'private', 'main'])}/messages`,
    ];
    // Anonymous -> 401
    for (const path of paths) {
      const r = await env.req(path, { auth: 'none' });
      assert.equal(r.status, 401, path);
    }

    // Limited Life session -> 403
    const lifeCookie = await pairLife(env);
    for (const path of paths) {
      const r = await env.req(path, { auth: lifeCookie });
      assert.equal(r.status, 403, `Limited Life must be blocked from ${path}`);
    }

    for (const operation of ['', '/retry', '/dismiss']) {
      const denied = await env.req('/api/events/quarantined' + operation, {
        auth: lifeCookie, method: operation ? 'POST' : 'GET',
        ...(operation && { headers: { 'content-type': 'application/json', origin: env.url }, body: JSON.stringify({ id: 'e:test' }) }),
      });
      assert.equal(denied.status, 403);
    }

    // Non-GET -> 405
    for (const path of paths) {
      const r = await env.req(path, { method: 'POST' });
      assert.equal(r.status, 405, `POST ${path} must return 405`);
    }

    // Pinned Local Chat default DM with empty history
    const list = await env.req('/api/conversations');
    assert.equal(list.status, 200);
    assert.equal(list.json.items.length, 1);
    const mainItem = list.json.items[0];
    assert.equal(mainItem.platform, 'local');
    assert.equal(mainItem.pinned, true);
    assert.equal(mainItem.readOnly, false);
    assert.equal(mainItem.lastAt, null);
    assert.equal(mainItem.snippet, null);
    assert.deepEqual(mainItem.capabilities, { canSend: true, canUpload: true, canXray: true });

    // Disabled/unknown instance key -> 404
    const disabledKey = encodeConversationKey(['qqbot', 'qq_disabled', '99999', 'group', '108']);
    assert.equal((await env.req(`/api/conversations/${disabledKey}/messages`)).status, 404);
    assert.equal((await env.req('/api/conversations/not-base64!!!/messages')).status, 404);
  } finally {
    await env.close();
  }
});

test('Case 1 & 2: cross-account same-name/same-ID collision, secret scrubbing, QQ dms:<id>, external read-only', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const qqDayGroup = conversationRef({ platform: 'qqbot', accountId: '10001' }, 'group', '108');
    const qqStudioGroup = conversationRef({ platform: 'qqbot', accountId: '10002' }, 'group', '108');
    const qqDayDm = conversationRef({ platform: 'qqbot', accountId: '10001' }, 'private', 'dms:555');
    const qqStudioDm = conversationRef({ platform: 'qqbot', accountId: '10002' }, 'private', 'dms:555');
    const discordGroup = conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', '777');
    const tgGroup = conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '888');

    // Identical display name & room ID across two QQ accounts with interleaved timestamps
    insertEvent(db, {
      id: 'e:qq1-g1', content: { body: ['Day group secret=sk-synthetic-secret-value-999 https://cdn.example.com/a.png?token=TOPSECRET'],
        attachments: [{ kind: 'image', target: 'https://cdn.example.com/secret.png?sig=DO_NOT_LEAK' }] }, at: 1000, text: 'Day group secret=sk-synthetic-secret-value-999 https://cdn.example.com/a.png?token=TOPSECRET',
      conversation: qqDayGroup, actor: personRef('qqbot', 'alice'),
      source: { instance: 'qq_day', platform: 'qqbot', accountId: '10001', conversation: qqDayGroup, conversationName: 'Same Club', actorName: 'Alice', own: false, messageId: 'm1' },
      payload: { d: { attachments: [{ filename: 'pic.png', content_type: 'image/png', url: 'https://cdn.example.com/secret.png?sig=DO_NOT_LEAK' }] } },
    });
    insertEvent(db, {
      id: 'e:qq2-g1', at: 1100, text: 'Studio group message',
      conversation: qqStudioGroup, actor: personRef('qqbot', 'bob'),
      source: { instance: 'qq_studio', platform: 'qqbot', accountId: '10002', conversation: qqStudioGroup, conversationName: 'Same Club', actorName: 'Bob', own: false, messageId: 'm1' },
    });
    insertAction(db, {
      id: 'a:qq1-unknown', kind: 'qq_day__sendGroupMessage', at: 1200, conversation: qqDayGroup, status: 'unknown',
      args: { content: 'Unconfirmed reply sk-synthetic-secret-value-999' },
      result: { message: 'timeout' },
    });
    insertEvent(db, {
      id: 'e:qq1-dm', at: 1300, text: 'Day DM with colon roomId',
      conversation: qqDayDm, actor: personRef('qqbot', 'alice'),
      source: { instance: 'qq_day', platform: 'qqbot', accountId: '10001', conversation: qqDayDm, conversationName: 'Same DM', actorName: 'Alice', own: false },
    });
    insertEvent(db, {
      id: 'e:qq2-dm', at: 1400, text: 'Studio DM with colon roomId',
      conversation: qqStudioDm, actor: personRef('qqbot', 'alice'),
      source: { instance: 'qq_studio', platform: 'qqbot', accountId: '10002', conversation: qqStudioDm, conversationName: 'Same DM', actorName: 'Alice', own: false },
    });
    // Cross-platform person_link must NOT merge rooms
    db.prepare('INSERT INTO person_links(person_a, person_b, created_at) VALUES (?, ?, ?)').run(
      personRef('discord', 'alice'), personRef('qqbot', 'alice'), 1000,
    );
    insertEvent(db, {
      id: 'e:dc-1', at: 1500, content: { body: ['Discord channel hello'], attachments: [{ kind: 'image', filename: 'cat.jpg', mimeType: 'image/jpeg' }] }, text: 'Discord channel hello',
      conversation: discordGroup, actor: personRef('discord', 'alice'),
      source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: discordGroup, conversationName: 'Darkroom', actorName: 'AliceDC', own: false },
      payload: { d: { attachments: [{ filename: 'cat.jpg', content_type: 'image/jpeg', url: 'https://cdn.discordapp.com/attachments/1/2/cat.jpg?ex=1&is=2&hm=SECRET' }] } },
    });
    insertEvent(db, {
      id: 'e:tg-1', at: 1600, content: { body: ['Telegram group hello'], attachments: [{ kind: 'image', mimeType: 'image/jpeg' }] }, text: 'Telegram group hello',
      conversation: tgGroup, actor: personRef('telegram', 'song'),
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: tgGroup, conversationName: 'Garden', actorName: 'Song', own: false },
      payload: { message: { photo: [{ file_id: 'bot_secret_file_id' }] } },
    });
    db.close();

    const list = await env.req('/api/conversations');
    assert.equal(list.status, 200);
    const bodyText = JSON.stringify(list.json);
    assert.ok(!bodyText.includes('sk-synthetic-secret-value-999'), 'secret must be scrubbed');
    assert.ok(!bodyText.includes('DO_NOT_LEAK'), 'signed URL must not leak');
    assert.ok(!bodyText.includes('TOPSECRET'), 'query token must not leak');
    assert.ok(!bodyText.includes('SECRET'), 'Discord HMAC must not leak');

    const keys = new Set(list.json.items.map((x: any) => x.key));
    assert.equal(keys.size, list.json.items.length, 'all composite keys must be unique');

    const dayGroupKey = encodeConversationKey(['qqbot', 'qq_day', '10001', 'group', '108']);
    const studioGroupKey = encodeConversationKey(['qqbot', 'qq_studio', '10002', 'group', '108']);
    const dayDmKey = encodeConversationKey(['qqbot', 'qq_day', '10001', 'private', 'dms:555']);
    const studioDmKey = encodeConversationKey(['qqbot', 'qq_studio', '10002', 'private', 'dms:555']);

    // Check unknown delivery state NEVER reports success
    const dayGroupItem = list.json.items.find((x: any) => x.key === dayGroupKey);
    assert.equal(dayGroupItem.readOnly, true);
    assert.equal(dayGroupItem.avatarUrl, undefined, 'a QQ Bot OpenID is never a QQ number');
    assert.equal(dayGroupItem.snippet.deliveryState, 'unknown');
    assert.equal(dayGroupItem.snippet.text, null);

    // Check strict isolation in messages endpoint
    const dayMsgs = await env.req(`/api/conversations/${dayGroupKey}/messages`);
    assert.equal(dayMsgs.status, 200);
    const dayText = JSON.stringify(dayMsgs.json);
    assert.ok(dayText.includes('Day group'));
    assert.ok(!dayText.includes('Studio group'));
    assert.ok(!dayText.includes('sk-synthetic-secret-value-999'));
    assert.ok(!dayText.includes('DO_NOT_LEAK'));
    assert.ok(!dayText.includes('TOPSECRET'));
    assert.equal(dayMsgs.json.items[0].media[0].available, false);
    assert.equal(dayMsgs.json.items[0].media[0].reason, 'external_media_unavailable');
    assert.equal(dayMsgs.json.items[0].media[0].url, undefined);
    assert.equal(dayMsgs.json.items[1].delivery.status, 'unknown');
    assert.equal(dayMsgs.json.items[1].delivery.needsVerification, true);

    const studioMsgs = await env.req(`/api/conversations/${studioGroupKey}/messages`);
    assert.equal(studioMsgs.status, 200);
    assert.equal(studioMsgs.json.items.length, 1);
    assert.equal(studioMsgs.json.items[0].text, 'Studio group message');

    // Colon roomId dms:555 works seamlessly without path-splitting issues
    const dayDmMsgs = await env.req(`/api/conversations/${dayDmKey}/messages`);
    assert.equal(dayDmMsgs.status, 200);
    assert.equal(dayDmMsgs.json.items[0].text, 'Day DM with colon roomId');
    const studioDmMsgs = await env.req(`/api/conversations/${studioDmKey}/messages`);
    assert.equal(studioDmMsgs.status, 200);
    assert.equal(studioDmMsgs.json.items[0].text, 'Studio DM with colon roomId');
  } finally {
    await env.close();
  }
});

test('full /api/conversations pagination, pinned page-1-only, filter-scoped cursor & search past page 1', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    for (let i = 1; i <= 25; i++) {
      const ref = conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', String(1000 + i));
      insertEvent(db, {
        id: `e:bulk-${i}`, at: 1000 + i * 10, text: `msg ${i}`,
        conversation: ref, actor: personRef('discord', 'u1'),
        source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: ref, conversationName: i === 1 ? 'Ancient Needle Room' : `Room ${i}`, actorName: 'U1', own: false },
      });
    }
    db.close();

    // Walk all pages with limit=10
    const p1 = await env.req('/api/conversations?limit=10');
    assert.equal(p1.status, 200);
    assert.equal(p1.json.items.length, 10);
    assert.equal(p1.json.hasMore, true);
    assert.equal(p1.json.items[0].pinned, true);
    assert.equal(p1.json.items.filter((x: any) => x.pinned).length, 1);

    const p2 = await env.req(`/api/conversations?limit=10&before=${encodeURIComponent(p1.json.nextBefore)}`);
    assert.equal(p2.status, 200);
    assert.equal(p2.json.items.filter((x: any) => x.pinned).length, 0, 'pinned DM must NOT repeat on page 2');

    const p3 = await env.req(`/api/conversations?limit=10&before=${encodeURIComponent(p2.json.nextBefore)}`);
    assert.equal(p3.status, 200);
    assert.equal(p3.json.hasMore, false);
    assert.equal(p3.json.items.filter((x: any) => x.pinned).length, 0);

    const allKeys = [...p1.json.items, ...p2.json.items, ...p3.json.items].map((x: any) => x.key);
    assert.equal(allKeys.length, 26); // 25 discord + 1 pinned local DM
    assert.equal(new Set(allKeys).size, 26, 'no duplicate conversations across pages');

    // Searching an older target past page 1 finds it immediately
    const search = await env.req('/api/conversations?q=Ancient%20Needle');
    assert.equal(search.status, 200);
    assert.equal(search.json.items.length, 1);
    assert.equal(search.json.items[0].displayName, 'Ancient Needle Room');

    // Filter-scoped cursor rejects filter switch
    const mismatch = await env.req(`/api/conversations?limit=10&platform=discord&before=${encodeURIComponent(p1.json.nextBefore)}`);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'revision_mismatch');
  } finally {
    await env.close();
  }
});

test('pause and a backfilled message leave an existing history cursor usable', async t => {
  const env = await createEnv();
  t.after(env.close);
  const store = new Store(env.dbPath);
  t.after(() => store.close());
  const ref = 'local:desk:private:main';
  const add = (n: number) => insertEvent(store.db, {
    id: 'e:page-' + n, at: n * 1000, text: 'Message ' + n, conversation: ref, actor: 'local:user:owner',
    source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: ref, own: false },
  });
  add(1); add(3);
  const key = encodeConversationKey(['local', 'local_main', 'desk', 'private', 'main']);
  const url = '/api/conversations/' + key + '/messages?limit=1';
  const first = await env.req(url);
  const more = url + '&before=' + first.json.nextBefore + '&revision=' + first.json.revision;
  handleControl(store, { args: ['pause'] });
  assert.equal((await env.req(more)).json.items[0].text, 'Message 1');
  handleControl(store, { args: ['resume'] });
  add(2);
  assert.equal((await env.req(more)).json.items[0].text, 'Message 2');
});

test('Case 3: zero false-409 on live appends vs deterministic 409/404 on forget, config, DB swap, same-path restore', async () => {
  const env = await createEnv();
  try {
    const refA = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    const refB = conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', '500');
    const keyA = encodeConversationKey(['local', 'local_main', 'desk', 'private', 'main']);

    const db = new DatabaseSync(env.dbPath);
    for (let i = 1; i <= 10; i++) {
      insertEvent(db, {
        id: `e:a-${i}`, at: 1000 + i * 10, text: `hello ${i}`,
        conversation: refA, actor: personRef('local', 'owner'),
        source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: refA, actorName: 'Owner', own: false, messageId: `lm-${i}` },
      });
    }
    db.close();

    // Save a backup BEFORE further changes
    const backupPath = join(env.dir, 'backup-old.sqlite');
    copyFileSync(env.dbPath, backupPath);

    // Fetch page 1
    const page1 = await env.req(`/api/conversations/${keyA}/messages?limit=4`);
    assert.equal(page1.status, 200);
    assert.equal(page1.json.hasMore, true);
    const rev1 = page1.json.revision;
    const cursor1 = page1.json.nextBefore;

    // Normal live appends in SAME conversation AND ANOTHER conversation -> NO false-409 & revision unchanged!
    const db2 = new DatabaseSync(env.dbPath);
    insertEvent(db2, {
      id: 'e:a-11', at: 5000, text: 'new message in SAME room',
      conversation: refA, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: refA, actorName: 'Owner', own: false, messageId: 'lm-11' },
    });
    insertEvent(db2, {
      id: 'e:b-1', at: 5100, text: 'new message in OTHER room',
      conversation: refB, actor: personRef('discord', 'u1'),
      source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: refB, actorName: 'U1', own: false },
    });
    db2.close();

    const page2Live = await env.req(`/api/conversations/${keyA}/messages?limit=4&before=${encodeURIComponent(cursor1)}&revision=${encodeURIComponent(rev1)}`);
    assert.equal(page2Live.status, 200, 'live appends must NOT trigger 409');
    assert.equal(page2Live.json.revision, rev1, 'revision must stay stable on normal appends');

    // (a) forgetSeq bump -> 409
    const dbForget = new DatabaseSync(env.dbPath);
    dbForget.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('forgetSeq','1')").run();
    dbForget.close();
    const afterForget = await env.req(`/api/conversations/${keyA}/messages?limit=4&before=${encodeURIComponent(cursor1)}&revision=${encodeURIComponent(rev1)}`);
    assert.equal(afterForget.status, 409);
    assert.equal(afterForget.json.code, 'revision_mismatch');

    // Reset forgetSeq & get a fresh cursor before backup restore test
    const fresh1 = await env.req(`/api/conversations/${keyA}/messages?limit=4`);
    assert.equal(fresh1.status, 200);
    const freshCursor = fresh1.json.nextBefore;

    // (b) In-place same-path, same-ID backup restore (overwrite exact file path!)
    rmSync(env.dbPath + '-wal', { force: true });
    rmSync(env.dbPath + '-shm', { force: true });
    copyFileSync(backupPath, env.dbPath);
    const afterInPlaceRestore = await env.req(`/api/conversations/${keyA}/messages?limit=4&before=${encodeURIComponent(freshCursor)}`);
    assert.equal(afterInPlaceRestore.status, 409, 'in-place backup restore must invalidate old cursor');

    // (c) Atomic rename DB swap
    const fresh2 = await env.req(`/api/conversations/${keyA}/messages?limit=4`);
    const freshCursor2 = fresh2.json.nextBefore;
    const swapTmp = join(env.dir, 'swap.sqlite');
    copyFileSync(backupPath, swapTmp);
    rmSync(env.dbPath + '-wal', { force: true });
    rmSync(env.dbPath + '-shm', { force: true });
    renameSync(swapTmp, env.dbPath);
    const afterSwap = await env.req(`/api/conversations/${keyA}/messages?limit=4&before=${encodeURIComponent(freshCursor2)}`);
    assert.equal(afterSwap.status, 409, 'atomic DB swap must invalidate old cursor');

    // (d) Disable instance -> 404
    env.writeConfig(cfg => { cfg.apps.local_main.enabled = false; });
    const afterDisable = await env.req(`/api/conversations/${keyA}/messages?limit=4`);
    assert.equal(afterDisable.status, 404);
  } finally {
    await env.close();
  }
});

test('Case 4: mixed drawings (chat-commissioned, async edit under life wake, spontaneous, legacy) & pre-LIMIT filtering', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const gallery = new DrawingLibrary(db, env.drawingsDir);
    gallery.initialize();

    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    insertEvent(db, {
      id: 'e:chat-req', at: 1000, text: 'Draw a cat for me',
      conversation: chatRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
    });
    insertEvent(db, {
      id: 'e:life-wake-1', kind: 'wake', at: 2000, text: 'Free time',
      payload: { wakeKind: 'life', freeTime: true },
    });
    insertEvent(db, {
      id: 'e:life-wake-2', kind: 'wake', at: 3000, text: 'Free time again',
      payload: { wakeKind: 'life', freeTime: true },
    });

    const idChat = 'drawing:11111111-1111-4111-8111-111111111111';
    const idAsyncEdit = 'drawing:22222222-2222-4222-8222-222222222222';
    const idAuto = 'drawing:33333333-3333-4333-8333-333333333333';
    const idLegacy = 'drawing:44444444-4444-4444-8444-444444444444';

    const saveWork = (id: string, title: string, createdAt: number, sources: any[], references: any[] = []) => {
      db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(id, JSON.stringify({
        id, title, description: `${title} desc`, prompt: 'p', tags: [], note: '', createdAt,
        timeSource: 'generation', sources, references, favorite: false, archived: false,
        extension: 'png', bytes: 123, revision: 1,
      }));
    };

    // (a) Chat-commissioned drawing
    saveWork(idChat, 'Chat Cat', 1100, [{ id: 'e:chat-req', conversation: chatRef, at: 1000 }]);
    // (b) Async edit of chat-commissioned drawing triggered during a LIFE wake!
    saveWork(idAsyncEdit, 'Edited Chat Cat', 3100, [{ id: 'e:life-wake-2', at: 3000 }], [{ drawingId: idChat }]);
    // (c) Spontaneous autonomous drawing
    saveWork(idAuto, 'After The Rain', 2100, [{ id: 'e:life-wake-1', at: 2000 }]);
    // (d) Legacy drawing with empty sources
    saveWork(idLegacy, 'Mystery Legacy', 2500, []);

    // Flood 100 newer chat messages AFTER the autonomous drawing
    for (let i = 0; i < 100; i++) {
      insertEvent(db, {
        id: `e:flood-${i}`, at: 10_000 + i, text: `chat spam ${i}`,
        conversation: chatRef, actor: personRef('local', 'owner'),
        source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
      });
    }
    // Un-evidenced historical online reading event -> must stay OUT
    insertEvent(db, {
      id: 'e:legacy-read', kind: 'app:rss:read', at: 11_000, text: '{}',
      payload: { result: { title: 'Unprovenanced Article' } },
    });
    // Autonomous diary note (pure life-wake source) -> MUST appear
    db.prepare(`INSERT INTO memories(id, kind, title, content, importance, subjects, conversations_json, fictional, active, created_at)
      VALUES ('m:diary-1', 'note', 'Winter Diary', 'Quiet day', 3, '[]', '[]', 0, 1, 2200)`).run();
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('m:diary-1', 'e:life-wake-1')").run();
    // Chat-sourced diary note -> must stay OUT
    db.prepare(`INSERT INTO memories(id, kind, title, content, importance, subjects, conversations_json, fictional, active, created_at)
      VALUES ('m:diary-chat', 'note', 'Chat Note', 'From chat', 3, '[]', '[]', 0, 1, 2300)`).run();
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('m:diary-chat', 'e:chat-req')").run();
    db.close();

    const overview = await env.req('/api/life-feed?limit=4');
    assert.equal(overview.status, 200);
    const ids = overview.json.items.map((x: any) => x.id);
    assert.deepEqual(ids, ['m:diary-1', idAuto], 'ONLY spontaneous drawing and autonomous diary may appear');

    const creates = await env.req('/api/life-feed?category=create&limit=20');
    assert.equal(creates.status, 200);
    assert.deepEqual(creates.json.items.map((x: any) => x.id), [idAuto]);
    assert.equal(creates.json.items[0].media.thumbnailUrl, `/api/gallery/${encodeURIComponent(idAuto)}/image?thumbnail=true`);

    const reads = await env.req('/api/life-feed?category=read&limit=20');
    assert.equal(reads.status, 200);
    assert.equal(reads.json.items.length, 0, 'un-evidenced historical reads stay out');
  } finally {
    await env.close();
  }
});

test('large-history bounded query plan & fast latency on 2,000+ events', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const rooms = [
      conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', '100'),
      conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', '200'),
      conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '300'),
    ];
    db.exec('BEGIN');
    for (let i = 0; i < 2100; i++) {
      const ref = rooms[i % rooms.length]!;
      const inst = ref.startsWith('discord:') ? 'discord_main' : 'tg_main';
      insertEvent(db, {
        id: `e:perf-${i}`, at: 100_000 + i, text: `perf msg ${i}`,
        conversation: ref, actor: personRef(ref.split(':')[0]!, 'u1'),
        source: { instance: inst, platform: ref.split(':')[0]!, accountId: ref.split(':')[1]!, conversation: ref, own: false },
      });
    }
    db.exec('COMMIT');

    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT DISTINCT conversation_ref FROM events WHERE conversation_ref>=? AND conversation_ref<? AND kind='message'`)
      .all('discord:200011234567890123:', 'discord:200011234567890123;');
    const detail = JSON.stringify(plan);
    assert.ok(detail.includes('event_conversation'), `expected index scan on event_conversation, got: ${detail}`);
    db.close();

    const t0 = performance.now();
    const list = await env.req('/api/conversations?limit=40');
    const dtList = performance.now() - t0;
    assert.equal(list.status, 200);
    assert.equal(list.json.items.length, 4); // 3 populated + 1 pinned local DM

    const key = encodeConversationKey(['discord', 'discord_main', '200011234567890123', 'channel', '100']);
    const t1 = performance.now();
    const msgs = await env.req(`/api/conversations/${key}/messages?limit=20`);
    const dtMsgs = performance.now() - t1;
    assert.equal(msgs.status, 200);
    assert.equal(msgs.json.items.length, 20);
    assert.equal(msgs.json.hasMore, true);
    assert.ok(dtList < 2000 && dtMsgs < 2000, `bounded queries should be fast (list=${dtList}ms, msgs=${dtMsgs}ms)`);
  } finally {
    await env.close();
  }
});

test('Bug 1, 2, 3 regressions: event-ref derived drawing, occurred autonomous rest, outgoing voice delta_ms', async () => {
  const env = await createEnv();
  try {
    // Enable voice-tts static manifest so authorized voice URLs resolve via legacy fallback in temp dir.
    const voiceDir = join(env.dir, 'apps', 'voice-tts');
    mkdirSync(voiceDir, { recursive: true });
    installStaticPackageApp(join(env.dir, 'apps'), 'voice-tts');
    env.writeConfig(cfg => {
      cfg.apps.voice_local = { app: 'voice-tts', enabled: true, settings: {} };
    });

    const db = new DatabaseSync(env.dbPath);
    const gallery = new DrawingLibrary(db, env.drawingsDir);
    gallery.initialize();

    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    const otherRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'other');
    insertEvent(db, {
      id: 'e:ask', at: 1000, text: 'Please draw a cat',
      conversation: chatRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, actorName: 'Owner', own: false, messageId: 'm-ask' },
    });
    insertEvent(db, { id: 'e:wake1', kind: 'wake', at: 2000, text: 'Free time 1', payload: { wakeKind: 'life', freeTime: true } });
    insertEvent(db, { id: 'e:wake2', kind: 'wake', at: 3000, text: 'Free time 2', payload: { wakeKind: 'life', freeTime: true } });

    const idChat = 'drawing:aaaaaaaa-1111-4111-8111-111111111111';
    const idEventEditFromChat = 'drawing:bbbbbbbb-2222-4222-8222-222222222222';
    const idUnresolvableEdit = 'drawing:cccccccc-3333-4333-8333-333333333333';
    const idAuto = 'drawing:dddddddd-4444-4444-8444-444444444444';
    const idAutoEventEdit = 'drawing:eeeeeeee-5555-4555-8555-555555555555';

    const saveWork = (id: string, title: string, createdAt: number, sources: any[], references: any[] = []) => {
      db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(id, JSON.stringify({
        id, title, description: title, prompt: 'p', tags: [], note: '', createdAt,
        timeSource: 'generation', sources, references, favorite: false, archived: false,
        extension: 'png', bytes: 10, revision: 1,
      }));
    };

    // Bug 1: drawing completion events
    saveWork(idChat, 'Chat commission', 1100, [{ id: 'e:ask', conversation: chatRef, at: 1000 }]);
    insertEvent(db, { id: 'e:draw-chat', kind: 'drawing', at: 1101, text: 'done', payload: { origin: 'self', drawingId: idChat } });
    saveWork(idEventEditFromChat, 'Event reference edit', 3100, [{ id: 'e:wake2', at: 3000 }, { id: 'e:draw-chat', at: 1101 }], [{ eventId: 'e:draw-chat', index: 1 }]);

    insertEvent(db, { id: 'e:draw-missing', kind: 'app:drawing:drawing', at: 3150, text: 'missing', payload: { origin: 'self' } });
    saveWork(idUnresolvableEdit, 'Unresolvable event edit', 3200, [{ id: 'e:wake2', at: 3000 }], [{ eventId: 'e:draw-missing', index: 0 }]);

    saveWork(idAuto, 'Independent art', 2100, [{ id: 'e:wake1', at: 2000 }]);
    insertEvent(db, { id: 'e:draw-auto', kind: 'app:drawing:drawing', at: 2101, text: 'done', payload: { origin: 'self', data: { drawingId: idAuto } } });
    saveWork(idAutoEventEdit, 'Autonomous event edit', 3300, [{ id: 'e:wake2', at: 3000 }], [{ eventId: 'e:draw-auto', index: 0 }]);

    // Bug 2: rest wake cases
    const addWake = (id: string, title: string, kind: string, dueAt: number, status: string, sources: string[]) => {
      db.prepare('INSERT INTO wakes(id, title, kind, due_at, status, rest) VALUES (?, ?, ?, ?, ?, 1)').run(id, title, kind, dueAt, status);
      for (const s of sources) db.prepare('INSERT INTO sources(owner_id, source_id) VALUES (?, ?)').run(id, s);
    };
    addWake('w:chat-pending', 'Chat future rest', 'life', 9_000_000, 'pending', ['e:ask']);
    addWake('w:chat-done', 'Chat done rest', 'life', 4000, 'done', ['e:ask']);
    addWake('w:auto-pending', 'Auto pending rest', 'life', 9_000_001, 'pending', ['e:wake1']);
    addWake('w:auto-queued', 'Auto queued rest', 'life', 4100, 'queued', ['e:wake1']);
    addWake('w:auto-cancelled', 'Auto cancelled rest', 'life', 4200, 'cancelled', ['e:wake1']);
    addWake('w:auto-nosrc', 'Auto no-source rest', 'life', 4300, 'done', []);
    addWake('w:auto-mixed', 'Auto mixed rest', 'life', 4400, 'done', ['e:wake1', 'e:ask']);
    addWake('w:auto-done', 'Auto occurred rest', 'life', 4500, 'done', ['e:wake1']);

    // Bug 3: 6 consecutive outgoing voice + reply_to messages where action.created_at is 1..12ms earlier than result.at
    const wavHeader = Buffer.alloc(44 + 64);
    wavHeader.write('RIFF', 0, 'latin1');
    wavHeader.writeUInt32LE(36 + 64, 4);
    wavHeader.write('WAVE', 8, 'latin1');
    wavHeader.write('fmt ', 12, 'latin1');
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(1, 22);
    wavHeader.writeUInt32LE(16_000, 24);
    wavHeader.writeUInt32LE(32_000, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36, 'latin1');
    wavHeader.writeUInt32LE(64, 40);

    const voiceDataDir = join(env.dir, 'apps-data', 'voice_local');
    mkdirSync(voiceDataDir, { recursive: true });
    const library: { id: string; ext: string; mimeType: string }[] = [];
    const cachedMsgs: any[] = [];
    const deltas = [11, 6, 1, 4, 1, 4];
    for (let i = 0; i < 6; i++) {
      const uuid = `00000000-0000-4000-8000-00000000000${i}`;
      const voiceRef = `voice:${uuid}`;
      writeFileSync(join(voiceDataDir, `${uuid}.wav`), wavHeader);
      library.push({ id: voiceRef, ext: 'wav', mimeType: 'audio/wav' });
      const createdAt = 5000 + i * 100;
      const sentAt = createdAt + deltas[i]!;
      const msgId = `out-voice-${i}`;
      cachedMsgs.push({
        id: msgId, roomId: 'main', roomType: 'private', conversation: chatRef,
        direction: 'outgoing', senderId: 'desk', senderName: 'Qiuyue', text: `Voice ${i}`,
        at: sentAt, replyTo: 'm-ask', media: [{ ref: voiceRef, resolved: true }],
      });
      insertAction(db, {
        id: `a:voice-${i}`, quote: 'm-ask', kind: 'local_main__send_message', at: createdAt,
        conversation: chatRef, status: 'success',
        args: { text: `Voice ${i}`, reply_to: 'm-ask', media: [voiceRef] },
        result: { ok: true, message_id: msgId, at: sentAt, conversation: chatRef, room_id: 'main', room_type: 'private', reply_to: 'm-ask', media: [{ ref: voiceRef, resolved: true }] },
      });
    }
    // Unknown voice action must NOT expose playable media URL
    const unkVoice = 'voice:00000000-0000-4000-8000-000000000099';
    insertAction(db, {
      id: 'a:voice-unk', kind: 'local_main__send_message', at: 6000,
      conversation: chatRef, status: 'unknown',
      args: { text: 'Voice unknown', media: [unkVoice] },
      result: { message: 'timeout', media: [{ ref: unkVoice, resolved: true }] },
    });
    // Another room message (must NOT see Room A voices)
    insertEvent(db, {
      id: 'e:other-msg', at: 6100, text: 'Hello other room',
      conversation: otherRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: otherRef, own: false, messageId: 'm-other' },
    });
    db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run('app:voice_local:library', JSON.stringify(library));
    db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run('app:local_main:messages', JSON.stringify(cachedMsgs));
    db.close();

    // Assert Bug 1 & Bug 2 on /api/life-feed
    const feed = await env.req('/api/life-feed?limit=30');
    assert.equal(feed.status, 200);
    const feedIds = feed.json.items.map((x: any) => x.id);
    assert.deepEqual(
      feedIds,
      ['rest:w:auto-done', idAutoEventEdit, idAuto],
      `unexpected life-feed items: ${JSON.stringify(feedIds)}`,
    );
    assert.deepEqual(feed.json.items[0].provenance.triggerKinds, ['life_wake']);

    // Assert Bug 3 on /api/conversations/:key/messages
    const mainKey = encodeConversationKey(['local', 'local_main', 'desk', 'private', 'main']);
    const msgs = await env.req(`/api/conversations/${mainKey}/messages?limit=40`);
    assert.equal(msgs.status, 200);
    const voiceItems = msgs.json.items.filter((x: any) => /^Voice \d+$/.test(x.text));
    assert.equal(voiceItems.length, 6);
    for (let i = 0; i < 6; i++) {
      const item = voiceItems[i];
      assert.equal(item.replyTo?.text, 'Please draw a cat');
      assert.equal(item.media.length, 1, `Voice ${i} must include media`);
      assert.equal(item.media[0].kind, 'voice');
      assert.equal(item.media[0].available, true);
      const mediaRes = await env.req(item.media[0].url);
      assert.equal(mediaRes.status, 200, `Voice ${i} URL must return HTTP 200`);
    }
    const unkItem = msgs.json.items.find((x: any) => x.id === 'a:voice-unk');
    assert.equal(unkItem.media.length, 0, 'unknown voice action must not emit media URL');

    const otherKey = encodeConversationKey(['local', 'local_main', 'desk', 'private', 'other']);
    const otherMsgs = await env.req(`/api/conversations/${otherKey}/messages?limit=40`);
    assert.equal(otherMsgs.status, 200);
    assert.equal(otherMsgs.json.items.length, 1);
    assert.equal(otherMsgs.json.items[0].media.length, 0);
  } finally {
    await env.close();
  }
});

test('QQ private chats recover the platform nickname from the same account, never a group card', async () => {
  const env = await createEnv();
  try {
    enableQq(env);
    const db = new DatabaseSync(env.dbPath);
    const account = { platform: 'qq', accountId: '12345' };
    const dm = conversationRef(account, 'private', '56789');
    const actor = personRef('qq', '56789');
    const source = { ...account, instance: 'qq_main', actor, own: false };
    const groupMessage = (at: number, nickname: string, overrides = {}) => {
      const sender = { ...source, ...overrides };
      const conversation = conversationRef(sender, 'group', '23456');
      insertEvent(db, {
        id: 'e:group-' + at, at, conversation, actor, text: 'Hi',
        source: { ...sender, conversation, actorName: 'Group card' },
        payload: { sender: { user_id: 56789, nickname, card: 'Group card' } },
      });
    };
    groupMessage(100, '小满');
    groupMessage(110, 'Other account', { accountId: '98765' });
    groupMessage(120, 'Other instance', { instance: 'qq_old' });
    groupMessage(130, 'Myself', { own: true });
    groupMessage(140, '');
    insertEvent(db, {
      id: 'e:unnamed', at: 200, conversation: dm, actor, text: 'Hello',
      source: { ...source, conversation: dm }, payload: { sender: { user_id: 56789, nickname: '' } },
    });
    insertAction(db, {
      id: 'a:reply', kind: 'qq_main__send_private_msg', at: 300, conversation: dm, status: 'success',
      args: { message: [{ type: 'text', data: { text: 'Hi' } }] },
    });
    db.close();

    const list = await env.req('/api/conversations?platform=qq&type=private');
    assert.equal(list.status, 200);
    const [item] = list.json.items;
    assert.equal(item.displayName, '小满');
    assert.equal(item.accountNumber, undefined);
    const search = await env.req('/api/conversations?type=private&q=' + encodeURIComponent('小满'));
    assert.deepEqual(search.json.items.map((row: any) => row.key), [item.key]);
    const detail = await env.req('/api/conversations/' + item.key + '/messages');
    assert.equal(detail.json.conversation.displayName, '小满');
    assert.equal(detail.json.items[0].speakerName, '小满');
    assert.match(item.avatarUrl, /\/images\/avatar-user-id-56789-/);
    assert.equal(detail.json.items[0].avatarUrl, item.avatarUrl);
    assert.equal(detail.json.items[1].avatarUrl, undefined);

    const changed = new DatabaseSync(env.dbPath);
    changed.prepare("DELETE FROM events WHERE id='e:group-100'").run();
    changed.close();
    const after = await env.req('/api/conversations?platform=qq&type=private');
    assert.equal(after.json.items[0].displayName, null);
    const unnamed = await env.req('/api/conversations/' + item.key + '/messages');
    assert.equal(unnamed.json.items[0].speakerName, null);
    assert.equal(after.json.items[0].fallbackName, 'QQ ••••6789');
  } finally {
    await env.close();
  }
});

test('untitled external DM peer name resolution & pre-pagination q search across accounts', async () => {
  const env = await createEnv();
  try {
    env.writeConfig(cfg => {
      cfg.apps.tg_west = { app: 'telegram', enabled: true, accountId: '30001', settings: {} };
      cfg.apps.tg_east = { app: 'telegram', enabled: true, accountId: '30002', settings: {} };
      delete cfg.apps.tg_main;
    });

    const db = new DatabaseSync(env.dbPath);
    const westDm = conversationRef({ platform: 'telegram', accountId: '30001' }, 'private', '108');
    const eastDm = conversationRef({ platform: 'telegram', accountId: '30002' }, 'private', '108');
    const eastUnnamedDm = conversationRef({ platform: 'telegram', accountId: '30002' }, 'private', '209');
    const westSecretDm = conversationRef({ platform: 'telegram', accountId: '30001' }, 'private', '310');

    // Dual-account untitled private chats with "小满" (no conversationName)
    insertEvent(db, {
      id: 'e:tg-west-dm-1', at: 1000, text: '西岸的私聊',
      conversation: westDm, actor: personRef('telegram', '88'),
      source: { instance: 'tg_west', platform: 'telegram', accountId: '30001', conversation: westDm, actorName: '小满', own: false, messageId: '1' },
      payload: { message: { message_id: 1, chat: { id: 108, type: 'private' }, from: { id: 88, first_name: '小满' }, text: '西岸的私聊' } },
    });
    // Recent messages with empty sender metadata must not bury the known name.
    for (let i = 0; i < 17; i++) {
      insertEvent(db, {
        id: 'e:blank-' + i, at: 1010 + i, text: 'Hi', conversation: westDm, actor: personRef('telegram', '88'),
        source: { instance: 'tg_west', platform: 'telegram', accountId: '30001', conversation: westDm, actorName: '', own: false },
      });
    }
    // Qiuyue replies LAST on westDm (own event + outgoing action) — displayName MUST remain "小满"!
    insertEvent(db, {
      id: 'e:tg-west-dm-own', at: 1200, text: '好呀，周六见。',
      conversation: westDm, actor: personRef('telegram', '30001'),
      source: { instance: 'tg_west', platform: 'telegram', accountId: '30001', conversation: westDm, actorName: '秋月', own: true, messageId: '2' },
    });
    insertAction(db, {
      id: 'a:tg-west-reply', kind: 'tg_west__sendMessage', at: 1250,
      conversation: westDm, status: 'success',
      args: { text: '好呀，周六见。' },
      result: { message_id: 2 },
    });

    insertEvent(db, {
      id: 'e:tg-east-dm-1', at: 1100, text: '东岸的私聊',
      conversation: eastDm, actor: personRef('telegram', '88'),
      source: { instance: 'tg_east', platform: 'telegram', accountId: '30002', conversation: eastDm, actorName: '小满', own: false, messageId: '1' },
      payload: { message: { message_id: 1, chat: { id: 108, type: 'private' }, from: { id: 88, first_name: '小满' }, text: '东岸的私聊' } },
    });

    // Unnamed DM on east account with only own event + person_link -> displayName MUST stay null & NOT match q=小满
    insertEvent(db, {
      id: 'e:tg-east-unnamed', at: 1300, text: '自己先打个招呼',
      conversation: eastUnnamedDm, actor: personRef('telegram', '30002'),
      source: { instance: 'tg_east', platform: 'telegram', accountId: '30002', conversation: eastUnnamedDm, actorName: '秋月', own: true, messageId: '1' },
    });
    db.prepare('INSERT INTO person_links(person_a, person_b, created_at) VALUES (?, ?, ?)').run(
      personRef('telegram', '209'), personRef('telegram', '88'), 1000,
    );

    // Embedded secret in peer name must be redacted
    insertEvent(db, {
      id: 'e:tg-west-secret', at: 1400, text: 'hi',
      conversation: westSecretDm, actor: personRef('telegram', '310'),
      source: { instance: 'tg_west', platform: 'telegram', accountId: '30001', conversation: westSecretDm, actorName: 'Bob sk-synthetic-secret-value-999', own: false, messageId: '1' },
    });

    // Seed 10 newer conversations so both "小满" DMs fall past page 1 when limit=5
    for (let i = 1; i <= 10; i++) {
      const ref = conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', String(5000 + i));
      insertEvent(db, {
        id: `e:newer-dm-${i}`, at: 5000 + i * 10, text: `newer ${i}`,
        conversation: ref, actor: personRef('discord', 'u1'),
        source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: ref, conversationName: `Newer ${i}`, actorName: 'U1', own: false },
      });
    }
    db.close();

    // Pre-pagination search finds BOTH accounts' untitled "小满" DMs even with limit=5
    const found = await env.req(`/api/conversations?type=private&q=${encodeURIComponent('小满')}&limit=5`);
    assert.equal(found.status, 200);
    assert.equal(found.json.items.length, 2, 'must return both west and east untitled DMs');
    const accounts = found.json.items.map((x: any) => x.accountId).sort();
    assert.deepEqual(accounts, ['30001', '30002']);
    for (const item of found.json.items) {
      assert.equal(item.displayName, '小满');
      assert.equal(item.accountNumber, item.instanceId === 'tg_east' ? 1 : 2);
      const detail = await env.req(`/api/conversations/${item.key}/messages?limit=20`);
      assert.equal(detail.status, 200);
      assert.equal(detail.json.conversation.displayName, '小满');
    }

    const filtered = await env.req('/api/conversations?type=private&q=tg_west&limit=1');
    assert.equal(filtered.json.items[0].accountNumber, 2);

    // Unnamed DM stays displayName: null, and secret peer name is scrubbed
    const allPrivate = await env.req('/api/conversations?type=private&limit=40');
    assert.equal(allPrivate.status, 200);
    const unnamedKey = encodeConversationKey(['telegram', 'tg_east', '30002', 'private', '209']);
    const unnamedItem = allPrivate.json.items.find((x: any) => x.key === unnamedKey);
    assert.equal(unnamedItem.displayName, null);
    const secretKey = encodeConversationKey(['telegram', 'tg_west', '30001', 'private', '310']);
    const secretItem = allPrivate.json.items.find((x: any) => x.key === secretKey);
    assert.ok(!secretItem.displayName.includes('sk-synthetic-secret-value-999'));
    // Local Chat default DM stays pinned & displayName: null
    const localMain = allPrivate.json.items.find((x: any) => x.platform === 'local');
    assert.equal(localMain.pinned, true);
    assert.equal(localMain.displayName, null);
  } finally {
    await env.close();
  }
});

test('autonomous reading provenance aligned with 87b333ab ToolRuntime.record & cards.ts', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    insertEvent(db, {
      id: 'e:chat-src', at: 1000, text: 'read this link please',
      conversation: chatRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
    });
    insertEvent(db, { id: 'e:life-wake', kind: 'wake', at: 2000, text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });

    const insertReading = (opts: {
      id: string;
      key: string;
      status?: string;
      kind?: string;
      at: number;
      conversation?: string | null;
      payload: Record<string, any>;
    }) => {
      db.prepare(`
        INSERT INTO events(id, source_key, kind, at, text, payload, status, received_at, addressed, source, conversation_ref, actor_ref, ambient_flag)
        VALUES (?, ?, ?, ?, '{}', ?, ?, ?, 0, NULL, ?, NULL, 0)
      `).run(
        opts.id, opts.key, opts.kind ?? 'app:web-reader:reading', opts.at,
        JSON.stringify(opts.payload), opts.status ?? 'processed', opts.at, opts.conversation ?? null,
      );
    };

    // Positive 1: exact 87b333ab ToolRuntime.record shape (from reader-probe.log)
    insertReading({
      id: 'e:read-ok-lifeonly', key: 'tool:ok-1', at: 2100,
      payload: { lifeOnly: true, result: { title: 'Autonomous reading', offset: 0, totalChars: 1999, url: 'https://example.test/article?token=SECRET_Q' } },
    });
    // Positive 2: existing event_derivations autonomous reading path
    insertReading({
      id: 'e:read-ok-deriv', key: 'tool:ok-2', at: 2200,
      kind: 'app:rss:read',
      payload: { result: { title: 'Linked RSS reading' } },
    });
    db.prepare("INSERT INTO event_derivations(derived_id, origin_id) VALUES ('e:read-ok-deriv', 'e:life-wake')").run();

    // Positive 3: URL query params / secrets inside title are scrubbed
    insertReading({
      id: 'e:read-scrub', key: 'tool:ok-3', at: 2300,
      payload: { lifeOnly: true, result: { title: 'Note https://example.test/x?token=TOP_SECRET sk-synthetic-secret-value-999', offset: 0, totalChars: 500 } },
    });

    // Negative 1: chat-commanded (lifeOnly=false)
    insertReading({
      id: 'e:read-chat-flag', key: 'tool:neg-1', at: 2400,
      payload: { lifeOnly: false, result: { title: 'Chat read', offset: 0, totalChars: 800 } },
    });
    // Negative 2: chat conversation_ref present alongside lifeOnly=true
    insertReading({
      id: 'e:read-chat-conv', key: 'tool:neg-2', at: 2410, conversation: chatRef,
      payload: { lifeOnly: true, result: { title: 'Conflicting conv', offset: 0, totalChars: 800 } },
    });
    // Negative 3: messageRefs present alongside lifeOnly=true
    insertReading({
      id: 'e:read-chat-msgref', key: 'tool:neg-3', at: 2420,
      payload: { lifeOnly: true, messageRefs: [{ conversation: chatRef, messageId: 'm1' }], result: { title: 'Conflicting msgRef', offset: 0, totalChars: 800 } },
    });
    // Negative 4: conflicting event_derivations (lifeOnly=true + chat origin)
    insertReading({
      id: 'e:read-conflict-deriv', key: 'tool:neg-4', at: 2430,
      payload: { lifeOnly: true, result: { title: 'Conflicting deriv', offset: 0, totalChars: 800 } },
    });
    db.prepare("INSERT INTO event_derivations(derived_id, origin_id) VALUES ('e:read-conflict-deriv', 'e:chat-src')").run();
    // Negative 5: conflicting triggerSources (lifeOnly=true + chat origin)
    insertReading({
      id: 'e:read-conflict-trig', key: 'tool:neg-5', at: 2440,
      payload: { lifeOnly: true, triggerSources: ['e:chat-src'], result: { title: 'Conflicting trig', offset: 0, totalChars: 800 } },
    });
    // Negative 6: unprocessed status
    insertReading({
      id: 'e:read-pending', key: 'tool:neg-6', status: 'pending', at: 2450,
      payload: { lifeOnly: true, result: { title: 'Pending read', offset: 0, totalChars: 800 } },
    });
    // Negative 7: error / ok: false result
    insertReading({
      id: 'e:read-error', key: 'tool:neg-7', at: 2460,
      payload: { lifeOnly: true, result: { title: 'Errored read', offset: 0, totalChars: 800, error: 'timeout' } },
    });
    insertReading({
      id: 'e:read-ok-false', key: 'tool:neg-8', at: 2470,
      payload: { lifeOnly: true, result: { title: 'Failed read', offset: 0, totalChars: 800, ok: false } },
    });
    // Negative 8: continuation page (offset > 0)
    insertReading({
      id: 'e:read-continuation', key: 'tool:neg-9', at: 2480,
      payload: { lifeOnly: true, result: { title: 'Autonomous reading', offset: 12000, totalChars: 19990 } },
    });
    // Negative 9: legacy un-evidenced reading (no lifeOnly, no triggerSources/event_derivations)
    insertReading({
      id: 'e:read-legacy', key: 'tool:neg-10', at: 2490,
      payload: { result: { title: 'Legacy read', offset: 0, totalChars: 800 } },
    });
    // Flood 100 newer chat messages AFTER positive readings to prove pre-LIMIT filtering
    for (let i = 0; i < 100; i++) {
      insertEvent(db, {
        id: `e:rflood-${i}`, at: 10_000 + i, text: `chat ${i}`,
        conversation: chatRef, actor: personRef('local', 'owner'),
        source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
      });
    }
    db.close();

    const readFeed = await env.req('/api/life-feed?category=read&limit=30');
    assert.equal(readFeed.status, 200);
    assert.deepEqual(
      readFeed.json.items.map((x: any) => x.id),
      ['e:read-scrub', 'e:read-ok-deriv', 'e:read-ok-lifeonly'],
    );
    const bodyText = JSON.stringify(readFeed.json);
    assert.ok(!bodyText.includes('SECRET_Q'), 'URL query token must not leak');
    assert.ok(!bodyText.includes('TOP_SECRET'), 'title query token must not leak');
    assert.ok(!bodyText.includes('sk-synthetic-secret-value-999'), 'credential must be scrubbed');

    const allFeed = await env.req('/api/life-feed?limit=4');
    assert.equal(allFeed.status, 200);
    assert.deepEqual(
      allFeed.json.items.map((x: any) => x.id),
      ['e:read-scrub', 'e:read-ok-deriv', 'e:read-ok-lifeonly'],
    );
  } finally {
    await env.close();
  }
});

test('P1 #1 & P2 #2: indirect chat-drawing diaries excluded before/after forget; selfReceipt diary preserved', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const gallery = new DrawingLibrary(db, env.drawingsDir);
    gallery.initialize();
    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    const marker = 'PaperBoatQ7';

    insertEvent(db, {
      id: 'e:p1-msg', at: 1000, text: `Please draw ${marker}`,
      conversation: chatRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
    });
    insertEvent(db, { id: 'e:p1-wake', kind: 'wake', at: 2000, text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });

    const idComm = 'drawing:10000000-0000-4000-8000-000000000001';
    const idCommEdit = 'drawing:10000000-0000-4000-8000-000000000002';
    const idSelf = 'drawing:10000000-0000-4000-8000-000000000003';
    const idSelfEdit = 'drawing:10000000-0000-4000-8000-000000000004';
    const saveWork = (id: string, title: string, createdAt: number, sources: any[], references: any[] = []) => {
      db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(id, JSON.stringify({
        id, title, description: title, prompt: 'p', tags: [], note: '', createdAt,
        timeSource: 'generation', sources, references, favorite: false, archived: false,
        extension: 'png', bytes: 10, revision: 1,
      }));
    };

    saveWork(idComm, `Commission ${marker}`, 1100, [{ id: 'e:p1-msg', conversation: chatRef, at: 1000 }]);
    insertEvent(db, {
      id: 'e:p1-comm-ev', key: idComm, kind: 'app:drawing:drawing', at: 1101, text: 'done',
      payload: { origin: 'self', data: { drawingId: idComm, sources: ['e:p1-msg'] } },
    });
    saveWork(idCommEdit, `Edit ${marker}`, 2200, [{ id: 'e:p1-wake', at: 2000 }, { id: 'e:p1-comm-ev', at: 1101 }], [{ eventId: 'e:p1-comm-ev', index: 0 }]);
    insertEvent(db, {
      id: 'e:p1-comm-edit-ev', key: idCommEdit, kind: 'app:drawing:drawing', at: 2201, text: 'done',
      payload: { origin: 'self', data: { drawingId: idCommEdit, sources: ['e:p1-wake', 'e:p1-comm-ev'] } },
    });

    // Only the complete ID list still links the 21st trigger after its receipt expired.
    const truncated = 'drawing:10000000-0000-4000-8000-000000000005';
    saveWork(truncated, marker, 2001, [{ id: 'e:p1-wake' }]);
    db.prepare("UPDATE gallery_drawings SET data=json_set(data,'$.sourceIds',json(?)) WHERE id=?")
      .run(JSON.stringify(['e:p1-wake', 'e:p1-msg']), truncated);
    saveWork(idSelf, 'Independent watercolor', 2100, [{ id: 'e:p1-wake', at: 2000 }]);
    insertEvent(db, {
      id: 'e:p1-self-ev', key: idSelf, kind: 'app:drawing:drawing', at: 2101, text: 'done',
      payload: { origin: 'self', data: { drawingId: idSelf, sources: ['e:p1-wake'] } },
    });
    saveWork(idSelfEdit, 'Independent watercolor edit', 2300, [{ id: 'e:p1-wake', at: 2000 }], [{ eventId: 'e:p1-self-ev', index: 0 }]);

    const addNote = (id: string, title: string, content: string, at: number, sources: string[]) => {
      db.prepare(`INSERT INTO memories(id, kind, title, content, importance, subjects, conversations_json, fictional, active, created_at)
        VALUES (?, 'note', ?, ?, 3, '[]', '[]', 0, 1, ?)`).run(id, title, content, at);
      for (const s of sources) db.prepare('INSERT INTO sources(owner_id, source_id) VALUES (?, ?)').run(id, s);
    };
    addNote('m:p1-only', `Receipt ${marker}`, marker, 1200, ['e:p1-comm-ev']);
    addNote('m:p1-mixed', `Mixed diary ${marker}`, `From chat ${marker}`, 3100, ['e:p1-wake', 'e:p1-comm-ev']);
    addNote('m:p1-nested', `Nested diary ${marker}`, `Nested ${marker}`, 3200, ['e:p1-wake', 'm:p1-only']);
    addNote('m:p1-edit-diary', `Edit diary ${marker}`, `Edit ${marker}`, 3300, ['e:p1-wake', 'e:p1-comm-edit-ev']);
    addNote('m:p1-good', 'Idle diary', 'Quiet afternoon', 2400, ['e:p1-wake']);
    addNote('m:p1-self-receipt', 'Self receipt diary', 'Loved painting that watercolor', 2500, ['e:p1-self-ev']);
    db.close();

    const checkFeed = async (stage: string) => {
      for (const path of ['/api/life-feed?category=all&limit=4', '/api/life-feed?category=all&limit=30', '/api/life-feed?category=diary&limit=30']) {
        const res = await env.req(path);
        assert.equal(res.status, 200);
        const text = JSON.stringify(res.json);
        assert.ok(!text.includes(marker), `${stage} ${path} leaked ${marker}`);
      }
      const diaries = await env.req('/api/life-feed?category=diary&limit=30');
      assert.deepEqual(diaries.json.items.map((x: any) => x.id), ['m:p1-self-receipt', 'm:p1-good'], `${stage}: selfReceipt + idle diary must pass`);
      const art = await env.req('/api/life-feed?category=create&limit=30');
      assert.deepEqual(art.json.items.map((x: any) => x.id), [idSelfEdit, idSelf], `${stage}: only autonomous art must pass`);
    };

    await checkFeed('before-forget');
    const p1 = await env.req('/api/life-feed?category=all&limit=2');
    assert.equal(p1.status, 200);

    // Simulate Store.forget deleting the private chat message and bumping forgetSeq.
    const dbForget = new DatabaseSync(env.dbPath);
    dbForget.prepare("DELETE FROM events WHERE id='e:p1-msg'").run();
    dbForget.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('forgetSeq','1')").run();
    dbForget.close();

    const stale = await env.req(`/api/life-feed?category=all&limit=2&before=${encodeURIComponent(p1.json.nextBefore)}&revision=${encodeURIComponent(p1.json.revision)}`);
    assert.equal(stale.status, 409);
    await checkFeed('after-forget');
  } finally {
    await env.close();
  }
});

test('P1 #2: chat-commissioned scheduled life wake excludes downstream diary, drawing, and secondary completed rest', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const gallery = new DrawingLibrary(db, env.drawingsDir);
    gallery.initialize();
    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    const word = 'StarBridgeR5';

    insertEvent(db, {
      id: 'e:p2-msg', at: 1000, text: `Later draw ${word}, write a diary, and rest`,
      conversation: chatRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
    });
    // Chat-commissioned life schedule -> fired wake e:p2-due
    db.prepare("INSERT INTO wakes(id, title, kind, due_at, status, rest) VALUES ('w:p2-plan', ?, 'life', 2000, 'done', 0)").run(`Plan ${word}`);
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('w:p2-plan', 'e:p2-msg')").run();
    insertEvent(db, {
      id: 'e:p2-due', key: 'w:p2-plan', kind: 'wake', at: 2000, text: `Activity due: Plan ${word}`,
      payload: { wakeId: 'w:p2-plan', wakeKind: 'life', dueAt: 2000 },
    });
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('e:p2-due', 'w:p2-plan')").run();

    // Downstream diary, drawing, and secondary completed rest citing e:p2-due
    db.prepare(`INSERT INTO memories(id, kind, title, content, importance, subjects, conversations_json, fictional, active, created_at)
      VALUES ('m:p2-diary', 'note', ?, ?, 3, '[]', '[]', 0, 1, 2100)`).run(`Plan diary ${word}`, word);
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('m:p2-diary', 'e:p2-due')").run();
    const idPlanArt = 'drawing:20000000-0000-4000-8000-000000000001';
    db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(idPlanArt, JSON.stringify({
      id: idPlanArt, title: `Plan art ${word}`, description: word, prompt: 'p', tags: [], note: '', createdAt: 2200,
      timeSource: 'generation', sources: [{ id: 'e:p2-due', at: 2000 }], references: [], favorite: false, archived: false,
      extension: 'png', bytes: 10, revision: 1,
    }));
    db.prepare("INSERT INTO wakes(id, title, kind, due_at, status, rest) VALUES ('w:p2-rest', ?, 'life', 2300, 'done', 1)").run(`Plan rest ${word}`);
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('w:p2-rest', 'e:p2-due')").run();

    // Genuine free-time autonomous items (MUST remain included)
    insertEvent(db, { id: 'e:p2-free', kind: 'wake', at: 3000, text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });
    db.prepare(`INSERT INTO memories(id, kind, title, content, importance, subjects, conversations_json, fictional, active, created_at)
      VALUES ('m:p2-free-diary', 'note', 'Autonomous note', 'Calm evening', 3, '[]', '[]', 0, 1, 3100)`).run();
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('m:p2-free-diary', 'e:p2-free')").run();
    db.prepare("INSERT INTO wakes(id, title, kind, due_at, status, rest) VALUES ('w:p2-free-rest', 'Autonomous rest', 'life', 3200, 'done', 1)").run();
    db.prepare("INSERT INTO sources(owner_id, source_id) VALUES ('w:p2-free-rest', 'e:p2-free')").run();
    db.close();

    for (const path of ['/api/life-feed?category=all&limit=4', '/api/life-feed?category=all&limit=30', '/api/life-feed?category=create&limit=30', '/api/life-feed?category=diary&limit=30', '/api/life-feed?category=rest&limit=30']) {
      const res = await env.req(path);
      assert.equal(res.status, 200);
      assert.ok(!JSON.stringify(res.json).includes(word), `${path} must exclude chat-commissioned plan derivatives`);
    }
    const all = await env.req('/api/life-feed?category=all&limit=30');
    assert.deepEqual(all.json.items.map((x: any) => x.id), ['rest:w:p2-free-rest', 'm:p2-free-diary']);
  } finally {
    await env.close();
  }
});

test('P2 #1 scale: 520+ old chat-commissioned drawings do not cap or hide newer autonomous drawings', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const gallery = new DrawingLibrary(db, env.drawingsDir);
    gallery.initialize();
    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    insertEvent(db, {
      id: 'e:scale-msg', at: 1000, text: 'old commission',
      conversation: chatRef, actor: personRef('local', 'owner'),
      source: { instance: 'local_main', platform: 'local', accountId: 'desk', conversation: chatRef, own: false },
    });
    insertEvent(db, { id: 'e:scale-wake', kind: 'wake', at: 2000, text: 'Free time', payload: { wakeKind: 'life', freeTime: true } });

    db.exec('BEGIN');
    for (let i = 0; i < 520; i++) {
      const hex = i.toString(16).padStart(12, '0');
      const id = `drawing:30000000-0000-4000-8000-${hex}`;
      db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(id, JSON.stringify({
        id, title: `Old chat ${i}`, description: 'old', prompt: 'p', tags: [], note: '', createdAt: 1000 + i,
        timeSource: 'generation', sources: [{ id: 'e:scale-msg', conversation: chatRef, at: 1000 }], references: [],
        favorite: false, archived: false, extension: 'png', bytes: 10, revision: 1,
      }));
    }
    const idAuto1 = 'drawing:40000000-0000-4000-8000-000000000521';
    const idAuto2 = 'drawing:40000000-0000-4000-8000-000000000522';
    for (const [id, title, at] of [[idAuto1, 'Auto 521', 9000], [idAuto2, 'Auto 522', 9100]] as const) {
      db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(id, JSON.stringify({
        id, title, description: title, prompt: 'p', tags: [], note: '', createdAt: at,
        timeSource: 'generation', sources: [{ id: 'e:scale-wake', at: 2000 }], references: [],
        favorite: false, archived: false, extension: 'png', bytes: 10, revision: 1,
      }));
    }
    db.exec('COMMIT');
    db.close();

    for (const path of ['/api/life-feed?category=all&limit=4', '/api/life-feed?category=all&limit=30', '/api/life-feed?category=create&limit=30']) {
      const res = await env.req(path);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.items.map((x: any) => x.id), [idAuto2, idAuto1], `${path} must include both drawings past #512`);
    }
  } finally {
    await env.close();
  }
});

test('P1 QQ perf: 3,000 nameless QQ C2C messages stay fast, bounded, complete (0 dup/miss), with per-request negative cache', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    const chat = conversationRef({ platform: 'qqbot', accountId: '10001' }, 'private', 'peer01');
    const actor = personRef('qqbot', 'peer01');
    const n = 3000;
    db.exec('BEGIN');
    for (let i = 0; i < n; i++) {
      insertEvent(db, {
        id: `e:qqc2c-${String(i).padStart(5, '0')}`,
        at: 1_000_000 + i * 1000,
        text: `synth message ${i}`,
        conversation: chat,
        actor,
        source: { instance: 'qq_day', platform: 'qqbot', accountId: '10001', conversation: chat, actor, own: false, messageId: `q-${i}` },
      });
    }
    db.exec('COMMIT');

    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT rowid, id, at, text, actor_ref, source, payload FROM events WHERE conversation_ref=? AND kind='message' ORDER BY at DESC, rowid DESC LIMIT ?`).all(chat, 48);
    assert.ok(JSON.stringify(plan).includes('event_conversation'), `expected event_conversation index scan, got ${JSON.stringify(plan)}`);
    db.close();

    const key = encodeConversationKey(['qqbot', 'qq_day', '10001', 'private', 'peer01']);
    // Instrument DatabaseSync.prepare to assert strictly bounded SQL reads & single negative-cached name lookup.
    let nameQueries = 0;
    let eventRowsRead = 0;
    let actionRowsRead = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql: string) {
      const s = String(sql);
      const stmt = origPrepare.call(this, sql);
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      const isName = s.includes('actorName') && s.includes('WHERE actor_ref=?');
      const isEvData = s.includes('FROM events') && s.includes('conversation_ref=?') && !s.toLowerCase().includes('select count(*)') && !s.includes('actorName');
      const isActData = s.includes('FROM actions') && s.includes('conversation=?') && !s.toLowerCase().includes('select count(*)');
      stmt.all = (...args: any[]) => {
        if (isName) nameQueries++;
        const res = origAll(...args);
        if (isEvData) eventRowsRead += res.length;
        if (isActData) actionRowsRead += res.length;
        return res;
      };
      stmt.get = (...args: any[]) => {
        if (isName) nameQueries++;
        const res = origGet(...args);
        if (isEvData && res) eventRowsRead += 1;
        if (isActData && res) actionRowsRead += 1;
        return res;
      };
      return stmt;
    };
    let p1: any;
    let p2: any;
    let lifeRes: any;
    let dt1 = 0;
    let dt2 = 0;
    try {
      const t0 = performance.now();
      p1 = await env.req(`/api/conversations/${key}/messages?limit=40`);
      dt1 = performance.now() - t0;
      assert.equal(p1.status, 200);
      assert.equal(p1.json.items.length, 40);
      assert.equal(p1.json.hasMore, true);
      assert.ok(dt1 < 500, `first page of 3,000 nameless QQ C2C must be fast, got ${dt1.toFixed(1)}ms`);
      assert.equal(p1.json.items[0].speakerName, null);
      assert.equal(nameQueries, 1, `expected single negative-cached name lookup on page 1, got ${nameQueries}`);
      assert.ok(eventRowsRead <= 64, `expected bounded event rows read on page 1, got ${eventRowsRead}`);
      assert.equal(actionRowsRead, 0);

      // Concurrent /api/life probe while reading page 2
      nameQueries = 0;
      eventRowsRead = 0;
      actionRowsRead = 0;
      const t1 = performance.now();
      [p2, lifeRes] = await Promise.all([
        env.req(`/api/conversations/${key}/messages?limit=40&before=${encodeURIComponent(p1.json.nextBefore)}&revision=${encodeURIComponent(p1.json.revision)}`),
        env.req('/api/life'),
      ]);
      dt2 = performance.now() - t1;
      assert.equal(p2.status, 200);
      assert.equal(lifeRes.status, 200);
      assert.ok(dt2 < 500, `second page + concurrent /api/life must be fast, got ${dt2.toFixed(1)}ms`);
      assert.equal(nameQueries, 1, `expected single negative-cached name lookup on page 2, got ${nameQueries}`);
      assert.ok(eventRowsRead <= 64, `expected bounded event rows read on page 2, got ${eventRowsRead}`);
      assert.equal(actionRowsRead, 0);
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }

    // Walk ALL 3,000 rows end-to-end: exact count, 0 duplicates, 0 misses
    const seen = new Set<string>([...p1.json.items, ...p2.json.items].map((x: any) => x.id));
    let cur = p2.json;
    while (cur.hasMore) {
      const next = await env.req(`/api/conversations/${key}/messages?limit=100&before=${encodeURIComponent(cur.nextBefore)}&revision=${encodeURIComponent(cur.revision)}`);
      assert.equal(next.status, 200);
      for (const item of next.json.items) {
        assert.ok(!seen.has(item.id), `duplicate item ${item.id} across pages`);
        seen.add(item.id);
      }
      cur = next.json;
    }
    assert.equal(seen.size, n, `expected exact ${n} unique items across full pagination`);

    // Verify negative cache is NOT reused across requests: once actorName appears, next request immediately reflects it.
    const dbName = new DatabaseSync(env.dbPath);
    dbName.prepare("UPDATE events SET source=json_set(source,'$.actorName','PeerNamed') WHERE id='e:qqc2c-02999'").run();
    dbName.close();
    const afterNamed = await env.req(`/api/conversations/${key}/messages?limit=40`);
    assert.equal(afterNamed.status, 200);
    assert.equal(afterNamed.json.items.at(-1).speakerName, 'PeerNamed');
  } finally {
    await env.close();
  }
});

test('a quote of an unknown send shows its local excerpt and warning regardless of page size', async () => {
  const env = await createEnv();
  const store = new Store(env.dbPath);
  const db = store.db;
  try {
    const conversation = conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '-700');
    const key = encodeConversationKey(['telegram', 'tg_main', '30001', 'group', '-700']);
    const source = { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation };
    insertAction(db, {
      id: 'a:original', kind: 'tg_main__sendMessage', conversation, at: 1000, status: 'unknown',
      args: { text: 'Dinner tonight?' }, result: { message_id: 88 },
    });
    insertEvent(db, {
      id: 'e:reply', conversation, at: 2000, text: 'Yes', quote: '88', source: { ...source, messageId: '89' },
      payload: { message: { reply_to_message: { chat: { id: -700 }, message_id: 88 } } },
    });
    const read = async (limit: number) => {
      const res = await env.req(`/api/conversations/${key}/messages?limit=${limit}`);
      assert.equal(res.status, 200);
      return res.json.items as any[];
    };
    const quote = async (limit: number) => (await read(limit)).find(item => item.id === 'e:reply').replyTo;
    const confirmed = { id: '88', speakerName: null, text: 'Dinner tonight?' };
    for (const size of [1, 2]) {
      assert.deepEqual(await quote(size), { ...confirmed, needsVerification: true });
    }
    assert.equal((await read(2))[0].delivery.status, 'unknown');

    // Only a verified send may hide an echo. Independent message evidence wins
    // over the local draft even when its platform timestamp predates the send.
    insertEvent(db, {
      id: 'e:echo', conversation, at: 950, text: 'Dinner at seven?',
      source: { ...source, own: true, messageId: '88' },
    });
    for (const size of [1, 3]) assert.deepEqual(await quote(size), { ...confirmed, text: 'Dinner at seven?' });
    const all = await read(3);
    assert.deepEqual(all.map(item => item.id), ['e:echo', 'a:original', 'e:reply']);
    assert.equal(all[1].delivery.needsVerification, true);

    store.resolveUnknownAction({
      actionId: 'a:original', status: 'success', reasonCode: 'confirmed_remote_effect', evidence: 'Received as message 88',
    });
    assert.deepEqual(await quote(1), confirmed);
    assert.deepEqual((await read(3)).map(item => item.id), ['a:original', 'e:reply']);
  } finally {
    store.close();
    await env.close();
  }
});

test('quoted local text stays scoped, redacted and limited to eligible send receipts', async () => {
  const env = await createEnv();
  const db = new DatabaseSync(env.dbPath);
  try {
    const account = { platform: 'discord', accountId: '200011234567890123' };
    const conversation = conversationRef(account, 'channel', '900');
    const key = encodeConversationKey(['discord', 'discord_main', account.accountId, 'channel', '900']);
    const id = '500111122223333445';
    const send = { kind: 'discord_main__createMessage', conversation, status: 'unknown' as const,
      at: 1000, args: { content: 'Ineligible' }, result: { id } };
    insertAction(db, { ...send, id: 'a:elsewhere', conversation: conversationRef(account, 'channel', '901') });
    insertAction(db, { ...send, id: 'a:other-account', conversation: conversationRef({ ...account, accountId: 'other' }, 'channel', '900') });
    insertAction(db, { ...send, id: 'a:pending', status: 'pending' });
    insertAction(db, { ...send, id: 'a:failed', status: 'failed' });
    insertAction(db, { ...send, id: 'a:redacted', result: { id, redacted: true } });
    insertAction(db, { ...send, id: 'a:non-chat', chatAction: 0 });
    insertAction(db, { ...send, id: 'a:adjacent', result: { id: '500111122223333446' } });
    insertEvent(db, {
      id: 'e:reply', conversation, at: 2000, text: 'Reply', quote: id, source: { ...account, instance: 'discord_main', conversation },
      payload: { d: { message_reference: { channel_id: '900', message_id: id } } },
    });
    const quote = async (limit: number) => {
      const res = await env.req(`/api/conversations/${key}/messages?limit=${limit}`);
      assert.equal(res.status, 200);
      return res.json.items.at(-1).replyTo;
    };
    for (const size of [1, 20]) assert.deepEqual(await quote(size), { id, speakerName: null, text: '' });

    insertAction(db, { ...send, id: 'a:eligible', args: { content: 'Local sk-synthetic-secret-value-999 ' + 'x'.repeat(160) } });
    const excerpt = await quote(1);
    assert.equal(excerpt.needsVerification, true);
    assert.match(excerpt.text, /^Local /);
    assert.doesNotMatch(excerpt.text, /sk-synthetic/);
    assert.equal(excerpt.text.length, 120);
    assert.deepEqual(await quote(20), excerpt);
  } finally {
    db.close();
    await env.close();
  }
});

test('cross-page echo dedup, on-demand cross-page quotes, edited latest version & cross-chat non-binding', async () => {
  const env = await createEnv();
  try {
    env.writeConfig(cfg => {
      cfg.apps.tg_main = { app: 'telegram', enabled: true, accountId: '30001', settings: {} };
    });
    const db = new DatabaseSync(env.dbPath);
    const groupA = conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '-100');
    const groupB = conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '-200');
    const alice = personRef('telegram', 'alice');

    // Message 88 in Group A: v1 then edited v2
    insertEvent(db, {
      id: 'e:ga-88-v1', at: 1000, text: 'A-v1', conversation: groupA, actor: alice,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupA, actorName: 'Alice', own: false, messageId: '88' },
    });
    insertEvent(db, {
      id: 'e:ga-88-v2', at: 1100, text: 'A-v2', conversation: groupA, actor: alice,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupA, actorName: 'Alice', own: false, messageId: '88' },
    });
    // Message 88 in Group B
    insertEvent(db, {
      id: 'e:gb-88', at: 1050, text: 'B-private', conversation: groupB, actor: alice,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupB, actorName: 'AliceB', own: false, messageId: '88' },
    });
    // Cross-page echo pair: echo event older (1200) vs successful send action newer (1300) straddling limit=2 page boundary
    insertEvent(db, {
      id: 'e:ga-echo-90', at: 1200, text: 'Echo text 90', conversation: groupA, actor: personRef('telegram', '30001'),
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupA, own: true, messageId: '90' },
    });
    insertAction(db, {
      id: 'a:ga-send-90', kind: 'tg_main__sendMessage', at: 1300, conversation: groupA, status: 'success',
      args: { text: 'Echo text 90' }, result: { message_id: 90 },
    });
    // Local reply to Group A's edited message 88 -> MUST show A-v2 (not A-v1)
    insertEvent(db, {
      id: 'e:ga-reply-local', quote: '88', at: 1400, text: 'Replying to edited 88', conversation: groupA, actor: alice,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupA, actorName: 'Alice', own: false, messageId: '91' },
      payload: { message: { message_id: 91, reply_to_message: { message_id: 88, chat: { id: -100 } } } },
    });
    // Action in Group A explicitly referencing Group B's chat_id -200 message 88 -> MUST NOT bind to Group A's A-v1/A-v2!
    insertAction(db, {
      id: 'a:ga-reply-cross', kind: 'tg_main__sendMessage', at: 1500, conversation: groupA, status: 'success',
      args: { text: 'Cross chat reply', reply_parameters: { chat_id: -200, message_id: 88 } },
      result: { message_id: 92 },
    });
    db.close();

    const keyA = encodeConversationKey(['telegram', 'tg_main', '30001', 'group', '-100']);
    const collected: any[] = [];
    let res = await env.req(`/api/conversations/${keyA}/messages?limit=2`);
    assert.equal(res.status, 200);
    collected.push(...res.json.items);
    while (res.json.hasMore) {
      res = await env.req(`/api/conversations/${keyA}/messages?limit=2&before=${encodeURIComponent(res.json.nextBefore)}&revision=${encodeURIComponent(res.json.revision)}`);
      assert.equal(res.status, 200);
      collected.push(...res.json.items);
    }

    // Echo event e:ga-echo-90 MUST be deduplicated even across page boundaries!
    assert.ok(!collected.some(x => x.id === 'e:ga-echo-90'), 'echo event must be deduped across page boundary');
    assert.equal(collected.filter(x => x.id === 'a:ga-send-90').length, 1);

    const localReply = collected.find(x => x.id === 'e:ga-reply-local');
    assert.equal(localReply.replyTo?.text, 'A-v2', 'quote must resolve latest edited version A-v2');
    const crossReply = collected.find(x => x.id === 'a:ga-reply-cross');
    assert.equal(crossReply.replyTo, null, 'explicit cross-chat reply must NOT bind to Group A message 88');
  } finally {
    await env.close();
  }
});

test('P1-1 Option A: opening life wakes (firstStart/switchedOn) accepted only with zero raw sources, non-rest, watch=NULL, exact title', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    initStoreSchema(db, true);
    const t = Date.now() - 300_000;
    const chatRef = conversationRef({ platform: 'local', accountId: 'desk' }, 'private', 'main');
    const owner = personRef('local', 'owner');

    const insertWake = (id: string, title: string, opts: { rest?: number; watch?: string | null; status?: string; dueAt?: number } = {}) => {
      db.prepare('INSERT INTO wakes(id,title,kind,due_at,status,rest,watch) VALUES (?,?,?,?,?,?,?)')
        .run(id, title, 'life', opts.dueAt ?? t, opts.status ?? 'done', opts.rest ?? 0, opts.watch ?? null);
    };
    const link = (ownerId: string, sourceId: string) => {
      db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run(ownerId, sourceId);
    };
    const insertNote = (id: string, title: string, at: number, sourceId: string) => {
      db.prepare("INSERT INTO memories(id,kind,title,content,importance,subjects,conversations_json,fictional,active,created_at,scope) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, 'note', title, `Body for ${title}`, 5, '[]', '[]', 0, 1, at, 'global');
      link(id, sourceId);
    };

    // 1. Positive: firstStart opening wake -> due wake event -> diary + follow-up rest wake (done)
    insertWake('w:open-first', OPENING_LIFE_WAKES.firstStart, { dueAt: t });
    insertEvent(db, { id: 'e:wake-open-first', kind: 'wake', at: t + 1000, text: 'due', payload: { wakeId: 'w:open-first', wakeKind: 'life', dueAt: t } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:open-first', 'e:wake-open-first');
    link('e:wake-open-first', 'w:open-first');
    insertNote('m:open-first-diary', 'FirstStartDiary', t + 2000, 'e:wake-open-first');
    insertWake('w:open-first-rest', 'ShortRestAfterFirst', { rest: 1, dueAt: t + 3000, status: 'done' });
    link('w:open-first-rest', 'e:wake-open-first');

    // 2. Positive: switchedOn opening wake -> due wake event -> diary
    insertWake('w:open-switch', OPENING_LIFE_WAKES.switchedOn, { dueAt: t + 4000 });
    insertEvent(db, { id: 'e:wake-open-switch', kind: 'wake', at: t + 5000, text: 'due', payload: { wakeId: 'w:open-switch', wakeKind: 'life', dueAt: t + 4000 } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:open-switch', 'e:wake-open-switch');
    link('e:wake-open-switch', 'w:open-switch');
    insertNote('m:open-switch-diary', 'SwitchedOnDiary', t + 6000, 'e:wake-open-switch');

    // 3. Negative: exact OPENING_LIFE_WAKES title BUT commissioned from chat (raw sources count > 0)
    insertEvent(db, { id: 'e:chat-src', at: t + 7000, text: 'plan something', conversation: chatRef, actor: owner, source: { platform: 'local', accountId: 'desk', instance: 'local_main', own: false, conversation: chatRef } });
    insertWake('w:fake-chat-title', OPENING_LIFE_WAKES.firstStart, { dueAt: t + 8000 });
    link('w:fake-chat-title', 'e:chat-src');
    insertEvent(db, { id: 'e:wake-fake-chat', kind: 'wake', at: t + 9000, text: 'due', payload: { wakeId: 'w:fake-chat-title', wakeKind: 'life', dueAt: t + 8000 } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:fake-chat-title', 'e:wake-fake-chat');
    link('e:wake-fake-chat', 'w:fake-chat-title');
    insertNote('m:bad-chat-title', 'BadChatTitleDiary', t + 10000, 'e:wake-fake-chat');

    // 4. Negative: exact OPENING_LIFE_WAKES title BUT has a dangling/empty source row (raw count > 0!)
    insertWake('w:fake-dangling', OPENING_LIFE_WAKES.firstStart, { dueAt: t + 11000 });
    link('w:fake-dangling', '');
    insertEvent(db, { id: 'e:wake-fake-dangling', kind: 'wake', at: t + 12000, text: 'due', payload: { wakeId: 'w:fake-dangling', wakeKind: 'life', dueAt: t + 11000 } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:fake-dangling', 'e:wake-fake-dangling');
    link('e:wake-fake-dangling', 'w:fake-dangling');
    insertNote('m:bad-dangling', 'BadDanglingDiary', t + 13000, 'e:wake-fake-dangling');

    // 5. Negative: exact OPENING_LIFE_WAKES title BUT rest=1
    insertWake('w:fake-rest', OPENING_LIFE_WAKES.firstStart, { rest: 1, dueAt: t + 14000, status: 'done' });
    insertEvent(db, { id: 'e:wake-fake-rest', kind: 'wake', at: t + 15000, text: 'due', payload: { wakeId: 'w:fake-rest', wakeKind: 'life', dueAt: t + 14000 } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:fake-rest', 'e:wake-fake-rest');
    link('e:wake-fake-rest', 'w:fake-rest');
    insertNote('m:bad-rest', 'BadRestDiary', t + 16000, 'e:wake-fake-rest');

    // 6. Negative: exact OPENING_LIFE_WAKES title BUT watch IS NOT NULL
    insertWake('w:fake-watch', OPENING_LIFE_WAKES.switchedOn, { watch: JSON.stringify({ keywords: ['ping'] }), dueAt: t + 17000 });
    insertEvent(db, { id: 'e:wake-fake-watch', kind: 'wake', at: t + 18000, text: 'due', payload: { wakeId: 'w:fake-watch', wakeKind: 'life', dueAt: t + 17000 } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:fake-watch', 'e:wake-fake-watch');
    link('e:wake-fake-watch', 'w:fake-watch');
    insertNote('m:bad-watch', 'BadWatchDiary', t + 19000, 'e:wake-fake-watch');

    // 7. Negative: custom title with zero sources
    insertWake('w:fake-custom', 'Arbitrary custom life plan', { dueAt: t + 20000 });
    insertEvent(db, { id: 'e:wake-fake-custom', kind: 'wake', at: t + 21000, text: 'due', payload: { wakeId: 'w:fake-custom', wakeKind: 'life', dueAt: t + 20000 } });
    db.prepare('UPDATE events SET source_key=? WHERE id=?').run('w:fake-custom', 'e:wake-fake-custom');
    link('e:wake-fake-custom', 'w:fake-custom');
    insertNote('m:bad-custom', 'BadCustomDiary', t + 22000, 'e:wake-fake-custom');

    db.close();

    const all = await env.req('/api/life-feed?category=all&limit=30');
    assert.equal(all.status, 200);
    const ids = new Set<string>(all.json.items.map((x: any) => x.id));
    assert.deepEqual(ids, new Set(['m:open-first-diary', 'rest:w:open-first-rest', 'm:open-switch-diary']));

    const diary = await env.req('/api/life-feed?category=diary&limit=30');
    assert.deepEqual(new Set<string>(diary.json.items.map((x: any) => x.id)), new Set(['m:open-first-diary', 'm:open-switch-diary']));

    const rest = await env.req('/api/life-feed?category=rest&limit=30');
    assert.deepEqual(rest.json.items.map((x: any) => x.id), ['rest:w:open-first-rest']);
  } finally {
    await env.close();
  }
});

test('P1-2: same-second unified total order across events and actions has zero misses or duplicates across pages', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    initStoreSchema(db, true);
    const groupRef = conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '-500');
    const alice = personRef('telegram', '901');
    const baseAt = 1798000000_000;

    // Force earlier rowid to have lexicographically GREATER id than later rowid at the exact same timestamp!
    insertEvent(db, {
      id: 'e:zz-earlier-line-1', at: baseAt, text: 'line-1', conversation: groupRef, actor: alice,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupRef, actorName: 'Lin', own: false, messageId: '1' },
    });
    insertEvent(db, {
      id: 'e:aa-later-line-2', at: baseAt, text: 'line-2', conversation: groupRef, actor: alice,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupRef, actorName: 'Lin', own: false, messageId: '2' },
    });
    // Also place an action at the exact same timestamp `baseAt` to test cross-stream tie breaking.
    insertAction(db, {
      id: 'a:mm-same-second', kind: 'tg_main__sendMessage', at: baseAt, conversation: groupRef, status: 'success',
      args: { text: 'action-same-sec' }, result: { message_id: 999 },
    });
    for (let i = 3; i <= 41; i++) {
      insertEvent(db, {
        id: `e:msg-${String(i).padStart(3, '0')}`, at: baseAt + (i - 2) * 20_000, text: `line-${i}`, conversation: groupRef, actor: alice,
        source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: groupRef, actorName: 'Lin', own: false, messageId: String(i) },
      });
    }
    db.close();

    const key = encodeConversationKey(['telegram', 'tg_main', '30001', 'group', '-500']);
    const p1 = await env.req(`/api/conversations/${key}/messages?limit=40`);
    assert.equal(p1.status, 200);
    assert.equal(p1.json.items.length, 40);
    assert.equal(p1.json.hasMore, true);
    assert.ok(p1.json.nextBefore);

    const p2 = await env.req(`/api/conversations/${key}/messages?limit=40&before=${encodeURIComponent(p1.json.nextBefore)}&revision=${encodeURIComponent(p1.json.revision)}`);
    assert.equal(p2.status, 200);
    assert.equal(p2.json.items.length, 2);
    assert.equal(p2.json.hasMore, false);

    const allIds = [...p1.json.items, ...p2.json.items].map((x: any) => x.id);
    assert.equal(allIds.length, 42);
    assert.equal(new Set(allIds).size, 42);
    assert.ok(allIds.includes('e:zz-earlier-line-1'));
    assert.ok(allIds.includes('e:aa-later-line-2'));
    assert.ok(allIds.includes('a:mm-same-second'));
    // Within same timestamp, descending order is: e:aa-later-line-2 (newer rowid) -> e:zz-earlier-line-1 (older rowid) -> a:mm-same-second (action rank < event rank).
    assert.equal(p1.json.items[0].id, 'e:aa-later-line-2');
    assert.equal(p2.json.items[0].id, 'a:mm-same-second');
    assert.equal(p2.json.items[1].id, 'e:zz-earlier-line-1');
  } finally {
    await env.close();
  }
});

test('P1-3: Discord result.id echo dedup (both arrival orders + cross-page) and Telegram numeric/string lossless receipts', async () => {
  const env = await createEnv();
  try {
    const db = new DatabaseSync(env.dbPath);
    initStoreSchema(db, true);
    const discordRef = conversationRef({ platform: 'discord', accountId: '200011234567890123' }, 'channel', '300111122223333444');
    const discordBot = personRef('discord', '200011234567890123');
    const sf1 = '500111122223333445'; // > Number.MAX_SAFE_INTEGER
    const sf2 = '500111122223333446';
    const sfUnknown = '500111122223333447';
    const baseAt = Date.now() - 200_000;

    // Order A: echo arrives AFTER action (Discord gateway standard)
    insertAction(db, {
      id: 'a:dc-1', kind: 'discord_main__createMessage', at: baseAt + 1000, conversation: discordRef, status: 'success',
      args: { channel_id: '300111122223333444', content: 'dc-after' }, result: { id: sf1 },
    });
    insertEvent(db, {
      id: 'e:dc-1-echo', at: baseAt + 1020, text: 'dc-after', conversation: discordRef, actor: discordBot,
      source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: discordRef, own: true, messageId: sf1 },
    });
    // Order B: echo arrives BEFORE action across a page boundary
    insertEvent(db, {
      id: 'e:dc-2-echo', at: baseAt + 2000, text: 'dc-before', conversation: discordRef, actor: discordBot,
      source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: discordRef, own: true, messageId: sf2 },
    });
    insertEvent(db, {
      id: 'e:dc-mid', at: baseAt + 2500, text: 'mid', conversation: discordRef, actor: personRef('discord', '999'),
      source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: discordRef, actorName: 'Peer', own: false, messageId: '500111122223333499' },
    });
    insertAction(db, {
      id: 'a:dc-2', kind: 'discord_main__createMessage', at: baseAt + 3000, conversation: discordRef, status: 'success',
      args: { channel_id: '300111122223333444', content: 'dc-before' }, result: { id: sf2 },
    });
    // Unknown action carrying result.id MUST stay unknown+needsVerification and MUST NOT suppress echo
    insertAction(db, {
      id: 'a:dc-unk', kind: 'discord_main__createMessage', at: baseAt + 4000, conversation: discordRef, status: 'unknown',
      args: { channel_id: '300111122223333444', content: 'dc-unknown' }, result: { id: sfUnknown, partial: true },
    });
    insertEvent(db, {
      id: 'e:dc-unk-echo', at: baseAt + 4020, text: 'dc-unknown', conversation: discordRef, actor: discordBot,
      source: { instance: 'discord_main', platform: 'discord', accountId: '200011234567890123', conversation: discordRef, own: true, messageId: sfUnknown },
    });

    // Telegram numeric 88 receipt: cross-page echo suppressed + quote resolves excerpt
    const tgRef = conversationRef({ platform: 'telegram', accountId: '30001' }, 'group', '-700');
    const tgBot = personRef('telegram', '30001');
    const tgPeer = personRef('telegram', '202');
    insertAction(db, {
      id: 'a:tg-num-88', kind: 'tg_main__sendMessage', at: baseAt + 1000, conversation: tgRef, status: 'success',
      args: { chat_id: -700, text: 'authored-num-88' }, result: { message_id: 88 },
    });
    insertEvent(db, {
      id: 'e:tg-filler', at: baseAt + 2000, text: 'filler', conversation: tgRef, actor: tgPeer,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: tgRef, actorName: 'Lin', own: false, messageId: '89' },
    });
    insertEvent(db, {
      id: 'e:tg-quote-88', quote: '88', at: baseAt + 3000, text: 'quotes-num-88', conversation: tgRef, actor: tgPeer,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: tgRef, actorName: 'Lin', own: false, messageId: '90' },
      payload: { message: { message_id: 90, reply_to_message: { chat: { id: -700 }, message_id: 88 } } },
    });
    insertEvent(db, {
      id: 'e:tg-echo-88', at: baseAt + 4000, text: 'authored-num-88', conversation: tgRef, actor: tgBot,
      source: { instance: 'tg_main', platform: 'telegram', accountId: '30001', conversation: tgRef, own: true, messageId: '88' },
    });
    db.close();

    const dcKey = encodeConversationKey(['discord', 'discord_main', '200011234567890123', 'channel', '300111122223333444']);
    const dcAll: any[] = [];
    let res = await env.req(`/api/conversations/${dcKey}/messages?limit=2`);
    assert.equal(res.status, 200);
    dcAll.push(...res.json.items);
    while (res.json.hasMore) {
      res = await env.req(`/api/conversations/${dcKey}/messages?limit=2&before=${encodeURIComponent(res.json.nextBefore)}&revision=${encodeURIComponent(res.json.revision)}`);
      assert.equal(res.status, 200);
      dcAll.push(...res.json.items);
    }
    assert.equal(dcAll.filter(x => x.text === 'dc-after').length, 1);
    assert.equal(dcAll.filter(x => x.text === 'dc-before').length, 1);
    assert.equal(dcAll.filter(x => x.text === 'dc-unknown').length, 2, 'unknown action must not suppress own echo');
    const unkAction = dcAll.find(x => x.id === 'a:dc-unk');
    assert.equal(unkAction.delivery?.status, 'unknown');
    assert.equal(unkAction.delivery?.needsVerification, true);

    const tgKey = encodeConversationKey(['telegram', 'tg_main', '30001', 'group', '-700']);
    const tgAll: any[] = [];
    res = await env.req(`/api/conversations/${tgKey}/messages?limit=1`);
    assert.equal(res.status, 200);
    tgAll.push(...res.json.items);
    while (res.json.hasMore) {
      res = await env.req(`/api/conversations/${tgKey}/messages?limit=1&before=${encodeURIComponent(res.json.nextBefore)}&revision=${encodeURIComponent(res.json.revision)}`);
      assert.equal(res.status, 200);
      tgAll.push(...res.json.items);
    }
    assert.equal(tgAll.filter(x => x.text === 'authored-num-88').length, 1, 'numeric 88 echo must be deduped cross-page');
    const quoteMsg = tgAll.find(x => x.id === 'e:tg-quote-88');
    assert.equal(quoteMsg.replyTo?.text, 'authored-num-88', 'quote of numeric 88 action must resolve excerpt');
  } finally {
    await env.close();
  }
});

test('operator lists, retries and dismisses quarantine through the daemon, with read-only offline inspection', async () => {
  const env = await createEnv();
  const store = new Store(env.dbPath);
  const path = '/api/events/quarantined';
  const post = (decision: string, id: unknown, origin = env.url) => env.req(path + '/' + decision, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ id }),
  });
  const refuse = () => {
    const item = store.claim(1)!;
    store.failObservations(new Set([item.batchId]), 'rejected', Date.now());
  };
  try {
    const event = store.receive({ key: 'test', at: Date.now(), kind: 'fixture', payload: {},
      text: 'hidden sk-synthetic-secret-value-999 ' + TOKEN + ' ' + 'a'.repeat(300) })!;
    refuse(); refuse();
    const offline = await env.req(path);
    assert.equal(offline.status, 200);
    assert.equal(offline.json.items.length, 1);
    assert.equal((await post('retry', event.id)).status, 409);
    const server = await serveControl(join(env.dir, 'control.sock'), request => handleControl(store, request),
      undefined, { configPath: env.configPath, database: env.dbPath });
    try {
      const result = await env.req(path);
      assert.equal(result.status, 200);
      const [item] = result.json.items;
      assert.equal(item.id, event.id);
      assert.equal(item.attempts, 2);
      assert.equal(item.category, 'rejected');
      assert.equal(item.conversation, null);
      assert.equal(item.conversationName, null);
      assert.ok(item.preview.length <= 200);
      assert.doesNotMatch(JSON.stringify(result.json), /sk-synthetic-secret-value-999|test-webui-token-synthetic-only/);
      assert.equal((await post('retry', null)).status, 400);
      assert.equal((await post('retry', event.id, 'https://other.invalid')).status, 403);
      assert.equal(store.pending(), 0);
      assert.deepEqual((await post('retry', event.id)).json, { items: [] });
      assert.equal(store.pending(), 1);
      refuse(); assert.equal(store.pending(), 1); refuse();
      assert.deepEqual((await post('dismiss', event.id)).json, { items: [] });
      assert.equal(store.pending(), 0);
      assert.equal(store.processedCount(), 0);
      assert.equal(store.claim(1), undefined);
    } finally { server.closeClients(); await server[Symbol.asyncDispose](); }
  } finally { store.close(); await env.close(); }
});

test('QQ group pictures and avatars are available as same-origin conversation images', async () => {
  const requests: string[] = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRnkAAAAASUVORK5CYII=', 'base64');
  let onFetch = () => {};
  const env = await createEnv({
    async fetchConversationImage(url, { checkUrl }) {
      checkUrl!(new URL(url));
      assert.throws(() => checkUrl!(new URL('https://example.invalid/redirect')));
      requests.push(url);
      onFetch();
      return { url, data: png, type: 'image/png' };
    },
  });
  try {
    enableQq(env);
    const db = new DatabaseSync(env.dbPath);
    const conversation = conversationRef({ platform: 'qq', accountId: '12345' }, 'group', '23456');
    const actor = personRef('qq', '34567');
    const photo = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=photo&rkey=SYNTHETIC';
    insertEvent(db, {
      id: 'e:photo', at: 1000, conversation, actor, text: '[image][image][mface]',
      content: { body: [], attachments: [photo, 'https://example.invalid/unavailable', 'http://gchat.qpic.cn/gchatpic_new/third']
        .map(target => ({ kind: 'image', target })) },
      source: { instance: 'qq_main', platform: 'qq', accountId: '12345', conversation, actor, actorName: 'Lin', own: false },
      payload: { message: [
        { type: 'image', data: { url: photo } },
        { type: 'image', data: { url: 'https://example.invalid/unavailable' } },
        { type: 'mface', data: { file: 'http://gchat.qpic.cn/gchatpic_new/third' } },
      ] },
    });
    // The most recent DM was sent by the resident, not the contact.
    const dm = conversationRef({ platform: 'qq', accountId: '12345' }, 'private', '34567');
    insertAction(db, { id: 'a:dm', at: 2000, conversation: dm, kind: 'qq_main__send_private_msg',
      status: 'success', args: { message: 'Hello' }, result: { message_id: 3 } });
    db.close();
    const key = encodeConversationKey(['qq', 'qq_main', '12345', 'group', '23456']);
    const list = await env.req('/api/conversations');
    const thread = await env.req('/api/conversations/' + key + '/messages');
    assert.equal(thread.status, 200);
    const group = list.json.items.find((v: any) => v.key === key);
    const privateChat = list.json.items.find((v: any) => v.conversationRef === dm);
    const peer = thread.json.items[0];
    assert.equal(peer.speakerRef, actor);
    assert.equal(group.snippet.hasMedia, true);
    assert.equal(peer.imageOnly, true);
    assert.equal(group.snippet.imageOnly, true);
    assert.equal(thread.json.conversation.avatarUrl, group.avatarUrl);
    assert.doesNotMatch(JSON.stringify([list.json, thread.json]), /qpic|qlogo|nt\.qq|SYNTHETIC|example.invalid/);
    assert.deepEqual(peer.media.map((item: any) => item.available), [true, false, true]);
    assert.equal((await env.req(peer.media[0].url, { auth: 'none' })).status, 401);
    assert.equal((await env.req(peer.avatarUrl.replace(key, privateChat.key))).status, 404);
    assert.equal((await env.req(peer.media[0].url, { method: 'POST' })).status, 405);
    assert.deepEqual(requests, []);
    for (const url of [group.avatarUrl, peer.avatarUrl, privateChat.avatarUrl, peer.media[0].url, peer.media[2].url]) {
      assert.match(url, /^\/api\/conversations\//);
      const response = await env.req(url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/png');
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const portrait = 'https://q1.qlogo.cn/g?b=qq&nk=34567&s=100';
    assert.deepEqual(requests, ['https://p.qlogo.cn/gh/23456/23456/100', portrait, portrait, photo, 'https://gchat.qpic.cn/gchatpic_new/third']);
    onFetch = () => { throw new Error(photo); };
    const expired = await env.req(peer.media[0].url);
    assert.equal(expired.status, 404);
    assert.doesNotMatch(JSON.stringify(expired.json), /SYNTHETIC/);
    onFetch = () => {
      const writer = new DatabaseSync(env.dbPath);
      writer.exec("DELETE FROM events WHERE id='e:photo'; INSERT OR REPLACE INTO settings(key,value) VALUES ('forgetSeq','1')");
      writer.close();
    };
    assert.equal((await env.req(peer.media[0].url)).status, 404);
    assert.equal((await env.req(peer.avatarUrl)).status, 404);
    assert.equal(requests.length, 7);
  } finally {
    await env.close();
  }
});

test('QQ pictures sent from the gallery require a successful, retained send', async () => {
  const env = await createEnv();
  try {
    enableQq(env);
    const db = new DatabaseSync(env.dbPath);
    const gallery = new DrawingLibrary(db, env.drawingsDir);
    gallery.initialize();
    const ref = 'drawing:aaaaaaaa-1111-4111-8111-111111111111';
    db.prepare('INSERT INTO gallery_drawings(id, data) VALUES (?, ?)').run(ref, JSON.stringify({ id: ref, extension: 'png' }));
    writeFileSync(join(env.drawingsDir, ref.slice(8) + '.png'), 'fixture');
    const conversation = conversationRef({ platform: 'qq', accountId: '12345' }, 'group', '23456');
    const args = { message: [{ type: 'image', data: { file: ref } }, { type: 'text', data: { text: 'A caption' } }] };
    for (const [i, status] of (['unknown', 'success', 'success'] as const).entries()) {
      insertAction(db, {
        id: 'a:pic' + i, at: 1000 + i, kind: 'qq_main__send_group_msg', conversation, status, args,
        content: { body: ['A caption'], drawings: [ref] },
        result: i === 1 ? { redacted: true } : { message_id: i },
      });
    }
    db.close();
    const key = encodeConversationKey(['qq', 'qq_main', '12345', 'group', '23456']);
    const thread = await env.req('/api/conversations/' + key + '/messages');
    const [unknown, redacted, sent] = thread.json.items;
    assert.deepEqual(unknown.media, []);
    assert.deepEqual(redacted.media, []);
    assert.equal(sent.text, 'A caption');
    assert.deepEqual(sent.media, [{ kind: 'drawing', available: true, url: '/api/gallery/' + encodeURIComponent(ref) + '/image?thumbnail=true' }]);
  } finally {
    await env.close();
  }
});

test('official QQ Bot uses account-scoped OpenIDs, explicit group portraits and MIME attachments', async () => {
  const fetched: string[] = [];
  const env = await createEnv({ async fetchConversationImage(url, options) {
    options.checkUrl!(new URL(url));
    fetched.push(url);
    return { url, data: Buffer.from('GIF89a'), type: 'image/gif' };
  } });
  try {
    const db = new DatabaseSync(env.dbPath);
    const account = { platform: 'qqbot', accountId: '10001' };
    const group = conversationRef(account, 'group', 'G9');
    const actor = personRef('qqbot', 'OPEN_ID');
    const source = { ...account, instance: 'qq_day', actor, own: false };
    const photo = 'multimedia.nt.qq.com.cn/download?fileid=example&rkey=OFFICIAL';
    const portrait = 'https://p.qlogo.cn/supplied/group.png';
    insertEvent(db, {
      id: 'e:bot-photo', content: qqBotContent({ attachments: [{ content_type: 'image/png', filename: 'a.png', url: photo }] }, ['10001']), at: 100, conversation: group, actor, source: { ...source, conversation: group }, text: '[image: a.png]',
      payload: { t: 'GROUP_AT_MESSAGE_CREATE', d: { group_avatar: portrait, author: { member_openid: 'OPEN_ID' },
        attachments: [{ content_type: 'image/png', filename: 'a.png', url: photo }] } },
    });
    const dm = conversationRef(account, 'private', 'OPEN_ID');
    insertEvent(db, { id: 'e:bot-dm', at: 101, conversation: dm, actor, source: { ...source, conversation: dm }, text: 'DM',
      payload: { t: 'C2C_MESSAGE_CREATE', d: { author: { user_openid: 'OPEN_ID' } } } });
    db.close();
    const list = await env.req('/api/conversations?platform=qqbot');
    const [peer, room] = list.json.items;
    const thread = await env.req('/api/conversations/' + room.key + '/messages');
    const [message] = thread.json.items;
    assert.equal(message.imageOnly, true);
    assert.equal(thread.json.conversation.avatarUrl, room.avatarUrl);
    assert.doesNotMatch(JSON.stringify([list.json, thread.json]), /OFFICIAL|qlogo|nt\.qq/);
    for (const url of [room.avatarUrl, peer.avatarUrl, message.avatarUrl, message.media[0].url]) {
      assert.equal((await env.req(url)).status, 200);
    }
    const user = 'https://q.qlogo.cn/qqapp/10001/OPEN_ID/100';
    assert.deepEqual(fetched, [portrait, user, user, 'https://' + photo]);
  } finally { await env.close(); }
});

test('an independent chat App can project images offline and revoke them through its manifest', async () => {
  let fetched = 0;
  const env = await createEnv({ async fetchConversationImage(url, options) {
    fetched++;
    options.checkUrl!(new URL(url));
    assert.throws(() => options.checkUrl!(new URL('https://blocked.example.org/file')));
    return { url, data: Buffer.from('GIF89a'), type: 'image/gif' };
  } });
  try {
    const dir = join(env.dir, 'apps', 'example');
    mkdirSync(dir);
    const app = { id: 'example', apiVersion: 3, category: 'chat',
      traits: { multiInstance: true, account: { platform: 'example', required: true, tokenOptional: true } },
      permissions: { network: ['images.example.org'] },
      chatPresentation: {
        label: 'Example', imageHosts: ['images.example.org', 'blocked.example.org'],
        avatars: { user: 'https://images.example.org/user/{id}', group: 'https://images.example.org/room/{id}' },
      },
    };
    const save = () => writeFileSync(join(dir, 'app.json'), JSON.stringify(app));
    save();
    writeFileSync(join(dir, 'index.mjs'), 'throw new Error("must never be executed");');
    env.writeConfig(cfg => { cfg.apps.example_main = { app: 'example', enabled: true, accountId: 'desk' }; });
    const db = new DatabaseSync(env.dbPath);
    const account = { platform: 'example', accountId: 'desk' };
    const conversation = conversationRef(account, 'group', 'club');
    const actor = personRef('example', 'artist');
    insertEvent(db, { id: 'e:sample', at: 10, text: 'hello', actor, conversation,
      source: { ...account, conversation, actor, instance: 'example_main', own: false },
      content: { body: ['hello'], attachments: ['images','blocked'].map(host => ({ kind: 'image', target: 'https://' + host + '.example.org/sample' })) },
      payload: { post: { blocks: ['images', 'blocked'].map(host => ({ format: 'photo', preview: { src: 'https://' + host + '.example.org/sample' } })) } },
    });
    db.close();
    const [room] = (await env.req('/api/conversations?platform=example')).json.items;
    const [msg] = (await env.req('/api/conversations/' + room.key + '/messages')).json.items;
    assert.equal(msg.media[1].available, false);
    for (const url of [room.avatarUrl, msg.avatarUrl, msg.media[0].url]) assert.equal((await env.req(url)).status, 200);
    app.permissions.network = [];
    save();
    for (const url of [room.avatarUrl, msg.avatarUrl, msg.media[0].url]) assert.equal((await env.req(url)).status, 404);
    assert.equal(fetched, 3);
  } finally { await env.close(); }
});

test('projected messages render retained replies, cards, and scoped image previews across pages', async () => {
  const fetched: string[] = [];
  const env = await createEnv({ async fetchConversationImage(url, options) {
    options.checkUrl!(new URL(url));
    fetched.push(url);
    return { url, data: Buffer.from('GIF89a'), type: 'image/gif' };
  } });
  try {
    enableQq(env);
    const db = new DatabaseSync(env.dbPath);
    const conversation = conversationRef({ platform: 'qq', accountId: '12345' }, 'group', '23456');
    const actor = personRef('qq', '34567');
    const source = { instance: 'qq_main', platform: 'qq', accountId: '12345', conversation, actor, actorName: 'Lin', own: false };
    const pic = 'https://gchat.qpic.cn/photo?rkey=HIDDEN';
    const thumb = 'https://gchat.qpic.cn/cover?rkey=HIDDEN';
    const reply = (id: number) => ({ type: 'reply', data: { id } });
    const body = (text: string) => ({ type: 'text', data: { text } });
    const card = { type: 'json', data: { data: JSON.stringify({ detail: {
      title: 'On the hill', app: 'Travel', desc: 'view sk-synthetic-secret-value-999',
      link: 'https://share.example.org/5', pic: thumb, raw: 'PRIVATE_RAW',
    } }) } };
    insertEvent(db, { id: 'e:pic', at: 100, conversation, actor, content: { body: [], attachments: [{ kind: 'image', target: pic }] }, text: '[image]', source: { ...source, messageId: '-8' },
      payload: { message: [{ type: 'image', data: { url: pic } }] } });
    insertEvent(db, { id: 'e:foreign', at: 110, conversation, actor, text: 'other instance',
      source: { ...source, instance: 'different', messageId: '-8' } });
    insertEvent(db, { id: 'e:reply', at: 200, conversation, actor, text: '[Quoted message -8]Nice', quote: '-8', content: { body: ['Nice'] }, source: { ...source, messageId: '9' },
      payload: { message: [reply(-8), body('Nice')] } });
    insertAction(db, { id: 'a:reply', kind: 'qq_main__send_group_msg', conversation, at: 300, status: 'success',
      content: { body: ['Indeed'] }, quote: '9', args: { message: [reply(9), body('Indeed')] }, result: { message_id: 10 } });
    insertEvent(db, { id: 'e:share', at: 400, conversation, actor, text: '[json]', source, payload: { message: [card] },
      content: { body: [], cards: [{ title: 'On the hill', source: 'Travel', description: 'view sk-synthetic-secret-value-999',
        url: 'https://share.example.org/5', target: thumb }] } });
    db.close();
    const key = encodeConversationKey(['qq', 'qq_main', '12345', 'group', '23456']);
    const url = '/api/conversations/' + key + '/messages?limit=1';
    const list = await env.req('/api/conversations?platform=qq');
    assert.equal(list.json.items[0].snippet.text, 'On the hill');
    const first = await env.req(url);
    const share = first.json.items[0];
    assert.equal(share.text, '');
    assert.equal(share.cards[0].title, 'On the hill');
    assert.equal(share.cards[0].url, 'https://share.example.org/5');
    assert.equal(share.cards[0].source, 'Travel');
    assert.doesNotMatch(JSON.stringify(first.json), /HIDDEN|PRIVATE_RAW|sk-synthetic-secret-value-999/);
    const next = async (page: any) => env.req(url + '&before=' + page.json.nextBefore);
    const second = await next(first);
    assert.equal(second.json.items[0].text, 'Indeed');
    assert.equal(second.json.items[0].replyTo.text, 'Nice');
    const third = await next(second);
    const message = third.json.items[0];
    assert.equal(message.text, 'Nice');
    assert.equal(message.replyTo.speakerName, 'Lin');
    assert.equal(message.replyTo.imageOnly, true);
    assert.doesNotMatch(JSON.stringify(third.json), /HIDDEN|other instance|Quoted message/);
    assert.equal((await next(third)).status, 200);
    assert.deepEqual(fetched, []);
    assert.equal((await env.req(share.cards[0].imageUrl)).status, 200);
    assert.equal((await env.req(message.replyTo.imageUrl)).status, 200);
    assert.deepEqual(fetched, [thumb, pic]);
    const writer = new DatabaseSync(env.dbPath);
    writer.exec("DELETE FROM events WHERE id IN ('e:pic','e:share')");
    writer.close();
    assert.equal((await env.req(share.cards[0].imageUrl)).status, 404);
    assert.equal((await env.req(message.replyTo.imageUrl)).status, 404);
    const missing = (await env.req('/api/conversations/' + key + '/messages')).json.items.find((m: any) => m.id === 'e:reply');
    assert.deepEqual(missing.replyTo, { id: '-8', text: '', speakerName: null });
  } finally { await env.close(); }
});

test('expired projected images refresh once through the bound read-only App, with host and deletion checks', async () => {
  const stored = 'https://gchat.qpic.cn/pic?sig=old';
  const fresh = 'https://gchat.qpic.cn/pic?sig=fresh';
  let returned = fresh;
  let forget = false;
  let requests = 0;
  const calls: string[][] = [];
  const env = await createEnv({ async fetchConversationImage(url, options) {
    requests++;
    options.checkUrl!(new URL(url));
    if (url === stored) throw new Error('HTTP 400');
    assert.equal(url, fresh);
    return { url, data: Buffer.from('GIF89a'), type: 'image/gif' };
  } });
  const db = new DatabaseSync(env.dbPath);
  const server = await serveControl(join(env.dir, 'control.sock'), request => {
    if (request.args[0] !== 'apps' || request.args[1] !== 'manage') return {};
    calls.push(request.args);
    if (forget) db.exec("DELETE FROM events WHERE id='e:stale'");
    return { url: returned };
  }, undefined, { configPath: env.configPath, database: env.dbPath });
  try {
    enableQq(env);
    const path = join(env.dir, 'apps', 'snowluma', 'app.json');
    const app = JSON.parse(readFileSync(path, 'utf8'));
    app.chatPresentation.refreshCommand = 'read_preview';
    writeFileSync(path, JSON.stringify(app));
    const conversation = conversationRef({ platform: 'qq', accountId: '12345' }, 'group', '23456');
    insertEvent(db, { id: 'e:stale', at: 100, conversation, actor: personRef('qq', '34567'), text: '[image]',
      source: { instance: 'qq_main', conversation, own: false },
      content: { body: [], attachments: [{ kind: 'image', target: stored }] } });
    const key = encodeConversationKey(['qq', 'qq_main', '12345', 'group', '23456']);
    const res = await env.req('/api/conversations/' + key + '/messages');
    const url = res.json.items[0].media[0].url;
    assert.equal(calls.length, 0);
    assert.equal((await env.req(url)).status, 200);
    assert.equal(requests, 2);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.slice(0, 6), ['apps', 'manage', '--read-only', '--expect-app', 'snowluma', '--expect-binding']);
    assert.ok(calls[0]![6]);
    assert.deepEqual(calls[0]!.slice(7, 9), ['qq_main', 'read_preview']);
    assert.deepEqual(JSON.parse(calls[0]![9]!), { eventId: 'e:stale', index: 0 });
    returned = 'https://untrusted.invalid/pic';
    assert.equal((await env.req(url)).status, 404);
    assert.equal(requests, 3);
    returned = fresh;
    forget = true;
    assert.equal((await env.req(url)).status, 404);
    assert.equal(requests, 4);
  } finally {
    server.closeClients();
    await server[Symbol.asyncDispose]();
    db.close();
    await env.close();
  }
});

test('inline mentions and faces use scoped names across sends, snippets and quoted messages', async () => {
  const env = await createEnv();
  try {
    enableQq(env);
    const db = new DatabaseSync(env.dbPath);
    const conversation = 'qq:12345:group:23456';
    const actor = 'qq:user:34567';
    const source = { instance: 'qq_main', platform: 'qq', accountId: '12345', conversation, actor, actorName: 'Lin', own: false };
    const words = (text: string) => ({ type: 'text', data: { text } });
    const mention = (qq: string, name?: string) => ({ type: 'at', data: { qq, name } });
    const face = { type: 'face', data: { id: 32 } };
    insertEvent(db, { id: 'e:start', at: 100, conversation, actor, source: { ...source, messageId: '1' }, text: 'Thanks!' });
    insertEvent(db, { id: 'e:elsewhere', at: 110, conversation: 'qq:12345:group:123', actor,
      source: { ...source, conversation: 'qq:12345:group:123', actorName: 'Other room' }, text: 'Other' });
    insertEvent(db, { id: 'e:foreign', at: 120, conversation, actor,
      source: { ...source, instance: 'other', actorName: 'Other account' }, text: 'Other' });
    insertEvent(db, { id: 'e:mixed', at: 200, conversation, actor, source: { ...source, messageId: '2' },
      text: '[Quoted message 1][@34567]Token?[face 32][image]', quote: '1',
      content: { body: [{ kind: 'mention', id: '34567' }, 'Token?', { kind: 'face', id: '32', symbol: '🤔' }],
        attachments: [{ kind: 'image', target: 'https://gchat.qpic.cn/photo?rkey=PRIVATE' }] },
      payload: { message: [{ type: 'reply', data: { id: 1 } }, mention('34567'), words('Token?'), face,
        { type: 'image', data: { url: 'https://gchat.qpic.cn/photo?rkey=PRIVATE' } }] } });
    insertEvent(db, { id: 'e:literal', at: 210, conversation, actor, source, text: '[image][image]', content: { body: ['[image]'], attachments: [{ kind: 'image' }] },
      payload: { message: [words('[image]'), { type: 'image' }] } });
    insertEvent(db, { id: 'e:unknown', at: 220, conversation, actor, source, text: '[@9999999][face 909][record]',
      content: { body: [{ kind: 'mention', id: '9999999' }, { kind: 'face', id: '909', name: 'sk-synthetic-secret-value-999' }, { kind: 'record' }] },
      payload: { message: [mention('9999999'), { type: 'face', data: { id: 909, name: 'sk-synthetic-secret-value-999' } },
        { type: 'record', data: { file: 'PRIVATE' } }] } });
    insertAction(db, { id: 'a:send', kind: 'qq_main__send_group_msg', at: 300, conversation, status: 'success',
      quote: '2', content: { body: [{ kind: 'mention', everyone: true }, { kind: 'mention', id: '34567', name: '@Sky' }, { kind: 'face', id: '32', symbol: '🤔' }] },
      args: { message: [{ type: 'reply', data: { id: 2 } }, mention('all'), mention('34567', '@Sky'), face] },
      result: { message_id: 3 } });
    db.close();
    const key = encodeConversationKey(['qq', 'qq_main', '12345', 'group', '23456']);
    const url = '/api/conversations/' + key + '/messages?limit=3';
    const list = await env.req('/api/conversations?platform=qq');
    assert.equal(list.json.items.find((v: any) => v.key === key).snippet.text, '@everyone @Sky 🤔');
    const first = await env.req(url);
    const [literal, unknown, sent] = first.json.items;
    assert.equal(literal.text, '[image]');
    assert.equal(literal.imageOnly, false);
    assert.equal(unknown.parts[0].text, '@…9999');
    assert.equal(unknown.parts[1].id, '909');
    assert.equal(unknown.parts[2].text, 'Voice message');
    assert.equal(sent.text, '@everyone @Sky 🤔');
    assert.equal(sent.replyTo.text, '@Lin Token?🤔');
    const beforeName = await env.req(url.replace('limit=3', 'limit=2'));
    const writer = new DatabaseSync(env.dbPath);
    insertEvent(writer, { id: 'e:next', at: 400, conversation, actor: 'qq:user:9999999',
      source: { ...source, actor: 'qq:user:9999999', actorName: 'New speaker' }, text: 'Hey!' });
    writer.close();
    assert.equal((await env.req(url + '&before=' + beforeName.json.nextBefore)).status, 200);
    const second = await env.req(url + '&before=' + first.json.nextBefore);
    const mixed = second.json.items.at(-1);
    assert.equal(mixed.replyTo.text, 'Thanks!');
    assert.equal(mixed.text, sent.replyTo.text);
    assert.equal(mixed.media.length, 1);
    assert.deepEqual(mixed.parts.map((v: any) => v.kind), ['mention', 'text', 'face']);
    assert.doesNotMatch(JSON.stringify([first.json, second.json]), /PRIVATE|sk-synthetic-secret-value-999|Other room|Other account/);
  } finally { await env.close(); }
});

test('offline history reads App content without selectors and rechecks current permissions on every preview', async () => {
  const fetched: string[] = [];
  const env = await createEnv({ async fetchConversationImage(url, options) {
    options.checkUrl!(new URL(url));
    fetched.push(url);
    return { url, data: Buffer.from('GIF89a'), type: 'image/gif' };
  } });
  try {
    const dir = join(env.dir, 'apps', 'sample');
    mkdirSync(dir);
    const account = { platform: 'sample', accountId: 'desk' };
    const instance = 'sample_main';
    const manifest = { id: 'sample', apiVersion: 3, category: 'chat',
      traits: { multiInstance: true, account: { platform: 'sample', required: true, tokenOptional: true } },
      permissions: { network: ['images.example.org'] },
      chatPresentation: { label: 'Sample', linkHosts: ['share.example.org'], imageHosts: ['images.example.org', 'blocked.example.org'] },
    };
    const save = () => writeFileSync(join(dir, 'app.json'), JSON.stringify(manifest));
    save();
    writeFileSync(join(dir, 'index.mjs'), 'throw new Error("offline reads cannot execute this package")');
    env.writeConfig(cfg => { cfg.apps[instance] = { app: 'sample', enabled: true, accountId: 'desk' }; });
    const conversation = conversationRef(account, 'group', 'club');
    const source = { ...account, conversation, conversationType: 'group' as const, instance, actor: personRef('sample', 'person'), actorName: 'Kai',
      own: false, addressed: false, attention: 'normal' as const };
    const photo = 'https://images.example.org/photo?sig=HIDDEN';
    const thumb = 'https://images.example.org/cover?sig=HIDDEN';
    const store = new Store(env.dbPath);
    try {
      store.receive({ key: 'a', kind: 'message', at: 1, text: 'TRANSPORT', payload: { raw: 'PRIVATE' },
        source: { ...source, messageId: 'photo', message: { type: 'message' } } }, false, {
        body: [], attachments: [{ kind: 'image', target: photo }],
      });
      const binding = { effect: 'send' as const, account, instance, quotes: [{ messageId: 'photo' }],
        content: { body: ['[image]', { kind: 'mention' as const, id: 'person' }, 'hi'] }, receipt: () => ({ ids: ['sent'] }) };
      const { action } = store.beginAction('send', 'publish', { text: 'TRANSPORT' }, [], [], null, conversation, true, binding);
      store.finishAction(action.id, 'success', {}, conversation, binding);
      store.receive({ key: 'b', kind: 'message', at: action.createdAt + 20, text: 'TRANSPORT', payload: { raw: 'PRIVATE' },
        source: { ...source, messageId: 'share', message: { type: 'message', quotes: [{ messageId: 'sent' }] } } }, false, {
        body: [], cards: [{ title: 'Hill', source: 'sk-synthetic-secret-value-999', url: 'https://share.example.org/ok', target: thumb },
          { title: 'Bad', url: 'https://share.example.org/path?sig=HIDDEN', target: 'https://blocked.example.org/1' }],
        attachments: [{ kind: 'image', target: 'https://blocked.example.org/2' }],
      });
    } finally { store.close(); }

    const [room] = (await env.req('/api/conversations?platform=sample')).json.items;
    assert.equal(room.snippet.text, 'Hill');
    const url = '/api/conversations/' + room.key + '/messages?limit=1';
    const first = (await env.req(url)).json;
    const share = first.items[0];
    assert.equal(share.replyTo.text, '[image]@Kai hi');
    assert.equal(share.cards[0].url, 'https://share.example.org/ok');
    assert.equal(share.cards[1].url, undefined);
    assert.equal(share.cards[1].imageUrl, undefined);
    assert.equal(share.media[0].available, false);
    const second = (await env.req(url + '&before=' + first.nextBefore)).json;
    const send = second.items[0];
    assert.equal(send.text, share.replyTo.text);
    assert.equal(send.replyTo.imageOnly, true);
    const third = (await env.req(url + '&before=' + second.nextBefore)).json;
    assert.equal(third.items[0].media[0].url, send.replyTo.imageUrl);
    assert.doesNotMatch(JSON.stringify([room, first, second, third]), /HIDDEN|PRIVATE|TRANSPORT|sk-synthetic-secret-value-999/);
    assert.deepEqual(fetched, []);
    for (const path of [share.cards[0].imageUrl, send.replyTo.imageUrl]) assert.equal((await env.req(path)).status, 200);
    assert.deepEqual(fetched, [thumb, photo]);
    manifest.permissions.network = [];
    manifest.chatPresentation.linkHosts = ['other.example.org'];
    save();
    for (const path of [share.cards[0].imageUrl, send.replyTo.imageUrl]) assert.equal((await env.req(path)).status, 404);
    const revoked = (await env.req(url)).json.items[0];
    assert.equal(revoked.cards[0].url, undefined);
    assert.equal(revoked.cards[0].imageUrl, undefined);
    assert.equal(revoked.cards[0].title, 'Hill');
    assert.equal(fetched.length, 2);
  } finally { await env.close(); }
});

test('an offline pre-projection database opens before upgrade and keeps legacy and new rows together', async () => {
  const env = await createEnv({ async fetchConversationImage(url, options) {
    options.checkUrl!(new URL(url));
    return { url, data: Buffer.from('GIF89a'), type: 'image/gif' };
  } });
  try {
    enableQq(env);
    const conversation = conversationRef({ platform: 'qq', accountId: '12345' }, 'group', '23456');
    const db = new DatabaseSync(env.dbPath);
    try {
      db.exec(`DROP TRIGGER invalidate_event_content;
        DROP TRIGGER invalidate_action_content;
        ALTER TABLE events DROP COLUMN chat_content;
        ALTER TABLE actions DROP COLUMN chat_content;`);
      insertEvent(db, { id: 'e:old', at: 10, conversation, text: '[image]',
        source: { instance: 'qq_main', platform: 'qq', accountId: '12345', conversation, own: false, messageId: '42' },
        payload: { message: [{ type: 'image', data: { url: 'https://gchat.qpic.cn/photo' } }] } });
      insertAction(db, { id: 'a:old', at: 11, conversation, kind: 'qq_main__send_group_msg',
        status: 'success', args: { message: 'Old reply' }, result: { message_id: 43 } });
    } finally { db.close(); }
    const [room] = (await env.req('/api/conversations?platform=qq')).json.items;
    assert.equal(room.snippet.text, null);
    const url = '/api/conversations/' + room.key + '/messages';
    const before = (await env.req(url)).json.items;
    assert.deepEqual(before[0].media, []);
    const store = new Store(env.dbPath);
    try {
      assert.equal(store.db.prepare("SELECT chat_content FROM events WHERE id='e:old'").get()!.chat_content, null);
      const counts = await migrateChatHistory(store, 'qq_main', { platform: 'qq', accountId: '12345' }, {
        event: () => ({ type: 'message', content: { body: [], attachments: [{ kind: 'image', target: 'https://gchat.qpic.cn/photo' }] } }),
        action: (_, args) => ({ effect: 'send', content: { body: [String(args.message)] } }),
      });
      assert.deepEqual(counts, { events: 1, actions: 1 });
      store.receive({ key: 'new', kind: 'message', at: 20, text: 'TRANSPORT', payload: { message: [
        { type: 'image', data: { url: 'https://gchat.qpic.cn/not-a-preview' } },
      ] }, source: { platform: 'qq', accountId: '12345', conversation, conversationType: 'group',
        instance: 'qq_main', messageId: '44', own: false, addressed: false, attention: 'normal',
        message: { type: 'message', quotes: [{ messageId: '42' }] } } }, false, { body: ['New reply'] });
    } finally { store.close(); }
    const after = (await env.req(url)).json.items;
    assert.equal(after.length, 3);
    assert.equal(after[1].text, 'Old reply');
    assert.equal(after[2].text, 'New reply');
    assert.deepEqual(after[2].media, []);
    assert.equal(after[2].replyTo.imageUrl, after[0].media[0].url);
    assert.equal((await env.req(after[0].media[0].url)).status, 200);
  } finally { await env.close(); }
});

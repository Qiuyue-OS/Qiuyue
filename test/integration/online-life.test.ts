import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage as answer, fauxProvider, fauxToolCall as call } from '@earendil-works/pi-ai';
import { xiaohongshuShareLink } from '../../packages/xiaohongshu/index.js';
import { AppHost } from '../../src/app-host.js';
import { AppManager, type AppInstanceConfig } from '../../src/app-manager.js';
import { AppRegistry } from '../../src/app-registry.js';
import { createMockQqRegistration } from '../helpers/mock-qq-app.js';
import { PiBrain } from '../../src/brain.js';
import { Store } from '../../src/store.js';
import { createTools, forReview } from '../../src/tools.js';
import { type ThoughtContext } from '../../src/tool-runtime.js';
import {
  installPackagedApp,
  makeAppTestConfig,
  makeMockSnowlumaClientFactory,
} from '../helpers/packaged-apps.js';
import { fastClock, imageTransport, instanceIdFor } from '../../packages/online-reading/test/fixtures.js';
import { biliTransport, video } from '../../packages/bilibili/test/fixtures.js';
import { xhsTransport, note } from '../../packages/xiaohongshu/test/fixtures.js';

const QQ_MAIN_ID = '1000000001';
const QQ_ALT_ID = '1000000002';
const group = (id: number, account = QQ_MAIN_ID) => `qq:${account}:group:${id}`;
const friend = (id: number) => `qq:${QQ_MAIN_ID}:private:${id}`;

function receiveQqEvent(store: Store, text = 'Hello', groupId = 100) {
  return store.receive({
    key: `adapter:qq:${QQ_MAIN_ID}:${crypto.randomUUID()}`,
    kind: 'message',
    at: Date.now(),
    text,
    payload: { message: [{ type: 'text', data: { text } }] },
    source: {
      platform: 'qq',
      accountId: QQ_MAIN_ID,
      instance: 'qq_main',
      conversation: `qq:${QQ_MAIN_ID}:group:${groupId}`,
      conversationType: 'group',
      actor: 'qq:user:7',
      own: false,
      addressed: true,
      attention: 'normal',
    },
  })!;
}

async function createBrainFixture(
  t: TestContext,
  platform: 'bilibili' | 'xiaohongshu',
  fetcher: typeof fetch,
  options: {
    qqExecute?: (instanceId: string, action: string, args: Record<string, unknown>) => Promise<unknown>;
    qqInstances?: Record<string, AppInstanceConfig>;
    credential?: string;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-online-brain-'));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, platform);
  t.mock.method(globalThis, 'fetch', fetcher);

  const store = new Store(':memory:');
  const sent: { instance: string; kind: string; args: Record<string, unknown> }[] = [];
  const snowlumaReg = createMockQqRegistration({
    store,
    createClient: makeMockSnowlumaClientFactory(async (inst, action, args) => {
      sent.push({ instance: inst, kind: action, args });
      if (options.qqExecute) return options.qqExecute(inst, action, args);
      if (action === 'get_group_msg_history') return { messages: [] };
      if (action === 'get_msg') return { group_id: 100, message_type: 'group', message_id: -42 };
      return { message_id: -42 };
    }),
  });

  const instanceId = instanceIdFor(platform);
  const qqApps: Record<string, AppInstanceConfig> = options.qqInstances ?? {
    qq_main: {
      app: 'snowluma',
      enabled: true,
      accountId: QQ_MAIN_ID,
      settings: { features: { stickers: false, faces: false, qzoneShare: false } },
    },
  };
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      ...qqApps,
      [instanceId]: { app: platform, enabled: true },
    },
  });

  const registry = new AppRegistry({ appsDirectory: appsDir, builtins: [snowlumaReg] });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => {
      if (name === 'SNOWLUMA_TOKEN') return 'qq-token';
      return options.credential ?? (platform === 'bilibili' ? 'SESSDATA=private-session; bili_jct=private-csrf; unrelated=secret' : 'private-token');
    },
  });
  await manager.start();

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const fauxStream = (m: any, c: any, o: any) => models.streamSimple(m, c, { ...o, cacheRetention: 'none' });

  let brain!: PiBrain;
  let tools!: ReturnType<typeof createTools>;
  let reviewTools!: ReturnType<typeof createTools>;
  const restart = () => {
    tools = createTools(cfg as any, store, () => brain.thought, undefined, host);
    brain = new PiBrain(cfg as any, store, tools, { model: faux.getModel(), stream: fauxStream });
    const reviewThought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false, reviewing: true };
    reviewTools = forReview(createTools(cfg as any, store, () => reviewThought, undefined, host));
    return brain;
  };
  restart();

  t.after(async () => {
    await manager.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    cfg,
    store,
    registry,
    host,
    manager,
    faux,
    sent,
    get brain() { return brain; },
    get tools() { return tools; },
    get reviewTools() { return reviewTools; },
    restart,
  };
}

test('platform tools are opt-in, join the same life wake, share pause rules, and only history is available to review', async t => {
  fastClock(t); const transport = biliTransport();
  const f = await createBrainFixture(t, 'bilibili', transport.fetcher);
  assert.deepEqual(
    f.reviewTools.current().filter(tool => tool.name.startsWith('bili_main__')).map(tool => tool.name),
    ['bili_main__history'],
  );
  f.store.setSetting('lifeEnabled', true); f.store.schedule('Some free time', 'life', Date.now() - 1000); f.store.enqueueDue();
  f.faux.setResponses([
    context => { assert.match(JSON.stringify(context), /Browse Bilibili/); return answer(call('bili_main__browse', { query: 'cloud drawing' })); },
    answer(call('bili_main__read', { input: video })),
    answer(''),
  ]);
  await f.brain.run(f.store.claim(20)!);
  const source = f.store.recent(50).find(item => item.kind === 'app:bili_main:reading')!;
  assert.ok(source); assert.equal(f.sent.filter(s => s.kind.startsWith('send_')).length, 0, 'browsing does not automatically share');
  await f.tools.current().find(tool => tool.name === 'remember')!.execute('memory', { kind: 'experience', title: 'Cloud drawing tutorial', content: 'I read the first 80 subtitle lines of the cloud drawing tutorial.', importance: 5, sources: [source.id] });
  await f.tools.current().find(tool => tool.name === 'update_pursuit')!.execute('pursuit', { title: 'Learn cloud drawing', progress: 'Continue the tutorial from subtitle 80 tomorrow.', fictional: false });
  f.restart();
  assert.equal(f.store.pursuits()[0]?.fictional, false); assert.ok(f.store.search('Cloud drawing tutorial', 5).length);
  f.store.schedule('Continue my reading', 'life', Date.now() - 1000); f.store.enqueueDue();
  f.faux.setResponses([context => { const text = JSON.stringify(context); assert.match(text, /Continue the tutorial from subtitle 80/); assert.ok(text.includes(new Date(source.at).toISOString()), 'the life wake knows when browsing last happened'); return answer(''); }]);
  await f.brain.run(f.store.claim(20)!);
  const held = f.tools.current().find(tool => tool.name === 'bili_main__browse')!;
  f.store.setSetting('paused', true); await assert.rejects(held.execute('paused', {}), /paused/);
  f.store.setSetting('paused', false);
  const biliInst = f.host.get('bili_main')!;
  f.host.install(f.host.installed().filter(item => item !== biliInst));
  assert.ok(!f.tools.current().some(tool => tool.name === 'bili_main__browse'));
  await assert.rejects(held.execute('old', {}), /reloaded/);

  assert.equal(f.registry.get('bilibili')?.manifest.defaultEnabled, false);
});

test('the primary brain sees Xiaohongshu text and images in the response immediately after xhs_main__read', async t => {
  fastClock(t); await imageTransport(t); const transport = xhsTransport();
  const f = await createBrainFixture(t, 'xiaohongshu', transport.fetcher);
  receiveQqEvent(f.store);
  let calls = 0;
  f.faux.setResponses([
    () => { calls++; return answer(call('xhs_main__read', { input: `https://www.xiaohongshu.com/explore/${note}?xsec_token=note-access-token` })); },
    context => {
      calls++;
      const result = context.messages.findLast(message => message.role === 'toolResult');
      assert.ok(result && result.role === 'toolResult'); assert.equal(result.toolName, 'xhs_main__read');
      assert.ok(result.content.some(item => item.type === 'image'));
      assert.ok(result.content.some(item => item.type === 'text' && item.text.includes('My watercolor method')));
      return answer('');
    },
  ]);
  await f.brain.run(f.store.claim(20)!);
  assert.equal(calls, 2, 'one model call selects the read, the next receives both text and pictures');
  assert.equal(f.sent.filter(s => s.kind.startsWith('send_')).length, 0);
});

test('Bilibili card sharing uses cached aid, validates patched get_mini_app_ark output, preserves unknown outcomes, and obeys QQ permissions', async t => {
  fastClock(t);
  const transport = biliTransport();
  const qqCalls: { instance: string; action: string; args: Record<string, unknown> }[] = [];
  let arkMode: 'patched' | 'unpatched' | 'unsigned' = 'patched';
  let loseSend = false;
  const makeCard = (args: Record<string, unknown>) => ({
    ver: '1.0.0.19',
    prompt: `[QQ小程序]${args.title}`,
    config: arkMode === 'unsigned' ? { type: 'normal' } : { type: 'normal', token: 'sig-token-1' },
    app: 'com.tencent.miniapp_01',
    view: 'view_8C8E89B49BE609866298ADDFF2DBABA4',
    meta: {
      detail_1: {
        appid: '1109937557',
        title: '哔哩哔哩',
        desc: args.title,
        preview: 'https://qq.ugcimg.cn/preview',
        url: 'm.q.qq.com/a/s/short',
        ...(arkMode === 'patched' ? { qqdocurl: args.web_url } : {}),
      },
    },
  });
  const qqExec = async (inst: string, action: string, args: Record<string, unknown>) => {
    qqCalls.push({ instance: inst, action, args });
    if (action === 'get_mini_app_ark') return { data: makeCard(args) };
    if (action === 'send_group_msg' || action === 'send_private_msg') {
      if (loseSend) throw new Error('receipt lost');
      return { message_id: action === 'send_group_msg' ? -101 : -202 };
    }
    return {};
  };

  const f = await createBrainFixture(t, 'bilibili', transport.fetcher, { qqExecute: qqExec });
  f.brain.thought.lifeOnly = false;
  const tool = (name: string) => f.tools.current().find(item => item.name === name);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await tool(name)!.execute('test', args);
    return JSON.parse((result.content[0] as { text: string }).text);
  };

  assert.ok(tool('bili_main__share'));
  assert.ok(!f.reviewTools.current().some(item => item.name === 'bili_main__share'));
  assert.equal(f.host.chatTarget('bili_main__share', { input: video, conversation: group(100) }), `qq:${QQ_MAIN_ID}:group:100`);
  assert.equal(f.host.chatTarget('bili_main__share', { input: video, conversation: group(100) }, true), `qq:${QQ_MAIN_ID}:group:100`);

  // Read once so aid, title, and cover are cached locally.
  await run('bili_main__read', { input: video });
  const biliRequestsAfterRead = transport.requests.length;

  // Unpatched SnowLuma (missing qqdocurl) and unsigned cards fail before sending (status=failed).
  arkMode = 'unpatched';
  await assert.rejects(run('bili_main__share', { input: video, conversation: group(100) }), (error: Error) => {
    assert.match(error.message, /without qqdocurl/);
    assert.doesNotMatch(error.message, /inspect_actions/);
    return true;
  });
  assert.equal(qqCalls.filter(c => c.action === 'send_group_msg').length, 0);
  assert.equal(f.store.actions().at(-1)?.status, 'failed');
  arkMode = 'unsigned';
  await assert.rejects(run('bili_main__share', { input: video, conversation: group(100) }), /signature token/);
  assert.equal(qqCalls.filter(c => c.action === 'send_group_msg').length, 0);
  assert.equal(f.store.actions().at(-1)?.status, 'failed');
  assert.equal(transport.requests.length, biliRequestsAfterRead, 'cached aid and cover avoid extra Bilibili HTTP reads');

  // Patched SnowLuma sends the signed json card and records one conversation-scoped action.
  arkMode = 'patched';
  const shared = await run('bili_main__share', { input: video, conversation: group(100) });
  assert.equal(shared.outcome, 'success'); assert.equal(shared.id, video); assert.equal(shared.conversation, group(100));
  assert.equal(shared.message_id, -101); assert.equal(transport.requests.length, biliRequestsAfterRead);
  const arkCall = qqCalls.filter(c => c.action === 'get_mini_app_ark').at(-1)!;
  assert.deepEqual(arkCall.args, {
    type: 'bili', title: 'Clouds', desc: 'Draw clouds', pic_url: 'https://i0.hdslb.com/cover.jpg',
    jump_url: `pages/video/video?avid=42&bvid=${video}`, web_url: `https://www.bilibili.com/video/${video}`,
  });
  const sendCall = qqCalls.filter(c => c.action === 'send_group_msg').at(-1)!;
  assert.equal(sendCall.args.group_id, 100);
  const sentSegments = sendCall.args.message as { type: string; data: { data: string } }[];
  assert.equal(sentSegments[0]!.type, 'json');
  assert.equal(JSON.parse(sentSegments[0]!.data.data).meta.detail_1.qqdocurl, `https://www.bilibili.com/video/${video}`);
  const action = f.store.actions().find(item => item.id === shared.actionId)!;
  assert.equal(action.kind, 'app:bili_main:share');
  assert.equal(action.conversation, `qq:${QQ_MAIN_ID}:group:100`);
  assert.equal(f.store.sentMessage(-101, { platform: 'qq', accountId: QQ_MAIN_ID }), true);

  // A short b23.tv link with ?p=2 routes to private chat and keeps the part in web_url.
  const privateShare = await run('bili_main__share', { input: 'https://b23.tv/abc123', conversation: friend(7) });
  assert.equal(privateShare.conversation, friend(7)); assert.equal(privateShare.url, `https://www.bilibili.com/video/${video}?p=2`);
  assert.equal(f.store.actions().find(item => item.id === privateShare.actionId)?.conversation, `qq:${QQ_MAIN_ID}:private:7`);

  // A lost send receipt leaves an unknown outcome and prevents repeating get_mini_app_ark or send.
  loseSend = true;
  await assert.rejects(run('bili_main__share', { input: video, conversation: group(200) }), /"outcome":"unknown"/);
  const callsBeforeRetry = qqCalls.length;
  await assert.rejects(run('bili_main__share', { input: video, conversation: group(200) }), /"reused":true/);
  assert.equal(qqCalls.length, callsBeforeRetry);
  loseSend = false;

  // Input validation.
  await assert.rejects(run('bili_main__share', { input: video }), /Invalid arguments/);

  // Operator permission boundaries on qq_main.
  const noPrivate = await createBrainFixture(t, 'bilibili', transport.fetcher, {
    qqExecute: qqExec,
    qqInstances: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_MAIN_ID,
        tools: { allow: '*', deny: ['send_private_msg'] },
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
  });
  noPrivate.brain.thought.lifeOnly = false;
  const npShare = noPrivate.tools.current().find(item => item.name === 'bili_main__share')!;
  assert.ok(npShare);
  await assert.rejects(npShare.execute('np', { input: video, conversation: friend(8) }), /send_private_msg/);

  const noArkCalls: { action: string; args: Record<string, unknown> }[] = [];
  const noArk = await createBrainFixture(t, 'bilibili', transport.fetcher, {
    qqExecute: async (_instance, action, args) => {
      noArkCalls.push({ action, args });
      return { message_id: 991 };
    },
    qqInstances: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_MAIN_ID,
        tools: { allow: '*', deny: ['get_mini_app_ark'] },
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
  });
  noArk.brain.thought.lifeOnly = false;
  const noArkShare = noArk.tools.current().find(item => item.name === 'bili_main__share')!;
  assert.ok(noArkShare, 'share stays available and falls back to plain canonical link when get_mini_app_ark is denied');
  await noArkShare.execute('no-ark', { input: video, conversation: group(100) });
  assert.deepEqual(noArkCalls.map(c => c.action), ['send_group_msg']);
  assert.deepEqual(noArkCalls[0]!.args.message, [{ type: 'text', data: { text: `https://www.bilibili.com/video/${video}` } }]);

  const noSend = await createBrainFixture(t, 'bilibili', transport.fetcher, {
    qqExecute: qqExec,
    qqInstances: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_MAIN_ID,
        tools: { allow: '*', deny: ['send_group_msg', 'send_private_msg'] },
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
  });
  assert.equal(noSend.tools.current().some(item => item.name === 'bili_main__share'), false);
  assert.equal(
    noSend.host.activityPrompts(new Set(noSend.tools.current().map(item => item.name))).some(item => item.tools.includes('bili_main__share')),
    false,
  );
});

test('Bilibili card sharing goes through the QQ account the conversation names, and asks for an instance when it names none', async t => {
  fastClock(t);
  const transport = biliTransport();
  const sentTo: string[] = [];
  const f = await createBrainFixture(t, 'bilibili', transport.fetcher, {
    qqInstances: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_MAIN_ID,
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
      qq_alt: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_ALT_ID,
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
    qqExecute: async (inst, action, args) => {
      if (action === 'get_mini_app_ark') {
        return { data: { config: { token: 'sig' }, meta: { detail_1: { qqdocurl: args.web_url } } } };
      }
      if (action === 'send_group_msg') { sentTo.push(inst); return { message_id: -303 }; }
      return {};
    },
  });
  f.brain.thought.lifeOnly = false;
  const share = (args: Record<string, unknown>) => f.tools.current().find(item => item.name === 'bili_main__share')!.execute('test', args);
  await assert.rejects(share({ input: video, conversation: '100' }), /Multiple chat app instances/);
  await assert.rejects(share({ input: video, conversation: group(100), instance: 'qq_alt' }), /does not match/);
  const response = await share({ input: video, conversation: group(100, QQ_ALT_ID) });
  const result = JSON.parse((response.content[0] as { text: string }).text);
  assert.equal(result.instance, 'qq_alt');
  assert.deepEqual(sentTo, ['qq_alt']);
  assert.equal(f.store.actions().find(item => item.id === result.actionId)?.conversation, group(100, QQ_ALT_ID));
  await share({ input: video, conversation: group(100) });
  assert.deepEqual(sentTo, ['qq_alt', 'qq_main']);
});

test('Xiaohongshu sharing sends the note link alone in one QQ message, with the token it needs to open, and preserves unknown outcomes', async t => {
  fastClock(t);
  const transport = xhsTransport();
  const qqCalls: { action: string; args: Record<string, unknown> }[] = [];
  let loseSend = false;
  const qqExec = async (_inst: string, action: string, args: Record<string, unknown>) => {
    qqCalls.push({ action, args });
    if (action === 'send_group_msg' || action === 'send_private_msg') {
      if (loseSend) throw new Error('receipt lost');
      return { message_id: action === 'send_group_msg' ? -101 : -202 };
    }
    return {};
  };
  const f = await createBrainFixture(t, 'xiaohongshu', transport.fetcher, { qqExecute: qqExec });
  f.brain.thought.lifeOnly = false;
  const tool = (name: string) => f.tools.current().find(item => item.name === name);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await tool(name)!.execute('test', args);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const sends = () => qqCalls.filter(c => c.action.startsWith('send_'));
  const activities = () => f.host.activityPrompts(new Set(f.tools.current().map(item => item.name)));

  assert.ok(tool('xhs_main__share'));
  assert.ok(!f.reviewTools.current().some(item => item.name === 'xhs_main__share'));
  assert.equal(f.host.chatTarget('xhs_main__share', { id: note, conversation: group(100) }), `qq:${QQ_MAIN_ID}:group:100`);
  assert.ok(activities().some(item => item.tools.includes('xhs_main__share')));

  // Without the access token the link would not open for anyone, so nothing is sent.
  await assert.rejects(run('xhs_main__share', { id: note, conversation: group(100) }), /access token/);
  assert.equal(sends().length, 0);

  await run('xhs_main__browse');
  const requestsAfterBrowse = transport.requests.length;
  const shared = await run('xhs_main__share', { id: note, conversation: group(100) });
  const link = xiaohongshuShareLink(note, 'note-access-token');
  assert.equal(shared.outcome, 'success'); assert.equal(shared.url, link); assert.equal(shared.title, 'Cloud painting');
  assert.equal(shared.message_id, -101); assert.equal(transport.requests.length, requestsAfterBrowse, 'sharing asks nothing of Xiaohongshu');
  assert.deepEqual(sends().at(-1), { action: 'send_group_msg', args: { group_id: 100, message: [{ type: 'text', data: { text: link } }] } });
  const action = f.store.actions().find(item => item.id === shared.actionId)!;
  assert.equal(action.kind, 'app:xhs_main:share');
  assert.equal(action.conversation, `qq:${QQ_MAIN_ID}:group:100`);
  assert.equal(f.store.sentMessage(-101, { platform: 'qq', accountId: QQ_MAIN_ID }), true);

  // A note URL that carries its token is shared with that token.
  const privateShare = await run('xhs_main__share', { id: `https://www.xiaohongshu.com/explore/${note}?xsec_token=from-link`, conversation: friend(7) });
  assert.equal(privateShare.url, xiaohongshuShareLink(note, 'from-link'));
  assert.equal(f.store.actions().find(item => item.id === privateShare.actionId)?.conversation, `qq:${QQ_MAIN_ID}:private:7`);

  // A lost receipt leaves an unknown outcome, and the share is not sent again.
  loseSend = true;
  await assert.rejects(run('xhs_main__share', { id: note, conversation: group(200) }), /"outcome":"unknown"/);
  const sendsBeforeRetry = sends().length;
  await assert.rejects(run('xhs_main__share', { id: note, conversation: group(200) }), /"reused":true/);
  assert.equal(sends().length, sendsBeforeRetry);
  loseSend = false;

  await assert.rejects(run('xhs_main__share', { id: note }), /Invalid arguments/);
  // A valid xhslink.com short link resolves safely and carries its resolved token + xsec_source into the shared link.
  const shortShare = await run('xhs_main__share', { id: 'https://xhslink.com/a/abc', conversation: friend(9) });
  assert.equal(shortShare.url, xiaohongshuShareLink(note, 'short-link-token', 'app_share'));
  assert.equal(new Headers(transport.requests.find(r => r.url.hostname === 'xhslink.com')!.init?.headers).get('authorization'), null);

  // Permission boundaries on qq_main.
  const noPrivate = await createBrainFixture(t, 'xiaohongshu', transport.fetcher, {
    qqExecute: qqExec,
    qqInstances: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_MAIN_ID,
        tools: { allow: '*', deny: ['send_private_msg'] },
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
  });
  noPrivate.brain.thought.lifeOnly = false;
  const npShare = noPrivate.tools.current().find(item => item.name === 'xhs_main__share')!;
  assert.ok(npShare);
  await assert.rejects(npShare.execute('np', { id: `https://www.xiaohongshu.com/explore/${note}?xsec_token=from-link`, conversation: friend(8) }), /send_private_msg/);

  const noSend = await createBrainFixture(t, 'xiaohongshu', transport.fetcher, {
    qqExecute: qqExec,
    qqInstances: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_MAIN_ID,
        tools: { allow: '*', deny: ['send_private_msg', 'send_group_msg'] },
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
  });
  assert.equal(noSend.tools.current().some(item => item.name === 'xhs_main__share'), false);
  assert.equal(
    noSend.host.activityPrompts(new Set(noSend.tools.current().map(item => item.name))).some(item => item.tools.includes('xhs_main__share')),
    false,
  );
});

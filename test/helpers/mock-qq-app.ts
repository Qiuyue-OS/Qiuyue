// Third-party QQ fixture for explicit package interoperability and offline management tests.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BuiltinAppRegistration } from '../../src/app-registry.js';
import {
  ActionNotDispatchedError, defineApp, parseConversationRef, permitsOperation,
  type AppCatalogAction, type AppCatalogFile, type AppDefinition, type AppManifest, type AppMessages, type UserChatTarget,
} from '../../src/app-sdk.js';
import type { SocialAdapter } from '../../src/platform.js';

export const MOCK_QQ_MANIFEST: AppManifest = {
  id: 'snowluma',
  apiVersion: 3,
  name: 'QQ (SnowLuma)',
  management: {
    operations: { send_group_msg: { en: 'Send group message', zh: '发送群消息' } },
    fieldsZh: { features: { title: '功能开关' } },
  },
  version: '1.0.0',
  description: 'Connect a QQ account via SnowLuma OneBot WebSocket API, including consolidated stickers, system faces, and Qzone sharing.',
  category: 'chat',
  apiVersionLabel: 'mock-onebot-v11',
  chatPresentation: {
    label: 'QQ',
    imageHosts: ['p.qlogo.cn', 'q1.qlogo.cn', 'multimedia.nt.qq.com.cn', 'gchat.qpic.cn'],
    avatars: { group: 'https://p.qlogo.cn/gh/{id}/{id}/100', user: 'https://q1.qlogo.cn/g?b=qq&nk={id}&s=100', numericIds: true, minIdLength: 5 },
    privatePeer: { nameFields: ['sender.card', 'sender.nickname'], groupNicknameField: 'sender.nickname', showMaskedId: true },
    linkHosts: ['share.example.org'],
  },
  defaultInstancePrefix: 'qq',
  extraOperations: ['read_chat_file', 'search_stickers', 'view_face', 'share_qzone_post'],
  defaultEnabled: false,
  traits: {
    multiInstance: true,
    reload: 'restart',
    essential: true,
    account: {
      platform: 'qq',
      accountIdPattern: '^[1-9][0-9]{4,15}$',
      required: true,
      defaultTokenEnv: 'SNOWLUMA_TOKEN',
      tokenOptional: true,
    },
  },
  defaults: {
    url: 'ws://127.0.0.1:3001',
    groups: [],
    maxStreamBytes: 32_000_000,
    features: { stickers: true, faces: true, qzoneShare: true },
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      url: { type: 'string', minLength: 6, pattern: '^wss?://', format: 'ws-url', title: 'SnowLuma WebSocket URL' },
      groups: { type: 'array', items: { type: 'integer', minimum: 1 }, title: 'Recovery Group IDs' },
      maxStreamBytes: { type: 'integer', minimum: 1, title: 'Max Stream Bytes' },
      requestTimeoutMs: { type: 'integer', minimum: 1000, maximum: 600_000, title: 'Request Timeout (ms)' },
      reconnect: { type: 'boolean', title: 'Auto Reconnect' },
      maxMediaBytes: { type: 'integer', minimum: 1, title: 'Max Media Bytes' },
      features: {
        type: 'object',
        additionalProperties: false,
        title: 'QQ Companion Features',
        properties: {
          stickers: { type: 'boolean', title: 'Stickers' },
          faces: { type: 'boolean', title: 'System Faces' },
          qzoneShare: { type: 'boolean', title: 'Qzone Share' },
        },
      },
    },
  },
};

const segmentSchema = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    data: { type: 'object', additionalProperties: true },
  },
  required: ['type'],
  additionalProperties: true,
};

const messageArraySchema = { type: 'array', items: segmentSchema };

const MOCK_QQ_ACTIONS: AppCatalogAction[] = [
  { name: 'send_group_msg', category: 'message', summary: 'Send a group message.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, message: messageArraySchema, auto_escape: { type: 'boolean' } }, required: ['group_id', 'message'] } },
  { name: 'send_private_msg', category: 'message', summary: 'Send a private message.', readOnly: false, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' }, message: messageArraySchema, auto_escape: { type: 'boolean' } }, required: ['user_id', 'message'] } },
  { name: 'send_msg', category: 'message', summary: 'Send a group or private message.', readOnly: false, inputSchema: { type: 'object', properties: { message_type: { type: 'string' }, group_id: { type: 'integer' }, user_id: { type: 'integer' }, message: messageArraySchema }, required: ['message'] } },
  { name: 'get_msg', category: 'message', summary: 'Fetch a message by ID.', readOnly: true, inputSchema: { type: 'object', properties: { message_id: { type: 'integer' } }, required: ['message_id'] } },
  { name: 'delete_msg', category: 'message', summary: 'Recall a message.', readOnly: false, inputSchema: { type: 'object', properties: { message_id: { type: 'integer' } }, required: ['message_id'] } },
  { name: 'get_group_msg_history', category: 'message', summary: 'Fetch group message history.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, message_id: { type: 'integer' }, count: { type: 'integer' }, reverse_order: { type: 'boolean' } }, required: ['group_id'] } },
  { name: 'set_msg_emoji_like', category: 'message', summary: 'React to a message with an emoji.', readOnly: false, inputSchema: { type: 'object', properties: { message_id: { type: 'integer' }, emoji_id: { type: 'string' }, set: { type: 'boolean' } }, required: ['message_id', 'emoji_id'] } },
  { name: 'set_group_reaction', category: 'message', summary: 'Set a group message reaction.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, message_id: { type: 'integer' }, code: { type: 'string' }, is_add: { type: 'boolean' } }, required: ['group_id', 'message_id', 'code'] } },
  { name: 'send_poke', category: 'social', summary: 'Poke a group member or friend.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' } }, required: ['user_id'] } },
  { name: 'group_poke', category: 'social', summary: 'Poke a group member.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' } }, required: ['group_id', 'user_id'] } },
  { name: 'friend_poke', category: 'social', summary: 'Poke a friend.', readOnly: false, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' } }, required: ['user_id'] } },
  { name: 'set_group_ban', category: 'group', summary: 'Mute a group member.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' }, duration: { type: 'integer' } }, required: ['group_id', 'user_id'] } },
  { name: 'get_login_info', category: 'account', summary: 'Fetch logged-in QQ account info.', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { name: 'get_mini_app_ark', category: 'ark', summary: 'Sign a mini-app Ark JSON card.', readOnly: true, inputSchema: { type: 'object', properties: { type: { type: 'string' }, title: { type: 'string' }, desc: { type: 'string' }, pic_url: { type: 'string' }, jump_url: { type: 'string' }, web_url: { type: 'string' } } } },
  { name: 'get_record', category: 'media', summary: 'Convert and fetch a voice record.', readOnly: true, inputSchema: { type: 'object', properties: { file: { type: 'string' }, out_format: { type: 'string' } }, required: ['file'] } },
  { name: 'send_custom_face', category: 'stickers', summary: 'Send a saved custom sticker.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' }, emoji_id: { type: 'string' } }, required: ['emoji_id'] } },
  { name: 'add_custom_face', category: 'stickers', summary: 'Save a custom sticker.', readOnly: false, inputSchema: { type: 'object', properties: { file: { type: 'string' }, desc: { type: 'string' } }, required: ['file'] } },
  { name: 'modify_custom_face', category: 'stickers', summary: 'Update a sticker description.', readOnly: false, inputSchema: { type: 'object', properties: { emoji_id: { type: 'string' }, desc: { type: 'string' } }, required: ['emoji_id', 'desc'] } },
  { name: 'set_diy_online_status', category: 'account', summary: 'Set DIY online status.', readOnly: false, inputSchema: { type: 'object', properties: { wording: { type: 'string' }, face_id: { type: 'integer' }, face_type: { type: 'integer' } } } },
];

const MOCK_QQ_FREQUENT = ['send_group_msg', 'send_private_msg', 'get_msg', 'delete_msg'];

export const MOCK_QQ_CATALOG: AppCatalogFile = {
  source: { name: 'Mock OneBot v11', version: '1.0.0', license: 'MIT' },
  frequent: MOCK_QQ_FREQUENT,
  actions: MOCK_QQ_ACTIONS,
};

const replyQuotes = (value: unknown) => Array.isArray(value) ? value.flatMap(segment =>
  segment?.type === 'reply' && segment.data?.id != null ? [{ messageId: String(segment.data.id) }] : []) : [];

/** The projector a chat App registers: what each event and operation means as a message. */
const mockQqMessages: Required<AppMessages> = {
  event(event) {
    if (!event.conversation) return;
    if (event.messageId && /^notice:(?:group|friend)_recall(?:$|:)/.test(event.kind)) return { type: 'retract' };
    if (event.kind !== 'message') return;
    const segments = event.payload?.message;
    // Without segments the event's own text is the reading.
    const semanticText = Array.isArray(segments) && segments.length
      ? segments.map(segment => segment?.type === 'text' ? segment.data?.text ?? '' : '').join(' ').trim() : undefined;
    return { type: 'message', ...(semanticText !== undefined && { semanticText }), quotes: replyQuotes(segments) };
  },
  action(operation, args) {
    if (['set_group_reaction', 'set_msg_emoji_like', 'send_poke', 'friend_poke', 'group_poke'].includes(operation)) return { effect: 'reaction' };
    if (!['send_group_msg', 'send_private_msg', 'send_msg', 'send_custom_face'].includes(operation)) return;
    const quotes = replyQuotes(args.message);
    if (!quotes.length && args.reply_to != null && String(args.reply_to)) quotes.push({ messageId: String(args.reply_to) });
    return {
      effect: 'send', quotes,
      receipt(result) {
        const id = (result as { message_id?: unknown })?.message_id;
        return { ids: (typeof id === 'string' && id) || Number.isSafeInteger(id) ? [String(id)] : [] };
      },
    };
  },
};

interface MockQqAppDeps {
  social?: SocialAdapter;
  dispatch?: (instance: string, action: string, params: Record<string, unknown>) => Promise<unknown>;
}

export function createMockQqApp(deps: MockQqAppDeps = {}): AppDefinition {
  return defineApp({
    ...MOCK_QQ_MANIFEST,
    setup(ctx) {
      const accountId = ctx.account?.accountId ?? '900';
      const settings = ctx.settings as { features?: Record<string, boolean> };
      const features = { stickers: true, faces: true, qzoneShare: true, ...(settings.features ?? {}) };
      const participation = MOCK_QQ_ACTIONS.filter(op => mockQqMessages.action(op.name, {})).map(op => op.name);
      ctx.catalog({
        version: 'mock-onebot-v11',
        source: MOCK_QQ_CATALOG.source,
        actions: MOCK_QQ_ACTIONS,
        frequent: MOCK_QQ_FREQUENT,
        staleActions: participation,
        endsThoughtActions: participation,
        conversation: (_op, args) => {
          if (args.group_id != null) return { type: 'group', id: String(args.group_id) };
          if (args.user_id != null) return { type: 'private', id: String(args.user_id) };
          return undefined;
        },
        execute: async (operation, args, signal) => {
          if (deps.social) return deps.social.execute(operation, args, signal);
          if (deps.dispatch) return deps.dispatch(ctx.instanceId, operation, args);
          throw new ActionNotDispatchedError(`Mock QQ app "${ctx.instanceId}" has no configured executor.`);
        },
      });
      if (features.faces) {
        ctx.tool({
          name: 'view_face',
          readOnly: true,
          review: true,
          description: 'Mock QQ system face viewer.',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          execute: ({ id }) => ({ id }),
        });
      }
      if (features.stickers) {
        ctx.tool({
          name: 'search_stickers',
          readOnly: true,
          review: true,
          description: 'Mock QQ sticker search.',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
          execute: () => ({ items: [], total: 0, retrieval: 'recent' }),
        });
      }
      if (features.qzoneShare) {
        ctx.tool({
          name: 'share_qzone_post',
          description: 'Mock Qzone share.',
          parameters: { type: 'object', properties: { tid: { type: 'string' }, group_id: { type: 'integer' }, user_id: { type: 'integer' } }, required: ['tid'] },
          execute: () => ({ ok: true }),
        });
      }
      // The chat capabilities the QQ App provides, which sharing Apps send through.
      const capabilityTarget = (args: Record<string, unknown>) => {
        const parsed = typeof args.conversation === 'string' ? parseConversationRef(args.conversation.trim()) : undefined;
        if (!parsed || parsed.platform !== 'qq' || parsed.accountId !== accountId || !/^[1-9]\d*$/.test(parsed.id)) return;
        if (parsed.type !== 'group' && parsed.type !== 'private') return;
        const chatTarget: UserChatTarget = { instance: ctx.instanceId, type: parsed.type, id: parsed.id };
        return parsed.type === 'group'
          ? { operation: 'send_group_msg', fields: { group_id: Number(parsed.id) }, chatTarget }
          : { operation: 'send_private_msg', fields: { user_id: Number(parsed.id) }, chatTarget };
      };
      const capability = (name: string, segment: (args: Record<string, unknown>) => unknown) => ctx.capability(name, {
        allowed: permissions => permitsOperation(permissions, 'send_group_msg') || permitsOperation(permissions, 'send_private_msg'),
        chatTarget: args => capabilityTarget(args)?.chatTarget,
        execute: async (args, call) => {
          const target = capabilityTarget(args);
          if (!target) throw new ActionNotDispatchedError('QQ messaging capability requires a matching qq conversation ref.');
          return call.dispatch(target.operation, { ...target.fields, message: [segment(args)] });
        },
      });
      capability('messaging.sendLink', args => ({ type: 'text', data: { text: args.text ?? (args.title ? `${args.title}\n${args.url}` : args.url) } }));
      capability('messaging.sendVoice', args => ({ type: 'record', data: { file: args.mediaRef } }));
      ctx.encodeMedia(asset => `base64://${Buffer.from(asset.data).toString('base64')}`);
      ctx.messages(mockQqMessages);
    },
  });
}

export function createMockQqRegistration(deps: MockQqAppDeps = {}): BuiltinAppRegistration {
  return {
    manifest: MOCK_QQ_MANIFEST,
    catalog: MOCK_QQ_CATALOG,
    definition: () => createMockQqApp(deps),
  };
}

/** Write static `app.json` + `catalog.json` (plus minimal `index.mjs`) into `<appsDir>/snowluma/` for offline config/migration/WebUI tests. */
export function installStaticMockQqApp(appsDir: string): string {
  const dir = join(appsDir, 'snowluma');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.json'), JSON.stringify(MOCK_QQ_MANIFEST, null, 2) + '\n');
  writeFileSync(join(dir, 'catalog.json'), JSON.stringify(MOCK_QQ_CATALOG, null, 2) + '\n');
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default { id: 'snowluma', apiVersion: 3, traits: ${JSON.stringify(MOCK_QQ_MANIFEST.traits)}, setup() {} };\n`,
  );
  return dir;
}

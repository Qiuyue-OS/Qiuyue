/**
 * Lightweight pure-MIT mock QQ/OneBot App fixture for core repository tests.
 * Zero dependency on `@snowluma/sdk`, `packages/snowluma/`, or `.qiuyue-cache/snowluma/`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BuiltinAppRegistration } from '../../src/app-registry.js';
import {
  ActionNotDispatchedError,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  conversationRef,
  defineApp,
  digest,
  eventRef,
  isHeartbeat,
  parseConversationRef,
  parsePersonRef,
  permitsOperation,
  personRef,
  recordClock,
  recordDay,
  type Action,
  type AppCatalogAction,
  type AppCatalogFile,
  type AppDefinition,
  type AppManifest,
  type AppMessages,
  type AppPublishEvent,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type EnvironmentEvent,
  type UserChatTarget,
} from '../../src/app-sdk.js';
import type { SocialAdapter } from '../../src/platform.js';

export interface MockQqClientLike {
  readonly isConnected: boolean;
  connect(): Promise<void>;
  close(): void;
  getLoginInfo(): Promise<{ user_id: number | string; nickname?: string }>;
  raw(action: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<any>;
  stream(action: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): AsyncIterable<unknown>;
  onEvent(handler: (raw: Record<string, unknown>) => void): unknown;
  on(event: string, handler: (...args: any[]) => void): unknown;
}

export interface MockQqClientFactoryOptions {
  readonly instanceId: string;
  readonly accountId: string;
  readonly url: string;
  readonly accessToken?: string;
  readonly reconnect: boolean;
  readonly requestTimeoutMs: number;
}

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
  { name: 'get_forward_msg', category: 'message', summary: 'Fetch a forwarded message bundle.', readOnly: true, inputSchema: { type: 'object', properties: { id: { type: 'string' }, message_id: { type: 'string' } } } },
  { name: 'get_group_msg_history', category: 'message', summary: 'Fetch group message history.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, message_id: { type: 'integer' }, count: { type: 'integer' }, reverse_order: { type: 'boolean' } }, required: ['group_id'] } },
  { name: 'get_friend_msg_history', category: 'message', summary: 'Fetch friend message history.', readOnly: true, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' }, count: { type: 'integer' } }, required: ['user_id'] } },
  { name: 'set_msg_emoji_like', category: 'message', summary: 'React to a message with an emoji.', readOnly: false, inputSchema: { type: 'object', properties: { message_id: { type: 'integer' }, emoji_id: { type: 'string' }, set: { type: 'boolean' } }, required: ['message_id', 'emoji_id'] } },
  { name: 'set_group_reaction', category: 'message', summary: 'Set a group message reaction.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, message_id: { type: 'integer' }, code: { type: 'string' }, is_add: { type: 'boolean' } }, required: ['group_id', 'message_id', 'code'] } },
  { name: 'send_poke', category: 'social', summary: 'Poke a group member or friend.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' } }, required: ['user_id'] } },
  { name: 'group_poke', category: 'social', summary: 'Poke a group member.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' } }, required: ['group_id', 'user_id'] } },
  { name: 'friend_poke', category: 'social', summary: 'Poke a friend.', readOnly: false, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' } }, required: ['user_id'] } },
  { name: 'get_group_list', category: 'group', summary: 'List joined QQ groups.', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { name: 'get_group_info', category: 'group', summary: 'Fetch info for a QQ group.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } }, required: ['group_id'] } },
  { name: 'get_group_member_list', category: 'group', summary: 'List members of a QQ group.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } }, required: ['group_id'] } },
  { name: 'get_group_member_info', category: 'group', summary: 'Fetch info for a QQ group member.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' }, no_cache: { type: 'boolean' } }, required: ['group_id', 'user_id'] } },
  { name: 'get_group_honor_info', category: 'group', summary: 'Fetch QQ group honor info.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, type: { type: 'string' } }, required: ['group_id'] }, returnsSchema: { type: 'object' } },
  { name: 'set_group_ban', category: 'group', summary: 'Mute a group member.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' }, duration: { type: 'integer' } }, required: ['group_id', 'user_id'] } },
  { name: 'get_friend_list', category: 'account', summary: 'List QQ friends.', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { name: 'get_login_info', category: 'account', summary: 'Fetch logged-in QQ account info.', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { name: 'get_mini_app_ark', category: 'ark', summary: 'Sign a mini-app Ark JSON card.', readOnly: true, inputSchema: { type: 'object', properties: { type: { type: 'string' }, title: { type: 'string' }, desc: { type: 'string' }, pic_url: { type: 'string' }, jump_url: { type: 'string' }, web_url: { type: 'string' } } } },
  { name: 'get_record', category: 'media', summary: 'Convert and fetch a voice record.', readOnly: true, inputSchema: { type: 'object', properties: { file: { type: 'string' }, out_format: { type: 'string' } }, required: ['file'] } },
  { name: 'get_group_file_url', category: 'files', summary: 'Get download URL for a group file.', readOnly: true, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, file_id: { type: 'string' }, busid: { type: 'integer' } }, required: ['group_id', 'file_id'] } },
  { name: 'get_private_file_url', category: 'files', summary: 'Get download URL for a private file.', readOnly: true, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' }, file_id: { type: 'string' } }, required: ['file_id'] } },
  { name: 'fetch_custom_face', category: 'stickers', summary: 'List saved custom stickers.', readOnly: true, inputSchema: { type: 'object', properties: { count: { type: 'integer' } } } },
  { name: 'send_custom_face', category: 'stickers', summary: 'Send a saved custom sticker.', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' }, user_id: { type: 'integer' }, emoji_id: { type: 'string' } }, required: ['emoji_id'] } },
  { name: 'add_custom_face', category: 'stickers', summary: 'Save a custom sticker.', readOnly: false, inputSchema: { type: 'object', properties: { file: { type: 'string' }, desc: { type: 'string' } }, required: ['file'] } },
  { name: 'modify_custom_face', category: 'stickers', summary: 'Update a sticker description.', readOnly: false, inputSchema: { type: 'object', properties: { emoji_id: { type: 'string' }, desc: { type: 'string' } }, required: ['emoji_id', 'desc'] } },
  { name: 'delete_custom_face', category: 'stickers', summary: 'Delete a saved sticker.', readOnly: false, inputSchema: { type: 'object', properties: { emoji_id: { type: 'string' } }, required: ['emoji_id'] } },
  { name: 'fetch_sys_faces', category: 'faces', summary: 'Fetch system face metadata.', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { name: 'get_qzone_feeds', category: 'qzone', summary: 'List friends Qzone feeds.', readOnly: true, inputSchema: { type: 'object', properties: { count: { type: 'integer' } } } },
  { name: 'like_qzone', category: 'qzone', summary: 'Like a Qzone post.', readOnly: false, inputSchema: { type: 'object', properties: { tid: { type: 'string' }, uin: { type: 'integer' } } } },
  { name: 'comment_qzone', category: 'qzone', summary: 'Comment on a Qzone post.', readOnly: false, inputSchema: { type: 'object', properties: { tid: { type: 'string' }, uin: { type: 'integer' }, content: { type: 'string' } } } },
  { name: 'send_qzone_msg', category: 'qzone', summary: 'Publish a Qzone post.', readOnly: false, inputSchema: { type: 'object', properties: { content: { type: 'string' }, images: { type: 'array', items: { type: 'string' } } } } },
  { name: 'get_qzone_share_ark', category: 'qzone', summary: 'Get signed Qzone share Ark card.', readOnly: true, inputSchema: { type: 'object', properties: { tid: { type: 'string' }, uin: { type: 'integer' } } } },
  { name: 'set_self_longnick', category: 'account', summary: 'Set personal signature.', readOnly: false, inputSchema: { type: 'object', properties: { longNick: { type: 'string' } } } },
  { name: 'set_diy_online_status', category: 'account', summary: 'Set DIY online status.', readOnly: false, inputSchema: { type: 'object', properties: { wording: { type: 'string' }, face_id: { type: 'integer' }, face_type: { type: 'integer' } } } },
  { name: 'get_stranger_info', category: 'account', summary: 'Get QQ user info.', readOnly: true, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' } }, required: ['user_id'] } },
  { name: 'set_friend_add_request', category: 'request', summary: 'Handle a friend request.', readOnly: false, inputSchema: { type: 'object', properties: { flag: { type: 'string' }, approve: { type: 'boolean' }, remark: { type: 'string' } }, required: ['flag'] } },
  { name: 'set_group_add_request', category: 'request', summary: 'Handle a group request.', readOnly: false, inputSchema: { type: 'object', properties: { flag: { type: 'string' }, sub_type: { type: 'string' }, approve: { type: 'boolean' } }, required: ['flag'] } },
  { name: 'send_like', category: 'social', summary: 'Send profile likes.', readOnly: false, inputSchema: { type: 'object', properties: { user_id: { type: 'integer' }, times: { type: 'integer' } }, required: ['user_id'] } },
];

export const MOCK_QQ_ACTION_NAMES = new Set(MOCK_QQ_ACTIONS.map(action => action.name));

export const MOCK_QQ_FREQUENT: string[] = [
  'send_group_msg', 'send_private_msg', 'get_msg', 'get_forward_msg', 'get_group_msg_history',
  'get_friend_msg_history', 'delete_msg', 'set_msg_emoji_like', 'send_poke', 'fetch_custom_face',
  'send_custom_face', 'add_custom_face', 'modify_custom_face', 'get_qzone_feeds', 'like_qzone',
  'comment_qzone', 'send_qzone_msg', 'get_group_list', 'get_friend_list',
];

export const MOCK_QQ_CATALOG: AppCatalogFile = {
  source: { name: 'Mock OneBot v11', version: '1.0.0', license: 'MIT' },
  frequent: MOCK_QQ_FREQUENT,
  actions: MOCK_QQ_ACTIONS,
};

function unescapeCq(value: string, inParam: boolean): string {
  const base = value.replaceAll('&#91;', '[').replaceAll('&#93;', ']');
  return (inParam ? base.replaceAll('&#44;', ',') : base).replaceAll('&amp;', '&');
}

export function parseMockCq(raw: string): { type: string; data: Record<string, string> }[] {
  const segments: { type: string; data: Record<string, string> }[] = [];
  const pattern = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^,\]]*=[^\]]*)*)\]/g;
  let last = 0;
  for (const match of raw.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) segments.push({ type: 'text', data: { text: unescapeCq(raw.slice(last, start), false) } });
    const data: Record<string, string> = {};
    for (const part of (match[2] ?? '').split(',').slice(1)) {
      const eq = part.indexOf('=');
      if (eq > 0) data[part.slice(0, eq)] = unescapeCq(part.slice(eq + 1), true);
    }
    segments.push({ type: match[1]!, data });
    last = start + match[0].length;
  }
  if (last < raw.length) segments.push({ type: 'text', data: { text: unescapeCq(raw.slice(last), false) } });
  return segments;
}

const replyQuotes = (value: unknown) => Array.isArray(value) ? value.flatMap(segment =>
  segment?.type === 'reply' && segment.data?.id != null ? [{ messageId: String(segment.data.id) }] : []) : [];

/** The projector a chat App registers: what each event and operation means as a message. */
export const mockQqMessages: Required<AppMessages> = {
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

export function normalizeMockQqEvent(
  raw: Record<string, any>,
  accountId: string,
  sent: (id: number) => boolean = () => false,
): AppPublishEvent | undefined {
  if (raw.self_id == null || String(raw.self_id) !== accountId || typeof raw.post_type !== 'string' || !raw.post_type) {
    return undefined;
  }
  const isMessage = raw.post_type === 'message' || raw.post_type === 'message_sent';
  const optionalId = (value: unknown) =>
    value != null && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
  const groupId = optionalId(raw.group_id);
  const actorId = optionalId(raw.notice_type === 'notify' && raw.sub_type === 'poke' ? raw.sender_id ?? raw.user_id : raw.user_id);
  const segments = !isMessage ? [] : typeof raw.message === 'string' ? parseMockCq(raw.message) : raw.message;
  const message = Array.isArray(segments) ? segments : [];
  const text = message.map((segment: any) => {
    if (segment.type === 'text') return String(segment.data?.text ?? '');
    if (segment.type === 'at') return `[@${segment.data?.qq}]`;
    if (segment.type === 'reply') return `[Quoted message ${segment.data?.id}]`;
    if (segment.type === 'face') return `[face ${segment.data?.id}]`;
    return `[${segment.type}]`;
  }).join('') || String(raw.raw_message ?? raw.notice_type ?? raw.request_type ?? raw.meta_event_type ?? raw.post_type);
  const eventType = raw.notice_type ?? raw.request_type ?? raw.meta_event_type;
  const kind = isMessage
    ? 'message'
    : [raw.post_type, eventType, raw.sub_type ?? ''].filter(value => value !== undefined).join(':');
  const self = (value: unknown) => value != null && String(value) === accountId;
  const byAnother = raw.operator_id != null && Number(raw.operator_id) > 0 && !self(raw.operator_id);
  const own = (self(actorId) && !byAnother) || raw.post_type === 'message_sent';
  const type: 'group' | 'private' = groupId !== undefined && raw.message_type !== 'private' ? 'group' : 'private';
  const peer = type === 'private' && kind === 'notice:notify:poke'
    ? [raw.user_id, raw.target_id, raw.sender_id].find(id => id != null && Number(id) > 0 && !self(id))
    : undefined;
  const target = type === 'group' ? groupId : raw.post_type === 'message_sent' ? raw.target_id ?? actorId : peer ?? actorId;
  const addressed = kind.startsWith('notice:')
    ? (self(raw.target_id) && !own) || (self(raw.user_id) && raw.operator_id != null && !self(raw.operator_id))
    : kind === 'message' && !own && (
        type === 'private'
        || message.some((segment: any) =>
          (segment.type === 'at' && self(segment.data?.qq))
          || (segment.type === 'reply' && sent(Number(segment.data?.id))),
        )
      );
  const ambient = kind === 'notice:notify:input_status'
    || kind.startsWith('notice:group_msg_emoji_like:')
    || (kind === 'notice:notify:poke' && own);
  const attention: AppPublishEvent['attention'] = isHeartbeat(kind) ? 'transport' : ambient ? 'ambient' : 'normal';
  const conversationName = typeof raw.group_name === 'string' && raw.group_name ? raw.group_name : undefined;
  const messageId = (kind === 'message' || /^notice:(?:group|friend)_recall(?:$|:)/.test(kind)) && raw.message_id != null ? String(raw.message_id) : undefined;
  const ephemeral = kind === 'notice:notify:input_status' ? true : undefined;
  const hasConversation = target !== undefined && (kind === 'message' || kind.startsWith('notice:') || (groupId !== undefined && kind === 'perception_gap'));
  const conversationKey = raw.message_type !== 'private' && groupId !== undefined
    ? `group:${groupId}`
    : actorId === undefined
      ? undefined
      : `private:${actorId}`;
  const key = isMessage && raw.message_id != null && conversationKey !== undefined
    ? `${conversationKey}:message:${raw.message_id}`
    : `${isMessage ? 'message' : raw.post_type}:${digest(raw)}`;
  const actorName = typeof raw.sender?.card === 'string' && raw.sender.card
    ? raw.sender.card
    : typeof raw.sender?.nickname === 'string' && raw.sender.nickname
      ? raw.sender.nickname
      : undefined;
  return {
    key,
    kind,
    at: Number.isFinite(Number(raw.time)) ? Number(raw.time) * 1000 : Date.now(),
    text,
    payload: isMessage ? { ...raw, message } : { ...raw },
    own,
    addressed,
    attention,
    ...(actorId !== undefined ? { actor: String(actorId), ...(actorName !== undefined ? { actorName } : {}) } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(ephemeral ? { ephemeral } : {}),
    ...(hasConversation ? { conversation: { type, id: String(target) }, ...(conversationName ? { conversationName } : {}) } : {}),
  };
}

function renderSegmentsText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  let mediaIndex = 0;
  return list.map((seg: any) => {
    if (!seg || typeof seg !== 'object') return '';
    if (seg.type === 'text') return String(seg.data?.text ?? '');
    if (seg.type === 'at') return `@${seg.data?.qq}`;
    if (seg.type === 'reply') return `[reply ${seg.data?.id}] `;
    if (seg.type === 'face') return `[face:${seg.data?.id}]`;
    if (seg.type === 'image') return '[image]';
    if (seg.type === 'record') return `[voice ${mediaIndex++}]`;
    if (seg.type === 'video') return `[video ${mediaIndex++}]`;
    if (seg.type === 'file') return `[file ${seg.data?.file ?? seg.data?.name ?? ''}]`.trim();
    return `[${seg.type}]`;
  }).join('').trim();
}

const mockQqRecordFormatter: ChatRecordFormatter = {
  platform: 'qq',
  create(ctx: ChatRecordContext) {
    return {
      heading() {
        const { type, id } = ctx.identity;
        const name = type === 'group' ? ctx.store.conversationName(ctx.conversation) : undefined;
        return `${type === 'group' ? 'Group' : 'Private chat'} ${id}${name ? ` (${name})` : ''}: [${ctx.conversation}]`;
      },
      title() {
        const { type, id } = ctx.identity;
        const name = type === 'group' ? ctx.store.conversationName(ctx.conversation) : undefined;
        if (type === 'group') return name ? `Chat record of group ${id} (${name})` : `Chat record of group ${id}`;
        return `Chat record of private chat with ${id}`;
      },
      legend() {
        return '';
      },
      render(events: EnvironmentEvent[], actions: Action[], currentDay?: string): ChatRecordPage {
        const items: { at: number; event?: EnvironmentEvent; action?: Action }[] = [
          ...events.map(event => ({ at: event.at, event })),
          ...actions.map(action => ({ at: action.createdAt, action })),
        ].sort((a, b) => a.at - b.at);
        const lines: string[] = [];
        const limit = ctx.observed?.limit ?? 300;
        let lastDay = currentDay;
        for (const item of items) {
          const day = recordDay(item.at, ctx.timeZone);
          if (day !== lastDay && currentDay !== undefined) {
            lines.push(`--- ${day} ---`);
            lastDay = day;
          }
          const clock = recordClock(item.at, ctx.timeZone);
          if (item.event) {
            const ev = item.event;
            const actor = ev.source?.actor ? parsePersonRef(ev.source.actor) : undefined;
            const who = ev.source?.own ? 'me' : ev.source?.actorName ? ev.source.actorName : actor ? `P${actor.id}` : 'system';
            const body = ev.kind === 'message'
              ? (renderSegmentsText((ev.payload as any)?.message) || ev.text)
              : ev.text;
            const msgId = ev.source?.messageId ? ` [message_id ${ev.source.messageId}]` : '';
            lines.push(`${clock} ${eventRef(ev.id)}${msgId} ${who}: ${clipRecordText(body, eventRef(ev.id), limit)}`);
          } else if (item.action) {
            const act = item.action;
            const op = actionOperation(act);
            const caption = ctx.actionCaption?.(act);
            if (caption) {
              lines.push(`${clock} ${caption}`);
            } else if (['send_group_msg', 'send_private_msg', 'send_msg'].includes(op)) {
              const text = renderSegmentsText(act.args.message);
              lines.push(`${clock} me: ${clipRecordText(text, undefined, limit)}`);
            } else if (['send_poke', 'group_poke', 'friend_poke'].includes(op)) {
              lines.push(`${clock} me: [poked ${act.args.user_id ?? ''}]`);
            } else if (op === 'set_msg_emoji_like') {
              lines.push(`${clock} me: [reacted ${act.args.emoji_id ?? ''} to msg:${act.args.message_id ?? ''}]`);
            }
          }
        }
        return { lines, last: items.at(-1)?.at };
      },
    };
  },
};

export interface MockQqAppDeps {
  readonly social?: SocialAdapter;
  readonly createClient?: (options: MockQqClientFactoryOptions) => MockQqClientLike;
  readonly store?: unknown;
  readonly semantics?: unknown;
  readonly embedding?: unknown;
  readonly fetchUrl?: unknown;
  readonly timeZone?: string;
  readonly actionsPerHour?: number | null;
}

export function createMockQqApp(deps: MockQqAppDeps = {}): AppDefinition {
  return defineApp({
    ...MOCK_QQ_MANIFEST,
    setup(ctx) {
      const accountId = ctx.account?.accountId ?? '900';
      const settings = ctx.settings as { url?: string; reconnect?: boolean; requestTimeoutMs?: number; features?: Record<string, boolean> };
      const features = { stickers: true, faces: true, qzoneShare: true, ...(settings.features ?? {}) };
      const client = !deps.social && deps.createClient
        ? deps.createClient({
            instanceId: ctx.instanceId,
            accountId,
            url: settings.url ?? 'ws://127.0.0.1:3001',
            accessToken: ctx.tokenEnv ? ctx.credential(ctx.tokenEnv) : undefined,
            reconnect: settings.reconnect ?? true,
            requestTimeoutMs: settings.requestTimeoutMs ?? 20_000,
          })
        : undefined;
      ctx.catalog({
        version: 'mock-onebot-v11',
        source: MOCK_QQ_CATALOG.source,
        actions: MOCK_QQ_ACTIONS,
        frequent: MOCK_QQ_FREQUENT,
        staleActions: ['send_group_msg', 'send_private_msg', 'send_msg', 'send_custom_face', 'set_msg_emoji_like', 'set_group_reaction', 'send_poke', 'group_poke', 'friend_poke'],
        endsThoughtActions: ['send_group_msg', 'send_private_msg', 'send_msg', 'send_custom_face', 'set_msg_emoji_like', 'set_group_reaction', 'send_poke', 'group_poke', 'friend_poke'],
        conversation: (_op, args) => {
          if (args.group_id != null) return { type: 'group', id: String(args.group_id) };
          if (args.user_id != null) return { type: 'private', id: String(args.user_id) };
          return undefined;
        },
        execute: async (operation, args, signal) => {
          if (deps.social) return deps.social.execute(operation, args, signal);
          if (client) return client.raw(operation, args, { signal });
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
      ctx.recordFormatter(mockQqRecordFormatter);
      ctx.activity({ activity: 'Browse friends\' Qzone feeds', tools: ['get_qzone_feeds', 'like_qzone', 'comment_qzone'] });
      ctx.activity({ activity: 'Post to your Qzone', tools: ['send_qzone_msg'] });
      ctx.activity({
        activity: 'Update your personal signature',
        tools: ['set_self_longnick'],
        instructions: 'Keep signatures short and authentic.',
        currentValue: { tool: 'set_self_longnick', read: args => args.longNick },
      });
      ctx.activity({
        activity: 'Update your online status',
        tools: ['set_diy_online_status'],
        currentValue: { tool: 'set_diy_online_status', read: args => args.wording },
      });
      ctx.activity({ activity: 'Share a light moment or find in a quiet group chat', tools: ['send_group_msg'] });
      ctx.images(event => {
        if (event.source?.platform !== 'qq' || event.source.accountId !== accountId) return [];
        const msg = (event.payload as { message?: unknown } | null)?.message;
        const segments = Array.isArray(msg) ? msg : [];
        const ref = eventRef(event.id);
        return segments
          .filter((seg: any) => seg?.type === 'image')
          .map((seg: any, index: number) => {
            const url = seg.data?.url;
            const from = typeof url === 'string' ? `; url: ${url}` : '';
            return {
              priority: 'message' as const,
              label: `The following is image ${index} from ${ref}${from}`,
              viewLabel: `Image ${index} from event ${event.id}`,
              autoView: true,
              load: async signal => {
                if (typeof url !== 'string') return undefined;
                const image = await ctx.http.fetchImage(url, signal);
                return { data: image.data, mimeType: image.type };
              },
            };
          });
      });
      if (client) {
        ctx.onStart(async () => { await client.connect(); });
        ctx.onDispose(() => { client.close(); });
      }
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

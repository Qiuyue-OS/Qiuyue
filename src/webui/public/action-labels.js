import { t } from './lib.js';

// Tool names record intent. Receipts and the outcome of the thought are separate.
const core = {
  remember: ['Save memory', '写入记忆'], recall: ['Search memories', '主动检索记忆'],
  retire_memory: ['Retire understanding', '停用旧理解'], inspect_actions: ['Check action outcomes', '核查行动结果'],
  read_context: ['Read earlier context', '查看早先上下文'], read_event: ['Read event', '查看事件'],
  read_chat_record: ['Read chat history', '查看聊天记录'], find_tools: ['Find tools', '查找工具'],
  view_event_image: ['View image', '查看事件图片'], view_event_media: ['View media', '查看事件媒体'],
  set_activity: ['Update activity', '更新当前活动'], schedule_activity: ['Schedule activity', '安排活动'],
  finish_activity: ['End activity', '结束活动'], update_pursuit: ['Update pursuit', '更新追求'],
  finish_pursuit: ['End pursuit', '结束追求'], resume_rest: ['Go back to rest', '继续休息'],
  imagen: ['Create image', '创作图片'], search_drawings: ['Search gallery', '搜索作品'],
  view_drawing: ['View artwork', '查看作品'], update_drawing: ['Update artwork', '更新作品'],
  search_web: ['Search the web', '搜索网页'], read_webpage: ['Read webpage', '阅读网页'],
  workspace_list: ['List workspace files', '列出工作区文件'], workspace_read: ['Read workspace file', '读取工作区文件'],
  workspace_write: ['Write workspace file', '写入工作区文件'], workspace_delete: ['Delete workspace file', '删除工作区文件'],
};
const apps = {
  'local-chat': ['Local Chat', '本地对话'], telegram: ['Telegram', 'Telegram'], discord: ['Discord', 'Discord'],
  'qq-bot': ['QQ Bot', 'QQ 机器人'], 'voice-tts': ['Voice', '语音'], 'mcp-bridge': ['MCP', 'MCP'],
  bilibili: ['Bilibili', 'B 站'], rss: ['RSS', 'RSS'], music: ['Music', '音乐'],
  xiaohongshu: ['Xiaohongshu', '小红书'], youtube: ['YouTube', 'YouTube'],
};
const send = ['Send message', '发送消息'];
const react = ['React to message', '回应消息'];
const removeReaction = ['Remove reaction', '移除表情回应'];
const remove = ['Delete message', '删除消息'];
const edit = ['Edit message', '编辑消息'];
const self = ['View account', '查看当前账号'];
const voice = ['Send voice message', '发送语音'];
const channelMessage = ['Read channel message', '查看频道消息'];
const history = ['View history', '查看历史'];
const keep = ['Update favorites', '更新收藏'];
const like = ['Update like', '更新点赞'];
const share = ['Share link', '分享链接'];
const video = { browse: ['Browse videos', '浏览视频'], read: ['Read video details', '查看视频详情'], history, keep, share };
const operations = {
  'local-chat': { send_message: send, list_messages: ['List messages', '查看消息列表'] },
  discord: {
    createMessage: send, editMessage: edit, deleteMessage: remove, createReaction: react, deleteOwnReaction: removeReaction,
    getChannelMessages: ['List channel messages', '查看频道消息列表'], getChannelMessage: channelMessage,
    getReactions: ['View reactions', '查看表情回应'], triggerTypingIndicator: ['Show typing indicator', '显示输入状态'],
    getChannel: ['View channel', '查看频道'], getUser: ['View user', '查看用户'], getCurrentUser: self,
    getGuild: ['View server', '查看服务器'], getGuildChannels: ['List channels', '列出频道'],
    createDm: ['Open direct chat', '打开私聊'], createThreadFromMessage: ['Start thread', '发起话题'],
  },
  telegram: {
    getChat: ['View chat', '查看会话'], sendMessage: send, sendPhoto: ['Send photo', '发送照片'],
    sendSticker: ['Send sticker', '发送贴纸'], sendVoice: voice, sendDocument: ['Send file', '发送文件'],
    sendVideo: ['Send video', '发送视频'], setMessageReaction: react, editMessageText: edit, deleteMessage: remove,
    getMe: self, forwardMessage: ['Forward message', '转发消息'], sendAudio: ['Send audio', '发送音频'],
  },
  'qq-bot': {
    sendGroupMessage: ['Send group message', '发送群消息'], recallGroupMessage: ['Recall group message', '撤回群消息'],
    sendC2CMessage: ['Send private message', '发送私聊消息'], recallC2CMessage: ['Recall private message', '撤回私聊消息'],
    uploadGroupMedia: ['Upload group media', '上传群聊媒体'], uploadC2CMedia: ['Upload private media', '上传私聊媒体'],
    sendChannelMessage: ['Send channel message', '发送频道消息'], getChannelMessage: channelMessage,
    recallChannelMessage: ['Recall channel message', '撤回频道消息'], sendDirectMessage: ['Send guild DM', '发送频道私信'],
    recallDirectMessage: ['Recall guild DM', '撤回频道私信'], createReaction: react, deleteReaction: removeReaction,
    getMe: self, getGuilds: ['List guilds', '查看频道服务器列表'], getChannels: ['List channels', '查看子频道列表'],
  },
  'voice-tts': { speak: ['Synthesize speech', '合成语音'], library: ['Browse voice library', '浏览语音库'], send: voice },
  'mcp-bridge': {
    list_tools: ['List remote tools', '列出远程工具'], list_resources: ['List resources', '列出资源'],
    read_resource: ['Read resource', '读取资源'], call_tool: ['Call remote tool', '调用远程工具'],
    mcp_call: ['Call remote tool', '调用远程工具'],
  },
  bilibili: { ...video, like, following: ['Check subscriptions', '查看关注动态'] },
  youtube: video,
  xiaohongshu: { browse: ['Browse posts', '浏览笔记'], read: ['Read post', '阅读笔记'], history, keep, like, share },
  rss: { feeds: ['List feeds', '查看订阅源'], browse: ['Browse articles', '浏览文章'], read: ['Read article', '阅读文章'], history, keep, share },
  music: { search: ['Search tracks', '搜索歌曲'], read: ['Read track details', '查看歌曲详情'], history, keep, share },
};

function resolveInstance(id, instances) {
  if (!Array.isArray(instances)) return;
  const matches = instances.filter(instance => instance?.instanceId === id);
  if (matches.length !== 1 || !Object.hasOwn(apps, matches[0].appId)) return;
  const app = matches[0].appId;
  const multiple = instances.some(instance => instance?.appId === app && instance.instanceId !== id);
  const label = t(...apps[app]);
  const position = instances.filter(row => row?.appId === app).indexOf(matches[0]) + 1;
  return { app, multiple, label: multiple ? `${label} · ${t('Account', '账号')} ${position}` : label };
}

export const instanceLabel = (id, instances) => resolveInstance(id, instances)?.label ?? id;

function appOperation(name, instances) {
  const match = /^([a-z][a-z0-9_]{0,23})__([A-Za-z][A-Za-z0-9_]*)$/.exec(name);
  if (!match || name.indexOf('__') !== match[1].length) return;
  const instance = resolveInstance(match[1], instances);
  if (!instance || !Object.hasOwn(operations[instance.app], match[2])) return;
  return { ...instance, operation: match[2], words: operations[instance.app][match[2]] };
}

export function actionLabel(name, instances) {
  if (Object.hasOwn(core, name)) return t(...core[name]);
  const op = appOperation(name, instances);
  if (!op) return t('App action', '应用操作');
  const action = t(...op.words);
  return op.app === 'local-chat' && !op.multiple ? action : `${action} · ${op.label}`;
}

export function sendsText(name, instances) {
  const op = appOperation(name, instances);
  if (!op) return false;
  return {
    'local-chat': ['send_message'], discord: ['createMessage'], telegram: ['sendMessage'],
    'qq-bot': ['sendGroupMessage', 'sendC2CMessage', 'sendChannelMessage', 'sendDirectMessage'],
  }[op.app]?.includes(op.operation) ?? false;
}

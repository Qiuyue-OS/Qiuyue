import { CHATGPT } from '../setup-models.js';
import { BotChecks, useAccountDraft } from '../bot-checks.js';
import { QqScanModal, QqSavedModal, qqIpHint } from '../qq-qr.js';
import { distinctNames } from '../feed-model.js';
import {
  CREDENTIAL_ENV_RE,
  credentialTarget,
  requiresCredentialToEnable,
  trimCredentialName,
} from '../credential-target.js';
export { requiresCredentialToEnable };
import { useLayoutEffect } from 'preact/hooks';
import { openExternalUrl } from '../desktop-bridge.js';
import { useSection, useUnsavedChanges } from '../navigation.js';
import { Icon } from '../icons.js';
import { Markdown } from '../markdown.js';
import { actionLabel } from '../action-labels.js';
import { TechnicalDetails, numberedFields } from '../technical-details.js';
import { MemoryDetailModal } from '../memory-modals.js';
import { computeRoomReplyStatus, hasChatReceipt, thoughtXrayRuns } from '../reply-status.js';
import { useCurrentLive } from './chronicle.js';
import { ContextBudgetStrip } from '../token-breakdown.js';
import {
  api,
  Badge,
  Card,
  confirmAction,
  ContextNote,
  EmptyState,
  failed,
  formatBytes,
  fullDate,
  html,
  jsonError,
  Loading,
  Modal,
  PageHeader,
  Tabs,
  Toggle,
  t,
  time,
  toast,
  useAsync,
  useEffect,
  useMemo,
  useOperation,
  useRef,
  useState,
} from '../lib.js';

const INSTANCE_ID_RE = /^[a-z][a-z0-9_]{0,23}$/;
const TELEGRAM_TOKEN_RE = /^[0-9]+:[A-Za-z0-9_-]+$/;
const CATEGORIES = ['all', 'chat', 'social', 'creative', 'utility', 'workspace', 'embodiment', 'sense', 'bridge'];

const EXTERNAL_SERVICE_HINTS = {
  xiaohongshu: [
    'Requires a running, signed-in xiaohongshu-mcp service.',
    '依赖外部已部署并登录的 xiaohongshu-mcp 服务。',
  ],
  'mcp-bridge': [
    'Requires an external HTTP or stdio MCP server.',
    '依赖外部 HTTP 或 stdio MCP 服务端。',
  ],
};

export function externalServiceHint(appId, category = '') {
  const known = EXTERNAL_SERVICE_HINTS[appId];
  if (known) return t(known[0], known[1]);
  if (category === 'bridge') {
    return t('Requires an external bridge service.', '依赖外部桥接服务。');
  }
  return '';
}

export function accountIdGuidance(accountTrait) {
  const platform = accountTrait?.platform ?? '';
  const optional = accountTrait?.required === false;
  switch (platform) {
    case 'discord':
      return {
        placeholder: t('e.g. 123456789012345678', '例如 123456789012345678'),
        help: t(
          '17–21 digit Discord Application / Bot ID. Open Discord Developer Portal → your app → General Information → copy Application ID.',
          '17–21 位数字的 Discord 机器人 / 应用 ID。打开 Discord Developer Portal → 选择应用 → General Information → 复制 Application ID。',
        ),
        invalidError: t(
          'Enter a 17–21 digit Discord numeric ID (e.g. 123456789012345678).',
          '请输入 17–21 位纯数字 Discord ID（例如 123456789012345678）。',
        ),
      };
    case 'telegram':
      return {
        placeholder: t('e.g. 123456789', '例如 123456789'),
        help: t(
          'Numeric Telegram Bot ID — the digits before ":" in the token from @BotFather (e.g. 123456789 in 123456789:AAH…).',
          '纯数字 Telegram 机器人 ID，即 @BotFather 所给令牌中冒号“:”前的数字（如 123456789:AAH… 中的 123456789）。',
        ),
        invalidError: t(
          'Enter the numeric Telegram Bot ID before ":" in your token (e.g. 123456789).',
          '请输入纯数字 Telegram 机器人 ID（令牌冒号前的数字，例如 123456789）。',
        ),
      };
    case 'qqbot':
      return {
        placeholder: t('e.g. 102030405', '例如 102030405'),
        help: t(
          '5–20 digit QQ Bot AppID. Open QQ Open Platform (q.qq.com) → Development Settings → copy AppID; enter AppSecret in the secret field below.',
          '5–20 位数字的 QQ 机器人 AppID。打开 QQ 开放平台（q.qq.com）→ 开发设置 → 复制 AppID；下方密钥填入对应的 AppSecret。',
        ),
        invalidError: t(
          'Enter a 5–20 digit QQ Bot AppID (e.g. 102030405).',
          '请输入 5–20 位纯数字 QQ 机器人 AppID（例如 102030405）。',
        ),
      };
    case 'qq':
      return {
        placeholder: t('e.g. 123456789', '例如 123456789'),
        help: t(
          'Numeric QQ account ID bound to this bot instance.',
          '该机器人实例绑定的纯数字 QQ 号。',
        ),
        invalidError: t(
          'Enter a valid numeric QQ account ID (e.g. 123456789).',
          '请输入有效的纯数字 QQ 账号 ID（例如 123456789）。',
        ),
      };
    case 'local':
      return {
        placeholder: t('e.g. main', '例如 main'),
        help: t(
          'Short label using letters, digits, "_" or "-" to identify this local chat profile (e.g. main).',
          '用字母、数字、“_”或“-”组成的简短标识，用于区分本地对话身份（例如 main）。',
        ),
        invalidError: t(
          'Use 1–32 letters, digits, "_" or "-" (e.g. main).',
          '请使用 1–32 位字母、数字、“_”或“-”（例如 main）。',
        ),
      };
    case 'bilibili':
      return {
        placeholder: t('e.g. 12345678 (optional)', '例如 12345678（可选）'),
        help: t(
          'Optional Bilibili UID from space.bilibili.com/<UID>. Leave blank for anonymous browsing.',
          '可选的 B 站 UID（个人空间链接 space.bilibili.com/<UID> 中的数字）；匿名浏览可留空。',
        ),
        invalidError: t(
          'Enter a numeric Bilibili UID (e.g. 12345678).',
          '请输入纯数字 B 站 UID（例如 12345678）。',
        ),
      };
    case 'xiaohongshu':
      return {
        placeholder: t('Optional account label', '可选账号标识'),
        help: t(
          'Optional identifier for your signed-in Xiaohongshu account; leave blank if using a single default account.',
          '可选的小红书账号标识；仅使用单个默认账号时可留空。',
        ),
        invalidError: t(
          'Enter a valid Xiaohongshu account identifier.',
          '请输入有效的小红书账号标识。',
        ),
      };
    default:
      return {
        placeholder: optional
          ? t('Optional account identifier', '可选平台账号标识')
          : t('Platform account identifier', '平台账号标识'),
        help: optional
          ? t('Leave blank for anonymous mode when supported; set to bind a specific platform account.', '支持匿名模式时可留空；填写后绑定对应的平台账号。')
          : t(`Unique identifier for this ${platform || 'platform'} account.`, `同一 ${platform || '平台'} 下唯一的账号标识。`),
        invalidError: t(
          `Account ID format is not valid for platform "${platform}".`,
          `${platform || '该平台'} 账号 ID 格式不正确，请检查输入。`,
        ),
      };
  }
}

export function generateShortObjectId(row = {}, existingIds = [], idProp = {}) {
  const taken = new Set(existingIds.filter(Boolean).map(id => String(id).toLowerCase()));
  const maxLen = typeof idProp?.maxLength === 'number' && idProp.maxLength >= 8 ? Math.min(idProp.maxLength, 48) : 48;
  const pattern = typeof idProp?.pattern === 'string' && idProp.pattern ? (() => {
    try { return new RegExp(idProp.pattern); } catch { return null; }
  })() : null;

  const slugify = raw => String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');

  let base = slugify(row.title ?? row.name ?? '');
  if (!base && typeof row.url === 'string' && row.url.trim()) {
    try {
      const parsed = new URL(row.url.trim());
      const host = parsed.hostname.replace(/^www\./i, '');
      const segs = parsed.pathname
        .split('/')
        .map(s => s.replace(/\.(xml|rss|atom|json|html?)$/i, ''))
        .filter(s => s && !/^(feed|rss|atom|index)$/i.test(s));
      base = slugify(segs.length ? `${host}_${segs[0]}` : host);
    } catch {
      base = slugify(row.url);
    }
  }
  const fallbackBase = base || (Object.hasOwn(row, 'url') ? 'feed' : 'item');
  const trimmedBase = fallbackBase.slice(0, Math.max(4, maxLen - 6)).replace(/[_-]+$/g, '') || 'item';

  const matches = candidate => candidate.length <= maxLen && (!pattern || pattern.test(candidate));

  if (base && !taken.has(trimmedBase.toLowerCase()) && matches(trimmedBase)) {
    return trimmedBase;
  }
  for (let i = base ? 2 : 1; i < 1000; i++) {
    const suffix = `_${i}`;
    const candidate = `${trimmedBase.slice(0, Math.max(1, maxLen - suffix.length))}${suffix}`;
    if (!taken.has(candidate.toLowerCase()) && matches(candidate)) {
      return candidate;
    }
  }
  return `item_${Date.now().toString(36).slice(-6)}`;
}

const categoryLabel = cat => ({
  all: t('All', '全部'),
  chat: t('Chat', '聊天'),
  social: t('Social', '线上生活'),
  creative: t('Creative', '创作'),
  utility: t('Utility', '工具'),
  workspace: t('Workspace', '工作区'),
  embodiment: t('Embodiment', '具身'),
  sense: t('Sense', '感知'),
  bridge: t('Bridge', '桥接'),
})[cat] ?? cat;

const categoryIcon = cat => ({
  chat: 'chat',
  social: 'social',
  creative: 'creative',
  utility: 'utility',
  workspace: 'diary',
  embodiment: 'persona',
  sense: 'pulse',
  bridge: 'connection',
})[cat] ?? 'apps';

const stateBadge = (inst, daemonRunning) => {
  if (!daemonRunning) {
    if (inst.state === 'failed') return { kind: 'bad', text: t('Error', '异常') };
    if (!inst.enabled) return { kind: '', text: t('Disabled', '已停用') };
    return { kind: 'warn', text: t('Daemon stopped', '服务未运行') };
  }
  if (inst.state === 'running') {
    if (inst.pending && inst.restartRequired) return { kind: 'warn', text: t('Restart required', '需重启生效') };
    return { kind: 'ok', text: t('Running', '运行中') };
  }
  if (inst.state === 'failed') return { kind: 'bad', text: t('Error', '异常') };
  if (inst.state === 'disabled') {
    if (inst.pending && inst.restartRequired) return { kind: 'warn', text: t('Restart required', '需重启生效') };
    return { kind: '', text: t('Disabled', '已停用') };
  }
  if (inst.state === 'unloaded') {
    return inst.restartRequired
      ? { kind: 'warn', text: t('Restart required', '需重启生效') }
      : { kind: 'info', text: t('Pending load', '待加载') };
  }
  return { kind: '', text: inst.state };
};

function suggestInstanceId(appId, takenSet, manifest) {
  const prefixMap = {
    discord: 'discord',
    telegram: 'telegram',
    bilibili: 'bili',
    xiaohongshu: 'xhs',
    rss: 'rss',
    youtube: 'yt',
    music: 'music',
    'voice-tts': 'voice',
    'local-chat': 'local',
    'mcp-bridge': 'mcp',
  };
  const rawPrefix = manifest?.defaultInstancePrefix ?? prefixMap[appId] ?? appId.replace(/[^a-z0-9]/g, '_');
  const prefix = rawPrefix.replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 16) || 'app';
  const main = `${prefix}_main`;
  if (!takenSet.has(main) && INSTANCE_ID_RE.test(main) && !main.includes('__')) return main;
  for (let i = 2; i < 100; i++) {
    const candidate = `${prefix}_${i}`;
    if (!takenSet.has(candidate) && INSTANCE_ID_RE.test(candidate) && !candidate.includes('__')) return candidate;
  }
  return '';
}

function validateInstanceIdInput(id, takenSet) {
  if (!id) return t('Instance ID is required.', '请填写实例 ID。');
  if (id === 'all') return t('"all" is reserved.', '“all”为保留字，不能作为实例 ID。');
  if (id.includes('__')) return t('Instance ID cannot contain "__".', '实例 ID 不能包含双下划线“__”。');
  if (!INSTANCE_ID_RE.test(id)) return t('Use 1–24 lowercase letters, digits, or single underscores, starting with a letter.', '须以小写字母开头，1–24 位小写字母、数字或单下划线。');
  if (takenSet.has(id)) return t(`Instance "${id}" already exists.`, `实例“${id}”已存在。`);
  return '';
}

function validateAccountIdInput(accountId, accountTrait, enabled) {
  if (!accountTrait) return '';
  const trimmed = (accountId ?? '').trim();
  if (!trimmed) {
    return enabled && accountTrait.required !== false
      ? t(`Account ID is required for platform "${accountTrait.platform}" when enabled.`, `启用时必须填写 ${accountTrait.platform} 平台账号 ID。`)
      : '';
  }
  if (accountTrait.accountIdPattern) {
    try {
      if (!new RegExp(accountTrait.accountIdPattern).test(trimmed)) {
        return accountIdGuidance(accountTrait).invalidError;
      }
    } catch { /* ignore invalid regex */ }
  }
  return '';
}

function formatMsHint(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `= ${ms / 3_600_000}${t('h', ' 小时')}`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `= ${ms / 60_000}${t('m', ' 分钟')}`;
  if (ms >= 1000) return `= ${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}${t('s', ' 秒')}`;
  return '';
}

const APP_ZH_META = {
  'qq-bot': ['QQ 官方机器人 (QQ Bot)', '通过腾讯官方 QQ 机器人开放平台 API（WebSocket 长连接或 Ed25519 Webhook 回调，兼容第三方 QQ Bot 网关）接入 QQ 群聊、单聊与频道。'],
  telegram: ['Telegram', '通过 Telegram Bot API HTTP、文件上传与可选长轮询接入机器人账号。'],
  discord: ['Discord', '通过 Discord Gateway v10 与 REST API v10 接入机器人账号。'],
  drawing: ['图像生成 (Drawing)', '通过兼容 OpenAI 的接口生成图片，或基于参考图编辑图片。'],
  gallery: ['作品画廊 (Gallery)', '持久化管理数字生命自己创作的画作，支持语义/关键词检索与跨平台复用。'],
  'web-reader': ['网页阅读 (Web Reader)', '提取公开网页的正文、元数据和图片链接，按页阅读 Markdown。'],
  'web-search': ['联网搜索 (Web Search)', '通过 DeepSeek、自建 SearXNG、Tavily、博查或 Brave 搜索公开网页，可设置请求频率和每日限额。'],
  bilibili: ['B 站', '搜索、查看关注 UP 主动态并阅读视频简介、字幕和评论，分段观看视频，支持登录账号点赞/收藏及分享到 Discord、Telegram 或 QQ。'],
  xiaohongshu: ['小红书', '通过已登录的 xiaohongshu-mcp 搜索、图文一起阅读、解析短链、分段观看视频笔记，支持原生点赞/收藏并向 Discord、Telegram 或 QQ 分享链接。'],
  rss: ['RSS 订阅', '浏览 RSS、Atom 和 JSON Feed，分页阅读公开文章，在本地收藏并向聊天应用分享链接。'],
  youtube: ['YouTube', '浏览公开频道，阅读视频简介、章节与字幕，在本地收藏并分享链接。可选启用搜索、热评和分段观看。'],
  music: ['音乐与歌词', '搜索歌曲与歌手、阅读歌词、维护本地听歌记录，并提供 30 秒音频试听（可选对接自建网易云接口）与跨平台聊天分享。'],
  'voice-tts': ['自定义语音合成 (Voice TTS)', '通过兼容 OpenAI 的 /audio/speech 接口异步合成自定义语音，维护本地语音库，试听后发送到 Discord、Telegram 或 QQ。'],
  workspace: ['个人工作区 (Workspace)', '在独立目录中保存和整理 Markdown 笔记、草稿和长期项目文件。'],
  'local-chat': ['本地对话 (Local Chat)', '无需外部平台，直接在本地私聊或模拟群聊。'],
  'mcp-bridge': ['MCP 桥接 (MCP Bridge)', '将外部 MCP 服务端（HTTP 或 stdio）接入为受管工具。'],
};

function localizeApp(appId, name, description) {
  const zh = APP_ZH_META[appId];
  if (!zh) return { name, description };
  return {
    name: name ? t(name, zh[0]) : t(appId, zh[0]),
    description: description ? t(description, zh[1]) : description,
  };
}

function localizeManifest(appId, manifest) {
  if (!manifest) return manifest;
  const loc = localizeApp(appId, manifest.name, manifest.description);
  return { ...manifest, name: loc.name, description: loc.description };
}

const SCHEMA_ZH_COMMON = {
  // An empty localized description means the label already says it all.
  timeoutMs: ['请求超时（毫秒）', ''],
  requestGapMs: ['最小请求间隔（毫秒）', ''],
  requestsPerDay: ['每日请求上限（UTC）', ''],
  cooldownMs: ['限流冷却时间（毫秒）'],
  maxResults: ['单次最多返回条数'],
  maxBytes: ['单次最大响应字节数', ''],
  maxFileBytes: ['最大文件字节数'],
  maxMediaBytes: ['最大媒体字节数'],
  maxStreamBytes: ['流式响应最大字节数'],
  requestTimeoutMs: ['单次请求超时（毫秒）'],
  reconnect: ['断线自动重连'],
};

const SCHEMA_ZH_BY_APP = {
  'qq-bot': {
    receive: ['事件接收方式', 'websocket 为官方长连接（默认，免公网 IP）；webhook 为本地 HTTP 回调监听（Ed25519 验签，配合反代或隧道使用）。'],
    sandbox: ['沙箱环境', '开启后默认请求腾讯官方沙箱接口（sandbox.api.sgroup.qq.com）；显式填写 apiBaseUrl 时以 apiBaseUrl 为准。'],
    authMode: ['鉴权模式', 'oauth2（默认）使用 AppID + AppSecret 向 tokenUrl 换取 QQBot access_token；static 将凭据直接作为静态鉴权令牌发送，兼容无 OAuth2 交换的本地网关。'],
    apiBaseUrl: ['OpenAPI 根地址', '腾讯官方 QQ Bot OpenAPI 地址（正式环境默认 https://api.sgroup.qq.com，沙箱默认 https://sandbox.api.sgroup.qq.com），也可填兼容网关地址。'],
    tokenUrl: ['Access Token 换票地址', '默认 https://bots.qq.com/app/getAppAccessToken（oauth2 模式使用）。'],
    gatewayUrl: ['WebSocket Gateway 地址（可选覆盖）', '留空时自动调用 GET /gateway 获取接入点；配置兼容网关时可显式指定 ws:// 或 wss:// 地址。'],
    intents: ['Gateway Intents 位掩码', '事件订阅位掩码（默认订阅 QQ 群与单聊 C2C + 频道公域消息与表情表态）。'],
    webhookHost: ['Webhook 监听主机', '仅 receive="webhook" 时使用，默认 127.0.0.1（推荐通过反代或隧道暴露 HTTPS）。'],
    webhookPort: ['Webhook 监听端口', '仅 receive="webhook" 时使用，默认 8090。'],
    webhookPath: ['Webhook 回调路径', '仅 receive="webhook" 时使用，默认 /webhook。'],
    webhookRequireSignedValidation: ['要求回调验证签名', '开启后拒绝未签名的 OpCode 13 请求。腾讯标准回调注册默认关闭此项，仍校验令牌格式和时间戳。'],
    maxFileBytes: ['上传大小上限', '单个附件或富媒体文件的最大字节数。'],
    allowProactive: ['允许主动消息', '开启（默认）后在无有效被动 msg_id 时允许发送主动消息；关闭后无有效被动窗口将拒绝发送以防消耗月度主动额度。'],
    passiveWindowMs: ['被动回复有效窗口（毫秒）', '自动回填最近收到的 msg_id 的最大时间窗口（默认 300000 毫秒 / 5 分钟）。'],
    allowGuildIds: ['允许感知的频道 ID 白名单', '留空表示感知全部已加入频道；群聊与单聊不受此白名单限制。'],
    silkEncoder: ['可选 SILK 语音转码命令（参数数组）', '非 SILK 音频通过 messaging.sendVoice 发送时的无 shell 转码命令（如 ["ffmpeg-to-silk", "{input}", "{output}"]）；留空时不执行外部转码。'],
    nonSilkVoiceFallback: ['非 SILK 语音降级策略', '未配置转码命令或转码失败时：file 降级为普通音频文件（file_type=4）发送，error 明确报错提示需要 SILK。'],
  },
  telegram: {
    url: ['Telegram API 地址', '默认为 https://api.telegram.org。'],
    maxFileBytes: ['上传大小上限', '单个本地文件的最大字节数。'],
    receive: ['更新接收方式', 'polling 为长轮询拉取，manual 由显式 getUpdates 调用拉取。'],
    pollTimeoutSeconds: ['长轮询超时（秒）', 'getUpdates 默认等待 30 秒。'],
  },
  discord: {
    apiBaseUrl: ['REST API 根地址', '默认使用 https://discord.com/api/v10。'],
    gatewayUrl: ['Gateway WebSocket 地址', '默认使用 wss://gateway.discord.gg/?v=10&encoding=json。'],
    intents: ['Gateway Intents 位掩码', '默认值 65025，订阅服务器、消息、回应、输入状态及消息内容（MESSAGE_CONTENT）。'],
    maxFileBytes: ['上传大小上限', '单个附件的最大字节数。'],
    allowGuildIds: ['允许感知的服务器 ID 白名单', '留空表示感知全部已加入服务器；私信始终感知。'],
  },
  drawing: {
    baseUrl: ['图像接口地址', '填写兼容 OpenAI 的 HTTP 或 HTTPS 根地址，不含凭据、查询参数或片段。'],
    model: ['图像生成模型 ID', '用于 /images/generations 和 /images/edits。'],
    dir: ['画作保存目录', '保存生成的原图和缩略图。'],
    apiKeyEnv: ['API 凭据名称（可选回退）', '实例未设置 tokenEnv 时使用。'],
  },
  gallery: {
    dir: ['作品库目录（可选覆盖）', '默认使用 apps.drawing.settings.dir，未设置时使用 data/drawings。'],
  },
  'web-search': {
    cooldownMs: ['限流冷却时间（毫秒）', '收到 HTTP 403、412 或 429 时暂停请求。'],
    maxResults: ['单次最多返回条数', '可填 1 至 20，同时作为每次搜索的默认条数。'],
    provider: ['搜索后端', '可选 deepseek（默认）、searxng（自建 JSON API）、tavily、bocha 或 brave。'],
    searchUrl: ['DeepSeek 搜索接口 URL', '仅 provider 为 deepseek 时使用（公开 HTTP/HTTPS 搜索接口）。'],
    baseUrl: ['SearXNG 服务地址', '仅 provider 为 searxng 时使用（支持本机或内网地址，不跟随重定向）；tavily、bocha、brave 固定请求官方 HTTPS 接口。'],
    language: ['默认语言（可选）', '例如 zh-CN 或 en-US（用于 searxng 与 brave）；留空表示不限定语言。'],
    searchKeyEnv: ['搜索凭据名称（可选回退）', '未设置顶层 tokenEnv 时的回退凭据名；留空按后端默认（DEEPSEEK_API_KEY / SEARXNG_API_KEY / TAVILY_API_KEY / BOCHA_API_KEY / BRAVE_API_KEY）。'],
  },
  bilibili: {
    favoriteFolderId: ['B 站收藏夹 ID', '0 表示唯一名为“默认收藏夹”的收藏夹；也可指定账号下的收藏夹 ID，keep 仅修改该收藏夹。'],
  },
  xiaohongshu: {
    baseUrl: ['小红书服务地址', '已部署并登录的 xpzouying/xiaohongshu-mcp HTTP 地址，支持本机服务。'],
  },
  music: {
    country: ['iTunes 曲库地区', '两位大写国家或地区代码（如 CN、JP、US）。'],
    customApiBaseUrl: ['可选自建音乐接口地址', '留空仅使用公开 iTunes Search 与 LRCLIB；可填自建 NetEaseCloudMusicApi 地址（不跟随重定向）。'],
    apiKeyEnv: ['自定义接口凭据名称（可选）', '仅在 customApiBaseUrl 启用 Bearer 鉴权时使用；可由顶层 tokenEnv 覆盖。'],
  },
  'voice-tts': {
    baseUrl: ['TTS 接口 Base URL', '兼容 OpenAI 的接口根地址（请求 <baseUrl>/audio/speech），例如 https://api.openai.com/v1 或本地语音网关。'],
    model: ['语音模型 ID'],
    voice: ['默认音色 / 说话人 ID'],
    format: ['默认音频格式', '可选 mp3、ogg（Ogg Opus）或 wav；Telegram sendVoice 与原生听觉模型均支持 mp3 与 ogg。'],
    speed: ['默认语速（0.25 - 4.0）'],
    apiKeyEnv: ['TTS API 凭据名称', '在凭据页保存密钥值；无需鉴权的本地网关可留空，也可由顶层 tokenEnv 覆盖。'],
    timeoutMs: ['单次合成超时（毫秒）'],
    requestsPerDay: ['每日合成次数上限（UTC）'],
    allowLocalBaseUrl: ['允许访问本机 / 内网 TTS 网关', '默认仅允许公网 IP。连接本机或局域网语音网关时开启。'],
  },
  workspace: {
    maxFileBytes: ['单文件最大字节数', '工作区单个 UTF-8 文件允许的最大字节数（默认 131072）。'],
    maxFiles: ['最大文件数量', '工作区允许保存的文件总数上限（默认 500）。'],
    maxTotalBytes: ['工作区总容量上限（字节）', '工作区所有文件合并占用的最大字节数（默认 20971520）。'],
  },
  'local-chat': {
    identityName: ['本地 @ 提及名称', '命令行直接发送时可用此名称点名。面板也识别已设置的显示名。'],
    defaultRoom: ['默认房间 ID', '未显式指定 roomId 时使用的默认本地会话房间名。'],
    defaultSenderId: ['默认发送者 ID', '发送本地聊天消息时使用的身份标识。'],
    defaultSenderName: ['默认发送者昵称', '发送本地聊天消息时显示的名字。'],
    maxHistory: ['本地保留消息条数', '单个实例在本地存储中保留的最近消息上限。'],
  },
  'mcp-bridge': {
    allowedResourceUriPrefixes: ['允许读取的资源 URI 前缀', 'resources/read 按前缀区分大小写，如 memo://guide/。未设置时不限，空列表禁止读取。桌面、剪贴板和文件服务还需核对 readOnlyTools。'],
    timeoutMs: ['请求超时（毫秒）', '每次 JSON-RPC 请求可等待 1000 至 300000 毫秒。'],
    requestsPerDay: ['24 小时请求上限', '按最近 24 小时滚动统计 MCP 请求。'],
    transport: ['传输协议', '可选 http（Streamable HTTP）或 stdio（本地子进程，禁用 shell 拼接）。'],
    endpoint: ['MCP HTTP 地址', '远端 MCP JSON-RPC 接口 URL（仅 http 模式使用）。'],
    allowLocalEndpoint: ['允许本机 / 内网地址', '默认关闭。连接本机或局域网 MCP 服务时开启。'],
    command: ['启动命令（stdio）', '本地子进程可执行文件路径或命令名（仅 stdio 模式使用，不经由 shell）。'],
    args: ['命令参数（stdio）', '传递给子进程的命令行参数列表。'],
    allowTools: ['允许的远端工具白名单', '留空表示允许所有未被拒绝的远端 MCP 工具。'],
    denyTools: ['拒绝的远端工具黑名单', '命中黑名单的工具在发出前即被拒绝（优先级高于白名单）。'],
    readOnlyTools: ['声明为只读的远端工具', '由运营者显式标记为只读的工具名列表；仅列表中的工具（或开启 trustReadOnlyHint 后）可跳过写入账本。'],
    trustReadOnlyHint: ['信任远端 readOnlyHint', '开启后将信任服务端声明的只读标记并跳过行动记录。'],
    passCredentialEnvToStdio: ['向 stdio 子进程传递凭据变量', '开启后仅向本地子进程传入该实例声明的单个凭据变量。'],
    apiKeyEnv: ['MCP API 凭据名称（可选）', '用于 Bearer 鉴权，留空时才使用顶层 tokenEnv。'],
  },
  rss: {
    feeds: ['订阅源列表', '逐条添加公开 RSS / Atom / JSON Feed 订阅地址；短 ID 留空时会按名称或链接自动生成。'],
    maxFeedBytes: ['单次订阅源最大字节数'],
    maxArticleBytes: ['单篇文章最大字节数'],
    id: ['短标识 ID', '留空将按名称或链接自动生成'],
    title: ['名称（可选）', '便于辨认的订阅源名称'],
    url: ['订阅地址 (URL)', '公开 HTTP/HTTPS 订阅链接'],
    tag: ['分类标签（可选）', '例如 tech、news'],
  },
  youtube: {
    channels: ['公开频道列表', '填写 24 位以 UC 开头的 YouTube 频道 ID，名称可选。'],
    apiKeyEnv: ['YouTube API 凭据名称（可选）', '仅搜索和公开评论需要，普通浏览频道与字幕无需填写。'],
    preferredCaptionLangs: ['字幕优先语言列表'],
    enableYtDlp: ['允许调用 yt-dlp 分段观看视频', '仅 view_event_media 调用 PATH 中的 yt-dlp，需另行安装 yt-dlp 与 ffmpeg。'],
    id: ['频道 ID', '24 位 UC 开头的频道 ID'],
    title: ['频道名称（可选）', '便于辨认的频道名称'],
  },
};

function secretPlaceholder(envName, tokenFormat) {
  if (tokenFormat === 'id-token') return t('e.g. 123456789:AAH… (from @BotFather)', '例如 123456789:AAH…（从 @BotFather 获取）');
  if (envName === 'QQ_BOT_SECRET') return t('Paste QQ Bot AppSecret…', '粘贴 QQ 机器人 AppSecret…');
  if (envName === 'DISCORD_BOT_TOKEN') return t('Paste Discord Bot Token…', '粘贴 Discord Bot Token…');
  return t('Paste secret value…', '粘贴密钥…');
}

function credentialHint(target, tokenEnv) {
  if (target.legacySettingsOnly) return t(
    'This version uses settings.apiKeyEnv. Upgrade to use tokenEnv.',
    '当前版本只读 settings.apiKeyEnv，升级后才使用顶层名称。',
  );
  const trimmed = trimCredentialName(tokenEnv);
  if (trimmed && target.effective && trimmed !== target.effective) {
    return t(`App settings take priority. Saving the key updates ${target.effective}.`, `应用设置优先，保存密钥时将写入 ${target.effective}。`);
  }
  return '';
}

function hasCredentialFields({ traits, manifest, target, instance }) {
  return Boolean(
    traits?.account
    || instance?.tokenEnv
    || instance?.rawTokenEnv
    || manifest?.traits?.credential
    || target?.field
    || target?.fallback
    || Object.values(manifest?.configSchema?.properties ?? {}).some(p => p?.credential),
  );
}

function applySecretSaveSideEffects({ saved, meta, onSecretSaved, effectiveTokenEnv, error, setError, accountTrait, accountId, setAccountId }) {
  onSecretSaved?.(saved);
  if (error && meta?.name === effectiveTokenEnv) setError('');
  if (accountTrait?.platform === 'telegram' && !accountId.trim() && meta?.name === effectiveTokenEnv && typeof meta?.value === 'string') {
    const match = /^([1-9][0-9]{0,19}):/.exec(meta.value.trim());
    if (match?.[1]) setAccountId(match[1]);
  }
}

function MissingCredentialGuard({ envName, onEnterSecret, onSwitchToDraft, style = '' }) {
  return html`<div class="note warn app-cred-guard" role="alert" style=${style || undefined}>
    <div>${t(
      `Enter ${envName} to enable this instance, or save a disabled draft.`,
      `启用前请填写 ${envName}，也可先保存为停用草稿。`,
    )}</div>
    <div class="row wrap" style="gap:8px;margin-top:8px">
      <button type="button" class="primary tiny" onClick=${onEnterSecret}>
        <${Icon} name="key" />${t(`Enter ${envName}`, `填写 ${envName}`)}
      </button>
      <button type="button" class="ghost tiny" onClick=${onSwitchToDraft}>
        ${t('Switch to disabled draft', '改为停用草稿')}
      </button>
    </div>
  </div>`;
}

function InstanceAccountField({ id, label, accountTrait, accountId, setAccountId, accountError, accountGuide, onClearError }) {
  if (!accountTrait) return null;
  const required = accountTrait.required !== false;
  return html`<div class="field">
    <div class="field-label">
      <label for=${id}>${label} (${accountTrait.platform})${required ? html` <span class="error">*</span>` : ''}</label>
      <${Badge}>${required ? t('required', '必填') : t('optional', '可选')}<//>
    </div>
    <input id=${id} class=${`mono ${accountError ? 'invalid' : ''}`} spellcheck="false" value=${accountId}
      placeholder=${accountGuide.placeholder}
      onInput=${event => { setAccountId(event.currentTarget.value); onClearError?.(); }} />
    ${accountError
      ? html`<div class="field-help warn">${accountError}</div>`
      : html`<div class="field-help">${accountGuide.help}</div>`}
  </div>`;
}

function InstanceCredentialField({
  id,
  idPrefix,
  tokenEnv,
  setTokenEnv,
  target,
  hint,
  showDefaultBadge = false,
  tokenFormat = '',
  required = false,
  openTrigger = 0,
  secretCtx,
  onSecretSaved,
  draft,
}) {
  const effectiveTokenEnv = target.effective;
  return html`<div class="field">
    <div class="field-label">
      <label for=${id}>${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label>
      ${showDefaultBadge && !trimCredentialName(tokenEnv) && target.fallback ? html`<${Badge}>${t('default', '默认')}<//>` : null}
    </div>
    <input id=${id} class="mono" list="apps-secret-names" spellcheck="false" value=${tokenEnv}
      readOnly=${target.legacySettingsOnly} placeholder=${target.fallback || 'APP_TOKEN'}
      onInput=${event => { draft?.account.clearAuto(); setTokenEnv(event.currentTarget.value); }} />
    ${hint ? html`<div class="field-help warn">${hint}</div>` : null}
    ${effectiveTokenEnv ? html`<${InlineSecretControl}
      key=${target.key}
      envName=${effectiveTokenEnv}
      draft=${['discord', 'telegram'].includes(draft?.platform) ? draft : null}
      secretCtx=${{ ...secretCtx, onSecretSaved: onSecretSaved ?? secretCtx?.onSecretSaved }}
      tokenFormat=${tokenFormat}
      required=${required}
      openTrigger=${openTrigger}
      idPrefix=${idPrefix} />` : null}
    <div class="field-help">${t('Only the name goes in config.json. Save the value separately.', 'config.json 只记录凭据名称，密钥值需单独保存。')}</div>
  </div>`;
}

function StartupPolicyField({ id, essentialMode, setEssentialMode, defaultEssential, showHelp = false }) {
  return html`<div class="field">
    <div class="field-label"><label for=${id}>${t('Startup policy', '启动策略')}</label></div>
    <select id=${id} value=${essentialMode} onChange=${event => setEssentialMode(event.currentTarget.value)}>
      <option value="default">${t(`Default (${defaultEssential ? 'essential' : 'isolated'})`, `默认（${defaultEssential ? '核心必需' : '故障隔离'}）`)}</option>
      <option value="true">${t('Essential (abort boot on failure)', '核心必需（启动失败则中止进程）')}</option>
      <option value="false">${t('Isolated (keep daemon running on failure)', '故障隔离（失败时服务继续运行）')}</option>
    </select>
    ${showHelp ? html`<div class="field-help">${t('Starting without an app’s tools can reset the working context.', '若启动时缺少此应用的工具，工作上下文可能重置。')}</div>` : null}
  </div>`;
}

/** Inline local credential setter backed by `PUT /api/secrets` (never echoes plaintext after save). */
function InlineSecretControl({
  envName,
  secretCtx,
  draft,
  tokenFormat = '',
  required = false,
  openTrigger = 0,
  idPrefix = 'secret',
}) {
  const secretMap = secretCtx?.secretMap;
  const secretRevision = secretCtx?.secretRevision ?? '';
  const onSecretSaved = secretCtx?.onSecretSaved;
  const onReloadSecrets = secretCtx?.onReloadSecrets;
  const trimmedName = trimCredentialName(envName);
  const validName = Boolean(trimmedName && trimmedName !== CHATGPT && CREDENTIAL_ENV_RE.test(trimmedName));
  const credInfo = validName ? secretMap?.get(trimmedName) : null;
  const isSet = Boolean(credInfo?.set);
  const users = [...new Set(credInfo?.usedBy ?? [])].join(', ');
  const isReadOnly = credInfo?.writable === false || credInfo?.source === 'environment';

  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState(false);
  const [err, setErr] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, run] = useOperation();
  const inputRef = useRef(null);

  useEffect(() => {
    setValue('');
    setReveal(false);
    setErr('');
    setConflict(false);
  }, [trimmedName]);

  useEffect(() => {
    if (openTrigger > 0 && validName && !isReadOnly) {
      setOpen(true);
      setTimeout(() => inputRef.current?.focus?.(), 0);
    }
  }, [openTrigger, validName, isReadOnly]);

  if (!validName) return null;

  const saveSecret = () => run('save-secret', async () => {
    const trimmedVal = value.trim();
    if (!trimmedVal) {
      setErr(t('Enter a secret value first.', '请先输入密钥值。'));
      return;
    }
    if (tokenFormat === 'id-token' && !TELEGRAM_TOKEN_RE.test(trimmedVal)) {
      setErr(t(
        'Telegram bot token must use the "id:token" format (e.g. 123456789:AAH…).',
        'Telegram 机器人令牌须为 id:token 格式（例如 123456789:AAH…）。',
      ));
      return;
    }
    if (isSet && users && !await confirmAction(t(
      `Replacing ${trimmedName} affects all its users: ${users}.`,
      `更换 ${trimmedName} 将影响所有使用方：${users}。`,
    ), t('Replace secret', '更换密钥'), true)) return;
    setErr('');
    setConflict(false);
    try {
      const revision = secretRevision;
      if (!revision) {
        const latest = await api('/api/secrets');
        if (latest?.revision && Array.isArray(latest.entries)) onSecretSaved?.(latest);
        throw new Error(t('Review the latest credential status before saving.', '请核对最新凭据状态再保存。'));
      }
      const saved = await api('/api/secrets', {
        method: 'PUT',
        sensitive: Boolean(draft),
        timeout: 30_000,
        body: { name: trimmedName, value: trimmedVal, revision },
      });
      if (!saved?.revision || !Array.isArray(saved.entries)) {
        throw new Error(t('Check the saved credential before trying again.', '请核对凭据状态后再决定是否重试。'));
      }
      onSecretSaved?.(saved, { name: trimmedName, value: trimmedVal });
      setValue('');
      setReveal(false);
      setOpen(false);
      toast(t(`Saved ${trimmedName} locally.`, `已在本地保存凭据 ${trimmedName}。`), 'ok');
    } catch (error) {
      if (error.status === 409) {
        setConflict(true);
        setErr(t(
          'Credentials changed elsewhere. Load the latest status before saving.',
          '凭据已在别处修改，请先加载最新状态后再保存。',
        ));
      } else {
        setErr(error.message);
      }
    }
  });

  const reloadLatest = () => run('reload-secrets', async () => {
    setErr('');
    setConflict(false);
    try {
      const latest = await api('/api/secrets');
      if (latest?.revision && Array.isArray(latest.entries)) onSecretSaved?.(latest);
      await onReloadSecrets?.();
    } catch (error) {
      setErr(error.message);
    }
  });

  const inputId = `${idPrefix}-inline-secret-${trimmedName}`;

  return html`<div class="inline-secret-wrap" data-secret-env=${trimmedName}>
    <div class="row wrap small inline-secret-row">
      <code>${trimmedName}</code>
      ${isSet
        ? html`<${Badge} kind="ok">${t('Set', '已设置')}${credInfo?.source ? ` (${credInfo.source === 'environment' ? t('env', '环境变量') : t('file', '凭据文件')})` : ''}<//>
          ${credInfo?.value ? html`<span class="mono muted">${credInfo.value}</span>` : null}`
        : html`<${Badge} kind="warn">${t('Not set', '未设置')}<//>`}
      ${!isReadOnly ? html`<button type="button" class=${`${!isSet && required ? 'primary' : 'ghost'} tiny inline-secret-trigger`}
        disabled=${Boolean(busy)}
        onClick=${event => {
          event.stopPropagation();
          const nextOpen = !open;
          setOpen(nextOpen);
          setErr('');
          setConflict(false);
          if (nextOpen) setTimeout(() => inputRef.current?.focus?.(), 0);
        }}>
        <${Icon} name="key" />${open ? t('Hide input', '收起') : isSet ? t('Replace secret', '更换密钥') : t('Enter secret', '填写密钥')}
      </button>` : html`<span class="muted">${t('Managed by environment', '由外部环境变量托管')}</span>`}
      <a href="#/models/credentials" class="small">${t('Manage credentials ↗', '凭据管理 ↗')}</a>
    </div>
    ${open && !isReadOnly ? html`<div class="inline-secret-box">
      ${isSet && users ? html`<div class="small warn">${t(`Used by ${users}. Replacing this key affects every user.`, `用于 ${users}。更换将影响所有使用方。`)}</div>` : null}
      <div class="row wrap" style="gap:6px">
        <input ref=${inputRef} id=${inputId} type=${reveal ? 'text' : 'password'}
          class="mono inline-secret-input"
          autocomplete="off" spellcheck="false"
          aria-label=${t(`Secret value for ${trimmedName}`, `${trimmedName} 密钥值`)}
          placeholder=${secretPlaceholder(trimmedName, tokenFormat)}
          value=${value}
          disabled=${Boolean(busy)}
          onInput=${event => {
            draft?.account.clearAuto();
            setValue(event.currentTarget.value);
            if (err) setErr('');
          }}
          onKeyDown=${event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              saveSecret();
            }
          }} />
        ${!draft && html`<button type="button" class="ghost tiny" disabled=${Boolean(busy)} onClick=${event => { event.stopPropagation(); setReveal(!reveal); }}>
          ${reveal ? t('Hide', '隐藏') : t('Show', '显示')}
        </button>`}
        <button type="button" class="primary tiny" disabled=${Boolean(busy) || !value.trim()} onClick=${event => { event.stopPropagation(); saveSecret(); }}>
          ${busy === 'save-secret' ? t('Saving…', '保存中…') : t('Save secret', '保存密钥')}
        </button>
        <button type="button" class="ghost tiny" disabled=${Boolean(busy)} onClick=${event => { event.stopPropagation(); draft?.account.clearAuto(); setOpen(false); setValue(''); setReveal(false); setErr(''); setConflict(false); }}>
          ${t('Cancel', '取消')}
        </button>
      </div>
      ${draft && html`<${BotChecks} draft=${draft} token=${value} disabled=${Boolean(busy)} paused=${secretCtx.paused} />`}
      ${tokenFormat === 'id-token' ? html`<div class="small muted">${t('Use <bot_id>:<token> from @BotFather. Saved in the local credential file and masked after saving.', '使用 @BotFather 提供的 <机器人数字ID>:<密钥>。存入本地凭据文件，保存后不显示完整密钥。')}</div>`
        : html`<div class="small muted">${t(`Stored as ${trimmedName} in the local credential file and masked in the panel.`, `以 ${trimmedName} 存入本地凭据文件，保存后不显示完整密钥。`)}</div>`}
      ${err ? html`<div class="row wrap small error" role="alert" style="gap:8px">
        <span>${err}</span>
        ${conflict ? html`<button type="button" class="ghost tiny" disabled=${Boolean(busy)} onClick=${event => { event.stopPropagation(); reloadLatest(); }}>${t('Load latest', '加载最新状态')}</button>` : null}
      </div>` : null}
    </div>` : null}
  </div>`;
}

// The enclosing save/create action must know when a visible draft cannot be
// represented by the last valid settings object, including in nested fields.
function useJsonValidation() {
  const [errors, setErrors] = useState(new Set());
  const report = (field, invalid) => setErrors(previous => {
    if (previous.has(field) === invalid) return previous;
    const next = new Set(previous);
    if (invalid) next.add(field);
    else next.delete(field);
    return next;
  });
  return {
    invalid: errors.size > 0,
    has: field => errors.has(field),
    report,
    clear: () => setErrors(new Set()),
  };
}

function objectArray(text) {
  try {
    const rows = JSON.parse(text);
    if (Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return rows;
  } catch { /* Keep the verbatim input until the operator fixes it. */ }
}

/** Visual row editor for `type: "array"` with `items: { type: "object", properties: ... }` (e.g. RSS feeds, YouTube channels). */
function ObjectArrayField({ validation, appId = '', fieldId, fieldKey, prop, value, unset, fallback, onChange, resetTick = 0 }) {
  const [jsonMode, setJsonMode] = useState(false);
  // Key local JSON drafts by resetTick so clicking "Reset to default" synchronously drops stale/invalid text.
  const [jsonDraftState, setJsonDraftState] = useState(null);
  const jsonDraft = jsonDraftState && jsonDraftState.tick === resetTick ? jsonDraftState.text : undefined;
  const setJsonDraft = text => setJsonDraftState(text === undefined ? null : { tick: resetTick, text });
  const autoIdsRef = useRef(new Map());
  const lastResetTickRef = useRef(resetTick);
  if (lastResetTickRef.current !== resetTick) {
    lastResetTickRef.current = resetTick;
    autoIdsRef.current = new Map();
  }

  const itemProps = prop.items?.properties ?? {};
  const itemRequired = new Set(Array.isArray(prop.items?.required) ? prop.items.required : []);
  const idProp = itemProps.id;
  const autoIdSupported = Boolean(
    idProp && idProp.type === 'string' && !Array.isArray(idProp.enum) && (() => {
      if (!idProp.pattern) return true;
      try { return new RegExp(idProp.pattern).test('feed_1'); } catch { return false; }
    })(),
  );

  // Order fields naturally: for auto-ID schemas (like RSS feeds), put title & url before auto-generated id.
  const propKeys = Object.keys(itemProps);
  const orderedKeys = autoIdSupported
    ? [...propKeys.filter(k => k !== 'id'), ...(propKeys.includes('id') ? ['id'] : [])]
    : propKeys;

  const shown = unset ? fallback : value;
  const rows = Array.isArray(shown) ? shown.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
  const maxItems = typeof prop.maxItems === 'number' ? prop.maxItems : null;

  const commitRows = nextRows => onChange(nextRows);

  const addRow = () => {
    if (maxItems !== null && rows.length >= maxItems) return;
    commitRows([...rows, {}]);
  };

  const removeRow = index => {
    const nextMap = new Map();
    for (const [k, v] of autoIdsRef.current.entries()) {
      if (k < index) nextMap.set(k, v);
      else if (k > index) nextMap.set(k - 1, v);
    }
    autoIdsRef.current = nextMap;
    commitRows(rows.filter((_, i) => i !== index));
  };

  const updateRowField = (index, subKey, rawInput, subProp) => {
    const nextRows = rows.map((row, i) => (i === index ? { ...row } : row));
    const row = nextRows[index];
    const subType = Array.isArray(subProp.type) ? subProp.type[0] : subProp.type;

    if (subType === 'boolean') {
      row[subKey] = Boolean(rawInput);
    } else if (subType === 'integer' || subType === 'number') {
      const str = String(rawInput ?? '').trim();
      if (!str) delete row[subKey];
      else {
        const parsed = subType === 'number' ? Number(str) : Number.parseInt(str, 10);
        if (Number.isFinite(parsed)) row[subKey] = parsed;
      }
    } else {
      const str = String(rawInput ?? '');
      if (subKey === 'id') {
        const trimmed = str.trim();
        if (!trimmed) delete row.id;
        else row.id = trimmed;
        autoIdsRef.current.delete(index);
      } else if (!str.trim() && !itemRequired.has(subKey)) {
        delete row[subKey];
      } else {
        row[subKey] = subKey === 'url' ? str.trim() : str;
      }
    }

    if (autoIdSupported && subKey !== 'id') {
      const prevAuto = autoIdsRef.current.get(index);
      const currentId = typeof row.id === 'string' ? row.id.trim() : '';
      if ((!currentId || (prevAuto && currentId === prevAuto)) && (row.title || row.name || row.url)) {
        const otherIds = nextRows.map((r, i) => (i === index ? '' : r?.id)).filter(Boolean);
        const generated = generateShortObjectId(row, otherIds, idProp);
        row.id = generated;
        autoIdsRef.current.set(index, generated);
      }
    }

    commitRows(nextRows);
  };

  const ensureAutoIdOnBlur = index => {
    if (!autoIdSupported) return;
    const row = rows[index];
    if (!row || (typeof row.id === 'string' && row.id.trim())) return;
    if (!row.title && !row.name && !row.url) return;
    const nextRows = rows.map((r, i) => (i === index ? { ...r } : r));
    const otherIds = nextRows.map((r, i) => (i === index ? '' : r?.id)).filter(Boolean);
    const generated = generateShortObjectId(nextRows[index], otherIds, idProp);
    nextRows[index].id = generated;
    autoIdsRef.current.set(index, generated);
    commitRows(nextRows);
  };

  const jsonInvalid = jsonDraft !== undefined && !objectArray(jsonDraft);
  const toggleJsonMode = () => {
    if (jsonInvalid) return;
    setJsonDraft(undefined);
    setJsonMode(!jsonMode);
  };

  return html`<div class="schema-array-editor" data-array-field=${fieldKey}>
    <div class="row between wrap schema-array-head">
      <span class="small muted">
        ${t(`${rows.length} item${rows.length === 1 ? '' : 's'}`, `共 ${rows.length} 项`)}${maxItems ? ` / ${maxItems}` : ''}
      </span>
      <button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); toggleJsonMode(); }}>
        ${jsonMode ? t('Visual editor', '切换可视化表单') : t('Advanced JSON', '切换高级 JSON 编辑')}
      </button>
    </div>

    ${jsonMode ? html`
      <textarea id=${fieldId} rows="6" class=${`mono ${jsonInvalid ? 'invalid' : ''}`}
        value=${jsonDraft ?? JSON.stringify(rows, null, 2)}
        aria-invalid=${jsonInvalid}
        onInput=${event => {
          const txt = event.currentTarget.value;
          setJsonDraft(txt);
          const parsed = objectArray(txt);
          validation.report(fieldId, !parsed);
          if (parsed) commitRows(parsed);
        }}
        onBlur=${() => {
          if (!jsonInvalid) setJsonDraft(undefined);
        }}></textarea>
      ${jsonInvalid ? html`<div class="field-help warn">${t('Enter a JSON array of objects. Use [] to clear the list.', '请输入合法的 JSON 对象数组，清空列表请输入 []。')}</div>` : null}
    ` : html`
      <div class="schema-array-rows">
        ${rows.length ? rows.map((row, index) => html`
          <div key=${index} class="schema-array-row">
            <div class="row between schema-array-row-head">
              <span class="mono small muted">#${index + 1}${row.id ? ` · ${row.id}` : ''}</span>
              <button type="button" class="ghost tiny danger"
                aria-label=${t(`Remove item #${index + 1}`, `删除第 ${index + 1} 项`)}
                onClick=${event => { event.stopPropagation(); removeRow(index); }}>
                <${Icon} name="trash" />${t('Remove', '删除')}
              </button>
            </div>
            <div class="schema-array-grid">
              ${orderedKeys.map(subKey => {
                const subProp = itemProps[subKey];
                const subMeta = localizedSchemaMeta(appId, subKey, subProp, fieldKey);
                const subType = Array.isArray(subProp.type) ? subProp.type[0] : subProp.type;
                const subId = `${fieldId}-${index}-${subKey}`;
                const subReq = itemRequired.has(subKey);
                const subVal = row[subKey];
                let subInvalid = false;
                if (subType === 'string' && typeof subVal === 'string' && subVal.trim() && subProp.pattern) {
                  try { subInvalid = !new RegExp(subProp.pattern).test(subVal.trim()); } catch { /* ignore */ }
                }

                const placeholder = subKey === 'id' && autoIdSupported
                  ? t('Auto-generated from title or URL', '留空将按名称/链接自动生成')
                  : subKey === 'id' && appId === 'youtube'
                    ? t('24-char UC… channel ID', '24 位 UC 开头的频道 ID')
                    : subKey === 'url'
                      ? 'https://example.com/feed.xml'
                      : subMeta.description || '';

                return html`<label key=${subKey} class=${`schema-array-cell ${subKey === 'url' ? 'is-wide' : ''}`} for=${subId}>
                  <span class="small">
                    ${subMeta.title}${subReq && !(subKey === 'id' && autoIdSupported) ? html` <span class="error">*</span>` : null}
                    ${subKey === 'id' && autoIdSupported ? html` <span class="muted">(${t('auto', '自动')})</span>` : null}
                  </span>
                  ${subType === 'boolean'
                    ? html`<${Toggle} id=${subId} value=${Boolean(subVal)} onChange=${next => updateRowField(index, subKey, next, subProp)} />`
                    : Array.isArray(subProp.enum)
                      ? html`<select id=${subId} value=${subVal ?? ''} onChange=${e => updateRowField(index, subKey, e.currentTarget.value, subProp)}>
                          ${subProp.enum.map(opt => html`<option key=${String(opt)} value=${String(opt)}>${String(opt)}</option>`)}
                        </select>`
                      : subType === 'integer' || subType === 'number'
                        ? html`<input id=${subId} type="number" class="num" value=${subVal ?? ''}
                            min=${subProp.minimum} max=${subProp.maximum} step=${subType === 'number' ? 'any' : 1}
                            onInput=${e => updateRowField(index, subKey, e.currentTarget.value, subProp)} />`
                        : html`<input id=${subId} type="text" spellcheck="false"
                            class=${`${subKey === 'id' || subKey === 'url' ? 'mono' : ''} ${subInvalid ? 'invalid' : ''}`.trim()}
                            value=${subVal ?? ''}
                            placeholder=${placeholder}
                            onInput=${e => updateRowField(index, subKey, e.currentTarget.value, subProp)}
                            onBlur=${subKey === 'id' ? () => ensureAutoIdOnBlur(index) : undefined} />`}
                </label>`;
              })}
            </div>
          </div>
        `) : html`<div class="small muted schema-array-empty">${t('No items yet.', '暂无条目。')}</div>`}
      </div>
      <div class="row wrap" style="margin-top:8px">
        <button type="button" class="ghost tiny" disabled=${maxItems !== null && rows.length >= maxItems} onClick=${event => { event.stopPropagation(); addRow(); }}>
          <${Icon} name="plus" />${t('Add item', '添加一项')}
        </button>
      </div>
    `}
  </div>`;
}

function localizedSchemaMeta(appId, key, prop, parentKey) {
  // Retained manifests can describe tokenEnv as an unconditional override.
  if (!parentKey && prop?.credential && appId === 'bilibili' && key === 'cookieEnv') {
    return {
      title: t('Bilibili cookie credential name (optional)', 'B 站 Cookie 凭据名称（可选）'),
      description: t(
        'Used when the instance tokenEnv is blank or default. Public videos allow anonymous access. Subtitles, feeds, likes and favorites require a login cookie.',
        '顶层 tokenEnv 留空或沿用默认值时使用此名称。公开视频可匿名读取，字幕、关注动态、点赞与收藏需登录 Cookie。',
      ),
    };
  }
  if (!parentKey && prop?.credential && appId === 'xiaohongshu' && key === 'tokenEnv') {
    return {
      title: t('Service credential name (optional)', '服务鉴权凭据名称（可选）'),
      description: t(
        'Used when the instance tokenEnv is blank or default. Name the AUTH_TOKEN credential if required. Do not enter browser cookies.',
        '顶层 tokenEnv 留空或沿用默认值时使用此名称。仅开启鉴权时填写 AUTH_TOKEN 凭据名，请勿填写浏览器 Cookie。',
      ),
    };
  }
  if (key === 'features' && prop?.type === 'object') {
    const zhFeat = SCHEMA_ZH_BY_APP[appId]?.features;
    return { title: t(prop.title ?? 'Features', zhFeat?.[0] ?? '功能开关'), description: zhFeat?.[1] ? t(prop.description ?? '', zhFeat[1]) : (prop.description ?? '') };
  }
  const zh = SCHEMA_ZH_BY_APP[appId]?.[key] ?? (Object.hasOwn(APP_ZH_META, appId) ? SCHEMA_ZH_COMMON[key] : undefined);
  return {
    title: zh?.[0] ? t(prop?.title ?? key, zh[0]) : (prop?.title ?? key),
    description: zh?.[1] !== undefined ? t(prop?.description ?? '', zh[1]) : (prop?.description ?? ''),
  };
}

/** Recursively renders JSON Schema properties (`configSchema` + `defaults`) as native controls. */
function SchemaFields({ validation, primaryCredential, appId = '', schema, defaults, value, onChange, secretCtx, prefix = 'schema', parentKey = '' }) {
  const [draftTexts, setDraftTexts] = useState({});
  const [resetTicks, setResetTicks] = useState({});
  if (!schema || typeof schema !== 'object' || !schema.properties) return null;
  const entries = Object.entries(schema.properties);
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const currentObj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const defaultObj = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults : {};

  const setKey = (key, nextVal) => {
    const next = { ...currentObj };
    if (nextVal === undefined) delete next[key];
    else next[key] = nextVal;
    onChange(next);
  };

  const resetField = (key, fieldId) => {
    setDraftTexts(prev => {
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setResetTicks(prev => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
    validation.report(fieldId, false);
    setKey(key, undefined);
  };

  const scalarEntries = entries.filter(([, prop]) => !(prop?.type === 'object' && prop?.properties));
  const nestedEntries = entries.filter(([, prop]) => prop?.type === 'object' && prop?.properties);

  return html`<div class="stack-sm">
    ${scalarEntries.length ? html`<div class="fields">
      ${scalarEntries.map(([key, prop]) => {
        const fieldId = `${prefix}-${key}`;
        const meta = localizedSchemaMeta(appId, key, prop, parentKey);
        const rawVal = currentObj[key];
        const fallback = defaultObj[key];
        const unset = rawVal === undefined;
        const shown = unset ? fallback : rawVal;
        const isReq = requiredSet.has(key);
        const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;

        let control;
        let extraHelp = null;

        if (type === 'boolean') {
          control = html`<${Toggle} id=${fieldId} value=${Boolean(shown)} onChange=${next => setKey(key, next)} />`;
        } else if (Array.isArray(prop.enum)) {
          control = html`<select id=${fieldId} value=${shown ?? ''} onChange=${event => setKey(key, event.currentTarget.value)}>
            ${prop.enum.map(opt => html`<option key=${String(opt)} value=${String(opt)}>${String(opt)}</option>`)}
          </select>`;
        } else if (type === 'integer' || type === 'number') {
          const isFloat = type === 'number';
          const numHint = key.endsWith('Ms') ? formatMsHint(typeof shown === 'number' ? shown : fallback) : '';
          control = html`<div class="row">
            <input id=${fieldId} type="number" class="num"
              value=${rawVal === undefined ? '' : rawVal}
              placeholder=${fallback === undefined ? '' : String(fallback)}
              min=${prop.minimum} max=${prop.maximum} step=${isFloat ? 'any' : 1}
              onInput=${event => {
                const str = event.currentTarget.value.trim();
                if (str === '') setKey(key, undefined);
                else {
                  const parsed = isFloat ? Number(str) : Number.parseInt(str, 10);
                  if (Number.isFinite(parsed)) setKey(key, parsed);
                }
              }} />
            ${numHint ? html`<span class="muted small nowrap">${numHint}</span>` : null}
          </div>`;
        } else if (type === 'array' && prop.items?.type === 'object' && prop.items?.properties) {
          control = html`<${ObjectArrayField} validation=${validation}
            appId=${appId}
            fieldId=${fieldId}
            fieldKey=${key}
            prop=${prop}
            value=${rawVal}
            unset=${unset}
            fallback=${fallback}
            resetTick=${resetTicks[key] ?? 0}
            onChange=${nextArr => setKey(key, nextArr)} />`;
        } else if (type === 'array' && (prop.items?.type === 'integer' || prop.items?.type === 'number' || prop.items?.type === 'string')) {
          const isNumericItem = prop.items?.type === 'integer' || prop.items?.type === 'number';
          const isIntegerItem = prop.items?.type === 'integer';
          const currentStr = Array.isArray(shown) ? shown.join('\n') : '';
          const draft = draftTexts[key];
          const parseItems = txt => {
            const items = txt.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
            return isNumericItem
              ? items.map(item => (isIntegerItem && /^-?\d+$/.test(item) ? Number.parseInt(item, 10) : Number.isFinite(Number(item)) ? Number(item) : item))
              : items;
          };
          control = html`<textarea id=${fieldId} rows=${Math.min(6, Math.max(2, (draft ?? currentStr).split('\n').length + 1))}
            class="mono"
            placeholder=${isNumericItem ? t('One numeric ID per line', '每行一个数字 ID') : t('One item per line', '每行一项')}
            value=${draft ?? (unset ? '' : currentStr)}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              setKey(key, parseItems(txt));
            }}
            onBlur=${() => {
              setDraftTexts(prev => { const next = { ...prev }; delete next[key]; return next; });
            }}></textarea>`;
        } else if (type === 'string' && prop.credential === true) {
          const envName = typeof shown === 'string' ? shown : '';
          control = html`<input id=${fieldId} type="text" class="mono" list="apps-secret-names" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => setKey(key, event.currentTarget.value.trim() || undefined)} />`;
          // Aliases use the single editor beside tokenEnv. Independent schema keys stay editable.
          extraHelp = envName && key !== primaryCredential ? html`<${InlineSecretControl} key=${envName}
            envName=${envName}
            secretCtx=${secretCtx}
            idPrefix=${fieldId} />` : null;
        } else if (type === 'string') {
          control = html`<input id=${fieldId} type="text" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => {
              const v = event.currentTarget.value;
              setKey(key, v === '' && fallback !== '' ? undefined : v);
            }} />`;
        } else {
          const currentJson = shown === undefined ? '' : JSON.stringify(shown, null, 2);
          const draft = draftTexts[key];
          let invalid = false;
          if (draft !== undefined && draft.trim()) {
            try { JSON.parse(draft); } catch (error) {
              invalid = true;
              extraHelp = html`<div role="alert" class="field-help warn">${jsonError(error)}</div>`;
            }
          }
          control = html`<textarea id=${fieldId} rows="4" aria-invalid=${invalid} class=${`mono ${invalid ? 'invalid' : ''}`}
            value=${draft ?? currentJson}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              try {
                const parsed = txt.trim() ? JSON.parse(txt) : undefined;
                validation.report(fieldId, false);
                setKey(key, parsed);
              } catch { validation.report(fieldId, true); }
            }}
            onBlur=${() => {
              const txt = draftTexts[key];
              if (txt === undefined) return;
              try {
                setKey(key, txt.trim() ? JSON.parse(txt) : undefined);
                setDraftTexts(prev => { const next = { ...prev }; delete next[key]; return next; });
              } catch { /* leave invalid JSON for user to fix */ }
            }}></textarea>`;
        }

        const hasFieldDraft = Object.hasOwn(draftTexts, key) || Boolean(validation.has?.(fieldId));
        return html`<div key=${key} class=${`field ${type === 'boolean' ? 'field-bool' : ''} ${type === 'array' || type === 'object' ? 'wide' : ''}`.trim()}>
          <div class="field-label">
            <label for=${fieldId}>${meta.title}${isReq ? html` <span class="error">*</span>` : null}</label>
            ${unset && !hasFieldDraft && fallback !== undefined ? html`<${Badge}>${t('default', '默认')}<//>` : null}
            ${(!unset || hasFieldDraft) && fallback !== undefined ? html`<button type="button" class="ghost tiny" title=${t('Reset to default', '恢复默认')} onClick=${() => resetField(key, fieldId)}>↺</button>` : null}
          </div>
          <div class="field-control">${control}</div>
          ${extraHelp}
          ${meta.description ? html`<div class="field-help">${meta.description}</div>` : null}
        </div>`;
      })}
    </div>` : null}

    ${nestedEntries.map(([key, prop]) => {
      const meta = localizedSchemaMeta(appId, key, prop, parentKey);
      return html`<fieldset key=${key} class="app-schema-group">
        <legend>${meta.title}</legend>
        ${meta.description ? html`<p class="muted small" style="margin:0 0 10px">${meta.description}</p>` : null}
        <${SchemaFields} validation=${validation}
          appId=${appId}
          schema=${prop}
          defaults=${defaultObj[key] ?? {}}
          value=${currentObj[key] ?? {}}
          onChange=${nextChild => setKey(key, nextChild)}
          secretCtx=${secretCtx}
          prefix=${`${prefix}-${key}`}
          parentKey=${key} />
      </fieldset>`;
    })}
  </div>`;
}

/** Universal multi-platform Tool Permissions modal (works for any App with `hasCatalog === true`). */
function PermissionsModal({ instance, configHash: initialHash, onClose, onSaved }) {
  const [configHash] = useState(initialHash);
  const catalog = useAsync(signal => api(`/api/apps/${encodeURIComponent(instance.appId)}/catalog`, { signal }), [instance.appId]);
  const [tools, setTools] = useState(() => structuredClone(instance.tools ?? { allow: '*', deny: [] }));
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [accessFilter, setAccessFilter] = useState('all');
  const [operation, perform] = useOperation();
  const saving = Boolean(operation);
  const [error, setError] = useState('');

  const actions = catalog.data?.actions ?? [];
  const frequentSet = useMemo(() => new Set(catalog.data?.frequent ?? []), [catalog.data]);
  const defaultDeny = useMemo(() => new Set(catalog.data?.defaultDeny), [catalog.data]);
  const categories = useMemo(() => {
    const counts = new Map();
    for (const action of actions) {
      const cat = action.category || 'general';
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [actions]);

  const isAllowed = name => !tools.deny.includes(name)
    && (tools.allow === '*' ? !defaultDeny.has(name) : tools.allow.includes(name));
  const allowedCount = actions.filter(action => isAllowed(action.name)).length;
  const readOnlyCount = actions.filter(action => action.readOnly).length;
  const dirty = JSON.stringify(tools) !== JSON.stringify(instance.tools ?? { allow: '*', deny: [] });

  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => actions.filter(action => {
    const actionCat = action.category || 'general';
    if (category && actionCat !== category) return false;
    if (needle && !action.name.toLowerCase().includes(needle) && !(action.summary ?? '').toLowerCase().includes(needle) && !actionCat.toLowerCase().includes(needle)) return false;
    if (accessFilter === 'readonly') return action.readOnly;
    if (accessFilter === 'write') return !action.readOnly;
    if (accessFilter === 'allowed') return isAllowed(action.name);
    if (accessFilter === 'denied') return !isAllowed(action.name);
    return true;
  }), [actions, category, needle, accessFilter, tools, defaultDeny]);

  const toggleOne = (name, allowOn) => {
    setTools(prev => {
      if (prev.allow === '*') {
        const deny = allowOn ? prev.deny.filter(item => item !== name) : [...new Set([...prev.deny, name])].sort();
        return { allow: '*', deny };
      }
      const allow = allowOn ? [...new Set([...prev.allow, name])].sort() : prev.allow.filter(item => item !== name);
      const deny = allowOn ? prev.deny.filter(item => item !== name) : prev.deny;
      return { allow, deny };
    });
  };

  const applyBulk = (targetActions, allowOn) => {
    const names = new Set(targetActions.map(a => a.name).filter(name => !allowOn || !defaultDeny.has(name)));
    setTools(prev => {
      if (prev.allow === '*') {
        const deny = allowOn
          ? prev.deny.filter(name => !names.has(name))
          : [...new Set([...prev.deny, ...names])].sort();
        return { allow: '*', deny };
      }
      const allow = allowOn
        ? [...new Set([...prev.allow, ...names])].sort()
        : prev.allow.filter(name => !names.has(name));
      const deny = allowOn ? prev.deny.filter(name => !names.has(name)) : prev.deny;
      return { allow, deny };
    });
  };

  const setAllowAll = () => setTools({ allow: '*', deny: [] });
  const setReadOnlyOnly = () => {
    const readOnlyNames = actions.filter(a => a.readOnly && (!defaultDeny.has(a.name) || isAllowed(a.name))).map(a => a.name).sort();
    setTools({ allow: readOnlyNames, deny: [] });
  };
  const setDenyAll = () => setTools({ allow: [], deny: [] });

  const switchMode = mode => {
    if (mode === 'all') {
      const denied = actions.filter(a => !defaultDeny.has(a.name) && !isAllowed(a.name)).map(a => a.name).sort();
      setTools({ allow: '*', deny: denied });
    } else {
      const allowed = actions.filter(a => isAllowed(a.name)).map(a => a.name).sort();
      setTools({ allow: allowed, deny: [] });
    }
  };

  const save = () => perform('save', async () => {
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT', timeout: 30_000,
        body: { tools, hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Saved permissions for ${instance.instanceId}. Restart the daemon to apply.`, `已保存 ${instance.instanceId} 的接口权限，重启常驻进程后生效。`)
          : t(`Saved permissions for ${instance.instanceId}. Hot-reload to apply now.`, `已保存 ${instance.instanceId} 的接口权限，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved(result.hash, tools);
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });

  const source = catalog.data?.source;
  const shownAllowed = shown.filter(a => isAllowed(a.name)).length;

  return html`<${Modal} wide busy=${saving} suspendParent
    title=${`${instance.name} (${instance.instanceId}) · ${t('Tool Permissions', '接口权限')}`}
    onClose=${onClose}
    footer=${html`
      <span class="muted small spacer">
        ${dirty ? t('Unsaved permission changes', '有未保存的权限改动') : t('No unsaved changes', '暂无未保存改动')}
      </span>
      ${dirty ? html`<button class="ghost" disabled=${saving} onClick=${() => setTools(structuredClone(instance.tools ?? { allow: '*', deny: [] }))}>${t('Reset', '还原')}</button>` : null}
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || !catalog.data || !dirty} onClick=${save}>${saving ? t('Saving…', '保存中…') : t('Save permissions', '保存权限')}</button>
    `}>
    ${!catalog.data ? html`<${Loading} state=${catalog} />` : html`
      <div class="row between wrap">
        <div class="row wrap small muted">
          ${source ? html`<${Badge} kind="info">${source.name}${source.version ? ` · ${source.version}` : ''}${source.license ? ` (${source.license})` : ''}<//>` : null}
          <span>${t(`${allowedCount} of ${actions.length} allowed`, `已允许 ${allowedCount} / ${actions.length}`)}</span>
          <span>· ${t(`${readOnlyCount} read-only`, `${readOnlyCount} 个只读`)}</span>
        </div>
        <div class="segmented" role="group" aria-label=${t('Permission mode', '权限模式')}>
          <button type="button" class=${tools.allow === '*' ? 'active' : ''} onClick=${() => switchMode('all')}>${defaultDeny.size ? t('Wildcard (*)', '通配符 (*)') : t('Allow all (*)', '全部允许 (*)')}</button>
          <button type="button" class=${tools.allow !== '*' ? 'active' : ''} onClick=${() => switchMode('allowlist')}>${t('Allowlist only', '仅允许白名单')}</button>
        </div>
      </div>

      ${defaultDeny.size > 0 && html`<p class="note small">${t(
        'To enable an operation marked “Off by default”, select it individually in Allowlist only mode. Wildcard mode turns it off.',
        '标有「默认禁用」的接口需在「仅允许白名单」模式下逐项勾选。切换到通配符模式会禁用这些接口。',
      )}</p>`}
      ${error ? html`<p class="note error">${error}</p>` : null}

      <div class="row wrap perm-bulk-bar">
        <button type="button" class="ghost tiny" onClick=${setAllowAll}>${defaultDeny.size ? t('Allow defaults', '允许默认接口') : t('Allow all', '全部允许')}</button>
        <button type="button" class="ghost tiny" onClick=${setReadOnlyOnly}>${t('Allow only reads', '仅允许只读接口')}</button>
        <button type="button" class="ghost tiny danger" onClick=${setDenyAll}>${t('Deny all', '全部拒绝')}</button>
        <span class="spacer"></span>
        ${(category || needle || accessFilter !== 'all') ? html`
          <button type="button" class="ghost tiny" onClick=${() => applyBulk(shown, true)}>${t(`Allow shown (${shown.length})`, `允许当前筛选 (${shown.length})`)}</button>
          <button type="button" class="ghost tiny danger" onClick=${() => applyBulk(shown, false)}>${t(`Deny shown (${shown.length})`, `拒绝当前筛选 (${shown.length})`)}</button>
        ` : null}
      </div>

      ${categories.length > 1 ? html`<div class="kind-pills" role="group" aria-label=${t('Operation categories', '接口分类')}>
        <button type="button" class=${`kind-pill ${category === '' ? 'active' : ''}`} onClick=${() => setCategory('')}>
          ${t('All categories', '全部分类')} <span>${actions.length}</span>
        </button>
        ${categories.map(([cat, count]) => html`
          <button key=${cat} type="button" class=${`kind-pill ${category === cat ? 'active' : ''}`} onClick=${() => setCategory(cat)}>
            ${cat} <span>${count}</span>
          </button>
        `)}
      </div>` : null}

      <div class="row wrap filters">
        <div class="search-field" style="flex:1;min-width:200px">
          <${Icon} name="search" />
          <input type="search" placeholder=${t('Search operation name or summary…', '搜索接口名称或说明…')} value=${query} onInput=${event => setQuery(event.currentTarget.value)} />
        </div>
        <select value=${accessFilter} onChange=${event => setAccessFilter(event.currentTarget.value)} aria-label=${t('Access filter', '读写与权限筛选')}>
          <option value="all">${t('All operations', '全部接口')}</option>
          <option value="readonly">${t('Read-only', '只读接口')}</option>
          <option value="write">${t('Write / actions only', '仅写操作')}</option>
          <option value="allowed">${t('Allowed', '已允许')}</option>
          <option value="denied">${t('Denied', '已拒绝')}</option>
        </select>
        ${category ? html`
          <button type="button" class="ghost tiny" onClick=${() => applyBulk(actions.filter(a => (a.category || 'general') === category), true)}>
            ${t(`Allow "${category}"`, `允许分类「${category}」`)}
          </button>
          <button type="button" class="ghost tiny danger" onClick=${() => applyBulk(actions.filter(a => (a.category || 'general') === category), false)}>
            ${t(`Deny "${category}"`, `拒绝分类「${category}」`)}
          </button>
        ` : null}
      </div>

      <div class="small muted">${t(`Showing ${shown.length} operations (${shownAllowed} allowed).`, `当前显示 ${shown.length} 个接口（已允许 ${shownAllowed} 个）。`)}</div>

      <div class="table-wrap perm-table-wrap">
        <table class="table small perm-table">
          <thead>
            <tr>
              <th aria-label=${t('Allow', '允许')}></th>
              <th>${t('Operation', '接口名')}</th>
              <th>${t('Access', '类型')}</th>
              <th>${t('Category', '分类')}</th>
              <th>${t('Summary', '说明')}</th>
            </tr>
          </thead>
          <tbody>
            ${shown.length ? shown.map(action => {
              const checked = isAllowed(action.name);
              const qualified = instance.traits?.multiInstance ? `${instance.instanceId}__${action.name}` : action.name;
              return html`<tr key=${action.name} class=${checked ? '' : 'perm-row-denied'}>
                <td class="perm-check-cell"><input type="checkbox" aria-label=${action.name} checked=${checked} disabled=${tools.allow === '*' && defaultDeny.has(action.name)} onChange=${event => toggleOne(action.name, event.currentTarget.checked)} /></td>
                <td class="mono nowrap">
                  <div class="perm-op-name"><strong>${action.name}</strong>${frequentSet.has(action.name) ? html`<${Badge} kind="accent">${t('frequent', '高频')}<//>` : null}</div>
                  ${defaultDeny.has(action.name) ? html`<div class="perm-op-meta"><${Badge} kind="warn">${t('Off by default', '默认禁用')}<//></div>` : null}
                  ${instance.traits?.multiInstance ? html`<div class="muted perm-op-qualified">${qualified}</div>` : null}
                </td>
                <td class="nowrap">
                  ${action.readOnly
                    ? html`<${Badge} kind="ok">${t('read-only', '只读')}<//>`
                    : html`<${Badge} kind="warn">${t('write', '写操作')}<//>`}
                </td>
                <td class="nowrap"><span class="muted">${action.category || 'general'}</span></td>
                <td>${action.summary || '—'}</td>
              </tr>`;
            }) : html`<tr><td colspan="5" class="muted" style="text-align:center;padding:24px">${t('No operations match the current filter.', '当前筛选条件下没有匹配的接口。')}</td></tr>`}
          </tbody>
        </table>
      </div>
    `}
  <//>`;
}

function ParticipationLink({ app, instanceId, beforeCreate = false }) {
  const platform = app.traits?.account?.platform;
  const path = platform ? '/' + platform + (instanceId ? '/' + instanceId : '') : '';
  const href = '#/participation' + path;
  const leaveWizard = async event => {
    event.preventDefault();
    if (await confirmAction(t(
      'Leave setup and discard this unsaved instance? Credentials already saved will stay on this device.',
      '离开设置并放弃尚未保存的实例？已保存的凭据仍会留在本机。',
    ), t('Discard and continue', '放弃并继续'), true, { focusCancel: true })) location.hash = href;
  };
  return html`<a class="button ghost tiny" href=${href} onClick=${beforeCreate ? leaveWizard : undefined}>
    <${Icon} name="people" />${t('Group participation', '群聊参与')}
  </a>`;
}

/** Edit settings modal for any configured or auto-enabled App Instance. */
function InstanceEditorModal({
  instance,
  initialEnabled,
  template,
  secretCtx,
  configHash: initialHash,
  initialError = '',
  onClose,
  onSaved,
  onPermissionsSaved,
}) {
  const secretMap = secretCtx?.secretMap;
  const [configHash, setConfigHash] = useState(initialHash);
  const [tools, setTools] = useState(instance.tools);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const traits = template?.traits ?? instance.traits ?? {};
  const manifest = template?.manifest;
  const [enabled, setEnabled] = useState(initialEnabled !== undefined ? Boolean(initialEnabled) : Boolean(instance.enabled));
  const account = useAccountDraft(instance.accountId ?? '');
  const { accountId, setAccountId } = account;
  const [tokenEnv, setTokenEnv] = useState(instance.rawTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState(
    instance.essentialOverride === null || instance.essentialOverride === undefined
      ? 'default'
      : instance.essentialOverride ? 'true' : 'false',
  );
  const validation = useJsonValidation();
  const [settings, setSettings] = useState(() => structuredClone(instance.rawSettings ?? {}));
  const [secretOpenTrigger, setSecretOpenTrigger] = useState(0);
  const [operation, perform] = useOperation();
  const saving = Boolean(operation);
  const [error, setError] = useState(initialError);
  const dirty = validation.invalid || enabled !== Boolean(instance.enabled) || accountId !== (instance.accountId ?? '')
    || tokenEnv !== (instance.rawTokenEnv ?? '') || essentialMode !== String(instance.essentialOverride ?? 'default')
    || JSON.stringify(settings) !== JSON.stringify(instance.rawSettings ?? {});
  useUnsavedChanges(dirty);
  const dismiss = async () => {
    if (!dirty || await confirmAction(t('Discard unsaved settings?', '放弃未保存的设置？'), t('Discard', '放弃'), true)) onClose();
  };

  const accountGuide = accountIdGuidance(traits.account);
  const accountError = validateAccountIdInput(accountId, traits.account, enabled);
  const target = credentialTarget(instance.appId, manifest, tokenEnv, settings, template?.providerTokenEnvs);
  const { effective: effectiveTokenEnv } = target;
  const hint = credentialHint(target, tokenEnv);
  const credInfo = effectiveTokenEnv ? secretMap?.get(effectiveTokenEnv) : null;
  const effectiveCredSet = Boolean(credInfo?.set ?? (secretMap?.size === 0 && instance.tokenEnv === effectiveTokenEnv && instance.tokenStatus?.set));
  const effectiveEssential = essentialMode === 'default' ? Boolean(traits.essential) : essentialMode === 'true';
  const needsRequiredCred = requiresCredentialToEnable({ traits, manifest, appId: instance.appId, effectiveEssential, effectiveTokenEnv, policy: template?.tokenPolicy });
  const missingRequiredCred = Boolean(needsRequiredCred && !effectiveCredSet);
  const showTokenEnv = hasCredentialFields({ traits, manifest, target, instance });
  const extServiceHint = externalServiceHint(instance.appId, instance.category);

  const handleSecretSaved = (saved, meta) => applySecretSaveSideEffects({
    saved, meta, onSecretSaved: secretCtx?.onSecretSaved, effectiveTokenEnv, error, setError, accountTrait: traits.account, accountId, setAccountId,
  });

  const save = () => perform('save', async () => {
    if (validation.invalid) return;
    if (accountError) { setError(accountError); return; }
    if (enabled && missingRequiredCred) {
      setError(t(
        `Set ${effectiveTokenEnv} first to enable this instance, or turn off "Enabled" to save as a disabled draft.`,
        `需先填入密钥 ${effectiveTokenEnv} 才能启用，或关闭「启用实例」先保存为停用草稿。`,
      ));
      return;
    }
    setError('');
    try {
      const payload = {
        enabled,
        essential: essentialMode === 'default' ? null : essentialMode === 'true',
        ...(traits.account ? { accountId: accountId.trim() || null } : {}),
        ...(showTokenEnv ? { tokenEnv: trimCredentialName(tokenEnv) || null } : {}),
        settings,
        hash: configHash,
      };
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT', timeout: 30_000,
        body: payload,
      });
      const savedDisabledDraft = !enabled && !instance.enabled;
      toast(
        savedDisabledDraft
          ? t(`Saved ${instance.instanceId} as a disabled draft.`, `已保存停用草稿 ${instance.instanceId}。`)
          : result.restartRequired
            ? t(`Saved ${instance.instanceId}. Restart the daemon to apply changes.`, `已保存 ${instance.instanceId}，重启常驻进程后生效。`)
            : t(`Saved ${instance.instanceId}. Click Hot-reload to apply now.`, `已保存 ${instance.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });

  return html`<${Modal} class="app-instance" wide busy=${saving}
    title=${`${instance.name} · ${instance.instanceId}`}
    onClose=${dismiss}
    footer=${html`
      ${instance.hasCatalog ? html`<button class="ghost" disabled=${saving} onClick=${() => setPermissionsOpen(true)}><${Icon} name="shield" />${t('Tool permissions…', '接口权限…')}</button>` : null}
      <span class="spacer"></span>
      <button class="ghost" disabled=${saving} onClick=${dismiss}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || validation.invalid || Boolean(accountError) || (enabled && missingRequiredCred)} onClick=${save}>
        ${saving ? t('Saving…', '保存中…') : !enabled && !instance.enabled ? t('Save draft', '保存草稿') : t('Save settings', '保存设置')}
      </button>
    `}>
    <div class="row wrap small">
      <${Badge} kind=${instance.origin === 'builtin' ? 'info' : 'accent'}>${instance.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
      <${Badge}>${categoryLabel(instance.category)}<//>
      <${Badge} kind=${instance.reloadMode === 'hot' ? 'ok' : 'warn'}>${instance.reloadMode === 'hot' ? t('Hot-reload', '可热重载') : t('Restart required', '需重启生效')}<//>
      ${instance.essential ? html`<${Badge} kind="info">${t('Essential', '核心')}<//>` : null}
      ${extServiceHint ? html`<${Badge} kind="warn" title=${extServiceHint}>${t('External service', '需外置服务')}<//>` : null}
      <span class="mono muted">${t('App:', '应用模板:')} ${instance.appId}</span>
      ${instance.loadedAt ? html`<span class="muted">· ${t('Loaded ', '加载于 ')}${time(instance.loadedAt, false)}</span>` : null}
    </div>
    ${manifest?.description ? html`<p class="muted small">${manifest.description}</p>` : null}
    ${instance.category === 'chat' && html`<div class="row wrap small">
      <${ParticipationLink} app=${instance} instanceId=${instance.instanceId} />
      ${t('Set group rules before inviting this account. Save any account changes first.', '邀请此账号入群前，可先设置参与方式。若修改了账号，请先保存。')}
    </div>`}
    ${extServiceHint ? html`<p class="note info small">${extServiceHint}</p>` : null}
    <${CapabilityPermissionBadges} compact provides=${instance.provides ?? template?.provides ?? manifest?.provides} requires=${instance.requires ?? template?.requires ?? manifest?.requires} permissions=${instance.permissions ?? template?.permissions ?? manifest?.permissions} />
    ${error ? html`<p class="note error">${error}</p>` : null}
    ${enabled && missingRequiredCred ? html`<${MissingCredentialGuard}
      envName=${effectiveTokenEnv}
      onEnterSecret=${() => setSecretOpenTrigger(n => n + 1)}
      onSwitchToDraft=${() => { setEnabled(false); setError(''); }} />` : null}

    <div class="fields">
      <div class="field field-bool">
        <div class="field-label"><label for="edit-enabled">${t('Enabled', '启用实例')}</label></div>
        <div class="field-control"><${Toggle} id="edit-enabled" value=${enabled} onChange=${next => { setEnabled(next); setError(''); }} /></div>
        <div class="field-help">${t('Disabled instances keep their settings and historical data without exposing tools.', '停用后保留配置与历史数据，不再提供工具或接收推送。')}</div>
      </div>

      <${InstanceAccountField}
        id="edit-account"
        label=${t('Platform account ID', '平台账号 ID')}
        accountTrait=${traits.account}
        accountId=${accountId}
        setAccountId=${setAccountId}
        accountError=${accountError}
        accountGuide=${accountGuide}
        onClearError=${() => setError('')} />

      ${showTokenEnv ? html`<${InstanceCredentialField}
        id="edit-token-env"
        draft=${{ platform: instance.appId, instanceId: instance.instanceId, account, settings, enabled, essentialMode, configHash }}
        idPrefix=${`edit-${instance.instanceId}`}
        tokenEnv=${tokenEnv}
        setTokenEnv=${setTokenEnv}
        target=${target}
        hint=${hint}
        showDefaultBadge=${true}
        tokenFormat=${traits.account?.tokenFormat ?? ''}
        required=${needsRequiredCred}
        openTrigger=${secretOpenTrigger}
        secretCtx=${secretCtx}
        onSecretSaved=${handleSecretSaved} />` : null}

      <${StartupPolicyField}
        id="edit-essential"
        essentialMode=${essentialMode}
        setEssentialMode=${setEssentialMode}
        defaultEssential=${Boolean(traits.essential)}
        showHelp=${true} />
    </div>

    ${manifest?.configSchema ? html`
      <div class="app-modal-section">
        <h3>${t('App settings', '应用参数设置')}</h3>
        <${SchemaFields} validation=${validation} primaryCredential=${target.field}
          appId=${instance.appId}
          schema=${manifest.configSchema}
          defaults=${manifest.defaults ?? {}}
          value=${settings}
          onChange=${setSettings}
          secretCtx=${secretCtx}
          prefix=${`edit-${instance.instanceId}`} />
      </div>
    ` : null}
  <//>
  ${permissionsOpen ? html`<${PermissionsModal}
    instance=${{ ...instance, tools }} configHash=${configHash}
    onClose=${() => setPermissionsOpen(false)}
    onSaved=${async (hash, savedTools) => {
      // Advance only to our own write receipt. Reloading unrelated versions
      // could let an older settings or credential draft overwrite a newer one.
      if (hash) setConfigHash(hash);
      setTools(savedTools);
      await onPermissionsSaved();
    }} />` : null}`;
}

/** "+ Add Instance" wizard modal for instantiating any `multiInstance: true` App template. */
function AddInstanceModal({
  templates,
  takenIds,
  initialAppId,
  secretCtx,
  configHash: initialHash,
  onClose,
  onCreated,
  onScan,
}) {
  const secretMap = secretCtx?.secretMap;
  const [configHash] = useState(initialHash);
  const multiTemplates = useMemo(() => templates.filter(tpl => tpl.traits?.multiInstance), [templates]);
  const [selectedAppId, setSelectedAppId] = useState(() => initialAppId && multiTemplates.some(x => x.id === initialAppId) ? initialAppId : (multiTemplates[0]?.id ?? ''));
  const template = multiTemplates.find(tpl => tpl.id === selectedAppId) ?? multiTemplates[0];

  const [instanceId, setInstanceId] = useState(() => template ? suggestInstanceId(template.id, takenIds, template.manifest) : '');
  const [enabled, setEnabled] = useState(true);
  const account = useAccountDraft();
  const { accountId, setAccountId } = account;
  const [tokenEnv, setTokenEnv] = useState(() => template?.traits?.account?.defaultTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState('default');
  const validation = useJsonValidation();
  const [settings, setSettings] = useState(() => structuredClone(template?.manifest?.defaults ?? {}));
  const [secretOpenTrigger, setSecretOpenTrigger] = useState(0);
  const [operation, perform] = useOperation();
  const saving = Boolean(operation);
  const [error, setError] = useState('');

  const pickTemplate = nextAppId => {
    if (nextAppId === selectedAppId) return;
    const next = multiTemplates.find(tpl => tpl.id === nextAppId);
    validation.clear();
    setSelectedAppId(nextAppId);
    setInstanceId(next ? suggestInstanceId(next.id, takenIds, next.manifest) : '');
    setAccountId('');
    setTokenEnv(next?.traits?.account?.defaultTokenEnv ?? '');
    setEssentialMode('default');
    setSettings(structuredClone(next?.manifest?.defaults ?? {}));
    setError('');
  };

  const idError = validateInstanceIdInput(instanceId.trim(), takenIds);
  const accountGuide = accountIdGuidance(template?.traits?.account);
  const accountError = validateAccountIdInput(accountId, template?.traits?.account, enabled);
  const target = credentialTarget(template?.id, template?.manifest, tokenEnv, settings, template?.providerTokenEnvs);
  const effectiveTokenEnv = target.effective;
  const hint = credentialHint(target, tokenEnv);
  const credInfo = effectiveTokenEnv ? secretMap?.get(effectiveTokenEnv) : null;
  const effectiveEssential = essentialMode === 'default' ? Boolean(template?.traits?.essential) : essentialMode === 'true';
  const needsRequiredCred = requiresCredentialToEnable({ traits: template?.traits, manifest: template?.manifest, appId: template?.id, effectiveEssential, effectiveTokenEnv, policy: template?.tokenPolicy });
  const missingRequiredCred = Boolean(needsRequiredCred && !credInfo?.set);
  const showTokenEnv = hasCredentialFields({ traits: template?.traits, manifest: template?.manifest, target });
  const extServiceHint = template ? externalServiceHint(template.id, template.category) : '';

  const handleSecretSaved = (saved, meta) => applySecretSaveSideEffects({
    saved, meta, onSecretSaved: secretCtx?.onSecretSaved, effectiveTokenEnv, error, setError, accountTrait: template?.traits?.account, accountId, setAccountId,
  });

  const submit = () => perform('save', async () => {
    if (validation.invalid || !template || idError || accountError) return;
    if (enabled && missingRequiredCred) {
      setError(t(
        `Set ${effectiveTokenEnv} first to enable this instance, or turn off "Enable immediately" to save as a disabled draft.`,
        `需先填入密钥 ${effectiveTokenEnv} 才能启用，或关闭「立即启用」先保存为停用草稿。`,
      ));
      return;
    }
    setError('');
    try {
      const payload = {
        instanceId: instanceId.trim(),
        app: template.id,
        enabled,
        ...(essentialMode !== 'default' ? { essential: essentialMode === 'true' } : {}),
        ...(template.traits?.account && accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(showTokenEnv && trimCredentialName(tokenEnv) ? { tokenEnv: trimCredentialName(tokenEnv) } : {}),
        ...(template.hasCatalog ? { tools: { allow: '*', deny: [] } } : {}),
        settings,
        hash: configHash,
      };
      const result = await api('/api/apps/instances', { method: 'POST', timeout: 30_000, body: payload });
      toast(
        !enabled
          ? t(`Saved ${payload.instanceId} as a disabled draft.`, `已保存停用草稿 ${payload.instanceId}。`)
          : result.restartRequired
            ? t(`Created ${payload.instanceId}. Restart the daemon to activate.`, `已创建实例 ${payload.instanceId}，重启常驻进程后生效。`)
            : t(`Created ${payload.instanceId}. Click Hot-reload to activate now.`, `已创建实例 ${payload.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onCreated();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });

  return html`<${Modal} class="app-instance" wide busy=${saving}
    title=${t('Add app instance', '添加应用实例')}
    onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || validation.invalid || !template || Boolean(idError) || Boolean(accountError) || (enabled && missingRequiredCred)} onClick=${submit}>
        ${saving ? t('Creating…', '创建中…') : !enabled ? t('Save as draft', '保存为草稿') : t('Create instance', '创建实例')}
      </button>
    `}>
    ${!multiTemplates.length ? html`<${EmptyState} compact title=${t('No multi-instance app templates available', '没有可用的多实例应用模板')}
      description=${t('Install an external app under appsDirectory or check built-in apps.', '请确认内置应用正常或在 appsDirectory 中安装外部应用。')} />` : html`
      <div>
        <div class="field-label" style="margin-bottom:8px"><label>${t('1. Choose an app template', '1. 选择应用模板')}</label></div>
        <div class="app-picker-grid">
          ${multiTemplates.map(tpl => {
            const tplExtHint = externalServiceHint(tpl.id, tpl.category);
            return html`
              <button key=${tpl.id} type="button"
                class=${`app-picker-tile ${tpl.id === template?.id ? 'selected' : ''}`}
                aria-pressed=${tpl.id === template?.id}
                onClick=${() => pickTemplate(tpl.id)}>
                <div class="row between wrap" style="width:100%;gap:6px">
                  <strong>${tpl.manifest.name ?? tpl.id}</strong>
                  <div class="row wrap" style="gap:4px">
                    ${tplExtHint ? html`<${Badge} kind="warn" title=${tplExtHint}>${t('External service', '需外置服务')}<//>` : null}
                    <${Badge} kind=${tpl.origin === 'builtin' ? 'info' : 'accent'}>${tpl.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
                  </div>
                </div>
                <div class="row wrap small muted">
                  <span class="mono">${tpl.id}</span>
                  <span>· ${categoryLabel(tpl.category)}</span>
                  <span>· ${tpl.traits.reload === 'hot' ? t('Hot-reload', '热重载') : t('Restart', '需重启')}</span>
                </div>
                ${tpl.manifest.description ? html`<p class="small muted clamp" style="margin:2px 0 0">${tpl.manifest.description}</p>` : null}
              </button>
            `;
          })}
        </div>
      </div>

      ${template ? html`
        <div class="app-modal-section">
          <h3>${t('2. Instance identity & credentials', '2. 实例标识与凭据')}</h3>
          ${template.id === 'qq-bot' && html`<div class="row wrap qq-entry small">
            <button type="button" class="primary" disabled=${saving || Boolean(idError)}
              onClick=${() => onScan(instanceId.trim(), configHash)}>${t('Scan QR', '扫码接入')}</button>
            <span class="muted">${t('Use defaults, or configure manually below.', '扫码使用默认设置，也可在下方手动配置。')}</span>
          </div>`}
          ${template.category === 'chat' && html`<div class="row wrap small">
            <${ParticipationLink} app=${template} beforeCreate />
            ${t('You can set group rules before creating this instance.', '可以在创建实例之前设置群聊参与方式。')}
          </div>`}
          ${error ? html`<p class="note error" style="margin-bottom:12px">${error}</p>` : null}
          ${extServiceHint ? html`<p class="note warn" style="margin-bottom:12px"><strong>${t('External service required:', '需外置服务：')}</strong> ${extServiceHint}</p>` : null}
          ${enabled && missingRequiredCred ? html`<${MissingCredentialGuard}
            envName=${effectiveTokenEnv}
            style="margin-bottom:12px"
            onEnterSecret=${() => setSecretOpenTrigger(n => n + 1)}
            onSwitchToDraft=${() => { setEnabled(false); setError(''); }} />` : null}
          ${enabled ? html`<p class=${`note ${template.traits.reload === 'hot' ? 'info' : 'warn'}`} style="margin-bottom:12px">
            ${template.traits.reload === 'hot'
              ? t('Hot-reload after saving to apply changes.', '保存后可热重载生效。')
              : t('Restart the daemon after saving to apply changes.', '保存后需重启常驻进程生效。')}
          </p>` : null}

          <div class="fields">
            <div class="field">
              <div class="field-label"><label for="add-instance-id">${t('Instance ID', '实例 ID')} <span class="error">*</span></label></div>
              <input id="add-instance-id" class=${`mono ${idError ? 'invalid' : ''}`} spellcheck="false"
                value=${instanceId} placeholder="discord_main / telegram_main / qqbot_main"
                onInput=${event => { setInstanceId(event.currentTarget.value.trim()); setError(''); }} />
              ${idError
                ? html`<div class="field-help warn">${idError}</div>`
                : html`<div class="field-help">${t('Tool name prefix. Use 1–24 lowercase letters, digits or single underscores, starting with a letter.', '用作工具名前缀。以小写字母开头，限 1–24 位小写字母、数字或单下划线。')}</div>`}
            </div>

            <div class="field field-bool">
              <div class="field-label"><label for="add-enabled">${t('Enable immediately', '立即启用')}</label></div>
              <div class="field-control"><${Toggle} id="add-enabled" value=${enabled} onChange=${next => { setEnabled(next); setError(''); }} /></div>
            </div>

            <${InstanceAccountField}
              id="add-account-id"
              label=${t('Account ID', '平台账号 ID')}
              accountTrait=${template.traits.account}
              accountId=${accountId}
              setAccountId=${setAccountId}
              accountError=${accountError}
              accountGuide=${accountGuide}
              onClearError=${() => setError('')} />

            ${showTokenEnv ? html`<${InstanceCredentialField}
              id="add-token-env"
              draft=${{ platform: template.id, instanceId, account, settings, enabled, essentialMode, configHash }}
              idPrefix=${`add-${template.id}`}
              tokenEnv=${tokenEnv}
              setTokenEnv=${setTokenEnv}
              target=${target}
              hint=${hint}
              tokenFormat=${template.traits.account?.tokenFormat ?? ''}
              required=${needsRequiredCred}
              openTrigger=${secretOpenTrigger}
              secretCtx=${secretCtx}
              onSecretSaved=${handleSecretSaved} />` : null}

            <${StartupPolicyField}
              id="add-essential"
              essentialMode=${essentialMode}
              setEssentialMode=${setEssentialMode}
              defaultEssential=${Boolean(template.traits.essential)} />
          </div>
        </div>

        ${template.manifest.configSchema ? html`
          <div class="app-modal-section">
            <h3>${t('3. Settings', '3. 应用参数设置')}</h3>
            <${SchemaFields} key=${template.id} validation=${validation} primaryCredential=${target.field}
              appId=${template.id}
              schema=${template.manifest.configSchema}
              defaults=${template.manifest.defaults ?? {}}
              value=${settings}
              onChange=${setSettings}
              secretCtx=${secretCtx}
              prefix=${`add-${template.id}`} />
          </div>
        ` : null}
      ` : null}
    `}
  <//>`;
}

export function safeExternalUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value);
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.href;
  } catch { /* ignore unsupported URLs */ }
  return '';
}

export function safeAudioUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/api/apps/')) {
    if (/[\\\s?#]/.test(trimmed) || /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c/i.test(trimmed)) return '';
    // Generic declarative view media route (preferred) and isolated legacy voice-tts audio route.
    if (/^\/api\/apps\/[A-Za-z0-9_-]{1,64}\/view\/[a-z][a-z0-9_-]{0,63}\/media\/[A-Za-z0-9._:%-]{1,128}$/.test(trimmed)) {
      return trimmed;
    }
    if (/^\/api\/apps\/[A-Za-z0-9_-]{1,64}\/voice\/[A-Za-z0-9:%_-]{1,128}$/.test(trimmed)) {
      return trimmed;
    }
    return '';
  }
  return safeExternalUrl(trimmed);
}

/** Resolve a declarative view audio URL from `item.mediaId` + `view.mediaCommand`, falling back to legacy `item.url`. */
export function appViewAudioUrl(instanceId, view, item) {
  const mediaId = typeof item?.mediaId === 'string' ? item.mediaId.trim() : '';
  if (mediaId && view?.id && view?.mediaCommand) {
    if (/[\\/\s?#]/.test(mediaId) || mediaId === '.' || mediaId === '..' || mediaId.includes('..')) return '';
    return safeAudioUrl(`/api/apps/${encodeURIComponent(instanceId)}/view/${encodeURIComponent(view.id)}/media/${encodeURIComponent(mediaId)}`);
  }
  return safeAudioUrl(item?.url);
}

function formatPermissionSummary(permissions) {
  if (!permissions || typeof permissions !== 'object') return [];
  const items = [];
  if (Array.isArray(permissions.network)) {
    const text = permissions.network.length ? permissions.network.join(', ') : t('none', '无');
    items.push({ key: 'network', label: t('network', '网络'), value: text, strict: permissions.network.length === 0 });
  }
  if (typeof permissions.history === 'string') {
    const labelVal = permissions.history === 'none' ? t('none', '禁止') : permissions.history;
    items.push({ key: 'history', label: t('history', '历史'), value: labelVal, strict: permissions.history === 'none' });
  }
  if (Array.isArray(permissions.peerCapabilities)) {
    const text = permissions.peerCapabilities.length ? permissions.peerCapabilities.join(', ') : t('none', '无');
    items.push({ key: 'peers', label: t('peers', '跨应用'), value: text, strict: permissions.peerCapabilities.length === 0 });
  }
  if (Array.isArray(permissions.credentials)) {
    const text = permissions.credentials.length ? permissions.credentials.join(', ') : t('self only', '仅自身');
    items.push({ key: 'credentials', label: t('creds', '凭据'), value: text, strict: permissions.credentials.length === 0 });
  }
  return items;
}

/** Compact scannable Capabilities (`provides` / `requires`) & Permissions audit strip (static manifest metadata). */
function CapabilityPermissionBadges({ provides = [], requires = [], permissions = null, compact = false }) {
  const permItems = formatPermissionSummary(permissions);
  if (!provides.length && !requires.length && !permItems.length) return null;

  return html`<div class=${`app-audit-strip ${compact ? 'is-compact' : ''}`}>
    ${provides.length ? html`<div class="app-audit-row">
      <span class="app-audit-label">${t('Provides', '提供能力')}</span>
      <div class="app-audit-chips">
        ${provides.map(cap => html`<span key=${cap} class="os-chip provide mono" title=${cap}>${cap}</span>`)}
      </div>
    </div>` : null}
    ${requires.length ? html`<div class="app-audit-row">
      <span class="app-audit-label">${t('Requires', '依赖能力')}</span>
      <div class="app-audit-chips">
        ${requires.map(cap => html`<span key=${cap} class="os-chip require mono" title=${cap}>${cap}</span>`)}
      </div>
    </div>` : null}
    ${permItems.length ? html`<div class="app-audit-row">
      <span class="app-audit-label">${t('Permissions', '权限边界')}</span>
      <div class="app-audit-chips">
        ${permItems.map(item => html`<span key=${item.key} class=${`os-chip perm ${item.strict ? 'perm-strict' : ''}`} title=${`${item.label}: ${item.value}`}>
          <strong>${item.label}:</strong> ${item.value}
        </span>`)}
      </div>
    </div>` : null}
  </div>`;
}

function formatViewTimestamp(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) return fullDate(value);
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? fullDate(parsed) : String(value);
}

export function notifyAppReload(result) {
  if (result.status === 'done') {
    const count = result.changed?.length ?? 0;
    toast(
      count > 0
        ? t(`Hot-reloaded ${count} instance(s): ${result.changed.join(', ')}.`, `已热重载 ${count} 个实例：${result.changed.join('、')}。`)
        : t('Hot-reload complete; all hot-reloadable apps are up to date.', '热重载完成，所有支持热重载的应用已是最新状态。'),
      'ok',
    );
  } else if (result.status === 'restart_required') {
    toast(result.reason ?? t('This instance requires a daemon restart.', '该实例需要重启常驻进程才能生效。'), 'info');
  } else {
    toast(result.error ?? t('Reload failed.', '热重载失败。'), 'error');
  }
}

function readChatImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ filename: file.name, mimeType: file.type, url: reader.result });
    reader.onerror = () => reject(new Error(t('Could not read this image.', '无法读取这张图片。')));
    reader.readAsDataURL(file);
  });
}

function LocalChatComposer({ roomId, group, instance, onSent, sending, setSending, error, setError, drafts, onDirty, reading, setReading }) {
  const saved = drafts.get(roomId);
  const [senderName, setSenderName] = useState(saved?.senderName ?? instance.settings?.defaultSenderName ?? '');
  const [speaker, setSpeaker] = useState(saved?.speaker ?? 0);
  const [people, setPeople] = useState(() => saved?.people ?? [
    { senderId: 'alice', senderName: 'Alice' }, { senderId: 'bob', senderName: 'Bob' },
    { senderId: 'owner', senderName: t('Me', '我') },
  ]);
  const [addressed, setAddressed] = useState(saved?.addressed ?? false);
  const [text, setText] = useState(saved?.text ?? '');
  const [images, setImages] = useState(saved?.images ?? []);
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef(null);
  // Drafts exist only inside this instance's open view. Keep each sender
  // and attachment with its room, separate from the server's message history.
  useLayoutEffect(() => {
    if (text || images.length) drafts.set(roomId, { senderName, speaker, people, addressed, text, images });
    else drafts.delete(roomId);
    onDirty(drafts.size > 0);
  }, [roomId, senderName, speaker, people, addressed, text, images, drafts, onDirty]);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof el.scrollHeight !== 'number' || !el.style) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${Math.min(168, Math.max(44, el.scrollHeight))}px`;
  }, [text, roomId]);
  const picker = useRef(null);
  const busy = useRef(false);
  const disabled = reading || sending;
  const person = people[speaker];
  const changePerson = (field, value) => {
    setPeople(people.map((entry, i) => i === speaker ? { ...entry, [field]: value } : entry));
    setError('');
  };
  const attach = async files => {
    if (busy.current || !files?.length) return;
    if (files.length + images.length > 4) return setError(t('Choose up to four images per message.', '每条消息最多选择 4 张图片。'));
    const selected = [...files];
    if (selected.some(file => !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024)) {
      return setError(t('Use PNG, JPEG, WebP or GIF images up to 5 MB each.', '仅支持 PNG、JPEG、WebP 或 GIF，每张最多 5 MB。'));
    }
    busy.current = true;
    setReading(true);
    setError('');
    try {
      const loaded = await Promise.all(selected.map(readChatImage));
      setImages(prev => [...prev, ...loaded]);
    } catch (err) { setError(err.message); }
    finally { busy.current = false; setReading(false); }
  };
  const send = async event => {
    event.preventDefault();
    if (busy.current || (!text.trim() && !images.length)) return;
    if (group && (!/^[a-zA-Z0-9_-]{1,64}$/.test(person.senderId.trim()) || !person.senderName.trim()
      || people.some((entry, i) => i !== speaker && entry.senderId.trim() === person.senderId.trim()))) {
      return setError(t('Each speaker needs a name and a unique ID using letters, digits, _ or -.', '请为每位群友填写昵称和不同的 ID，ID 仅可用英文字母、数字、_ 或 -。'));
    }
    busy.current = true;
    setSending(true);
    setError('');
    const url = `/api/apps/${encodeURIComponent(instance.instanceId)}/local-chat`;
    try {
      const uploadTokens = [];
      for (const image of images) {
        const { token } = await api(`${url}/uploads`, {
          method: 'POST',
          body: { filename: image.filename, mimeType: image.mimeType, dataBase64: image.url.split(',')[1] },
        });
        uploadTokens.push(token);
      }
      const result = await api(url, {
        method: 'POST', body: {
          text: text.trim(), roomId,
          ...(group ? { roomType: 'group', addressed, senderId: person.senderId.trim(), senderName: person.senderName.trim() }
            : { roomType: 'private', ...(senderName.trim() ? { senderName: senderName.trim() } : {}) }),
          ...(uploadTokens.length ? { uploadTokens } : {}),
        },
      });
      if (!result?.messageId) {
        throw new Error(t('Delivery is unconfirmed. Check the conversation before resending.', '尚未确认是否送达，请先查看对话记录再决定是否重发。'));
      }
      setText('');
      setImages([]);
      await onSent(result);
    } catch (err) { setError(err.message); }
    finally { busy.current = false; setSending(false); }
  };
  return html`<form class=${`local-chat-composer${group ? ' is-group' : ''}${dragging ? ' is-dragging' : ''}`} onSubmit=${send}
    onDragOver=${event => { event.preventDefault(); if (!dragging) setDragging(true); }}
    onDragLeave=${event => { if (event.currentTarget === event.target) setDragging(false); }}
    onDrop=${event => { event.preventDefault(); setDragging(false); attach(event.dataTransfer?.files); }}>
    ${group ? html`<div class="local-chat-group">
      <div class="row between wrap">
        <div class="local-chat-speakers" role="group" aria-label=${t('Speaker', '选择发言人')}>
          ${people.map((entry, i) => html`<button key=${i} type="button" class="ghost tiny" disabled=${disabled}
            aria-pressed=${speaker === i} title=${`${entry.senderName} (${entry.senderId})`} onClick=${() => { setSpeaker(i); setError(''); }}>
            ${entry.senderName || '…'} <span class=${entry.senderName && !people.some(other => other !== entry && other.senderName === entry.senderName) ? 'mono speaker-id' : 'mono'}>(${entry.senderId})</span>
          </button>`)}
        </div>
        <label class="row small local-chat-mention-toggle"><input type="checkbox" name="addressed" checked=${addressed} disabled=${disabled}
          onChange=${event => setAddressed(event.currentTarget.checked)} />${t('@Mention', '@TA（点名）')}</label>
      </div>
      <div class="local-chat-identity">
        <label>${t('Sender ID', '发言人 ID')}<input name="senderId" value=${person.senderId} maxlength="64" disabled=${disabled}
          onInput=${event => changePerson('senderId', event.currentTarget.value)} /></label>
        <label>${t('Name', '昵称')}<input name="senderName" value=${person.senderName} maxlength="64" disabled=${disabled}
          onInput=${event => changePerson('senderName', event.currentTarget.value)} /></label>
      </div>
    </div>` : null}
    ${error ? html`<p class="note error small local-chat-composer-error" role="alert">${error}</p>` : null}
    ${images.length ? html`<div class="local-chat-attachments">
      ${images.map((image, index) => html`<div key=${index}>
        <img src=${image.url} alt=${image.filename} />
        <button type="button" class="tiny" aria-label=${t(`Remove ${image.filename}`, `移除 ${image.filename}`)}
          disabled=${disabled} onClick=${() => { setImages(images.filter((_, i) => i !== index)); setError(''); }}>×</button>
      </div>`)}
    </div>` : null}
    <div class=${`local-chat-composer-fields${group ? ' group' : ''}`}>
      <textarea ref=${textareaRef} rows="2" value=${text} maxlength="4000" disabled=${sending}
        placeholder=${t('Write a message, drop an image or paste here…', '输入消息、拖入图片或在这里粘贴…')}
        aria-label=${t('Local chat message', '本地对话消息')}
        onpaste=${event => {
          const files = event.clipboardData?.files;
          if (files?.length) { event.preventDefault(); attach(files); }
        }}
        onInput=${event => { setText(event.currentTarget.value); if (error) setError(''); }}
        onKeyDown=${event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.isComposing) send(event); }}></textarea>
    </div>
    <div class="local-chat-composer-bar">
      <div class="local-chat-composer-tools">
        <input ref=${picker} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple
          onChange=${event => { attach(event.currentTarget.files); event.currentTarget.value = ''; }} />
        <button class="ghost tiny local-chat-attach-btn" type="button" disabled=${disabled || images.length >= 4} onClick=${() => picker.current.click()}
          aria-label=${t(`Add images ${images.length}/4`, `选图 ${images.length}/4`)}>
          <${Icon} name="attachment" /><span><span class="attach-label">${t('Add images', '选图')} </span>${images.length}/4</span>
        </button>
        <span class="local-chat-target" title=${roomId}>${group ? t('Group', '群聊') : t('Private', '私聊')} · <span class="mono">${roomId}</span></span>
        ${!group ? html`<label class="local-chat-sender-pill" title=${t('Sender name (optional)', '发送者昵称（可选）')}>
          <${Icon} name="persona" />
          <input type="text" value=${senderName} maxlength="64" disabled=${disabled}
            placeholder=${t('Sender', '昵称')} aria-label=${t('Sender name', '发送者昵称')}
            onInput=${event => setSenderName(event.currentTarget.value)} />
        </label>` : null}
      </div>
      <div class="local-chat-composer-submit">
        <span class="local-chat-hint">${t('5 MB each · Ctrl/⌘ + Enter', '每张 5 MB · Ctrl/⌘ + Enter')}</span>
        <button type="submit" class="primary tiny local-chat-send-btn" disabled=${disabled || (!text.trim() && !images.length)}>
          ${sending ? t('Sending…', '发送中…') : t('Send message', '发送消息')}
        </button>
      </div>
    </div>
  </form>`;
}

function LocalChatMedia({ item, instanceId, onPreview }) {
  const media = Array.isArray(item.media) ? item.media : item.mediaRef ? [{ ref: item.mediaRef }] : [];
  if (!media.length) return null;
  const route = `/api/apps/${encodeURIComponent(instanceId)}/local-chat/media/`;
  const prefix = `local-upload:${instanceId}:`;
  return html`<div class="local-chat-media">
    ${media.map(({ ref, filename }, index) => {
      if (typeof ref !== 'string') return null;
      if (/^voice:[a-f0-9-]{36}$/i.test(ref)) {
        return html`<audio key=${index} controls preload="none" src=${route + encodeURIComponent(ref)}></audio>`;
      }
      // Construct same-origin previews from canonical refs only. Never embed a caller-supplied URI or local path.
      const drawing = /^drawing:[a-f0-9-]{36}$/i.test(ref);
      const token = ref.startsWith(prefix) ? ref.slice(prefix.length) : '';
      const url = drawing ? `/api/gallery/${encodeURIComponent(ref)}/image`
        : /^[a-f0-9-]{36}\.(png|jpe?g|gif|webp)$/i.test(token) ? route + token : '';
      if (!url) return null;
      const label = filename || (drawing ? t('Drawing', '画作') : t('Chat image', '聊天图片'));
      return html`<button key=${index} class="local-chat-image" type="button" aria-label=${t(`Enlarge ${label}`, `放大查看 ${label}`)}
        onClick=${() => onPreview({ url, label })}>
        <img src=${drawing ? `${url}?thumbnail=true` : url} alt=${label} loading="lazy" />
      </button>`;
    })}
  </div>`;
}

function ThoughtXray({ live, overview, onMemory, inspecting }) {
  const items = live?.connected ? live.items : undefined;
  const cards = useMemo(() => thoughtXrayRuns(items), [items]);
  const names = new Map();
  for (const item of items ?? []) if (item.source && item.sourceName) names.set(item.source, item.sourceName);
  const chat = distinctNames(cards.flatMap(card => card.conversations.map(ref => [ref, names.get(ref)])));
  const embeddingDisabled = overview?.config?.embedding?.enabled === false
    || overview?.embedding?.enabled === false;
  const results = {
    acted: ['ok', t('Thought completed with action', '本轮已采取行动')],
    silent: ['', t('Chose silence', '主动保持沉默')],
    preempted: ['warn', t('Preempted by a new message', '被新消息打断重想')],
    error: ['bad', t('Execution error', '执行出错')],
    interrupted: ['warn', t('Interrupted', '已中断')],
    unknown: ['warn', t('Outcome unconfirmed', '结果待确认')],
  };
  const labels = { habits: t('Habit', '习惯'), practices: t('Practice', '惯例'), impressions: t('Impression', '印象') };
  const openMemory = memory => html`<button type="button" class="link" onClick=${() => onMemory(memory.id)}>${memory.title || t('View related memory', '查看关联记忆')}</button>`;
  return html`<aside class="thought-xray" id="thought-xray" aria-label=${t('Thought X-Ray', '思考透视窗')}>
    <header class="thought-xray-head">
      <div class="thought-xray-title"><${Icon} name="pulse" /><strong>${t('Thought X-Ray', '思考透视窗')}</strong></div>
      <p class="thought-xray-count muted small">${t('Last 5 thoughts', '最近 5 轮思考')}</p>
    </header>
    <div class="thought-xray-body">
      ${live?.connected ? html`<${ContextBudgetStrip} live=${live} />` : null}
      ${!cards.length ? html`<p class="thought-xray-empty small" role="status">${live?.connected
        ? t('No thought details yet.', '暂无思考记录。')
        : t('Connection lost. Thought X-Ray will refresh after reconnecting.', '连接已断开，思考透视窗将在重连后刷新。')}</p>` : null}
      ${cards.map(card => {
        const [tone, label] = results[card.outcome] ?? ['info', t('Thinking…', '正在思考…')];
        return html`<article class="thought-xray-card" data-outcome=${card.outcome ?? 'prepared'} key=${card.runId}>
          <div class="row between wrap">
            <${Badge} kind=${tone}>${label}<//>
            <time class="mono muted small">${time(card.at)}</time>
          </div>
          ${card.outcome === 'unknown' ? html`<a class="small" href="#/workbench/health">${t('Check action receipts →', '前往健康诊断核查回执 →')}</a>` : null}
          ${card.conversations.length ? html`<div class="muted small">${card.conversations.map(ref => chat(ref, names.get(ref))).join(' / ')}</div>` : null}
          <section class="thought-xray-recall">
            <h4>${t('Spontaneous recall', '自动唤醒的记忆')}</h4>
            ${card.recalled.length ? card.recalled.map(memory => html`<div key=${memory.id}>
              <div class="row between wrap">
                ${openMemory(memory)}
                ${memory.similarity != null ? html`<span class="mono muted small" title=${t('Similarity', '相似度')}>${Math.round(memory.similarity * 100)}%</span>` : null}
              </div>
              ${memory.matchedLine ? html`<p class="muted small">${memory.matchedLine}</p>` : null}
            </div>`) : embeddingDisabled ? html`<div class="thought-xray-hint small muted">
              <span>${t(
                'Semantic search is disabled. Enable embeddings to see spontaneous memory recall for each thought.',
                '未启用向量检索，启用后可在此查看每轮自动唤醒的记忆。',
              )}</span>
              <a href="#/models/embedding">${t('Configure →', '前往配置 →')}</a>
            </div>` : html`<span class="muted small">${t('No recall shown', '暂无召回记录')}</span>`}
          </section>
          <section>
            <h4>${t('Active development', '在场生效的自我成长')}</h4>
            <div class="row wrap">
              ${card.growth.map(entry => html`<span class="thought-xray-chip" key=${entry.id}>${labels[entry.kind]} · ${entry.title}</span>`)}
              ${card.pursuits.map(entry => html`<span class="thought-xray-chip" key=${entry.id}>${t('Pursuit', '追求')} · ${entry.title}</span>`)}
              ${!card.growth.length && !card.pursuits.length ? html`<span class="muted small">${t('None shown', '暂无生效条目')}</span>` : null}
            </div>
            ${card.impressionIndexCount ? html`<span class="muted small">${t(`${card.impressionIndexCount} indexed impressions`, `另有 ${card.impressionIndexCount} 条印象索引`)}</span>` : null}
          </section>
          <section>
            <h4>${t('Tools invoked', '本轮发起的调用')}</h4>
            <div class="row wrap">
              ${card.actionKinds.length ? card.actionKinds.map(name => html`<span class="thought-xray-chip" key=${name}>${actionLabel(name, overview?.instanceMeta)}</span>`)
                : html`<span class="muted small">${card.outcome ? t('No tools used', '未调用工具') : t('Waiting for the result…', '等待本轮结果…')}</span>`}
            </div>
            ${card.memoriesWritten.length ? html`<h4>${t('New memories', '新写入的记忆')}</h4>` : null}
            ${card.memoriesWritten.map(memory => html`<div class="row" key=${memory.id}><${Icon} name="memory" />${openMemory(memory)}</div>`)}
            ${card.outcome && !card.memoriesWritten.length ? html`<span class="muted small">${t('No new memories', '未写入新记忆')}</span>` : null}
          </section>
          <${TechnicalDetails} key=${inspecting} fields=${[
            ...numberedFields(t('Tool', '工具名'), card.actionKinds),
            ...numberedFields(t('Conversation', '会话标识'), card.conversations),
            [t('Thought ID', '思考编号'), card.runId],
            ...numberedFields(t('Event ID', '事件编号'), card.observationEventIds),
          ]} />
          ${card.outcome ? html`<footer class="small mono muted">${t(`${card.requestCount} model request${card.requestCount === 1 ? '' : 's'}`, `${card.requestCount} 次模型请求`)} · ${card.durationMs} ms</footer>` : null}
        </article>`;
      })}
    </div>
  </aside>`;
}

/** Read-only Workspace file viewer modal (`GET /api/apps/:instanceId/read?path=...`). */
function WorkspaceFileModal({ instanceId, file, overview, onClose }) {
  const [content, setContent] = useState('');
  const [meta, setMeta] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const seqRef = useRef(0);
  const abortRef = useRef(null);
  const loadingMoreRef = useRef(false);
  const proseRef = useRef(null);

  const loadChunk = async (offset = null) => {
    const isAppend = typeof offset === 'number' && offset > 0;
    if (isAppend && loadingMoreRef.current) return;
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (isAppend) { loadingMoreRef.current = true; setLoadingMore(true); }
    else { loadingMoreRef.current = false; setLoading(true); setError(null); }
    try {
      const params = new URLSearchParams({ path: file.path });
      if (isAppend) params.set('offset', String(offset));
      const res = await api(`/api/apps/${encodeURIComponent(instanceId)}/read?${params.toString()}`, { signal: controller.signal });
      if (seqRef.current !== seq) return;
      const doc = res?.data ?? {};
      const chunk = typeof doc.content === 'string' ? doc.content : '';
      setContent(prev => (isAppend ? prev + chunk : chunk));
      setMeta({
        path: doc.path ?? file.path,
        title: doc.title ?? file.title ?? file.path,
        bytes: doc.bytes,
        updatedAt: doc.updatedAt,
        totalChars: doc.totalChars,
        truncated: Boolean(doc.truncated),
        nextOffset: typeof doc.nextOffset === 'number' ? doc.nextOffset : null,
      });
      setError(null);
    } catch (err) {
      if (seqRef.current !== seq || controller.signal.aborted) return;
      setError(err);
    } finally {
      if (seqRef.current === seq) {
        loadingMoreRef.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    setContent('');
    setMeta(null);
    if (overview?.daemon?.running === false) {
      setLoading(false);
      setError(Object.assign(
        new Error(t(
          'The daemon is offline. Start it to read workspace files.',
          '请启动常驻进程后阅读工作区文件。',
        )),
        { status: 503 },
      ));
      return () => { abortRef.current?.abort(); };
    }
    void loadChunk(null);
    return () => {
      seqRef.current++;
      abortRef.current?.abort();
    };
  }, [instanceId, file.path, overview?.daemon?.running]);

  const isMarkdown = (meta?.path ?? file.path).toLowerCase().endsWith('.md');
  const displayTitle = meta?.title || file.title || file.path;
  const isOffline = error?.status === 503 || overview?.daemon?.running === false;

  useEffect(() => {
    const el = proseRef.current;
    if (!el || !isMarkdown) return;
    const handleProseClick = event => {
      const anchor = event.target?.closest?.('a[href]');
      if (!anchor) return;
      const ext = safeExternalUrl(anchor.getAttribute('href'));
      if (ext) {
        event.preventDefault();
        openExternalUrl(ext);
      }
    };
    el.addEventListener('click', handleProseClick);
    return () => el.removeEventListener('click', handleProseClick);
  }, [isMarkdown, loading, Boolean(error), content]);

  return html`<${Modal} wide class="workspace-reader-modal"
    title=${displayTitle}
    onClose=${onClose}
    footer=${html`
      <span class="muted small mono spacer">${meta?.path ?? file.path}</span>
      ${meta?.truncated && meta.nextOffset !== null ? html`
        <button type="button" class="ghost" disabled=${loadingMore} onClick=${event => { event.stopPropagation(); loadChunk(meta.nextOffset); }}>
          ${loadingMore ? t('Loading…', '加载中…') : t('Load more', '加载更多')}
        </button>
      ` : null}
      <button type="button" class="primary" onClick=${onClose}>${t('Close', '关闭')}</button>
    `}>
    <div class="row wrap small workspace-reader-meta">
      <span class="os-chip mono">${meta?.path ?? file.path}</span>
      ${meta?.bytes != null ? html`<${Badge}>${formatBytes(meta.bytes)}<//>` : null}
      ${meta?.totalChars != null ? html`<${Badge} kind="info">${t(`${content.length} / ${meta.totalChars} chars`, `已显示 ${content.length} / ${meta.totalChars} 字`)}<//>` : null}
      ${meta?.updatedAt ? html`<span class="muted mono">${t('Updated ', '更新于 ')}${formatViewTimestamp(meta.updatedAt)}</span>` : null}
    </div>
    ${error ? html`<div class=${`note ${isOffline ? 'warn' : 'error'}`} role="alert">
      <div class="row between wrap" style="gap:8px">
        <span>${isOffline
          ? t('The daemon is offline. Start it to read workspace files.', '请启动常驻进程后阅读工作区文件。')
          : error.message}</span>
        <button type="button" class="ghost tiny" onClick=${() => loadChunk(null)}>${t('Retry', '重试')}</button>
      </div>
    </div>` : null}
    ${loading ? html`<${Loading} state=${{ loading: true }} />` : !error ? html`
      <div ref=${proseRef} class="workspace-reader-body">
        ${content
          ? (isMarkdown
            ? html`<${Markdown} text=${content} />`
            : html`<pre class="workspace-plain-content mono"><code>${content}</code></pre>`)
          : html`<p class="muted small">${t('This file is empty.', '该文件当前为空。')}</p>`}
      </div>
      ${meta?.truncated && meta.nextOffset !== null ? html`
        <div class="row between wrap workspace-reader-more">
          <span class="small muted">${t(`Showing first ${content.length} of ${meta.totalChars} characters.`, `当前已显示前 ${content.length} / ${meta.totalChars} 字符。`)}</span>
          <button type="button" class="ghost tiny" disabled=${loadingMore} onClick=${event => { event.stopPropagation(); loadChunk(meta.nextOffset); }}>
            ${loadingMore ? t('Loading…', '加载中…') : t('Load more', '加载更多')}
          </button>
        </div>
      ` : null}
    ` : null}
  <//>`;
}

/** Declarative App View modal (`GET /api/apps/:instanceId/view/:viewId`) + Local Chat composer. */
export function buildLocalChatInstance(onboarding) {
  const primary = onboarding?.localChatInstalled
    ? (onboarding.localChatInstances?.find(inst => inst.enabled) ?? null)
    : null;
  if (!primary) return null;
  return {
    instanceId: primary.instanceId,
    appId: 'local-chat',
    name: t('Local Chat', '本地对话'),
    category: 'chat',
    enabled: primary.enabled,
    accountId: primary.accountId,
    account: primary.accountId ? { platform: 'local', accountId: primary.accountId } : null,
    settings: {
      defaultRoom: primary.defaultRoom || 'main',
      defaultSenderName: primary.defaultSenderName || '',
    },
    views: onboarding?.localChatViews?.length
      ? onboarding.localChatViews
      : [{ id: 'messages', title: 'Messages', titleZh: '对话记录', layout: 'list' }],
  };
}

export function AppViewModal(props) {
  const { revision, live } = useCurrentLive(props.overview, props.live);
  return html`<${AppView} key=${props.instance.instanceId} ...${props} live=${live} revision=${revision} />`;
}

function AppView({ instance, onClose, live, overview, refresh, onReloaded, revision }) {
  const views = instance.views ?? [];
  const isLocalChat = instance.appId === 'local-chat';
  const isWorkspace = instance.appId === 'workspace';
  const disconnected = isLocalChat && live?.connected === false;
  const defaultRoom = typeof instance.settings?.defaultRoom === 'string' && instance.settings.defaultRoom.trim()
    ? instance.settings.defaultRoom.trim()
    : 'main';
  const secondaryRoom = defaultRoom === 'lounge' ? 'study' : 'lounge';
  const accountId = instance.account?.accountId ?? instance.accountId ?? 'default';

  const [activeViewId, setActiveViewId] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [roomInput, setRoomInput] = useState(defaultRoom);
  const [appliedRoom, setAppliedRoom] = useState(isLocalChat ? defaultRoom : '');
  const [groupRooms, setGroupRooms] = useState([]);
  const [xrayOpen, setXrayOpen] = useState(() => isLocalChat && Boolean(globalThis.matchMedia?.('(min-width: 1000px)').matches));
  const [preview, setPreview] = useState(null);
  const [readingFile, setReadingFile] = useState(null);
  const [memoryId, setMemoryId] = useState('');
  const [submitting, setSending] = useState(false);
  const [reading, setReading] = useState(false);
  const sending = submitting || reading;
  const drafts = useRef(new Map()).current;
  const [dirty, setDirty] = useState(false);
  const warning = submitting
    ? t('Delivery is still unconfirmed. Closing discards the drafts. Check the conversation before resending.',
      '发送结果尚未确认。关闭会放弃草稿，请先查看对话记录再决定是否重发。')
    : t('Close Local Chat and discard all unsent drafts?', '关闭本地对话会放弃各房间未发送的草稿，确定关闭？');
  useUnsavedChanges(dirty || sending, warning);
  const closeView = async () => {
    if ((sending || drafts.size) && !await confirmAction(warning, t('Discard and close', '放弃并关闭'), true)) return;
    onClose?.();
  };
  const [sendError, setSendError] = useState('');
  const [lastSentByRoom, setLastSentByRoom] = useState({});
  const [resuming, setResuming] = useState(false);
  const [reloadingInstance, setReloadingInstance] = useState(false);
  const [showFilter, setShowFilter] = useState(false);
  const chatStreamRef = useRef(null);

  const activeView = views.find(v => v.id === activeViewId) ?? views[0];

  // Hide private state on the first render, before effects clear it. Keep the
  // selected room and its composer mounted throughout the replacement read.
  const detailRevision = useRef(revision);
  const invalidated = disconnected || detailRevision.current !== revision;
  useEffect(() => {
    if (!invalidated) return;
    detailRevision.current = revision;
    setMemoryId('');
    setPreview(null);
    setReadingFile(null);
    setLastSentByRoom({});
    setSendError('');
  }, [disconnected, revision]);
  const viewState = useAsync(async signal => {
    if (!activeView || disconnected) return null;
    const params = new URLSearchParams({ limit: '50' });
    if (appliedQuery.trim()) params.set('query', appliedQuery.trim());
    if (isLocalChat && appliedRoom.trim()) params.set('roomId', appliedRoom.trim());
    const response = await api(`/api/apps/${encodeURIComponent(instance.instanceId)}/view/${encodeURIComponent(activeView.id)}?${params.toString()}`, { signal });
    return { revision, viewId: activeView.id, query: appliedQuery, data: response.data };
  }, [instance.instanceId, activeView?.id, appliedQuery, appliedRoom, isLocalChat, disconnected, revision]);

  // useAsync keeps the last result while loading. Never display an earlier revision.
  const payload = !invalidated && viewState.data?.revision === revision
    && (isLocalChat || (viewState.data.viewId === activeView?.id && viewState.data.query === appliedQuery))
    ? viewState.data.data : undefined;
  const currentRoom = !isLocalChat || !payload?.roomId || payload.roomId === appliedRoom;
  const items = currentRoom && Array.isArray(payload?.items) ? payload.items : [];
  const displayItems = useMemo(() => (isLocalChat ? [...items].reverse() : items), [isLocalChat, items]);
  const latestItemId = items[0]?.id ?? '';
  useEffect(() => {
    if (!isLocalChat || !chatStreamRef.current) return;
    chatStreamRef.current.scrollTop = chatStreamRef.current.scrollHeight;
  }, [isLocalChat, appliedRoom, items.length, latestItemId]);
  const total = typeof payload?.total === 'number' ? payload.total : items.length;
  const totalBytes = typeof payload?.totalBytes === 'number' ? payload.totalBytes : null;
  const rooms = isLocalChat && Array.isArray(payload?.rooms) ? payload.rooms.filter(r => typeof r === 'string' && r) : [];
  const roomDetails = Array.isArray(payload?.roomDetails) ? payload.roomDetails : [];
  const roomOptions = isLocalChat
    ? [...new Set([defaultRoom, secondaryRoom, ...rooms, ...roomDetails.map(r => r.roomId), ...groupRooms, ...(appliedRoom && appliedRoom !== '*' ? [appliedRoom] : [])])]
    : [];
  const isGroupRoom = room => {
    const known = roomDetails.find(r => r.roomId === room)?.roomType ?? items.find(item => item.roomId === room)?.roomType;
    return known ? known === 'group' : groupRooms.includes(room);
  };
  const group = isGroupRoom(appliedRoom);

  // Auto-refresh Local Chat messages when the live SSE stream receives a local-chat event or a run settles.
  const liveSignature = useMemo(() => {
    if (!isLocalChat || !live?.connected) return null;
    const prefix = `local:${accountId}:`;
    const parts = [];
    for (const item of live.items ?? []) {
      if (!item) continue;
      if (typeof item.source === 'string' && item.source.startsWith(prefix)) {
        parts.push(`${item.id}:${item.state ?? ''}:${item.at ?? 0}`);
      } else if (item.type === 'run' && item.state && item.state !== 'running') {
        parts.push(`${item.id}:${item.state}:${item.actionCount ?? ''}`);
      }
    }
    const lastRun = live.status?.lastRun;
    if (lastRun?.id) parts.push(`lr:${lastRun.id}:${lastRun.state ?? ''}:${lastRun.actionCount ?? ''}`);
    return parts.slice(-12).join('|');
  }, [isLocalChat, live, accountId]);

  const prevSignatureRef = useRef(null);
  useEffect(() => {
    if (liveSignature === null || prevSignatureRef.current === null) {
      prevSignatureRef.current = liveSignature;
      return;
    }
    if (liveSignature === prevSignatureRef.current) return;
    prevSignatureRef.current = liveSignature;
    const timer = setTimeout(() => { viewState.reload(); }, 250);
    return () => clearTimeout(timer);
  }, [liveSignature, viewState.reload]);

  // Once a receipt is visible, it must stay acknowledged even after history is filtered or evicted.
  useEffect(() => {
    const seen = Object.values(lastSentByRoom).filter(sent => hasChatReceipt(sent, live?.items, items));
    if (!seen.length) return;
    setLastSentByRoom(prev => {
      const next = { ...prev };
      for (const sent of seen) if (next[sent.roomId] === sent) delete next[sent.roomId];
      return next;
    });
  }, [lastSentByRoom, live?.items, items]);

  const replyStatus = isLocalChat && (overview?.daemon || live || sendError)
    ? computeRoomReplyStatus({
      overview,
      live,
      instance,
      roomId: appliedRoom,
      roomType: group ? 'group' : 'private',
      viewItems: items,
      lastSent: invalidated ? undefined : lastSentByRoom[appliedRoom],
      sendError: invalidated ? '' : sendError,
    })
    : null;

  const viewTitle = activeView ? t(activeView.title, activeView.titleZh ?? activeView.title) : t('App view', '应用视图');
  const viewDescription = activeView ? t(activeView.description ?? '', activeView.descriptionZh ?? activeView.description ?? '') : '';

  const selectRoom = nextRoom => {
    if (sending) return;
    setRoomInput(nextRoom);
    setAppliedRoom(nextRoom);
    if (sendError) setSendError('');
  };

  const addGroup = () => {
    if (sending) return;
    let room = 'cafe_group';
    let suffix = 2;
    if (roomOptions.includes(room)) room = 'dev_group';
    while (roomOptions.includes(room)) room = 'cafe_group_' + suffix++;
    setGroupRooms([...groupRooms, room]);
    selectRoom(room);
  };

  const applyFilter = event => {
    event?.preventDefault();
    if (sending) return;
    setAppliedQuery(queryInput.trim());
    if (isLocalChat) selectRoom(roomInput.trim() || defaultRoom);
  };

  const handleResume = async () => {
    setResuming(true);
    try {
      await api('/api/control', { method: 'POST', body: { args: ['resume'] } });
      toast(t('Thinking resumed.', '已恢复思考。'), 'ok');
      refresh?.();
    } catch (err) {
      failed(err);
    } finally {
      setResuming(false);
    }
  };

  const handleHotReloadInstance = async () => {
    setReloadingInstance(true);
    try {
      const result = await api('/api/apps/reload', { method: 'POST', body: { target: instance.instanceId } });
      notifyAppReload(result);
      if (result.status === 'done') await viewState.reload();
      onReloaded?.();
      refresh?.();
    } catch (err) {
      failed(err);
    } finally {
      setReloadingInstance(false);
    }
  };

  const messageSent = async result => {
    if (detailRevision.current !== revision) return;
    if (result?.messageId) setLastSentByRoom(prev => ({
      ...prev, [appliedRoom]: { ...result, roomId: appliedRoom },
    }));
    if (appliedQuery) { setQueryInput(''); setAppliedQuery(''); }
    else await viewState.reload();
  };

  const renderItem = item => {
    const href = safeExternalUrl(item.url);
    const audioSrc = appViewAudioUrl(instance.instanceId, activeView, item);
    const stamp = formatViewTimestamp(item.createdAt ?? item.updatedAt);
    const layout = activeView?.layout ?? 'list';
    const title = item.title && item.title !== item.mediaRef ? item.title
      : layout === 'audio' ? t('Voice clip', '语音片段') : t('Untitled', '未命名条目');
    const mediaDetails = !isLocalChat && !isWorkspace && (item.mediaRef || !item.title)
      ? html`<${TechnicalDetails} key=${item.mediaRef ?? item.id} fields=${[
        [t('Media reference', '媒体标识'), item.mediaRef],
        [t('Item ID', '条目编号'), item.id !== item.mediaRef && item.id],
      ]} />` : null;

    if (layout === 'audio') {
      return html`<article key=${item.id} class="app-view-item app-view-audio-item">
        <div class="row between wrap" style="gap:8px">
          <div class="row" style="gap:8px;min-width:0;flex:1">
            <span class="app-view-audio-icon" aria-hidden="true"><${Icon} name="play" /></span>
            <strong class="app-view-item-title">${title}</strong>
          </div>
          ${stamp ? html`<span class="muted small mono nowrap">${stamp}</span>` : null}
        </div>
        ${item.subtitle ? html`<div class="small muted">${item.subtitle}</div>` : null}
        <div class="row wrap small" style="gap:6px">
          ${item.meta ? html`<${Badge}>${item.meta}<//>` : null}
        </div>
        ${audioSrc ? html`<audio class="app-view-audio-player" controls preload="none" src=${audioSrc}></audio>` : null}
        ${mediaDetails}
      </article>`;
    }

    if (layout === 'cards' || layout === 'grid') {
      return html`<article key=${item.id} class=${`app-view-item app-view-${layout}-item`}>
        <div class="row between wrap" style="gap:6px;align-items:flex-start">
          <strong class="app-view-item-title">${title}</strong>
          ${href ? html`<button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); openExternalUrl(href); }}>${t('Open ↗', '打开 ↗')}</button>` : null}
        </div>
        ${item.subtitle ? html`<div class="small muted app-view-item-sub">${item.subtitle}</div>` : null}
        <div class="row between wrap small muted app-view-item-foot">
          <span>${item.meta || ''}</span>
          ${stamp ? html`<span class="mono nowrap">${stamp}</span>` : null}
        </div>
        ${mediaDetails}
      </article>`;
    }

    const isOutgoing = isLocalChat && (item.direction === 'outgoing' || /^outgoing\b/.test(item.meta ?? ''));
    const displaySubtitle = isOutgoing && item.subtitle === 'Digital Life' && overview?.identityName
      ? overview.identityName
      : item.subtitle;
    const workspacePath = isWorkspace ? (item.id || item.subtitle || '') : '';
    const openWorkspaceFile = () => {
      if (workspacePath) setReadingFile({ path: workspacePath, title: item.title || workspacePath });
    };

    return html`<article key=${item.id}
      class=${`app-view-item app-view-list-item${isLocalChat ? (isOutgoing ? ' is-outgoing' : ' is-incoming') : ''}${workspacePath ? ' is-readable' : ''}`}
      onClick=${workspacePath ? openWorkspaceFile : undefined}>
      <div class="row between wrap" style="gap:8px;align-items:flex-start">
        <div style="min-width:0;flex:1">
          <div class="row wrap" style="gap:6px">
            ${isLocalChat && item.media?.length && !item.text && item.text !== undefined ? null : workspacePath
              ? html`<button type="button" class="link app-view-item-title app-view-file-link" onClick=${event => { event.stopPropagation(); openWorkspaceFile(); }}>${item.title || workspacePath}</button>`
              : html`<strong class="app-view-item-title">${isLocalChat ? item.text || item.title || item.id : title}</strong>`}
          </div>
          ${displaySubtitle ? html`<div class=${`small muted app-view-item-sub${workspacePath ? ' mono' : ''}`}>${displaySubtitle}</div>` : null}
        </div>
        <div class="row wrap" style="gap:6px;flex:none">
          ${stamp ? html`<span class="muted small mono nowrap">${stamp}</span>` : null}
          ${workspacePath ? html`<button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); openWorkspaceFile(); }}><${Icon} name="diary" />${t('Read', '阅读')}</button>` : null}
          ${href ? html`<button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); openExternalUrl(href); }}>${t('Open ↗', '打开 ↗')}</button>` : null}
        </div>
      </div>
      ${mediaDetails}
      ${isLocalChat ? html`<${LocalChatMedia} item=${item} instanceId=${instance.instanceId} onPreview=${setPreview} />` : null}
      ${isLocalChat && item.roomId ? html`<div class="small muted app-view-item-meta">
        ${item.roomType === 'group' ? t('Group', '群聊') : t('Private', '私聊')} · ${item.roomId}
        ${item.roomType === 'group' && item.addressed ? html`<${Badge} kind="info">${t('@Mention', '@TA（点名）')}<//>` : null}
      </div>` : item.meta ? html`<div class="small muted mono app-view-item-meta">${item.meta}</div>` : null}
    </article>`;
  };

  const showInlineGuide = isLocalChat && !items.length && !appliedQuery && !(!payload && (viewState.loading || viewState.error));
  const roomStrip = useRef(null);
  useEffect(() => {
    const strip = roomStrip.current;
    if (!strip) return;
    const reveal = () => strip.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(reveal);
    resize.observe(strip);
    return () => resize.disconnect();
  }, [appliedRoom]);
  const localChatGuide = variant => html`<details class=${`local-chat-guide ${variant}`}>
    <summary><span class="full-label">${t('Try four ways to chat', '四步体验本地对话')}</span><span class="short-label">${t('Guide', '指南')}</span></summary>
    <ol class="small">
      <li><button type="button" class="link" onClick=${() => selectRoom(defaultRoom)}>${t(`Share a photo and a favorite drink in ${defaultRoom}.`, `在「${defaultRoom}」私聊发图，聊聊喜欢的饮品。`)}</button></li>
      <li><button type="button" class="link" onClick=${() => selectRoom(secondaryRoom)}>${t(`Ask about your preference in ${secondaryRoom} to explore shared memory.`, `切到「${secondaryRoom}」追问刚才的偏好，体验跨房间记忆。`)}</button></li>
      <li><button type="button" class="link" onClick=${() => {
        const room = roomOptions.find(isGroupRoom);
        if (room) selectRoom(room); else addGroup();
      }}>${t('Try a group chat. Mentions get priority. Your digital life decides whether to reply.', '试试模拟群聊。@TA 的消息优先处理，是否回复由 TA 决定。')}</button></li>
      <li><button type="button" class="link" onClick=${() => setXrayOpen(true)}>${t('Open Thought X-Ray to inspect recall and actions.', '打开思考透视窗，查看唤醒的记忆和本轮行动。')}</button></li>
    </ol>
  </details>`;

  const filterForm = html`<form class="row wrap app-view-toolbar" hidden=${isLocalChat && !showFilter && !appliedQuery} onSubmit=${applyFilter}>
    <div class="search-field" style="flex:1;min-width:180px">
      <${Icon} name="search" />
      <input type="search" value=${queryInput}
        placeholder=${t('Search items…', '搜索条目…')}
        onInput=${event => setQueryInput(event.currentTarget.value)} />
    </div>
    ${isLocalChat ? html`<input type="text" class="mono app-view-room-input" value=${roomInput}
      placeholder=${t('Room ID or *', '房间 ID 或 *')} aria-label=${t('Room ID', '房间 ID')}
      onInput=${event => setRoomInput(event.currentTarget.value)} />` : null}
    <button type="submit" class="ghost tiny" disabled=${sending}>${t('Filter', '筛选')}</button>
    ${appliedQuery ? html`<button type="button" class="ghost tiny" onClick=${() => { setQueryInput(''); setAppliedQuery(''); }}>${t('Clear', '清除')}</button>` : null}
    <div class="row wrap small muted" style="gap:6px">
      <${Badge} kind="info">${t(`${total} ${total === 1 ? 'item' : 'items'}`, `共 ${total} 条`)}<//>
      ${totalBytes !== null ? html`<${Badge}>${formatBytes(totalBytes)}<//>` : null}
    </div>
  </form>`;

  // The composer announces its error next to the draft. Avoid repeating it
  // as a room status, or suggesting another send while delivery is uncertain.
  const composerShowsError = sendError && appliedRoom !== '*' && !invalidated;
  const emptyStateNode = html`<${EmptyState} compact icon=${html`<${Icon} name=${categoryIcon(instance.category)} />`}
    title=${disconnected ? t('Chat history will refresh on reconnect', '重连后会刷新对话记录')
      : appliedQuery ? t('No matching items', '没有匹配的条目')
      : isLocalChat ? t('No messages yet', '暂无消息') : t('No items recorded yet', '暂无内容记录')}
    description=${disconnected || composerShowsError ? null : appliedQuery
      ? t('Try another search term or clear the filter.', '尝试其他关键词或清除筛选条件。')
      : isLocalChat && appliedRoom === '*' ? t('Select a room to send a message.', '请选择一个房间发送消息。') : null} />`;

  const reloadErrorCard = html`<div class="card error-card">
    <div class="row between wrap" style="gap:8px">
      <p class="error" style="margin:0">${viewState.error?.message}</p>
      <div class="row" style="gap:6px">
        <button type="button" class="primary tiny" disabled=${reloadingInstance} onClick=${handleHotReloadInstance}>
          <${Icon} name="refresh" />${reloadingInstance ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载生效')}
        </button>
        <button type="button" class="ghost tiny" onClick=${viewState.reload}>${t('Retry', '重试')}</button>
      </div>
    </div>
  </div>`;

  const localChatContent = html`
    ${roomOptions.length ? html`<div class="local-chat-rooms">
      <div class="kind-pills" ref=${roomStrip} role="group" aria-label=${t('Local chat rooms', '本地对话房间')}>
        <button type="button" class=${`kind-pill ${appliedRoom === '*' ? 'active' : ''}`}
          disabled=${sending} onClick=${() => selectRoom('*')}>
          ${t('All rooms', '全部房间')}
        </button>
        ${roomOptions.map(r => html`<button key=${r} type="button" class=${`kind-pill mono ${appliedRoom === r ? 'active' : ''}`}
          aria-pressed=${appliedRoom === r} disabled=${sending} onClick=${() => selectRoom(r)}>
          ${r}${isGroupRoom(r) ? html`<span>${t('Group', '群聊')}</span>` : null}
        </button>`)}
      </div>
      <button type="button" class="ghost tiny local-chat-add-group" disabled=${sending} onClick=${addGroup}>
        ${t('+ Group', '+ 模拟群聊')}
      </button>
      ${!showInlineGuide ? localChatGuide('is-menu') : null}
    </div>` : null}

    ${filterForm}

    ${replyStatus && !composerShowsError ? html`<div class="local-chat-status-wrap">
      <div class=${`local-chat-status tone-${replyStatus.tone || 'neutral'}`} role="status" aria-live="polite" data-reply-kind=${replyStatus.kind}>
        <div class="row wrap" style="gap:8px;min-width:0">
          <span class=${`dot ${replyStatus.tone === 'muted' ? '' : replyStatus.tone}`}></span>
          <strong>${replyStatus.label}</strong>
          ${replyStatus.kind === 'unknown' ? html`<a href="#/workbench/health">${t('Check receipts', '核查回执')}</a>` : null}
          ${replyStatus.detail ? html`<span class="small">${replyStatus.detail}</span>` : null}
        </div>
        ${replyStatus.kind === 'paused' && overview?.daemon?.running && live?.connected !== false ? html`
          <button type="button" class="primary tiny" disabled=${resuming} onClick=${handleResume}>
            ${resuming ? t('Resuming…', '恢复中…') : t('Resume thinking', '恢复思考')}
          </button>
        ` : null}
      </div>
    </div>` : null}

    <div class="local-chat-stage">
      ${!payload && viewState.error && viewState.error.status === 409 && overview?.daemon?.running
        ? html`<div class="local-chat-stage-notice">${reloadErrorCard}</div>`
        : !payload && (viewState.loading || viewState.error)
          ? html`<div class="local-chat-stage-notice"><${Loading} state=${viewState} /></div>`
          : !items.length
            ? html`<div class="local-chat-empty-wrap">
                ${emptyStateNode}
                ${showInlineGuide ? localChatGuide('is-inline') : null}
              </div>`
            : html`<div ref=${chatStreamRef} class=${`app-view-container layout-${activeView?.layout ?? 'list'} local-chat-stream`}>
                <div class="local-chat-stream-inner">
                  ${displayItems.map(renderItem)}
                </div>
              </div>`}
    </div>

    ${appliedRoom !== '*' ? html`<div class="local-chat-dock">
      <div class="local-chat-dock-inner">
        <${LocalChatComposer} key=${appliedRoom} roomId=${appliedRoom} group=${group}
          drafts=${drafts} onDirty=${setDirty} reading=${reading} setReading=${setReading}
          instance=${instance} sending=${sending} setSending=${setSending} error=${sendError} setError=${setSendError} onSent=${messageSent} />
      </div>
    </div>` : null}
  `;

  const genericContent = html`
    ${views.length > 1 ? html`<div class="segmented" role="tablist" aria-label=${t('App views', '应用视图')}>
      ${views.map(v => html`<button key=${v.id} type="button" role="tab" aria-selected=${v.id === activeView?.id}
        class=${v.id === activeView?.id ? 'active' : ''}
        onClick=${() => setActiveViewId(v.id)}>
        ${t(v.title, v.titleZh ?? v.title)}
      </button>`)}
    </div>` : null}

    ${viewDescription ? html`<p class="muted small">${viewDescription}</p>` : null}

    ${filterForm}

    ${!payload && (viewState.loading || viewState.error) ? html`<${Loading} state=${viewState} />` : !items.length ? emptyStateNode : html`
      <div class=${`app-view-container layout-${activeView?.layout ?? 'list'}`}>
        ${displayItems.map(renderItem)}
      </div>`}
  `;

  const localChatHeaderActions = isLocalChat ? html`
    <button type="button" class="ghost tiny local-chat-tab-chat" aria-pressed=${!xrayOpen} onClick=${() => setXrayOpen(false)}>
      <${Icon} name="chat" /><span>${t('Chat', '对话')}</span>
    </button>
    <button type="button" class="ghost tiny local-chat-head-btn" aria-pressed=${showFilter || Boolean(appliedQuery)}
      onClick=${() => setShowFilter(!showFilter)} title=${t('Search & filter', '搜索与筛选')} aria-label=${t('Search', '搜索')}>
      <${Icon} name="search" /><span class="local-chat-head-label">${t('Search', '搜索')}</span>
    </button>
    <button type="button" class="ghost tiny local-chat-head-btn" disabled=${viewState.loading}
      onClick=${viewState.reload} title=${t('Refresh', '刷新')} aria-label=${t('Refresh', '刷新')}>
      <${Icon} name="refresh" /><span class="local-chat-head-label">${t('Refresh', '刷新')}</span>
    </button>
    <button type="button" class="ghost tiny local-chat-xray-toggle" aria-expanded=${xrayOpen} aria-controls="thought-xray"
      onClick=${() => setXrayOpen(!xrayOpen)}>
      <${Icon} name="pulse" /><span>${t('Thought X-Ray', '思考透视')}</span>
    </button>
    <span class="local-chat-head-sep" aria-hidden="true"></span>
  ` : null;

  return html`<${Modal} wide class=${isLocalChat ? 'local-chat-modal' : ''}
    title=${isLocalChat ? viewTitle : `${instance.name} (${instance.instanceId}) · ${viewTitle}`}
    ariaLabel=${isLocalChat ? `${viewTitle} · ${instance.instanceId}` : undefined}
    headerBadge=${isLocalChat ? html`<span class="local-chat-instance-badge mono">${instance.instanceId}</span>` : null}
    headerActions=${localChatHeaderActions}
    onClose=${preview ? () => setPreview(null) : readingFile ? () => setReadingFile(null) : memoryId ? () => setMemoryId('') : closeView}
    footer=${isLocalChat ? null : html`
      <span class="spacer"></span>
      <button type="button" class="ghost" disabled=${viewState.loading} onClick=${viewState.reload}>
        <${Icon} name="refresh" />${t('Refresh', '刷新')}
      </button>
      <button type="button" class="primary" onClick=${closeView}>${t('Close', '关闭')}</button>
    `}>
    ${isLocalChat ? html`
      <div class=${`local-chat-layout${xrayOpen ? ' with-xray' : ''}`}>
        <div class="local-chat-room">${localChatContent}</div>
        ${xrayOpen ? html`<${ThoughtXray} key=${revision} live=${live} overview=${overview} onMemory=${setMemoryId} inspecting=${Boolean(memoryId)} />` : null}
      </div>
    ` : genericContent}
  <//>
  ${!invalidated && preview ? html`<${Modal} wide class="feed-lightbox" title=${t('Chat image', '聊天图片')} onClose=${() => setPreview(null)}>
    <img src=${preview.url} alt=${preview.label} />
  <//>` : null}
  ${!invalidated && readingFile ? html`<${WorkspaceFileModal}
    instanceId=${instance.instanceId}
    file=${readingFile}
    overview=${overview}
    onClose=${() => setReadingFile(null)} />` : null}
  ${!invalidated && memoryId ? html`<${MemoryDetailModal} id=${memoryId} onSelectMemory=${setMemoryId} onClose=${() => setMemoryId('')} />` : null}`;
}

function DeleteInstanceModal({ instance, configHash: initialHash, onClose, onDeleted }) {
  const [configHash] = useState(initialHash);
  const [operation, perform] = useOperation();
  const busy = Boolean(operation);
  const [error, setError] = useState('');
  const confirmDelete = () => perform('delete', async () => {
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'DELETE',
        body: { hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Removed ${instance.instanceId}. Restart the daemon to stop the running instance.`, `已移除实例 ${instance.instanceId}，重启常驻进程后停止旧实例。`)
          : t(`Removed ${instance.instanceId}. Hot-reload to retire the running instance.`, `已移除实例 ${instance.instanceId}，可点击热重载立即卸载运行中的实例。`),
        'ok',
      );
      await onDeleted();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });
  return html`<${Modal} busy=${busy} title=${t(`Delete instance "${instance.instanceId}"`, `删除实例「${instance.instanceId}」`)} onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="danger" disabled=${busy} onClick=${confirmDelete}>${busy ? t('Deleting…', '删除中…') : t('Delete instance', '确认删除')}</button>
    `}>
    ${error ? html`<p class="note error">${error}</p>` : null}
    <p>${t(
      `Remove ${instance.name} from config.json? Memories, chat history and instance files are kept.`,
      `从 config.json 移除「${instance.name}」的实例配置？记忆、聊天记录和实例文件都会保留。`,
    )}</p>
    ${instance.reloadMode === 'restart'
      ? html`<p class="note warn">${t('Restart the daemon to apply the removal.', '移除后需重启常驻进程生效。')}</p>`
      : null}
  <//>`;
}

export function AppsPage({ overview, live, refresh, subtab, stale } = {}) {
  const info = useAsync(signal => api('/api/apps', { signal }), [], { retainOnError: true });
  const secrets = useAsync(signal => api('/api/secrets', { signal }));
  const packages = useAsync(signal => api('/api/apps/packages', { signal }));
  const [activeTab, setActiveTab] = useSection('apps', subtab, ['active', 'catalog']);
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [reloadingTarget, setReloadingTarget] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [installingPkg, install] = useOperation();
  const [upgradingPkg, setUpgradingPkg] = useState(null);
  const [uninstallingPkg, setUninstallingPkg] = useState(null);
  const [pkgError, setPkgError] = useState('');
  const [customPkgSource, setCustomPkgSource] = useState('');
  const [lastReloadResult, setLastReloadResult] = useState(null);
  const [editing, setEditing] = useState(null); // { instance, initialError? }
  const [addingAppId, setAddingAppId] = useState(null); // string | '' (open wizard) | null
  const [scan, setScan] = useState(null);
  const [qqSaved, setQqSaved] = useState(null);
  const [permInstance, setPermInstance] = useState(null);
  const [viewingInstance, setViewingInstance] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const openedSubtabRef = useRef('');

  const modalOpen = Boolean(editing || addingAppId !== null || scan || permInstance || viewingInstance || deleting);

  // History can switch Apps subtabs without unmounting this page.
  useLayoutEffect(() => {
    if (scan) {
      setScan(null);
      setAddingAppId(null);
    }
  }, [subtab]);

  useEffect(() => {
    if (!subtab?.startsWith('view:')) {
      if (openedSubtabRef.current) setViewingInstance(null);
      openedSubtabRef.current = '';
      return;
    }
    if (openedSubtabRef.current === subtab) return;
    const targetId = subtab.slice(5);
    if (!info.data) return;
    const list = info.data.instances ?? [];
    const match = list.find(inst => inst.instanceId === targetId && inst.views?.length && !inst.removedFromConfig);
    if (!match) {
      setViewingInstance(null);
      openedSubtabRef.current = subtab;
      toast(t('This app view is no longer available.', '当前应用已无法打开此视图。'), 'warn');
      return;
    }
    const loc = localizeApp(match.appId, match.name, match.description);
    openedSubtabRef.current = subtab;
    setViewingInstance({ ...match, name: loc.name, description: loc.description });
  }, [subtab, info.data]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden && !modalOpen) info.poll();
    }, 4000);
    return () => clearInterval(timer);
  }, [info.poll, modalOpen]);

  const reloadAllData = async () => {
    await Promise.all([info.reload(), secrets.reload(), packages.reload(), refresh?.()]);
  };

  if (!info.data) return html`<${Loading} state=${info} />`;

  const data = info.data;
  const templates = (data.templates ?? []).map(tpl => ({ ...tpl, manifest: localizeManifest(tpl.id, tpl.manifest) }));
  const instances = (data.instances ?? []).map(inst => {
    const loc = localizeApp(inst.appId, inst.name, inst.description);
    return { ...inst, name: loc.name, description: loc.description };
  });
  const diagnostics = data.diagnostics ?? [];
  const templateMap = new Map(templates.map(tpl => [tpl.id, tpl]));
  const takenIds = new Set(instances.filter(inst => inst.configured).map(inst => inst.instanceId));
  const secretEntries = secrets.data?.entries ?? [];
  const secretMap = new Map(secretEntries.map(entry => [entry.name, entry]));
  const paused = (live?.connected ? live.status?.paused : undefined) ?? overview?.status?.paused;
  const scanQq = (instanceId, hash = data.configHash) => setScan({ instanceId, hash, secretRevision: secrets.data?.revision });

  const countsByCategory = Object.fromEntries(CATEGORIES.map(cat => [cat, 0]));
  countsByCategory.all = instances.length;
  for (const inst of instances) {
    if (countsByCategory[inst.category] !== undefined) countsByCategory[inst.category]++;
  }

  const needle = search.trim().toLowerCase();
  const filteredInstances = instances.filter(inst => {
    // Include disabled instances so they can be enabled again.
    if (category !== 'all' && inst.category !== category) return false;
    if (!needle) return true;
    return [
      inst.instanceId,
      inst.appId,
      inst.name,
      inst.description,
      inst.category,
      inst.account?.platform,
      inst.account?.accountId,
      inst.tokenEnv,
      ...(inst.provides ?? []),
      ...(inst.requires ?? []),
    ].some(part => typeof part === 'string' && part.toLowerCase().includes(needle));
  }).sort((a, b) => Number(b.category === 'chat') - Number(a.category === 'chat'));

  const pkgData = packages.data;
  const installedPkgMap = new Map((pkgData?.installed ?? []).map(pkg => [pkg.id, pkg]));
  const availablePkgs = (pkgData?.available ?? []).filter(item => !item.isolatedDependencies);
  const templateIds = new Set(templates.map(tpl => tpl.id));
  // The polled templates form one snapshot for the banner, buttons and confirmation.
  // Combining them with older package flags can re-offer an edited or removed app.
  const updatablePackages = templates
    .filter(tpl => tpl.origin === 'external' && tpl.updateAvailable && tpl.integrityOk === true)
    .map(tpl => ({
      id: tpl.id, name: tpl.manifest.name ?? tpl.id, currentVersion: tpl.manifest.version, bundledVersion: tpl.bundledVersion,
    }));
  const updates = new Map(updatablePackages.map(item => [item.id, item]));
  const integrityIssues = new Set([
    ...templates.filter(tpl => tpl.integrityOk === false).map(tpl => tpl.id),
    ...(pkgData?.installed ?? []).filter(pkg => pkg.integrityOk === false && !updates.has(pkg.id)).map(pkg => pkg.id),
  ]);
  const unifiedCatalog = [
    ...templates.map(tpl => {
      const pkg = installedPkgMap.get(tpl.id);
      const currentVersion = tpl.manifest?.version ?? pkg?.manifest?.version ?? null;
      const bundledVersion = tpl.bundledVersion ?? pkg?.bundledVersion ?? null;
      const updateAvailable = updates.has(tpl.id);
      return {
        kind: 'template',
        id: tpl.id,
        name: tpl.manifest.name ?? tpl.id,
        description: tpl.manifest.description || '',
        category: tpl.category,
        origin: tpl.origin,
        currentVersion,
        bundledVersion,
        updateAvailable,
        tpl,
      };
    }),
    ...availablePkgs
      .filter(pkg => !templateIds.has(pkg.id) && !installedPkgMap.has(pkg.id))
      .map(pkg => {
        const zhMeta = APP_ZH_META[pkg.id];
        return {
          kind: 'package',
          id: pkg.id,
          name: t(pkg.name || pkg.id, zhMeta?.[0] ?? pkg.name ?? pkg.id),
          description: t(pkg.description || '', zhMeta?.[1] ?? pkg.description ?? ''),
          category: pkg.category,
          origin: 'external',
          pkg,
        };
      }),
  ];

  const countsByCatalogCategory = Object.fromEntries(CATEGORIES.map(cat => [cat, 0]));
  countsByCatalogCategory.all = unifiedCatalog.length;
  for (const item of unifiedCatalog) {
    if (countsByCatalogCategory[item.category] !== undefined) countsByCatalogCategory[item.category]++;
  }

  const filteredCatalog = unifiedCatalog.filter(item => {
    if (category !== 'all' && item.category !== category) return false;
    if (!needle) return true;
    return [item.id, item.name, item.description, item.category]
      .some(part => typeof part === 'string' && part.toLowerCase().includes(needle));
  });

  const pendingRestartIds = data.running?.restartRequired ?? [];
  const canHotReload = Boolean(data.daemonRunning && data.running?.ready);
  const reported = data.running?.lastReload;
  const activeReload = !lastReloadResult || reported?.finishedAt > lastReloadResult.finishedAt ? reported : lastReloadResult;
  const credProblems = data.inspected?.credentials?.problems ?? [];
  const credWarnings = data.inspected?.credentials?.warnings ?? [];
  const enabled = instances.filter(inst => inst.enabled && !inst.removedFromConfig).length;
  const disabled = instances.filter(inst => !inst.enabled && !inst.removedFromConfig).length;
  const writePending = Boolean(installingPkg || upgradingPkg || uninstallingPkg || togglingId || reloadingTarget || info.error);

  const installSource = source => install(source.trim(), async () => {
    const target = source.trim();
    if (!target || writePending) return;
    setPkgError('');
    try {
      const res = await api('/api/apps/packages/install', { method: 'POST', body: { source: target } });
      toast(t(`Installed "${res.installed.id}". You can now add an instance.`, `已安装「${res.installed.id}」，现在可添加实例。`), 'ok');
      setCustomPkgSource('');
      await Promise.all([info.reload(), packages.reload(), refresh?.()]);
    } catch (err) {
      failed(err);
    }
  });

  const handleUpgradePackages = async target => {
    if (writePending) return;
    const targets = updatablePackages.filter(pkg => target == null || pkg.id === target)
      .map(({ id, currentVersion, bundledVersion }) => ({ id, currentVersion, bundledVersion }));
    if (!targets.length) return;
    const changes = targets.map(item => `${item.id} (${item.currentVersion} → ${item.bundledVersion})`).join(', ');
    if (!await confirmAction(t(`Update these official apps? ${changes}`, `确认更新以下官方应用？${changes}`), t('Update', '更新'))) return;
    setPkgError('');
    setUpgradingPkg(target ?? 'all');
    try {
      const res = await api('/api/apps/packages/upgrade', { method: 'POST', body: { confirm: true, targets } });
      const upgraded = Array.isArray(res?.upgraded) ? res.upgraded : [];
      const failedList = Array.isArray(res?.failed) ? res.failed : [];
      if (failedList.length > 0) {
        const detail = failedList.map(item => `${item.id}: ${item.error}`).join('; ');
        setPkgError(t(`Some app updates failed: ${detail}`, `部分应用包更新失败：${detail}`));
        toast(t(`Update failed for ${failedList.length} package(s).`, `有 ${failedList.length} 个应用包更新失败。`), 'error');
      } else if (upgraded.length > 0) {
        const names = upgraded.map(item => item.id).join(t(', ', '、'));
        toast(
          t(
            `Updated ${upgraded.length} official app package(s): ${names}. Hot-reload or restart to apply.`,
            `已更新 ${upgraded.length} 个官方应用包：${names}。热重载或重启服务后生效。`,
          ),
          'ok',
        );
      } else {
        toast(t('All official app packages are already up to date.', '所有官方应用包均已是最新版本。'), 'info');
      }
      await Promise.all([info.reload(), packages.reload(), refresh?.()]);
    } catch (err) {
      setPkgError(err.message);
      if (err.status === 409) await reloadAllData();
      failed(err);
    } finally {
      setUpgradingPkg(null);
    }
  };

  const handleUninstallPackage = async (pkgId, pkgName, instanceCount) => {
    if (writePending) return;
    const msg = instanceCount > 0
      ? t(
        `Uninstall external app package "${pkgName}" (${pkgId})? Disable and remove the ${instanceCount} configured instance(s) first. Memories and files in ${data.appsDataDirectory} are kept.`,
        `确定卸载外部应用包「${pkgName}」（${pkgId}）？请先停用并删除引用此包的 ${instanceCount} 个实例。记忆和 ${data.appsDataDirectory} 中的数据会保留。`,
      )
      : t(
        `Uninstall external app package "${pkgName}" (${pkgId})? Package files under ${data.appsDirectory} will be removed, while your data directory (${data.appsDataDirectory}) and memories are preserved.`,
        `确定卸载外部应用包「${pkgName}」（${pkgId}）？将移除 ${data.appsDirectory} 下的应用包文件，数据目录（${data.appsDataDirectory}）与历史记忆将完整保留。`,
      );
    if (!await confirmAction(msg, t('Uninstall package', '卸载应用包'), true)) return;
    setPkgError('');
    setUninstallingPkg(pkgId);
    try {
      await api(`/api/apps/packages/${encodeURIComponent(pkgId)}`, { method: 'DELETE', body: {} });
      toast(
        t(
          `Uninstalled app package "${pkgId}".`,
          `已卸载应用包「${pkgId}」。`,
        ),
        'ok',
      );
      await Promise.all([info.reload(), packages.reload(), refresh?.()]);
    } catch (err) {
      const message = err.status === 409
        ? err.message + t(` Files in ${data.appsDataDirectory} are kept.`, ` ${data.appsDataDirectory} 中的文件会保留。`)
        : err.message;
      setPkgError(message);
      toast(message, 'error');
    } finally {
      setUninstallingPkg(null);
    }
  };

  const handleToggleEnabled = async (inst, nextEnabled) => {
    if (writePending) return;
    setTogglingId(inst.instanceId);
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(inst.instanceId)}`, {
        method: 'PUT', timeout: 30_000,
        body: { enabled: nextEnabled, hash: data.configHash },
      });
      toast(
        nextEnabled
          ? (result.restartRequired
            ? t(`Enabled ${inst.instanceId}. Restart the daemon to start it.`, `已启用 ${inst.instanceId}，重启常驻进程后生效。`)
            : t(`Enabled ${inst.instanceId}. Click Hot-reload to apply now.`, `已启用 ${inst.instanceId}，可点击热重载立即生效。`))
          : (result.restartRequired
            ? t(`Disabled ${inst.instanceId}. Restart the daemon to stop it.`, `已停用 ${inst.instanceId}，重启常驻进程后生效。`)
            : t(`Disabled ${inst.instanceId}. Click Hot-reload to apply now.`, `已停用 ${inst.instanceId}，可点击热重载立即生效。`)),
        'ok',
      );
      await reloadAllData();
    } catch (err) {
      // If enabling failed due to missing required accountId or settings, open the editor immediately with the message.
      if (nextEnabled && err.status === 400) {
        setEditing({ instance: inst, initialEnabled: true, initialError: err.message });
      } else {
        failed(err);
      }
    } finally {
      setTogglingId(null);
    }
  };

  const handleReload = async target => {
    if (writePending) return;
    setReloadingTarget(target);
    try {
      const result = await api('/api/apps/reload', { method: 'POST', body: { target } });
      setLastReloadResult(result);
      notifyAppReload(result);
      await info.reload();
    } catch (err) {
      failed(err);
    } finally {
      setReloadingTarget(null);
    }
  };

  const handleConfigureSingleton = tpl => {
    const existing = instances.find(inst => inst.instanceId === tpl.id);
    if (existing) {
      setEditing({ instance: existing });
      return;
    }
    setEditing({
      instance: {
        instanceId: tpl.id,
        appId: tpl.id,
        origin: tpl.origin,
        name: tpl.manifest.name ?? tpl.id,
        category: tpl.category,
        enabled: true,
        essential: tpl.traits.essential,
        essentialOverride: null,
        accountId: null,
        tokenEnv: tpl.traits.account?.defaultTokenEnv ?? null,
        rawTokenEnv: null,
        tools: { allow: '*', deny: [] },
        rawSettings: structuredClone(tpl.manifest.defaults ?? {}),
        traits: tpl.traits,
        hasCatalog: tpl.hasCatalog,
        reloadMode: tpl.traits.reload,
      },
    });
  };

  const activeCategoryCounts = activeTab === 'active' ? countsByCategory : countsByCatalogCategory;

  return html`
    <${PageHeader}
      title=${t('Apps & accounts', '应用与账号')}
      description=${t(`${enabled} enabled · ${disabled} off`, `已启用 ${enabled} 个，已停用 ${disabled} 个`)}>
      <a class="button ghost" href="#/participation"><${Icon} name="people" />${t('Group participation', '群聊参与')}</a>
      ${data.daemonRunning ? html`<button disabled=${!canHotReload || writePending} onClick=${() => handleReload('all')}>
        <${Icon} name="refresh" />${reloadingTarget === 'all' ? t('Reloading…', '重载中…') : t('Hot-reload all', '全部热重载')}
      </button>` : null}
      <button class="primary" disabled=${writePending} onClick=${() => setAddingAppId('')}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>
    <//>
    ${info.error ? html`<${Loading} state=${info} />` : null}
    ${secrets.error ? html`<${Loading} state=${secrets} />` : null}

    <datalist id="apps-secret-names">${secretEntries.map(entry => html`<option key=${entry.name} value=${entry.name} />`)}</datalist>

    ${data.error ? html`<p class="note error">${t('Configuration error: ', '配置解析错误：')}${data.error} — <a href="#/config">${t('Repair in Configuration ↗', '前往配置页修复 ↗')}</a></p>` : null}
    ${!data.daemonRunning ? html`<p class="note info">${t('Daemon stopped — editing offline.', '服务未运行，当前为离线编辑模式。')}</p>` : null}
    ${pendingRestartIds.length ? html`<div class="note warn row between wrap">
      <span>${t('Restart needed to apply changes for: ', '以下应用的修改需重启生效：')}<strong>${pendingRestartIds.join(', ')}</strong></span>
      <a class="button ghost tiny" href="#/overview">${t('Restart in Overview ↗', '去总览页重启 ↗')}</a>
    </div>` : null}
    ${activeReload && activeReload.status !== 'done' ? html`<p class=${`note ${activeReload.status === 'failed' ? 'error' : activeReload.status === 'restart_required' ? 'warn' : 'ok'}`} role="status">
      <strong>${t('Last reload', '最近热重载')} (${activeReload.target})</strong> · ${activeReload.status}
      ${activeReload.changed?.length ? ` · ${activeReload.changed.join(', ')}` : ''}
      ${activeReload.skippedRestartRequired?.length ? ` · ${t('restart required:', '需重启：')} ${activeReload.skippedRestartRequired.join(', ')}` : ''}
      ${activeReload.reason ? ` · ${activeReload.reason}` : ''}
      ${activeReload.error ? ` · ${activeReload.error}` : ''}
    </p>` : null}
    ${credProblems.map(text => html`<p key=${text} class="note error">${text} <a href="#/models/credentials">${t('Fix credentials ↗', '前往设置凭据 ↗')}</a></p>`)}
    ${diagnostics.map(diag => html`<p key=${`${diag.origin}:${diag.id}`} class="note error"><strong>${t('App discovery issue', '应用发现异常')} (${diag.id}):</strong> ${diag.error}</p>`)}
    ${integrityIssues.size ? html`<p class="note warn app-pkg-integrity" role="status">
      <code>${[...integrityIssues].join(', ')}</code> · ${t('Integrity check failed. Excluded from updates. Check local files.', '完整性校验失败，已排除更新。请核对本地文件。')}
    </p>` : null}
    ${updatablePackages.length ? html`<div class="note info row between wrap app-pkg-update-banner" role="status">
      <span>
        <strong>${t(`${updatablePackages.length} official app update${updatablePackages.length === 1 ? '' : 's'} available`, `检测到 ${updatablePackages.length} 个官方应用可更新`)}</strong>
        ${' · '}
        ${updatablePackages.map(pkg => `${pkg.name} (${pkg.currentVersion ?? '?'} → ${pkg.bundledVersion})`).join(t(', ', '、'))}
      </span>
      <button type="button" class="primary tiny" disabled=${writePending} onClick=${() => handleUpgradePackages()}>
        <${Icon} name="download" />${upgradingPkg === 'all' ? t('Updating…', '更新中…') : t('Update official apps', '更新官方应用')}
      </button>
    </div>` : null}
    ${pkgError ? html`<div class="note error row between wrap" role="alert">
      <span>${pkgError}</span>
      <button type="button" class="ghost tiny" onClick=${() => setPkgError('')}>${t('Dismiss', '关闭')}</button>
    </div>` : null}

    <${Tabs} value=${activeTab} onChange=${next => { setActiveTab(next); setCategory('all'); setPkgError(''); }} tabs=${[
      ['active', t('My apps', '当前应用'), instances.length],
      ['catalog', t('Add Apps', '添加应用'), unifiedCatalog.length],
    ]} />

    <div class="apps-filters">
      <div class="kind-pills" role="group" aria-label=${t('Filter apps by category', '按分类筛选应用')}>
        ${CATEGORIES.filter(cat => activeCategoryCounts[cat] || cat === 'all' || category === cat).map(cat => html`
          <button key=${cat} type="button" aria-pressed=${category === cat} class=${`kind-pill ${category === cat ? 'active' : ''}`}
            onClick=${() => setCategory(cat)}>${categoryLabel(cat)} <span>${activeCategoryCounts[cat] ?? 0}</span>
          </button>`)}
      </div>
      <select class="app-category" aria-label=${t('Category', '应用分类')} value=${category} onChange=${e => setCategory(e.currentTarget.value)}>
        ${CATEGORIES.map(cat => html`<option key=${cat} value=${cat}>${categoryLabel(cat)} (${activeCategoryCounts[cat] ?? 0})</option>`)}
      </select>
      <div class="search-field">
        <${Icon} name="search" />
        <input type="search" aria-label=${t('Search apps', '搜索应用或账号')} placeholder=${t('Search apps…', '搜索应用或账号…')}
          value=${search} onInput=${event => setSearch(event.currentTarget.value)} />
      </div>
    </div>

    ${activeTab === 'active' ? (filteredInstances.length ? html`<div class="apps-grid">
      ${filteredInstances.map(inst => {
        const badge = stateBadge(inst, data.daemonRunning);
        const canDelete = Boolean(inst.configured && (inst.traits?.multiInstance || inst.origin === 'unknown'));
        const canHotReloadCard = canHotReload && inst.reloadMode === 'hot' && !inst.removedFromConfig;
        const missingCred = inst.enabled && !inst.tokenStatus?.set && requiresCredentialToEnable({
          traits: inst.traits, effectiveTokenEnv: inst.tokenEnv, effectiveEssential: inst.essential, policy: templateMap.get(inst.appId)?.tokenPolicy,
        });
        const extHint = externalServiceHint(inst.appId, inst.category);
        const pkgUpdateVer = updates.get(inst.appId)?.bundledVersion;

        return html`<article key=${inst.instanceId} class=${`app-card ${!inst.enabled ? 'is-disabled' : ''} ${inst.error ? 'has-error' : ''}`.trim()}>
          <div class="app-info">
            <${Icon} name=${categoryIcon(inst.category)} />
            <div>
              <h2 class="app-card-title">${inst.name}</h2>
              <span class="muted mono">${inst.instanceId}${inst.account ? ` · ${inst.account.platform}:${inst.account.accountId}` : ''}</span>
            </div>
          </div>
          <div class="row wrap app-badge-row">
            <${Badge} kind=${badge.kind}>${badge.text}<//>
            ${extHint ? html`<${Badge} kind="warn" title=${extHint}>${t('External service', '需外置服务')}<//>` : null}
            ${pkgUpdateVer ? html`<${Badge} kind="info">${inst.version ?? '?'} → ${pkgUpdateVer}<//>` : null}
            ${inst.pending && !inst.restartRequired ? html`<${Badge} kind="warn">${t('Pending reload', '待热重载')}<//>` : null}
            ${missingCred ? html`<a href="#/models/credentials"><${Badge} kind="warn">${t('Credential missing', '缺少凭据')}: ${inst.tokenEnv}<//></a>` : null}
          </div>

          <div class="app-enabled">
            ${!inst.removedFromConfig ? html`<${Toggle} value=${inst.enabled} disabled=${writePending}
              accessibleName=${t(`Enable ${inst.name} (${inst.instanceId})`, `启用${inst.name}（${inst.instanceId}）`)}
              onChange=${next => handleToggleEnabled(inst, next)} />` : html`<${Badge} kind="warn">${t('Removed', '已移除')}<//>`}
          </div>

          <div class="row wrap app-card-foot">
            ${inst.category === 'chat' && !inst.removedFromConfig && html`<${ParticipationLink} app=${inst} instanceId=${inst.instanceId} />`}
            ${!inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => setEditing({ instance: inst })}>
                <${Icon} name="sliders" />${t('Configure', '配置')}
              </button>
            ` : null}
            ${data.daemonRunning && inst.state === 'running' && inst.views?.length && !inst.removedFromConfig ? html`
              <button type="button" class="primary tiny" onClick=${() => setViewingInstance(inst)}>
                <${Icon} name="diary" />${inst.appId === 'local-chat' ? t('Open', '打开') : t('View', '查看内容')}
              </button>
            ` : null}
            ${inst.hasCatalog && !inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => setPermInstance(inst)}>
                <${Icon} name="shield" />${t('Permissions', '接口权限')}
              </button>
            ` : null}
            ${canHotReloadCard && inst.pending ? html`
              <button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => handleReload(inst.instanceId)}>
                <${Icon} name="refresh" />${reloadingTarget === inst.instanceId ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载')}
              </button>
            ` : null}
            ${inst.pending && inst.restartRequired ? html`
              <a class="button ghost tiny" href="#/overview">${t('Restart ↗', '重启生效 ↗')}</a>
            ` : null}
            ${canDelete ? html`
              <button type="button" class="ghost tiny danger" disabled=${writePending} onClick=${() => setDeleting(inst)} title=${t('Delete instance', '删除实例')}>
                <${Icon} name="trash" /><span class="visually-hidden">${t('Delete', '删除')}</span>
              </button>
            ` : null}
          </div>
          ${inst.error ? html`<div class="note error small">${(inst.appId === 'qq-bot' && qqIpHint(inst.error)) || inst.error}</div>` : null}
          ${inst.description ? html`<p class="app-description">${inst.description}</p>` : null}
        </article>`;
      })}
    </div>` : html`<${EmptyState} icon=${html`<${Icon} name="apps" />`}
      title=${t('No app instances match', '没有匹配的应用实例')}
      description=${t('Adjust the filter or switch to Add Apps to enable one.', '调整筛选条件，或切换到「添加应用」启用新应用。')}
      action=${html`<button class="primary" onClick=${() => { setCategory('all'); setSearch(''); }}>${t('Clear filters', '清除筛选')}</button>`} />`) : null}

    ${activeTab === 'catalog' ? html`<div class="stack">
      ${packages.error ? html`<${Loading} state=${packages} />` : null}
      ${filteredCatalog.length ? html`<div class="apps-template-grid">
        ${filteredCatalog.map(item => {
          const extHint = externalServiceHint(item.id, item.category);
          if (item.kind === 'template') {
            const tpl = item.tpl;
            const instanceCount = instances.filter(inst => inst.appId === tpl.id && !inst.removedFromConfig).length;
            const isExternal = tpl.origin === 'external';
            return html`<div key=${tpl.id} class="app-template-card">
              <div class="row between wrap" style="gap:6px">
                <div class="row" style="gap:8px;min-width:0">
                  <${Icon} name=${categoryIcon(tpl.category)} />
                  <strong>${item.name}</strong>
                </div>
                <div class="row wrap" style="gap:4px">
                  ${extHint ? html`<${Badge} kind="warn" title=${extHint}>${t('External service', '需外置服务')}<//>` : null}
                  ${item.updateAvailable ? html`<${Badge} kind="info">${item.currentVersion ?? '?'} → ${item.bundledVersion}<//>` : null}
                  <${Badge} kind=${instanceCount ? 'ok' : ''}>${instanceCount ? t(`${instanceCount} instance(s)`, `${instanceCount} 个实例`) : categoryLabel(tpl.category)}<//>
                </div>
              </div>
              <p class="small muted clamp" style="margin:6px 0 10px">${item.description || t('No description provided.', '暂无说明。')}</p>
              ${tpl.catalogError ? html`<p class="note error small" style="margin:0 0 8px">${tpl.catalogError}</p>` : null}
              <div class="row between wrap app-template-actions" style="margin-top:auto;gap:6px">
                <span class="mono small muted">${tpl.id}${isExternal && item.currentVersion ? ` · v${item.currentVersion}` : ''}</span>
                <div class="row wrap" style="gap:6px">
                  ${tpl.category === 'chat' && html`<${ParticipationLink} app=${tpl} />`}
                  ${item.updateAvailable ? html`<button type="button" class="primary tiny" disabled=${writePending}
                    onClick=${() => handleUpgradePackages(tpl.id)}>
                    ${upgradingPkg === tpl.id ? t('Updating…', '升级中…') : t('Upgrade', '升级')}
                  </button>` : null}
                  ${isExternal ? html`<button type="button" class="ghost tiny danger" disabled=${writePending}
                    onClick=${() => handleUninstallPackage(tpl.id, item.name, instanceCount)}>
                    ${uninstallingPkg === tpl.id ? t('Removing…', '卸载中…') : t('Uninstall', '卸载应用包')}
                  </button>` : null}
                  ${tpl.id === 'qq-bot' && html`<button type="button" class="tiny" disabled=${writePending}
                    onClick=${() => scanQq()}>${t('Scan QR', '扫码接入')}</button>`}
                  ${tpl.traits.multiInstance
                    ? html`<button type="button" class="primary tiny" disabled=${writePending} onClick=${() => setAddingAppId(tpl.id)}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>`
                    : html`<button type="button" class="ghost tiny" disabled=${writePending} onClick=${() => handleConfigureSingleton(tpl)}>${instanceCount ? t('Configure', '配置') : t('Enable', '启用')}</button>`}
                </div>
              </div>
            </div>`;
          }
          const pkg = item.pkg;
          return html`<div key=${pkg.id} class="app-template-card">
            <div class="row between wrap" style="gap:6px">
              <div class="row" style="gap:8px;min-width:0">
                <${Icon} name=${categoryIcon(pkg.category)} />
                <strong>${item.name}</strong>
              </div>
              <div class="row wrap" style="gap:4px">
                ${extHint ? html`<${Badge} kind="warn" title=${extHint}>${t('External service', '需外置服务')}<//>` : null}
                <${Badge} kind="info">${pkgData?.bundledOffline ? t('Ready offline', '可一键安装') : categoryLabel(pkg.category)}<//>
              </div>
            </div>
            <p class="small muted clamp" style="margin:6px 0 10px">${item.description || t('Official Qiuyue OS App package.', '秋月 OS 官方应用包。')}</p>
            <div class="row between wrap" style="margin-top:auto">
              <span class="mono small muted">${pkg.id}</span>
              ${pkg.id === 'qq-bot' && pkgData?.bundledOffline && html`<button type="button" class="tiny" disabled=${writePending}
                onClick=${() => scanQq()}>${t('Scan QR', '扫码接入')}</button>`}
              ${pkgData?.bundledOffline
                ? html`<button type="button" class="primary tiny" disabled=${Boolean(installingPkg)} onClick=${() => installSource(pkg.id)}>
                    ${installingPkg === pkg.id ? t('Installing…', '安装中…') : t('Install', '一键安装')}
                  </button>`
                : html`<span class="mono small muted">npm run app:install -- ${pkg.id}</span>`}
            </div>
          </div>`;
        })}
      </div>` : html`<${EmptyState} icon=${html`<${Icon} name="apps" />`}
        title=${t('No apps match', '没有匹配的应用')}
        action=${html`<button class="ghost" onClick=${() => { setCategory('all'); setSearch(''); }}>${t('Clear filters', '清除筛选')}</button>`} />`}

      <details class="card">
        <summary class="small muted" style="cursor:pointer">${t('Install external package & app paths', '安装外部应用包与目录路径')}</summary>
        <form class="row wrap" style="gap:8px;margin-top:12px" onSubmit=${e => { e.preventDefault(); void installSource(customPkgSource); }}>
          <input type="text" style="flex:1;min-width:min(240px,100%)" disabled=${Boolean(installingPkg)} aria-label=${t('Package source', '应用包来源')} value=${customPkgSource} onInput=${e => setCustomPkgSource(e.currentTarget.value)} placeholder=${t('Local path, .tgz archive, or git URL…', '本地目录、.tgz 压缩包路径或 Git 地址…')} />
          <button type="submit" class="ghost" disabled=${Boolean(installingPkg) || !customPkgSource.trim()}>
            ${installingPkg && installingPkg === customPkgSource.trim() ? t('Installing…', '安装中…') : t('Install', '安装')}
          </button>
        </form>
        <div class="row wrap small muted" style="margin-top:10px">
          <span>${t('Apps:', '应用目录：')} <code>${data.appsDirectory}</code></span>
          <span>· ${t('Data:', '数据目录：')} <code>${data.appsDataDirectory}</code></span>
          <a href="#/config/webui" class="small">${t('Edit paths ↗', '修改路径 ↗')}</a>
        </div>
      </details>
    </div>` : null}

    <div class="app-notes">
      <a href="#/models/credentials"><${Icon} name="key" />${t('Credentials', '凭据管理')}</a>
      ${credWarnings.length ? html`<details>
        <summary>${t(`${credWarnings.length} optional features need credentials`, `${credWarnings.length} 项可选功能需补充凭据`)}</summary>
        ${credWarnings.map(text => html`<p key=${text}>${text}</p>`)}
      </details>` : null}
      ${data.inspected || activeReload ? html`<details><summary>${t('Reload details', '重载详情')}</summary>
        ${activeReload ? html`<p>${activeReload.target} · ${activeReload.status} · ${time(activeReload.finishedAt)}
          ${activeReload.changed?.length ? html`<br />${activeReload.changed.join(', ')}` : null}
          ${activeReload.skippedRestartRequired?.length ? html`<br />${t('Restart required', '需要重启')} · ${activeReload.skippedRestartRequired.join(', ')}` : null}</p>` : null}
        <${ContextNote} context=${data.inspected} />
      </details>` : null}
    </div>

    ${addingAppId !== null ? html`<${AddInstanceModal}
      templates=${templates}
      takenIds=${takenIds}
      initialAppId=${addingAppId}
      secretCtx=${{
        paused,
        secretMap,
        secretRevision: secrets.data?.revision ?? '',
        onSecretSaved: saved => secrets.set(saved),
        onReloadSecrets: () => secrets.reload(),
      }}
      configHash=${data.configHash}
      onClose=${() => setAddingAppId(null)}
      onScan=${scanQq}
      onCreated=${reloadAllData} />` : null}

    ${scan && html`<${QqScanModal} initial=${scan} onClose=${verify => {
        setScan(null);
        // The catalog shortcut can install a bundled package before scanning.
        if (verify || !scan.instanceId) void reloadAllData();
      }}
      onSaved=${saved => {
        setScan(null);
        setAddingAppId(null);
        setQqSaved(saved);
        void reloadAllData();
      }} />`}
    ${qqSaved && html`<${QqSavedModal} saved=${qqSaved} apps=${data} overview=${overview} live=${live}
      stale=${stale || Boolean(info.error)} refresh=${reloadAllData} onClose=${() => setQqSaved(null)} />`}

    ${editing ? html`<${InstanceEditorModal}
      instance=${editing.instance}
      initialEnabled=${editing.initialEnabled}
      template=${templateMap.get(editing.instance.appId)}
      secretCtx=${{
        paused,
        secretMap,
        secretRevision: secrets.data?.revision ?? '',
        onSecretSaved: saved => secrets.set(saved),
        onReloadSecrets: () => secrets.reload(),
      }}
      configHash=${data.configHash}
      initialError=${editing.initialError ?? ''}
      onClose=${() => setEditing(null)}
      onSaved=${reloadAllData}
      onPermissionsSaved=${() => Promise.all([info.reload(), refresh?.()])} />` : null}

    ${permInstance ? html`<${PermissionsModal}
      instance=${permInstance}
      configHash=${data.configHash}
      onClose=${() => setPermInstance(null)}
      onSaved=${reloadAllData} />` : null}

    ${viewingInstance ? html`<${AppViewModal}
      instance=${viewingInstance}
      overview=${overview}
      live=${live}
      refresh=${refresh}
      onReloaded=${reloadAllData}
      onClose=${() => {
        setViewingInstance(null);
        if (subtab?.startsWith('view:')) {
          openedSubtabRef.current = '';
          setActiveTab('active');
        }
      }} />` : null}

    ${deleting ? html`<${DeleteInstanceModal}
      instance=${deleting}
      configHash=${data.configHash}
      onClose=${() => setDeleting(null)}
      onDeleted=${reloadAllData} />` : null}
  `;
}

import { Icon } from '../../icons.js';
import { confirmAction, fullDate, html, t, toast } from '../../lib.js';

export const CATEGORIES = ['all', 'chat', 'social', 'creative', 'utility', 'workspace', 'embodiment', 'sense', 'bridge'];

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

export const categoryLabel = cat => ({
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

export const categoryIcon = cat => ({
  chat: 'chat',
  social: 'social',
  creative: 'creative',
  utility: 'utility',
  workspace: 'diary',
  embodiment: 'persona',
  sense: 'pulse',
  bridge: 'connection',
})[cat] ?? 'apps';

export const APP_ZH_META = {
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

export function localizeApp(appId, name, description) {
  const zh = APP_ZH_META[appId];
  if (!zh) return { name, description };
  return {
    name: name ? t(name, zh[0]) : t(appId, zh[0]),
    description: description ? t(description, zh[1]) : description,
  };
}

export function localizeManifest(appId, manifest) {
  if (!manifest) return manifest;
  const loc = localizeApp(appId, manifest.name, manifest.description);
  return { ...manifest, name: loc.name, description: loc.description };
}

export function qqIpHint(value) {
  return String(value).includes('40023002')
    ? t('40023002 · Check the public outbound IP allowlist in QQ Open Platform.', '40023002 · 请检查 QQ 开放平台的公网出口 IP 白名单。')
    : '';
}

export function ParticipationLink({ app, instanceId, beforeCreate = false }) {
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

export function formatViewTimestamp(value) {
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

/** Declarative App View modal (`GET /api/apps/:instanceId/view/:viewId`) + Local Chat composer. */
export function buildLocalChatInstance(onboarding, instanceId) {
  const primary = onboarding?.localChatInstalled
    ? (onboarding.localChatInstances?.find(inst => inst.enabled && (instanceId == null || inst.instanceId === instanceId)) ?? null)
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

export function categoryCounts(items) {
  const counts = Object.fromEntries(CATEGORIES.map(cat => [cat, 0]));
  counts.all = items.length;
  for (const item of items) {
    if (counts[item.category] !== undefined) counts[item.category]++;
  }
  return counts;
}

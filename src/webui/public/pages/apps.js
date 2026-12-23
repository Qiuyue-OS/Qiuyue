import { Icon } from '../icons.js';
import { MemoryDetailModal } from '../memory-modals.js';
import { computeRoomReplyStatus, hasChatReceipt, thoughtXrayRuns } from '../reply-status.js';
import { useForgetRevision } from './chronicle.js';
import { ContextBudgetStrip } from '../token-breakdown.js';
import {
  api,
  Badge,
  Card,
  ContextNote,
  EmptyState,
  failed,
  formatBytes,
  fullDate,
  html,
  Loading,
  Modal,
  PageHeader,
  StatTile,
  Toggle,
  t,
  time,
  toast,
  useAsync,
  useEffect,
  useMemo,
  useRef,
  useState,
} from '../lib.js';

const INSTANCE_ID_RE = /^[a-z][a-z0-9_]{0,23}$/;
const CATEGORIES = ['all', 'chat', 'social', 'creative', 'utility', 'workspace', 'embodiment', 'sense', 'bridge'];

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
        return t(`Must match pattern /${accountTrait.accountIdPattern}/.`, `格式须匹配 /${accountTrait.accountIdPattern}/。`);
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
  drawing: ['图像生成 (Drawing)', '通过兼容 OpenAI 的接口异步生成或基于参考图编辑图片（imagen）。'],
  gallery: ['作品画廊 (Gallery)', '持久化管理数字生命自己创作的画作，支持语义/关键词检索与跨平台复用。'],
  'web-reader': ['网页阅读 (Web Reader)', '带 SSRF 防护的公开网页正文 Markdown 提取与分页阅读（read_webpage）。'],
  'web-search': ['联网搜索 (Web Search)', '可切换后端的公开网页搜索（search_web），支持 DeepSeek、自建 SearXNG、Tavily、博查（Bocha）与 Brave Search，内置限速、日预算与冷却保护。'],
  bilibili: ['B 站', '搜索、查看关注 UP 主动态并阅读视频简介、字幕和评论，分段观看视频，支持登录账号点赞/收藏及分享到 Discord、Telegram 或 QQ。'],
  xiaohongshu: ['小红书', '通过已登录的 xiaohongshu-mcp 搜索、图文一起阅读、解析短链、分段观看视频笔记，支持原生点赞/收藏并向 Discord、Telegram 或 QQ 分享链接。'],
  rss: ['RSS 订阅', '浏览 RSS、Atom 和 JSON Feed，分页阅读公开文章，在本地收藏并向聊天应用分享链接。'],
  youtube: ['YouTube', '浏览公开频道，阅读视频简介、章节与字幕，在本地收藏并分享链接。可选启用搜索、热评和分段观看。'],
  music: ['音乐与歌词', '搜索歌曲与歌手、阅读歌词、维护本地听歌记录，并提供 30 秒音频试听（可选对接自建网易云接口）与跨平台聊天分享。'],
  'voice-tts': ['自定义语音合成 (Voice TTS)', '通过兼容 OpenAI 的 /audio/speech 接口异步合成自定义语音，维护本地语音库，试听后发送到 Discord、Telegram 或 QQ。'],
  workspace: ['个人工作区 (Workspace)', '隔离的持久化个人工作区，供数字生命保存与整理 Markdown 笔记、草稿、学习笔记本与跨天持续事项文件。'],
  'local-chat': ['本地对话 (Local Chat)', '无需外部聊天平台即可在本地直接与数字生命展开普通社交对话，支持跨应用分享与本地声明式视图交互（ADR-0003）。'],
  'mcp-bridge': ['MCP 桥接 (MCP Bridge)', '将外部 MCP 服务端（Streamable HTTP 或 stdio 子进程）封装为受管应用实例，统一执行工具权限、配额与 ADR-0008 行动账本规则。'],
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
  timeoutMs: ['请求超时（毫秒）'],
  requestGapMs: ['最小请求间隔（毫秒）'],
  requestsPerDay: ['每日请求上限（UTC）'],
  cooldownMs: ['限流冷却时间（毫秒）'],
  maxResults: ['单次最多返回条数'],
  maxBytes: ['单次最大响应字节数'],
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
    allowProactive: ['允许主动消息', '开启（默认）后在无有效被动 msg_id 时允许发送主动消息；关闭后无有效被动窗口将拒绝发送以防消耗月度主动额度。'],
    passiveWindowMs: ['被动回复有效窗口（毫秒）', '自动回填最近收到的 msg_id 的最大时间窗口（默认 300000 毫秒 / 5 分钟）。'],
    allowGuildIds: ['允许感知的频道 ID 白名单', '留空表示感知全部已加入频道；群聊与单聊不受此白名单限制。'],
    silkEncoder: ['可选 SILK 语音转码命令（参数数组）', '非 SILK 音频通过 messaging.sendVoice 发送时的无 shell 转码命令（如 ["ffmpeg-to-silk", "{input}", "{output}"]）；留空时不执行外部转码。'],
    nonSilkVoiceFallback: ['非 SILK 语音降级策略', '未配置转码命令或转码失败时：file 降级为普通音频文件（file_type=4）发送，error 明确报错提示需要 SILK。'],
  },
  telegram: {
    url: ['Telegram API 地址'],
    receive: ['更新接收方式', 'polling 为长轮询拉取，manual 由显式 getUpdates 调用拉取。'],
    pollTimeoutSeconds: ['长轮询超时（秒）'],
  },
  discord: {
    apiBaseUrl: ['REST API 根地址'],
    gatewayUrl: ['Gateway WebSocket 地址'],
    intents: ['Gateway Intents 位掩码'],
    allowGuildIds: ['允许感知的服务器 ID 白名单', '留空表示感知全部已加入服务器；私信始终感知。'],
  },
  drawing: {
    baseUrl: ['图像接口 Base URL'],
    model: ['图像生成模型 ID'],
    dir: ['画作保存目录'],
    apiKeyEnv: ['API 凭据名称（可选回退）'],
  },
  gallery: {
    dir: ['作品库目录（可选覆盖）'],
  },
  'web-search': {
    provider: ['搜索后端', '可选 deepseek（默认）、searxng（自建 JSON API）、tavily、bocha 或 brave。'],
    searchUrl: ['DeepSeek 搜索接口 URL', '仅 provider 为 deepseek 时使用（公开 HTTP/HTTPS 搜索接口）。'],
    baseUrl: ['SearXNG 服务地址', '仅 provider 为 searxng 时使用（支持本机或内网地址，不跟随重定向）；tavily、bocha、brave 固定请求官方 HTTPS 接口。'],
    language: ['默认语言（可选）', '例如 zh-CN 或 en-US（用于 searxng 与 brave）；留空表示不限定语言。'],
    searchKeyEnv: ['搜索凭据名称（可选回退）', '未设置顶层 tokenEnv 时的回退凭据名；留空按后端默认（DEEPSEEK_API_KEY / SEARXNG_API_KEY / TAVILY_API_KEY / BOCHA_API_KEY / BRAVE_API_KEY）。'],
  },
  bilibili: {
    cookieEnv: ['B 站 Cookie 凭据名称（可选回退）', '优先使用实例顶层 tokenEnv；公开视频可匿名读取，字幕、关注动态、点赞与收藏需登录 Cookie。'],
    favoriteFolderId: ['B 站收藏夹 ID', '0 表示唯一名为“默认收藏夹”的收藏夹；也可指定账号下的收藏夹 ID，keep 仅修改该收藏夹。'],
  },
  xiaohongshu: {
    baseUrl: ['小红书服务地址', '已部署并登录的 xpzouying/xiaohongshu-mcp HTTP 地址，支持本机服务。'],
    tokenEnv: ['服务鉴权凭据名称（可选回退）', '对应服务的 AUTH_TOKEN；优先使用实例顶层 tokenEnv，未开启鉴权可留空，切勿填浏览器 Cookie。'],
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
    allowLocalBaseUrl: ['允许访问本机 / 内网 TTS 网关', '默认关闭（仅允许公网 IP 防护 SSRF）；对接本机或局域网语音网关时显式开启。'],
  },
  workspace: {
    maxFileBytes: ['单文件最大字节数', '工作区单个 UTF-8 文件允许的最大字节数（默认 131072）。'],
    maxFiles: ['最大文件数量', '工作区允许保存的文件总数上限（默认 500）。'],
    maxTotalBytes: ['工作区总容量上限（字节）', '工作区所有文件合并占用的最大字节数（默认 20971520）。'],
  },
  'local-chat': {
    defaultRoom: ['默认房间 ID', '未显式指定 roomId 时使用的默认本地会话房间名。'],
    defaultSenderId: ['默认发送者 ID', '通过本地管理桥接发送普通社交消息时的默认发送者标识。'],
    defaultSenderName: ['默认发送者昵称', '通过本地管理桥接发送普通社交消息时的默认显示名称。'],
    maxHistory: ['本地保留消息条数', '单个实例在本地存储中保留的最近消息上限。'],
  },
  'mcp-bridge': {
    transport: ['传输协议', '可选 http（Streamable HTTP）或 stdio（本地子进程，禁用 shell 拼接）。'],
    endpoint: ['MCP HTTP 地址', '远端 MCP JSON-RPC 接口 URL（仅 http 模式使用）。'],
    allowLocalEndpoint: ['允许本机 / 内网地址', '默认关闭以防 SSRF；连接本机或局域网 MCP 服务时显式开启。'],
    command: ['启动命令（stdio）', '本地子进程可执行文件路径或命令名（仅 stdio 模式使用，不经由 shell）。'],
    args: ['命令参数（stdio）', '传递给子进程的命令行参数列表。'],
    allowTools: ['允许的远端工具白名单', '留空表示允许所有未被拒绝的远端 MCP 工具。'],
    denyTools: ['拒绝的远端工具黑名单', '命中黑名单的工具在发出前即被拒绝（优先级高于白名单）。'],
    readOnlyTools: ['声明为只读的远端工具', '由运营者显式标记为只读的工具名列表；仅列表中的工具（或开启 trustReadOnlyHint 后）可跳过写入账本。'],
    trustReadOnlyHint: ['信任远端 readOnlyHint', '默认关闭（ADR-0008）；开启后将按远端服务端声明的 annotations.readOnlyHint 视为只读并跳过动作账本。'],
    passCredentialEnvToStdio: ['向 stdio 子进程传递凭据变量', '默认关闭（ADR-0020）；仅在显式开启时将声明的单个凭据变量注入 stdio MCP 子进程，不会透传宿主 process.env。'],
    apiKeyEnv: ['MCP API 凭据名称（可选）', '用于 Bearer 鉴权的凭据变量名（无鉴权时留空/不填），可由顶层 tokenEnv 覆盖。'],
  },
};

function localizedSchemaMeta(appId, key, prop, _parentKey) {
  if (key === 'features' && prop?.type === 'object') {
    const zhFeat = SCHEMA_ZH_BY_APP[appId]?.features;
    return { title: t(prop.title ?? 'Features', zhFeat?.[0] ?? '功能开关'), description: zhFeat?.[1] ? t(prop.description ?? '', zhFeat[1]) : (prop.description ?? '') };
  }
  const zh = SCHEMA_ZH_BY_APP[appId]?.[key] ?? SCHEMA_ZH_COMMON[key];
  return {
    title: zh?.[0] ? t(prop?.title ?? key, zh[0]) : (prop?.title ?? key),
    description: zh?.[1] ? t(prop?.description ?? '', zh[1]) : (prop?.description ?? ''),
  };
}

/** Recursively renders JSON Schema properties (`configSchema` + `defaults`) as native controls. */
function SchemaFields({ appId = '', schema, defaults, value, onChange, secretMap, prefix = 'schema', parentKey = '' }) {
  const [draftTexts, setDraftTexts] = useState({});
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
          const credInfo = envName ? secretMap.get(envName) : null;
          control = html`<input id=${fieldId} type="text" class="mono" list="apps-secret-names" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => setKey(key, event.currentTarget.value.trim() || undefined)} />`;
          extraHelp = envName ? html`<div class="row wrap small" style="margin-top:2px">
            ${credInfo?.set
              ? html`<${Badge} kind="ok">${t('Credential set', '凭据已设置')} (${credInfo.source === 'environment' ? t('env', '环境变量') : t('file', '凭据文件')})<//>`
              : html`<${Badge} kind="warn">${t('Not set', '未设置')}<//> <a href="#/models/credentials">${t('Set in Credentials ↗', '去凭据页设置 ↗')}</a>`}
          </div>` : null;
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
            try { JSON.parse(draft); } catch { invalid = true; }
          }
          control = html`<textarea id=${fieldId} rows="4" class=${`mono ${invalid ? 'invalid' : ''}`}
            value=${draft ?? currentJson}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              if (!txt.trim()) { setKey(key, undefined); return; }
              try { setKey(key, JSON.parse(txt)); } catch { /* wait until valid JSON */ }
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

        return html`<div key=${key} class=${`field ${type === 'boolean' ? 'field-bool' : ''} ${type === 'array' || type === 'object' ? 'wide' : ''}`.trim()}>
          <div class="field-label">
            <label for=${fieldId}>${meta.title}${isReq ? html` <span class="error">*</span>` : null}</label>
            ${unset && fallback !== undefined ? html`<${Badge}>${t('default', '默认')}<//>` : null}
            ${!unset && fallback !== undefined ? html`<button type="button" class="ghost tiny" title=${t('Reset to default', '恢复默认')} onClick=${() => setKey(key, undefined)}>↺</button>` : null}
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
        <${SchemaFields}
          appId=${appId}
          schema=${prop}
          defaults=${defaultObj[key] ?? {}}
          value=${currentObj[key] ?? {}}
          onChange=${nextChild => setKey(key, nextChild)}
          secretMap=${secretMap}
          prefix=${`${prefix}-${key}`}
          parentKey=${key} />
      </fieldset>`;
    })}
  </div>`;
}

/** Universal multi-platform Tool Permissions modal (works for any App with `hasCatalog === true`). */
function PermissionsModal({ instance, configHash, onClose, onSaved }) {
  const catalog = useAsync(signal => api(`/api/apps/${encodeURIComponent(instance.appId)}/catalog`, { signal }), [instance.appId]);
  const [tools, setTools] = useState(() => structuredClone(instance.tools ?? { allow: '*', deny: [] }));
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [accessFilter, setAccessFilter] = useState('all');
  const [saving, setSaving] = useState(false);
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

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT',
        body: { tools, hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Saved permissions for ${instance.instanceId}. Restart the daemon to apply.`, `已保存 ${instance.instanceId} 的接口权限，重启常驻进程后生效。`)
          : t(`Saved permissions for ${instance.instanceId}. Hot-reload to apply now.`, `已保存 ${instance.instanceId} 的接口权限，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const source = catalog.data?.source;
  const shownAllowed = shown.filter(a => isAllowed(a.name)).length;

  return html`<${Modal} wide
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
        <button type="button" class="ghost tiny" onClick=${setReadOnlyOnly}>${t('Read-only only', '仅允许只读')}</button>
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
          <option value="readonly">${t('Read-only only', '仅只读')}</option>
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
        <table class="table small">
          <thead>
            <tr>
              <th style="width:36px"></th>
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
                <td><input type="checkbox" aria-label=${action.name} checked=${checked} disabled=${tools.allow === '*' && defaultDeny.has(action.name)} onChange=${event => toggleOne(action.name, event.currentTarget.checked)} /></td>
                <td class="mono nowrap">
                  <div><strong>${action.name}</strong>${frequentSet.has(action.name) ? html` <${Badge} kind="accent">${t('frequent', '高频')}<//>` : null}</div>
                  ${defaultDeny.has(action.name) && html`<${Badge} kind="warn">${t('Off by default', '默认禁用')}<//>`}
                  ${instance.traits?.multiInstance ? html`<div class="muted" style="font-size:11px">${qualified}</div>` : null}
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

/** Edit settings modal for any configured or auto-enabled App Instance. */
function InstanceEditorModal({ instance, template, secretMap, configHash, initialError = '', onClose, onSaved, onOpenPermissions }) {
  const traits = template?.traits ?? instance.traits ?? {};
  const manifest = template?.manifest;
  const [enabled, setEnabled] = useState(Boolean(instance.enabled));
  const [accountId, setAccountId] = useState(instance.accountId ?? '');
  const [tokenEnv, setTokenEnv] = useState(instance.rawTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState(
    instance.essentialOverride === null || instance.essentialOverride === undefined
      ? 'default'
      : instance.essentialOverride ? 'true' : 'false',
  );
  const [settings, setSettings] = useState(() => structuredClone(instance.rawSettings ?? {}));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(initialError);

  const accountError = validateAccountIdInput(accountId, traits.account, enabled);
  const fallbackTokenEnv = instance.tokenEnv ?? traits.account?.defaultTokenEnv ?? '';
  const effectiveTokenEnv = tokenEnv.trim() || fallbackTokenEnv;
  const credInfo = effectiveTokenEnv ? secretMap.get(effectiveTokenEnv) : null;
  const showTokenEnv = Boolean(traits.account || instance.tokenEnv || instance.rawTokenEnv || manifest?.id === 'drawing' || manifest?.id === 'web-search' || Object.values(manifest?.configSchema?.properties ?? {}).some(p => p?.credential));

  const save = async () => {
    if (accountError) { setError(accountError); return; }
    setSaving(true);
    setError('');
    try {
      const payload = {
        enabled,
        essential: essentialMode === 'default' ? null : essentialMode === 'true',
        ...(traits.account ? { accountId: accountId.trim() || null } : {}),
        ...(showTokenEnv ? { tokenEnv: tokenEnv.trim() || null } : {}),
        settings,
        hash: configHash,
      };
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT',
        body: payload,
      });
      toast(
        result.restartRequired
          ? t(`Saved ${instance.instanceId}. Restart the daemon to apply changes.`, `已保存 ${instance.instanceId}，重启常驻进程后生效。`)
          : t(`Saved ${instance.instanceId}. Click Hot-reload to apply now.`, `已保存 ${instance.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return html`<${Modal} wide
    title=${`${instance.name} · ${instance.instanceId}`}
    onClose=${onClose}
    footer=${html`
      ${instance.hasCatalog ? html`<button class="ghost" disabled=${saving} onClick=${() => { onClose(); onOpenPermissions(instance); }}><${Icon} name="shield" />${t('Tool permissions…', '接口权限…')}</button>` : null}
      <span class="spacer"></span>
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || Boolean(accountError)} onClick=${save}>${saving ? t('Saving…', '保存中…') : t('Save settings', '保存设置')}</button>
    `}>
    <div class="row wrap small">
      <${Badge} kind=${instance.origin === 'builtin' ? 'info' : 'accent'}>${instance.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
      <${Badge}>${categoryLabel(instance.category)}<//>
      <${Badge} kind=${instance.reloadMode === 'hot' ? 'ok' : 'warn'}>${instance.reloadMode === 'hot' ? t('Hot-reload', '可热重载') : t('Restart required', '需重启生效')}<//>
      <span class="mono muted">${t('App:', '应用模板:')} ${instance.appId}</span>
    </div>
    ${manifest?.description ? html`<p class="muted small">${manifest.description}</p>` : null}
    ${error ? html`<p class="note error">${error}</p>` : null}

    <div class="fields">
      <div class="field field-bool">
        <div class="field-label"><label for="edit-enabled">${t('Enabled', '启用实例')}</label></div>
        <div class="field-control"><${Toggle} id="edit-enabled" value=${enabled} onChange=${setEnabled} /></div>
        <div class="field-help">${t('Disabled instances keep their settings and historical data without exposing tools.', '停用后保留配置与历史数据，不再提供工具或接收推送。')}</div>
      </div>

      ${traits.account ? html`<div class="field">
        <div class="field-label">
          <label for="edit-account">${t('Platform account ID', '平台账号 ID')} (${traits.account.platform})${traits.account.required !== false ? html` <span class="error">*</span>` : ''}</label>
          <${Badge}>${traits.account.required !== false ? t('required', '必填') : t('optional', '可选')}<//>
        </div>
        <input id="edit-account" class=${`mono ${accountError ? 'invalid' : ''}`} spellcheck="false" value=${accountId}
          placeholder=${traits.account.accountIdPattern ? `/${traits.account.accountIdPattern}/` : t('Account identifier', '平台账号标识')}
          onInput=${event => { setAccountId(event.currentTarget.value); setError(''); }} />
        ${accountError
          ? html`<div class="field-help warn">${accountError}</div>`
          : html`<div class="field-help">${traits.account.required === false
            ? t('Leave blank for anonymous mode when supported; set to bind a specific platform account.', '支持匿名模式时可留空；填写后绑定对应的平台账号。')
            : t(`Globally unique per platform (${traits.account.platform}:<accountId>).`, `同一平台下全局唯一（${traits.account.platform}:<accountId>）。`)}</div>`}
      </div>` : null}

      ${showTokenEnv ? html`<div class="field">
        <div class="field-label">
          <label for="edit-token-env">${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label>
          ${!tokenEnv.trim() && fallbackTokenEnv ? html`<${Badge}>${t('default', '默认')}<//>` : null}
          ${credInfo?.set
            ? html`<${Badge} kind="ok">${t('set', '已设置')}<//>`
            : effectiveTokenEnv ? html`<${Badge} kind="warn">${t('missing', '未设置')}<//>` : null}
        </div>
        <input id="edit-token-env" class="mono" list="apps-secret-names" spellcheck="false" value=${tokenEnv}
          placeholder=${fallbackTokenEnv || 'APP_TOKEN'}
          onInput=${event => setTokenEnv(event.currentTarget.value)} />
        <div class="field-help">${t('Optional top-level override naming a secret in credentials.json or process env (leave blank to follow app defaults / settings credential field).', '可选顶层凭据变量名覆盖（留空则沿用应用默认或下方参数中的凭据字段；切勿直接填密钥明文）。')} <a href="#/models/credentials">${t('Manage credentials ↗', '管理凭据 ↗')}</a></div>
      </div>` : null}

      <div class="field">
        <div class="field-label"><label for="edit-essential">${t('Startup policy (essential)', '启动策略（核心必需）')}</label></div>
        <select id="edit-essential" value=${essentialMode} onChange=${event => setEssentialMode(event.currentTarget.value)}>
          <option value="default">${t(`Default (${traits.essential ? 'essential' : 'isolated'})`, `默认（${traits.essential ? '核心必需' : '故障隔离'}）`)}</option>
          <option value="true">${t('Essential (abort boot on failure)', '核心必需（启动失败则中止进程）')}</option>
          <option value="false">${t('Isolated (keep daemon running on failure)', '故障隔离（失败不影响其他应用）')}</option>
        </select>
        <div class="field-help">${t('Prevents missing primary chat accounts from resetting working context with a degraded tool set.', '核心社交账号设为必需可避免残缺工具集意外重置工作上下文。')}</div>
      </div>
    </div>

    ${manifest?.configSchema ? html`
      <div class="app-modal-section">
        <h3>${t('App settings', '应用参数设置')}</h3>
        <${SchemaFields}
          appId=${instance.appId}
          schema=${manifest.configSchema}
          defaults=${manifest.defaults ?? {}}
          value=${settings}
          onChange=${setSettings}
          secretMap=${secretMap}
          prefix=${`edit-${instance.instanceId}`} />
      </div>
    ` : null}
  <//>`;
}

/** "+ Add Instance" wizard modal for instantiating any `multiInstance: true` App template. */
function AddInstanceModal({ templates, takenIds, initialAppId, secretMap, configHash, onClose, onCreated }) {
  const multiTemplates = useMemo(() => templates.filter(tpl => tpl.traits?.multiInstance), [templates]);
  const [selectedAppId, setSelectedAppId] = useState(() => initialAppId && multiTemplates.some(x => x.id === initialAppId) ? initialAppId : (multiTemplates[0]?.id ?? ''));
  const template = multiTemplates.find(tpl => tpl.id === selectedAppId) ?? multiTemplates[0];

  const [instanceId, setInstanceId] = useState(() => template ? suggestInstanceId(template.id, takenIds, template.manifest) : '');
  const [enabled, setEnabled] = useState(true);
  const [accountId, setAccountId] = useState('');
  const [tokenEnv, setTokenEnv] = useState(() => template?.traits?.account?.defaultTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState('default');
  const [settings, setSettings] = useState(() => structuredClone(template?.manifest?.defaults ?? {}));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const pickTemplate = nextAppId => {
    const next = multiTemplates.find(tpl => tpl.id === nextAppId);
    setSelectedAppId(nextAppId);
    setInstanceId(next ? suggestInstanceId(next.id, takenIds, next.manifest) : '');
    setAccountId('');
    setTokenEnv(next?.traits?.account?.defaultTokenEnv ?? '');
    setEssentialMode('default');
    setSettings(structuredClone(next?.manifest?.defaults ?? {}));
    setError('');
  };

  const idError = validateInstanceIdInput(instanceId.trim(), takenIds);
  const accountError = validateAccountIdInput(accountId, template?.traits?.account, enabled);
  const credInfo = tokenEnv.trim() ? secretMap.get(tokenEnv.trim()) : null;
  const showTokenEnv = Boolean(template?.traits?.account || Object.values(template?.manifest?.configSchema?.properties ?? {}).some(p => p?.credential));

  const submit = async () => {
    if (!template || idError || accountError) return;
    setSaving(true);
    setError('');
    try {
      const payload = {
        instanceId: instanceId.trim(),
        app: template.id,
        enabled,
        ...(essentialMode !== 'default' ? { essential: essentialMode === 'true' } : {}),
        ...(template.traits?.account && accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(showTokenEnv && tokenEnv.trim() ? { tokenEnv: tokenEnv.trim() } : {}),
        ...(template.hasCatalog ? { tools: { allow: '*', deny: [] } } : {}),
        settings,
        hash: configHash,
      };
      const result = await api('/api/apps/instances', { method: 'POST', body: payload });
      toast(
        result.restartRequired
          ? t(`Created ${payload.instanceId}. Restart the daemon to activate.`, `已创建实例 ${payload.instanceId}，重启常驻进程后生效。`)
          : t(`Created ${payload.instanceId}. Click Hot-reload to activate now.`, `已创建实例 ${payload.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onCreated();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return html`<${Modal} wide
    title=${t('Add app instance', '添加应用实例')}
    onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || !template || Boolean(idError) || Boolean(accountError)} onClick=${submit}>
        ${saving ? t('Creating…', '创建中…') : t('Create instance', '创建实例')}
      </button>
    `}>
    ${!multiTemplates.length ? html`<${EmptyState} compact title=${t('No multi-instance app templates available', '没有可用的多实例应用模板')}
      description=${t('Install an external app under appsDirectory or check built-in apps.', '请确认内置应用正常或在 appsDirectory 中安装外部应用。')} />` : html`
      <div>
        <div class="field-label" style="margin-bottom:8px"><label>${t('1. Choose an app template', '1. 选择应用模板')}</label></div>
        <div class="app-picker-grid">
          ${multiTemplates.map(tpl => html`
            <button key=${tpl.id} type="button"
              class=${`app-picker-tile ${tpl.id === template?.id ? 'selected' : ''}`}
              aria-pressed=${tpl.id === template?.id}
              onClick=${() => pickTemplate(tpl.id)}>
              <div class="row between" style="width:100%">
                <strong>${tpl.manifest.name ?? tpl.id}</strong>
                <${Badge} kind=${tpl.origin === 'builtin' ? 'info' : 'accent'}>${tpl.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
              </div>
              <div class="row wrap small muted">
                <span class="mono">${tpl.id}</span>
                <span>· ${categoryLabel(tpl.category)}</span>
                <span>· ${tpl.traits.reload === 'hot' ? t('Hot-reload', '热重载') : t('Restart', '需重启')}</span>
              </div>
              ${tpl.manifest.description ? html`<p class="small muted clamp" style="margin:2px 0 0">${tpl.manifest.description}</p>` : null}
            </button>
          `)}
        </div>
      </div>

      ${template ? html`
        <div class="app-modal-section">
          <h3>${t('2. Instance identity & credentials', '2. 实例标识与凭据')}</h3>
          ${error ? html`<p class="note error" style="margin-bottom:12px">${error}</p>` : null}
          <p class=${`note ${template.traits.reload === 'hot' ? 'info' : 'warn'}`} style="margin-bottom:12px">
            ${template.traits.reload === 'hot'
              ? t(`Hot-reloadable app. Tools will be namespaced as ${instanceId.trim() || '<instanceId>'}__<op>.`, `支持思考间隙热重载。工具名统一采用 ${instanceId.trim() || '<instanceId>'}__<op> 命名空间。`)
              : t(`Persistent connection app (reload: restart). Tools will be namespaced as ${instanceId.trim() || '<instanceId>'}__<op>; restart the daemon after saving.`, `常驻连接型应用（需重启生效）。工具名统一采用 ${instanceId.trim() || '<instanceId>'}__<op> 命名空间，保存后请重启常驻进程。`)}
          </p>

          <div class="fields">
            <div class="field">
              <div class="field-label"><label for="add-instance-id">${t('Instance ID', '实例 ID')} <span class="error">*</span></label></div>
              <input id="add-instance-id" class=${`mono ${idError ? 'invalid' : ''}`} spellcheck="false"
                value=${instanceId} placeholder="discord_main / telegram_main / qq_main"
                onInput=${event => { setInstanceId(event.currentTarget.value.trim()); setError(''); }} />
              ${idError
                ? html`<div class="field-help warn">${idError}</div>`
                : html`<div class="field-help">${t('Lowercase letters, digits, single underscores (1–24 chars); used as tool namespace prefix.', '1–24 位小写字母、数字或单下划线，将作为该实例的工具命名空间前缀。')}</div>`}
            </div>

            <div class="field field-bool">
              <div class="field-label"><label for="add-enabled">${t('Enable immediately', '立即启用')}</label></div>
              <div class="field-control"><${Toggle} id="add-enabled" value=${enabled} onChange=${setEnabled} /></div>
              <div class="field-help">${t('Turn off to save draft settings before credentials or endpoints are ready.', '若凭据或服务端点尚未就绪，可先关闭启用仅保存草稿配置。')}</div>
            </div>

            ${template.traits.account ? html`<div class="field">
              <div class="field-label">
                <label for="add-account-id">${t('Account ID', '平台账号 ID')} (${template.traits.account.platform})${template.traits.account.required !== false ? html` <span class="error">*</span>` : ''}</label>
                <${Badge}>${template.traits.account.required !== false ? t('required', '必填') : t('optional', '可选')}<//>
              </div>
              <input id="add-account-id" class=${`mono ${accountError ? 'invalid' : ''}`} spellcheck="false"
                value=${accountId}
                placeholder=${template.traits.account.accountIdPattern ? `/${template.traits.account.accountIdPattern}/` : t('Account ID', '账号 ID')}
                onInput=${event => { setAccountId(event.currentTarget.value); setError(''); }} />
              ${accountError
                ? html`<div class="field-help warn">${accountError}</div>`
                : html`<div class="field-help">${template.traits.account.accountIdPattern
                  ? t(`Platform "${template.traits.account.platform}" pattern: /${template.traits.account.accountIdPattern}/`, `${template.traits.account.platform} 账号格式：/${template.traits.account.accountIdPattern}/`)
                  : t('Optional platform account identifier.', '可选的平台账号标识。')}</div>`}
            </div>` : null}

            ${showTokenEnv ? html`<div class="field">
              <div class="field-label">
                <label for="add-token-env">${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label>
                ${credInfo?.set
                  ? html`<${Badge} kind="ok">${t('set', '已设置')}<//>`
                  : tokenEnv.trim() ? html`<${Badge} kind="warn">${t('missing', '未设置')}<//>` : null}
              </div>
              <input id="add-token-env" class="mono" list="apps-secret-names" spellcheck="false"
                value=${tokenEnv} placeholder=${template.traits.account?.defaultTokenEnv ?? 'APP_TOKEN'}
                onInput=${event => setTokenEnv(event.currentTarget.value)} />
              <div class="field-help">${t('Store the actual secret value on the Credentials page.', '凭据明文值请在「模型与凭据 → 凭据」中单独设置。')}</div>
            </div>` : null}

            <div class="field">
              <div class="field-label"><label for="add-essential">${t('Startup policy', '启动策略')}</label></div>
              <select id="add-essential" value=${essentialMode} onChange=${event => setEssentialMode(event.currentTarget.value)}>
                <option value="default">${t(`Default (${template.traits.essential ? 'essential' : 'isolated'})`, `默认（${template.traits.essential ? '核心必需' : '故障隔离'}）`)}</option>
                <option value="true">${t('Essential', '核心必需')}</option>
                <option value="false">${t('Isolated', '故障隔离')}</option>
              </select>
            </div>
          </div>
        </div>

        ${template.manifest.configSchema ? html`
          <div class="app-modal-section">
            <h3>${t('3. Settings', '3. 应用参数设置')}</h3>
            <${SchemaFields}
              appId=${template.id}
              schema=${template.manifest.configSchema}
              defaults=${template.manifest.defaults ?? {}}
              value=${settings}
              onChange=${setSettings}
              secretMap=${secretMap}
              prefix=${`add-${template.id}`} />
          </div>
        ` : null}
      ` : null}
    `}
  <//>`;
}

function safeExternalUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value);
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.href;
  } catch { /* ignore unsupported URLs */ }
  return '';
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

/** Compact scannable Capabilities (`provides` / `requires`) & Permissions audit strip (static manifest metadata, ADR-0020). */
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

function LocalChatComposer({ roomId, group, instance, onSent, sending, setSending, error, setError }) {
  const [senderName, setSenderName] = useState(instance.settings?.defaultSenderName ?? '');
  const [speaker, setSpeaker] = useState(0);
  const [people, setPeople] = useState(() => [
    { senderId: 'alice', senderName: 'Alice' }, { senderId: 'bob', senderName: 'Bob' },
    { senderId: 'owner', senderName: t('Me', '我') },
  ]);
  const [addressed, setAddressed] = useState(false);
  const [text, setText] = useState('');
  const [images, setImages] = useState([]);
  const [reading, setReading] = useState(false);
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
      setText('');
      setImages([]);
      await onSent(result);
    } catch (err) { setError(err.message); }
    finally { busy.current = false; setSending(false); }
  };
  return html`<form class="local-chat-composer" onSubmit=${send}
    onDragOver=${event => event.preventDefault()}
    onDrop=${event => { event.preventDefault(); attach(event.dataTransfer?.files); }}>
    <div class="row between wrap">
      <${Badge} kind="info">${t('Social channel · Ordinary social requests, not runtime control', '社交通道 · 普通社交消息，非运行控制')}<//>
      <span class="small mono local-chat-target">${group ? t('Group', '群聊') : t('Private', '私聊')} · ${roomId}</span>
    </div>
    ${group ? html`<div class="local-chat-group">
      <div class="row between wrap">
        <div class="local-chat-speakers" role="group" aria-label=${t('Speaker', '选择发言人')}>
          ${people.map((entry, i) => html`<button key=${i} type="button" class="ghost tiny" disabled=${disabled}
            aria-pressed=${speaker === i} onClick=${() => { setSpeaker(i); setError(''); }}>
            ${entry.senderName || '…'} <span class="mono">(${entry.senderId})</span>
          </button>`)}
        </div>
        <label class="row small"><input type="checkbox" name="addressed" checked=${addressed} disabled=${disabled}
          onChange=${event => setAddressed(event.currentTarget.checked)} />${t('@Mention', '@TA（点名）')}</label>
      </div>
      <div class="local-chat-identity">
        <label>${t('Sender ID', '发言人 ID')}<input name="senderId" value=${person.senderId} maxlength="64" disabled=${disabled}
          onInput=${event => changePerson('senderId', event.currentTarget.value)} /></label>
        <label>${t('Name', '昵称')}<input name="senderName" value=${person.senderName} maxlength="64" disabled=${disabled}
          onInput=${event => changePerson('senderName', event.currentTarget.value)} /></label>
      </div>
      <p class="small muted">${t('Unaddressed messages wait for a batch. They can stay silent. Mention them to interrupt a decision in this room.', '未点名的消息会等待合批，TA 可以保持沉默。点名可打断 TA 在这个房间尚未完成的思考。')}</p>
    </div>` : null}
    ${error ? html`<p class="note error small" role="alert">${error}</p>` : null}
    <div class=${`local-chat-composer-fields${group ? ' group' : ''}`}>
      ${!group ? html`<input type="text" value=${senderName} maxlength="64" disabled=${disabled}
        placeholder=${t('Sender name (optional)', '发送者昵称（可选）')} aria-label=${t('Sender name', '发送者昵称')}
        onInput=${event => setSenderName(event.currentTarget.value)} />` : null}
      <textarea rows="2" value=${text} maxlength="4000" disabled=${sending}
        placeholder=${t('Write a message, drop an image or paste here…', '输入消息、拖入图片或在这里粘贴…')}
        aria-label=${t('Local chat message', '本地对话消息')}
        onpaste=${event => {
          const files = event.clipboardData?.files;
          if (files?.length) { event.preventDefault(); attach(files); }
        }}
        onInput=${event => { setText(event.currentTarget.value); if (error) setError(''); }}
        onKeyDown=${event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.isComposing) send(event); }}></textarea>
    </div>
    ${images.length ? html`<div class="local-chat-attachments">
      ${images.map((image, index) => html`<div key=${index}>
        <img src=${image.url} alt=${image.filename} />
        <button type="button" class="tiny" aria-label=${t(`Remove ${image.filename}`, `移除 ${image.filename}`)}
          disabled=${disabled} onClick=${() => { setImages(images.filter((_, i) => i !== index)); setError(''); }}>×</button>
      </div>`)}
    </div>` : null}
    <div class="row between wrap">
      <input ref=${picker} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple
        onChange=${event => { attach(event.currentTarget.files); event.currentTarget.value = ''; }} />
      <button class="ghost tiny" type="button" disabled=${disabled || images.length >= 4} onClick=${() => picker.current.click()}>
        <${Icon} name="attachment" />${t('Add images', '选图')} ${images.length}/4
      </button>
      <span class="small muted">${t('5 MB each · Ctrl/⌘ + Enter to send', '每张 5 MB · Ctrl/⌘ + Enter 发送')}</span>
      <button type="submit" class="primary tiny" disabled=${disabled || (!text.trim() && !images.length)}>
        ${sending ? t('Sending…', '发送中…') : t('Send message', '发送消息')}
      </button>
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

function ThoughtXray({ live, onMemory }) {
  const items = live?.connected ? live.items : undefined;
  const cards = useMemo(() => thoughtXrayRuns(items), [items]);
  const results = {
    acted: ['ok', t('Responded', '已回应')],
    silent: ['', t('Chose silence', '主动保持沉默（Silence）')],
    preempted: ['warn', t('Preempted by a new message', '被新消息打断重想（Preempted）')],
    error: ['bad', t('Execution error', '执行出错')],
    interrupted: ['warn', t('Interrupted', '已中断')],
    unknown: ['warn', t('Outcome unconfirmed', '结果待确认')],
  };
  const labels = { habits: t('Habit', '习惯'), practices: t('Practice', '惯例'), impressions: t('Impression', '印象') };
  const openMemory = memory => html`<button type="button" class="link" onClick=${() => onMemory(memory.id)}>${memory.title}</button>`;
  return html`<aside class="thought-xray" id="thought-xray" aria-label=${t('Thought X-Ray', '思考透视窗')}>
    <header>
      <div class="row"><${Icon} name="pulse" /><strong>${t('Thought X-Ray', '思考透视窗')}</strong></div>
      <p class="muted small">${t('Last five thoughts across rooms · memory and action summaries only', '跨房间最近 5 轮 · 仅展示记忆摘要与动作结果')}</p>
    </header>
    ${live?.connected ? html`<${ContextBudgetStrip} live=${live} />` : null}
    ${!cards.length ? html`<p class="thought-xray-empty small" role="status">${live?.connected
      ? t('Send a message to see which memories come to mind when a thought starts.', '发一条消息，等 TA 开始思考，就能看到哪些记忆被唤醒。')
      : t('Connection lost. Thought X-Ray will refresh after reconnecting.', '连接已断开，思考透视窗将在重连后刷新。')}</p>` : null}
    ${cards.map(card => {
      const [tone, label] = results[card.outcome] ?? ['info', t('Thinking…', '正在思考…')];
      return html`<article class="thought-xray-card" data-outcome=${card.outcome ?? 'prepared'} key=${card.runId}>
        <div class="row between wrap">
          <${Badge} kind=${tone}>${label}<//>
          <time class="mono muted small">${time(card.at)}</time>
        </div>
        ${card.conversations.length ? html`<p class="mono muted small">${card.conversations.join(' · ')}</p>` : null}
        <section class="thought-xray-recall">
          <h4>${t('Spontaneous recall', '自动唤醒的记忆')}</h4>
          ${card.recalled.length ? card.recalled.map(memory => html`<div key=${memory.id}>
            <div class="row between wrap">
              ${openMemory(memory)}
              ${memory.similarity != null ? html`<span class="mono muted small" title=${t('Similarity', '相似度')}>${Math.round(memory.similarity * 100)}%</span>` : null}
            </div>
            ${memory.matchedLine ? html`<p class="muted small">${memory.matchedLine}</p>` : null}
          </div>`) : html`<span class="muted small">${t('No recall shown', '暂无召回记录')}</span>`}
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
          <h4>${t('Actions & new memories', '本轮动作与新写入记忆')}</h4>
          <div class="row wrap">
            ${card.actionKinds.length ? card.actionKinds.map(name => html`<code class="thought-xray-chip">${name}</code>`)
              : html`<span class="muted small">${card.outcome ? t('No tools used', '未调用工具') : t('Waiting for the result…', '等待本轮结果…')}</span>`}
          </div>
          ${card.memoriesWritten.map(memory => html`<div class="row" key=${memory.id}><${Icon} name="memory" />${openMemory(memory)}</div>`)}
          ${card.outcome && !card.memoriesWritten.length ? html`<span class="muted small">${t('No new memories', '未写入新记忆')}</span>` : null}
        </section>
        ${card.outcome ? html`<footer class="small mono muted">${t(`${card.requestCount} model request${card.requestCount === 1 ? '' : 's'}`, `${card.requestCount} 次模型请求`)} · ${card.durationMs} ms</footer>` : null}
      </article>`;
    })}
  </aside>`;
}

/** Declarative App View modal (`GET /api/apps/:instanceId/view/:viewId`, ADR-0020) + Local Chat social composer (ADR-0003). */
export function AppViewModal(props) {
  const revision = useForgetRevision(props.overview, props.live);
  return html`<${AppView} key=${props.instance.instanceId} ...${props} revision=${revision} />`;
}

function AppView({ instance, onClose, live, overview, refresh, onReloaded, revision }) {
  const views = instance.views ?? [];
  const isLocalChat = instance.appId === 'local-chat';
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
  const [memoryId, setMemoryId] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [lastSentByRoom, setLastSentByRoom] = useState({});
  const [resuming, setResuming] = useState(false);
  const [reloadingInstance, setReloadingInstance] = useState(false);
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
    setLastSentByRoom({});
    setSendError('');
  }, [disconnected, revision]);
  const viewState = useAsync(async signal => {
    if (!activeView || disconnected) return null;
    const params = new URLSearchParams({ limit: '50' });
    if (appliedQuery.trim()) params.set('query', appliedQuery.trim());
    if (isLocalChat && appliedRoom.trim()) params.set('roomId', appliedRoom.trim());
    const response = await api(`/api/apps/${encodeURIComponent(instance.instanceId)}/view/${encodeURIComponent(activeView.id)}?${params.toString()}`, { signal });
    return { revision, data: response.data };
  }, [instance.instanceId, activeView?.id, appliedQuery, appliedRoom, isLocalChat, disconnected, revision]);

  // useAsync keeps the last result while loading. Never display an earlier revision.
  const payload = !invalidated && viewState.data?.revision === revision ? viewState.data.data : undefined;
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
    const stamp = formatViewTimestamp(item.createdAt ?? item.updatedAt);
    const layout = activeView?.layout ?? 'list';

    if (layout === 'audio') {
      return html`<article key=${item.id} class="app-view-item app-view-audio-item">
        <div class="row between wrap" style="gap:8px">
          <div class="row" style="gap:8px;min-width:0;flex:1">
            <span class="app-view-audio-icon" aria-hidden="true"><${Icon} name="play" /></span>
            <strong class="app-view-item-title">${item.title || item.id}</strong>
          </div>
          ${stamp ? html`<span class="muted small mono nowrap">${stamp}</span>` : null}
        </div>
        ${item.subtitle ? html`<div class="small muted">${item.subtitle}</div>` : null}
        <div class="row wrap small" style="gap:6px">
          ${item.meta ? html`<${Badge}>${item.meta}<//>` : null}
          ${item.mediaRef ? html`<span class="os-chip mono">${item.mediaRef}</span>` : null}
        </div>
        ${href ? html`<audio class="app-view-audio-player" controls preload="none" src=${href}></audio>` : null}
      </article>`;
    }

    if (layout === 'cards' || layout === 'grid') {
      return html`<article key=${item.id} class=${`app-view-item app-view-${layout}-item`}>
        <div class="row between wrap" style="gap:6px;align-items:flex-start">
          <strong class="app-view-item-title">${item.title || item.id}</strong>
          ${href ? html`<a class="button ghost tiny" href=${href} target="_blank" rel="noopener noreferrer">${t('Open ↗', '打开 ↗')}</a>` : null}
        </div>
        ${item.subtitle ? html`<div class="small muted app-view-item-sub">${item.subtitle}</div>` : null}
        <div class="row between wrap small muted app-view-item-foot">
          <span>${item.meta || ''}</span>
          ${stamp ? html`<span class="mono nowrap">${stamp}</span>` : null}
        </div>
      </article>`;
    }

    const isOutgoing = isLocalChat && (item.direction === 'outgoing' || /^outgoing\b/.test(item.meta ?? ''));
    const displaySubtitle = isOutgoing && item.subtitle === 'Digital Life' && overview?.identityName
      ? overview.identityName
      : item.subtitle;

    return html`<article key=${item.id} class=${`app-view-item app-view-list-item${isLocalChat ? (isOutgoing ? ' is-outgoing' : ' is-incoming') : ''}`}>
      <div class="row between wrap" style="gap:8px;align-items:flex-start">
        <div style="min-width:0;flex:1">
          <div class="row wrap" style="gap:6px">
            ${isLocalChat && item.media?.length && !item.text && item.text !== undefined ? null : html`
              <strong class="app-view-item-title">${isLocalChat && item.text || item.title || item.id}</strong>`}
            ${!isLocalChat && item.mediaRef ? html`<span class="os-chip mono">${item.mediaRef}</span>` : null}
          </div>
          ${displaySubtitle ? html`<div class="small muted app-view-item-sub">${displaySubtitle}</div>` : null}
        </div>
        <div class="row wrap" style="gap:6px;flex:none">
          ${stamp ? html`<span class="muted small mono nowrap">${stamp}</span>` : null}
          ${href ? html`<a class="button ghost tiny" href=${href} target="_blank" rel="noopener noreferrer">${t('Open ↗', '打开 ↗')}</a>` : null}
        </div>
      </div>
      ${isLocalChat ? html`<${LocalChatMedia} item=${item} instanceId=${instance.instanceId} onPreview=${setPreview} />` : null}
      ${isLocalChat && item.roomId ? html`<div class="small muted app-view-item-meta">
        ${item.roomType === 'group' ? t('Group', '群聊') : t('Private', '私聊')} · ${item.roomId}
        ${item.roomType === 'group' && item.addressed ? html`<${Badge} kind="info">${t('@Mention', '@TA（点名）')}<//>` : null}
      </div>` : item.meta ? html`<div class="small muted mono app-view-item-meta">${item.meta}</div>` : null}
    </article>`;
  };

  const content = html`
    ${views.length > 1 ? html`<div class="segmented" role="tablist" aria-label=${t('App views', '应用视图')}>
      ${views.map(v => html`<button key=${v.id} type="button" role="tab" aria-selected=${v.id === activeView?.id}
        class=${v.id === activeView?.id ? 'active' : ''}
        onClick=${() => setActiveViewId(v.id)}>
        ${t(v.title, v.titleZh ?? v.title)}
      </button>`)}
    </div>` : null}

    ${viewDescription && !isLocalChat ? html`<p class="muted small">${viewDescription}</p>` : null}

    <form class="row wrap app-view-toolbar" onSubmit=${applyFilter}>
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
    </form>

    ${isLocalChat && roomOptions.length ? html`<div class="local-chat-rooms">
      <div class="kind-pills" role="group" aria-label=${t('Local chat rooms', '本地对话房间')}>
        <button type="button" class=${`kind-pill ${appliedRoom === '*' ? 'active' : ''}`}
          disabled=${sending} onClick=${() => selectRoom('*')}>
          ${t('All rooms (*)', '全部房间 (*)')}
        </button>
        ${roomOptions.map(r => html`<button key=${r} type="button" class=${`kind-pill mono ${appliedRoom === r ? 'active' : ''}`}
          aria-pressed=${appliedRoom === r} disabled=${sending} onClick=${() => selectRoom(r)}>
          ${r}${isGroupRoom(r) ? html`<span>${t('Group', '群聊')}</span>` : null}
        </button>`)}
        <button type="button" class="ghost tiny local-chat-add-group" disabled=${sending} onClick=${addGroup}>
          ${t('+ New simulated group', '+ 新建模拟群聊（Group）')}
        </button>
      </div>
    </div>` : null}

    ${replyStatus ? html`<div class=${`local-chat-status tone-${replyStatus.tone || 'neutral'}`} role="status" aria-live="polite" data-reply-kind=${replyStatus.kind}>
      <div class="row wrap" style="gap:8px;min-width:0">
        <span class=${`dot ${replyStatus.tone === 'muted' ? '' : replyStatus.tone}`}></span>
        <strong>${replyStatus.label}</strong>
        <span class="small">${replyStatus.detail}</span>
      </div>
      ${replyStatus.kind === 'paused' && overview?.daemon?.running && live?.connected !== false ? html`
        <button type="button" class="primary tiny" disabled=${resuming} onClick=${handleResume}>
          ${resuming ? t('Resuming…', '恢复中…') : t('Resume thinking', '恢复思考')}
        </button>
      ` : null}
    </div>` : null}

    ${!payload && viewState.error && isLocalChat && viewState.error.status === 409 && overview?.daemon?.running ? html`
      <div class="card error-card">
        <div class="row between wrap" style="gap:8px">
          <p class="error" style="margin:0">${viewState.error.message}</p>
          <div class="row" style="gap:6px">
            <button type="button" class="primary tiny" disabled=${reloadingInstance} onClick=${handleHotReloadInstance}>
              <${Icon} name="refresh" />${reloadingInstance ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载生效')}
            </button>
            <button type="button" class="ghost tiny" onClick=${viewState.reload}>${t('Retry', '重试')}</button>
          </div>
        </div>
      </div>
    ` : !payload && (viewState.loading || viewState.error) ? html`<${Loading} state=${viewState} />` : !items.length ? html`
      <${EmptyState} compact icon=${html`<${Icon} name=${categoryIcon(instance.category)} />`}
        title=${appliedQuery ? t('No matching items', '没有匹配的条目') : t('No items recorded yet', '暂无内容记录')}
        description=${appliedQuery
          ? t('Try another search term or clear the filter.', '尝试其他关键词或清除筛选条件。')
          : isLocalChat
            ? appliedRoom === '*' ? t('Select a room above to send a message.', '请选择一个房间发送消息。')
              : t('Send a message below to start a conversation.', '在下方发送一条消息即可开始对话。')
            : t('Items saved by this app instance will appear here automatically.', '该应用实例保存的数据条目会在此展示。')} />` : html`
      <div ref=${chatStreamRef} class=${`app-view-container layout-${activeView?.layout ?? 'list'}${isLocalChat ? ' local-chat-stream' : ''}`}>
        ${displayItems.map(renderItem)}
      </div>`}

    ${isLocalChat && appliedRoom !== '*' ? html`<${LocalChatComposer} key=${appliedRoom} roomId=${appliedRoom} group=${group}
      instance=${instance} sending=${sending} setSending=${setSending} error=${sendError} setError=${setSendError} onSent=${messageSent} />` : null}

    ${isLocalChat ? html`<details class="local-chat-guide" open=${!appliedQuery && !viewState.loading && !viewState.error && total === 0}>
      <summary>${t('Try four ways to chat', '四步体验本地对话')}</summary>
      <ol class="small">
        <li><button class="link" onClick=${() => selectRoom(defaultRoom)}>${t(`Share a photo and a favorite drink in ${defaultRoom}.`, `在「${defaultRoom}」私聊发图，聊聊喜欢的饮品。`)}</button></li>
        <li><button class="link" onClick=${() => selectRoom(secondaryRoom)}>${t(`Ask about your preference in ${secondaryRoom} to explore shared memory.`, `切到「${secondaryRoom}」追问刚才的偏好，体验跨房间记忆。`)}</button></li>
        <li><button class="link" onClick=${() => {
          const room = roomOptions.find(isGroupRoom);
          if (room) selectRoom(room); else addGroup();
        }}>${t('Chat as Alice and Bob. Wait for silence, then try a mention.', '用 Alice 和 Bob 在群里闲聊，观察主动沉默，再试试 @TA。')}</button></li>
        <li><button class="link" onClick=${() => setXrayOpen(true)}>${t('Open Thought X-Ray to inspect recall and actions.', '打开思考透视窗，查看唤醒的记忆和本轮行动。')}</button></li>
      </ol>
    </details>` : null}
  `;

  return html`<${Modal} wide class=${isLocalChat ? 'local-chat-modal' : ''}
    title=${isLocalChat ? `${viewTitle} · ${instance.instanceId}` : `${instance.name} (${instance.instanceId}) · ${viewTitle}`}
    onClose=${preview ? () => setPreview(null) : memoryId ? () => setMemoryId('') : onClose}
    footer=${html`
      <span class="muted small spacer">
        ${isLocalChat ? t('Local chat · Pause and conversation policies apply.', '本地对话遵循暂停状态和会话策略。') : t(`Declarative read-only view (${activeView?.layout ?? 'list'}) · ADR-0020`, `声明式只读视图（${activeView?.layout ?? 'list'}）· ADR-0020`)}
      </span>
      <button type="button" class="ghost" disabled=${viewState.loading} onClick=${viewState.reload}>
        <${Icon} name="refresh" />${t('Refresh', '刷新')}
      </button>
      <button type="button" class="primary" onClick=${onClose}>${t('Close', '关闭')}</button>
    `}>
    ${isLocalChat ? html`
      <div class="local-chat-tabs">
        <span class="small muted">${t('One memory and one attention stream across rooms', '所有房间共享记忆和单一注意力流')}</span>
        <button type="button" class="ghost tiny local-chat-tab-chat" aria-pressed=${!xrayOpen} onClick=${() => setXrayOpen(false)}>
          <${Icon} name="chat" />${t('Chat', '对话')}
        </button>
        <button type="button" class="ghost tiny local-chat-xray-toggle" aria-expanded=${xrayOpen} aria-controls="thought-xray"
          onClick=${() => setXrayOpen(!xrayOpen)}>
          <${Icon} name="pulse" />${t('Thought X-Ray', '思考透视（X-Ray）')}
          <span aria-hidden="true">${xrayOpen ? '−' : '+'}</span>
        </button>
      </div>
      <div class=${`local-chat-layout${xrayOpen ? ' with-xray' : ''}`}>
        <div class="local-chat-room">${content}</div>
        ${xrayOpen ? html`<${ThoughtXray} key=${revision} live=${live} onMemory=${setMemoryId} />` : null}
      </div>
    ` : content}
  <//>
  ${!invalidated && preview ? html`<${Modal} wide class="feed-lightbox" title=${t('Chat image', '聊天图片')} onClose=${() => setPreview(null)}>
    <img src=${preview.url} alt=${preview.label} />
  <//>` : null}
  ${!invalidated && memoryId ? html`<${MemoryDetailModal} id=${memoryId} onSelectMemory=${setMemoryId} onClose=${() => setMemoryId('')} />` : null}`;
}

function DeleteInstanceModal({ instance, configHash, onClose, onDeleted }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirmDelete = async () => {
    setBusy(true);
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
    } finally {
      setBusy(false);
    }
  };
  return html`<${Modal} title=${t(`Delete instance "${instance.instanceId}"`, `删除实例「${instance.instanceId}」`)} onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="danger" disabled=${busy} onClick=${confirmDelete}>${busy ? t('Deleting…', '删除中…') : t('Delete instance', '确认删除')}</button>
    `}>
    ${error ? html`<p class="note error">${error}</p>` : null}
    <p>${t(
      `Remove "${instance.instanceId}" (${instance.name}) from config.json? Existing memories, chat records, and data/apps/${instance.instanceId}/ files are preserved on disk.`,
      `将从 config.json 移除实例「${instance.instanceId}」（${instance.name}）。已有的记忆、聊天记录以及磁盘上的 data/apps/${instance.instanceId}/ 数据目录会完整保留。`,
    )}</p>
    ${instance.reloadMode === 'restart'
      ? html`<p class="note warn">${t('This app uses a persistent connection; restart the daemon for the removal to take effect.', '该应用为常驻连接模式，移除后需重启常驻进程生效。')}</p>`
      : null}
  <//>`;
}

export function AppsPage({ overview, live, refresh, subtab } = {}) {
  const info = useAsync(signal => api('/api/apps', { signal }));
  const secrets = useAsync(signal => api('/api/secrets', { signal }));
  const packages = useAsync(signal => api('/api/apps/packages', { signal }));
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [reloadingTarget, setReloadingTarget] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [installingPkg, setInstallingPkg] = useState('');
  const [customPkgSource, setCustomPkgSource] = useState('');
  const [lastReloadResult, setLastReloadResult] = useState(null);
  const [editing, setEditing] = useState(null); // { instance, initialError? }
  const [addingAppId, setAddingAppId] = useState(null); // string | '' (open wizard) | null
  const [permInstance, setPermInstance] = useState(null);
  const [viewingInstance, setViewingInstance] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const openedSubtabRef = useRef('');

  const modalOpen = Boolean(editing || addingAppId !== null || permInstance || viewingInstance || deleting);

  useEffect(() => {
    if (!subtab || !subtab.startsWith('view:')) return;
    if (openedSubtabRef.current === subtab) return;
    const targetId = subtab.slice(5);
    const list = info.data?.instances ?? [];
    const match = list.find(inst => inst.instanceId === targetId && inst.views?.length && !inst.removedFromConfig);
    if (!match) return;
    const loc = localizeApp(match.appId, match.name, match.description);
    openedSubtabRef.current = subtab;
    setViewingInstance({ ...match, name: loc.name, description: loc.description });
  }, [subtab, info.data]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden && !modalOpen) info.reload();
    }, 4000);
    return () => clearInterval(timer);
  }, [info.reload, modalOpen]);

  const reloadAllData = async () => {
    await Promise.all([info.reload(), secrets.reload()]);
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

  const countsByCategory = Object.fromEntries(CATEGORIES.map(cat => [cat, 0]));
  countsByCategory.all = instances.length;
  for (const inst of instances) {
    if (countsByCategory[inst.category] !== undefined) countsByCategory[inst.category]++;
  }

  const needle = search.trim().toLowerCase();
  const filteredInstances = instances.filter(inst => {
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
  });

  const filteredTemplates = templates.filter(tpl => category === 'all' || tpl.category === category);

  const runningCount = instances.filter(inst => (data.daemonRunning ? inst.state === 'running' : inst.enabled)).length;
  const errorCount = instances.filter(inst => Boolean(inst.error)).length + diagnostics.length;
  const pendingRestartIds = data.running?.restartRequired ?? [];
  const canHotReload = Boolean(data.daemonRunning && data.running?.ready);
  const activeReload = lastReloadResult ?? data.running?.lastReload;
  const credProblems = data.inspected?.credentials?.problems ?? [];
  const credWarnings = data.inspected?.credentials?.warnings ?? [];

  const handleToggleEnabled = async (inst, nextEnabled) => {
    setTogglingId(inst.instanceId);
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(inst.instanceId)}`, {
        method: 'PUT',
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
        setEditing({ instance: { ...inst, enabled: true }, initialError: err.message });
      } else {
        failed(err);
      }
    } finally {
      setTogglingId(null);
    }
  };

  const handleReload = async target => {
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

  return html`
    <${PageHeader}
      title=${t('Apps & accounts', '应用与账号')}
      eyebrow="APPS & ACCOUNTS"
      description=${t('Built-in and external apps share one contract: configure instances, platform accounts, settings, and per-operation permissions.', '内置与外部应用遵循同一套契约：统一管理多平台账号、实例参数、热重载与细粒度接口权限。')}>
      <button class="primary" onClick=${() => setAddingAppId('')}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>
      <button disabled=${!canHotReload || reloadingTarget !== null} onClick=${() => handleReload('all')}>
        <${Icon} name="refresh" />${reloadingTarget === 'all' ? t('Reloading…', '重载中…') : t('Hot-reload all', '全部热重载')}
      </button>
      <a class="button ghost" href="#/models/credentials"><${Icon} name="key" />${t('Credentials ↗', '凭据管理 ↗')}</a>
    <//>

    <datalist id="apps-secret-names">${secretEntries.map(entry => html`<option key=${entry.name} value=${entry.name} />`)}</datalist>

    <div class="stats">
      <${StatTile} label=${t('Configured instances', '应用实例')} value=${instances.length} sub=${t(`${templates.length} templates discovered`, `已发现 ${templates.length} 个应用模板`)} />
      <${StatTile} label=${data.daemonRunning ? t('Running instances', '运行中实例') : t('Enabled in config', '配置中已启用')} kind=${runningCount > 0 ? 'ok' : ''} value=${runningCount} sub=${data.daemonRunning ? t('Live daemon status', '来自常驻进程实时状态') : t('Daemon stopped (offline mode)', '常驻进程未运行（离线编辑）')} />
      <${StatTile} label=${t('Restart pending', '待重启生效')} kind=${pendingRestartIds.length ? 'warn' : ''} value=${pendingRestartIds.length} sub=${pendingRestartIds.length ? html`<a class="small" href="#/overview">${t('Restart daemon ↗', '前往总览页重启 ↗')}</a>` : t('No restart pending', '暂无待重启变更')} />
      <${StatTile} label=${t('Diagnostics & errors', '异常与诊断')} kind=${errorCount ? 'bad' : 'ok'} value=${errorCount} sub=${errorCount ? t('Check banners below', '请查看下方诊断提示') : t('All static manifests healthy', '静态清单与配置均正常')} />
    </div>

    ${data.error ? html`<p class="note error">${t('Configuration error: ', '配置解析错误：')}${data.error} — <a href="#/config">${t('Repair in Configuration ↗', '前往配置页修复 ↗')}</a></p>` : null}
    ${!data.daemonRunning ? html`<p class="note info">${t('Daemon is currently stopped. You can still inspect manifests, add or edit instances, and adjust tool permissions offline (zero external code is executed by the WebUI).', '常驻进程当前未运行。您仍可离线查看静态清单、增删实例、编辑配置与接口权限（管理网页永不执行外部应用代码）。')}</p>` : null}
    ${pendingRestartIds.length ? html`<div class="note warn row between wrap">
      <span>${t('Saved changes on persistent-connection apps require a daemon restart: ', '以下常驻连接型应用的已保存修改需要重启常驻进程生效：')}<strong>${pendingRestartIds.join(', ')}</strong></span>
      <a class="button ghost tiny" href="#/overview">${t('Go to Overview ↗', '去总览页重启 ↗')}</a>
    </div>` : null}
    ${activeReload ? html`<p class=${`note ${activeReload.status === 'failed' ? 'error' : activeReload.status === 'restart_required' ? 'warn' : 'ok'}`} role="status">
      <strong>${t('Last reload', '最近热重载')} (${activeReload.target})</strong> · ${activeReload.status}
      ${activeReload.changed?.length ? ` · ${t('reloaded:', '已重载：')} ${activeReload.changed.join(', ')}` : ''}
      ${activeReload.skippedRestartRequired?.length ? ` · ${t('restart required:', '需重启：')} ${activeReload.skippedRestartRequired.join(', ')}` : ''}
      ${activeReload.reason ? ` · ${activeReload.reason}` : ''}
      ${activeReload.error ? ` · ${activeReload.error}` : ''}
      ${activeReload.status === 'done' ? (activeReload.contextReset ? t(' · Working context renewed.', ' · 工作上下文已更新。') : t(' · Working context kept.', ' · 工作上下文已保留。')) : ''}
    </p>` : null}
    ${credProblems.map(text => html`<p key=${text} class="note error">${text} <a href="#/models/credentials">${t('Fix credentials ↗', '前往设置凭据 ↗')}</a></p>`)}
    ${credWarnings.map(text => html`<p key=${text} class="note warn">${text} <a href="#/models/credentials">${t('Check credentials ↗', '查看凭据 ↗')}</a></p>`)}
    ${diagnostics.map(diag => html`<p key=${`${diag.origin}:${diag.id}`} class="note error"><strong>${t('App discovery issue', '应用发现异常')} (${diag.id}):</strong> ${diag.error}</p>`)}

    <div class="card filter-bar">
      <div class="row between wrap">
        <div class="kind-pills" role="tablist" aria-label=${t('Filter apps by category', '按分类筛选应用')}>
          ${CATEGORIES.map(cat => html`
            <button key=${cat} type="button" role="tab" aria-selected=${category === cat}
              class=${`kind-pill ${category === cat ? 'active' : ''}`}
              onClick=${() => setCategory(cat)}>
              ${categoryLabel(cat)} <span>${countsByCategory[cat] ?? 0}</span>
            </button>
          `)}
        </div>
        <div class="search-field" style="min-width:220px;flex:0 1 280px">
          <${Icon} name="search" />
          <input type="search" placeholder=${t('Filter by ID, name, platform, account…', '按实例 ID、名称、平台或账号搜索…')}
            value=${search} onInput=${event => setSearch(event.currentTarget.value)} />
        </div>
      </div>
    </div>

    ${filteredInstances.length ? html`<div class="apps-grid">
      ${filteredInstances.map(inst => {
        const badge = stateBadge(inst, data.daemonRunning);
        const tpl = templateMap.get(inst.appId);
        const canDelete = Boolean(inst.configured && (inst.traits?.multiInstance || inst.origin === 'unknown'));
        const canHotReloadCard = canHotReload && inst.reloadMode === 'hot' && !inst.removedFromConfig;
        const permsSummary = inst.hasCatalog
          ? (inst.tools.allow === '*' && inst.allowedOperationCount === inst.catalogActionCount
            ? t(`All ${inst.catalogActionCount} ops (*)`, `全部 ${inst.catalogActionCount} 个接口 (*)`)
            : t(`${inst.allowedOperationCount ?? 0} / ${inst.catalogActionCount} ops allowed`, `已允许 ${inst.allowedOperationCount ?? 0} / ${inst.catalogActionCount} 个接口`))
          : inst.toolCount > 0
            ? t(`${inst.toolCount} tool(s)`, `${inst.toolCount} 个工具`)
            : t('No static catalog', '无静态目录');

        return html`<${Card} key=${inst.instanceId} class=${`app-card ${!inst.enabled ? 'is-disabled' : ''} ${inst.error ? 'has-error' : ''}`.trim()}
          title=${html`<span class="plugin-name">
            <${Icon} name=${categoryIcon(inst.category)} />
            <span>
              <span class="app-card-title">${inst.name}</span>
              <small class="muted mono">${inst.instanceId}${inst.instanceId !== inst.appId ? ` · ${inst.appId}` : ''}${inst.version ? ` · v${inst.version}` : ''}</small>
            </span>
          </span>`}
          actions=${!inst.removedFromConfig ? html`
            <${Toggle} value=${inst.enabled} disabled=${togglingId === inst.instanceId}
              label=${inst.enabled ? t('On', '开') : t('Off', '关')}
              onChange=${next => handleToggleEnabled(inst, next)} />
          ` : html`<${Badge} kind="warn">${t('Removed', '已移除')}<//>`}>

          <div class="row wrap app-badge-row">
            <${Badge} kind=${badge.kind}>${badge.text}<//>
            <${Badge} kind=${inst.origin === 'builtin' ? 'info' : 'accent'}>${inst.origin === 'builtin' ? t('Built-in', '内置') : inst.origin === 'external' ? t('External', '外部') : t('Unknown', '未知')}<//>
            <${Badge}>${categoryLabel(inst.category)}<//>
            <${Badge} kind=${inst.reloadMode === 'hot' ? 'ok' : ''}>${inst.reloadMode === 'hot' ? t('Hot-reload', '可热重载') : t('Restart', '需重启')}<//>
            ${inst.essential ? html`<${Badge} kind="info">${t('Essential', '核心')}<//>` : null}
            ${inst.pending && !inst.restartRequired ? html`<${Badge} kind="warn">${t('Pending reload', '待热重载')}<//>` : null}
            ${inst.autoEnabled ? html`<${Badge}>${t('Auto-enabled', '默认启用')}<//>` : null}
          </div>

          ${inst.description ? html`<p class="muted small clamp" style="margin:6px 0 8px">${inst.description}</p>` : null}

          <${CapabilityPermissionBadges} provides=${inst.provides} requires=${inst.requires} permissions=${inst.permissions} />

          <dl class="app-meta-list">
            ${inst.traits?.account || inst.account ? html`
              <div>
                <dt>${t('Account', '平台账号')}</dt>
                <dd class="mono">${inst.account
                  ? `${inst.account.platform}:${inst.account.accountId}`
                  : html`<span class="muted">${inst.traits.account.platform} · ${t('unbound / anonymous', '未绑定（匿名）')}</span>`}</dd>
              </div>
            ` : null}
            ${inst.tokenEnv ? html`
              <div>
                <dt>${t('Credential', '凭据')}</dt>
                <dd class="row wrap" style="gap:6px">
                  <span class="mono">${inst.tokenEnv}</span>
                  ${inst.tokenStatus?.set
                    ? html`<${Badge} kind="ok">✓ ${inst.tokenStatus.source === 'environment' ? t('env', '环境') : t('file', '文件')}<//>`
                    : html`<a href="#/models/credentials"><${Badge} kind="warn">${t('missing', '未设置')}<//></a>`}
                </dd>
              </div>
            ` : null}
            <div>
              <dt>${t('Operations', '工具与权限')}</dt>
              <dd>${permsSummary}</dd>
            </div>
            ${(() => {
              const featureSchema = tpl?.manifest?.configSchema?.properties?.features;
              const featureProps = featureSchema?.type === 'object' && featureSchema.properties ? featureSchema.properties : null;
              const rawFeatures = inst.settings?.features;
              if (!featureProps || !rawFeatures || typeof rawFeatures !== 'object' || Array.isArray(rawFeatures)) return null;
              const entries = Object.entries(featureProps).filter(([, p]) => p?.type === 'boolean');
              if (!entries.length) return null;
              const groupMeta = localizedSchemaMeta(inst.appId, 'features', featureSchema, '');
              return html`
                <div>
                  <dt>${groupMeta.title}</dt>
                  <dd class="row wrap" style="gap:5px">
                    ${entries.map(([fkey, fprop]) => {
                      const fmeta = localizedSchemaMeta(inst.appId, fkey, fprop, 'features');
                      const isOn = rawFeatures[fkey] !== false;
                      return html`<${Badge} key=${fkey} kind=${isOn ? 'ok' : ''}>${fmeta.title}: ${isOn ? t('on', '开') : t('off', '关')}<//>`;
                    })}
                  </dd>
                </div>
              `;
            })()}
          </dl>

          ${inst.error ? html`<p class="note error small" style="margin:8px 0">${inst.error}</p>` : null}

          <div class="row wrap app-card-foot">
            ${!inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" onClick=${() => setEditing({ instance: inst })}>
                <${Icon} name="sliders" />${t('Edit settings', '配置')}
              </button>
            ` : null}
            ${inst.hasCatalog && !inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" onClick=${() => setPermInstance(inst)}>
                <${Icon} name="shield" />${t('Tool permissions', '接口权限')}
              </button>
            ` : null}
            ${data.daemonRunning && inst.state === 'running' && inst.views?.length && !inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" onClick=${() => setViewingInstance(inst)}>
                <${Icon} name="diary" />${t('View', '查看内容')}
              </button>
            ` : null}
            ${canHotReloadCard ? html`
              <button type="button" class="ghost tiny" disabled=${reloadingTarget !== null} onClick=${() => handleReload(inst.instanceId)}>
                <${Icon} name="refresh" />${reloadingTarget === inst.instanceId ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载')}
              </button>
            ` : null}
            ${inst.pending && inst.restartRequired ? html`
              <a class="button ghost tiny" href="#/overview">${t('Restart to apply ↗', '重启生效 ↗')}</a>
            ` : null}
            <span class="spacer"></span>
            ${inst.loadedAt ? html`<span class="muted small">${t('Loaded ', '加载于 ')}${time(inst.loadedAt, false)}</span>` : null}
            ${canDelete ? html`
              <button type="button" class="ghost tiny danger" onClick=${() => setDeleting(inst)} title=${t('Delete instance', '删除实例')}>
                <${Icon} name="trash" />${t('Delete', '删除')}
              </button>
            ` : null}
          </div>
        <//>`;
      })}
    </div>` : html`<${EmptyState} icon=${html`<${Icon} name="apps" />`}
      title=${t('No app instances match', '没有匹配的应用实例')}
      description=${t('Adjust the category or search filter, or add a new app instance from an installed template.', '请调整分类或搜索条件，或点击「添加实例」从可用模板创建新实例。')}
      action=${html`<button class="primary" onClick=${() => { setCategory('all'); setSearch(''); }}>${t('Clear filters', '清除筛选')}</button>`} />`}

    <${Card}
      title=${t('Available App Templates', '可用应用模板')}
      subtitle=${t('Every built-in and external app discovered statically from app.json (zero external code executed).', '所有通过静态 app.json 发现的内置与外部应用模板（管理网页永不执行外部代码）。')}
      actions=${html`<span class="mono small muted">${data.appsDirectory}</span>`}>
      <div class="apps-template-grid">
        ${filteredTemplates.map(tpl => {
          const instanceCount = instances.filter(inst => inst.appId === tpl.id && !inst.removedFromConfig).length;
          return html`<div key=${tpl.id} class="app-template-card">
            <div class="row between wrap">
              <div class="row" style="gap:8px">
                <${Icon} name=${categoryIcon(tpl.category)} />
                <strong>${tpl.manifest.name ?? tpl.id}</strong>
                <span class="mono small muted">${tpl.id}</span>
              </div>
              <div class="row wrap" style="gap:5px">
                <${Badge} kind=${tpl.origin === 'builtin' ? 'info' : 'accent'}>${tpl.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
                <${Badge}>${tpl.traits.multiInstance ? t('Multi-instance', '多实例') : t('Singleton', '单例')}<//>
              </div>
            </div>
            <p class="small muted clamp" style="margin:6px 0 10px">${tpl.manifest.description || t('No description provided.', '暂无说明。')}</p>
            <${CapabilityPermissionBadges} compact provides=${tpl.provides ?? tpl.manifest?.provides} requires=${tpl.requires ?? tpl.manifest?.requires} permissions=${tpl.permissions ?? tpl.manifest?.permissions} />
            ${tpl.catalogError ? html`<p class="note error small" style="margin:0 0 8px">${tpl.catalogError}</p>` : null}
            <div class="row between wrap" style="margin-top:auto">
              <span class="small muted">
                ${tpl.hasCatalog ? t(`${tpl.catalogActionCount} catalog ops`, `${tpl.catalogActionCount} 个目录接口`) : t('Built-in tools', '内置工具')}
                ${' · '}${tpl.traits.reload === 'hot' ? t('Hot-reload', '热重载') : t('Restart', '需重启')}
                ${instanceCount ? ` · ${t(`${instanceCount} active`, `${instanceCount} 个实例`)}` : ''}
              </span>
              ${tpl.traits.multiInstance
                ? html`<button type="button" class="ghost tiny" onClick=${() => setAddingAppId(tpl.id)}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>`
                : html`<button type="button" class="ghost tiny" onClick=${() => handleConfigureSingleton(tpl)}>${instanceCount ? t('Configure', '配置') : t('Enable', '启用')}</button>`}
            </div>
          </div>`;
        })}
      </div>
      <div class="row wrap small muted" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">
        <span>${t('Apps directory:', '外部应用目录：')} <code>${data.appsDirectory}</code></span>
        <span>· ${t('Data directory:', '实例数据目录：')} <code>${data.appsDataDirectory}</code></span>
        <span>· ${t('Reload timeout:', '热重载超时：')} <code>${data.appReloadTimeoutMs} ms</code></span>
        <a href="#/config" class="small">${t('Edit paths in Configuration ↗', '在运行配置中修改路径 ↗')}</a>
      </div>
    <//>

    ${(() => {
      const pkgData = packages.data;
      if (!pkgData) return null;
      const installedIds = new Set((pkgData.installed ?? []).map(item => item.id));
      const available = (pkgData.available ?? []).filter(item => !item.isolatedDependencies);
      const installSource = async source => {
        const target = source.trim();
        if (!target) return;
        setInstallingPkg(target);
        try {
          const res = await api('/api/apps/packages/install', { method: 'POST', body: { source: target } });
          toast(t(`Installed "${res.installed.id}". You can now add an instance above.`, `已安装应用包「${res.installed.id}」，现在可在上方添加实例。`), 'ok');
          setCustomPkgSource('');
          await Promise.all([info.reload(), packages.reload(), refresh?.()]);
        } catch (err) {
          failed(err);
        } finally {
          setInstallingPkg('');
        }
      };
      return html`<${Card}
        title=${t('Official & External App Packages', '官方与外部应用包安装')}
        subtitle=${pkgData.bundledOffline
          ? t('Pre-built official packages are bundled offline — install with one click, or install external .tgz / local packages below.', '官方零依赖应用包已离线预置在客户端内，点击即可零网络一键安装；也可在下方安装外部 .tgz 或本地目录包。')
          : t('Install first-party packages into apps/ or add external .tgz / local directory packages.', '一键将官方包安装到 apps/ 目录，或安装外部 .tgz / 本地目录应用包。')}>
        ${available.length ? html`<div class="apps-template-grid">
          ${available.map(pkg => {
            const isInstalled = installedIds.has(pkg.id);
            const zhMeta = APP_ZH_META[pkg.id];
            const displayName = t(pkg.name || pkg.id, zhMeta?.[0] ?? pkg.name ?? pkg.id);
            const desc = t(pkg.description || '', zhMeta?.[1] ?? pkg.description ?? '');
            return html`<div key=${pkg.id} class="app-template-card">
              <div class="row between wrap">
                <div class="row" style="gap:8px">
                  <${Icon} name=${categoryIcon(pkg.category)} />
                  <strong>${displayName}</strong>
                  <span class="mono small muted">${pkg.id}</span>
                </div>
                <${Badge} kind=${isInstalled ? 'ok' : 'info'}>${isInstalled ? t('Installed', '已安装') : t('Ready offline', '可一键安装')}<//>
              </div>
              <p class="small muted clamp" style="margin:6px 0 10px">${desc || t('Official Qiuyue OS App package.', '秋月 OS 官方应用包。')}</p>
              <div class="row between wrap" style="margin-top:auto">
                <span class="small muted">${categoryLabel(pkg.category)}${pkg.version ? ` · v${pkg.version}` : ''}</span>
                ${isInstalled
                  ? html`<button type="button" class="ghost tiny" onClick=${() => setAddingAppId(pkg.id)}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>`
                  : pkgData.bundledOffline
                    ? html`<button type="button" class="primary tiny" disabled=${Boolean(installingPkg)} onClick=${() => installSource(pkg.id)}>
                        ${installingPkg === pkg.id ? t('Installing…', '安装中…') : t('Install', '一键安装')}
                      </button>`
                    : html`<span class="mono small muted">npm run app:install -- ${pkg.id}</span>`}
              </div>
            </div>`;
          })}
        </div>` : null}
        <form class="row wrap" style="gap:8px;margin-top:14px;padding-top:12px;border-top:1px solid var(--line)" onSubmit=${e => { e.preventDefault(); void installSource(customPkgSource); }}>
          <input type="text" style="flex:1;min-width:240px" value=${customPkgSource} onInput=${e => setCustomPkgSource(e.currentTarget.value)} placeholder=${t('External package path, .tgz archive, or git URL…', '输入外部应用包本地目录、.tgz 压缩包路径或 Git 地址…')} />
          <button type="submit" class="ghost" disabled=${Boolean(installingPkg) || !customPkgSource.trim()}>
            ${installingPkg && installingPkg === customPkgSource.trim() ? t('Installing…', '安装中…') : t('Install external package', '安装外部应用包')}
          </button>
        </form>
      <//>`;
    })()}

    ${data.inspected ? html`<${ContextNote} context=${data.inspected} />` : null}

    ${addingAppId !== null ? html`<${AddInstanceModal}
      templates=${templates}
      takenIds=${takenIds}
      initialAppId=${addingAppId}
      secretMap=${secretMap}
      configHash=${data.configHash}
      onClose=${() => setAddingAppId(null)}
      onCreated=${reloadAllData} />` : null}

    ${editing ? html`<${InstanceEditorModal}
      instance=${editing.instance}
      template=${templateMap.get(editing.instance.appId)}
      secretMap=${secretMap}
      configHash=${data.configHash}
      initialError=${editing.initialError ?? ''}
      onClose=${() => setEditing(null)}
      onSaved=${reloadAllData}
      onOpenPermissions=${inst => setPermInstance(inst)} />` : null}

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
      onClose=${() => setViewingInstance(null)} />` : null}

    ${deleting ? html`<${DeleteInstanceModal}
      instance=${deleting}
      configHash=${data.configHash}
      onClose=${() => setDeleting(null)}
      onDeleted=${reloadAllData} />` : null}
  `;
}

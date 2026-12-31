import { Icon } from '../../icons.js';
import { Badge, html, jsonError, Toggle, t, useRef, useState } from '../../lib.js';
import { generateShortObjectId, APP_ZH_META } from './shared.js';

const { InlineSecretControl } = await import('./account-fields.js' + new URL(import.meta.url).search);

function formatMsHint(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `= ${ms / 3_600_000}${t('h', ' 小时')}`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `= ${ms / 60_000}${t('m', ' 分钟')}`;
  if (ms >= 1000) return `= ${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}${t('s', ' 秒')}`;
  return '';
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

// The enclosing save/create action must know when a visible draft cannot be
// represented by the last valid settings object, including in nested fields.
export function useJsonValidation() {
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
      <div class="row wrap app-array-actions">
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
export function SchemaFields({ validation, primaryCredential, appId = '', schema, defaults, value, onChange, secretCtx, prefix = 'schema', parentKey = '' }) {
  const [draftTexts, setDraftTexts] = useState({});
  const [resetTicks, setResetTicks] = useState({});
  if (!schema || typeof schema !== 'object' || !schema.properties) return null;
  // Accept retired settings in saved profiles without offering an ineffective control.
  const entries = Object.entries(schema.properties).filter(([, prop]) => !(prop?.deprecated === true && prop.readOnly === true));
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
        ${meta.description ? html`<p class="muted small app-schema-description">${meta.description}</p>` : null}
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

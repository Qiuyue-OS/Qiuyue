import { useSection, useUnsavedChanges } from '../navigation.js';
import { Choice } from '../choice.js';
import { Icon } from '../icons.js';
import { DesktopSettings } from '../desktop-settings.js';
import { ContributedFields } from './apps/contributed-fields.js';
import { api, Card, confirmAction, ConfigField, html, jsonError, Loading, PageHeader, SaveBar, t, Tabs, toast, useConfigDraft, useState } from '../lib.js';

const timeZones = Intl.supportedValuesOf?.('timeZone') ?? ['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'America/New_York', 'America/Los_Angeles'];

function timeZoneOptions(form) {
  const system = form.state.data?.systemTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  // UTC and aliases already in the configuration may be absent from the browser's list.
  const zones = new Set(['UTC', system, ...timeZones]);
  const current = form.get('timeZone');
  if (typeof current === 'string' && current) zones.add(current);
  return [
    ['', t(`System (${system})`, `跟随系统（${system}）`)],
    ...Array.from(zones, zone => [zone, zone]),
  ];
}

/** The configuration sections that have no page of their own; apps, accounts, and model endpoints live on theirs. */
const generalSections = form => [
  ['identity', t('Identity & language', '主体身份与语言'), [
    {
      path: 'identity.name',
      label: t('Display name', '数字生命显示名'), wide: true,
      placeholder: t('Digital Life', '数字生命'),
      help: t('Shown across the panel. The core persona is managed separately.', '在控制面板中显示，核心人格可单独编辑。'),
    },
    { path: 'uiLanguage', type: 'select', label: t('Interface language', '界面语言'), options: [['en', 'English'], ['zh', '中文']] },
    { path: 'timeZone', type: 'select', select: Choice, defaultValue: '', options: timeZoneOptions(form), label: t('Time zone (IANA)', '时区（IANA）'),
      help: t('Used for chat timestamps, calendar rhythm, and daily call limits.', '用于聊天时间、日程节律与每日调用上限统计。') },
  ]],
  ['life', t('Autonomous life', '自主生活'), [
    { path: 'life.allowFiction', type: 'bool', label: t('Allow fictional daily life', '允许虚构日常'), warn: t('Changing this starts a fresh working context.', '修改后将重建工作上下文。') },
    { path: 'life.freeTime.enabled', type: 'bool', label: t('Offer free time when chats go quiet', '聊天安静时提供空闲时间') },
    { path: 'life.freeTime.perDay', type: 'int', min: 1, label: t('Free-time wakes per day', '每天空闲唤醒次数') },
  ]],
  ['policies', t('Conversation policies', '会话策略与过滤'), [
    { path: 'policies.conversations', type: 'json', label: t('Per-conversation rules', '分会话参与策略'), help: t('Group participation uses an exact match first, then the most specific pattern, conversation type and finally *. The default is normal. addressed-only limits waking. Only observe-only blocks outgoing social actions.', '群聊参与优先匹配完整标识，其次是最具体的通配规则、会话类型和 *，默认为 normal。addressed-only 限制唤醒，只有 observe-only 会阻止对外发言和互动。') },
    { path: 'policies.ignoredActors', type: 'list', label: t('Ignored accounts', '忽略的账号'), help: t('Enter one canonical person reference per line, such as telegram:user:123. Incoming messages from these accounts are saved but won’t wake thoughts, even when addressed.', '每行输入一个完整人物标识，例如 telegram:user:123。这些账号的消息仍会保存，即使点名也不会唤醒思考。') },
  ]],
];

function fadingGroup(heading, description, fields) {
  return fields.map(field => ({ heading, description, type: 'number', min: 0, ...field }));
}

const advancedSections = () => [
  ['limits', t('Pace and limits', '节奏与限额'), [
    { path: 'limits.batchSize', type: 'int', label: t('Events per observation', '每次观察的事件数') },
    { path: 'limits.debounceMs', type: 'ms', label: t('Quiet before thinking (ms)', '开始思考前的静默（毫秒）'), help: t('0 starts at once. Used for private chats and direct mentions.', '0 表示立即开始，用于私聊与直接 @ 提及。') },
    { path: 'limits.maxDelayMs', type: 'ms', label: t('Longest wait before thinking (ms)', '开始思考前最长等待（毫秒）') },
    { path: 'limits.groupDebounceMs', type: 'ms', label: t('Unaddressed group quiet wait (ms)', '未 @ 群聊静默防抖（毫秒）'), help: t('Optional longer debounce for unaddressed group chatter; unset follows debounceMs.', '可选，针对未 @ TA 的群聊闲聊延长防抖以减少碎轮次；留空则跟随 debounceMs。') },
    { path: 'limits.groupMaxDelayMs', type: 'ms', label: t('Unaddressed group max wait (ms)', '未 @ 群聊最长等待（毫秒）'), help: t('Optional upper bound for unaddressed group batching; unset follows maxDelayMs.', '可选，未 @ 群聊合批的最长等待时间；留空则跟随 maxDelayMs。') },
    { path: 'limits.ambientDelayMs', type: 'ms', label: t('Ambient events wait (ms)', '次要事件等待（毫秒）'), help: t('How long typing notices and reactions wait before being observed alone.', '“正在输入”、表情回应等次要事件在单独被观察前最多等待多久。') },
    { path: 'limits.maxPreemptions', type: 'int', label: t('Preemptions in a row', '连续打断次数'), help: t('0 turns preemption off.', '0 表示关闭打断。') },
    { path: 'limits.tickMs', type: 'ms', label: t('Scheduler tick (ms)', '调度间隔（毫秒）') },
    { path: 'limits.modelCallsPerDay', type: 'int', nullable: true, label: t('Model calls per day', '每日模型调用上限'), help: t('Counted by the configured timeZone day.', '按配置的时区自然日计算。') },
    { path: 'limits.actionsPerHour', type: 'int', nullable: true, label: t('Actions per hour', '每小时行动上限') },
    { path: 'limits.runTimeoutMs', type: 'ms', nullable: true, label: t('Thought timeout (ms)', '单次思考超时（毫秒）') },
    { path: 'limits.modelIdleTimeoutMs', type: 'ms', nullable: true, label: t('Wait for model data (ms)', '等待模型数据（毫秒）'), help: t('Defaults to 2 minutes. Each chunk resets the wait. Increase it if a local model is slow to start.', '默认 2 分钟。每次收到数据后重新计时。本地模型启动慢时可调大。') },
    { path: 'limits.toolTimeoutMs', type: 'ms', nullable: true, label: t('App tool timeout (ms)', '应用工具超时（毫秒）'), help: t('Defaults to 5 minutes per call, including calls to other apps. Background drawing continues.', '每次调用默认 5 分钟，包含调用其他应用的时间。后台绘图会继续。') },
    { path: 'limits.maxTurnsPerRun', type: 'int', nullable: true, label: t('Turns per thought', '每次思考的轮数上限') },
    { path: 'limits.maxImages', type: 'int', label: t('Images per observation', '每次观察的图片数') },
    { path: 'limits.maxMedia', type: 'int', label: t('Voice messages per observation', '每次观察的语音数'), help: t('Heard unasked by a model that takes audio; 0 leaves every one to be played on request.', '支持音频的模型会自动听到；0 表示全部改为按需播放。') },
    { path: 'limits.maxMediaBytes', type: 'int', label: t('Max audio/video chunk (bytes)', '单段音视频大小上限（字节）') },
    { path: 'limits.maxMediaSeconds', type: 'int', label: t('Max audio/video chunk (seconds)', '单段音视频时长上限（秒）') },
    { path: 'limits.maxVideoStills', type: 'int', label: t('Stills per video segment', '视频每段的静帧数'), help: t('Shown in place of a video to a model that takes none; 0 shows none.', '模型不收视频时改看静帧；0 表示不给静帧。') },
    { path: 'limits.contextTokens', type: 'int', label: t('Context window used (tokens)', '使用的上下文窗口（tokens）') },
    { path: 'limits.outputReserveTokens', type: 'int', label: t('Output reserve (tokens)', '输出预留（tokens）') },
    { path: 'limits.contextSafetyTokens', type: 'int', label: t('Safety margin (tokens)', '安全余量（tokens）') },
  ]],
  ['budgets', t('Context & memory budgets', '上下文与记忆预算'), [
    { path: 'compaction.keepRecentTokens', type: 'int', label: t('Recent tokens kept', '保留最近的 tokens') },
    { path: 'compaction.summaryMaxTokens', type: 'int', label: t('Summary length limit (tokens)', '摘要长度上限（tokens）') },
    { path: 'compaction.retries', type: 'int', min: 0, max: 3, label: t('Compaction retries', '压缩重试次数') },
    { path: 'compaction.idleRatio', type: 'number', step: 0.01, label: t('Compact when idle above (ratio)', '空闲时整理阈值（比例）') },
    { path: 'compaction.idleAfterMs', type: 'ms', label: t('Idle after (ms)', '空闲判定（毫秒）') },
    { path: 'memory.retentionDays', type: 'int', label: t('Raw records kept (days)', '原始记录保留（天）') },
    { path: 'memory.recallLimit', type: 'int', label: t('Recall results', '回忆结果数') },
    { path: 'memory.recentEvents', type: 'int', label: t('Recent events in a snapshot', '快照中的最近事件数') },
    { path: 'memory.reflectionEveryEvents', type: 'int', label: t('Review every N events', '每多少事件整理一次记忆') },
    { path: 'memory.reflectionMaxHours', type: 'int', label: t('Review at least every N hours', '最长复盘间隔（小时）') },
    { path: 'memory.experienceChars', type: 'int', label: t('Characters per experience', '每条经历的字数上限') },
    { path: 'memory.revisitBatch', type: 'int', label: t('Revisit batch size (0 = off)', '旧经历回看每批条数（0 为关闭）') },
    { path: 'development.entryChars', type: 'int', label: t('Characters per entry', '每条习惯、惯例或印象字数上限') },
    { path: 'development.scopeChars', type: 'int', label: t('Characters per scope', '每个范围的字数上限') },
    { path: 'development.personChars', type: 'int', label: t('Characters about a person in a thought', '每人随思考提供的印象字数') },
    { path: 'development.people', type: 'int', label: t('Impressions in view', '同时提供的印象数') },
    { path: 'development.recordLines', type: 'int', label: t('Chat record lines per read', '每次读取的聊天记录行数') },
  ]],
  ['fading', t('Memory fading', '记忆曲线'), [
    ...fadingGroup(t('Half-life by importance', '按重要度设置半衰期'), t(
      'After one half-life, memory strength falls to half. Use positive days, including fractions. Higher importance must have the same or a longer half-life. Fading leaves original records intact.',
      '经过一个半衰期，经历的记忆强度降至一半。天数须为正数，可以填小数。重要度越高，半衰期应相同或更长。淡忘会保留原始记录。'), [
      { path: 'memory.fading.lowHalfLifeDays', label: t('Importance 1–3 (days)', '重要度 1–3（天）') },
      { path: 'memory.fading.normalHalfLifeDays', label: t('Importance 4–6 (days)', '重要度 4–6（天）') },
      { path: 'memory.fading.highHalfLifeDays', label: t('Importance 7–8 (days)', '重要度 7–8（天）') },
      { path: 'memory.fading.veryHighHalfLifeDays', label: t('Importance 9–10 (days)', '重要度 9–10（天）') },
      { path: 'memory.fading.understandingMultiplier', min: 1, label: t('Understanding and impression multiplier', '长期理解和人物印象的半衰期倍数'),
        help: t('Multiply the duration above by at least 1.', '将对应的半衰期乘以此值，最小为 1。') },
      { path: 'memory.fading.maxHalfLifeDays', label: t('Maximum half-life (days)', '半衰期上限（天）'),
        help: t('At least the longest initial half-life times the multiplier.', '至少为最长初始半衰期与倍数的乘积。') },
    ]),
    ...fadingGroup(t('Reinforcement', '记忆强化'), t(
      'Larger weights increase the half-life more after a spaced reminder. Automatic display alone has no effect.',
      '间隔一段时间后，同一条记忆得到强化时，权重越大，半衰期延长得越多。仅自动展示不会强化记忆。'), [
      { path: 'memory.fading.useWeight', max: 1, label: t('Deliberate use weight (0–1)', '主动查阅后引用的权重（0–1）') },
      { path: 'memory.fading.confirmationWeight', max: 1, label: t('New evidence weight (0–1)', '独立新证据的权重（0–1）') },
      { path: 'memory.fading.reinforcementGapHours', label: t('Minimum gap (hours)', '最短强化间隔（小时）') },
      { path: 'memory.fading.weakenFactor', max: 1, label: t('Strength kept after manual weakening', '手动淡化后的剩余强度比例'),
        help: t('Between 0 and 1, exclusive. For example, 0.2 keeps 20%.', '大于 0 且小于 1。例如 0.2 表示保留当前强度的 20%。') },
    ]),
    ...fadingGroup(t('Recall detail', '回忆清晰度'), t(
      'Set increasing thresholds above 0 up to 1, from cue to summary to full entry. Below the cue threshold a memory stays dormant until a specific reminder or deliberate lookup.',
      '线索、大意、全文的阈值须依次升高，均大于 0 且不超过 1。低于线索阈值时，记忆会沉寂，仍可由具体提示唤起或主动查阅。'), [
      { path: 'memory.fading.cueThreshold', max: 1, label: t('Cue threshold', '线索阈值') },
      { path: 'memory.fading.summaryThreshold', max: 1, label: t('Summary threshold', '大意阈值') },
      { path: 'memory.fading.fullThreshold', max: 1, label: t('Full entry threshold', '全文阈值') },
    ]),
    ...fadingGroup(t('Ranking', '回忆排序'), t(
      'These weights affect how relevant matches are ordered. Memories remain available by ID.',
      '以下权重影响相关记忆的排列顺序，仍可按 ID 直接查阅。'), [
      { path: 'memory.fading.recallWeightFloor', max: 1, label: t('Spontaneous recall weight floor (0–1)', '自然回忆权重下限（0–1）'),
        help: t('Higher values reduce the ranking penalty for faint memories.', '数值越高，淡忘对排序的影响越小。') },
      { path: 'memory.fading.deliberateWeight', max: 1, label: t('Familiarity in deliberate search (0–1)', '主动检索时的熟悉度权重（0–1）'),
        help: t('Higher values favor familiar entries.', '数值越高，越优先展示熟悉的记忆。') },
    ]),
  ]],
  ['webui', t('WebUI & apps runtime', '管理网页与应用目录'), [
    { path: 'webui.host', label: t('Listening address', '监听地址'), help: t('127.0.0.1 keeps it on this machine; reach it through an SSH tunnel.', '127.0.0.1 只在本机可访问，远程请用 SSH 隧道。') },
    { path: 'webui.port', type: 'int', label: t('Port', '端口') },
    { path: 'webui.tokenEnv', label: t('Credential name', '凭据名称'), help: t('When unset, each start prints a new token.', '未设置时每次启动打印一个新令牌。') },
    { path: 'webui.service', label: t('systemd user unit', 'systemd 用户服务名'), help: t('Lets this page start, stop, and restart the daemon.', '设置后网页可以启停、重启常驻进程。') },
    { path: 'appsDirectory', label: t('External apps directory', '外部应用目录'), placeholder: 'apps' },
    { path: 'appsDataDirectory', label: t('App data directory', '应用数据目录'), placeholder: 'data/apps' },
    { path: 'appReloadTimeoutMs', type: 'ms', min: 100, max: 900000, label: t('Hot-reload timeout (ms)', '热重载超时（毫秒）') },
  ]],
  ['files', t('File paths', '文件路径'), [
    { path: 'credentialsFile', label: t('Credential file', '凭据文件'), help: t('Defaults to credentials.json beside config.json.', '默认是 config.json 旁边的 credentials.json。') },
    { path: 'database', label: t('Database', '数据库') },
    { path: 'socket', label: t('Management socket', '管理套接字') },
    { path: 'personaFile', label: t('Persona file', '人格文件') },
  ]],
];

function RawEditor({ form, refresh }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = form.draft ? JSON.stringify(form.draft, null, 2) : form.state.data.text;
  const entry = form.buffers.raw;
  const text = entry?.text ?? current;
  useUnsavedChanges(Boolean(!form.raw && entry));
  const edit = value => {
    setError('');
    form.buffer('raw', value === current ? null : {
      text: value, base: entry?.base ?? current,
      error: t('Apply or discard the JSON edit first.', '请先应用或放弃原始 JSON 的修改。'),
    });
  };
  const apply = async () => {
    if (busy) return;
    let parsed;
    try { parsed = JSON.parse(text); } catch (problem) { setError(jsonError(problem)); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError(t('Configuration must be a JSON object.', '请填写完整的 JSON 对象。'));
      return;
    }
    if (entry?.base !== current && !await confirmAction(t('Other fields have changed. Replace the draft with this JSON?', '表单已修改，用当前 JSON 替换整份草稿？'))) return;
    setError('');
    if (form.raw) {
      form.replace(parsed);
      toast(t('Applied to the draft. Review to save.', '已应用到草稿，检查后即可保存。'));
      return;
    }
    // A damaged file has no valid form draft. Validate the entire repair before replacing it.
    setBusy(true);
    try {
      const check = await api('/api/config/check', { method: 'POST', body: { raw: parsed }, timeout: 20_000 });
      if (!check.valid) { setError(check.error); return; }
      const result = await api('/api/config', { method: 'PUT', body: { raw: parsed, hash: form.hash, secretRevision: form.credentialRevision }, timeout: 30_000 });
      form.accept(parsed, result);
      form.buffer('raw', null);
      refresh?.();
      toast(t('Configuration repaired.', '配置已修复。'), 'ok');
    } catch (problem) { if (!form.revisionReview.reject(problem)) setError(problem.message); }
    finally { setBusy(false); }
  };
  return html`<${Card} title=${t('Raw JSON', '原始 JSON')} actions=${html`
    ${entry ? html`<button class="ghost" disabled=${busy} onClick=${() => edit(current)}>${t('Reset text', '撤销文本修改')}</button>` : null}
    <button class="primary" onClick=${apply} disabled=${busy || !entry || form.revisionReview.blocked || form.secrets.loading}>${busy ? t('Saving…', '保存中…') : form.raw ? t('Apply to draft', '应用到草稿') : t('Check and save', '检查并保存')}</button>`}>
    <p class="muted small">${t('This JSON replaces the entire configuration when saved.', '保存时将用这份 JSON 替换全部配置。')}</p>
    ${error ? html`<p class="note error" role="alert">${error}</p>` : null}
    <textarea aria-label=${t('Configuration JSON', '配置 JSON')} class="mono editor" spellcheck="false" value=${text}
      disabled=${busy} onInput=${event => edit(event.currentTarget.value)}></textarea>
  <//>`;
}

export function ConfigPage({ sections, overview, refresh, subtab, repairOnly = false }) {
  const form = useConfigDraft();
  useUnsavedChanges(form.dirty);

  const hasDesktop = Boolean(overview?.desktop?.managed || overview?.desktop?.desktop);
  const general = generalSections(form);
  const advanced = advancedSections();
  const all = [...general, ...advanced];
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const matches = (...terms) => terms.some(value => typeof value === 'string' && value.toLowerCase().includes(needle));
  const appGroups = (form.state.data?.appSettings ?? []).flatMap(source => {
    const { instanceId, appId, manifest } = source;
    const entry = form.draft?.apps?.[instanceId];
    // The raw editor can remove or reassign an instance while this page is open.
    if ((entry?.app ?? instanceId) !== appId || (entry === undefined && manifest.traits?.multiInstance)) return [];
    return manifest.contributes.settings.map(contribution => {
      const title = t(contribution.title.en, contribution.title.zh);
      const matching = !needle || matches(title, instanceId, appId) || contribution.fields.some(field => {
        const prop = manifest.configSchema.properties[field];
        const zh = manifest.management?.fieldsZh?.[field];
        return matches(field, prop.title, prop.description, zh?.title, zh?.description);
      });
      return { source, title, contribution, matching };
    });
  });
  const [section, navigate] = useSection('config', subtab === 'locale' ? 'identity' : subtab, [
    ...all.map(([id]) => id), ...(hasDesktop ? ['desktop'] : []), ...(appGroups.length ? ['app-settings'] : []), 'raw',
  ], repairOnly ? 'raw' : undefined);
  const setSection = next => { setSearch(''); navigate(next); };
  const groups = all.map(([id, title, fields]) => [id, title, fields.filter(field =>
    !needle || matches(title, field.heading, field.description, field.path, field.label, field.help, field.warn))]);
  const showDesktop = hasDesktop && (needle ? matches(
    t('Desktop settings', '桌面设置'), t('Network proxy', '网络代理'), t('Check for updates', '检查更新'),
    'proxyMode', 'manualProxyUrl', 'ffmpeg', t('Data folder', '数据目录'),
    overview.desktop.desktop ? t('Launch at login · Start the service · autoStartDaemon · vault', '登录时启动 · 开机启动 · 自动启动服务 · autoStartDaemon · 凭据库') : '',
  ) : section === 'desktop');
  const matchCount = groups.reduce((count, [, , fields]) => count + fields.length, Number(showDesktop))
    + appGroups.filter(group => group.matching).length;
  const selected = needle ? '' : section;
  const title = t('Configuration', '运行配置');
  if (overview?.onboarding?.configExists === false) return html`<${PageHeader} title=${title} />${sections}<div class="note"><a href="#/overview">${t('Set up your configuration first', '先到总览创建配置')}</a></div>`;
  if (!form.state.data) return html`<${PageHeader} title=${title} />${sections}<${Loading} state=${form.state} />`;
  const tab = section === 'raw' ? 'raw' : 'form';
  const isAdvancedActive = advanced.some(([id]) => id === selected);
  return html`
    <${PageHeader} title=${title} description=${selected !== 'desktop' && t('Restart to apply file changes. Reset a field with ↺.', '文件修改在重启后生效，点 ↺ 恢复默认值。')}>
      ${form.raw && tab === 'form' ? html`<div class="search-field config-search">
        <${Icon} name="search" />
        <input type="search" aria-label=${t('Search settings', '搜索配置项')} placeholder=${t('Search settings…', '搜索配置项或字段名…')} value=${search}
          onInput=${event => setSearch(event.currentTarget.value)} />
      </div>` : null}
    <//>
    ${sections}
    ${form.error ? html`<p class="note error">${t('The configuration on disk does not load: ', '磁盘上的配置无法加载：')}${form.error}</p>` : null}
    ${form.raw ? html`<${Tabs} value=${tab} onChange=${next => setSection(next === 'form' ? 'identity' : 'raw')}
      tabs=${[['form', t('Settings', '配置项')], ['raw', t('Raw JSON', '原始 JSON')]]} />` : null}
    <div hidden=${!form.raw || tab !== 'form'} class="config-layout">
      <nav class="toc" aria-label=${t('Configuration groups', '配置分类')}>
        <div class="toc-group-label">${t('General', '常用设置')}</div>
        ${general.map(([id, title]) => html`<button key=${id} class=${selected === id ? 'active' : ''} aria-pressed=${selected === id} onClick=${() => setSection(id)}>${title}</button>`)}
        ${hasDesktop ? html`<button key="desktop" class=${selected === 'desktop' ? 'active' : ''} aria-pressed=${selected === 'desktop'} onClick=${() => setSection('desktop')}>${t('Desktop', '桌面客户端')}</button>` : null}
        ${appGroups.length > 0 && html`<button class=${selected === 'app-settings' ? 'active' : ''} aria-pressed=${selected === 'app-settings'} onClick=${() => setSection('app-settings')}>${t('App settings', '应用设置')}</button>`}
        <details class="toc-advanced" open=${isAdvancedActive}>
          <summary class="toc-group-label">${t('Advanced', '高级调优')}</summary>
          <div class="toc-sub">
            ${advanced.map(([id, title]) => html`<button key=${id} class=${selected === id ? 'active' : ''} aria-pressed=${selected === id} onClick=${() => setSection(id)}>${title}</button>`)}
          </div>
        </details>
      </nav>
      <div class="stack config-results">
        ${needle ? html`<div class="row between" role="status">
          <strong>${t(`${matchCount} matching settings`, `找到 ${matchCount} 个配置项`)}</strong>
          <button class="ghost tiny" onClick=${() => setSearch('')}>${t('Clear search', '清除搜索')}</button>
        </div>` : null}
        ${groups.map(([id, title, filtered]) => {
          return html`<section key=${id} hidden=${needle ? !filtered.length : section !== id}>
            <${Card} title=${title} actions=${id === 'policies' && html`
              <a class="button ghost" href="#/participation"><${Icon} name="people" />${t('Group participation', '群聊参与')}</a>`}>
              <div class="fields">${filtered.sort((a, b) => Number(b.type === 'bool') - Number(a.type === 'bool'))
                .flatMap((field, index, fields) => {
                  const input = html`<${ConfigField} key=${field.path} form=${form} ...${field} />`;
                  if (!field.heading || field.heading === fields[index - 1]?.heading) return [input];
                  return [html`<div key=${field.heading} class="field wide">
                    <strong>${field.heading}</strong><span class="field-help">${field.description}</span>
                  </div>`, input];
                })}
              </div>
            <//>
          </section>`;
        })}
        ${hasDesktop ? html`<section key="desktop" hidden=${!showDesktop}><${DesktopSettings} active=${showDesktop} desktop=${overview.desktop} refresh=${refresh} /></section>` : null}
        ${form.draft && appGroups.map(({ source, title, contribution, matching }) => html`
          <section key=${source.instanceId + ':' + contribution.id} hidden=${needle ? !matching : section !== 'app-settings'}>
            <${Card} title=${title} actions=${html`<span class="muted mono">${source.instanceId}</span>`}>
              <${ContributedFields} form=${form} ...${source} contribution=${contribution} />
            <//>
          </section>`)}
      </div>
    </div>
    <div hidden=${Boolean(form.raw) && tab !== 'raw'}><${RawEditor} form=${form} refresh=${refresh} /></div>
    <${SaveBar} form=${form} onSaved=${() => refresh?.()} />`;
}

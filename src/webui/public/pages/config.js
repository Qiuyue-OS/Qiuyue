import { useSection, useUnsavedChanges } from '../navigation.js';
import { Icon } from '../icons.js';
import {
  getDesktopAutostart,
  isDesktopShell,
  openDataDir,
  openExternalUrl,
  setDesktopAutostart,
} from '../desktop-bridge.js';
import { api, Badge, Card, ConfigField, failed, html, Loading, PageHeader, SaveBar, t, Tabs, Toggle, toast, useConfigDraft, useEffect, useState } from '../lib.js';

/** The configuration sections that have no page of their own; apps, accounts, and model endpoints live on theirs. */
const generalSections = () => [
  ['identity', t('Identity & language', '主体身份与语言'), [
    {
      path: 'identity.name',
      label: t('Display name', '数字生命显示名'), wide: true,
      placeholder: t('Digital Life', '数字生命'),
      help: t('Shown across the panel. The core persona is managed separately.', '在控制面板中显示，核心人格可单独编辑。'),
    },
    { path: 'uiLanguage', type: 'select', label: t('Interface language', '界面语言'), options: [['en', 'English'], ['zh', '中文']], help: t('Restart after changing.', '修改后重启生效。') },
    { path: 'timeZone', label: t('Time zone (IANA)', '时区（IANA）'), placeholder: 'Asia/Shanghai', help: t('Used for chat timestamps, calendar rhythm, and daily call limits.', '用于聊天时间、日程节律与每日调用上限统计。') },
  ]],
  ['life', t('Autonomous life', '自主生活'), [
    { path: 'life.enabled', type: 'bool', label: t('Life on at first start', '首次启动时开启自主生活'), help: t('Only the first start reads this; afterwards use the switch on Overview.', '只在第一次启动时读取；之后用总览页的开关。') },
    { path: 'life.allowFiction', type: 'bool', label: t('Allow fictional daily life', '允许虚构日常'), warn: t('Part of the system prompt: changing it starts a fresh context.', '属于系统提示词：修改后上下文会重新开始。') },
    { path: 'life.minWakeMs', type: 'ms', label: t('Shortest wake interval (ms)', '最短唤醒间隔（毫秒）') },
    { path: 'life.freeTime.enabled', type: 'bool', label: t('Offer free time when chats go quiet', '聊天安静时提供空闲时间') },
    { path: 'life.freeTime.quietMinMs', type: 'ms', label: t('Quiet at least (ms)', '安静至少（毫秒）'), help: t('Each quiet stretch lasts a random time between these two.', '每次安静的时长在这两个值之间随机。') },
    { path: 'life.freeTime.quietMaxMs', type: 'ms', label: t('Quiet at most (ms)', '安静至多（毫秒）') },
    { path: 'life.freeTime.gapMs', type: 'ms', label: t('Gap from other life wakes (ms)', '与其他生活唤醒的间隔（毫秒）') },
    { path: 'life.freeTime.perDay', type: 'int', label: t('Free-time wakes per day', '每天空闲唤醒次数') },
  ]],
];

const advancedSections = () => [
  ['policies', t('Conversation policies', '会话策略与过滤'), [
    { path: 'policies.conversations', type: 'json', label: t('Per-conversation rules', '分会话参与策略'), help: t('Set participation mode per chat or wildcard (normal / addressed-only / observe-only).', '按会话或通配符设置参与模式（normal / addressed-only / observe-only）。') },
    { path: 'policies.ignoredActors', type: 'list', label: t('Ignored noisy actors', '静默忽略的账号（机器人等）'), help: t('Account IDs (one per line) whose messages are saved without waking thoughts.', '每行一个平台账号 ID；其消息仍会保存，但不会触发思考。') },
  ]],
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
    { path: 'systemPromptFile', label: t('System prompt file', '系统提示词文件') },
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
    try { parsed = JSON.parse(text); } catch (problem) { setError(problem.message); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError(t('Configuration must be a JSON object.', '请填写完整的 JSON 对象。'));
      return;
    }
    if (entry?.base !== current && !confirm(t('Other fields have changed. Replace the draft with this JSON?', '表单已修改，用当前 JSON 替换整份草稿？'))) return;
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
      const result = await api('/api/config', { method: 'PUT', body: { raw: parsed, hash: form.hash }, timeout: 30_000 });
      form.accept(parsed, result);
      form.buffer('raw', null);
      refresh?.();
      toast(t('Configuration repaired.', '配置已修复。'), 'ok');
    } catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  };
  return html`<${Card} title=${t('Raw JSON', '原始 JSON')} actions=${html`
    ${entry ? html`<button class="ghost" disabled=${busy} onClick=${() => edit(current)}>${t('Reset text', '撤销文本修改')}</button>` : null}
    <button class="primary" onClick=${apply} disabled=${busy || !entry}>${busy ? t('Saving…', '保存中…') : form.raw ? t('Apply to draft', '应用到草稿') : t('Check and save', '检查并保存')}</button>`}>
    <p class="muted small">${t('All fields are included. Keep any settings you still use.', '这里包含全部配置，请保留仍在使用的字段。')}</p>
    ${error ? html`<p class="note error" role="alert">${error}</p>` : null}
    <textarea aria-label=${t('Configuration JSON', '配置 JSON')} class="mono editor" spellcheck="false" value=${text}
      disabled=${busy} onInput=${event => edit(event.currentTarget.value)}></textarea>
  <//>`;
}

function DesktopEnvironmentCard({ overview, refresh }) {
  const desktop = overview?.desktop;
  if (!desktop?.managed && !desktop?.desktop) return null;
  const [proxyMode, setProxyMode] = useState(desktop.proxy?.mode || 'system');
  const [manualProxyUrl, setManualProxyUrl] = useState(desktop.proxy?.manualProxyDisplay || '');
  const [autoStartDaemon, setAutoStartDaemon] = useState(desktop.settings?.autoStartDaemon !== false);
  const [osAutostart, setOsAutostart] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState(null);
  const inShell = isDesktopShell();

  useEffect(() => {
    setProxyMode(desktop.proxy?.mode || 'system');
    setManualProxyUrl(desktop.proxy?.manualProxyDisplay || '');
    setAutoStartDaemon(desktop.settings?.autoStartDaemon !== false);
  }, [desktop.proxy?.mode, desktop.proxy?.manualProxyDisplay, desktop.settings?.autoStartDaemon]);

  useEffect(() => {
    if (!inShell) return;
    getDesktopAutostart().then(setOsAutostart).catch(() => {});
  }, [inShell]);

  const saveSettings = async () => {
    setSaving(true);
    try {
      const res = await api('/api/desktop/settings', {
        method: 'PUT',
        body: { proxyMode, manualProxyUrl: manualProxyUrl.trim(), autoStartDaemon, preserveCredentials: true },
      });
      toast(res.proxyRestartScheduled
        ? t('Proxy saved. The daemon will restart when idle. See Overview for progress.', '代理已保存，常驻进程将在空闲后重启。可在总览查看进度。')
        : t('Desktop settings saved.', '桌面端设置已保存。'), 'ok');
      await refresh?.();
    } catch (err) {
      failed(err);
    } finally {
      setSaving(false);
    }
  };

  const toggleOsAutostart = async enabled => {
    try {
      await setDesktopAutostart(enabled);
      setOsAutostart(enabled);
      toast(enabled ? t('Launch on login enabled.', '已开启开机自动启动。') : t('Launch on login disabled.', '已关闭开机自动启动。'), 'ok');
    } catch (err) {
      failed(err);
    }
  };

  const checkUpdates = async () => {
    setCheckingUpdate(true);
    try {
      const info = await api('/api/desktop/updates?force=1');
      setUpdateResult(info);
      if (info?.error) toast(info.error, 'warn');
      else if (info?.updateAvailable) toast(t(`New version v${info.latestVersion} available!`, `发现新版本 v${info.latestVersion}！`), 'ok');
      else toast(t(`You are on the latest version (v${info.currentVersion}).`, `当前已是最新版本（v${info.currentVersion}）。`), 'ok');
    } catch (err) {
      failed(err);
    } finally {
      setCheckingUpdate(false);
    }
  };

  return html`<${Card}
    title=${t('Desktop & Proxy', '桌面客户端与代理')}
    actions=${html`
      <div class="row wrap" style="gap:8px">
        ${inShell ? html`<button type="button" class="ghost tiny" onClick=${() => void openDataDir()}>${t('Open data folder', '打开数据目录')}</button>` : null}
        <button type="button" class="ghost tiny" disabled=${checkingUpdate} onClick=${checkUpdates}>${checkingUpdate ? t('Checking…', '检查中…') : t('Check for updates', '检查更新')}</button>
      </div>
    `}>
    <div class="fields">
      <div class="field">
        <label for="desktop-proxy-mode">${t('Network proxy', '网络代理')}</label>
        <select id="desktop-proxy-mode" value=${proxyMode} onChange=${e => setProxyMode(e.currentTarget.value)}>
          <option value="system">${t('Follow system proxy', '跟随系统代理')}</option>
          <option value="manual">${t('Manual proxy URL', '手动指定代理地址')}</option>
          <option value="direct">${t('Direct (no proxy)', '直连（不使用代理）')}</option>
        </select>
        <div class="small muted">${t('Active:', '当前生效：')} <code class="mono">${desktop.proxy?.effectiveProxyDisplay || t('direct', '直连')}</code>${desktop.proxy?.effectiveProxyHasCredentials ? html` <${Badge} kind="info">${t('auth set', '已含认证')}<//>` : null}</div>
      </div>
      <div class="field">
        <label for="desktop-proxy-url">${t('Manual proxy URL', '手动代理地址')}</label>
        <input id="desktop-proxy-url" type="text" disabled=${proxyMode !== 'manual'} value=${manualProxyUrl} onInput=${e => setManualProxyUrl(e.currentTarget.value)} placeholder="http://127.0.0.1:7890" />
      </div>
    </div>

    <div class="row between wrap" style="gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">
      <div class="row wrap" style="gap:18px">
        <${Toggle} value=${autoStartDaemon} onChange=${setAutoStartDaemon} label=${t('Auto-start digital life when opening app', '打开客户端时自动启动数字生命')} />
        ${inShell ? html`<${Toggle} value=${osAutostart} onChange=${toggleOsAutostart} label=${t('Launch at login', '开机自动启动')} />` : null}
      </div>
      <button type="button" class="primary tiny" disabled=${saving} onClick=${saveSettings}>${saving ? t('Saving…', '保存中…') : t('Save', '保存')}</button>
    </div>

    <details style="margin-top:14px;padding-top:10px;border-top:1px solid var(--line)">
      <summary class="small muted" style="cursor:pointer">${t('Environment info', '环境信息')}</summary>
      <div class="desktop-meta-grid" style="margin-top:10px">
        <div><span class="small muted">${t('Version', '版本')}</span><div class="row wrap" style="gap:6px;margin-top:4px"><strong class="mono">v${desktop.version}</strong><${Badge} kind="info">${desktop.portable ? t('Portable', '便携') : t('Installed', '标准安装')}<//><${Badge}>${desktop.platform} / ${desktop.arch}<//></div></div>
        <div><span class="small muted">${t('Data directory', '数据目录')}</span><div class="mono small" style="margin-top:4px;word-break:break-all">${desktop.dataDir}</div></div>
        <div><span class="small muted">ffmpeg</span><div class="row wrap" style="gap:6px;margin-top:4px"><${Badge} kind=${desktop.ffmpegAvailable ? 'ok' : ''}>${desktop.ffmpegAvailable ? t('Available', '可用') : t('Not installed', '未安装')}<//></div></div>
      </div>
    </details>

    ${updateResult?.updateAvailable ? html`
      <div class="note ok small" style="margin-top:12px">
        <div class="row between wrap" style="gap:8px">
          <span><strong>v${updateResult.latestVersion}</strong> — ${updateResult.releaseName || t('New release ready', '新版本已发布')}</span>
          <button type="button" class="primary tiny" onClick=${() => openExternalUrl(updateResult.releaseUrl)}>${t('Download ↗', '下载新版 ↗')}</button>
        </div>
      </div>
    ` : null}
  <//>`;
}

export function ConfigPage({ overview, refresh, subtab }) {
  const form = useConfigDraft();
  useUnsavedChanges(form.dirty);

  const hasDesktop = Boolean(overview?.desktop?.managed || overview?.desktop?.desktop);
  const general = generalSections();
  const advanced = advancedSections();
  const all = [...general, ...advanced];
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const [section, navigate] = useSection('config', subtab === 'locale' ? 'identity' : subtab, [
    ...all.map(([id]) => id), ...(hasDesktop ? ['desktop'] : []), 'raw',
  ]);
  const setSection = next => { setSearch(''); navigate(next); };
  const matches = (_, title, field) => !needle || [title, field.path, field.label, field.help, field.warn]
    .some(value => value?.toLowerCase().includes(needle));
  const matchCount = all.reduce((count, [id, title, fields]) => count + fields.filter(field => matches(id, title, field)).length, 0);
  if (overview?.onboarding?.configExists === false) return html`<div class="note"><a href="#/overview">${t('Set up your configuration first', '先到总览创建配置')}</a></div>`;
  if (!form.state.data) return html`<${Loading} state=${form.state} />`;
  const tab = section === 'raw' ? 'raw' : 'form';
  const isAdvancedActive = advanced.some(([id]) => id === section);
  return html`
    <${PageHeader} title=${t('Configuration', '运行配置')} description=${t('Restart to apply file changes. Reset a field with ↺.', '文件修改在重启后生效，点 ↺ 恢复默认值。')}>
      ${form.raw && tab === 'form' ? html`<div class="search-field config-search">
        <${Icon} name="search" />
        <input type="search" aria-label=${t('Search settings', '搜索配置项')} placeholder=${t('Search settings…', '搜索配置项或字段名…')} value=${search}
          onInput=${event => setSearch(event.currentTarget.value)} />
      </div>` : null}
    <//>
    ${form.error ? html`<p class="note error">${t('The configuration on disk does not load: ', '磁盘上的配置无法加载：')}${form.error}</p>` : null}
    ${form.raw ? html`<${Tabs} value=${tab} onChange=${next => setSection(next === 'form' ? 'identity' : 'raw')}
      tabs=${[['form', t('Settings', '配置项')], ['raw', t('Raw JSON', '原始 JSON')]]} />` : null}
    <div hidden=${!form.raw || tab !== 'form'} class="config-layout">
      <nav class="toc" aria-label=${t('Configuration groups', '配置分类')}>
        <div class="toc-group-label">${t('General', '常用设置')}</div>
        ${general.map(([id, title]) => html`<button key=${id} class=${section === id ? 'active' : ''} aria-pressed=${section === id} onClick=${() => setSection(id)}>${title}</button>`)}
        ${hasDesktop ? html`<button key="desktop" class=${section === 'desktop' ? 'active' : ''} aria-pressed=${section === 'desktop'} onClick=${() => setSection('desktop')}>${t('Desktop', '桌面客户端')}</button>` : null}
        <details class="toc-advanced" open=${isAdvancedActive}>
          <summary class="toc-group-label">${t('Advanced', '高级调优')}</summary>
          <div class="toc-sub">
            ${advanced.map(([id, title]) => html`<button key=${id} class=${section === id ? 'active' : ''} aria-pressed=${section === id} onClick=${() => setSection(id)}>${title}</button>`)}
          </div>
        </details>
        <div class="toc-links">
          <a href="#/persona">${t('Core persona', '核心人格')} <${Icon} name="next" /></a>
          <a href="#/apps">${t('Apps & accounts', '应用与账号')} <${Icon} name="next" /></a>
          <a href="#/models">${t('Models & keys', '模型与凭据')} <${Icon} name="next" /></a>
        </div>
      </nav>
      <div class="stack config-results">
        ${needle ? html`<div class="row between" role="status">
          <strong>${t(`${matchCount} matching settings`, `找到 ${matchCount} 个配置项`)}</strong>
          <button class="ghost tiny" onClick=${() => setSearch('')}>${t('Clear search', '清除搜索')}</button>
        </div>` : null}
        ${all.map(([id, title, fields]) => {
          const filtered = fields.filter(field => matches(id, title, field));
          return html`<section key=${id} hidden=${needle ? !filtered.length : section !== id}>
            <${Card} title=${title}>
              <div class="fields">${filtered.sort((a, b) => Number(b.type === 'bool') - Number(a.type === 'bool'))
                .map(field => html`<${ConfigField} key=${field.path} form=${form} ...${field} />`)}
              </div>
            <//>
          </section>`;
        })}
        ${hasDesktop ? html`<section key="desktop" hidden=${Boolean(needle || section !== 'desktop')}><${DesktopEnvironmentCard} overview=${overview} refresh=${refresh} /></section>` : null}
      </div>
    </div>
    <div hidden=${Boolean(form.raw) && tab !== 'raw'}><${RawEditor} form=${form} refresh=${refresh} /></div>
    <${SaveBar} form=${form} onSaved=${() => refresh?.()} />`;
}

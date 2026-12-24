import { wakeLabel } from '../feed-model.js';
import { runtimeState } from '../runtime-state.js';
import { MoonScene } from '../moon-scene.js';
import { useSection } from '../navigation.js';
import { ago, api, Badge, Card, ContextNote, duration, EmptyState, failed, html, Loading, Modal, number, Tabs, t, time, toast, Toggle, useAsync, useEffect, useOperation, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { ActivityFeed } from '../activity-feed.js';
import { ReplayCaptureModal } from '../replay-capture.js';
import { computeOverallReplyStatus } from '../reply-status.js';
import { AppViewModal, notifyAppReload } from './apps.js';

const reasonLabel = reason => ({ thinking: t('a thought is under way', '正在思考'), reviewing: t('a memory review is under way', '正在整理记忆（review）'), calling: t('a model call is starting', '正在发起模型调用'), unknown: t('their state could not be read', '暂时读不到 TA 的状态') })[reason] ?? reason;
const fileLabel = name => ({ config: 'config.json', persona: t('persona file', '人格文件'), prompt: t('system prompt file', '系统提示词文件'), credentials: t('credentials', '凭据文件') })[name] ?? name;
function recentActions(actions, liveItems) {
  const live = new Map(liveItems.map(item => [item.id, item]));
  return (actions ?? []).slice(0, 12).map(action => live.get(action.id) ?? ({
    id: action.id, at: action.createdAt, type: 'action', actionKind: action.kind, title: action.kind,
    text: JSON.stringify(action.args), state: action.status, source: action.conversation,
  }));
}

function ServiceControls({ overview, refresh, state, stale }) {
  const [confirm, setConfirm] = useState(null);
  const [busy, run] = useOperation();
  const { job, daemon, service, onboarding } = overview;
  const waiting = ['waiting', 'running'].includes(job?.state);
  const locked = Boolean(busy || waiting || stale || state.transitioning);
  const act = (action, whenIdle = true) => run(action, async () => {
    setConfirm(null);
    try {
      const result = await api('/api/service', { method: 'POST', body: { action, whenIdle }, timeout: 35_000 });
      if (action === 'start' && !result?.started) throw new Error(t('Start not confirmed. Check service status.', '尚未确认启动，请查看服务状态。'));
    } catch (error) { failed(error); }
    finally { await refresh?.(); }
  });
  if (!service) return html`<a class="button ghost" href="#/config/webui">${t('External service', '外部管理服务')} <${Icon} name="next" /></a>`;
  const startable = overview.config.valid && onboarding?.modelReady !== false && onboarding?.personaExists !== false;
  return html`
    ${daemon.running
      ? html`<button disabled=${locked} class=${daemon.changed.length ? 'primary' : ''} onClick=${() => setConfirm('restart')}><${Icon} name="refresh" />${t('Restart…', '重启…')}</button>
        <button class="ghost danger" disabled=${locked} onClick=${() => setConfirm('stop')}><${Icon} name="stop" />${t('Stop…', '停止…')}</button>`
      : startable ? html`<button class="primary" disabled=${locked} onClick=${() => act('start')}><${Icon} name="play" />${busy === 'start' || state.transitioning ? t('Starting…', '启动中…') : t('Start service', '启动服务')}</button>` : null}
    ${job?.state === 'waiting' ? html`<button disabled=${Boolean(busy || stale)}
      onClick=${() => run('cancel', async () => {
        try { await api('/api/service/job', { method: 'DELETE', timeout: 20_000 }); }
        catch (err) { failed(err); }
        finally { await refresh?.(); }
      })}>${t('Cancel waiting', '取消等待')}</button>` : null}
    ${confirm ? html`<${Modal} title=${confirm === 'restart' ? t('Restart the service', '重启服务') : t('Stop the service', '停止服务')} onClose=${() => setConfirm(null)}
      footer=${html`<button class="ghost" onClick=${() => setConfirm(null)}>${t('Cancel', '取消')}</button>
        <button class="ghost danger" disabled=${locked} onClick=${() => act(confirm, false)}>${t('Interrupt now', '立即中断并执行')}</button>
        <button class="primary" disabled=${locked} onClick=${() => act(confirm, true)}>${t('When idle', '等空闲后执行')}</button>`}>
      <p>${t('Waiting lets current thinking and memory review finish first.', '等空闲后执行，可以让当前思考和记忆整理先完成。')}</p>
      ${overview.busy?.length ? html`<p class="note warn">${t('Busy with ', '当前正在')}${overview.busy.map(reasonLabel).join(t(', ', '、'))}</p>` : null}
      ${confirm === 'restart' ? html`<${ContextNote} context=${overview.context} />` : null}
    <//>` : null}`;
}

function JobNote({ job }) {
  if (!job || (['done', 'cancelled'].includes(job.state) && Date.now() - job.startedAt > 120_000)) return null;
  const action = job.action === 'restart' ? t('Restart', '重启') : t('Stop', '停止');
  if (job.state === 'waiting') return html`<p class="note">${action} ${t('waits for: ', '等待中：')}${job.waitingFor.map(reasonLabel).join('、') || t('checking', '检查中')} · ${t('gives up at', '截止')} ${time(job.deadline, false)}</p>`;
  if (job.state === 'running') return null;
  if (job.state === 'cancelled') return html`<p class="note">${t('Cancelled the wait.', '已取消等待。')}</p>`;
  if (job.state === 'failed') return html`<p class="note error">${action} ${t('could not complete: ', '未完成：')}${job.message}</p>`;
  if (job.state === 'done') return html`<p class="note ok">${action} ${t('done', '完成')} · ${ago(job.startedAt)}</p>`;
  return null;
}

function Logs() {
  const [data, setData] = useState(null);
  const [busy, run] = useOperation();
  const load = () => run('logs', () => api('/api/logs?lines=300&trace=80').then(setData, failed));
  return html`<${Card} title=${t('Runtime log & trace', '运行日志与 Trace')} actions=${html`<button class="ghost" disabled=${Boolean(busy)} onClick=${load}>${busy ? t('Loading…', '加载中…') : data ? t('Refresh', '刷新') : t('Load logs', '加载日志')}</button>`}>
    ${data ? html`<details open><summary>runtime.log</summary><pre class="log">${data.text || t('(empty)', '（空）')}</pre></details>
      <details open><summary>trace (${data.trace.length})</summary><div class="table-wrap"><table class="table small"><thead><tr><th>${t('Time', '时间')}</th><th>${t('Kind', '类型')}</th><th>${t('Payload', '数据')}</th></tr></thead><tbody>${data.trace.map(row => html`<tr key=${row.id}><td class="mono nowrap">${time(row.at)}</td><td class="mono nowrap">${row.kind}</td><td class="mono clip">${row.data}</td></tr>`)}</tbody></table></div></details>`
      : html`<p class="muted small">${t('Loads the tail of runtime.log and the latest SQLite trace rows on demand.', '按需读取 runtime.log 末尾以及最新的数据库 trace 记录。')}</p>`}
  <//>`;
}

function StoredRecentEvents({ onExpand }) {
  const state = useAsync(signal => api('/api/events/recent?limit=12', { signal }));
  const [seed, setSeed] = useState(null);
  if (!state.data) return html`<${Loading} state=${state} />`;
  const items = state.data?.items ?? [];
  return html`<${Card} title=${html`<span class="feed-heading"><${Icon} name="pulse" />${items.length ? t('Recent recorded events', '近期已保存事件') : t('Recent moments', '最近发生')}</span>`}
    actions=${items.length
      ? html`<a class="button ghost tiny" href="#/workbench/replay">${t('Replay drafts ↗', '回放样本集 ↗')}</a>`
      : onExpand ? html`<button class="feed-all" onClick=${onExpand}>${t('View all', '查看全部')} <span>↗</span></button>` : null}>
    ${items.length ? html`<div class="compact-list">
      ${items.slice(0, 6).map(ev => html`<div key=${ev.id} class="compact-list-item">
        <div class="row between wrap">
          <span class="row wrap small">
            <strong>${ev.actorName ?? ev.kind}</strong>
            ${ev.conversationName ? html`<span class="muted">${ev.conversationName}</span>` : null}
            <span class="mono muted">${time(ev.at, false)}</span>
          </span>
          <button type="button" class="feed-replay-btn" onClick=${() => setSeed({
            triggers: [ev.id], at: ev.at, query: ev.text.slice(0, 160),
            preview: { sender: ev.actorName ?? ev.kind, conversation: ev.conversation, conversationName: ev.conversationName, text: ev.text, eventKind: ev.kind },
          })}><${Icon} name="bookmark" />${t('Save as replay case', '存为回放用例')}</button>
        </div>
        <p class="small muted clamp" style="margin:5px 0 0">${ev.text}</p>
      </div>`)}
    </div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="moon" />`}
      title=${t('No events yet', '暂无动态')}
      description=${t('New messages and activities will appear here.', '收到消息或有了新活动后，会显示在这里。')} />`}
    ${seed ? html`<${ReplayCaptureModal} seed=${seed} onClose=${() => setSeed(null)} />` : null}
  <//>`;
}

function nextSetupTask({ onboarding: setup, config, daemon }, ready) {
  if (!setup.configExists) return {
    action: 'create', icon: 'sliders', label: t('Set up this installation', '先创建配置和人设'),
    hint: t('Choose a language to create the starter files.', '选择界面语言，创建初始文件并启用本地对话。'),
  };
  if (!setup.configValid || !setup.personaExists) return {
    action: 'repair', icon: 'alert', label: t('Check the configuration and persona', '检查配置和人设'),
    hint: t('Review the saved files before starting.', '请先检查已有文件，再启动服务。'), detail: config.error,
  };
  if (!setup.modelReady) {
    if (setup.modelConfigured && !setup.modelKeySet) return {
      action: 'key', icon: 'key', label: t('Add the model API key', '填写模型密钥'), hint: setup.modelKeyEnv,
    };
    if (!setup.modelConfigured) return {
      action: 'model', icon: 'models', label: t('Choose a vision model', '选择可看图的模型'),
      hint: t('Your name and persona are saved. Add a model and its API key to continue.', '名字和人设已保存。选择模型并填写密钥后，即可继续。'),
    };
    return {
      action: 'model', icon: 'models', label: t('Check your models', '检查模型设置'),
      hint: t('Check which models are assigned and whether they accept images.', '请检查已分配的模型及其看图能力。'), detail: setup.modelProblem,
    };
  }
  if (!setup.hasEnabledChat) return {
    action: 'chat', icon: 'chat', label: t('Connect a chat app', '连接一个聊天应用'),
    hint: t('Local Chat needs no platform account.', '本地对话无需额外账号。'), detail: setup.localChatError,
  };
  if (!daemon.running) return { icon: 'play', label: t('Start the service', '启动服务') };
  if (!ready) return { icon: 'pulse', label: t('Waiting for the service', '等待服务就绪') };
  return { icon: 'chat', label: t('Ready for a first conversation', '可以开始第一次对话了') };
}

function OnboardingCard({ overview, refresh, onSetup, onDismiss, ready, stale }) {
  const onboarding = overview.onboarding;
  const [busyAction, run] = useOperation();
  const [setupError, setSetupError] = useState('');
  if (!onboarding) return null;

  const { action, icon, label, hint, detail } = nextSetupTask(overview, ready);
  const daemonOk = Boolean(overview.daemon?.running);
  // Keep the selected profile a single literal argument when pasted into a POSIX shell.
  const path = overview.configPath || 'config.json';
  const configFile = /^[a-zA-Z0-9_./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
  const initCmd = t(`npm run dev -- init --config ${configFile}`, `npm run dev -- init --lang zh --config ${configFile}`);
  const runCmd = `npm run dev -- run --config ${configFile}`;

  const copyCommand = async cmd => {
    try {
      await navigator.clipboard.writeText(cmd);
      toast(t('Command copied.', '命令已复制。'), 'ok');
    } catch {
      toast(cmd, 'info');
    }
  };

  const runInit = lang => run('init', async () => {
    setSetupError('');
    try {
      await api('/api/onboarding/init', { method: 'POST', body: { lang, installLocalChat: true }, timeout: 60_000 });
    } catch (err) { setSetupError(err.message); }
    finally { await refresh?.(); }
  });

  const setupLocalChat = () => run('local-chat', async () => {
    setSetupError('');
    try {
      const result = await api('/api/onboarding/local-chat', {
        method: 'POST', body: { hash: overview.config.hash }, timeout: 60_000,
      });
      if (!result?.instanceId) {
        throw new Error(t('Could not confirm Local Chat setup. Check Apps before retrying.', '未确认本地对话已启用，请先到「应用与账号」核对。'));
      }
      if (result.reloadError) {
        toast(t(`local-chat enabled (${result.instanceId}); hot-reload note: ${result.reloadError}`, `已启用本地对话（${result.instanceId}）；热重载提示：${result.reloadError}`), 'warn');
      } else if (result.reload) {
        notifyAppReload(result.reload);
      } else {
        toast(t('Local chat settings saved. Start the daemon to chat.', '已保存本地对话配置，启动常驻进程后即可聊天。'), 'info');
      }
    } catch (err) {
      setSetupError(err.message);
    } finally { await refresh?.(); }
  });

  const locked = Boolean(busyAction || stale);
  const command = cmd => html`<div class="onboarding-cmd"><code>${cmd}</code>
    <button type="button" class="ghost tiny" onClick=${() => copyCommand(cmd)}><${Icon} name="copy" />${t('Copy', '复制')}</button></div>`;
  return html`<section class="onboarding-card">
    <div class="row between wrap">
      <div class="setup-next">
        <span class="setup-icon"><${Icon} name=${icon} /></span>
        <div><strong>${label}</strong>${hint ? html`<p class="small muted">${hint}</p>` : null}
          ${detail ? html`<details><summary>${t('Technical details', '技术详情')}</summary><p class="mono">${detail}</p></details>` : null}
        </div>
      </div>
      <div class="row wrap">
        ${onSetup && ['create', 'key', 'model'].includes(action) ? html`
          <button class="primary" disabled=${locked} onClick=${onSetup}>${t('Continue setup', '继续设置')} <${Icon} name="arrow" /></button>
        ` : action === 'create' ? html`
          <button class="primary" disabled=${locked} onClick=${() => runInit('zh')}>${busyAction ? '正在创建…' : '初始化（中文）'}</button>
          <button disabled=${locked} onClick=${() => runInit('en')}>${busyAction ? 'Preparing…' : 'Initialize (EN)'}</button>
        ` : action === 'repair' ? html`<a class="button primary" href="#/config/raw">${t('Repair config', '检查配置')}</a>
          ${!onboarding.personaExists ? html`<a class="button" href="#/persona">${t('Edit persona', '编辑人设')}</a>` : null}`
        : action === 'key' ? html`<a class="button primary" href="#/models/credentials">${t('Set key', '设置密钥')}</a>`
        : action === 'model' ? html`<a class="button primary" href="#/models">${t('Configure model', '配置模型')}</a>`
        : action === 'chat' ? html`${!onboarding.localChatError ? html`<button class="primary" disabled=${locked} onClick=${setupLocalChat}>
          ${busyAction ? t('Setting up…', '配置中…') : onboarding.localChatInstalled ? t('Enable local-chat', '启用本地对话') : t('Install & enable', '安装并启用本地对话')}</button>` : null}
          <a class="button ghost" href="#/apps/catalog">${t('More apps', '其他应用')}</a>` : null}
        <button type="button" class="ghost tiny" disabled=${Boolean(busyAction)} onClick=${onDismiss}>${t('Hide', '收起')}</button>
      </div>
    </div>
    ${setupError ? html`<p class="note error" role="alert">${setupError}</p>` : null}
    ${!overview.desktop?.desktop && (!onboarding.configExists || (!daemonOk && !overview.service)) ? html`
      <details><summary>${t('Terminal commands', '终端命令')}</summary>
        ${!onboarding.configExists ? command(initCmd) : null}
        ${!overview.service && !daemonOk ? command(runCmd) : null}
      </details>` : null}
  </section>`;
}

function Attention({ overview, hiddenSetup }) {
  const { config, daemon, status, context, service, onboarding } = overview;
  const unknown = (status?.actions ?? []).filter(action => action.status === 'unknown').length;
  const credentials = context?.credentials?.problems ?? [];
  const changed = daemon.running && daemon.changed.length > 0;
  const invalid = !config.valid && (hiddenSetup || !onboarding);
  if (!invalid && !unknown && !credentials.length && !changed && (daemon.running || !service?.lastError)) return null;
  return html`<section class="attention-list" aria-label=${t('Needs attention', '需要处理')}>
    ${invalid ? html`<div class="attention-item bad">
      <${Icon} name="alert" /><span>${config.error || t('Configuration is unavailable.', '配置不可用。')}</span>
      <a href="#/config/raw">${t('Repair', '修复配置')}</a>
    </div>` : null}
    ${!daemon.running && service?.lastError ? html`<div class="attention-item bad">
      <${Icon} name="alert" /><details><summary>${t('The service stopped unexpectedly', '服务上次没有正常启动或退出')}</summary>
        <p class="mono">${service.lastError}</p></details><a href="#/overview/logs">${t('View logs', '查看日志')}</a>
    </div>` : null}
    ${credentials.length ? html`<div class="attention-item bad"><${Icon} name="key" />
      <span>${credentials.join(' · ')}</span><a href="#/models/credentials">${t('Check keys', '检查凭据')}</a>
    </div>` : null}
    ${unknown ? html`<div class="attention-item"><${Icon} name="alert" />
      <span>${t(`${unknown} recent actions need verification. Check receipts before retrying.`, `近期有 ${unknown} 项行动待确认，请先核对结果再决定是否重试。`)}</span>
      <a href="#/workbench/health">${t('Inspect receipts', '核对记录')}</a>
    </div>` : null}
    ${changed ? html`<div class="attention-item"><${Icon} name="refresh" /><div>
      ${t('Restart to apply changes to ', '以下修改将在重启后生效：')}${daemon.changed.map(fileLabel).join(t(', ', '、'))}
      ${context ? html`<details><summary>${t('Impact on context', '对上下文的影响')}</summary><${ContextNote} context=${context} /></details>` : null}
    </div></div>` : null}
  </section>`;
}

function Schedule({ status }) {
  const wakes = status.wakes ?? [], pursuits = status.pursuits ?? [];
  return html`<${Card} class="schedule" title=${html`<span class="feed-heading"><${Icon} name="calendar" />${t('Coming up', '接下来的安排')}</span>`}
    actions=${html`<a class="feed-all" href="#/chronicle">${t('Chronicle', '生活记录')} <${Icon} name="next" /></a>`}>
    ${wakes.length ? html`<ul class="schedule-list">${wakes.map(wake => html`
      <li key=${wake.id}><time>${time(wake.dueAt, false)}</time>
        <div><span class="small muted">${wake.kind === 'commitment' ? t('Commitment', '承诺') : t('Life', '生活')}${wake.rest ? t(' · Rest', ' · 休息') : ''}</span>
        <p>${wake.kind === 'life' ? wakeLabel(wake.title) : wake.title}</p>
        ${wake.status === 'queued' ? html`<span class="small muted">${t('Queued', '已进入队列')}</span>` : null}</div></li>`)}</ul>`
    : html`<p class="muted small">${t('Nothing scheduled.', '暂无唤醒计划。')}</p>`}
    ${pursuits.length ? html`<h3>${t('In progress', '持续在做的事')}</h3>
      <ul class="plain">${pursuits.map(pursuit => html`<li key=${pursuit.id}><strong>${pursuit.title}</strong>
        ${pursuit.fictional ? html` <${Badge} kind="warn">${t('Fiction', '虚构')}<//>` : null}
        <div class="muted small">${pursuit.progress} · ${ago(pursuit.updatedAt)}</div></li>`)}</ul>` : null}
  <//>`;
}

function Metrics({ status, current, context }) {
  const tokens = current.contextTokens;
  const limit = current.inputBudget ?? current.contextLimit;
  const ratio = tokens != null && limit > 0 ? Math.min(1, tokens / limit) : null;
  const metrics = [
    ['models', t('Model calls today', '今日模型调用'), current.modelCallsToday ?? status.modelCallsToday, '#/analytics'],
    ['pulse', t('Actions this hour', '本小时行动'), current.actionsThisHour ?? status.actionsThisHour, '#/overview/timeline'],
    ['layers', t('Pending events', '待处理事件'), current.pendingEvents ?? status.pendingEvents, '#/workbench/health'],
  ];
  return html`<div class="overview-metrics">
    ${metrics.map(([icon, label, value, href]) => html`<a href=${href} key=${icon}>
      <span><${Icon} name=${icon} />${label}</span>
      <strong>${number(value)}</strong>
    </a>`)}
    <a href="#/persona/prompt/context" title=${context?.continues === false ? t('Restart begins a new context', '重启后将新建上下文') : undefined}>
      <span><${Icon} name="memory" />${t('Working context', '工作上下文')}</span>
      <strong>${number(tokens)}${limit && tokens != null ? html`<small> / ${number(limit)}</small>` : null}</strong>
      ${tokens == null && limit ? html`<small class="muted">${t('Budget', '可用上限')} ${number(limit)}</small>` : null}
      ${ratio !== null ? html`<div class="meter"><span style=${`width:${ratio * 100}%`}></span></div>` : null}
    </a>
  </div>`;
}

export function Overview({ overview, live, refresh, subtab, stale, onSetup, autoOpenLocalChat = false, onConsumedAutoOpenLocalChat }) {
  const [tab, setTab] = useSection('overview', subtab, ['now', 'timeline', 'logs']);
  const [hideOnboarding, setHideOnboarding] = useState(false);
  const [localChatOpen, setLocalChatOpen] = useState(false);
  const [changing, perform] = useOperation();
  const state = runtimeState(overview, live, stale);
  const status = overview.status ?? {};
  const { current, paused, lifeEnabled, ready } = state;
  const daemon = overview.daemon;
  const control = args => perform(args[0], async () => {
    try {
      await api('/api/control', { method: 'POST', body: { args }, timeout: 20_000 });
    } catch (error) { failed(error); }
    finally { await refresh?.(); }
  });
  const onboarding = overview.onboarding;
  const primaryLocalChat = onboarding?.localChatInstalled
    ? (onboarding.localChatInstances?.find(inst => inst.enabled) ?? null)
    : null;
  const localChatInstance = primaryLocalChat ? {
    instanceId: primaryLocalChat.instanceId,
    appId: 'local-chat',
    name: t('Local Chat', '本地对话'),
    category: 'chat',
    enabled: primaryLocalChat.enabled,
    accountId: primaryLocalChat.accountId,
    account: primaryLocalChat.accountId ? { platform: 'local', accountId: primaryLocalChat.accountId } : null,
    settings: {
      defaultRoom: primaryLocalChat.defaultRoom || 'main',
      defaultSenderName: primaryLocalChat.defaultSenderName || '',
    },
    views: onboarding?.localChatViews?.length
      ? onboarding.localChatViews
      : [{ id: 'messages', title: 'Messages', titleZh: '对话记录', layout: 'list' }],
  } : null;
  const needsSetup = Boolean(onboarding && (!onboarding.modelReady || !onboarding.hasEnabledChat ||
    !onboarding.configValid || !onboarding.personaExists || (!daemon.running && !overview.service) ||
    (onboarding.ready && !onboarding.hasEvents)));
  const showOnboarding = needsSetup && !hideOnboarding;
  const replyStatus = computeOverallReplyStatus({ overview, live });
  const showReplyStrip = ready && ['error', 'received', 'silent', 'unknown', 'interrupted'].includes(replyStatus.kind);
  const busy = current.busy;
  const activity = current.activity || status.activity;
  const summary = stale ? t('Waiting for a fresh status.', '正在等待最新状态。')
    : state.transitioning ? t('Waiting for the service to finish.', '正在等待服务完成操作。')
      : !daemon.running ? t('You can still edit settings and browse saved records.', '仍可修改设置、查看已保存的记录。')
        : paused ? t('Thinking is paused. New messages are still saved.', '思考已暂停，新消息仍会保存。')
          : !live.connected ? t('Waiting for live updates.', '正在等待实时动态恢复。')
            : activity || (busy ? t('Thinking', '正在思考') : overview.activity?.reviewing
              ? t('Reviewing recent experiences', '正在整理最近的经历') : t('No current activity.', '当前没有进行中的活动。'));

  useEffect(() => {
    if (autoOpenLocalChat && localChatInstance && ready) {
      setLocalChatOpen(true);
      onConsumedAutoOpenLocalChat?.();
    }
  }, [autoOpenLocalChat, Boolean(localChatInstance), ready]);

  return html`
    <header class="overview-head">
      <h1>${t('Overview', '运行总览')}</h1>
      <${Tabs} value=${tab} onChange=${setTab} tabs=${[
        ['now', t('Now', '此刻')],
        ['timeline', t('Live activity', '实时动态'), live.items.length || undefined],
        ['logs', t('Logs & trace', '日志与追踪')],
      ]} />
    </header>

    <div hidden=${tab !== 'now'} class="stack overview-now">
      ${showOnboarding ? html`<${OnboardingCard} overview=${overview} refresh=${refresh} onSetup=${onSetup}
        ready=${ready} stale=${stale} onDismiss=${() => setHideOnboarding(true)} />` : null}
      <${Attention} overview=${overview} hiddenSetup=${hideOnboarding} />
      <${JobNote} job=${overview.job} />

      <section class="overview-summary">
        <div class="activity-hero">
          <${MoonScene} />
          <div class="hero-copy">
            <div class="row wrap hero-name">
              <h2>${overview.identityName || t('Digital Life', '数字生命')}</h2>
              <${Badge} kind=${state.tone}><span class=${`dot ${state.tone}`}></span>${state.detail}<//>
            </div>
            <p>${summary}</p>
            ${busy ? html`<p class="small">${t(`${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} requests · ${busy.completedTools ?? 0} tools`, `已进行 ${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} 次请求 · ${busy.completedTools ?? 0} 次工具调用`)}</p>` : null}
            <div class="hero-controls row wrap">
              ${localChatInstance && daemon.running ? html`<button type="button" class="primary hero-shortcut-primary" disabled=${!ready} onClick=${() => setLocalChatOpen(true)}><${Icon} name="chat" />${t('Local chat', '本地对话')}</button>` : null}
              ${daemon.running ? html`<button disabled=${!ready || Boolean(changing) || paused == null} onClick=${() => control([paused ? 'resume' : 'pause'])}>
                <${Icon} name=${paused ? 'play' : 'pause'} />${changing && changing !== 'life' ? t('Updating…', '正在切换…') : paused ? t('Resume thinking', '恢复思考') : t('Pause thinking', '暂停思考')}</button>` : null}
              <${ServiceControls} overview=${overview} refresh=${refresh} state=${state} stale=${stale} />
              ${needsSetup && hideOnboarding ? html`<button class="ghost" onClick=${() => setHideOnboarding(false)}>${t('Show setup', '展开设置')}</button>` : null}
            </div>
          </div>
        </div>
        <${Metrics} status=${status} current=${current} context=${overview.context} />
      </section>

      <div class="grid2 overview-grid">
        <div class="stack">
          ${showReplyStrip ? html`<div class=${`reply-status-strip tone-${replyStatus.tone || 'neutral'}`} data-reply-kind=${replyStatus.kind}>
            <strong>${replyStatus.label}</strong>
            ${replyStatus.kind !== 'silent' ? html`<span class="small muted">${replyStatus.detail}</span>` : null}
          </div>` : null}
          ${tab === 'now' ? (live.items.length
            ? html`<${ActivityFeed} compact items=${live.items} connected=${live.connected} onExpand=${() => setTab('timeline')} />`
            : html`<${StoredRecentEvents} key=${overview.forgetRevision?.forgetSeq} onExpand=${() => setTab('timeline')} />`) : null}
          ${tab === 'now' && status.actions?.length ? html`<${ActivityFeed} compact title=${t('Recent actions', '最近行动')} limit=${12} items=${recentActions(status.actions, live.items)} />` : null}
        </div>
        <div class="stack">
          <${Card} class="quick-status" title=${t('Service', '运行信息')} actions=${html`<a class="feed-all" href="#/workbench/health">${t('Health', '健康诊断')} <${Icon} name="next" /></a>`}>
            <dl>
              <div><dt><label for="live-life">${t('Autonomous life', '自主生活')}</label></dt>
                <dd>${lifeEnabled == null ? '—' : html`<${Toggle} value=${lifeEnabled} label=${lifeEnabled ? t('On', '已开启') : t('Off', '已关闭')} id="live-life" accessibleName=${t('Autonomous life', '自主生活')}
                  disabled=${!ready || Boolean(changing)} onChange=${next => control(['life', next ? 'on' : 'off'])} />`}</dd></div>
              <div><dt>${t('Uptime', '运行时长')}</dt><dd>${daemon.running && daemon.startedAt ? duration(Date.now() - daemon.startedAt) : '—'}</dd></div>
              <div><dt>${t('Configured apps', '已启用应用')}</dt><dd><a href="#/apps">${number(overview.context?.apps?.length)} <${Icon} name="next" /></a></dd></div>
              <div><dt>${t('Memory', '记忆条目')}</dt><dd><a href="#/memories/all">${number(status.memories ?? (Object.keys(overview.counts ?? {}).length ? Object.values(overview.counts).reduce((a, b) => a + b, 0) : null))} <${Icon} name="next" /></a></dd></div>
            </dl>
            <div class="quick-links">
              <a href="#/memories/diary"><${Icon} name="diary" />${t('Diary', '翻阅日记')}</a>
              <a href="#/memories/people"><${Icon} name="people" />${t('People', '人物印象')}</a>
              <a href="#/analytics"><${Icon} name="analytics" />${t('Usage', '查看用量')}</a>
            </div>
          <//>
          <${Schedule} status=${status} />
        </div>
      </div>
    </div>

    ${tab === 'timeline' ? html`<${ActivityFeed} items=${live.items} connected=${live.connected} />` : null}
    <div hidden=${tab !== 'logs'}><${Logs} key=${overview.forgetRevision?.forgetSeq} /></div>
    ${localChatOpen && localChatInstance ? html`<${AppViewModal} instance=${localChatInstance} overview=${overview} live=${live} refresh=${refresh} onClose=${() => setLocalChatOpen(false)} />` : null}`;
}

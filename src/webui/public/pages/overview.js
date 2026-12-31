import { useId } from 'preact/hooks';
import { ReplySummary } from '../local-chat.js';
import { TechnicalDetails } from '../technical-details.js';
import { sourceKindLabel } from '../memory-modals.js';
import { useCurrentLive } from './chronicle.js';
import { wakeLabel } from '../feed-model.js';
import { ModelIssue } from '../model-feedback.js';
import { CHATGPT } from '../setup-models.js';
import { BACKUPS_ROUTE } from '../setup-flow.js';
import { runtimeState } from '../runtime-state.js';
import { MoonScene } from '../moon-scene.js';
import { useSection } from '../navigation.js';
import { ago, api, Badge, Card, ContextNote, duration, EmptyState, failed, getLang, html, Loading, money, number, Tabs, t, time, toast, Toggle, useAsync, useEffect, useOperation, useState } from '../lib.js';
import { fileLabel, reasonLabel, ServiceActionModal, useServiceAction } from '../service-actions.js';
import { Icon } from '../icons.js';
import { Moments } from '../moments.js';
import { ActivityFeed } from '../activity-feed.js';
import { ReplayCaptureModal } from '../replay-capture.js';
import { computeOverallReplyStatus } from '../reply-status.js';
import { AppViewModal, buildLocalChatInstance, notifyAppReload } from './apps.js';

function ServiceControls({ overview, refresh, state, stale }) {
  const [confirm, setConfirm] = useState(null);
  const { busy, locked, act } = useServiceAction({ overview, refresh, state, stale, onStarted: () => setConfirm(null) });
  const [cancelling, runCancel] = useOperation();
  const { job, daemon, service, onboarding } = overview;
  if (!service) return html`<a class="button ghost" href="#/config/webui">${t('External service', '外部管理服务')} <${Icon} name="next" /></a>`;
  const startable = overview.config.valid && onboarding?.modelReady !== false && onboarding?.personaExists !== false;
  return html`
    ${daemon.running
      ? html`<button disabled=${locked} class=${daemon.changed.length ? 'primary' : ''} onClick=${() => setConfirm('restart')}><${Icon} name="refresh" />${t('Restart…', '重启…')}</button>
        <button class="ghost danger" disabled=${locked} onClick=${() => setConfirm('stop')}><${Icon} name="stop" />${t('Stop…', '停止…')}</button>`
      : startable ? html`<button class="primary" disabled=${locked} onClick=${() => act('start')}><${Icon} name="play" />${busy === 'start' || state.transitioning ? t('Starting…', '启动中…') : t('Start service', '启动服务')}</button>` : null}
    ${job?.state === 'waiting' ? html`<button disabled=${Boolean(busy || cancelling || stale)}
      onClick=${() => runCancel('cancel', async () => {
        try { await api('/api/service/job', { method: 'DELETE', timeout: 20_000 }); }
        catch (err) { failed(err); }
        finally { await refresh?.(); }
      })}>${t('Cancel waiting', '取消等待')}</button>` : null}
    <${ServiceActionModal}
      action=${confirm}
      overview=${overview}
      locked=${locked}
      onClose=${() => setConfirm(null)}
      onConfirm=${whenIdle => act(confirm, whenIdle)}
    />`;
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
      : html`<p class="muted small">${t('Load up to 300 recent log lines and 80 trace entries.', '可加载最近 300 行日志与 80 条追踪记录。')}</p>`}
  <//>`;
}

function StoredRecentEvents() {
  const state = useAsync(signal => api('/api/events/recent?limit=12', { signal }));
  const [seed, setSeed] = useState(null);
  if (!state.data) return html`<${Loading} state=${state} />`;
  const items = state.data?.items ?? [];
  return html`<${Card} title=${html`<span class="feed-heading"><${Icon} name="pulse" />${t('Recorded events', '已保存事件')}</span>`}
    actions=${html`<a class="button ghost tiny" href="#/workbench/replay">${t('Replay drafts ↗', '回放样本集 ↗')}</a>`}>
    ${items.length ? html`<div class="compact-list">
      ${items.map(ev => html`<div key=${ev.id} class="compact-list-item">
        <div class="row between wrap">
          <span class="row wrap small">
            <strong>${ev.actorName ?? sourceKindLabel(ev.kind)}</strong>
            ${ev.conversationName ? html`<span class="muted">${ev.conversationName}</span>` : null}
            <span class="mono muted">${time(ev.at, false)}</span>
          </span>
          <button type="button" class="feed-replay-btn" onClick=${() => setSeed({
            triggers: [ev.id], at: ev.at, query: ev.text.slice(0, 160),
            preview: { sender: ev.actorName ?? ev.kind, conversation: ev.conversation, conversationName: ev.conversationName, text: ev.text, eventKind: ev.kind },
          })}><${Icon} name="bookmark" />${t('Save as replay case', '存为回放用例')}</button>
        </div>
        <p class="small muted clamp recorded-event-text">${ev.text}</p>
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
    hint: t('Choose a language and a name to get started.', '选择界面语言并起个名字。'),
  };
  if (!setup.configValid || !setup.personaExists) return {
    action: 'repair', icon: 'alert', label: t('Check the configuration and persona', '检查配置和人设'),
    detail: config.error,
  };
  if (!setup.modelReady) {
    if (setup.modelKeyEnv === CHATGPT && !setup.modelKeySet) return {
      action: 'plan', icon: 'key', label: t('Check your ChatGPT sign-in', '检查 ChatGPT 登录状态'),
    };
    if (setup.modelConfigured && !setup.modelKeySet) return {
      action: 'key', icon: 'key', label: t('Add the model API key', '填写模型密钥'), hint: setup.modelKeyEnv,
    };
    if (!setup.modelConfigured) return {
      action: 'model', icon: 'models', label: t('Choose a vision model', '选择可看图的模型'),
      hint: t('Enter the API key for your model.', '填写所选模型的 API 密钥。'),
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
        toast(t('Local Chat enabled. Check the reload status in Apps.', '已启用本地对话，请在应用与账号中核对重载状态。'), 'warn');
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
        : action === 'plan' ? html`<a class="button primary" href="#/models/main">${t('Check sign-in', '检查登录')}</a>`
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

// Trace failures are recent history, not necessarily active problems. A later
// successful thought clears main-model failures, not unrelated role failures.
function activeIssues(overview, live, { health, issue: attention }) {
  const lastRun = live.status?.lastRun ?? overview.status?.lastRun;
  let recoveredAt = lastRun?.state === 'done' ? lastRun.at : 0;
  for (const item of live.items) {
    if (item.type === 'run' && item.state === 'done') recoveredAt = Math.max(recoveredAt, item.at + (item.durationMs ?? 0));
  }
  const seen = new Set();
  let mainFailure;
  const issues = (overview.runtimeErrors ?? []).filter(issue => {
    if (issue.target === 'service' && overview.daemon.running) return false;
    // The same failed thought can leave both a trace and a health notice.
    // Keep independent app, recall and background model errors visible.
    if (issue.target === 'main') {
      if (issue.at && issue.at < recoveredAt) return false;
      const category = issue.category ?? issue.errorCategory;
      if (attention && category === health.category) {
        mainFailure ??= issue;
        return false;
      }
      if (issue.source === 'chatgpt_unavailable' && ['auth', 'quota_or_rate_limit'].includes(health.category)) return false;
      if (health.quarantined && ['rejected', 'timeout', 'unknown'].includes(category)) return false;
    }
    const key = [issue.source, issue.target, issue.stage, issue.category, issue.billingMode].join('/');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { issues, mainFailure };
}

function Attention({ overview, hiddenSetup, issues, mainFailure, state }) {
  const group = useId();
  const { config, daemon, status, context, service, onboarding } = overview;
  const unknown = (status?.actions ?? []).filter(action => action.status === 'unknown').length;
  const { issue, health } = state;
  const count = health.quarantined ?? 0;
  const credentials = health.category === 'auth' || issues.some(issue => issue.category === 'auth') ? [] : context?.credentials?.problems ?? [];
  const changed = daemon.running && daemon.changed.length > 0;
  const invalid = !config.valid && (hiddenSetup || !onboarding);
  if (!issue && !count && !issues.length && !invalid && !unknown && !credentials.length && !changed && (daemon.running || !service?.lastError)) return null;
  return html`<section class="attention-list" aria-label=${t('Needs attention', '需要处理')}>
    ${issue ? html`<div class=${`attention-item ${issue.tone}`}>
      <${Icon} name="alert" />
      ${mainFailure?.safeDetail && mainFailure.hint?.[getLang()]
        ? html`<${TechnicalDetails} fields=${[]} group=${group} summary=${mainFailure.hint[getLang()] + ' ' + issue.label}>
            <div class="mono">${time(mainFailure.at)} · ${mainFailure.safeDetail}</div><//>`
        : html`<span>${issue.label}</span>`}
      <a href=${issue.href}>${issue.action}</a>
    </div>` : null}
    ${count > 0 ? html`<div class="attention-item warn">
      <${Icon} name="chat" /><span>${t(`${count} quarantined message${count === 1 ? '' : 's'}`, `有 ${count} 条消息已搁置`)}</span>
      <a href="#/workbench/health">${t('View messages', '查看消息')}</a>
    </div>` : null}
    ${invalid ? html`<div class="attention-item bad">
      <${Icon} name="alert" /><span>${config.error || t('Configuration is unavailable.', '配置不可用。')}</span>
      <a href="#/config/raw">${t('Repair', '修复配置')}</a>
    </div>` : null}
    ${issues.map(issue => {
      const fallback = ['rerank', 'search_rerank', 'search'].includes(issue.stage);
      return html`<div class=${'attention-item ' + (fallback ? 'warn' : 'bad')} key=${[issue.source, issue.stage, issue.category, issue.at].join('/')}>
        <${Icon} name="alert" /><${ModelIssue} issue=${issue} desktop=${overview.desktop?.desktop} recordGroup=${group} />
      </div>`;
    })}
    ${!daemon.running && service?.lastError && !issues.some(issue => issue.target === 'service') ? html`<div class="attention-item bad">
      <${Icon} name="alert" /><${TechnicalDetails} group=${group} summary=${t('The service stopped unexpectedly', '服务上次没有正常启动或退出')} fields=${[]}>
        <p class="mono">${service.lastError}</p><//><a href="#/overview/logs">${t('View logs', '查看日志')}</a>
    </div>` : null}
    ${credentials.length ? html`<div class="attention-item bad"><${Icon} name="key" />
      <span>${t('Some credentials need attention.', '部分凭据需要检查。')}</span><a href="#/models/credentials">${t('Check keys', '检查凭据')}</a>
    </div>` : null}
    ${unknown ? html`<div class="attention-item"><${Icon} name="alert" />
      <${TechnicalDetails} group=${group}
        summary=${t(`${unknown} recent actions need verification. Check receipts before retrying.`, `近期有 ${unknown} 项行动待确认，请先核对结果再决定是否重试。`)}
        fields=${status.actions.filter(action => action.status === 'unknown').flatMap((action, index) => [
          [t(`Action ID ${index + 1}`, `行动编号 ${index + 1}`), action.id],
          [t(`Tool ${index + 1}`, `工具名 ${index + 1}`), action.kind],
          [t(`Conversation ${index + 1}`, `会话标识 ${index + 1}`), action.conversation],
        ])} />
      <a href="#/workbench/health">${t('Inspect receipts', '核对记录')}</a>
    </div>` : null}
    ${changed ? html`<div class="attention-item"><${Icon} name="refresh" /><${TechnicalDetails} group=${group}
      summary=${t('Restart to apply changes to ', '以下修改将在重启后生效：') + daemon.changed.map(fileLabel).join(t(', ', '、'))}
      fields=${[]}>${context ? html`<${ContextNote} context=${context} />` : t('Restart required.', '需要重启。')}<//></div>` : null}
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

function TodayCosts({ budget }) {
  const amount = (value, monthly) => html`<strong>${money(value, budget.currency)}</strong>
    ${monthly != null ? html`<small>${t('Monthly est.', '月预估')} ${money(monthly, budget.currency)}</small>` : null}`;
  return html`<div class="today-costs small">
    <a href="#/analytics">${t('API estimate today', '今日 API 预估')} ${amount(budget.apiCostToday, budget.projectedMonthlyCost)}</a>
    <a href="#/analytics">${t('ChatGPT plan · API equivalent today', '今日订阅 · API 等价估算')} ${amount(budget.subscriptionEquivalentToday, budget.projectedMonthlySubscriptionEquivalent)}</a>
    ${budget.unpricedCallsToday > 0 ? html`<a href="#/analytics/pricing">${t(`${budget.unpricedCallsToday} unpriced`, `${budget.unpricedCallsToday} 次未计价`)}</a>` : null}
    <a href="#/config/limits">${t('Set limits', '设置限额')}</a>
  </div>`;
}

function QuickTools({ ready }) {
  const [busy, run] = useOperation();
  const [feedback, setFeedback] = useState('');
  const [manual, setManual] = useState('');
  const [created, setCreated] = useState(null);
  const copy = () => run('copy', async () => {
    setManual('');
    setFeedback('');
    try {
      const bundle = await api('/api/diagnostics/bundle', { sensitive: true });
      const text = JSON.stringify(bundle, null, 2);
      try {
        await navigator.clipboard.writeText(text);
        setFeedback(t('Diagnostics copied.', '脱敏诊断已复制。'));
      } catch {
        setManual(text);
        setFeedback(t('Select the text below and copy it.', '请选中下方文本手动复制。'));
      }
    } catch {
      setFeedback(t('Could not load diagnostics. Try again.', '未能获取诊断，请重试。'));
    }
  });
  const backup = () => run('backup', async () => {
    setFeedback('');
    try {
      const result = await api('/api/backup', { method: 'POST', body: {} });
      const at = Date.parse(result?.manifest?.createdAt);
      if (!Number.isFinite(at)) throw new Error();
      setCreated(at);
    } catch {
      setFeedback(t('Backup not confirmed. Check snapshots before retrying.', '备份结果未确认，请先查看快照列表。'));
    }
  });
  return html`<div class="overview-tools">
    <div class="row wrap">
      <button class="ghost tiny" disabled=${!!busy} onClick=${copy}><${Icon} name="copy" />
        ${busy === 'copy' ? t('Preparing…', '生成中…') : t('Copy redacted diagnostics', '复制脱敏诊断')}</button>
      <button class="ghost tiny" disabled=${!!busy || !ready} onClick=${backup} title=${!ready ? t('Start the service first', '请先启动服务') : ''}>
        <${Icon} name="database" />${busy === 'backup' ? t('Backing up…', '备份中…') : t('Backup now', '立即备份')}</button>
    </div>
    <div class="small" role="status">${feedback}
      ${created ? html`<div>${t('Backup created', '备份已创建')} · ${time(created)}</div>` : null}
    </div>
    ${manual ? html`<textarea readonly rows="6" aria-label=${t('Redacted diagnostics', '脱敏诊断')} value=${manual}
      onFocus=${event => event.currentTarget.select()} />` : null}
    <a href=${BACKUPS_ROUTE}>${t('Migrate & restore', '迁移与恢复')} <${Icon} name="next" /></a>
    <p class="small muted">${t('Copy the snapshot folder to data/backups on the new host, then reconnect your accounts.',
      '将整个快照目录复制到新设备的 data/backups，恢复后重新配置凭据。')}</p>
  </div>`;
}

function Metrics({ status, current, context, budget }) {
  const tokens = current.contextTokens;
  const limit = current.inputBudget ?? current.contextLimit;
  const ratio = tokens != null && limit > 0 ? Math.min(1, tokens / limit) : null;
  const metrics = [
    ['models', t('Model calls today', '今日模型调用'), budget?.modelCallsToday ?? current.modelCallsToday ?? status.modelCallsToday, '#/analytics'],
    ['pulse', t('Actions this hour', '本小时行动'), current.actionsThisHour ?? status.actionsThisHour, '#/overview/logs'],
    ['layers', t('Pending events', '待处理事件'), current.pendingEvents ?? status.pendingEvents, '#/workbench/health'],
  ];
  return html`<div class="overview-metrics">
    ${metrics.map(([icon, label, value, href]) => html`<a href=${href} key=${icon}>
      <span><${Icon} name=${icon} />${label}</span>
      <strong>${number(value)}${icon === 'models' && budget ? html` <small>${budget.modelCallsPerDayLimit === null
        ? t('Unlimited', '不限') : t(`${number(budget.remainingCalls)} left`, `剩余 ${number(budget.remainingCalls)} 次`)}</small>` : null}</strong>
    </a>`)}
    <a href="#/persona/prompt/context" title=${context?.continues === false ? t('Restart begins a new context', '重启后将新建上下文') : undefined}>
      <span><${Icon} name="memory" />${t('Working context', '工作上下文')}</span>
      <strong>${number(tokens)}${limit && tokens != null ? html`<small> / ${number(limit)}</small>` : null}</strong>
      ${tokens == null && limit ? html`<small class="muted">${t('Budget', '可用上限')} ${number(limit)}</small>` : null}
      ${ratio !== null ? html`<div class="meter"><span style=${`width:${ratio * 100}%`}></span></div>` : null}
    </a>
  </div>`;
}

export function Overview({ overview, live: snapshot, refresh, subtab, stale, onSetup, onOpenLocalChat, autoOpenLocalChat = false, onConsumedAutoOpenLocalChat }) {
  const { revision, live } = useCurrentLive(overview, snapshot);
  // The polled action arguments may still describe a record just forgotten on SSE.
  const actionsStale = live.items.some(item => item.title === 'memory_forgotten'
    && Number(item.id?.split(':')[1]) > (overview.forgetRevision?.lastForgetTraceId ?? 0));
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
  const localChatInstance = buildLocalChatInstance(onboarding);
  const openLocalChat = () => {
    if (!localChatInstance || !ready) return;
    if (onOpenLocalChat) onOpenLocalChat();
    else setLocalChatOpen(true);
  };
  const needsSetup = Boolean(onboarding && (!onboarding.modelReady || !onboarding.hasEnabledChat ||
    !onboarding.configValid || !onboarding.personaExists || (!daemon.running && !overview.service) ||
    (onboarding.ready && !onboarding.hasEvents)));
  const showOnboarding = needsSetup && !hideOnboarding;
  const replyStatus = computeOverallReplyStatus({ overview, live });
  const { issues, mainFailure } = activeIssues(overview, live, state);
  const hasReplyIssue = mainFailure || state.health.quarantined || issues.some(issue => issue.target === 'main' || issue.target === 'runtime');
  const showReplyStrip = ready && !(replyStatus.kind === 'error' && hasReplyIssue)
    && ['error', 'received', 'silent', 'turn_limit', 'unknown', 'interrupted', 'thinking'].includes(replyStatus.kind);
  const busy = current.busy;
  const activity = current.activity || status.activity;
  const summary = stale ? t('Waiting for a fresh status.', '正在等待最新状态。')
    : state.transitioning ? t('Waiting for the service to finish.', '正在等待服务完成操作。')
      : !daemon.running ? t('You can still edit settings and browse saved records.', '仍可修改设置、查看已保存的记录。')
        : paused ? t('Thinking is paused. New messages are still saved.', '思考已暂停，新消息仍会保存。')
          : !ready ? t('Waiting for the service to become ready.', '正在等待服务就绪。')
            : !live.connected ? t('Waiting for live updates.', '正在等待实时动态恢复。')
              : state.attention?.detail || activity || (busy ? t('Thinking', '正在思考') : overview.activity?.reviewing
                ? t('Reviewing recent experiences', '正在整理最近的经历') : t('No current activity.', '当前没有进行中的活动。'));

  useEffect(() => {
    if (autoOpenLocalChat && localChatInstance && ready) {
      if (onOpenLocalChat) onOpenLocalChat();
      else setLocalChatOpen(true);
      onConsumedAutoOpenLocalChat?.();
    }
  }, [autoOpenLocalChat, Boolean(localChatInstance), ready]);

  return html`
    <header class="overview-head">
      <h1 tabindex="-1">${t('Overview', '运行总览')}</h1>
      <${Tabs} value=${tab} onChange=${setTab} tabs=${[
        ['now', t('Status', '运行状态')],
        ['timeline', t('All activity', '全部动态')],
        ['logs', t('Logs & trace', '日志与追踪')],
      ]} />
    </header>

    <div hidden=${tab !== 'now'} class="stack overview-now">
      ${showOnboarding ? html`<${OnboardingCard} overview=${overview} refresh=${refresh} onSetup=${onSetup}
        ready=${ready} stale=${stale} onDismiss=${() => setHideOnboarding(true)} />` : null}
      <${Attention} key=${revision} issues=${issues} mainFailure=${mainFailure} state=${state} overview=${actionsStale ? { ...overview, status: {} } : overview} hiddenSetup=${hideOnboarding} />
      <${JobNote} job=${overview.job} />

      <section class="overview-summary">
        <div class="activity-hero">
          <${MoonScene} />
          <div class="hero-copy">
            <div class="row wrap hero-name">
              <h2>${overview.identityName || t('Digital Life', '数字生命')}</h2>
              <${Badge} kind=${state.tone}>
                <span class=${`dot ${state.tone}`.trim()}></span>
                <span><span class="runtime-label">${state.label}</span>${state.phaseLabel && ` · ${state.phaseLabel}`}</span>
              <//>
              ${state.liveNotice ? html`<${Badge} kind="warn" title=${state.liveNotice.title}><${Icon} name="alert" />${state.liveNotice.label}<//>` : null}
            </div>
            <p>${summary}</p>
            ${busy ? html`<p class="small">${t(`${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} requests · ${busy.completedTools ?? 0} tools`, `已进行 ${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} 次请求 · ${busy.completedTools ?? 0} 次工具调用`)}</p>` : null}
            <div class="hero-controls row wrap">
              ${localChatInstance && daemon.running ? html`<button type="button" class="primary hero-shortcut-primary" disabled=${!ready} onClick=${openLocalChat}><${Icon} name="chat" />${t('Local chat', '本地对话')}</button>` : null}
              ${daemon.running ? html`<button disabled=${!ready || Boolean(changing) || paused == null} onClick=${() => control([paused ? 'resume' : 'pause'])}>
                <${Icon} name=${paused ? 'play' : 'pause'} />${changing && changing !== 'life' ? t('Updating…', '正在切换…') : paused ? t('Resume thinking', '恢复思考') : t('Pause thinking', '暂停思考')}</button>` : null}
              <${ServiceControls} overview=${overview} refresh=${refresh} state=${state} stale=${stale} />
              ${needsSetup && hideOnboarding ? html`<button class="ghost" onClick=${() => setHideOnboarding(false)}>${t('Show setup', '展开设置')}</button>` : null}
            </div>
          </div>
        </div>
        <${Metrics} status=${status} current=${current} context=${overview.context} budget=${overview.budget} />
        ${overview.budget ? html`<${TodayCosts} budget=${overview.budget} />` : null}
      </section>

      <div class="grid2 overview-grid">
        <div class="stack">
          ${showReplyStrip ? html`<div class=${`reply-status-strip tone-${replyStatus.tone || 'neutral'}`} data-reply-kind=${replyStatus.kind}>
            <${ReplySummary} status=${replyStatus} busy=${busy} />
          </div>` : null}
          ${tab === 'now' ? html`<${Moments} key=${revision} overview=${overview} live=${live} stale=${stale} compact onExpand=${() => setTab('timeline')} />` : null}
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
            <${QuickTools} key=${overview.configPath} ready=${ready && overview.job?.state !== 'waiting'} />
          <//>
          <${Schedule} status=${status} />
        </div>
      </div>
    </div>

    ${tab === 'timeline' ? html`<${Moments} key=${revision} overview=${overview} live=${live} stale=${stale} />` : null}
    ${tab === 'logs' && !stale ? html`<${ActivityFeed} title=${t('Live diagnostics', '实时诊断')} instanceMeta=${overview.instanceMeta} key=${revision} items=${live.items} connected=${live.connected} />
      <${StoredRecentEvents} key=${`events-${revision}`} />` : null}
    <div hidden=${tab !== 'logs'}><${Logs} key=${revision} /></div>
    ${!onOpenLocalChat && localChatOpen && localChatInstance ? html`<${AppViewModal} instance=${localChatInstance} overview=${overview} live=${live} refresh=${refresh} onClose=${() => setLocalChatOpen(false)} />` : null}`;
}

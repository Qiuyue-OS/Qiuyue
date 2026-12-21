import { ago, api, Badge, Card, ContextNote, duration, EmptyState, failed, html, Loading, Modal, number, PageHeader, StatTile, Tabs, t, time, toast, useAsync, useEffect, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { ActivityFeed } from '../activity-feed.js';
import { ReplayCaptureModal } from '../replay-capture.js';
import { computeOverallReplyStatus } from '../reply-status.js';
import { AppViewModal, notifyAppReload } from './apps.js';

const reasonLabel = reason => ({ thinking: t('a thought is under way', '正在思考'), reviewing: t('a memory review is under way', '正在整理记忆（review）'), calling: t('a model call is starting', '正在发起模型调用'), unknown: t('her state could not be read', '暂时读不到她的状态') })[reason] ?? reason;
const fileLabel = name => ({ config: 'config.json', persona: t('persona file', '人格文件'), prompt: t('system prompt file', '系统提示词文件'), credentials: t('credentials', '凭据文件') })[name] ?? name;
const phaseLabel = phase => ({
  idle: t('Idle', '空闲'),
  thinking: t('Thinking', '思考中'),
  acting: t('Acting', '执行行动'),
  resting: t('Resting', '休息中'),
  paused: t('Paused', '已暂停'),
  reviewing: t('Reviewing', '记忆复盘'),
})[phase] ?? phase;
const phaseTone = phase => ({
  idle: '',
  thinking: 'info',
  acting: 'accent',
  resting: 'warn',
  paused: 'warn',
  reviewing: 'info',
})[phase] ?? '';

function recentActions(actions, liveItems) {
  const live = new Map(liveItems.map(item => [item.id, item]));
  return (actions ?? []).slice(0, 12).map(action => live.get(action.id) ?? ({
    id: action.id, at: action.createdAt, type: 'action', actionKind: action.kind, title: action.kind,
    text: JSON.stringify(action.args), state: action.status, source: action.conversation,
  }));
}

function ServiceControls({ overview, refresh }) {
  const [confirm, setConfirm] = useState(null);
  const [starting, setStarting] = useState(false);
  const job = overview.job;
  const waiting = job && ['waiting', 'running'].includes(job.state);
  const act = async (action, whenIdle = true) => {
    setConfirm(null);
    if (action === 'start') setStarting(true);
    try { await api('/api/service', { method: 'POST', body: { action, whenIdle } }); refresh(); }
    catch (error) { failed(error); }
    finally { if (action === 'start') setStarting(false); }
  };
  if (!overview.service) return html`<span class="muted small">${t('Set webui.service or run with --managed to control the daemon here.', '设置 webui.service 或使用 --managed 启动后可在此启停常驻进程。')}</span>`;
  return html`
    ${overview.daemon.running
      ? html`<button disabled=${waiting} onClick=${() => setConfirm('restart')}>${t('Restart…', '重启…')}</button><button class="ghost" disabled=${waiting} onClick=${() => setConfirm('stop')}>${t('Stop…', '停止…')}</button>`
      : html`<button class="primary" disabled=${starting} onClick=${() => act('start')}>${starting ? t('Starting…', '启动中…') : t('Start', '启动')}</button>`}
    ${waiting && job.state === 'waiting' ? html`<button class="ghost" onClick=${() => api('/api/service/job', { method: 'DELETE' }).then(refresh, failed)}>${t('Cancel waiting', '取消等待')}</button>` : null}
    ${confirm ? html`<${Modal} title=${confirm === 'restart' ? t('Restart the daemon', '重启常驻进程') : t('Stop the daemon', '停止常驻进程')} onClose=${() => setConfirm(null)}
      footer=${html`<button class="ghost danger" onClick=${() => act(confirm, false)}>${t('Now, cutting work short', '立即执行（中断当前工作）')}</button><button class="primary" onClick=${() => act(confirm, true)}>${t('When she is idle', '等她空闲后执行')}</button>`}>
      <p>${t('Stopping throws away the thought under way and a memory review in progress. Waiting holds the restart until both are done, for up to 15 minutes, and gives up rather than cut them short.', '停止会丢弃正在进行的思考和记忆整理。选择等待会在两者都结束后再执行，最多等 15 分钟；超时则放弃，不会强行中断。')}</p>
      ${overview.busy.length ? html`<p class="note warn">${t('Right now: ', '当前：')}${overview.busy.map(reasonLabel).join('、')}</p>` : html`<p class="note ok">${t('She is idle right now.', '她现在空闲。')}</p>`}
      ${confirm === 'restart' ? html`<${ContextNote} context=${overview.context} />` : null}
    <//>` : null}`;
}

function JobNote({ job }) {
  if (!job || (['done', 'cancelled'].includes(job.state) && Date.now() - job.startedAt > 120_000)) return null;
  const action = job.action === 'restart' ? t('Restart', '重启') : t('Stop', '停止');
  if (job.state === 'waiting') return html`<p class="note">${action} ${t('waits for: ', '等待中：')}${job.waitingFor.map(reasonLabel).join('、') || t('checking', '检查中')} · ${t('gives up at', '截止')} ${time(job.deadline, false)}</p>`;
  if (job.state === 'running') return html`<p class="note">${action} ${t('in progress…', '执行中…')}</p>`;
  if (job.state === 'failed') return html`<p class="note error">${action} ${t('did not happen: ', '未执行：')}${job.message}</p>`;
  if (job.state === 'done') return html`<p class="note ok">${action} ${t('done', '完成')} · ${ago(job.startedAt)}</p>`;
  return null;
}

function Logs() {
  const [data, setData] = useState(null);
  const load = () => api('/api/logs?lines=300&trace=80').then(setData, failed);
  return html`<${Card} title=${t('Runtime log & trace', '运行日志与 Trace')} actions=${html`<button class="ghost" onClick=${load}>${data ? t('Refresh', '刷新') : t('Load logs', '加载日志')}</button>`}>
    ${data ? html`<details open><summary>runtime.log</summary><pre class="log">${data.text || t('(empty)', '（空）')}</pre></details>
      <details open><summary>trace (${data.trace.length})</summary><div class="table-wrap"><table class="table small"><thead><tr><th>${t('Time', '时间')}</th><th>${t('Kind', '类型')}</th><th>${t('Payload', '数据')}</th></tr></thead><tbody>${data.trace.map(row => html`<tr key=${row.id}><td class="mono nowrap">${time(row.at)}</td><td class="mono nowrap">${row.kind}</td><td class="mono clip">${row.data}</td></tr>`)}</tbody></table></div></details>`
      : html`<p class="muted small">${t('Loads the tail of runtime.log and the latest SQLite trace rows on demand.', '按需读取 runtime.log 末尾以及最新的数据库 trace 记录。')}</p>`}
  <//>`;
}

function StoredRecentEvents({ onExpand }) {
  const state = useAsync(() => api('/api/events/recent?limit=12'));
  const [seed, setSeed] = useState(null);
  if (!state.data && state.loading) return html`<${Loading} state=${state} />`;
  const items = state.data?.items ?? [];
  return html`<${Card} title=${html`<span class="feed-heading"><${Icon} name="pulse" />${items.length ? t('Recent recorded events', '近期已保存事件') : t('Recent moments', '最近发生')}</span>`}
    subtitle=${items.length ? t('Read directly from life.sqlite so you can inspect recent context and save replay cases even offline.', '直接只读自 life.sqlite，离线时也可回顾并收藏为回放用例。') : undefined}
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
      title=${t('Waiting for a new moment', '等待新的故事发生')}
      description=${t('Conversations, observations, and everyday moments will appear here once the daemon starts receiving events.', '常驻进程启动并收到消息后，对话、观察与日常片段都会自动呈现在这里。')} />`}
    ${seed ? html`<${ReplayCaptureModal} seed=${seed} onClose=${() => setSeed(null)} />` : null}
  <//>`;
}

function OnboardingCard({ overview, refresh, onOpenLocalChat, onDismiss }) {
  const onboarding = overview.onboarding;
  const [busyAction, setBusyAction] = useState('');
  const [setupError, setSetupError] = useState('');
  if (!onboarding) return null;

  const filesOk = Boolean(onboarding.configExists && onboarding.configValid && onboarding.personaExists);
  const modelOk = Boolean(onboarding.modelReady);
  const localChatOk = Boolean(onboarding.hasEnabledLocalChat);
  const chatOk = Boolean(onboarding.hasEnabledChat);
  const daemonOk = Boolean(overview.daemon?.running);
  // Keep the selected profile a single literal argument when pasted into a POSIX shell.
  const path = overview.configPath || 'config.json';
  const configFile = /^[a-zA-Z0-9_./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
  const initCmd = t(`npm run dev -- init --config ${configFile}`, `npm run dev -- init --lang zh --config ${configFile}`);
  const runCmd = `npm run dev -- run --config ${configFile}`;

  const copyCommand = async cmd => {
    try {
      await navigator.clipboard?.writeText(cmd);
      toast(t('Command copied.', '命令已复制。'), 'ok');
    } catch {
      toast(cmd, 'info');
    }
  };

  const runInit = async lang => {
    setBusyAction(`init:${lang}`);
    setSetupError('');
    try {
      await api('/api/onboarding/init', { method: 'POST', body: { lang, installLocalChat: true } });
      toast(lang === 'zh' ? '已生成初始配置并启用本地对话。' : 'Starter files created and local-chat enabled.', 'ok');
      await refresh?.();
    } catch (err) {
      setSetupError(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const setupLocalChat = async () => {
    setBusyAction('local-chat');
    setSetupError('');
    try {
      const result = await api('/api/onboarding/local-chat', { method: 'POST', body: { hash: overview.config.hash } });
      if (result?.reloadError) {
        toast(t(`local-chat enabled (${result.instanceId}); hot-reload note: ${result.reloadError}`, `已启用本地对话（${result.instanceId}）；热重载提示：${result.reloadError}`), 'warn');
      } else if (result.reload) {
        notifyAppReload(result.reload);
      } else {
        toast(t('Local chat settings saved. Start the daemon to chat.', '已保存本地对话配置，启动常驻进程后即可聊天。'), 'info');
      }
      await refresh?.();
    } catch (err) {
      setSetupError(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const startManagedDaemon = async () => {
    setBusyAction('start');
    setSetupError('');
    try {
      await api('/api/service', { method: 'POST', body: { action: 'start' } });
      toast(t('Daemon started.', '常驻进程已启动。'), 'ok');
      await refresh?.();
    } catch (err) {
      setSetupError(err.message);
    } finally {
      setBusyAction('');
    }
  };

  const canStartFromUi = Boolean(overview.service);
  const doneCount = [filesOk, modelOk, chatOk, daemonOk].filter(Boolean).length;
  return html`<${Card}
    class="onboarding-card"
    title=${html`<span class="feed-heading"><${Icon} name="spark" />${t('First-run setup', '首次使用引导')}</span>`}
    subtitle=${onboarding.ready
      ? t('Everything is running. Open Local Chat to try a two-room conversation right away.', '基础环境已就绪，点击「打开本地对话」即可立刻体验双房间聊天。')
      : t('Complete these steps to start chatting locally — no Discord, Telegram, or QQ account needed.', '按以下步骤即可在本地开始对话，无需先申请 Discord、Telegram 或 QQ 账号。')}
    actions=${html`
      <${Badge} kind=${onboarding.ready ? 'ok' : 'info'}>${doneCount} / 4<//>
      <button type="button" class="ghost tiny" onClick=${onDismiss}>${t('Hide', '收起')}</button>
    `}>
    ${setupError ? html`<p class="note error small" style="margin:0 0 10px">${setupError}</p>` : null}
    <ol class="onboarding-steps">
      <li class=${`onboarding-step ${filesOk ? 'is-done' : ''}`}>
        <span class="onboarding-step-num">${filesOk ? '✓' : '1'}</span>
        <div class="onboarding-step-body">
          <strong>${t('Starter files', '初始配置与人设')}</strong>
          <div class="small muted">
            ${filesOk
              ? t('config.json, persona.md, and credentials.json are in place.', 'config.json、人设文件与凭据文件已就绪。')
              : !onboarding.configExists
                ? t('Create starter config.json, persona.md, 0600 credentials.json, and local-chat.', '生成初始 config.json、persona.md、0600 权限凭据文件并安装本地对话。')
                : t('config.json exists but could not be loaded cleanly.', 'config.json 已存在，但当前无法正常加载。')}
          </div>
          ${!onboarding.configExists ? html`<div class="onboarding-cmd"><code>${initCmd}</code><button type="button" class="ghost tiny" onClick=${() => copyCommand(initCmd)}><${Icon} name="copy" />${t('Copy', '复制')}</button></div>` : null}
        </div>
        <div class="onboarding-step-actions">
          ${filesOk ? html`<${Badge} kind="ok">${t('Done', '已完成')}<//>` : !onboarding.configExists ? html`
            <button type="button" class="primary tiny" disabled=${Boolean(busyAction)} onClick=${() => runInit('zh')}>${busyAction === 'init:zh' ? '初始化中…' : '初始化（中文）'}</button>
            <button type="button" class="ghost tiny" disabled=${Boolean(busyAction)} onClick=${() => runInit('en')}>${busyAction === 'init:en' ? 'Initializing…' : 'Initialize (EN)'}</button>
          ` : html`<a class="button ghost tiny" href="#/config">${t('Fix config', '去修复')}</a>`}
        </div>
      </li>
      <li class=${`onboarding-step ${modelOk ? 'is-done' : ''}`}>
        <span class="onboarding-step-num">${modelOk ? '✓' : '2'}</span>
        <div class="onboarding-step-body">
          <strong>${t('Model & API key', '模型与密钥')}</strong>
          <div class="small muted">
            ${modelOk
              ? t('Model and credentials are configured.', '模型与 API 密钥均已配置完成。')
              : !onboarding.modelConfigured
                ? t('Choose a vision-capable model ID (still using the example placeholder).', '请选择一个支持图片的模型 ID（当前仍是示例占位符）。')
                : !onboarding.modelKeySet
                  ? t(`Add ${onboarding.modelKeyEnv} in Models & keys (stored with 0600 permissions).`, `请在「模型与凭据」中填入 ${onboarding.modelKeyEnv}（以 0600 权限本地保存）。`)
                  : onboarding.modelProblem || t('Review model configuration before starting.', '启动前请检查模型配置。')}
          </div>
        </div>
        <div class="onboarding-step-actions">
          ${modelOk ? html`<${Badge} kind="ok">${t('Done', '已完成')}<//>` : html`<a class=${`button tiny ${filesOk ? 'primary' : 'ghost'}`} href="#/models">${t('Configure model', '去配置模型')}</a>`}
        </div>
      </li>
      <li class=${`onboarding-step ${chatOk ? 'is-done' : ''}`}>
        <span class="onboarding-step-num">${chatOk ? '✓' : '3'}</span>
        <div class="onboarding-step-body">
          <strong>${t('Local chat', '本地对话通道')}</strong>
          <div class="small muted">
            ${localChatOk
              ? t('local-chat is installed and enabled (includes main & lounge starter rooms).', 'local-chat 已安装并启用（内置 main 与 lounge 两个示例房间）。')
              : chatOk
                ? t('Another chat app is enabled; you can still add local-chat for offline testing.', '已启用其他聊天应用；如需本地测试也可随时开启 local-chat。')
                : onboarding.localChatError
                  ? onboarding.localChatError
                  : onboarding.localChatInstalled
                    ? t('local-chat is installed — enable an instance to start chatting.', 'local-chat 已安装，启用一个实例即可开始对话。')
                    : t('Install and enable local-chat (no external credentials required).', '安装并启用 local-chat（无需任何外部平台凭据）。')}
          </div>
        </div>
        <div class="onboarding-step-actions">
          ${localChatOk
            ? html`<${Badge} kind="ok">${t('Done', '已完成')}<//>`
            : filesOk && !onboarding.localChatError
              ? html`<button type="button" class=${`tiny ${chatOk ? 'ghost' : 'primary'}`} disabled=${Boolean(busyAction)} onClick=${setupLocalChat}>
                  ${busyAction === 'local-chat'
                    ? t('Setting up…', '配置中…')
                    : onboarding.localChatInstalled
                      ? t('Enable local-chat', '启用本地对话')
                      : t('Install & enable', '安装并启用')}
                </button>`
              : html`<a class="button ghost tiny" href="#/apps">${t('Open Apps', '前往应用页')}</a>`}
        </div>
      </li>
      <li class=${`onboarding-step ${daemonOk ? 'is-done' : ''}`}>
        <span class="onboarding-step-num">${daemonOk ? '✓' : '4'}</span>
        <div class="onboarding-step-body">
          <strong>${t('Start & say hello', '启动并开始第一次对话')}</strong>
          <div class="small muted">
            ${daemonOk
              ? t('Daemon is running. Open Local Chat to send your first message.', '常驻进程已在运行，打开本地对话即可发第一条消息。')
              : canStartFromUi
                ? t('Start the background daemon right here, then open Local Chat.', '直接点击右侧按钮启动后台进程，即可立即打开本地对话。')
                : t('Start the daemon in a terminal, then open Local Chat here.', '在终端启动常驻进程后，即可直接在此打开本地对话。')}
          </div>
          ${!daemonOk && !canStartFromUi ? html`<div class="onboarding-cmd"><code>${runCmd}</code><button type="button" class="ghost tiny" onClick=${() => copyCommand(runCmd)}><${Icon} name="copy" />${t('Copy', '复制')}</button></div>` : null}
        </div>
        <div class="onboarding-step-actions">
          ${daemonOk && localChatOk
            ? html`<button type="button" class="primary tiny" onClick=${onOpenLocalChat}><${Icon} name="chat" />${t('Open local chat', '打开本地对话')}</button>`
            : daemonOk
              ? html`<a class="button ghost tiny" href="#/apps">${t('Open Apps', '前往应用页')}</a>`
              : canStartFromUi
                ? html`<button type="button" class="primary tiny" disabled=${Boolean(busyAction) || !filesOk || !modelOk} onClick=${startManagedDaemon}>${busyAction === 'start' ? t('Starting…', '启动中…') : t('Start daemon', '启动服务')}</button>`
                : html`<${Badge} kind="warn">${t('Waiting', '待启动')}<//>`}
        </div>
      </li>
    </ol>
  <//>`;
}

export function Overview({ overview, live, refresh, autoOpenLocalChat = false, onConsumedAutoOpenLocalChat }) {
  const [tab, setTab] = useState('now');
  const [hideOnboarding, setHideOnboarding] = useState(false);
  const [localChatOpen, setLocalChatOpen] = useState(false);
  const status = overview.status ?? {};
  const display = live.status ?? {};
  const daemon = overview.daemon;
  const control = async args => {
    try { await api('/api/control', { method: 'POST', body: { args } }); toast(t('Done', '已执行'), 'ok'); refresh(); }
    catch (error) { failed(error); }
  };
  const paused = display.paused ?? status.paused;
  const lifeEnabled = display.lifeEnabled ?? status.lifeEnabled;
  const context = display.contextTokens != null ? `${number(display.contextTokens)} / ${number(display.inputBudget ?? display.contextLimit)}` : '—';
  const ratio = display.contextTokens != null ? Math.min(1, display.contextTokens / (display.inputBudget || display.contextLimit || 1)) : 0;
  const busy = display.busy;
  const available = daemon.running && live.connected;
  const totalMemories = Object.values(overview.counts ?? {}).reduce((a, b) => a + b, 0);
  const embodimentItem = (live.items ?? []).find(item => item.kind === 'embodiment' || item.id === 'embodiment:state');
  const livePhase = available
    ? (embodimentItem?.embodiment?.phase ?? (embodimentItem?.kind === 'embodiment' ? embodimentItem.state : undefined) ?? display.embodimentPhase)
    : undefined;
  const isResting = Boolean(
    embodimentItem?.embodiment?.resting
    || (lifeEnabled && (status.wakes ?? []).some(wake => wake.rest && wake.status === 'pending' && wake.dueAt > Date.now())),
  );
  const kernelPhase = !daemon.running
    ? null
    : livePhase
      ?? (paused
        ? 'paused'
        : busy?.stage === 'tool'
          ? 'acting'
          : busy
            ? 'thinking'
            : overview.activity?.reviewing
              ? 'reviewing'
              : isResting
                ? 'resting'
                : live.connected
                  ? 'idle'
                  : null);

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
  const showOnboarding = Boolean(onboarding && !hideOnboarding && (!onboarding.ready || !onboarding.hasEvents));
  const replyStatus = computeOverallReplyStatus({ overview, live });
  const showReplyStrip = ['error', 'paused', 'thinking', 'received', 'silent', 'unknown', 'interrupted'].includes(replyStatus.kind);

  useEffect(() => {
    if (autoOpenLocalChat && localChatInstance && daemon.running) {
      setLocalChatOpen(true);
      onConsumedAutoOpenLocalChat?.();
    }
  }, [autoOpenLocalChat, Boolean(localChatInstance), daemon.running]);

  return html`
    <${PageHeader} title=${t('Overview & live', '状态总览与动态')} eyebrow="QUIET MOON · OBSERVATORY" description=${t('The present moment, her continuing state, and live observations.', '她的此刻、正在继续的生活，以及实时流动的观察与行动。')}>
      <button class=${paused ? 'primary' : ''} disabled=${!available} onClick=${() => control([paused ? 'resume' : 'pause'])}>${paused ? t('Resume thinking', '恢复思考') : t('Pause thinking', '暂停思考')}</button>
      <${ServiceControls} overview=${overview} refresh=${refresh} />
    <//>
    ${!daemon.running && overview.service?.lastError ? html`<p class="note error">${t('Last daemon exit: ', '上次后台异常退出：')}${overview.service.lastError}</p>` : null}
    ${!overview.config.valid && (!overview.onboarding || overview.onboarding.configExists || hideOnboarding) ? html`<p class="note error">${t('The configuration does not load: ', '配置无法加载：')}${overview.config.error} — <a href="#/config">${t('fix it', '去修复')}</a></p>` : null}
    ${daemon.running && daemon.changed.length ? html`<div class="note warn"><div>${t('Changed since the daemon started: ', '常驻进程启动后修改过：')}${daemon.changed.map(fileLabel).join('、')}${t('. A restart puts them to use.', '。重启后生效。')}</div><${ContextNote} context=${overview.context} /></div>` : null}
    <${JobNote} job=${overview.job} />

    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['now', t('Now', '此刻')],
      ['timeline', t('Live activity', '实时动态'), live.items.length || undefined],
      ['logs', t('Logs & trace', '日志与追踪')],
    ]} />

    <div hidden=${tab !== 'now'} class="stack">
      ${showOnboarding ? html`<${OnboardingCard} overview=${overview} refresh=${refresh} onOpenLocalChat=${() => setLocalChatOpen(true)} onDismiss=${() => setHideOnboarding(true)} />` : null}
      <section class="activity-hero">
        <div class="hero-copy">
          <div class="row wrap">
            <${Badge} kind=${!daemon.running ? 'bad' : !live.connected ? 'warn' : paused ? 'warn' : 'ok'}>
              ${!daemon.running ? t('Service stopped', '服务未运行') : !live.connected ? t('Reconnecting', '正在重新连接') : paused ? t('Thinking paused', '思考已暂停') : display.phase ?? t('Active', '运行中')}
            <//>
            ${kernelPhase ? html`<${Badge} kind=${phaseTone(kernelPhase)}><span class="phase-dot"></span>${t('Phase', '状态')}: ${phaseLabel(kernelPhase)}<//>` : null}
            <${Badge}>${lifeEnabled ? t('Autonomous life on', '自主生活已开启') : t('Autonomous life off', '自主生活已关闭')}<//>
            <button class="link small" disabled=${!available} onClick=${() => control(['life', lifeEnabled ? 'off' : 'on'])}>${lifeEnabled ? t('Turn off', '关闭') : t('Turn on', '开启')}</button>
          </div>
          <h2>${!daemon.running ? t('Waiting for the next awakening.', '静候下一次启动。') : !live.connected ? t('Waiting for live telemetry.', '等待实时连接恢复。') : display.activity || status.activity || t('Quietly observing her surroundings.', '正安静地留意周围的动静。')}</h2>
          <p>${busy
            ? t(`Working for ${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} requests · ${busy.completedTools ?? 0} tools`, `已进行 ${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} 次请求 · ${busy.completedTools ?? 0} 次工具调用`)
            : overview.activity.reviewing
              ? t('Consolidating recent experiences in background memory review.', '后台记忆复盘正在整理最近的经历。')
              : paused
                ? t('Thinking and automatic wakes are paused; incoming environment events continue to be saved.', '思考与自动唤醒已暂停；收到的环境事件仍会持续记录。')
                : t('No thought or memory review is currently in flight.', '当前没有正在进行的思考或记忆整理。')}</p>
          ${showReplyStrip ? html`<div class=${`reply-status-strip tone-${replyStatus.tone || 'neutral'}`} data-reply-kind=${replyStatus.kind}>
            <span class=${`dot ${replyStatus.tone === 'muted' ? '' : replyStatus.tone}`}></span>
            <strong>${replyStatus.label}</strong>
            <span class="small muted">${replyStatus.detail}</span>
          </div>` : null}
          <div class="hero-shortcuts">
            ${localChatInstance ? html`<button type="button" class="hero-shortcut-primary" disabled=${!daemon.running} title=${daemon.running ? t('Open Local Chat', '打开本地对话') : t('Start the daemon first', '请先启动常驻进程')} onClick=${() => setLocalChatOpen(true)}><${Icon} name="chat" />${t('Local chat', '本地对话')}</button>` : null}
            <a href="#/apps"><${Icon} name="apps" />${t('Apps & accounts', '应用与账号')}</a>
            <a href="#/memories/diary"><${Icon} name="diary" />${t('Diary timeline', '翻阅日记')}</a>
            <a href="#/memories/people"><${Icon} name="people" />${t('People & impressions', '人物图鉴')}</a>
            <a href="#/analytics"><${Icon} name="analytics" />${t('Cost & cache trends', '用量与缓存')}</a>
            <a href="#/workbench/health"><${Icon} name="health" />${t('Health check', '健康诊断')}</a>
          </div>
        </div>
        <div class="hero-orbit" aria-hidden="true"></div>
        <div class="hero-moon" aria-hidden="true"></div>
      </section>

      <div class="stats">
        <${StatTile} label=${t('Model calls today', '今日模型调用')} value=${number(display.modelCallsToday ?? status.modelCallsToday)} sub=${html`<a class="small" href="#/analytics">${t('Open analytics ↗', '查看用量分析 ↗')}</a>`} />
        <${StatTile} label=${t('Actions this hour', '本小时行动')} value=${number(display.actionsThisHour ?? status.actionsThisHour)} sub=${t('External platform actions', '平台对外行动计数')} />
        <${StatTile} label=${t('Pending events', '待处理事件')} value=${number(display.pendingEvents ?? status.pendingEvents)} sub=${t('Queued observations', '队列中的待观察事件')} />
        <${StatTile} label=${t('Working context', '工作上下文')} value=${context} meter=${ratio} sub=${overview.context?.continues === false ? t('Restart starts fresh context', '重启后将新建上下文') : t('Continuous across restarts', '跨重启连续保持')} />
      </div>

      <div class="grid2 overview-grid">
        ${tab === 'now' ? (live.items.length
          ? html`<${ActivityFeed} compact items=${live.items} connected=${live.connected} onExpand=${() => setTab('timeline')} />`
          : html`<${StoredRecentEvents} onExpand=${() => setTab('timeline')} />`) : null}
        <${Card} title=${t('Current activity & schedule', '当前活动与后续计划')} subtitle=${t('Self-directed wakes, commitments, and ongoing pursuits.', '自主安排的唤醒、对外承诺与持续在做的事。')}>
          <p class=${display.activity || status.activity ? '' : 'muted small'}>${display.activity || status.activity || t('No active focus set.', '目前没有设定特定当前活动。')}</p>
          ${status.wakes?.length ? html`<table class="table small"><tbody>${status.wakes.map(wake => html`<tr key=${wake.id}><td class="nowrap mono">${time(wake.dueAt, false)}</td><td><${Badge} kind=${wake.kind === 'commitment' ? 'info' : ''}>${wake.kind === 'commitment' ? t('commitment', '承诺') : t('life', '生活')}<//>${wake.rest ? html` <${Badge} kind="warn">${t('rest', '休息')}<//>` : null}</td><td>${wake.title}</td></tr>`)}</tbody></table>` : html`<p class="muted small">${t('No scheduled wakes.', '没有安排中的唤醒计划。')}</p>`}
          ${status.pursuits?.length ? html`<h3>${t('Ongoing pursuits', '持续在做的事')}</h3><ul class="plain">${status.pursuits.map(pursuit => html`<li key=${pursuit.id}><strong>${pursuit.title}</strong>${pursuit.fictional ? html` <${Badge} kind="warn">${t('fiction', '虚构')}<//>` : null}<div class="muted small">${pursuit.progress} · ${ago(pursuit.updatedAt)}</div></li>`)}</ul>` : null}
        <//>
      </div>

      <div class="stats secondary">
        <${StatTile} label=${t('Daemon process', '常驻进程')} kind=${daemon.running ? 'ok' : 'bad'} value=${daemon.running ? t('Running', '运行中') : t('Stopped', '未运行')} sub=${daemon.running ? `PID ${daemon.pid} · ${duration(Date.now() - daemon.startedAt)}` : (overview.service?.ActiveState ?? t('Offline read-only mode', '离线只读浏览模式'))} />
        <${StatTile} label=${t('Platform link', '平台连接')} kind=${live.connected ? '' : 'warn'} value=${display.connection ?? (live.connected ? t('Connected', '已连接') : t('Offline', '未连接'))} sub=${live.connected ? display.model : live.message} />
        <${StatTile} label=${t('Memory review', '记忆整理')} value=${overview.activity.reviewing ? t('Reviewing', '整理中') : t('Idle', '空闲')} sub=${overview.activity.reviewing ? duration(Date.now() - overview.activity.reviewing) : overview.activity.lastTrace ? `${t('Last trace', '最近记录')} ${ago(overview.activity.lastTrace.at)}` : null} />
        <${StatTile} label=${t('Active memories', '生效记忆总数')} value=${number(totalMemories)} sub=${html`<a class="small" href="#/memories/all">${['experience', 'note', 'impression', 'habit'].map(k => `${({ experience: t('exp', '经历'), note: t('notes', '日记'), impression: t('imp', '印象'), habit: t('hab', '习惯') })[k]} ${overview.counts?.[k] ?? 0}`).join(' · ')}</a>`} />
      </div>

      ${tab === 'now' && status.actions?.length ? html`<${ActivityFeed} compact title=${t('Recent actions', '最近行动')} limit=${12} items=${recentActions(status.actions, live.items)} />` : null}
    </div>

    ${tab === 'timeline' ? html`<${ActivityFeed} items=${live.items} connected=${live.connected} />` : null}
    <div hidden=${tab !== 'logs'}><${Logs} /></div>
    ${localChatOpen && localChatInstance ? html`<${AppViewModal} instance=${localChatInstance} overview=${overview} live=${live} refresh=${refresh} onClose=${() => setLocalChatOpen(false)} />` : null}`;
}

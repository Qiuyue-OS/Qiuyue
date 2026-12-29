import { t } from './lib.js';

const phases = () => ({
  idle: t('Idle', '空闲'),
  thinking: t('Thinking', '思考中'),
  acting: t('Acting', '执行行动'),
  resting: t('Resting', '休息中'),
  paused: t('Paused', '已暂停'),
  reviewing: t('Reviewing', '整理记忆'),
});

/** Process presence, command readiness and the live stream are distinct.
 * An active lease alone cannot confirm that a new instance is ready. */
export function runtimeState(overview, live, stale = false) {
  const { daemon, service, status, job } = overview;
  const starting = service?.ActiveState === 'activating' || (daemon.running && status?.ready === false);
  const stopping = service?.ActiveState === 'deactivating';
  const transitioning = starting || stopping || job?.state === 'running';
  const liveConnected = Boolean(live?.connected);
  const ready = daemon.running && !transitioning && !stale && (status?.ready === true || liveConnected);
  const current = ready && liveConnected ? live.status ?? {} : {};
  const paused = current.paused ?? status?.paused;
  const lifeEnabled = current.lifeEnabled ?? status?.lifeEnabled;
  const event = live?.items?.find(item => item.kind === 'embodiment' || item.id === 'embodiment:state');
  const resting = event?.embodiment?.resting || (lifeEnabled && status?.wakes?.some(wake =>
    wake.rest && wake.status === 'pending' && wake.dueAt > Date.now()));
  const phase = paused ? 'paused'
    : event?.embodiment?.phase ?? (event?.kind === 'embodiment' ? event.state : undefined) ?? current.embodimentPhase
      ?? (current.busy?.stage === 'tool' ? 'acting'
        : current.busy ? 'thinking' : overview.activity?.reviewing ? 'reviewing' : resting ? 'resting' : 'idle');
  const liveConnecting = live?.state === 'connecting' && overview.live?.connected !== false;
  const liveDown = Boolean(daemon.running && !transitioning && !stale && !liveConnected && !liveConnecting);
  const liveReconnecting = liveDown && live?.state === 'reconnecting';
  const liveMessage = live?.message || overview.live?.message || '';
  const liveNotice = liveDown ? {
    label: liveReconnecting ? t('Reconnecting', '实时重连中') : t('Live feed disconnected', '动态未连接'),
    tone: 'warn',
    reconnecting: liveReconnecting,
    title: liveMessage || (liveReconnecting
      ? t('Page connection lost; reconnecting', '网页连接中断，正在重连')
      : t('Live updates are disconnected; waiting to reconnect', '实时动态连接已断开，正在等待重连')),
  } : null;
  const state = (label, tone, detail = label, notice = /** @type {typeof liveNotice} */ (null)) => ({
    ready,
    transitioning,
    current,
    paused,
    lifeEnabled,
    label,
    detail,
    tone,
    liveDisconnected: Boolean(notice),
    liveNotice: notice,
  });
  if (stale) return state(t('Status unavailable', '状态待更新'), 'warn');
  if (starting) return state(t('Starting', '正在启动'), 'info');
  if (stopping) return state(t('Stopping', '正在停止'), 'info');
  if (job?.state === 'running') return state(job.action === 'restart' ? t('Restarting', '正在重启') : t('Stopping', '正在停止'), 'info');
  if (!daemon.running) return service?.lastError || service?.ActiveState === 'failed'
    ? state(t('Service error', '服务异常'), 'bad') : state(t('Stopped', '未启动'), '');
  if (paused) return state(t('Paused', '已暂停'), 'warn', t('Paused', '已暂停'), liveNotice);
  if (!ready) return state(t('Starting', '正在启动'), 'info', t('Starting', '正在启动'), liveReconnecting ? liveNotice : null);
  const label = t('Running', '运行中');
  const detail = liveConnected && Object.hasOwn(phases(), phase) ? `${label} · ${phases()[phase]}` : label;
  return state(label, 'ok', detail, liveNotice);
}

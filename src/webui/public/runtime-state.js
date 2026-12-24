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
  const ready = daemon.running && !transitioning && !stale && (status?.ready === true || live.connected);
  const current = ready && live.connected ? live.status ?? {} : {};
  const paused = current.paused ?? status?.paused;
  const lifeEnabled = current.lifeEnabled ?? status?.lifeEnabled;
  const event = live.items?.find(item => item.kind === 'embodiment' || item.id === 'embodiment:state');
  const resting = event?.embodiment?.resting || (lifeEnabled && status?.wakes?.some(wake =>
    wake.rest && wake.status === 'pending' && wake.dueAt > Date.now()));
  const phase = paused ? 'paused'
    : event?.embodiment?.phase ?? (event?.kind === 'embodiment' ? event.state : undefined) ?? current.embodimentPhase
      ?? (current.busy?.stage === 'tool' ? 'acting'
        : current.busy ? 'thinking' : overview.activity?.reviewing ? 'reviewing' : resting ? 'resting' : 'idle');
  const state = (label, tone, detail = label) => ({ ready, transitioning, current, paused, lifeEnabled, label, detail, tone });
  if (stale) return state(t('Status unavailable', '状态待更新'), 'warn');
  if (starting) return state(t('Starting', '正在启动'), 'info');
  if (stopping) return state(t('Stopping', '正在停止'), 'info');
  if (job?.state === 'running') return state(job.action === 'restart' ? t('Restarting', '正在重启') : t('Stopping', '正在停止'), 'info');
  if (!daemon.running) return service?.lastError || service?.ActiveState === 'failed'
    ? state(t('Service error', '服务异常'), 'bad') : state(t('Stopped', '未启动'), '');
  if (paused) return state(t('Paused', '已暂停'), 'warn');
  if (!live.connected) return state(t('Live feed disconnected', '动态未连接'), 'warn');
  const label = t('Running', '运行中');
  return state(label, 'ok', `${label} · ${phases()[phase] ?? phase}`);
}

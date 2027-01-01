import { appActivityLabel, t } from './lib.js';
import { CHATGPT } from './setup-models.js';
import { piCredential } from './pi-providers.js';
import { DEEPSEEK_OAUTH } from './deepseek-session.js';

// Health belongs to the daemon. A trace, a counter, or a clock ticking past
// the retry time cannot tell us that thinking has stopped or resumed.
export function currentHealth(overview, live) {
  return (live?.connected && live.status?.health) || overview.status?.health || { state: 'ok', quarantined: 0 };
}

export function attentionIssue(health, account) {
  const { state, category, resumesAt } = health;
  if (!state || state === 'ok') return null;
  const at = resumesAt ? new Date(resumesAt).toTimeString().slice(0, 5) : '';
  if (state === 'budget_exhausted') return {
    kind: state, tone: 'warn',
    label: at ? t(`Daily limit reached, resets at ${at}`, `今日额度已用完，${at} 恢复`) : t('Daily limit reached', '今日额度已用完'),
    detail: t('Thinking will resume when the daily model call limit resets.', '每日模型调用额度恢复后，会继续思考。'),
    href: '#/config/limits', action: t('View daily limit', '查看每日上限'),
  };
  const key = category === 'auth' && !account;
  const detail = {
    auth: key ? t('Check the API key and model permissions.', '请检查 API 密钥和模型访问权限。')
      : t('Check your sign-in and model permissions.', '请检查登录状态和模型访问权限。'),
    not_found: t('Check the model name and endpoint.', '请检查模型名称和接口地址。'),
    network: t('Check the connection and model endpoint.', '请检查网络连接和模型接口地址。'),
    server_error: t('The model service is having trouble.', '模型服务暂时出现故障。'),
    quota_or_rate_limit: t('Check the model provider’s quota and request limits.', '请检查模型服务的余额和请求频率限制。'),
    timeout: t('The model took too long to respond. Check the model settings.', '模型响应超时，请检查模型设置。'),
    rejected: t('The model declined the request. Check the model settings.', '模型拒绝了请求，请检查模型设置。'),
  }[category] ?? t('Check the model settings.', '请检查模型设置。');
  const retry = state === 'retrying';
  return {
    kind: state, tone: retry ? 'warn' : 'bad', detail,
    label: !retry ? t('Model unavailable, action needed', '模型不可用，需要处理')
      : at ? t(`Model unavailable, retrying at ${at}`, `模型暂时不可用，将在 ${at} 重试`)
        : t('Model unavailable, retrying soon', '模型暂时不可用，稍后重试'),
    href: key ? '#/models/credentials' : '#/models/main',
    action: key ? t('Check key', '检查密钥') : t('Check model', '检查模型'),
  };
}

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
  const health = currentHealth(overview, live);
  const account = (current.billingMode ?? status?.billingMode) === 'subscription'
    || [CHATGPT, DEEPSEEK_OAUTH].includes(overview.onboarding?.modelKeyEnv) || !!piCredential(overview.onboarding?.modelKeyEnv);
  const issue = attentionIssue(health, account);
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
  const state = (label, tone, notice = /** @type {typeof liveNotice} */ (null), phaseLabel = '') => ({
    ready,
    transitioning,
    current,
    paused,
    lifeEnabled,
    health,
    issue,
    label,
    phaseLabel,
    detail: phaseLabel ? `${label} · ${phaseLabel}` : label,
    tone,
    liveDisconnected: Boolean(notice),
    liveNotice: notice,
  });
  const onOverview = (label, tone, notice) => ({ ...state(label, tone, notice), href: '#/overview' });
  if (stale) return onOverview(t('Status unavailable', '状态待更新'), 'warn');
  if (starting) return state(t('Starting', '正在启动'), 'info');
  if (stopping) return state(t('Stopping', '正在停止'), 'info');
  if (job?.state === 'running') return state(job.action === 'restart' ? t('Restarting', '正在重启') : t('Stopping', '正在停止'), 'info');
  if (!daemon.running) return service?.lastError || service?.ActiveState === 'failed'
    ? onOverview(t('Service error', '服务异常'), 'bad') : state(t('Stopped', '未启动'), '');
  if (paused) return onOverview(t('Paused', '已暂停'), 'warn', liveNotice);
  if (!ready) return state(t('Starting', '正在启动'), 'info', liveReconnecting ? liveNotice : null);
  const label = t('Running', '运行中');
  if (liveNotice) return state(label, issue ? 'warn' : 'ok', liveNotice);
  if (issue) return { ...state(issue.label, issue.tone), href: issue.href, attention: issue };
  const activity = phase !== 'resting' && appActivityLabel(current.appActivity);
  return state(label, 'ok', null, activity || (liveConnected && Object.hasOwn(phases(), phase) ? phases()[phase] : ''));
}

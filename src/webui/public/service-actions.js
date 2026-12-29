import { api, ContextNote, html, Modal, t, toast, useOperation } from './lib.js';

export const reasonLabel = reason => ({
  thinking: t('a thought is under way', '正在思考'),
  reviewing: t('a memory review is under way', '正在整理记忆（review）'),
  calling: t('a model call is starting', '正在发起模型调用'),
  unknown: t('their state could not be read', '暂时读不到 TA 的状态'),
})[reason] ?? reason;

export const fileLabel = name => ({
  config: 'config.json',
  persona: t('persona file', '人格文件'),
  prompt: t('system prompt file', '系统提示词文件'),
  credentials: t('credentials', '凭据文件'),
})[name] ?? name;

export const changedFilesLabel = changed =>
  (changed ?? []).map(fileLabel).join(t(', ', '、'));

export function pendingRestartTitle(changed, canManage = true) {
  const files = changedFilesLabel(changed);
  if (canManage) {
    return files
      ? t(`Changed: ${files} — click to restart the service`, `已修改：${files} — 点击重启服务`)
      : t('Restart needed — click to restart the service', '待重启 — 点击重启服务');
  }
  return files
    ? t(`Changed: ${files} — externally managed, restart manually`, `已修改：${files} — 外部托管进程，请手动重启服务`)
    : t('Restart needed — externally managed, restart manually', '待重启 — 外部托管进程，请手动重启服务');
}

export function useServiceAction({ overview, refresh, state, stale, onStarted, notify = toast } = {}) {
  const [busy, run] = useOperation();
  const waiting = ['waiting', 'running'].includes(overview?.job?.state);
  const locked = Boolean(busy || waiting || stale || state?.transitioning);
  const act = (action, whenIdle = true) => run(action, async () => {
    onStarted?.();
    try {
      const result = await api('/api/service', { method: 'POST', body: { action, whenIdle }, timeout: 35_000 });
      if (action === 'start') {
        if (!result?.started) throw new Error(t('Start not confirmed. Check service status.', '尚未确认启动，请查看服务状态。'));
        notify(t('Service started.', '服务已启动。'), 'ok');
      } else if (result?.state === 'waiting') {
        notify(
          action === 'restart'
            ? t('Restart scheduled; waiting for current work to finish.', '已安排重启，将等当前思考和整理完成后执行。')
            : t('Stop scheduled; waiting for current work to finish.', '已安排停止，将等当前思考和整理完成后执行。'),
          'info',
        );
      } else if (result?.state === 'failed') {
        throw new Error(result.message || (action === 'restart'
          ? t('Restart could not complete.', '重启未能完成。')
          : t('Stop could not complete.', '停止未能完成。')));
      } else {
        notify(
          action === 'restart'
            ? t('Restarting the service…', '正在重启服务…')
            : t('Stopping the service…', '正在停止服务…'),
          'info',
        );
      }
      return result;
    } catch (error) {
      notify(error?.message ?? error, 'error');
    } finally {
      await refresh?.();
    }
  });
  return { busy, waiting, locked, act };
}

export function ServiceActionModal({ action, overview, locked, onClose, onConfirm }) {
  if (!action) return null;
  const isRestart = action === 'restart';
  const files = isRestart ? changedFilesLabel(overview?.daemon?.changed) : '';
  return html`<${Modal}
    title=${isRestart ? t('Restart the service', '重启服务') : t('Stop the service', '停止服务')}
    onClose=${onClose}
    footer=${html`
      <button type="button" class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button type="button" class="ghost danger" disabled=${locked} onClick=${() => onConfirm(false)}>${t('Interrupt now', '立即中断并执行')}</button>
      <button type="button" class="primary" disabled=${locked} onClick=${() => onConfirm(true)}>${t('When idle', '等空闲后执行')}</button>
    `}>
    <p>${t('Waiting lets current thinking and memory review finish first.', '等空闲后执行，可以让当前思考和记忆整理先完成。')}</p>
    ${files ? html`<p class="small muted">${t('Changed files: ', '已修改的文件：')}${files}</p>` : null}
    ${overview?.busy?.length ? html`<p class="note warn">${t('Busy with ', '当前正在')}${overview.busy.map(reasonLabel).join(t(', ', '、'))}</p>` : null}
    ${overview?.job?.state === 'waiting' ? html`<p class="note">${t('A restart or stop is already waiting for current work to finish.', '已有重启或停止操作正在等待当前工作完成。')}</p>` : null}
    ${isRestart ? html`<${ContextNote} context=${overview?.context} />` : null}
  <//>`;
}

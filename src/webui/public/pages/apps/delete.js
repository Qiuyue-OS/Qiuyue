import { api, html, Modal, t, toast, useOperation, useState } from '../../lib.js';

export function DeleteInstanceModal({ instance, configHash: initialHash, onClose, onDeleted }) {
  const [configHash] = useState(initialHash);
  const [operation, perform] = useOperation();
  const busy = Boolean(operation);
  const [error, setError] = useState('');
  const confirmDelete = () => perform('delete', async () => {
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'DELETE',
        body: { hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Removed ${instance.instanceId}. Restart the daemon to stop the running instance.`, `已移除实例 ${instance.instanceId}，重启常驻进程后停止旧实例。`)
          : t(`Removed ${instance.instanceId}. Hot-reload to retire the running instance.`, `已移除实例 ${instance.instanceId}，可点击热重载立即卸载运行中的实例。`),
        'ok',
      );
      await onDeleted();
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });
  return html`<${Modal} busy=${busy} title=${t(`Delete instance "${instance.instanceId}"`, `删除实例「${instance.instanceId}」`)} onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="danger" disabled=${busy} onClick=${confirmDelete}>${busy ? t('Deleting…', '删除中…') : t('Delete instance', '确认删除')}</button>
    `}>
    ${error ? html`<p class="note error">${error}</p>` : null}
    <p>${t(
      `Remove ${instance.name} from config.json? Memories, chat history and instance files are kept.`,
      `从 config.json 移除「${instance.name}」的实例配置？记忆、聊天记录和实例文件都会保留。`,
    )}</p>
    ${instance.reloadMode === 'restart'
      ? html`<p class="note warn">${t('Restart the daemon to apply the removal.', '移除后需重启常驻进程生效。')}</p>`
      : null}
  <//>`;
}

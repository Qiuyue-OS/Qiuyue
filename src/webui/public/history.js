import { api, Badge, Card, DiffView, failed, html, Modal, t, time, toast, useAsync, useEffect, useOperation, useRef, useState } from './lib.js';

// Loading a newer file changes the comparison baseline, never the local draft.
// Close the review so the operator must see the updated diff before saving.
export function useFileReview(path, file, onClose, onReload) {
  const [busy, run] = useOperation();
  const [problem, setProblem] = useState(null);
  const note = useRef(null);
  useEffect(() => {
    if (busy || !note.current) return;
    note.current.querySelector('button')?.focus({ preventScroll: true });
    note.current.scrollIntoView?.({ block: 'center' });
  }, [problem, busy]);
  const close = () => { setProblem(null); onClose(); };
  const save = work => run('save', async () => {
    if (problem?.conflict) return;
    setProblem(null);
    try { await work(); close(); }
    catch (error) { setProblem({ message: error.message, conflict: error.status === 409 }); }
  });
  const reload = () => run('reload', async () => {
    try {
      const next = await api(path);
      if (!next?.hash || typeof (next.text ?? next.builtin) !== 'string') {
        throw new Error(t('No file version received.', '没有读到完整的文件版本。'));
      }
      file.set(next);
      onReload();
      close();
      toast(t('Latest version loaded. Review the differences before saving.', '已加载最新版本，请核对差异后再保存。'));
    } catch (error) { setProblem({ message: error.message, conflict: true, reloadFailed: true }); }
  });
  const warning = problem ? html`<div ref=${note} class="note error" role="alert">
    ${problem.conflict && !problem.reloadFailed
      ? t('This file changed elsewhere. Load the latest version to compare with your draft.', '文件已在别处修改。加载最新版本后仍会保留草稿，可重新核对差异。')
      : problem.message}
    ${problem.conflict ? html`<button class="ghost tiny" disabled=${Boolean(busy)} onClick=${reload}>${t('Load latest version', '加载最新版本')}</button>` : null}
  </div>` : null;
  return { busy: Boolean(busy), blocked: Boolean(busy || problem?.conflict), save, close, warning };
}

/** Versions kept for one of the operator's files, newest first, each comparable with the editor. */
export function History({ kind, current, onLoad, saved }) {
  const list = useAsync(() => api(`/api/history/${kind}`), [kind, saved]);
  const [open, setOpen] = useState(null);
  const view = async item => { try { setOpen({ ...item, text: (await api(`/api/history/${kind}/${item.id}`)).text }); } catch (error) { failed(error); } };
  return html`<${Card} title=${t('Version history', '历史版本')} actions=${html`<button class="ghost tiny" aria-label=${t('Refresh versions', '刷新历史版本')} onClick=${list.reload}>${t('Refresh', '刷新')}</button>`}>
    ${list.data?.length ? html`<ul class="versions">${list.data.map((item, index) => html`<li key=${item.id}><button class="link" onClick=${() => view(item)}>${time(item.at)}</button>${index === 0 ? html` <${Badge} kind="ok">${t('latest', '最新')}<//>` : null}<span class="muted small mono"> ${item.size} B</span></li>`)}</ul>`
      : html`<p class="muted small">${t('Each save keeps the version before and after it.', '每次保存都会保留修改前后的版本。')}</p>`}
    ${open ? html`<${Modal} wide title=${`${t('Version', '版本')} · ${time(open.at)}`} onClose=${() => setOpen(null)}
      footer=${html`<button class="ghost" onClick=${() => setOpen(null)}>${t('Close', '关闭')}</button><button class="primary" onClick=${() => { onLoad(open.text); setOpen(null); toast(t('Loaded into the editor; save to use it.', '已载入编辑器，保存后生效。')); }}>${t('Load into editor', '载入编辑器')}</button>`}>
      <p class="muted small">${t('Diff from this saved version to current editor draft:', '从该历史版本到当前编辑器草稿的差异：')}</p>
      <${DiffView} before=${open.text} after=${current} />
    <//>` : null}
  <//>`;
}

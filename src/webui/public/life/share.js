import { api, downloadFile, html, t, useAsync, useRef, useState } from '../lib.js';
import { useLifeDialog } from './dialog.js';
import { renderPaper } from './paper.js';

export function CardDialog({ title, close, children, footer }) {
  const ref = useLifeDialog();
  return html`<dialog class="paper-dialog" ref=${ref} aria-label=${title} onCancel=${close}>
    <header><strong>${title}</strong><button type="button" onClick=${close} aria-label=${t('Close', '关闭')}>×</button></header>
    <div class="paper-scroll">${children}</div>
    ${footer && html`<footer>${footer}</footer>`}
  </dialog>`;
}

function Preview({ diaryId, close }) {
  const canvas = useRef();
  const result = useAsync(async signal => {
    const query = diaryId ? 'diary&id=' + encodeURIComponent(diaryId) : 'week';
    const card = await api('/api/life/share-card?kind=' + query, { signal });
    if (signal.aborted) return;
    const png = await renderPaper(canvas.current, card, signal);
    if (!png?.size) throw new Error();
    return png;
  }, [diaryId]);
  const download = () => downloadFile(result.data, diaryId ? 'diary.png' : 'week.png');
  return html`<${CardDialog} title=${t('Share card', '分享卡')} close=${close}
    footer=${result.data && html`<button class="paper-action" type="button" onClick=${download}>${t('Download PNG', '下载 PNG')}</button>`}>
    ${result.loading && html`<p role="status">${t('Preparing the card…', '正在排版…')}</p>`}
    ${result.error && html`<p role="status">${result.error.status === 404 && diaryId
      ? t('This entry is unavailable for sharing.', '这篇日记暂时无法分享。')
      : t('Could not make the card. Try again later.', '暂时无法生成分享卡，请稍后再试。')}</p>`}
    <canvas hidden=${!result.data} ref=${canvas} aria-label=${t('Card preview', '分享卡预览')}></canvas>
  <//>`;
}

// Mounted by the signed-in workbench and operator-only Life views.
export function ShareCard({ diaryId }) {
  const [open, setOpen] = useState(false);
  return html`<button class="ghost tiny share-card" type="button" onClick=${() => setOpen(true)}>${t('Share card', '生成分享卡')}</button>
    ${open && html`<${Preview} diaryId=${diaryId} close=${() => setOpen(false)} />`}`;
}

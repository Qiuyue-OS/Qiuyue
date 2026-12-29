import { api, html, t, useMemo, useState } from './lib.js';

// An untouched draft keeps the saved image. A replacement without a portrait
// explicitly clears it, even when the new persona has the same wording.
export async function savePersona(text, hash, avatarDataUrl) {
  try {
    const saved = await api('/api/persona', {
      method: 'PUT', timeout: 30_000, body: { text, hash, avatarDataUrl },
    });
    if (!saved?.hash) throw new Error(t('Check the saved persona before trying again.', '请先核对已保存的人设。'));
    // Refresh other open Life windows without persisting the draft or identity.
    if (globalThis.window?.BroadcastChannel) {
      const channel = new window.BroadcastChannel('qiuyue.persona');
      channel.postMessage('saved');
      channel.close();
    }
    return saved;
  } catch (error) {
    if (error.status === 409) error.message = t('The persona changed. Reload it before saving.', '人设已在别处修改，请重新加载后再保存。');
    if (error.status === 413) error.message = t('The portrait or persona is too large. Try a smaller file.', '头像或人设过大，请缩小后再保存。');
    throw error;
  }
}

export const tooLarge = () => t('The file is too large. Choose a file up to 10 MB.', '文件过大，请选择不超过 10 MB 的文件。');

export function Portrait({ saved, draft, name, clear, disabled }) {
  // A portrait-only save can leave the text hash unchanged.
  const url = useMemo(() => saved?.avatarUrl === '/api/persona/avatar' ? saved.avatarUrl + '?v=' + Date.now() : null, [saved]);
  const src = draft === undefined ? url : draft;
  const [missing, setMissing] = useState();
  return html`<div class="persona-portrait">
    ${src && src !== missing
      ? html`<img src=${src} alt=${t('Portrait', '角色头像')} onError=${() => setMissing(src)} />`
      : html`<span aria-hidden="true">${Array.from(name?.trim() || '☾')[0]}</span>`}
    <strong dir="auto">${name}</strong>
    ${src && clear && html`<button type="button" class="link small" disabled=${disabled} onClick=${clear}>${t('Remove portrait', '清除头像')}</button>`}
  </div>`;
}

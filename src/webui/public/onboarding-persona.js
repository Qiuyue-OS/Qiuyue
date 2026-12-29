import { api, html, Modal, t, useOperation, useState } from './lib.js';
import { Portrait, tooLarge } from './persona-portrait.js';

// The card parser and its filtering rules live on the management server.
async function readCard(file, lang) {
  if (file.size > 10 * 1024 * 1024) throw new Error(t('The file exceeds 10 MiB.', '文件超过 10 MiB。'));
  if (/\.(md|txt)$/i.test(file.name)) {
    // A plain persona is the equivalent of pasting text into the editor.
    const persona = await file.text();
    if (!persona.trim() || persona.includes('\0') || persona.length > 128_000) {
      throw new Error(t('Choose a text file with 1–128,000 characters.', '请选择含 1 至 128,000 个字符的文本文件。'));
    }
    return { persona };
  }
  const dataBase64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new Error(t('Reading cancelled.', '已取消读取。')));
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.readAsDataURL(file);
  });
  const result = await api('/api/persona/import-card', {
    method: 'POST', timeout: 30_000, body: { filename: file.name, lang, dataBase64 },
  });
  if (!result?.name?.trim() || !result.persona?.trim()) {
    throw new Error(t('This card has no usable persona.', '角色卡中没有可用的人设。'));
  }
  return result;
}

export function ImportPersona({ lang, replaceDraft, onClose, onLoad }) {
  const [busy, run] = useOperation();
  const [error, setError] = useState('');
  const [card, setCard] = useState(null);
  const load = (action, work) => run(action, async () => {
    setError('');
    try { await work(); }
    catch (err) { setError(err.status === 413 ? tooLarge() : err.message); }
  });
  return html`<${Modal} class="meeting-import" title=${t('Import a persona or character card', '导入人设或角色卡')} busy=${Boolean(busy)} onClose=${onClose}
    footer=${html`<button type="button" class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button type="button" class="primary" disabled=${!card || busy} onClick=${() => load('apply', () => onLoad(card))}>
        ${t('Use this draft', '使用这份草稿')}
      </button>`}>
    <p>${t('Qiuyue OS reads the file locally. Review the extracted text before you use it.', '秋月 OS 会在本地读取文件。请先核对提取的人设内容。')}</p>
    <label>MD · TXT · PNG · JSON · CHARX · ≤ 10 MiB
      <input type="file" accept=".md,.txt,.png,.json,.charx" disabled=${busy} onChange=${event => {
        const file = event.currentTarget.files[0];
        event.currentTarget.value = '';
        if (file) load('read', async () => { setCard(null); setCard(await readCard(file, lang)); });
      }} />
    </label>
    ${busy === 'read' ? html`<p role="status">${t('Reading card…', '正在读取角色卡…')}</p>` : null}
    ${error ? html`<p role="alert" class="note error">${error}</p>` : null}
    ${card ? html`
      <${Portrait} draft=${card.avatarDataUrl} name=${card.name || t('Persona text', '人设文本')} />
      ${card.warnings?.length ? html`<p class="note warn">${t(
        'Some content was adapted or omitted. Check the wording and remove any private information.',
        '部分内容已调整或略去。请核对措辞，删除不希望分享的隐私信息。',
      )}${card.strippedFields?.length ? ' · ' + card.strippedFields.join(', ') : ''}</p>` : null}
      <textarea rows="8" readOnly aria-label=${t('Card text', '角色卡内容')} value=${card.persona}></textarea>
      <p class="muted">${replaceDraft
        ? t('This will replace your unsaved draft. Continue in setup to save it.', '这将替换未保存的草稿。回到设置后选择「下一步」才会保存。')
        : t('You can edit the name and persona before saving them in setup.', '回到设置后仍可修改名字和人设，选择「下一步」才会保存。')}</p>
    ` : null}
  <//>`;
}

const motifs = {
  default: 'M9 17V6l12-3v12M9 9l12-3M9 17a3.5 2.7 0 1 1-7 0 3.5 2.7 0 1 1 7 0M21 15a3.5 2.7 0 1 1-7 0 3.5 2.7 0 1 1 7 0',
  'chaotic-indie-buff': 'M8 6h8q4 0 5 6l1 5q0 4-4 1l-3-3H9l-3 3q-4 3-4-1l1-5Q4 6 8 6ZM6 10.5h4M8 8.5v4M15 12h.1M18 9.5h.1',
  'lin-cheng': 'M14 20q-1 2-4 1a9 9 0 1 1 11-11q.5 5-5 5t-2 5ZM7 11h.2M10 7h.2M15 8h.2M8 15h.2',
  'night-owl-sound': 'M3 10v4M7 6v12M12 3v18M17 8v8M21 10v4',
  'warm-tea-archive': 'M4 9h13v3q0 7-6 7h-1q-6 0-6-7ZM17 9h2a3 3 0 1 1-2 6M3 21h16M8 6q-2-2 0-4M13 6q-2-2 0-4',
};

export function ProfileMotif({ id }) {
  return html`<svg viewBox="0 0 24 24" class="ui-icon" aria-hidden="true">
    <path d=${motifs[id] ?? 'M5 12h14M12 5v14'} />
  </svg>`;
}

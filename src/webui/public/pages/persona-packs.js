import { Portrait, tooLarge } from '../persona-portrait.js';
import { api, downloadFile, getLang, html, Loading, Modal, Tabs, Toggle, t, useAsync, useState } from '../lib.js';

function Notes({ card, identityName }) {
  return html`
    ${card.name !== identityName && html`<p class="note">${t(
      `Loading does not rename automatically. To rename to “${card.name}”, edit Display name in Configuration.`,
      `载入不会自动改名，如需改名为「${card.name}」请到「运行配置」修改。`
    )}</p>`}
    ${card.creatorNotes ? html`<div class="note"><strong>${t('Creator notes', '作者备注')}</strong>
      <div class="pack-notes">${card.creatorNotes}</div>
    </div>` : null}`;
}

function DraftFooter({ dirty, load, text, close, avatar }) {
  return html`
    <span class="spacer small muted">${dirty
      ? t('This replaces your unsaved draft. Review the diff before saving.', '这会替换未保存的草稿。保存前请核对差异。')
      : t('Review and save in the editor to apply changes.', '载入后请在编辑器中检查并保存。')}</span>
    <button class="ghost" onClick=${close}>${t('Cancel', '取消')}</button>
    <button class="primary" disabled=${!text?.trim()} onClick=${() => load(text, avatar ?? null)}>${t('Load into editor', '载入编辑器')}</button>`;
}

function Starters({ close, load, dirty, identityName }) {
  const list = useAsync(signal => api('/api/persona/starters', { signal }));
  const [lang, setLang] = useState(getLang());
  const [id, setId] = useState('');
  const starters = (list.data?.starters.filter(item => item.language === lang) ?? [])
    .sort((a, b) => Number(b.id === 'default') - Number(a.id === 'default'));
  const card = starters.find(item => item.id === id) ?? starters[0];
  return html`<${Modal} wide title=${t('Starter templates', '预设模板')} onClose=${close}
    footer=${html`<${DraftFooter} load=${load} dirty=${dirty} text=${card?.persona} close=${close} />`}>
    <${Tabs} tabs=${[['en', 'English'], ['zh', '简体中文']]} value=${lang} onChange=${setLang} />
    ${!list.data ? html`<${Loading} state=${list} />` : html`
      ${list.data.skipped.length > 0 && html`<p class="note warn">${t('Skipped invalid or duplicate packs', '已跳过无效或重复的角色包')} · ${list.data.skipped.join(', ')}</p>`}
      <div class="pack-choices">${starters.map(item => html`<button key=${item.id} aria-pressed=${item === card} onClick=${() => setId(item.id)}>
        <strong>${item.name}</strong>
        ${item.tagline && html`<span>${item.tagline}</span>`}
        <small class="muted">${item.tags.join(' · ') || (item.id === 'default' ? t('Default', '默认') : item.id)}</small>
      </button>`)}</div>
      ${card ? html`<${Notes} card=${card} identityName=${identityName} />
        <textarea key=${lang + card.id} class="pack-draft mono" readOnly aria-label=${t('Starter preview', '模板预览')} value=${card.persona}></textarea>`
        : html`<p class="muted">${t('No templates for this language.', '该语言暂无模板。')}</p>`}
    `}
  <//>`;
}

function Notices({ card }) {
  if (!card.warnings?.length) return null;
  const warnings = {
    'stripped': t('Removed potentially unsafe content', '已移除潜在的不安全内容') + ' · ' + card.strippedFields.join(', '),
    'first_mes': t('Opening message omitted.', '已略去开场白。'),
    'alternate_greetings': t('Alternate greetings omitted.', '已略去备选开场白。'),
    'group_only_greetings': t('Group greetings omitted.', '已略去群聊开场白。'),
    '{{user}}': t('Check {{user}} references for assumptions about a single conversation partner.', '请检查 {{user}} 是否预设了固定的单聊对象。'),
    'roleplay_narration': t('Possible *action* narration. Peer adaptation removes it from examples.', '可能含有 *动作旁白*。平等聊天模式会从示例中移除。'),
    'character_book': t('World notes use enabled text only. Triggers and rules are ignored.', '世界观补充只包含已启用的静态文本，忽略触发条件和规则。'),
    'lorebook_limit': t('Some world notes exceed the limit and were omitted.', '已略去超出限制的世界观补充。'),
  };
  return html`<div class="note warn"><strong>${t('Adaptation notes', '适配提示')}</strong>
    <ul>${card.warnings.map(code => html`<li key=${code}>${warnings[code]}</li>`)}</ul>
  </div>`;
}

function readUpload(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.readAsDataURL(file);
  });
}

function ImportCard({ close, load, dirty, identityName }) {
  const [card, setCard] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [adapt, setAdapt] = useState(true);
  const [lore, setLore] = useState(false);
  const [edits, setEdits] = useState({});
  const [dragging, setDragging] = useState(false);
  const open = async file => {
    if (!file || busy) return;
    setBusy(true);
    setCard(null);
    setError('');
    setEdits({});
    setAdapt(true);
    setLore(false);
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error(t('The file exceeds 10 MiB.', '文件超过 10 MiB。'));
      const dataBase64 = await readUpload(file);
      const body = { filename: file.name, dataBase64, lang: getLang(), previewVariants: true };
      setCard(await api('/api/persona/import-card', { method: 'POST', body }));
    } catch (err) { setError(err.status === 413 ? tooLarge() : err.message); }
    finally { setBusy(false); }
  };
  const key = String(adapt) + lore;
  const variant = card?.variants?.find(item => item.adaptForPeerChat === adapt && item.includeLorebook === lore);
  const text = edits[key] ?? variant?.persona ?? card?.persona;
  const book = card?.lorebookSummary;
  return html`<${Modal} wide title=${t('Import card', '导入角色卡')} onClose=${close}
    footer=${html`<${DraftFooter} load=${load} dirty=${dirty} text=${text} avatar=${card?.avatarDataUrl} close=${close} />`}>
    <label class=${'pack-drop' + (dragging ? ' dragging' : '')}
      onDragOver=${event => { event.preventDefault(); setDragging(true); }} onDragLeave=${() => setDragging(false)}
      onDrop=${event => { event.preventDefault(); setDragging(false); open(event.dataTransfer.files[0]); }}>
      <strong>${busy ? t('Reading…', '读取中…') : t('Drop or choose a character card or persona pack', '拖入或选择角色卡或角色包')}</strong>
      <span class="muted small">PNG · JSON · .charx · .qiuyue-persona.json · ≤ 10 MiB</span>
      <input type="file" accept=".json,.png,.charx" disabled=${busy} onChange=${event => { open(event.currentTarget.files[0]); event.currentTarget.value = ''; }} />
    </label>
    ${error && html`<p class="note error" role="alert">${error}</p>`}
    ${card && html`
      <div class="row wrap pack-meta">
        <${Portrait} draft=${card.avatarDataUrl} name=${card.name} />
        <span class="small muted">${[card.creator, card.characterVersion, ...card.tags].filter(Boolean).join(' · ')}</span>
      </div>
      <${Notes} card=${card} identityName=${identityName} />
      <${Notices} card=${card} />
      ${card.variants && html`<div class="row wrap">
        <${Toggle} label=${t('Adapt for peer chat', '适配平等聊天')} value=${adapt} onChange=${setAdapt} />
        ${book && html`<${Toggle} label=${t('Include lorebook summary', '加入世界书摘要')} value=${lore} onChange=${setLore}
          disabled=${!card.variants.some(item => item.includeLorebook)} />
          <span class="muted small">${book.name} · ${t(`${book.enabledCount} of ${book.entryCount} enabled`, `已启用 ${book.enabledCount} / ${book.entryCount} 项`)}</span>`}
      </div>`}
      <label>${t('Editable draft', '可编辑草稿')}
        <textarea class="mono pack-draft" spellcheck="false" value=${text}
          onInput=${event => setEdits({ ...edits, [key]: event.currentTarget.value })}></textarea>
      </label>
    `}
  <//>`;
}

function ExportPack({ close, hash, dirty, identityName }) {
  const [creatorNotes, setNotes] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const download = async png => {
    setBusy(true);
    try {
      const body = { hash, creatorNotes, tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) };
      if (png) {
        const image = await api('/api/persona/export-card-png', { method: 'POST', body, asBlob: true, timeout: 30_000 });
        if (image.type !== 'image/png' || !image.size) throw new Error(t('Could not create the card.', '暂时无法生成领养卡。'));
        downloadFile(image, 'qiuyue-card.png');
      } else {
        const pack = await api('/api/persona/export-pack', { method: 'POST', body });
        downloadFile(new Blob([JSON.stringify(pack, null, 2) + '\n'], { type: 'application/json' }),
          pack.name.replace(/[^\p{L}\p{N}_-]+/gu, '-') + '.qiuyue-persona.json');
      }
      close();
    } catch (err) {
      setError(err.status === 409 ? t('The saved persona changed. Reload it before exporting.', '已保存的人设有变化，请重新加载后再导出。')
        : err.status === 413 ? tooLarge()
        : err.status === 400 ? t('Check the persona, tags and notes for private details, formatting codes or extra spaces.',
          '请检查已保存的人设、标签和备注，去掉隐私信息、格式标记和多余空格。') : err.message);
    }
    finally { setBusy(false); }
  };
  return html`<${Modal} busy=${busy} title=${t('Export persona pack', '导出角色包')} onClose=${close}
    footer=${html`<button class="ghost" disabled=${busy} onClick=${close}>${t('Cancel', '取消')}</button>
      <button class="ghost" disabled=${busy} onClick=${() => download(false)}>${t('Download JSON', '下载 JSON')}</button>
      <button class="primary" disabled=${busy} onClick=${() => download(true)}>${t('Export adoption card (PNG)', '导出领养卡（PNG）')}</button>`}>
    <p>${t(`Export the saved persona for ${identityName}. Configuration, memories and history stay local.`,
      `导出「${identityName}」已保存的人格。配置、记忆和历史记录保留在本地。`)}</p>
    ${dirty && html`<p class="note warn">${t('Unsaved edits will be omitted.', '不会导出未保存的修改。')}</p>`}
    <label>${t('Tags · comma separated', '标签 · 逗号分隔')}<input value=${tags} onInput=${event => setTags(event.currentTarget.value)} /></label>
    <label>${t('Creator notes · optional', '作者备注 · 可选')}
      <textarea rows="4" maxlength="32000" value=${creatorNotes} onInput=${event => setNotes(event.currentTarget.value)}></textarea></label>
    <p class="muted small">${t('The PNG uses a paper cover. Drop it into Import card to adopt this character.', 'PNG 使用纸质封面。将图片拖入「导入角色卡」即可领养。')}</p>
    ${error && html`<p class="note error" role="alert">${error}</p>`}
  <//>`;
}

export function PersonaPacks({ onLoad, identityName, hash, dirty }) {
  const [dialog, setDialog] = useState('');
  const close = () => setDialog('');
  const load = (text, avatar) => { onLoad(text, avatar); close(); };
  return html`<div class="row wrap pack-tools">
    <button class="ghost" onClick=${() => setDialog('starters')}>${t('Starter templates', '预设模板')}</button>
    <button class="ghost" onClick=${() => setDialog('import')}>${t('Import card', '导入角色卡')}</button>
    <button class="ghost" onClick=${() => setDialog('export')}>${t('Export persona pack', '导出角色包')}</button>
  </div>
  ${dialog === 'starters' && html`<${Starters} close=${close} load=${load} dirty=${dirty} identityName=${identityName} />`}
  ${dialog === 'import' && html`<${ImportCard} close=${close} load=${load} dirty=${dirty} identityName=${identityName} />`}
  ${dialog === 'export' && html`<${ExportPack} close=${close} hash=${hash} dirty=${dirty} identityName=${identityName} />`}`;
}

import { api, Badge, getLang, html, Loading, Modal, Tabs, Toggle, t, useAsync, useState } from '../lib.js';

function Notes({ card, identityName }) {
  return html`
    ${card.name !== identityName && html`<p class="note">${t(
      `Suggested identity.name is “${card.name}”. Loading this draft leaves “${identityName}” unchanged. Edit the name separately in Configuration.`,
      `建议将 identity.name 设为「${card.name}」。载入草稿不会更改当前名称「${identityName}」，可在配置中单独修改。`
    )}</p>`}
    <div class="note"><strong>${t('Creator notes · operator only', '作者备注 · 仅运营者可见')}</strong>
      <div class="pack-notes">${card.creatorNotes || t('None supplied', '无备注')}</div>
    </div>`;
}

function DraftFooter({ dirty, load, text, close }) {
  return html`
    <span class="spacer small muted">${dirty
      ? t('This replaces your unsaved draft. Review the diff before saving.', '这会替换未保存的草稿。保存前请核对差异。')
      : t('Review and save in the editor to apply changes.', '载入后请在编辑器中检查并保存。')}</span>
    <button class="ghost" onClick=${close}>${t('Cancel', '取消')}</button>
    <button class="primary" disabled=${!text?.trim()} onClick=${() => load(text)}>${t('Load into editor', '载入编辑器')}</button>`;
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
  return html`<div class="note warn"><strong>${t('Security and adaptation', '安全与适配提示')}</strong>
    <p>${t('Review all text for unwanted instructions before saving.', '保存前请逐段检查是否含有不需要的指令。')}</p>
    ${card.warnings.length > 0 && html`<ul>${card.warnings.map(code => html`<li key=${code}>${warnings[code]}</li>`)}</ul>`}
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
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  const key = String(adapt) + lore;
  const variant = card?.variants?.find(item => item.adaptForPeerChat === adapt && item.includeLorebook === lore);
  const text = edits[key] ?? variant?.persona ?? card?.persona;
  const book = card?.lorebookSummary;
  return html`<${Modal} wide title=${t('Import card', '导入角色卡')} onClose=${close}
    footer=${html`<${DraftFooter} load=${load} dirty=${dirty} text=${text} close=${close} />`}>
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
        ${card.avatarDataUrl && html`<img alt="" width="60" height="60" src=${card.avatarDataUrl} />`}
        <strong>${card.name}</strong><${Badge} kind="info">${card.sourceFormat}<//>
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
      <label>${t('Editable draft', '可编辑草稿')} · persona.md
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
  const download = async () => {
    setBusy(true);
    try {
      const body = { hash, creatorNotes, tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) };
      const pack = await api('/api/persona/export-pack', { method: 'POST', body });
      const url = URL.createObjectURL(new Blob([JSON.stringify(pack, null, 2) + '\n'], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = pack.name.replace(/[^\p{L}\p{N}_-]+/gu, '-') + '.qiuyue-persona.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      close();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${t('Export persona pack', '导出角色包')} onClose=${close}
    footer=${html`<button class="ghost" onClick=${close}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${busy} onClick=${download}>${t('Download', '下载')} .qiuyue-persona.json</button>`}>
    <p>${t(`Export the saved persona for ${identityName}. Configuration, memories and history stay local.`,
      `导出「${identityName}」已保存的人格。配置、记忆和历史记录保留在本地。`)}</p>
    ${dirty && html`<p class="note warn">${t('Unsaved edits will be omitted.', '不会导出未保存的修改。')}</p>`}
    <label>${t('Tags · comma separated', '标签 · 逗号分隔')}<input value=${tags} onInput=${event => setTags(event.currentTarget.value)} /></label>
    <label>${t('Creator notes · optional, outside the model prompt', '作者备注 · 可选，不进入模型提示词')}
      <textarea rows="4" maxlength="32000" value=${creatorNotes} onInput=${event => setNotes(event.currentTarget.value)}></textarea></label>
    <p class="muted small">${t('Check the persona and notes for private details before sharing.', '分享前请检查人格和备注中是否含有隐私信息。')}</p>
    ${error && html`<p class="note error" role="alert">${error}</p>`}
  <//>`;
}

export function PersonaPacks({ onLoad, identityName, hash, dirty }) {
  const [dialog, setDialog] = useState('');
  const close = () => setDialog('');
  const load = text => { onLoad(text); close(); };
  return html`<div class="row wrap pack-tools">
    <button class="ghost" onClick=${() => setDialog('starters')}>${t('Starter templates', '预设模板')}</button>
    <button class="ghost" onClick=${() => setDialog('import')}>${t('Import card', '导入角色卡')}</button>
    <button class="ghost" onClick=${() => setDialog('export')}>${t('Export persona pack', '导出角色包')}</button>
  </div>
  ${dialog === 'starters' && html`<${Starters} close=${close} load=${load} dirty=${dirty} identityName=${identityName} />`}
  ${dialog === 'import' && html`<${ImportCard} close=${close} load=${load} dirty=${dirty} identityName=${identityName} />`}
  ${dialog === 'export' && html`<${ExportPack} close=${close} hash=${hash} dirty=${dirty} identityName=${identityName} />`}`;
}

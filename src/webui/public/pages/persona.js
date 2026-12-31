import { DetailLink, useSection, useUnsavedChanges } from '../navigation.js';
import { api, Badge, Card, ContextNote, DiffView, html, Loading, Modal, PageHeader, Tabs, t, toast, useAsync, useState } from '../lib.js';
import { History, useFileReview } from '../history.js';
import { PromptWorkspace } from './prompt.js';
import { Portrait, savePersona } from '../persona-portrait.js';
import { PersonaPacks } from './persona-packs.js';
export { History };

function PersonaFile({ identityName, refresh }) {
  const file = useAsync(() => api('/api/persona'));
  const [text, setText] = useState(null);
  const [review, setReview] = useState(false);
  const [result, setResult] = useState(null);
  const [portrait, setPortrait] = useState();
  const portraitChanged = Boolean(portrait || (portrait === null && file.data?.avatarUrl));
  const dirty = portraitChanged || (text !== null && text !== file.data?.text);
  const load = (value, avatar) => { setText(value); setPortrait(avatar); };
  useUnsavedChanges(dirty);
  const change = useFileReview('/api/persona', file, () => setReview(false), () => {
    if (!dirty) setText(null);
    setResult(null);
  });
  if (!file.data) return html`<${Loading} state=${file} />`;
  const value = text ?? file.data.text;
  const save = () => change.save(async () => {
    const saved = await savePersona(value, file.data.hash, portrait);
    setPortrait(undefined);
    file.set({ ...file.data, text: value.replace(/\r\n?/g, '\n'), hash: saved.hash, avatarUrl: saved.avatarUrl });
    setResult(saved);
    setText(current => current === value ? null : current);
    refresh?.();
    toast(value === file.data.text
      ? t('Portrait updated.', '头像已更新。')
      : t('Persona saved. Restart to use it.', '人格已保存，重启后生效。'), 'ok');
  });
  return html`<div class="stack">
    <${Card} class="editor-surface persona-editor" title=${html`<span class="mono">${file.data.path}</span>`}
      subtitle=${t('You control the core persona. Habits and impressions are saved separately.', '核心人格由你设定。TA 养成的习惯和印象单独保存。')}
      actions=${dirty ? html`<${Badge} kind="warn">${t('Modified', '已修改')}<//>` : html`<${Badge} kind="ok">${t('Synced', '已同步')}<//>`}>
      <${Portrait} saved=${file.data} draft=${portrait} name=${identityName} clear=${() => setPortrait(null)} />
      <${PersonaPacks} identityName=${identityName} dirty=${dirty} hash=${file.data.hash} onLoad=${load} />
      <textarea class="editor" aria-label=${t('Core persona editor', '核心人格编辑器')} spellcheck="false" value=${value} onInput=${event => setText(event.currentTarget.value)}></textarea>
      <div class="editor-status"><span>Markdown · UTF-8</span><span class="mono">${t(`${[...value].length} characters`, `${[...value].length} 字`)}</span></div>
      <div class="editor-actions"><span class="muted small spacer">${dirty ? t('Unsaved changes', '有未保存的修改') : t('No unsaved changes', '没有未保存的修改')}</span>
        <button class="ghost" disabled=${!dirty} onClick=${() => load(null, undefined)}>${t('Discard', '放弃')}</button>
        <button class="primary" disabled=${!dirty || !value.trim()} onClick=${() => setReview(true)}>${t('Review and save…', '检查并保存…')}</button>
      </div>
    <//>
    ${result ? html`<${ContextNote} context=${result.context} />` : null}
    <${History} kind="persona" current=${value} onLoad=${setText} saved=${file.data.hash} />
    ${review ? html`<${Modal} busy=${change.busy} wide title=${t('Save core persona', '保存核心人格')} onClose=${change.close}
      footer=${html`<button class="ghost" disabled=${change.busy} onClick=${change.close}>${t('Cancel', '取消')}</button><button class="primary" disabled=${change.blocked} onClick=${save}>${t('Save', '保存')}</button>`}>
      ${value !== file.data.text && html`<p class="note warn">${t('The next start begins a fresh working context. Memories and continuing state are kept.', '下次启动时工作上下文会重新开始。记忆和持续状态都会保留。')}</p>`}
      ${portrait && html`<${Portrait} draft=${portrait} name=${t('New portrait', '新头像')} />`}
      ${portrait === null && file.data.avatarUrl && html`<p>${t('The current portrait will be removed.', '保存后将清除当前头像。')}</p>`}
      ${value !== file.data.text && html`<${DiffView} before=${file.data.text} after=${value} />`}
      ${change.warning}
    <//>` : null}
  </div>`;
}

export function PersonaPage({ subtab, detail, live, overview, refresh }) {
  const [tab, setTab] = useSection('persona', subtab, ['file', 'prompt']);
  return html`
    <${PageHeader} title=${t('Persona & prompt', '人格与提示词')}>
      ${tab === 'file' && html`<${DetailLink} href="#/memories/habits">${t('View learned habits', '查看养成的习惯')}<//>`}
    <//>
    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['file', t('Core persona', '核心人格')],
      ['prompt', t('Behavior', '行为偏好')],
    ]} />
    <div hidden=${tab !== 'file'}><${PersonaFile} refresh=${refresh} identityName=${overview?.identityName} /></div>
    <div hidden=${tab !== 'prompt'}><${PromptWorkspace} refresh=${refresh} detail=${detail} active=${tab === 'prompt'} live=${live} overview=${overview} /></div>`;
}

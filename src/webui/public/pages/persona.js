import { distinctNames } from '../feed-model.js';
import { useForgetRevision } from './chronicle.js';
import { useSection, useUnsavedChanges } from '../navigation.js';
import { api, Badge, Card, ContextNote, DiffView, html, Loading, Modal, PageHeader, Tabs, t, time, toast, useAsync, useMemo, useState } from '../lib.js';
import { Markdown } from '../markdown.js';
import { History, useFileReview } from '../history.js';
import { CorrectMemoryModal, MemoryDetailModal, memoryKindLabel, memoryKindTone, RetireMemoryModal, scopeLabel, useForgetDialog } from '../memory-modals.js';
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
  return html`<div class="editor-layout">
    <div class="stack">
      <${Card} class="editor-surface" title=${html`<span class="mono">${file.data.path}</span>`}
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
    </div>
    <aside class="stack">
      <${Card} title=${t('Core persona', '核心人格')}>
        <p class="muted small" style="margin:0">${t('You control the core persona. Habits and impressions are saved separately.', '核心人格由你设定。TA 养成的习惯和印象单独保存。')}</p>
      <//>
      <${History} kind="persona" current=${value} onLoad=${setText} saved=${file.data.hash} />
    </aside>
    ${review ? html`<${Modal} busy=${change.busy} wide title=${t('Save core persona', '保存核心人格')} onClose=${change.close}
      footer=${html`<button class="ghost" disabled=${change.busy} onClick=${change.close}>${t('Cancel', '取消')}</button><button class="primary" disabled=${change.blocked} onClick=${save}>${t('Save', '保存')}</button>`}>
      ${value !== file.data.text && html`<p class="note warn">${t('The next start begins a fresh working context. Memories, development, and continuing state are kept.', '下次启动时工作上下文会重新开始。记忆、发展和持续状态都保留。')}</p>`}
      ${portrait && html`<${Portrait} draft=${portrait} name=${t('New portrait', '新头像')} />`}
      ${portrait === null && file.data.avatarUrl && html`<p>${t('The current portrait will be removed.', '保存后将清除当前头像。')}</p>`}
      ${value !== file.data.text && html`<${DiffView} before=${file.data.text} after=${value} />`}
      ${change.warning}
    <//>` : null}
  </div>`;
}

function Folded({ text }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 600 || text.split('\n').length > 12;
  return html`<${Markdown} text=${text} class=${long && !open ? 'folded' : ''} />${long ? html`<button class="link small" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? t('Fold', '收起') : t(`Show all ${[...text].length} characters`, `展开全部 ${[...text].length} 字`)}</button>` : null}`;
}

function Development({ onForget }) {
  const list = useAsync(() => api('/api/development'));
  const [kind, setKind] = useState('');
  const [query, setQuery] = useState('');
  const [inspectId, setInspectId] = useState(null);
  const [dialog, setDialog] = useState(null);
  const entries = list.data ?? [];
  const scopeName = distinctNames(entries.map(entry => [entry.scope, scopeLabel(entry)]));
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter(entry => (!kind || entry.kind === kind) && (!needle || `${entry.title}\n${entry.content}\n${entry.scope}\n${entry.scopeName ?? ''}`.toLowerCase().includes(needle)));
  }, [entries, kind, query]);
  if (!list.data) return html`<${Loading} state=${list} />`;
  const openAction = (type, entry) => {
    setInspectId(null);
    if (type === 'forget') onForget(entry);
    else setDialog({ type, entry });
  };
  const close = () => setDialog(null);
  const done = () => {
    setDialog(null);
    list.reload();
  };
  return html`<div class="stack">
    <div class="row wrap filters">
      <${Tabs} value=${kind} onChange=${setKind} tabs=${[['', t('All', '全部'), entries.length], ...['habit', 'practice', 'impression'].map(item => [item, memoryKindLabel(item), entries.filter(entry => entry.kind === item).length])]} />
      <input type="search" placeholder=${t('Search', '搜索')} value=${query} onInput=${event => setQuery(event.currentTarget.value)} />
      <button class="ghost" onClick=${list.reload}>${t('Refresh', '刷新')}</button>
      <a class="link small" style="margin-left:auto" href="#/memories/people">${t('People & memories ↗', '查看记忆与人物 ↗')}</a>
    </div>
    ${shown.length ? html`<div class="dev-list">${shown.map(entry => html`<article class="dev" key=${entry.id}>
      <header><${Badge} kind=${memoryKindTone(entry.kind)}>${memoryKindLabel(entry.kind)}<//> <strong>${entry.title}</strong> <span class="scope-tag">${scopeName(entry.scope, scopeLabel(entry))}</span></header>
      <${Folded} text=${entry.content} />
      <footer class="row wrap"><span class="muted small mono">${time(entry.createdAt)} · ${t('imp', '重要度')} ${entry.importance} · ${t(`${entry.sources.length} ${entry.sources.length === 1 ? 'source' : 'sources'}`, `${entry.sources.length} 条依据`)}</span>
        <span class="spacer"></span>
        <button class="ghost tiny" onClick=${() => setInspectId(entry.id)}>${t('Provenance', '溯源')}</button>
        <button class="ghost tiny" onClick=${() => setDialog({ type: 'correct', entry })}>${t('Correct', '修正')}</button>
        <button class="ghost tiny" onClick=${() => setDialog({ type: 'retire', entry })}>${t('Retire', '停用')}</button>
        <button class="ghost tiny danger" onClick=${() => onForget(entry)}>${t('Forget', '删除')}</button></footer>
    </article>`)}</div>` : html`<${Card}><p class="muted small" style="margin:0">${t('Nothing matches this filter.', '当前筛选下没有内容。')}</p><//>`}
    ${inspectId ? html`<${MemoryDetailModal} id=${inspectId} onClose=${() => setInspectId(null)} onSelectMemory=${setInspectId} onAction=${openAction} />` : null}
    ${dialog?.type === 'correct' ? html`<${CorrectMemoryModal} entry=${dialog.entry} onClose=${close} onDone=${done} />` : null}
    ${dialog?.type === 'retire' ? html`<${RetireMemoryModal} entry=${dialog.entry} onClose=${close} onDone=${done} />` : null}
  </div>`;
}

export function PersonaPage({ subtab, detail, live, overview, refresh }) {
  const revision = useForgetRevision(overview, live);
  const forget = useForgetDialog(revision, { overview, live, refresh });
  const [tab, setTab] = useSection('persona', subtab, ['file', 'prompt', 'development']);
  return html`
    <${PageHeader} title=${t('Persona & prompt', '人格与提示词')} />
    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['file', t('Core persona', '核心人格')],
      ['prompt', t('System prompt', '系统提示词')],
      ['development', t('Self-development', '自主成长')],
    ]} />
    <div hidden=${tab !== 'file'}><${PersonaFile} refresh=${refresh} identityName=${overview?.identityName} /></div>
    <div hidden=${tab !== 'prompt'}><${PromptWorkspace} refresh=${refresh} detail=${detail} active=${tab === 'prompt'} live=${live} overview=${overview} /></div>
    <div hidden=${tab !== 'development'}><${Development} key=${forget.listKey} onForget=${forget.open} /></div>
    ${forget.modal}`;
}

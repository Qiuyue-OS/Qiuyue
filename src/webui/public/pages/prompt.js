import { useSection, useUnsavedChanges } from '../navigation.js';
import { api, Badge, Card, ContextNote, DiffView, failed, html, Loading, Modal, PageHeader, t, toast, useAsync, useOperation, useState } from '../lib.js';
import { History } from '../history.js';
import { LiveWorkingContext, TokenBreakdown } from '../token-breakdown.js';
import { useForgetRevision } from './chronicle.js';

const markers = text => [
  [text.includes('{{persona}}'), t('{{persona}}: where the persona file goes', '{{persona}}：人格文件插入的位置')],
  [/\n<!-- current-context -->/.test(text.trimEnd()), t('<!-- current-context --> on a line of its own: marks the working-context boundary', '独占一行的 <!-- current-context -->：标记工作上下文边界')],
  [null, t('<!-- allow-fiction -->…<!-- /allow-fiction -->: kept only while life.allowFiction is on (optional)', '<!-- allow-fiction -->…<!-- /allow-fiction -->：只在开启 life.allowFiction 时保留（可选）')],
];

function FinalPrompt({ template }) {
  const preview = useAsync(() => api('/api/prompt/preview', { method: 'POST', body: { template } }), [template]);
  if (!preview.data) return html`<${Loading} state=${preview} />`;
  return html`<${Card} title=${t('Final assembled system prompt', '最终拼装的系统提示词')} actions=${html`<span class="muted small mono">${t(`${preview.data.chars} chars`, `${preview.data.chars} 字`)}</span><button class="ghost tiny" onClick=${preview.reload}>${t('Refresh', '刷新')}</button>`}>
    ${preview.data.pluginSource !== 'running' ? html`<p class="muted small">${preview.data.pluginSource === 'builtin'
      ? t('Offline preview; external app prompts may be omitted.', '离线预览，不包含外部应用的动态提示词。')
      : t('Start the daemon or load config to preview app prompts.', '加载配置或启动服务后可预览应用提示词。')}</p>` : null}
    <${TokenBreakdown} data=${preview.data} prompt />
    <details class="context-items"><summary>${t('Full assembled text', '完整提示词')}</summary><pre class="preview">${preview.data.text}</pre></details>
  <//>`;
}

/** Embeddable system prompt studio used inside Persona & Prompt and standalone #/prompt alias. */
export function PromptWorkspace({ live, overview, active = true, detail, refresh }) {
  const [view, setView] = useSection('persona/prompt', detail, ['edit', 'preview', 'context', 'diff', 'history']);
  const revision = useForgetRevision(overview, live);
  const prompt = useAsync(() => api('/api/prompt'));
  const [text, setText] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, perform] = useOperation();
  const [result, setResult] = useState(null);
  const saved = prompt.data?.override ?? prompt.data?.builtin;
  const dirty = text !== null && text !== saved;
  useUnsavedChanges(dirty);
  if (!prompt.data) return html`<${Loading} state=${prompt} />`;
  const data = prompt.data;
  const value = text ?? saved;
  const checks = markers(value);
  const valid = checks.every(([ok]) => ok !== false);
  const run = (work, message) => perform('save', async () => {
    try {
      const saved = await work();
      setResult(saved);
      await prompt.reload();
      setDialog(null);
      setText(null);
      refresh?.();
      toast(message, 'ok');
    } catch (error) { failed(error); }
  });
  const save = () => run(() => api('/api/prompt', { method: 'PUT', timeout: 30_000, body: { text: value, hash: data.hash } }), t('Saved. Restart the daemon to use it.', '已保存，重启常驻进程后生效。'));
  const reset = () => run(() => api('/api/prompt', { method: 'DELETE', timeout: 30_000 }), t('Back to the built-in prompt after a restart.', '重启后恢复为内置提示词。'));

  return html`<div class="stack">
    <div class="row between wrap">
      <div class="segmented wrap" role="group" aria-label=${t('Prompt views', '提示词视图')}>
        ${[['edit', t('Template editor', '模板编辑')], ['preview', t('Final prompt preview', '最终预览')], ['context', t('Working Context', '工作上下文')], ['diff', t('Diff vs built-in', '与内置对比')], ['history', t('Versions', '版本记录')]].map(([id, label]) => html`
          <button type="button" class=${view === id ? 'active' : ''} onClick=${() => setView(id)}>${label}</button>`)}
      </div>
      <div class="row wrap">
        <${Badge} kind=${data.override !== undefined ? 'info' : ''}>${data.override !== undefined ? t('Custom override active', '使用自定义模板') : t('Built-in template', '使用内置模板')}<//>
        ${data.override !== undefined ? html`<button class="ghost tiny danger" onClick=${() => setDialog({ type: 'reset' })}>${t('Reset to built-in…', '恢复内置…')}</button>` : null}
      </div>
    </div>

    ${data.builtinChanged ? html`<div class="note warn">${t('The built-in prompt has changed since your template was last saved.', '你上次保存覆盖文件之后，内置提示词有了更新，覆盖文件不会自动跟上。')}
      <button class="link" onClick=${() => setDialog({ type: 'upstream' })}>${t('See upstream changes', '查看内置版本的改动')}</button></div>` : null}
    ${result ? html`<${ContextNote} context=${result.context} />` : null}

    <div hidden=${view !== 'edit'} class="editor-layout">
      <${Card} class="editor-surface" title=${html`<span class="mono">${data.file ?? 'system-prompt.md'}</span>`}
        actions=${dirty ? html`<${Badge} kind="warn">${t('Unsaved', '未保存')}<//>` : null}>
        <textarea class="editor mono" aria-label=${t('System prompt editor', '系统提示词编辑器')} spellcheck="false" value=${value} onInput=${event => setText(event.currentTarget.value)}></textarea>
        <div class="editor-status"><span>Markdown · UTF-8</span><span class="mono">${t(`${[...value].length} characters`, `${[...value].length} 字`)}</span></div>
        <div class="editor-actions"><span class="muted small spacer">${dirty ? t('Unsaved changes', '有未保存的修改') : t('No unsaved changes', '没有未保存的修改')}</span>
          <button class="ghost" disabled=${!dirty} onClick=${() => setText(null)}>${t('Discard', '放弃')}</button>
          <button class="primary" disabled=${!dirty || !valid} onClick=${() => setDialog({ type: 'save' })}>${t('Review and save…', '检查并保存…')}</button>
        </div>
      <//>
      <aside class="stack">
        <${Card} title=${t('Template checks', '模板校验')}>
          <ul class="needs">${checks.map(([ok, label]) => html`<li class=${ok === null ? '' : ok ? 'ok' : 'bad'}>${ok === null ? '·' : ok ? '✓' : '✗'} ${label}</li>`)}</ul>
        <//>
        <${History} kind="prompt" current=${value} onLoad=${text => { setText(text); setView('edit'); }} saved=${data.hash} />
      </aside>
    </div>

    ${view === 'preview' ? html`<${FinalPrompt} template=${value} />` : null}
    ${active && view === 'context' ? html`<${LiveWorkingContext} key=${revision} saved=${overview?.context?.saved} />` : null}
    <div hidden=${view !== 'diff'}><${Card} title=${t('Built-in → editor', '内置版本 → 当前草稿')} actions=${html`<button onClick=${() => { setText(data.builtin); setView('edit'); }}>${t('Load built-in into editor', '载入内置版本')}</button>`}><${DiffView} before=${data.builtin} after=${value} /><//></div>
    <div hidden=${view !== 'history'}><${History} kind="prompt" current=${value} onLoad=${text => { setText(text); setView('edit'); }} saved=${data.hash} /></div>

    ${dialog?.type === 'save' ? html`<${Modal} busy=${Boolean(busy)} wide title=${t('Save system prompt', '保存系统提示词')} onClose=${() => setDialog(null)}
      footer=${html`<button class="ghost" disabled=${Boolean(busy)} onClick=${() => setDialog(null)}>${t('Cancel', '取消')}</button><button class="primary" disabled=${Boolean(busy)} onClick=${save}>${t('Save', '保存')}</button>`}>
      <p class="note warn">${t('The next start begins a fresh working context.', '下次启动时工作上下文会重新开始。')}${data.override === undefined ? t(' Saved as system-prompt.md beside config.json.', ' 将保存为 config.json 旁边的 system-prompt.md。') : ''}</p>
      <${DiffView} before=${saved} after=${value} /><//>` : null}
    ${dialog?.type === 'reset' ? html`<${Modal} busy=${Boolean(busy)} title=${t('Use built-in prompt', '恢复内置提示词')} onClose=${() => setDialog(null)}
      footer=${html`<button class="ghost" disabled=${Boolean(busy)} onClick=${() => setDialog(null)}>${t('Cancel', '取消')}</button><button class="danger" disabled=${Boolean(busy)} onClick=${reset}>${t('Use built-in', '恢复内置')}</button>`}>
      <p>${t('systemPromptFile is removed from config.json. Your file stays on disk and in the version history. The next start begins a fresh working context.', '会从 config.json 删除 systemPromptFile。你的文件仍保留在磁盘和历史版本中。下次启动时工作上下文会重新开始。')}</p><//>` : null}
    ${dialog?.type === 'upstream' ? html`<${Modal} wide title=${t('Built-in changes since your last save', '你上次保存以来内置版本的改动')} onClose=${() => setDialog(null)}>
      <p class="muted small">${t('Carry over what you want by hand, then save; saving marks this as seen.', '把需要的改动手动合并进编辑器后保存；保存后不再提示。')}</p>
      <${DiffView} before=${data.base} after=${data.builtin} /><//>` : null}
  </div>`;
}

export function PromptPage() {
  return html`
    <${PageHeader} title=${t('System prompt', '系统提示词')} eyebrow="SYSTEM PROMPT" description=${t('Edit the starting point of each thought, with every change visible.', '编辑每次思考的起点，清楚看见每次修改。')} />
    <${PromptWorkspace} />`;
}

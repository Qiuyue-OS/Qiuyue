import { useSection, useUnsavedChanges } from '../navigation.js';
import { api, Badge, Card, ContextNote, DiffView, html, Loading, Modal, PageHeader, t, toast, useAsync, useState } from '../lib.js';
import { History, useFileReview } from '../history.js';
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
  const [result, setResult] = useState(null);
  const saved = prompt.data?.override ?? prompt.data?.policyTemplate ?? prompt.data?.builtin;
  const dirty = text !== null && text !== saved;
  useUnsavedChanges(dirty);
  const change = useFileReview('/api/prompt', prompt, () => setDialog(null), () => {
    if (!dirty) setText(null);
    setResult(null);
  });
  if (!prompt.data) return html`<${Loading} state=${prompt} />`;
  const data = prompt.data;
  const value = text ?? saved;
  const checks = markers(value);
  const valid = checks.every(([ok]) => ok !== false);
  const submit = reset => change.save(async () => {
    const result = await api('/api/prompt', {
      method: reset ? 'DELETE' : 'PUT', timeout: 30_000,
      body: reset ? { hash: data.hash } : { text: value, hash: data.hash },
    });
    // Older servers return context only. Verify their saved file explicitly.
    const next = result?.prompt ?? (result && Object.hasOwn(result, 'context') ? await api('/api/prompt') : null);
    if (!next?.hash || typeof next.builtin !== 'string' || next.override !== (reset ? undefined : value.replace(/\r\n?/g, '\n'))) {
      throw new Error(t('Could not confirm the saved template. Check the file before retrying.', '暂时无法确认模板内容，请先核对文件再决定是否重试。'));
    }
    prompt.set(next);
    setResult(result);
    setText(current => current === text ? null : current);
    refresh?.();
    toast(reset ? t('Full override removed. Restart to apply.', '已移除整份覆盖模板，重启后生效。')
      : t('Saved. Restart the daemon to use it.', '已保存，重启常驻进程后生效。'), 'ok');
  });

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

    ${data.hasPolicy ? html`<p class="note">${data.override === undefined
      ? t('The editor includes systemPolicyFile. Saving creates a full template that takes precedence over that policy.', '编辑器已合入 systemPolicyFile。保存后将使用完整模板，优先于独立策略。')
      : t('This full template takes precedence over systemPolicyFile. Removing it reactivates that policy.', '当前完整模板优先于 systemPolicyFile。移除模板后将恢复使用独立策略。')}</p>` : null}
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
        ${data.layers?.templates?.length ? html`<${Card} title=${t('Built-in prompt layers', '内置提示词分层')}>
          <ul class="needs">${data.layers.templates.map(item => html`<li key=${item.id}>
            <span class="mono small">${item.id}</span> · <span class="muted small">${item.editableByOperator ? t('Policy', '策略层') : t('Kernel / read-only', '内核只读')} · ${item.chars}</span>
          </li>`)}</ul>
        <//>` : null}
        <${History} kind="prompt" current=${value} onLoad=${text => { setText(text); setView('edit'); }} saved=${data.hash} />
      </aside>
    </div>

    ${view === 'preview' ? html`<${FinalPrompt} template=${value} />` : null}
    ${active && view === 'context' ? html`<${LiveWorkingContext} key=${revision} saved=${overview?.context?.saved} />` : null}
    <div hidden=${view !== 'diff'}><${Card} title=${t('Built-in → editor', '内置版本 → 当前草稿')} actions=${html`<button onClick=${() => { setText(data.builtin); setView('edit'); }}>${t('Load built-in into editor', '载入内置版本')}</button>`}><${DiffView} before=${data.builtin} after=${value} /><//></div>
    <div hidden=${view !== 'history'}><${History} kind="prompt" current=${value} onLoad=${text => { setText(text); setView('edit'); }} saved=${data.hash} /></div>

    ${dialog?.type === 'save' ? html`<${Modal} busy=${change.busy} wide title=${t('Save system prompt', '保存系统提示词')} onClose=${change.close}
      footer=${html`<button class="ghost" disabled=${change.busy} onClick=${change.close}>${t('Cancel', '取消')}</button><button class="primary" disabled=${change.blocked} onClick=${() => submit(false)}>${t('Save', '保存')}</button>`}>
      <p class="note warn">${t('The next start begins a fresh working context.', '下次启动时工作上下文会重新开始。')}${data.override === undefined ? t(' Saved as system-prompt.md beside config.json.', ' 将保存为 config.json 旁边的 system-prompt.md。') : ''}</p>
      <${DiffView} before=${saved} after=${value} />
      ${change.warning}<//>` : null}
    ${dialog?.type === 'reset' ? html`<${Modal} busy=${change.busy} title=${t('Remove full template', '移除完整模板')} onClose=${change.close}
      footer=${html`<button class="ghost" disabled=${change.busy} onClick=${change.close}>${t('Cancel', '取消')}</button><button class="danger" disabled=${change.blocked} onClick=${() => submit(true)}>${t('Remove override', '移除覆盖')}</button>`}>
      <p>${t('systemPromptFile is removed from config.json. Your file stays on disk and in the version history. The next start begins a fresh working context.', '会从 config.json 删除 systemPromptFile。你的文件仍保留在磁盘和历史版本中。下次启动时工作上下文会重新开始。')}</p>
      ${dirty ? html`<p class="note warn">${t('This also discards the unsaved template.', '恢复后将放弃当前未保存的模板草稿。')}</p>` : null}
      ${change.warning}<//>` : null}
    ${dialog?.type === 'upstream' ? html`<${Modal} wide title=${t('Built-in changes since your last save', '你上次保存以来内置版本的改动')} onClose=${change.close}>
      <p class="muted small">${t('Carry over what you want by hand, then save; saving marks this as seen.', '把需要的改动手动合并进编辑器后保存；保存后不再提示。')}</p>
      <${DiffView} before=${data.base} after=${data.builtin} /><//>` : null}
  </div>`;
}

export function PromptPage() {
  return html`
    <${PageHeader} title=${t('System prompt', '系统提示词')} description=${t('Edit the starting point of each thought, with every change visible.', '编辑每次思考的起点，清楚看见每次修改。')} />
    <${PromptWorkspace} />`;
}

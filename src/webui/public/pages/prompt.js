import { useSection, useUnsavedChanges } from '../navigation.js';
import { api, Card, ContextNote, DiffView, html, Loading, Modal, t, toast, useAsync, useState } from '../lib.js';
import { History, useFileReview } from '../history.js';
import { LiveWorkingContext, TokenBreakdown } from '../token-breakdown.js';
import { useForgetRevision } from './chronicle.js';

function FinalPrompt({ policy }) {
  const preview = useAsync(() => api('/api/prompt/preview', { method: 'POST', body: { policy } }), [policy]);
  if (!preview.data) return html`<${Loading} state=${preview} />`;
  return html`<${Card} title=${t('Final assembled system prompt', '最终拼装的系统提示词')} actions=${html`<span class="muted small mono">${t(`${preview.data.chars} chars`, `${preview.data.chars} 字`)}</span><button class="ghost tiny" onClick=${preview.reload}>${t('Refresh', '刷新')}</button>`}>
    ${preview.data.pluginSource !== 'running' ? html`<p class="muted small">${preview.data.pluginSource === 'builtin'
      ? t('Offline preview; external app prompts may be omitted.', '离线预览，不包含外部应用的动态提示词。')
      : t('Start the daemon or load config to preview app prompts.', '加载配置或启动服务后可预览应用提示词。')}</p>` : null}
    <${TokenBreakdown} data=${preview.data} prompt />
    <details class="context-items"><summary>${t('Full assembled text', '完整提示词')}</summary><pre class="preview">${preview.data.text}</pre></details>
  <//>`;
}

export function PromptWorkspace({ live, overview, active = true, detail, refresh }) {
  const revision = useForgetRevision(overview, live);
  const prompt = useAsync(() => api('/api/prompt'));
  const readonly = prompt.data?.legacy || prompt.data?.redacted;
  const views = [
    ['edit', prompt.data?.legacy ? t('Full template', '完整模板') : t('Preferences', '偏好设置')],
    ['preview', t('Final prompt preview', '最终预览')], ['context', t('Working Context', '工作上下文')],
  ];
  if (!readonly) views.push(['history', t('Versions', '版本记录')]);
  const [view, setView] = useSection('persona/prompt', detail, views.map(([id]) => id));
  const [text, setText] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [result, setResult] = useState(null);
  const saved = prompt.data?.text ?? '';
  const dirty = text !== null && text !== saved;
  useUnsavedChanges(dirty);
  const change = useFileReview('/api/prompt', prompt, () => setDialog(null), () => {
    if (!dirty) setText(null);
    setResult(null);
  });
  if (!prompt.data) return html`<${Loading} state=${prompt} />`;
  const data = prompt.data;
  const value = text ?? saved;
  const resetLabel = data.legacy ? t('Disable full template', '停用完整模板') : t('Restore defaults', '恢复默认偏好');
  const submit = reset => change.save(async () => {
    const result = await api('/api/prompt', {
      method: reset ? 'DELETE' : 'PUT', timeout: 30_000,
      body: reset ? { hash: data.hash } : { policy: value, hash: data.hash },
    });
    const next = result?.prompt;
    if (!next?.hash || next.legacy || typeof next.text !== 'string' || (!reset && next.text !== value.replace(/\r\n?/g, '\n'))) {
      throw new Error(t('Could not confirm the saved preferences. Check before retrying.', '保存结果未确认，请先核对行为偏好。'));
    }
    prompt.set(next);
    setResult(result);
    setText(current => current === text ? null : current);
    refresh?.();
    toast(t('Saved. Restart to apply.', '已保存，重启后生效。'), 'ok');
  });

  return html`<div class="stack">
    <div class="row between wrap">
      <div class="segmented wrap" role="group" aria-label=${t('Prompt views', '提示词视图')}>
        ${views.map(([id, label]) => html`
          <button type="button" class=${view === id ? 'active' : ''} onClick=${() => setView(id)}>${label}</button>`)}
      </div>
      ${(data.legacy || data.hasPolicy) && html`<button class="ghost tiny" disabled=${dirty} onClick=${() => setDialog('reset')}>${resetLabel}…</button>`}
    </div>
    ${dirty && readonly && html`<div class="note">
      <p>${t('Your draft is still here. The current file is read-only.', '草稿已保留，当前文件只读。')}</p>
      <pre class="preview">${value}</pre>
      <button class="ghost" onClick=${() => setText(null)}>${t('Discard draft', '放弃草稿')}</button>
    </div>`}
    ${result && html`<${ContextNote} context=${result.context} />`}
    ${view === 'preview' ? html`<${FinalPrompt} policy=${readonly ? undefined : value} />`
      : view === 'context' ? active && html`<${LiveWorkingContext} key=${revision} saved=${overview?.context?.saved} />`
      : view === 'history' ? html`<${History} kind="policy" current=${value} onLoad=${draft => { setText(draft); setView('edit'); }} saved=${data.hash} />`
      : html`<${Card} title=${data.legacy ? t('Custom template · read only', '自定义模板 · 只读') : t('Behavior preferences', '行为偏好')}>
        ${data.legacy ? html`<p class="note">${data.builtinChanged && t('The built-in rules have changed. ', '内置规则已有更新。')}${t('This profile uses a full template. Disable it to follow program updates and edit behavior preferences.', '当前使用完整模板。停用后即可跟随程序更新内置规则，单独编辑行为偏好。')}</p>`
          : html`<p class="muted small">${t('Describe how to take part in conversations. The core rules update with the app.', '写下希望它怎样参与聊天。核心规则会随程序更新。')}</p>`}
        ${data.redacted && html`<p class="note warn">${t('Some content is hidden. Remove private values from the file before editing.', '部分内容已隐藏。请先从文件中移除隐私信息，再编辑。')}</p>`}
        ${readonly ? html`<pre class="preview">${saved}</pre>` : html`
          <textarea class="editor short" aria-label=${t('Behavior preferences', '行为偏好')} value=${value} onInput=${event => setText(event.currentTarget.value)}></textarea>
          <div class="editor-actions">
            <span class="muted small spacer">${dirty ? t('Unsaved changes', '有未保存的修改') : data.hasPolicy ? t('Custom preferences', '自定义偏好') : t('Default preferences', '默认偏好')}</span>
            <button class="ghost" disabled=${!dirty} onClick=${() => setText(null)}>${t('Discard', '放弃')}</button>
            <button class="primary" disabled=${!dirty || !value.trim()} onClick=${() => setDialog('save')}>${t('Review and save…', '检查并保存…')}</button>
          </div>`}
      <//>`}
    ${dialog && html`<${Modal} busy=${change.busy} wide title=${dialog === 'reset' ? resetLabel : t('Save preferences', '保存行为偏好')} onClose=${change.close}
      footer=${html`<button class="ghost" disabled=${change.busy} onClick=${change.close}>${t('Cancel', '取消')}</button><button class="primary" disabled=${change.blocked} onClick=${() => submit(dialog === 'reset')}>${dialog === 'reset' ? resetLabel : t('Save', '保存')}</button>`}>
      ${dialog === 'reset' && html`<p>${data.legacy && data.hasPolicy
        ? t('The saved behavior preferences will apply again. The full template stays on disk.', '将恢复已有的行为偏好，完整模板文件会保留。')
        : t('Default behavior preferences will apply. Your file stays on disk.', '将恢复默认行为偏好，原文件会保留。')}</p>`}
      <p class="note warn">${t('Changing instructions starts a fresh working context on restart.', '修改指令后重启，工作上下文将重新开始。')}</p>
      ${dialog === 'save' && html`<${DiffView} before=${saved} after=${value} />`}
      ${change.warning}<//>`}
  </div>`;
}

import { distinctNames, referenceName } from './feed-model.js';
import { TechnicalDetails, numberedFields } from './technical-details.js';
import { api, Badge, DiffView, failed, fullDate, html, Loading, Modal, t, time, toast, useAsync, useState } from './lib.js';
import { Markdown } from './markdown.js';

const memoryKinds = () => ({
  experience: t('Experience', '经历'),
  note: t('Diary note', '日记随笔'),
  understanding: t('Understanding', '理解'),
  fiction: t('Fiction', '虚构日常'),
  habit: t('Habit', '习惯'),
  practice: t('Practice', '惯例'),
  impression: t('Impression', '印象'),
});
export function memoryKindLabel(kind) {
  const labels = memoryKinds();
  return Object.hasOwn(labels, kind) ? labels[kind] : kind;
}

export function sourceKindLabel(kind = '') {
  const labels = {
    ...memoryKinds(),
    message: t('Message', '消息'), operator_correction: t('Operator correction', '管理端修正'),
    memory_revision: t('Memory revision', '记忆修订'), memory_maintenance: t('Memory review', '记忆整理'),
    missing: t('Source deleted or unavailable', '原来源已删除或不可用'), wake: t('Wake-up', '唤醒'),
    perception_gap: t('Perception gap', '感知缺口'), rest_backlog: t('After rest', '休息后补读'),
    action: t('Action', '行动'), drawing: t('Artwork', '作品'),
  };
  if (Object.hasOwn(labels, kind)) return labels[kind];
  if (typeof kind !== 'string') return t('Event', '事件');
  if (kind.startsWith('notice:')) return t('Notice', '通知');
  if (kind.startsWith('request:')) return t('Request', '请求');
  if (kind.startsWith('app:')) return t('App event', '应用事件');
  return t('Event', '事件');
}

export const memoryKindTone = kind => ({
  note: 'accent',
  impression: 'info',
  habit: 'ok',
  practice: 'ok',
  fiction: 'warn',
  understanding: 'info',
  experience: '',
})[kind] ?? '';

export const scopeLabel = entry => {
  if (!entry.scope) return t('Unscoped', '无限定范围');
  if (entry.scope === 'global') return t('Everywhere (global)', '全局');
  const ref = entry.scope.replace(/^(person|conversation):/, '');
  return referenceName(ref, entry.scopeName);
};

/** Full provenance & version inspector for any memory (active or historical). */
export function MemoryDetailModal(props) {
  return html`<${MemoryInspector} key=${props.id} ...${props} />`;
}

function memoryLink(entry, onSelect) {
  const title = entry.title?.trim() || t('View related memory', '查看关联记忆');
  return onSelect ? html`<button type="button" class="link" onClick=${() => onSelect(entry.id)}>${title}</button>` : title;
}

function MemoryInspector({ id, onClose, onSelectMemory, onAction }) {
  const detail = useAsync(signal => api(`/api/memory/${encodeURIComponent(id)}`, { signal }), [id]);
  const data = detail.data;
  const mem = data?.memory;
  const sources = data?.sources ?? [];
  const subjects = mem?.subjects ?? [];
  const chats = mem?.conversations ?? [];
  const subjectName = ref => data.subjectNames?.[ref] ?? (mem.scope === 'person:' + ref ? data.scopeName : undefined);
  const conversationName = ref => data.conversationNames?.[ref] ?? (mem.scope === 'conversation:' + ref ? data.scopeName : undefined);
  const person = distinctNames([...subjects.map(ref => [ref, subjectName(ref)]), ...sources.map(src => [src.actorRef, src.actorName])]);
  const scopeShown = subjects.some(ref => mem.scope === 'person:' + ref) || chats.some(ref => mem.scope === 'conversation:' + ref);
  const chat = distinctNames([...chats.map(ref => [ref, conversationName(ref)]), ...sources.map(src => [src.conversation, src.conversationName])]);
  return html`<${Modal} class="memory-inspector" wide title=${mem ? mem.title : t('Memory inspection', '记忆详情')} onClose=${onClose}
    footer=${mem && onAction ? html`
      ${mem.active ? html`
        <button class="ghost" onClick=${() => onAction('correct', mem)}>${t('Correct…', '修正…')}</button>
        ${['habit', 'practice', 'impression'].includes(mem.kind) ? html`<button class="ghost" onClick=${() => onAction('retire', mem)}>${t('Retire…', '停用…')}</button>` : null}
      ` : null}
      <button class="ghost danger" onClick=${() => onAction('forget', mem)}>${t('Forget…', '删除…')}</button>
      <span class="spacer"></span>
      <button class="primary" onClick=${onClose}>${t('Close', '关闭')}</button>
    ` : null}>
    ${!data ? html`<${Loading} state=${detail} />` : html`
      <div class="mem-meta-strip">
        <${Badge} kind=${memoryKindTone(mem.kind)}>${memoryKindLabel(mem.kind)}<//>
        ${mem.active ? html`<${Badge} kind="ok">${t('Active', '生效中')}<//>` : html`<${Badge} kind="warn">${t('Historical', '历史版本')}<//>`}
        ${mem.fictional ? html`<${Badge} kind="warn">${t('Fictional', '虚构')}<//>` : null}
        ${mem.scope && !scopeShown ? html`<${Badge}>${scopeLabel({ scope: mem.scope, scopeName: data.scopeName })}<//>` : null}
        <span class="muted small">${t('Importance', '重要度')} <strong>${mem.importance}/10</strong></span>
        <span class="muted small">${fullDate(mem.createdAt)}</span>
      </div>

      <div class="mem-prose-box"><${Markdown} text=${mem.content} /></div>

      <div class="mem-facts-grid">
        <div><span>${t('Recall counts', '回忆次数')}</span><strong>${t(`Spontaneous ${data.recallStats?.spontaneous ?? 0} · Deliberate ${data.recallStats?.deliberate ?? 0}`, `自然想起 ${data.recallStats?.spontaneous ?? 0} · 主动检索 ${data.recallStats?.deliberate ?? 0}`)}${data.recallStats?.lastAt ? ` · ${time(data.recallStats.lastAt, false)}` : ''}</strong></div>
        ${subjects.length ? html`<div><span>${t('People', '相关人物')}</span><span>${subjects.map(ref => person(ref, subjectName(ref))).join(' / ')}</span></div>` : null}
        ${chats.length ? html`<div><span>${t('Conversations', '关联会话')}</span><span>${chats.map(ref => chat(ref, conversationName(ref))).join(' / ')}</span></div>` : null}
      </div>

      ${data.supersededBy?.length ? html`
        <div class="provenance-section">
          <h3>${t('Replaced by newer version', '已被新版本替代')}</h3>
          <div class="provenance-list">${data.supersededBy.map(next => html`
            <div key=${next.id} class="provenance-item">
              <div class="row wrap between">
                <span class="row wrap"><${Badge} kind=${next.active ? 'ok' : ''}>${next.active ? t('Current', '当前') : t('Older', '旧版')}<//>
                  ${memoryLink(next, onSelectMemory)}</span>
                <span class="muted small mono">${time(next.createdAt)}</span>
              </div>
            </div>`)}</div>
        </div>` : null}

      <div class="provenance-section">
        <h3>${t('Provenance & sources', '依据来源')} <span class="muted small">(${sources.length})</span></h3>
        ${sources.length ? html`<div class="provenance-list">${sources.map(source => html`
          <div key=${source.id} class="provenance-item">
            <div class="row wrap between">
              <span class="row wrap">
                <${Badge} kind=${source.kind === 'missing' ? 'warn' : ''}>${sourceKindLabel(source.kind)}<//>
                ${source.active === false ? html`<${Badge}>${t('Historical', '历史版本')}<//>` : null}
                ${source.actorName || source.actorRef ? html`<strong>${person(source.actorRef, source.actorName)}</strong>` : null}
                ${source.conversationName || source.conversation ? html`<span class="muted small">${chat(source.conversation, source.conversationName)}</span>` : null}
              </span>
              ${source.at ? html`<span class="muted small">${fullDate(source.at)}</span>` : null}
            </div>
            ${source.kind === 'missing' ? null
              : source.kind === 'memory_revision' && source.text ? html`<details class="small">
                <summary>${t('Original revision record', '修订原始记录')}</summary>
                <div class="pre provenance-excerpt">${source.text}</div>
              </details>`
              : source.id.startsWith('m:') ? html`
                ${memoryLink({ id: source.id, title: source.text }, onSelectMemory)}
                ${source.snippet && source.snippet !== source.text ? html`<div class="small muted pre provenance-excerpt">${source.snippet}</div>` : null}`
              : html`<div class="pre provenance-excerpt">${source.text || t('No text available.', '暂无可显示的原文。')}</div>`}
          </div>`)}</div>` : html`<p class="muted small">${t('No external source records linked.', '没有关联的外部依据记录。')}</p>`}
      </div>

      ${data.dependents?.length ? html`
        <div class="provenance-section">
          <h3>${t('Derived memories citing this', '以此为依据的衍生记忆')} <span class="muted small">(${data.dependents.length})</span></h3>
          <div class="provenance-list">${data.dependents.map(dep => html`
            <div key=${dep.id} class="provenance-item">
              <div class="row wrap between">
                <span class="row wrap">
                  <${Badge} kind=${memoryKindTone(dep.kind)}>${memoryKindLabel(dep.kind)}<//>
                  ${dep.active ? null : html`<${Badge} kind="warn">${t('Historical', '历史')}<//>`}
                  ${memoryLink(dep, onSelectMemory)}
                </span>
                <span class="muted small">${time(dep.createdAt)}</span>
              </div>
            </div>`)}</div>
        </div>` : null}

      ${data.versions?.length ? html`
        <div class="provenance-section">
          <h3>${t('Version history & diffs', '历史版本对比')} <span class="muted small">(${data.versions.length})</span></h3>
          ${data.versions.map((version, index) => html`<details class="version-diff" key=${version.id}>
            <summary><span class="mono small">${fullDate(version.createdAt)}</span> · ${version.title}</summary>
            <${DiffView} before=${version.content} after=${index === 0 ? mem.content : data.versions[index - 1].content} />
            ${onSelectMemory ? html`<button type="button" class="link" onClick=${() => onSelectMemory(version.id)}>${t('View this version', '查看此版本')}</button>` : null}
          </details>`)}
        </div>` : null}

      <${TechnicalDetails} fields=${[
        [t('Memory ID', '记忆编号'), mem.id], [t('Scope', '作用域'), mem.scope],
        ...numberedFields(t('Person', '人物标识'), subjects),
        ...numberedFields(t('Conversation', '会话标识'), chats),
        ...sources.flatMap((src, i) => [
          [t(`Source ${i + 1}`, `来源 ${i + 1}`), src.id],
          [t(`Source type ${i + 1}`, `来源类型 ${i + 1}`), src.kind],
          [t(`Speaker ${i + 1}`, `发言人 ${i + 1}`), !subjects.includes(src.actorRef) && src.actorRef],
          [t(`Source chat ${i + 1}`, `来源会话 ${i + 1}`), !chats.includes(src.conversation) && src.conversation],
        ]),
        ...numberedFields(t('Replacement', '替代版本'), data.supersededBy?.map(next => next.id)),
        ...numberedFields(t('Derived memory', '衍生记忆'), data.dependents?.map(dep => dep.id)),
        ...numberedFields(t('Version', '历史版本'), data.versions?.map(version => version.id)),
      ]} />
    `}
  <//>`;
}

export function CorrectMemoryModal({ entry, onClose, onDone }) {
  const [content, setContent] = useState(entry.content);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api(`/api/memory/${encodeURIComponent(entry.id)}/correct`, { method: 'POST', body: { content } });
      toast(t('Corrected; the old version is kept in history.', '已修正，旧版本保留在历史中。'), 'ok');
      onDone();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };
  return html`<${Modal} wide title=${`${t('Correct memory', '修正记忆')}: ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy || !content.trim() || content === entry.content} onClick=${save}>${busy ? t('Saving…', '保存中…') : t('Save correction', '保存修正')}</button>`}>
    <p class="note">${t('Saves a new version and keeps history (interrupts any active thought).', '保存后会生成新版本并保留旧记录（会中断当前思考）。')}</p>
    <textarea class="editor short" value=${content} onInput=${event => setContent(event.currentTarget.value)}></textarea>
    <${DiffView} before=${entry.content} after=${content} />
  <//>`;
}

export function RetireMemoryModal({ entry, onClose, onDone }) {
  const [busy, setBusy] = useState(false);
  const retire = async () => {
    setBusy(true);
    try {
      await api(`/api/memory/${encodeURIComponent(entry.id)}/retire`, { method: 'POST', body: {} });
      toast(t('Retired; history and sources are kept.', '已停用，历史记录与依据均保留。'), 'ok');
      onDone();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${`${t('Retire entry', '停用条目')}: ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${retire}>${busy ? t('Retiring…', '处理中…') : t('Retire entry', '确认停用')}</button>`}>
    <p class="note">${t('Stops using this entry while keeping its history.', '停用后不再影响日常对话，历史记录会保留。')}</p>
    <div class="mem-prose-box"><${Markdown} text=${entry.content} /></div>
  <//>`;
}

// The original plan is authoritative, even with a partial or older response.
// Compare the actual visible fields (including minute precision), not raw timestamps.
export function affectedRows({ affectedIds, affectedItems }) {
  const counts = new Map();
  const rows = affectedIds.map((id, index) => {
    const item = affectedItems?.[index];
    if (item?.id !== id) return { id };
    const types = {
      memory: memoryKindLabel(item.kind), event: sourceKindLabel(item.kind),
      wake: item.kind === 'commitment' ? t('Commitment', '承诺') : t('Scheduled activity', '计划活动'),
      pursuit: t('Pursuit', '追求'), activity: t('Current activity', '当前活动'),
    };
    if (!Object.hasOwn(types, item.entityType)) return { id };
    const type = types[item.entityType];
    const title = [item.title, item.excerpt].find(value => typeof value === 'string' && value.trim())?.trim();
    const meta = [item.actorName, item.conversationName, item.at && fullDate(item.at)].filter(Boolean).join(' · ');
    const key = type && title && !/^(?:…|\[(?:redacted|media)\]|<redacted>)$/i.test(title)
      ? JSON.stringify([type, title, meta]) : null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { id, type, title, meta, key };
  });
  return rows.map(row => ({ ...row, showId: !row.key || counts.get(row.key) > 1 }));
}

export function ForgetMemoryModal(props) {
  return html`<${ForgetPreview} key=${props.entry.id} ...${props} />`;
}

function ForgetPreview({ entry, onClose, onDone }) {
  const plan = useAsync(signal => api(`/api/memory/${encodeURIComponent(entry.id)}/forget`, { method: 'POST', body: {}, signal }), [entry.id]);
  const [busy, setBusy] = useState(false);
  const rows = Array.isArray(plan.data?.affectedIds) ? affectedRows(plan.data) : [];
  const forget = async () => {
    if (busy || !rows.length) return;
    setBusy(true);
    try {
      const result = await api(`/api/memory/${encodeURIComponent(entry.id)}/forget`, { method: 'POST', body: { yes: true } });
      toast(t(`Forgot ${result.forgotten.length} records.`, `已删除 ${result.forgotten.length} 条记录。`), 'ok');
      onDone();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${`${t('Forget memory', '遗忘记忆')}: ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="danger" disabled=${busy || !rows.length} onClick=${forget}>${busy ? t('Forgetting…', '删除中…') : t('Forget all affected', '确认全部删除')}</button>`}>
    ${!plan.data ? html`<${Loading} state=${plan} />` : html`
      <p class="note warn">${t('This permanently removes original sources and dependent records, including indexes and understandings. Other memories, activities and commitments may be affected.',
        '将永久删除原始依据及依赖它们的记录，包括索引和理解。其他记忆、活动和承诺也可能受影响。')}</p>
      <h3 class="forget-heading">${t(`Affected records (${rows.length})`, `将删除的记录（${rows.length}）`)}</h3>
      <ol class="forget-list">${rows.map(row => html`<li key=${row.id}>
        ${row.type ? html`<${Badge}>${row.type}<//> ` : null}${row.title}
        ${row.meta ? html`<div class="small muted">${row.meta}</div>` : null}
        ${row.showId ? html`<code>${row.id}</code>` : null}
      </li>`)}</ol>
      <${TechnicalDetails} fields=${numberedFields(t('Record ID', '记录编号'), plan.data.affectedIds)} />`}
  <//>`;
}

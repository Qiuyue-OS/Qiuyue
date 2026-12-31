import { distinctNames, referenceName } from './feed-model.js';
import { TechnicalDetails, numberedFields } from './technical-details.js';
import { api, Badge, DiffView, failed, fullDate, html, Loading, Modal, t, time, toast, useAsync, useLayoutEffect, useRef, useState } from './lib.js';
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
const fictionBadge = entry => entry.fictional ? html`<${Badge} kind="warn">${t('Fictional', '虚构')}<//>` : null;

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
    recovery_backlog: t('After reconnecting', '重连后补读'),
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
  return html`<${MemoryInspector} key=${JSON.stringify([props.id, props.revision])} ...${props} />`;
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
      <${MemoryActions} entry=${mem} onAction=${onAction} inspector />
      <span class="spacer"></span>
      <button class="primary" onClick=${onClose}>${t('Close', '关闭')}</button>
    ` : null}>
    ${!data ? html`<${Loading} state=${detail} />` : html`
      <div class="mem-meta-strip">
        <${Badge} kind=${memoryKindTone(mem.kind)}>${memoryKindLabel(mem.kind)}<//>
        ${mem.active ? html`<${Badge} kind="ok">${t('Active', '生效中')}<//>` : html`<${Badge} kind="warn">${memoryStatus(mem)}<//>`}
        ${fictionBadge(mem)}
        ${mem.scope && !scopeShown ? html`<${Badge}>${scopeLabel({ scope: mem.scope, scopeName: data.scopeName })}<//>` : null}
        <span class="muted small">${t('Importance', '重要度')} <strong>${mem.importance}/10</strong></span>
        <span class="muted small">${fullDate(mem.createdAt)}</span>
      </div>

      <div class="mem-prose-box"><${Markdown} text=${mem.content} /></div>

      <div class="mem-facts-grid">
        ${data.recallDetail ? html`<div>
          <span>${t('Spontaneous recall', '自然回忆')}</span>
          <strong>${detailLabels()[data.recallDetail]}</strong>
          ${data.halfLifeDays && html`<span class="muted">${t(`Half-life ${Number(data.halfLifeDays.toPrecision(4))} days`, `半衰期 ${Number(data.halfLifeDays.toPrecision(4))} 天`)}</span>`}
        </div>` : null}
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
                  ${fictionBadge(next)}${memoryLink(next, onSelectMemory)}</span>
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
                <${Badge} kind=${source.kind === 'missing' ? 'warn' : ''}>${sourceKindLabel(source.kind)}<//>${fictionBadge(source)}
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
                  <${Badge} kind=${memoryKindTone(dep.kind)}>${memoryKindLabel(dep.kind)}<//>${fictionBadge(dep)}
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
            <summary><span class="mono small">${fullDate(version.createdAt)}</span> · ${version.title} ${fictionBadge(version)}</summary>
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

const detailLabels = () => ({
  full: t('Clear', '清晰'), summary: t('Familiar', '熟悉'),
  cue: t('Faint', '模糊'), dormant: t('Dormant', '沉寂'),
});

export const memoryStatus = entry => entry.retired ? t('Retired', '已停用') : t('Historical', '历史版本');

// The operator sees exact history even when ordinary recall only gets a cue.
export function MemoryActions({ entry, onAction, inspector = false }) {
  const actions = entry.active ? [
    ['correct', t('Correct', '修正')],
    ['weaken', t('Weaken', '淡化')],
    ['retire', t('Retire', '停用')],
  ] : entry.retired ? [['restore', t('Restore', '恢复')]] : [];
  return actions.map(([type, label]) => html`<button key=${type} type="button" class=${inspector ? 'ghost' : 'ghost tiny'}
    onClick=${() => onAction(type, entry)}>${label}${inspector ? '…' : ''}</button>`);
}

const operations = () => ({
  correct: {
    title: t('Correct memory', '修正记忆'), confirm: t('Save correction', '保存修正'),
    description: t('Save a new version and keep the original in history. This interrupts the current thought.', '保存后会生成新版本并保留旧记录，会中断当前思考。'),
    success: t('Correction saved. The original remains in history.', '已修正，旧版本保留在历史中。'),
  },
  weaken: {
    title: t('Weaken memory', '淡化记忆'), confirm: t('Weaken memory', '确认淡化'),
    description: t('This memory will come to mind less often. It stays available for deliberate lookup.', '这条记忆会更少自然浮现，仍可主动查阅。'),
    success: t('Memory weakened.', '记忆已淡化。'),
  },
  retire: {
    title: t('Retire memory', '停用记忆'), confirm: t('Retire memory', '确认停用'),
    description: t('Stop using this memory in everyday recall. Its history and sources stay available.', '停用后这条记忆不再参与日常回忆，历史记录和依据会保留。'),
    success: t('Memory retired. You can restore it from history.', '记忆已停用，可在历史记录中恢复。'),
  },
  restore: {
    title: t('Restore memory', '恢复记忆'), confirm: t('Restore memory', '确认恢复'),
    description: t('Return this memory to everyday recall. Its history and sources stay intact.', '恢复后这条记忆可再次参与日常回忆，历史记录和依据不变。'),
    success: t('Memory restored.', '记忆已恢复。'),
  },
});

export function MemoryActionModal({ type, entry, onClose, onDone }) {
  const [content, setContent] = useState(entry.content);
  const [busy, setBusy] = useState(false);
  const pending = useRef(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const operation = operations()[type];
  const correcting = type === 'correct';
  const disabled = busy || (correcting && (!content.trim() || content === entry.content));
  const save = async () => {
    if (disabled || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      await api(`/api/memory/${encodeURIComponent(entry.id)}/${type}`, {
        method: 'POST', body: correcting ? { content } : {}, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      toast(operation.success, 'ok');
      onDone();
    } catch (error) {
      if (!controller.signal.aborted) failed(error);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return html`<${Modal} wide=${correcting} busy=${busy} title=${`${operation.title} · ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${disabled} onClick=${save}>${busy ? t('Saving…', '保存中…') : operation.confirm}</button>`}>
    <p class="note">${operation.description}</p>
    ${correcting ? html`
      <textarea class="editor short" aria-label=${operation.title} value=${content} onInput=${event => setContent(event.currentTarget.value)}></textarea>
      <${DiffView} before=${entry.content} after=${content} />`
      : html`<div class="mem-prose-box"><${Markdown} text=${entry.content} /></div>`}
  <//>`;
}

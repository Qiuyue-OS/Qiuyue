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
        ${fictionBadge(mem)}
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
      memory: [memoryKindLabel(item.kind), item.fictional && t('Fictional', '虚构')].filter(Boolean).join(' · '), event: sourceKindLabel(item.kind),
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

// Refresh the lists independently of the dialog. A completed deletion can still
// have a file cleanup notice to read after the live snapshot replaces the list.
export function useForgetDialog(revision, { overview, live, refresh }) {
  const [entry, setEntry] = useState(null);
  const [version, setVersion] = useState(0);
  const dismissReceipt = useRef(null);
  useLayoutEffect(() => {
    setEntry(null);
    return () => dismissReceipt.current?.();
  }, [overview?.forgetRevision?.dbId, overview?.configPath, overview?.config?.hash]);
  const open = ({ id, title }) => {
    dismissReceipt.current?.();
    dismissReceipt.current = null;
    setEntry({ id, title });
  };
  const done = ({ forgotten, fileCleanupPending }) => {
    if (fileCleanupPending !== true) {
      dismissReceipt.current = toast(t(`Forgot ${forgotten.length} records.`, `已删除 ${forgotten.length} 条记录。`), 'ok');
    }
    setEntry(fileCleanupPending === true ? { id: entry.id } : null);
    setVersion(v => v + 1);
    refresh?.();
  };
  return {
    open,
    listKey: `${revision}:${version}`,
    modal: entry && html`<${ForgetMemoryModal} entry=${entry} revision=${revision} live=${live} forgetSeq=${overview?.forgetRevision?.forgetSeq}
      onClose=${() => setEntry(null)} onDone=${done} />`,
  };
}

export function ForgetMemoryModal(props) {
  return html`<${ForgetPreview} key=${props.entry.id} ...${props} />`;
}

function drawingReview(preview) {
  const { active, archived, deleted, total } = preview.drawings;
  const tasks = preview.pendingDrawingTasks;
  const drawings = total === 1 ? '1 drawing' : `${total} drawings`;
  const jobs = tasks.length === 1 ? '1 drawing task' : `${tasks.length} drawing tasks`;
  const groups = [
    [t('Active', '活跃'), active],
    [t('Archived', '归档'), archived],
    [t('Soft-deleted', '已软删残留'), deleted],
  ];
  return {
    button: total
      ? t(`Forget and permanently delete ${drawings}`, `遗忘并永久删除 ${total} 幅画作`)
      : t(`Forget and cancel ${jobs}`, `遗忘并取消 ${tasks.length} 个绘图任务`),
    fields: [
      ...groups.flatMap(([label, ids]) => numberedFields(label, ids)),
      ...numberedFields(t('Drawing task', '绘图任务'), tasks),
    ],
    notice: html`<div class="forget-drawings">
      ${total ? html`<strong>${t(total === 1 ? 'Also permanently delete the original and thumbnail of this drawing.'
        : `Also permanently delete the originals and thumbnails of these ${total} drawings.`,
        `同时永久删除这 ${total} 幅画作的原图和缩略图`)}</strong>` : null}
      <div class="row wrap small">
        <span>${t(`Drawings ${total}`, `共 ${total} 幅`)}</span>
        ${groups.map(([label, ids]) => html`<span key=${label}>${label} ${ids.length}</span>`)}
      </div>
      ${tasks.length ? html`<p><strong>${t(`Also cancel ${jobs}.`, `同时取消 ${tasks.length} 个绘图任务`)}</strong>
        ${t(' Unfinished image files will be removed.', '，并清理未完成的图片文件。')}</p>` : null}
    </div>`,
  };
}

async function forgetRequest(id, body, signal) {
  try {
    const data = await api(`/api/memory/${encodeURIComponent(id)}/forget`, { method: 'POST', body, signal, sensitive: true });
    return body.yes ? { result: data } : { preview: data };
  } catch (error) {
    if (error.status !== 409) throw error;
    return { changed: true, preview: error.preview };
  }
}

const reviewDelay = 800;

function latestForgetRoot(live) {
  const trace = live?.items?.findLast(item => item.type === 'system' && item.title === 'memory_forgotten');
  try { return trace && JSON.parse(trace.text).ids[0]; }
  catch { return undefined; }
}

function ForgetPreview({ entry, revision, live, forgetSeq, onClose, onDone }) {
  const plan = useAsync(signal => forgetRequest(entry.id, {}, signal), [entry.id]);
  const [busy, setBusy] = useState(false);
  const submission = useRef(null);
  const initial = useRef({ revision, forgetSeq });
  const [guarded, setGuarded] = useState(false);
  const guardTimer = useRef(null);
  const pressed = useRef(false);
  const notice = useRef(null);
  const close = () => {
    submission.current?.abort();
    plan.set(null);
    onClose();
  };
  useLayoutEffect(() => () => submission.current?.abort(), []);

  const pending = plan.data?.pending;
  const refreshed = revision !== initial.current.revision;
  useLayoutEffect(() => {
    if (!refreshed || pending) return;
    // Either the overview poll or the matching live trace can beat the HTTP
    // reply. Discard the plan, but let this submission deliver its receipt.
    if (submission.current && (forgetSeq > initial.current.forgetSeq || latestForgetRoot(live) === entry.id)) {
      plan.set(null);
      return;
    }
    close();
  }, [revision]);

  const preview = refreshed ? null : plan.data?.preview;
  const changed = plan.data?.changed;
  const rows = Array.isArray(preview?.affectedIds) ? affectedRows(preview) : [];
  const ready = rows.length > 0 && typeof preview.planVersion === 'string' && preview.planVersion.length > 0
    && typeof preview.hasDrawings === 'boolean';
  const review = preview?.hasDrawings ? drawingReview(preview) : null;
  const unavailable = changed && !ready;
  const guard = () => {
    clearTimeout(guardTimer.current);
    setGuarded(true);
    guardTimer.current = setTimeout(() => setGuarded(false), reviewDelay);
  };
  useLayoutEffect(() => {
    pressed.current = false;
    if (!notice.current) return;
    notice.current.parentElement.scrollTop = 0;
    notice.current.focus({ preventScroll: true });
    // A second tap can land on the new button or on the exposed backdrop.
    guard();
    return () => clearTimeout(guardTimer.current);
  }, [plan.data]);

  const disabled = busy || !ready || guarded;
  const cancelPress = () => { pressed.current = false; };
  const startPress = event => {
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    // Require a quiet interval. Touch click counts can wrap back to 1 mid-gesture.
    if (guarded && ready) guard();
    if (disabled || event.repeat) event.preventDefault();
    pressed.current = !disabled && !event.repeat && !(event.detail > 1);
  };
  const forget = async event => {
    // A release after the timer expires must not authorize a press from before it.
    const fresh = pressed.current;
    cancelPress();
    if (disabled || submission.current || event.detail > 1 || event.repeat || (changed && !fresh)) return;
    const controller = new AbortController();
    submission.current = controller;
    setBusy(true);
    try {
      const response = await forgetRequest(entry.id, {
        yes: true, planVersion: preview.planVersion, deleteDrawings: preview.hasDrawings,
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (response.changed) {
        plan.set(response);
        return;
      }
      plan.set({ pending: response.result.fileCleanupPending === true });
      onDone(response.result);
    } catch (error) {
      if (!controller.signal.aborted) failed(error);
    } finally {
      submission.current = null;
      setBusy(false);
    }
  };

  const title = t('Forget memory', '遗忘记忆');
  const action = review?.button ?? t('Forget all affected', '确认全部删除');
  return html`<${Modal} class="forget-dialog" closeOnBackdrop=${!busy && !guarded}
    title=${pending || unavailable || refreshed ? title : `${title}: ${entry.title}`} onClose=${close}
    footer=${refreshed && busy ? null : pending ? html`<button onClick=${close}>${t('Close', '关闭')}</button>` : html`
      <button class="ghost" onClick=${close}>${t('Cancel', '取消')}</button>
      <button key=${preview?.planVersion} class="danger" disabled=${disabled} data-action=${action}
        onpointerdown=${startPress} ontouchstart=${startPress} onkeydown=${startPress}
        onpointercancel=${cancelPress} ontouchcancel=${cancelPress} onBlur=${cancelPress} onClick=${forget}>
        <span>${busy ? t('Forgetting…', '删除中…') : guarded && ready ? t('Review changes…', '请核对新范围…') : action}</span>
      </button>`}>
    ${pending ? html`<p ref=${notice} tabindex="-1" role="status" class="note warn">${t('Database cleared. File cleanup pending.', '库已清理，文件待清理')}</p>`
      : unavailable ? html`<p ref=${notice} tabindex="-1" role="alert" class="note warn">${t(
        'This preview is no longer available. Close and reopen it to review the current list.', '预览已失效，请关闭后重新打开核对。')}</p>`
      : refreshed && busy ? html`<p role="status">${t('Forgetting…', '删除中…')}</p>`
      : !preview ? html`<${Loading} state=${plan} />` : html`
      ${changed ? html`<p ref=${notice} tabindex="-1" role="alert" class="note warn">${t(
        'The scope changed or permanent deletion needs confirmation. Review the updated list.', '范围已变化或需确认永久删图，请重新核对')}</p>` : null}
      <p class="note warn">${t('This permanently removes original sources and dependent records, including indexes and understandings. Other memories, activities and commitments may be affected.',
        '将永久删除原始依据及依赖它们的记录，包括索引和理解。其他记忆、活动和承诺也可能受影响。')}</p>
      ${review?.notice}
      <h3 class="forget-heading">${t(`Affected records (${rows.length})`, `将删除的记录（${rows.length}）`)}</h3>
      <ol class="forget-list">${rows.map(row => html`<li key=${row.id}>
        ${row.type ? html`<${Badge}>${row.type}<//> ` : null}${row.title}
        ${row.meta ? html`<div class="small muted">${row.meta}</div>` : null}
        ${row.showId ? html`<code>${row.id}</code>` : null}
      </li>`)}</ol>
      <${TechnicalDetails} key=${preview.planVersion} summary=${t('Show full IDs', '查看完整 ID')}
        fields=${[...(review?.fields ?? []), ...numberedFields(t('Record ID', '记录编号'), preview.affectedIds)]} />`}
  <//>`;
}

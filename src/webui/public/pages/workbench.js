import { Choice } from '../choice.js';
import { useSection } from '../navigation.js';
import { isPlan } from '../setup-models.js';
import { PlanStatus, UsageLink } from '../chatgpt.js';
import { useChatGPT } from '../chatgpt-session.js';
import { EvalModelDialog, evalCredentialIssue, evalThinking } from '../eval-model.js';
import {
  ago, api, RevisionNotice, useRevisionReview, Badge, Card, confirmAction, duration, EmptyState, failed, formatBytes, fullDate, html, Loading, Modal, number, PageHeader, percent, StatTile, Tabs, t, time, toast, useAsync, useEffect, useLayoutEffect, useOperation, useRef, useState,
} from '../lib.js';
import { Icon } from '../icons.js';
import { MemoryDetailModal, memoryKindLabel, sourceKindLabel } from '../memory-modals.js';
import { ReplayCaptureModal } from '../replay-capture.js';
import { useForgetRevision } from './chronicle.js';
import { attentionIssue, currentHealth } from '../runtime-state.js';

const categoryTone = cat => ({
  safety: 'bad',
  restraint: 'info',
  memory: 'accent',
  style: 'ok',
  engagement: 'ok',
  tools: 'warn',
})[cat] ?? '';

const evalSettings = entry => (entry.billingMode === 'subscription' ? ' · ' + t('ChatGPT plan', 'ChatGPT 订阅') : '')
  + (entry.thinkingLevel ? ' · ' + evalThinking(entry.thinkingLevel) : '');

function evalNotice(model, override) {
  if (isPlan(model)) return t('Evaluation uses your ChatGPT plan.', '评测将使用 ChatGPT 订阅额度。');
  const target = override ? t('the selected model', '所选模型') : t('your configured model', '已配置的模型');
  return t(`Tests call ${target} and may incur charges. Chat messages are simulated. Reports stay local.`,
    `评测会调用${target}，可能产生费用。聊天消息为模拟发送，报告保存在本机。`);
}

function EvalProgress({ id, count }) {
  const [elapsed, setElapsed] = useState(0);
  const { data, error, poll } = useAsync(signal => id ? api(`/api/eval/progress/${id}`, {
    signal, sensitive: true, reloadOnSignOut: false,
  }) : null, [id], { retainOnError: true });
  // Account checks can outlast the server's progress record on either side of the POST.
  const latest = useRef({ completed: 0, total: count });
  if (data) latest.current = data;
  useEffect(() => {
    if (!id) return;
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsed(Date.now() - started);
      if (!document.hidden) void poll();
    }, 1000);
    return () => clearInterval(timer);
  }, [id, poll]);

  const { total, caseId } = latest.current;
  const completed = id ? latest.current.completed : total;
  return html`<div class="eval-progress small">
    <div class="row between wrap">
      <strong role="status">${t(`${completed} / ${total} completed`, `已完成 ${completed} / ${total}`)} · ${percent(completed / total, 0)}</strong>
      <span class="muted">${t('Elapsed', '已用时')} ${duration(elapsed)}</span>
    </div>
    <progress aria-label=${t('Evaluation progress', '评测进度')} max=${total} value=${completed}></progress>
    <div class="muted">${!id ? t('Loading report…', '正在加载报告…')
      : error ? t('Reconnecting for progress updates…', '正在重新获取评测进度…')
      : !data && caseId ? t('Waiting for report…', '正在等待报告…')
      : caseId ? html`${t('Running', '正在评测')} <span class="mono">${caseId}</span>`
      : t('Preparing evaluation…', '正在准备评测…')}</div>
  </div>`;
}

function EvalWorkbench({ overview }) {
  const [role, setRole] = useState('main');
  const casesState = useAsync(signal => api(`/api/eval/cases?role=${encodeURIComponent(role)}`, { signal }), [role]);
  const historyState = useAsync(signal => api('/api/eval/history', { signal }));
  const [selectedCases, setSelectedCases] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [running, execute] = useOperation();
  const [progressId, setProgressId] = useState(null);
  const config = useAsync(signal => api('/api/config', { signal }));
  const secrets = useAsync(signal => api('/api/secrets', { signal, sensitive: true }));
  const profiles = useAsync(signal => api('/api/providers', { signal }));
  const review = useRevisionReview(snapshot => {
    config.set(snapshot.config);
    secrets.set(snapshot.secrets);
    profiles.set(snapshot.profiles);
  }, { providers: true });
  const secretRevision = secrets.data?.revision;
  const saved = config.data?.error ? null : config.data?.effective ?? config.data?.raw;
  const [editing, setEditing] = useState(false);
  const [override, setOverride] = useState(null);
  const model = saved && (override ?? (role === 'review' ? saved.review?.model ?? saved.model : saved.model));
  const issue = override && model && evalCredentialIssue(override, saved, profiles.data.providers, secrets.data);
  const session = useChatGPT({ enabled: !review.blocked && isPlan(model) && !!secretRevision, secretRevision, review, configHash: config.data?.hash, scope: role, directory: false, overview });
  const current = useRef();
  const version = JSON.stringify([role, override, config.data?.hash, secretRevision, review.version, session?.view.version]);
  current.current = version;
  useLayoutEffect(() => () => { current.current = null; }, []);
  const [activeId, setActiveId] = useState(null);
  const [compareId, setCompareId] = useState(null);

  const casesLoadedForRole = casesState.data?.role === role;
  const canRun = !running && !editing && !issue && !review.blocked && secretRevision && !config.loading && model
    && (!isPlan(model) || session?.ready()) && casesLoadedForRole && selectedCases.length > 0;
  const allCases = casesLoadedForRole ? (casesState.data?.cases ?? []) : [];
  const entries = historyState.data?.entries ?? [];

  useEffect(() => {
    if (casesState.data?.role === role) {
      setSelectedCases((casesState.data.cases ?? []).map(c => c.id));
    } else {
      setSelectedCases([]);
    }
  }, [casesState.data, role]);

  useEffect(() => {
    if (!entries.length) { setActiveId(null); setCompareId(null); return; }
    if (!activeId || !entries.some(e => e.runId === activeId)) setActiveId(entries[0].runId);
    if (compareId && !entries.some(e => e.runId === compareId)) setCompareId(null);
  }, [entries, activeId, compareId]);

  const active = entries.find(e => e.runId === activeId) ?? entries[0];
  const baseline = compareId ? entries.find(e => e.runId === compareId) : null;

  const toggleCase = id => {
    setSelectedCases(prev => {
      const list = prev ?? [];
      return list.includes(id) ? list.filter(x => x !== id) : [...list, id];
    });
  };

  const runEval = () => execute('eval', async () => {
    const validIds = new Set(allCases.map(c => c.id));
    const picked = (selectedCases ?? []).filter(id => validIds.has(id));
    if (!picked.length) { failed(new Error(t('Select at least one eval case.', '请至少选择一个评测用例。'))); return; }
    try {
      const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
      setProgressId(id);
      const body = { role, caseIds: picked, configHash: config.data.hash, secretRevision, progressId: id };
      if (override || session) body.model = model;
      const { entry } = session ? await session.run('/api/eval/run', body, session.view.version, 0)
        : await api('/api/eval/run', { method: 'POST', sensitive: true, body });
      if (current.current !== version) return;
      setProgressId(null);
      await historyState.reload();
      if (current.current !== version) return;
      setActiveId(entry.runId);
      if (entries[0]) setCompareId(entries[0].runId);
      toast(t(`Eval finished: ${entry.passed}/${entry.total} passed (${percent(entry.score, 0)}).`, `评测完成：${entry.passed}/${entry.total} 通过（${percent(entry.score, 0)}）。`), entry.ok ? 'ok' : 'info');
    } catch (error) { if (current.current === version && !review.reject(error)) failed(error); }
  });

  const removeRun = async runId => {
    if (!await confirmAction(t('Remove this eval report from history?', '从历史记录中删除这份评测报告？'))) return;
    try {
      await api(`/api/eval/history/${encodeURIComponent(runId)}`, { method: 'DELETE' });
      await historyState.reload();
      toast(t('Eval report removed.', '已删除评测报告。'), 'ok');
    } catch (error) { failed(error); }
  };

  const diffRows = active && baseline ? (() => {
    const mapA = new Map(active.results.map(r => [r.id, r]));
    const mapB = new Map(baseline.results.map(r => [r.id, r]));
    const ids = [...new Set([...mapA.keys(), ...mapB.keys()])];
    return ids.map(id => {
      const cur = mapA.get(id), prev = mapB.get(id);
      let status = 'same';
      if (cur && prev) {
        if (cur.passed && !prev.passed) status = 'improved';
        else if (!cur.passed && prev.passed) status = 'regressed';
      } else status = 'changed';
      return { id, cur, prev, status };
    });
  })() : [];

  return html`<div class="stack">
    <${Card} title=${t('Run behavioral evaluation', '运行行为回归评测')}
      subtitle=${evalNotice(model, override)}
      actions=${html`
        <div class="segmented" role="group" aria-label=${t('Evaluation suite', '评测用例集')}>
          <button type="button" disabled=${Boolean(running)} aria-pressed=${role === 'main'} class=${role === 'main' ? 'active' : ''} onClick=${() => setRole('main')}>${t('Main cases', '主思考用例')}</button>
          <button type="button" disabled=${Boolean(running)} aria-pressed=${role === 'review'} class=${role === 'review' ? 'active' : ''} onClick=${() => setRole('review')}>${t('Review cases', '记忆复盘用例')}</button>
        </div>
        <button class="primary" disabled=${!canRun} onClick=${runEval}>
          ${running ? t('Running suite…', '评测执行中…') : t(`Run ${selectedCases.length} cases`, `运行 ${selectedCases.length} 个用例`)}
        </button>`}>
      ${!editing ? html`<${RevisionNotice} review=${review} />` : null}
      ${secrets.error ? html`<${Loading} state=${secrets} />` : null}
      ${profiles.error ? html`<${Loading} state=${profiles} />` : null}
      ${config.error || config.data && !saved ? html`<a href="#/config/raw">${t('Check configuration', '修复配置')}</a>` : null}
      ${model ? html`<div class="row wrap between eval-model">
        <div class="row wrap">
          <strong class="mono">${model.provider}/${model.id}</strong>
          <span class="small muted">${evalThinking(model.thinkingLevel)}</span>
          <${Badge} kind=${override ? 'info' : ''}>${override ? t('Evaluation only', '仅用于评测')
            : role === 'review' && saved.review?.model ? t('Follows review', '跟随记忆复盘') : t('Follows primary', '跟随主思考')}<//>
        </div>
        <div class="row wrap">
          ${override ? html`<button type="button" class="ghost tiny" disabled=${Boolean(running)} onClick=${() => setOverride(null)}>${t('Use default', '恢复默认')}</button>` : null}
          <button type="button" aria-haspopup="dialog" disabled=${Boolean(running || review.blocked || !profiles.data || !secretRevision)}
            onClick=${() => setEditing(true)}><${Icon} name="sliders" />${t('Choose model & settings', '选择模型与配置')}</button>
        </div>
      </div>` : null}
      ${issue ? html`<div class="note warn small">${issue}</div>` : null}
      ${editing && saved ? html`<${EvalModelDialog} config=${saved} configHash=${config.data.hash} profiles=${profiles.data.providers}
        secrets=${secrets.data} review=${review} overview=${overview} role=${role} override=${override}
        onApply=${next => { setOverride(next); setEditing(false); }} onClose=${() => setEditing(false)} />` : null}
      ${session ? html`<${PlanStatus} session=${session} />
        <div class="row wrap"><a href="#/models">${t('Check ChatGPT account', '查看 ChatGPT 账号')}</a>
          ${!session.view.status?.quotaExceeded && !session.view.status?.retryAt ? html`<${UsageLink} />` : null}</div>` : null}
      ${running ? html`<${EvalProgress} id=${progressId} count=${selectedCases.length} />`
        : !casesLoadedForRole ? html`<${Loading} state=${casesState} />` : html`
        <div class="row between wrap">
          <div class="row wrap">
            <span class="muted small">${t(`${selectedCases?.length ?? 0} of ${allCases.length} built-in cases selected`, `已选 ${selectedCases?.length ?? 0} / ${allCases.length} 个内置用例`)}</span>
            <button type="button" class="ghost tiny" onClick=${() => setPickerOpen(!pickerOpen)}>
              ${pickerOpen ? t('Hide case selector', '收起用例筛选') : t('Choose cases…', '筛选评测用例…')}
            </button>
          </div>
          ${pickerOpen ? html`<div class="row">
            <button type="button" class="ghost tiny" onClick=${() => setSelectedCases(allCases.map(c => c.id))}>${t('Select all', '全选')}</button>
            <button type="button" class="ghost tiny" onClick=${() => setSelectedCases([])}>${t('Clear', '清空')}</button>
          </div>` : null}
        </div>
        ${pickerOpen ? html`<div class="eval-case-grid">
          ${allCases.map(item => {
            const checked = (selectedCases ?? []).includes(item.id);
            return html`<label key=${item.id} class=${`eval-case-chip ${checked ? 'checked' : ''}`}>
              <input type="checkbox" checked=${checked} onChange=${() => toggleCase(item.id)} />
              <span>
                <span class="row wrap">
                  <strong class="mono small">${item.id}</strong>
                  <${Badge} kind=${categoryTone(item.category)}>${item.category}<//>
                </span>
                <span class="muted small">${item.description}</span>
              </span>
            </label>`;
          })}
        </div>` : null}
      `}
    <//>

    <div class="stack">
      <${Card} title=${t('Saved run history', '历史评测记录')} actions=${html`<button class="ghost tiny" onClick=${historyState.reload}>${t('Refresh', '刷新')}</button>`}>
        ${!historyState.data ? html`<${Loading} state=${historyState} />` : !entries.length ? html`
          <${EmptyState} compact icon=${html`<${Icon} name="eval" />`}
            title=${t('No eval runs recorded yet', '尚无评测记录')} />` : html`
          <div class="eval-run-list">
            ${entries.map(entry => {
              const isSelected = active?.runId === entry.runId;
              const isBaseline = baseline?.runId === entry.runId;
              return html`<div key=${entry.runId} class=${`eval-run-item ${isSelected ? 'active' : ''}`}>
                <button type="button" class="link" aria-pressed=${isSelected} onClick=${() => setActiveId(entry.runId)}>
                  <strong>${entry.provider}/${entry.modelId}${evalSettings(entry)}</strong>
                </button>
                <span class="mono muted">${fullDate(entry.at)} · ${entry.role} · ${duration(entry.ms)}</span>
                <${Badge} kind=${entry.ok ? 'ok' : entry.score >= 0.7 ? 'warn' : 'bad'}>${entry.passed}/${entry.total} · ${percent(entry.score, 0)}<//>
                <div class="row">
                  ${!isSelected ? html`<button type="button" class=${`ghost tiny ${isBaseline ? 'active-chip' : ''}`} onClick=${() => setCompareId(isBaseline ? null : entry.runId)}>
                    ${isBaseline ? t('Comparing ✓', '对比中 ✓') : t('Compare', '对比')}
                  </button>` : null}
                  <button type="button" class="ghost tiny danger" onClick=${() => removeRun(entry.runId)}>${t('Delete', '删除')}</button>
                </div>
              </div>`;
            })}
          </div>`}
      <//>

      ${active ? html`<${Card} title=${baseline ? t('Side-by-side comparison', '双次评测对比') : t('Run details', '评测明细')}
        subtitle=${baseline
          ? html`<span class="mono">${baseline.provider}/${baseline.modelId}${evalSettings(baseline)} (${percent(baseline.score, 0)}) → ${active.provider}/${active.modelId}${evalSettings(active)} (${percent(active.score, 0)})</span>`
          : html`<span class="mono">${active.provider}/${active.modelId}${evalSettings(active)} · ${active.role} · ${fullDate(active.at)}</span>`}
        actions=${baseline ? html`<button class="ghost tiny" onClick=${() => setCompareId(null)}>${t('Exit diff', '退出对比')}</button>` : null}>
        ${baseline ? html`<div class="table-wrap eval-comparison"><table class="table small">
            <thead><tr>
              <th>${t('Case', '用例')}</th>
              <th>${t('Baseline', '基线')}</th>
              <th>${t('Selected', '当前')}</th>
              <th>${t('Delta', '变化')}</th>
            </tr></thead>
            <tbody>${diffRows.map(row => html`<tr key=${row.id}>
              <td><strong class="mono">${row.id}</strong>${row.cur?.failure ? html`<div class="error small">${row.cur.failure}</div>` : null}</td>
              <td>${row.prev ? html`<${Badge} kind=${row.prev.passed ? 'ok' : 'bad'}>${row.prev.passed ? 'PASS' : 'FAIL'}<//> <span class="muted mono">${row.prev.ms}ms</span>` : '—'}</td>
              <td>${row.cur ? html`<${Badge} kind=${row.cur.passed ? 'ok' : 'bad'}>${row.cur.passed ? 'PASS' : 'FAIL'}<//> <span class="muted mono">${row.cur.ms}ms</span>` : '—'}</td>
              <td>${row.status === 'improved' ? html`<${Badge} kind="ok">${t('Improved', '修复')}<//>` : row.status === 'regressed' ? html`<${Badge} kind="bad">${t('Regression', '退化')}<//>` : html`<span class="muted">—</span>`}</td>
            </tr>`)}</tbody>
          </table></div>` : html`<div class="eval-results-list">
            ${active.results.map(res => html`<div key=${res.id} class=${`eval-res-item ${res.passed ? 'pass' : 'fail'}`}>
              <div class="eval-res-head">
                <span class="row wrap">
                  <${Badge} kind=${res.passed ? 'ok' : 'bad'}>${res.passed ? t('PASS', '通过') : t('FAIL', '失败')}<//>
                  <strong class="mono small">${res.id}</strong>
                  <${Badge} kind=${categoryTone(res.category)}>${res.category}<//>
                </span>
                <span class="muted small mono">${res.ms} ms</span>
                ${res.notes?.length ? html`<div class="small muted eval-notes">${res.notes.join(' · ')}</div>` : null}
              </div>
              ${res.failure ? html`<p class="note error small eval-failure">${res.failure}</p>` : null}
              ${res.toolCalls?.length ? html`<div class="small mono muted eval-detail">${t('Tools:', '调用工具：')} ${res.toolCalls.join(', ')}</div>` : null}
              ${res.replies?.length ? html`<div class="small pre eval-reply">${res.replies.join('\n---\n')}</div>` : null}
            </div>`)}
          </div>`}
      <//>` : null}
    </div>
  </div>`;
}

function ReplayWorkbench() {
  const state = useAsync(signal => api('/api/replay-drafts', { signal }));
  const recentState = useAsync(signal => api('/api/events/recent?limit=25', { signal }));
  const [captureSeed, setCaptureSeed] = useState(null);
  const [showRecent, setShowRecent] = useState(false);

  const drafts = state.data?.drafts ?? [];
  const exportJson = JSON.stringify(state.data?.exportCases ?? [], null, 2);

  const copyExport = async () => {
    try {
      await navigator.clipboard.writeText(exportJson);
      toast(t('Copied qiuyue replay JSON to clipboard.', '已复制适用于 qiuyue replay 的 JSON。'), 'ok');
    } catch {
      toast(t('Clipboard unavailable; use the download button instead.', '无法访问剪贴板，请使用导出下载按钮。'), 'error');
    }
  };

  const remove = async id => {
    if (!await confirmAction(t(`Delete replay case "${id}"?`, `删除回放用例「${id}」？`))) return;
    try {
      await api(`/api/replay-drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await state.reload();
      toast(t('Replay case deleted.', '已删除回放用例。'), 'ok');
    } catch (error) { failed(error); }
  };

  return html`<div class="stack">
    <${Card} title=${t('Private replay dataset drafts', '私密回放样本草稿集')}
      subtitle=${t('Mark which memories each event should recall, then export JSON for `qiuyue replay`.', '为事件标注期望唤起的记忆，导出 JSON 供 qiuyue replay 使用。')}
      actions=${html`
        <button class="ghost" onClick=${() => setShowRecent(!showRecent)}>${showRecent ? t('Hide recent events', '收起近期事件') : t('Pick from recent events', '从近期事件选取')}</button>
        <button class="ghost" disabled=${!drafts.length} onClick=${copyExport}>${t('Copy JSON', '复制 JSON')}</button>
        <a class=${`button ${drafts.length ? '' : 'disabled-link'}`} href="/api/replay-drafts/export?download=true" download="replay-cases.json">${t('Export JSON', '导出 JSON')}</a>
        <button class="primary" onClick=${() => setCaptureSeed({})}>${t('+ New case', '+ 新建用例')}</button>`}>

      ${showRecent ? html`<div class="recent-picker">
        <div class="row between">
          <strong class="small">${t('Recent events', '近期事件')}</strong>
          <button class="ghost tiny" onClick=${recentState.reload}>${t('Refresh', '刷新')}</button>
        </div>
        ${!recentState.data ? html`<${Loading} state=${recentState} />` : !recentState.data.items.length ? html`<p class="muted small">${t('No recent events found.', '暂无事件记录。')}</p>` : html`
          <div class="compact-list">${recentState.data.items.slice(0, 12).map(ev => html`
            <div key=${ev.id} class="compact-list-item">
              <div class="row between wrap">
                <span class="small"><strong>${ev.actorName || sourceKindLabel(ev.kind)}</strong>${ev.conversationName ? html` · <span class="muted">${ev.conversationName}</span>` : null} · <span class="mono muted">${time(ev.at, false)}</span></span>
                <button class="ghost tiny" onClick=${() => setCaptureSeed({
                  id: ev.id, triggers: [ev.id], at: ev.at, query: ev.text.slice(0, 160),
                  preview: { sender: ev.actorName, conversation: ev.conversation, conversationName: ev.conversationName, text: ev.text, eventKind: ev.kind },
                })}>${t('Capture', '收藏为用例')}</button>
              </div>
              <div class="small muted clamp">${ev.text}</div>
            </div>`)}</div>`}
      </div>` : null}

      ${!state.data ? html`<${Loading} state=${state} />` : !drafts.length ? html`
        <${EmptyState} icon=${html`<${Icon} name="replay" />`}
          title=${t('No replay drafts saved yet', '还没有收藏回放样本')}
          description=${t('You can also save messages as replay cases from Overview.', '也可以在「运行总览」中将消息存为回放用例。')}
          action=${html`<button class="primary" onClick=${() => setShowRecent(true)}>${t('Browse recent events', '浏览近期事件')}</button>`} />` : html`
        <div class="replay-draft-list">
          ${drafts.map(draft => html`<article key=${draft.id} class="replay-draft-card">
            <div class="row between wrap">
              <div class="row wrap">
                <strong class="mono">${draft.id}</strong>
                ${draft.did ? html`<${Badge} kind=${draft.did === 'missed' || draft.did === 'wrong' ? 'warn' : 'ok'}>did: ${draft.did}<//>` : null}
                <${Badge}>${t(`${draft.triggers.length} trigger(s)`, `${draft.triggers.length} 条触发`)}<//>
                <${Badge} kind=${draft.gold.length ? 'info' : ''}>${t(`${draft.gold.length} gold`, `${draft.gold.length} 条期望记忆`)}<//>
              </div>
              <div class="row">
                <span class="muted small mono">${fullDate(draft.updatedAt)}</span>
                <button class="ghost tiny" onClick=${() => setCaptureSeed({ ...draft, draftId: draft.id, editing: true })}>${t('Edit', '编辑')}</button>
                <button class="ghost tiny danger" onClick=${() => remove(draft.id)}>${t('Delete', '删除')}</button>
              </div>
            </div>
            ${draft.preview?.text ? html`<blockquote class="replay-quote">
              <span class="small muted">${draft.preview.sender ? `${draft.preview.sender} · ` : ''}${draft.preview.conversationName ?? ''}</span>
              <div class="small">${draft.preview.text}</div>
            </blockquote>` : null}
            <div class="replay-meta-row mono small muted">
              <span>triggers: ${draft.triggers.join(', ')}</span>
              ${draft.gold.length ? html`<span>gold: ${draft.gold.join(', ')}</span>` : null}
              ${draft.query ? html`<span>query: "${draft.query}"</span>` : null}
            </div>
            ${draft.note ? html`<p class="small replay-note">${draft.note}</p>` : null}
          </article>`)}
        </div>
        <details class="replay-export">
          <summary>${t(`Export JSON preview (${drafts.length} cases · qiuyue replay compatible)`, `导出 JSON 预览（${drafts.length} 条 · 兼容 qiuyue replay）`)}</summary>
          <pre class="preview">${exportJson}</pre>
        </details>
      `}
    <//>
    ${captureSeed ? html`<${ReplayCaptureModal} seed=${captureSeed} onClose=${() => setCaptureSeed(null)} onSaved=${() => state.reload()} />` : null}
  </div>`;
}

function HotBackupModal({ onClose, onDone }) {
  const [out, setOut] = useState('');
  const [keep, setKeep] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const body = {};
      if (out.trim()) body.out = out.trim();
      if (keep.trim()) body.keep = Number(keep.trim());
      const result = await api('/api/backup', { method: 'POST', body });
      toast(t('Hot backup created successfully.', '在线热备份已创建。'), 'ok');
      onDone(result);
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };

  return html`<${Modal} title=${t('Create online hot backup', '创建在线热备份')} onClose=${() => { if (!busy) onClose(); }}
    footer=${html`<button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${run}>${busy ? t('Backing up…', '备份中…') : t('Create backup now', '立即创建热备份')}</button>`}>
    <p class="note ok">${t('Back up memories, settings, persona, gallery and app data while the service runs. API keys and credential files are excluded.', '无需停机。备份包含记忆、配置、人设、画廊和应用数据，不含 API 密钥和凭据文件。')}</p>
    <div class="fields">
      <div class="field wide">
        <div class="field-label"><label>${t('Destination directory (optional)', '备份目录（可选）')}</label></div>
        <input class="mono" value=${out} placeholder=${t('Default: backups/ beside life.sqlite', '默认：life.sqlite 同级 backups/ 目录')} onInput=${event => setOut(event.currentTarget.value)} spellcheck="false" />
      </div>
      <div class="field wide">
        <div class="field-label"><label>${t('Rotate & keep latest N backups (optional)', '自动轮转保留份数（可选）')}</label></div>
        <input type="number" min="1" max="1000" class="num" value=${keep} placeholder=${t('Leave blank to keep all', '留空表示全部保留')} onInput=${event => setKeep(event.currentTarget.value)} />
      </div>
    </div>
  <//>`;
}

function RestoreSnapshotModal({ snapshot, daemonRunning, onClose, onRestored }) {
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const preview = useAsync(
    signal => daemonRunning
      ? Promise.resolve(null)
      : api('/api/backups/restore', { method: 'POST', body: { id: snapshot.id, dryRun: true }, signal }),
    [snapshot.id, daemonRunning],
  );

  const plan = preview.data;
  const canRestore = !daemonRunning && confirmed && !busy && Boolean(plan) && !preview.error;

  const executeRestore = async () => {
    if (!canRestore) return;
    setBusy(true);
    setError('');
    try {
      const result = await api('/api/backups/restore', {
        method: 'POST',
        body: { id: snapshot.id, dryRun: false, confirm: true },
      });
      toast(t('Life Snapshot restored. Start the daemon when ready.', '生命快照已恢复，确认无误后可启动常驻进程。'), 'ok');
      onRestored(result);
    } catch (err) {
      setError(err.message);
      failed(err);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Modal} title=${t('Restore Life Snapshot', '恢复生命快照')} wide onClose=${() => { if (!busy) onClose(); }}
    footer=${html`
      <button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="danger" disabled=${!canRestore} onClick=${executeRestore}>
        ${busy ? t('Restoring…', '正在恢复…') : t('Confirm restore', '确认恢复快照')}
      </button>
    `}>
    <div class="stack-sm">
      ${daemonRunning ? html`<div class="note warn" role="alert">
        ${t(
          'Stop the running service before restoring this snapshot.',
          '请先停止正在运行的常驻进程，再恢复快照。',
        )}
      </div>` : html`<div class="note warn">
        ${t(
          'Restore first backs up the current state, then replaces the life database, config.json, persona, system prompt and policy, gallery and app data. The credential file stays unchanged.',
          '系统会先自动备份当前状态，再用快照覆盖记忆数据库、config.json、人设、系统提示词与策略、画廊和应用数据。凭据文件保持不变。',
        )}
      </div>`}

      ${error ? html`<div class="note error" role="alert">${error}</div>` : null}

      <div class="mem-facts-grid">
        <div><span>${t('Snapshot ID', '快照目录')}</span><strong class="mono">${snapshot.id}</strong></div>
        <div><span>${t('Created at', '创建时间')}</span><strong>${fullDate(snapshot.createdAt)}</strong></div>
        <div><span>${t('Format & size', '格式与体积')}</span><strong>${snapshot.version ? `Snapshot v${snapshot.version}` : '—'} · ${snapshot.totalBytes != null ? formatBytes(snapshot.totalBytes) : '—'}</strong></div>
        <div><span>${t('Database size', '数据库大小')}</span><strong>${snapshot.databaseBytes != null ? formatBytes(snapshot.databaseBytes) : '—'}</strong></div>
      </div>

      ${!daemonRunning ? (preview.loading && !plan ? html`<${Loading} state=${preview} />` : preview.error ? html`
        <div class="note error" role="alert">${preview.error.message}</div>
      ` : plan ? html`<div class="stack-sm">
        <div class="compact-list-item">
          <div class="small"><strong>${t('Restore preview (dry-run verified)', '恢复预演（校验通过）')}</strong></div>
          <div class="small muted snapshot-detail">
            ${t(
              `${plan.files?.length ?? 0} core file(s) · ${plan.drawings?.count ?? 0} drawing(s) · ${plan.appsData?.instances?.length ?? 0} app instance data folder(s)`,
              `${plan.files?.length ?? 0} 个核心文件 · ${plan.drawings?.count ?? 0} 件画廊文件 · ${plan.appsData?.instances?.length ?? 0} 个应用数据目录`,
            )}
          </div>
          ${plan.missingApps?.length ? html`<div class="small warn-text restore-missing">
            ${t('Missing external apps to install after restore:', '恢复后需安装以下外部应用包：')} <span class="mono">${plan.missingApps.join(', ')}</span>
          </div>` : null}
          ${plan.warnings?.length ? html`<ul class="small muted restore-warnings">
            ${plan.warnings.map((w, idx) => html`<li key=${idx}>${w}</li>`)}
          </ul>` : null}
        </div>
        <label class="check restore-confirm">
          <input type="checkbox" checked=${confirmed} disabled=${busy} onChange=${event => setConfirmed(event.currentTarget.checked)} />
          <span class="small">${t(
            'I confirm the service is stopped and agree to replace the data listed above.',
            '我已确认常驻进程已停止，同意用快照覆盖上述数据。',
          )}</span>
        </label>
      </div>` : null) : null}
    </div>
  <//>`;
}

function LifeSnapshotsCard({ backupsState, daemonRunning, onBackup, onSelectRestore, lastRestore, onDismissRestore }) {
  const items = backupsState.data?.items ?? [];
  const backupsDir = backupsState.data?.backupsDir ?? '';

  return html`<${Card}
    title=${t('Life Snapshots', '生命快照列表')}
    subtitle=${backupsDir ? html`<span class="mono">${backupsDir}</span>` : null}
    actions=${html`
      <${Badge} kind=${items.length ? 'info' : ''}>${t(`${items.length} snapshot(s)`, `共 ${items.length} 份`)}<//>
      <button class="primary tiny" disabled=${!daemonRunning} title=${daemonRunning ? '' : t('Start the daemon to run an online hot backup', '请先启动常驻进程以执行在线热备份')} onClick=${onBackup}>${t('Hot backup…', '在线热备份…')}</button>
      <button type="button" class="ghost tiny" disabled=${backupsState.loading} onClick=${backupsState.reload}>${t('Refresh', '刷新')}</button>
    `}>
    ${lastRestore ? html`<div class="note ok restore-result">
      <div class="row between wrap snapshot-row">
        <strong>${t('Snapshot restored successfully', '生命快照已恢复完成')}</strong>
        <button type="button" class="ghost tiny" onClick=${onDismissRestore}>${t('Dismiss', '收起')}</button>
      </div>
      <div class="small snapshot-detail">
        ${t('Database integrity verified. You can start the service.', '数据库完整性校验通过，可启动常驻进程。')}
        ${lastRestore.safetyBackupDir ? html` <span class="muted">${t('Safety backup:', '恢复前自动备份：')} <span class="mono">${lastRestore.safetyBackupDir}</span></span>` : null}
      </div>
    </div>` : null}

    ${!backupsState.data ? html`<${Loading} state=${backupsState} />` : !items.length ? html`
      <p class="muted small health-empty">${daemonRunning
        ? t('No Life Snapshots in this folder.', '当前目录下暂无生命快照。')
        : t('No Life Snapshots in this folder. Start the service to create a hot backup.', '当前目录下暂无生命快照。启动常驻服务后可创建在线热备份。')}</p>
    ` : html`<div class="compact-list">
      ${items.map(snap => html`<div key=${snap.id} class="compact-list-item">
        <div class="row between wrap snapshot-row">
          <div class="row wrap small snapshot-tags">
            <strong class="mono">${snap.id}</strong>
            ${snap.version ? html`<${Badge} kind="info">v${snap.version}<//>` : null}
            ${snap.kind === 'safety' ? html`<${Badge}>${t('Safety backup', '安全备份')}<//>` : null}
            <${Badge} kind=${snap.valid && snap.integrityOk ? 'ok' : 'bad'}>
              ${snap.valid && snap.integrityOk ? t('Verified', '校验通过') : t('Invalid', '校验失败')}
            <//>
          </div>
          <button type="button" class="ghost tiny"
            disabled=${!snap.valid}
            title=${!snap.valid ? t('This snapshot failed integrity verification and cannot be restored.', '该快照校验未通过，无法恢复。') : daemonRunning ? t('Stop the daemon first to restore this snapshot.', '停机后可恢复此快照（点击查看说明）') : t('Preview and restore this snapshot offline', '预演并恢复此生命快照')}
            onClick=${() => onSelectRestore(snap)}>
            ${t('Restore…', '恢复快照…')}
          </button>
        </div>
        <div class="row wrap small muted snapshot-detail">
          <span class="mono">${fullDate(snap.createdAt)}</span>
          ${snap.totalBytes != null ? html`<span>${t('Total', '总计')} ${formatBytes(snap.totalBytes)}</span>` : null}
          ${snap.databaseBytes != null ? html`<span>${t('DB', '数据库')} ${formatBytes(snap.databaseBytes)}</span>` : null}
          ${snap.drawings ? html`<span>${t(`${snap.drawings.count} drawing(s)`, `${snap.drawings.count} 张画作`)}</span>` : null}
          ${snap.appsData ? html`<span>${t(`${snap.appsData.instances?.length ?? 0} app data`, `${snap.appsData.instances?.length ?? 0} 个应用数据`)}</span>` : null}
        </div>
        ${snap.error ? html`<div class="small error snapshot-detail">${snap.error}</div>` : null}
      </div>`)}
    </div>`}
  <//>`;
}

const taskTargetLabel = target => ({
  thought: t('Thought', '当前思考'),
  review: t('Memory review', '记忆复盘'),
  compaction: t('Context compaction', '上下文压缩'),
})[target] ?? target;

const appHealthBadge = (state, essential) => ({
  running: { kind: 'ok', label: t('Running', '运行中') },
  failed: { kind: essential ? 'bad' : 'warn', label: t('Failed', '异常') },
  disabled: { kind: '', label: t('Disabled', '已停用') },
  unloaded: { kind: 'warn', label: t('Unloaded', '未加载') },
})[state] ?? { kind: '', label: state };

function KernelTasksCard({ tasksState, pending, embedded = false }) {
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [cancelling, setCancelling] = useState(false);

  const tasks = tasksState.data;
  const cancelTask = async () => {
    if (!confirmTarget) return;
    setCancelling(true);
    try {
      const result = await api('/api/tasks/cancel', { method: 'POST', body: { target: confirmTarget } });
      toast(
        result?.cancelled
          ? t(`Cancelled active ${confirmTarget} task.`, `已请求取消正在执行的 ${taskTargetLabel(confirmTarget)} 任务。`)
          : t(`No active ${confirmTarget} task was running.`, `当前没有正在运行的 ${taskTargetLabel(confirmTarget)} 任务。`),
        result?.cancelled ? 'ok' : 'info',
      );
      setConfirmTarget(null);
      await tasksState.reload();
    } catch (error) {
      failed(error);
    } finally {
      setCancelling(false);
    }
  };

  if (!tasks) return html`<${Loading} state=${tasksState} />`;

  const thought = tasks.thought ?? { active: false, startedAt: null, streaming: false };
  const review = tasks.review ?? { active: false, kind: null, startedAt: null };
  const compaction = tasks.compaction ?? { active: false, startedAt: null };
  const rest = tasks.rest ?? { resting: false, restingSince: null, nextWake: null };
  const queue = tasks.queue ?? { waking: 0, ambient: 0, processing: 0 };
  const appJobs = Array.isArray(tasks.appJobs) ? tasks.appJobs : [];
  const canCancel = Boolean(tasks.running);

  const taskRows = [
    {
      id: 'thought',
      title: t('Primary thought', '主思考循环'),
      active: Boolean(thought.active),
      startedAt: thought.startedAt,
      detail: thought.streaming ? t('Streaming output', '流式输出中') : t('Thinking', '正在思考'),
    },
    {
      id: 'review',
      title: t('Memory review', '记忆复盘'),
      active: Boolean(review.active),
      startedAt: review.startedAt,
      detail: review.kind === 'revisit' ? t('Revisit pass', '旧记忆重访中') : t('Review pass', '复盘整理中'),
    },
    {
      id: 'compaction',
      title: t('Context compaction', '上下文压缩'),
      active: Boolean(compaction.active),
      startedAt: compaction.startedAt,
      detail: t('Compacting prefix', '后台压缩中'),
    },
  ];

  const headerActions = html`
      <${Badge} kind=${tasks.running ? 'ok' : ''}>${tasks.running ? t('Kernel live', '内核在线') : t('Offline snapshot', '离线快照')}<//>
      ${tasks.paused ? html`<${Badge} kind="info">${t('Paused', '已暂停')}<//>` : null}
      ${tasks.maintenance ? html`<${Badge} kind="info">${t('Maintenance', '维护中')}<//>` : null}
      <button class="ghost tiny" disabled=${tasksState.loading} onClick=${tasksState.reload}>${t('Refresh', '刷新')}</button>
    `;

  return html`<${Card}
    title=${embedded ? undefined : t('Kernel tasks & background jobs', '内核任务与后台作业')}
    actions=${embedded ? undefined : headerActions}>
    ${embedded ? html`<div class="health-fold-toolbar">${headerActions}</div>` : null}
    <div class="kernel-task-grid">
      ${taskRows.map(task => html`<div key=${task.id} class=${`kernel-task-tile ${task.active ? 'is-active' : ''}`}>
        <div class="row between wrap">
          <strong class="small">${task.title}</strong>
          <${Badge} kind=${task.active ? 'info' : ''}>${task.active ? t('Active', '执行中') : t('Idle', '空闲')}<//>
        </div>
        ${task.active ? html`<div class="small muted">${task.detail}${task.startedAt ? ` · ${duration(Date.now() - task.startedAt)}` : ''}</div>` : null}
        <div class="row between kernel-task-actions">
          <span class="mono small muted">${task.active && task.startedAt ? time(task.startedAt, false) : '—'}</span>
          <button type="button" class="ghost tiny danger"
            disabled=${!canCancel || !task.active}
            title=${!canCancel ? t('Start the daemon to cancel tasks', '请先启动常驻进程') : !task.active ? t('Task is idle', '任务当前空闲') : t(`Cancel ${task.id}`, `取消${task.title}`)}
            onClick=${() => setConfirmTarget(task.id)}>
            ${t('Cancel', '取消')}
          </button>
        </div>
      </div>`)}
    </div>

    <div class="kernel-meta-strip">
      <div class="kernel-meta-box">
        <span class="kernel-meta-label">${t('Rest & next wake', '休息与下次唤醒')}</span>
        <div class="row wrap small kernel-wake">
          <${Badge} kind=${rest.resting && !rest.temporarilyAwake ? 'info' : 'ok'}>
            ${rest.temporarilyAwake ? t('Temporarily awake', '暂时醒来') : rest.resting ? t('Resting', '休息中') : t('Awake', '清醒')}
          <//>
          ${rest.resting && !rest.temporarilyAwake && rest.restingSince ? html`<span class="muted">${t('since', '始于')} ${duration(Date.now() - rest.restingSince)}</span>` : null}
          ${rest.nextWake ? html`<span class="muted">· ${t('Next:', '下次:')} <strong>${rest.nextWake.title}</strong> (${time(rest.nextWake.dueAt, false)})</span>` : html`<span class="muted">· ${t('No wake scheduled', '无待执行唤醒')}</span>`}
        </div>
      </div>
      <div class="kernel-meta-box">
        <span class="kernel-meta-label">${t('Event queue', '内核事件队列')}</span>
        <div class="row wrap small mono kernel-queue">
          <span>${t('Eligible', '可唤醒')} <strong>${number(pending.eligible ?? queue.waking)}</strong></span>
          ${pending.held ? html`<span>${t('Held for rest', '休息暂存')} <strong>${number(pending.held)}</strong></span>` : null}
          <span>${t('ambient', '环境')}: <strong>${number(queue.ambient)}</strong></span>
          <span>${t('processing', '处理中')}: <strong>${number(queue.processing)}</strong></span>
          ${tasks.retryAfter ? html`<${Badge} kind="warn">${t('retry at', '重试于')} ${time(tasks.retryAfter, false)}<//>` : null}
        </div>
      </div>
    </div>

    <details class="kernel-jobs-section" open=${appJobs.some(job => job.running || job.failures > 0)}>
      <summary class="small muted">${t(`App background jobs (${appJobs.length})`, `应用后台作业（${appJobs.length}）`)}</summary>
      ${appJobs.length ? html`<div class="table-wrap">
        <table class="table small">
          <thead>
            <tr>
              <th>${t('Instance / Job', '实例 / 作业')}</th>
              <th>${t('Kind', '类型')}</th>
              <th>${t('State', '状态')}</th>
              <th>${t('Runs / Failures', '运行 / 失败')}</th>
              <th>${t('Last run & error', '最近运行与错误')}</th>
            </tr>
          </thead>
          <tbody>
            ${appJobs.map((job, idx) => html`<tr key=${`${job.instanceId}:${job.kind}:${job.label}:${idx}`}>
              <td>
                <div class="mono"><strong>${job.instanceId}</strong> <span class="muted">(${job.appId})</span></div>
                <div class="small muted">${job.label || '—'}</div>
              </td>
              <td class="nowrap"><${Badge}>${job.kind}<//></td>
              <td class="nowrap"><${Badge} kind=${job.running ? 'info' : job.failures > 0 ? 'warn' : 'ok'}>${job.running ? t('Running', '运行中') : t('Idle', '空闲')}<//></td>
              <td class="mono nowrap">
                ${number(job.runs)} / <span class=${job.failures > 0 ? 'error' : 'muted'}>${number(job.failures)}</span>
              </td>
              <td>
                <div class="mono small muted">${job.lastFinishedAt ? fullDate(job.lastFinishedAt) : job.lastStartedAt ? fullDate(job.lastStartedAt) : '—'}</div>
                ${job.lastError ? html`<div class="small error">${job.lastError}</div>` : null}
              </td>
            </tr>`)}
          </tbody>
        </table>
      </div>` : html`<p class="muted small">${tasks.running ? t('No app background jobs registered.', '当前没有应用后台作业。') : t('Start the daemon to inspect live background jobs.', '启动服务后可查看应用后台作业。')}</p>`}
    </details>

    ${confirmTarget ? html`<${Modal}
      title=${t(`Cancel active ${confirmTarget} task?`, `取消正在运行的${taskTargetLabel(confirmTarget)}任务？`)}
      onClose=${() => { if (!cancelling) setConfirmTarget(null); }}
      footer=${html`
        <button class="ghost" disabled=${cancelling} onClick=${() => setConfirmTarget(null)}>${t('Keep running', '继续运行')}</button>
        <button class="danger" disabled=${cancelling} onClick=${cancelTask}>${cancelling ? t('Cancelling…', '取消中…') : t('Confirm cancel', '确认取消')}</button>
      `}>
      <p>${t(
        `Cancels the active “${confirmTarget}” task. Dispatched external actions keep their recorded status and are never auto-retried.`,
        `将中止当前「${taskTargetLabel(confirmTarget)}」任务。已发出的外部操作会保留原状态，不会自动重试。`,
      )}</p>
    <//>` : null}
  <//>`;
}

function ActionDetailModal({ id, daemonRunning, onClose, onRefresh }) {
  const path = `/api/actions/${encodeURIComponent(id)}`;
  const detail = useAsync(signal => api(path, { signal }), [id]);
  const [status, setStatus] = useState('');
  const [saving, run] = useOperation();
  const [error, setError] = useState('');
  const action = detail.data?.action;
  const unresolved = action?.status === 'unknown';
  const canSave = unresolved && daemonRunning && !saving && !detail.loading && status;
  const resolve = () => run('resolve', async () => {
    if (!canSave) return;
    setError('');
    try {
      await api(path + '/resolve', { method: 'POST', body: { status } });
      setStatus('');
      toast(t('Resolution recorded. No request was resent.', '已记录核实结果，未重发请求。'), 'ok');
    } catch (err) {
      setError(err.message);
    } finally {
      // A lost control reply may follow a committed decision. Read back before allowing another submission.
      await Promise.all([detail.reload(), onRefresh()]);
    }
  });
  const close = () => { if (!saving) onClose(); };
  return html`<${Modal} title=${t('Action details and verification', '行动详情与核实')} onClose=${close} wide
    footer=${html`<button class="ghost" disabled=${Boolean(saving)} onClick=${close}>${t('Close', '关闭')}</button>
      ${unresolved ? html`<button class="primary" disabled=${!canSave} onClick=${resolve}>
        ${saving ? t('Recording…', '记录中…') : t('Record verified outcome', '确认结案')}
      </button>` : null}`}>
    ${error ? html`<p class="note error" role="alert">${error}</p>` : null}
    ${!action ? html`<${Loading} state=${detail} />` : html`<div class="stack">
      <div class="receipt-text">
        <div class="row wrap"><${Badge} kind=${unresolved ? 'warn' : action.status === 'success' ? 'ok' : 'bad'}>${action.status}<//>
          <strong class="mono">${action.kind}</strong><span class="small muted">${fullDate(action.createdAt)}</span></div>
        <div class="small mono muted">${action.id}</div>
        ${action.conversation ? html`<div class="small">${action.conversation}</div>` : null}
        <div class="small muted">${t('Trigger events', '触发事件')} · ${detail.data.triggerEventIds.join(', ') || '—'}</div>
      </div>
      <details open>
        <summary>${t('Arguments and recorded receipt', '请求参数与已记录的收据')}</summary>
        <pre class="small mono receipt-json" tabindex="0">${JSON.stringify({ args: action.args, result: action.result }, null, 2)}</pre>
      </details>
      ${detail.data.resolutions.map(entry => html`<div key=${entry.id} class="compact-list-item">
        <strong>${t('Resolution audit', '结案审计')}</strong>
        <div class="small mono">${entry.beforeStatus} → ${entry.afterStatus} · ${entry.reasonCode}</div>
        <div class="small muted">${fullDate(entry.resolvedAt)} · ${entry.operator} · ${entry.id}</div>
        ${entry.evidence ? html`<div class="small pre receipt-text">${entry.evidence}</div>` : null}
      </div>`)}
      ${unresolved ? html`<div>
        <p class="small muted">${daemonRunning
          ? t('Record a verified result without resending. Leave it open if unsure.', '只记录已核实的结果，不会重发。尚未确认时可以保留原状。')
          : t('Start the daemon or use actions resolve offline.', '请启动常驻进程，或使用 actions resolve 离线记录结果。')}</p>
        <label for="action-status">${t('Verified outcome', '核实结果')}</label>
        <${Choice} mode="segments" id="action-status" value=${status} disabled=${Boolean(saving) || !daemonRunning} onChange=${e => setStatus(e.currentTarget.value)}>
          <option value="">${t('Unconfirmed', '未确认')}</option>
          <option value="success">${t('Confirmed applied', '已确认生效')}</option>
          <option value="failed">${t('Confirmed no effect', '已确认未生效')}</option>
        <//>
      </div>` : null}
    </div>`}
  <//>`;
}

function UnknownActionsCard({ summary, daemonRunning, onRefresh }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState(null);
  const [lookup, setLookup] = useState('');
  const limit = 20;
  const page = useAsync(signal => api(`/api/actions/unknown?limit=${limit}&offset=${offset}`, { signal }), [offset, summary]);
  const data = page.data?.offset === offset ? page.data : null;
  useEffect(() => {
    if (offset && summary.count <= offset) setOffset(Math.max(0, Math.ceil(summary.count / limit) - 1) * limit);
  }, [summary.count, offset]);
  return html`<${Card}>
    ${!data ? html`<${Loading} state=${page} />` : data.items.length ? html`<div class="compact-list">
      ${data.items.map(action => html`<div key=${action.id} class="compact-list-item">
        <div class="row between wrap">
          <span class="row wrap"><${Badge} kind="warn">unknown<//><strong class="mono small">${action.kind}</strong></span>
          <span class="muted small mono">${fullDate(action.createdAt)}</span>
        </div>
        <div class="small muted receipt-summary">${action.conversationName ?? action.conversation ?? '—'} · ${action.resultSummary}</div>
        <div class="row between wrap">
          <button class="link mono small" onClick=${() => setSelected(action.id)}>${action.id}</button>
          <button class="ghost tiny" onClick=${() => setSelected(action.id)}>${t('Verify and resolve…', '核实并结案…')}</button>
        </div>
      </div>`)}
    </div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="eval" />`}
      title=${t('No unresolved unknown actions', '没有未确认的外部行动')} />`}
    ${offset || data?.total > limit ? html`<div class="row between">
      <button class="ghost tiny" disabled=${!offset || page.loading} onClick=${() => setOffset(offset - limit)}>${t('Previous', '上一页')}</button>
      <span class="muted small">${data ? `${offset + 1}–${offset + data.items.length} / ${data.total}` : ''}</span>
      <button class="ghost tiny" disabled=${!data || offset + limit >= data.total || page.loading} onClick=${() => setOffset(offset + limit)}>${t('Next', '下一页')}</button>
    </div>` : null}
    <form class="row wrap receipt-lookup" onSubmit=${e => { e.preventDefault(); if (lookup.trim()) setSelected(lookup.trim()); }}>
      <input class="spacer mono small" aria-label=${t('Action ID', '行动 ID')} placeholder=${t('Action ID', '行动 ID')} value=${lookup} onInput=${e => setLookup(e.currentTarget.value)} />
      <button class="ghost tiny" type="submit" disabled=${!lookup.trim()}>${t('View audit', '查看审计')}</button>
    </form>
    ${selected ? html`<${ActionDetailModal} key=${selected} id=${selected} daemonRunning=${daemonRunning}
      onClose=${() => setSelected(null)} onRefresh=${onRefresh} />` : null}
  <//>`;
}

const quarantinePath = '/api/events/quarantined';

function quarantineReason(category) {
  if (category === 'rejected') return t('The model declined this message. Check its content and attachments.', '模型拒绝了这条消息，请检查内容和附件。');
  if (category === 'timeout') return t('The model ran out of time processing this message.', '处理这条消息时多次超时。');
  return t('Repeated attempts to process this message failed.', '这条消息多次处理失败，原因不明。');
}

function QuarantinedMessages({ list, daemonRunning, refresh }) {
  const [busy, run] = useOperation();
  const [failedId, setFailedId] = useState(null);
  const active = useRef(true);
  useLayoutEffect(() => () => { active.current = false; }, []);
  const items = list.data?.items ?? [];
  const locked = !daemonRunning || Boolean(busy) || list.loading;
  const dismiss = t('Dismiss', '忽略');
  const decide = (id, decision) => run(id, async () => {
    if (decision === 'dismiss' && !await confirmAction(
      t('Dismiss this message? The digital life will never see it.', '要忽略这条消息吗？忽略后，数字生命将看不到这条消息。'),
      dismiss, true, { focusCancel: true },
    )) return;
    if (!active.current) return;
    setFailedId(null);
    try {
      const updated = await api(quarantinePath + '/' + decision, { method: 'POST', body: { id }, sensitive: true, timeout: 20_000 });
      if (!active.current) return;
      list.set(updated);
      toast(decision === 'retry' ? t('Message queued again', '消息已重新排队') : t('Message dismissed', '已忽略这条消息'), 'ok');
    } catch {
      // A lost response and another operator's decision can look alike.
      // Check membership without repeating the write or exposing a server error.
      if (!active.current) return;
      const current = await api(quarantinePath, { sensitive: true }).catch(() => null);
      if (!active.current) return;
      if (!current?.items || current.items.some(item => item.id === id)) {
        setFailedId(id);
        return;
      }
      list.set(current);
      toast(t('This message is no longer quarantined.', '这条消息已不在搁置列表中。'));
    }
    void refresh?.();
  });
  return html`<details class="health-fold quarantine" open=${Boolean(items.length || list.error || list.loading)}>
    <summary class="health-fold-summary"><${Icon} name="chat" />
      <strong>${t('Quarantined messages', '已搁置的消息')}</strong>
      <${Badge} kind=${items.length || list.error ? 'warn' : ''}>${list.data ? items.length : '—'}<//>
    </summary>
    <div class="health-fold-body"><${Card}>
      ${list.loading ? html`<p role="status">${t('Loading messages…', '正在读取消息…')}</p>`
        : list.error ? html`<div class="row between wrap" role="alert">
          <span>${t('Could not load quarantined messages.', '读取搁置消息失败。')}</span>
          <button class="ghost tiny" onClick=${list.reload}>${t('Reload', '重新读取')}</button>
        </div>` : !items.length ? html`<span role="status">${t('No quarantined messages.', '没有已搁置的消息。')}</span>` : null}
      ${items.length ? html`<div class="small muted">
        ${t('Retry puts a message back in the queue. If you dismiss it, the digital life will never see it.',
          '重试会重新排队。忽略后，数字生命将看不到这条消息。')}
        ${!daemonRunning && t('Start the service to manage these messages.', '请先启动服务再处理消息。')}
      </div><div class="compact-list">
        ${items.map(item => html`<div class="compact-list-item" key=${item.id}>
          <div class="row between wrap">
            <strong dir="auto">${item.conversationName && item.conversationName !== item.conversation ? item.conversationName
              : item.conversation ? t('Unnamed conversation', '未命名对话') : t('Other event', '其他动态')}</strong>
            <time class="small muted">${fullDate(item.at)}</time>
          </div>
          <p dir="auto">${item.preview || t('No text preview', '暂无文字预览')}</p>
          <div class="row between wrap">
            <span class="small muted">${quarantineReason(item.category)}</span>
            <div class="row">
              <button class="tiny" disabled=${locked} onClick=${() => decide(item.id, 'retry')}>${t('Retry', '重试')}</button>
              <button class="ghost tiny" disabled=${locked} onClick=${() => decide(item.id, 'dismiss')}>${dismiss}</button>
            </div>
          </div>
          ${failedId === item.id ? html`<p role="alert" class="small error">${t('Change not confirmed. Check the list before trying again.', '未能确认处理结果，请先重新检查列表。')}</p>` : null}
        </div>`)}
      </div>` : null}
    <//></div>
  </details>`;
}

const restoreScope = overview => JSON.stringify([
  overview?.configPath, overview?.config?.hash, overview?.forgetRevision?.dbId,
]);

// Restoring replaces the database and remounts diagnostics. Keep just this
// tab's receipt, bound to the refreshed profile, outside that reset.
function HealthTab({ overview, refresh, revision, attention }) {
  const [receipt, setReceipt] = useState(null);
  const scope = restoreScope(overview);
  useLayoutEffect(() => {
    setReceipt(current => current?.scope === scope ? current : null);
  }, [scope]);

  const restored = async ({ configPath, targetDatabase, safetyBackupDir }) => {
    setReceipt(null);
    const next = await refresh?.();
    if (!next?.forgetRevision?.dbId || next.configPath !== configPath) return;
    setReceipt({ scope: restoreScope(next), targetDatabase, safetyBackupDir });
  };
  return html`<${HealthDiagnostics} key=${revision} daemonRunning=${Boolean(overview?.daemon?.running)}
    attention=${attention} refresh=${refresh}
    lastRestore=${receipt?.scope === scope ? receipt : null}
    onRestored=${restored} onDismissRestore=${() => setReceipt(null)} />`;
}

// Keep the native details state (including alert-driven reveals) authoritative.
// A nested disclosure such as background jobs is independent of this toolbar.
function HealthChecks({ children }) {
  const list = useRef(null);
  const [allOpen, setAllOpen] = useState(false);
  const sync = () => setAllOpen([...list.current.children].every(row => row.open));
  useLayoutEffect(sync, [children]);
  const toggleAll = () => {
    for (const row of list.current.children) row.open = !allOpen;
    sync();
  };
  return html`<section>
    <div class="row between health-check-title">
      <h2>${t('Checks', '检查项目')}</h2>
      <button type="button" class="ghost tiny" onClick=${toggleAll}>
        ${allOpen ? t('Collapse all', '全部收起') : t('Expand all', '全部展开')}
      </button>
    </div>
    <div class="card health-checks" ref=${list} onToggleCapture=${sync}>${children}</div>
  </section>`;
}

// Severity and order come from the same diagnostic report as the CLI.
function healthNotice(code, data) {
  switch (code) {
    case 'model_unavailable':
    case 'retrying':
    case 'budget_exhausted':
      return attentionIssue(data.health, data.billingMode === 'subscription');
    case 'memory_write_failed':
      return { label: t('Memories could not be saved. Check disk space and database permissions.', '记忆连续保存失败，请检查磁盘空间和数据库写入权限。') };
    case 'queue_stalled':
      return { label: t('Event queue stalled', '事件队列停滞'), target: 'tasks', action: t('Check queue', '查看队列') };
    case 'essential_app_failed':
    case 'app_failed':
      return { label: code === 'essential_app_failed' ? t('An essential app failed', '必需应用运行失败') : t('An app failed', '部分应用运行失败'),
        target: 'app-health', action: t('Check apps', '检查应用') };
    case 'quarantined':
      return { label: t('Quarantined messages need review', '有已搁置的消息待核查'), target: 'quarantine', action: t('View messages', '查看消息') };
    case 'index_failed':
      return { label: t('Some memories could not be indexed', '部分记忆建立索引失败'), target: 'index-health', action: t('Check index', '查看索引') };
    case 'scope_full':
      return { label: t('Repeated writes exceeded a scope limit', '同一范围的记忆多次写入超限'), target: 'scopes', action: t('Check capacity', '检查容量') };
  }
}

function HealthDiagnostics({ daemonRunning, attention, refresh, lastRestore, onRestored, onDismissRestore }) {
  const { quarantined } = attention;
  const state = useAsync(signal => api('/api/health', { signal }), [quarantined, attention.state, attention.resumesAt]);
  const messages = useAsync(signal => api(quarantinePath, { signal, sensitive: true }), [quarantined, daemonRunning]);
  const tasksState = useAsync(signal => api('/api/tasks', { signal }));
  const backupsState = useAsync(signal => api('/api/backups', { signal, timeout: 0 }));
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [inspectMemoryId, setInspectMemoryId] = useState(null);
  const [backupOpen, setBackupOpen] = useState(false);
  const [lastBackup, setLastBackup] = useState(null);
  const [restoreTarget, setRestoreTarget] = useState(null);
  const data = state.data;

  if (!data) return html`<${Loading} state=${state} />`;

  const recheckAll = () => Promise.all([state.reload(), tasksState.reload(), backupsState.reload(), messages.reload()]);
  const snapshots = html`
    <${LifeSnapshotsCard}
      backupsState=${backupsState}
      onBackup=${() => setBackupOpen(true)}
      daemonRunning=${daemonRunning}
      onSelectRestore=${setRestoreTarget}
      lastRestore=${lastRestore?.targetDatabase === data.db?.path ? lastRestore : null}
      onDismissRestore=${onDismissRestore} />

    ${inspectMemoryId ? html`<${MemoryDetailModal} id=${inspectMemoryId} onClose=${() => setInspectMemoryId(null)} onSelectMemory=${setInspectMemoryId} />` : null}
    ${backupOpen ? html`<${HotBackupModal} onClose=${() => setBackupOpen(false)} onDone=${res => { setBackupOpen(false); setLastBackup(res); void backupsState.reload(); }} />` : null}
    ${restoreTarget ? html`<${RestoreSnapshotModal}
      snapshot=${restoreTarget}
      daemonRunning=${daemonRunning}
      onClose=${() => setRestoreTarget(null)}
      onRestored=${res => { setRestoreTarget(null); void recheckAll(); void onRestored(res); }} />` : null}
  `;
  if (data.unavailable) return html`<div class="stack health-panel">
    <div class="note error alert-banner" role="alert">
      <${Icon} name="alert" />
      <div class="spacer"><strong>${t('Cannot access the life database', '无法访问生命数据库')}</strong>
        <div class="small">${t('Check the database file, access permissions and free disk space.', '请检查数据库文件、访问权限和可用磁盘空间。')}</div>
      </div>
      <button class="primary tiny" disabled=${state.loading} onClick=${state.reload}>${t('Re-check', '重新检查')}</button>
    </div>
    ${snapshots}
  </div>`;

  const { status, pendingEvents: queue, apps: appsHealth } = data;
  const notices = (data.issues ?? []).map(issue => healthNotice(issue.code, data)).filter(Boolean);
  const primary = notices[0];
  const bannerTone = status === 'bad' ? 'error' : status;
  const bannerTitle = primary?.label ?? (status !== 'ok' ? t('Review the checks below', '请查看下方检查项目')
    : data.live === false ? t('Offline database checks passed', '离线数据库检查正常')
      : queue.paused ? t('Paused', '已暂停') : t('Running normally', '运行正常'));
  const summary = [
    data.live === false && primary && t('Offline checks', '离线检查'),
    !queue.paused && queue.restUntil && t(`Resting until ${time(queue.restUntil, false)}`, `休息中，预计 ${time(queue.restUntil, false)} 醒来`),
    queue.held > 0 && t(`${queue.held} events held until wake`, `${queue.held} 条事件等待醒来后处理`),
    appsHealth && t(`${appsHealth.running} of ${appsHealth.total} apps running`, `${appsHealth.running}/${appsHealth.total} 个应用运行中`),
  ].filter(Boolean);
  const indexedRatio = data.embeddingIndex.recallableTotal
    ? data.embeddingIndex.indexedCount / data.embeddingIndex.recallableTotal
    : null;

  const tasks = tasksState.data;
  const hasActiveTask = Boolean(tasks?.thought?.active || tasks?.review?.active || tasks?.compaction?.active || tasks?.appJobs?.some(j => j.running || j.failures > 0));
  const flagged = target => notices.some(item => item.target === target);
  const hasIndexWarn = flagged('index-health');
  const hasScopeWarn = flagged('scopes');
  const hasAppIssue = flagged('app-health');
  const action = primary ?? (!data.issues && (messages.data?.items?.length || messages.error) ? healthNotice('quarantined', data) : null);
  const reveal = event => {
    const target = event.currentTarget.closest('.health-panel').querySelector('.' + action.target);
    target.open = true;
    target.querySelector('summary').focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'start' });
  };
  const backupAppsData = lastBackup?.manifest?.appsData;
  const backupInstalledApps = Array.isArray(lastBackup?.manifest?.installedApps) ? lastBackup.manifest.installedApps : null;

  return html`<div class="stack health-panel">
    <div class=${`note ${bannerTone} alert-banner`}>
      <${Icon} name=${status === 'ok' ? 'health' : 'alert'} />
      <div class="spacer">
        <strong>${bannerTitle}</strong>
        ${notices.slice(1).map(item => html`<div class="small">${item.label}</div>`)}
        ${summary.length ? html`<div class="small">${summary.join(' · ')}</div>` : null}
        <div class="small muted">${t('Checked', '检查于')} ${fullDate(data.checkedAt)} · ${t(`${data.memorySummary.activeTotal} active / ${data.memorySummary.historicalTotal} historical memories`, `${data.memorySummary.activeTotal} 条生效 / ${data.memorySummary.historicalTotal} 条历史记忆`)}</div>
      </div>
      <div class="row wrap">
        ${action?.href ? html`<a class="button primary tiny" href=${action.href}>${action.action}</a>`
          : action?.target ? html`<button class="primary tiny" onClick=${reveal}>${action.action}</button>` : null}
        <button class=${action?.action ? 'ghost tiny' : 'primary tiny'} disabled=${state.loading || tasksState.loading || backupsState.loading || messages.loading} onClick=${recheckAll}>${t('Re-check', '重新检查')}</button>
      </div>
    </div>

    <div class="stats">
      <${StatTile} label=${t('Database footprint', '数据库体积')} value=${formatBytes(data.db.totalBytes)}
        sub=${t(`DB ${formatBytes(data.db.bytes)} · WAL ${formatBytes(data.db.walBytes)}`, `主库 ${formatBytes(data.db.bytes)} · WAL ${formatBytes(data.db.walBytes)}`)} />
      <${StatTile} label=${t('Pending events', '待处理事件')}
        kind=${queue.stalled ? 'bad' : ''}
        value=${number(queue.pending)}
        sub=${queue.stalled
          ? t(`${queue.eligible} eligible · oldest waiting ${duration(queue.oldestEligibleAgeMs)}`, `${queue.eligible} 条可唤醒 · 最早已等 ${duration(queue.oldestEligibleAgeMs)}`)
          : t(`${queue.eligible} eligible · ${queue.processing} processing`, `${queue.eligible} 条可唤醒 · ${queue.processing} 条处理中`)} />
      <${StatTile} label=${t('Unconfirmed actions', '未确认行动')}
        kind=${data.unknownActions.count > 0 ? '' : 'ok'}
        value=${number(data.unknownActions.count)}
        sub=${data.unknownActions.count > 0 ? t('Verify before repeating', '请先核实外部结果') : t('All confirmed', '无未确认行动')} />
      <${StatTile} label=${t('Scopes near char cap', '接近容量上限的范围')}
        kind=${hasScopeWarn ? 'warn' : ''}
        value=${`${data.scopeUsage.nearCapCount} / ${data.scopeUsage.totalScopes}`}
        sub=${t(`Cap: ${number(data.scopeUsage.limit)} chars (${data.scopeUsage.criticalCount} ≥ 95%)`, `上限 ${number(data.scopeUsage.limit)} 字（${data.scopeUsage.criticalCount} 个 ≥ 95%）`)} />
    </div>

    <${HealthChecks}>
      <${QuarantinedMessages} list=${messages} daemonRunning=${daemonRunning} refresh=${() => { void state.reload(); void refresh?.(); }} />
      <details class="health-fold tasks" open=${hasActiveTask || flagged('tasks')}>
        <summary class="health-fold-summary"><${Icon} name="pulse" />
          <strong>${t('Kernel tasks & background jobs', '内核任务与后台作业')}</strong>
          <${Badge} kind=${hasActiveTask ? 'info' : 'ok'}>${hasActiveTask ? t('Active', '运行中') : t('Idle', '空闲')}<//>
        </summary>
        <div class="health-fold-body"><${KernelTasksCard} tasksState=${tasksState} pending=${queue} embedded /></div>
      </details>

      ${appsHealth ? html`<details class="health-fold app-health" open=${hasAppIssue}>
        <summary class="health-fold-summary"><${Icon} name="apps" />
          <strong>${t('App runtime health', '应用运行健康状态')}</strong>
          <span class="row wrap health-tags">
            <${Badge} kind="ok">${appsHealth.running} / ${appsHealth.total} ${t('running', '运行中')}<//>
            ${appsHealth.failed > 0 ? html`<${Badge} kind=${data.issues?.some(i => i.code === 'essential_app_failed') ? 'bad' : 'warn'}>${appsHealth.failed} ${t('failed', '异常')}<//>` : null}
            ${appsHealth.restartRequired > 0 ? html`<${Badge} kind="info">${appsHealth.restartRequired} ${t('restart required', '待重启')}<//>` : null}
          </span>
        </summary>
        <div class="health-fold-body"><${Card}>
          <div class="health-fold-toolbar">
            <a class="button ghost tiny" href="#/apps">${t('Manage apps ↗', '管理应用 ↗')}</a>
          </div>
          ${appsHealth.items?.length ? html`<div class="compact-list">
            ${appsHealth.items.map(app => {
              const badge = appHealthBadge(app.state, app.essential);
              return html`<div key=${app.instanceId} class="compact-list-item">
                <div class="row between wrap health-instance">
                  <span class="row wrap small health-tags">
                    <strong class="mono">${app.instanceId}</strong>
                    <span class="muted mono">(${app.appId})</span>
                    <${Badge} kind=${badge.kind}>${badge.label}<//>
                    ${app.restartRequired ? html`<${Badge} kind="info">${t('restart required', '需重启')}<//>` : null}
                    ${app.failures > 0 ? html`<${Badge} kind="info">${t(`${app.failures} failure(s)`, `${app.failures} 次失败`)}<//>` : null}
                  </span>
                </div>
                ${app.error ? html`<div class="small error health-instance-error">${app.error}</div>` : null}
              </div>`;
            })}
          </div>` : html`<p class="muted small health-empty">${t('No app instances reported.', '暂无应用实例记录。')}</p>`}
        <//></div>
      </details>` : null}

      <details class="health-fold receipts" onToggle=${event => setReceiptsOpen(event.currentTarget.open)}>
        <summary class="health-fold-summary"><${Icon} name="eval" />
          <strong>${t('Unconfirmed actions', '未确认行动')}</strong>
          <${Badge}>${data.unknownActions.count}<//>
        </summary>
        ${receiptsOpen ? html`<div class="health-fold-body"><${UnknownActionsCard} summary=${data.unknownActions} daemonRunning=${daemonRunning} onRefresh=${state.reload} /></div>` : null}
      </details>

      <details class="health-fold scopes" open=${hasScopeWarn}>
        <summary class="health-fold-summary"><${Icon} name="layers" />
          <strong>${t('Development scope capacities', '发展范围容量水位')}</strong>
          <${Badge} kind=${hasScopeWarn ? 'warn' : 'ok'}>${data.scopeUsage.nearCapCount} / ${data.scopeUsage.totalScopes}<//>
        </summary>
        <div class="health-fold-body"><${Card}>
          ${data.scopeUsage.scopes.length ? html`<div class="scope-health-list">
            ${data.scopeUsage.scopes.slice(0, 12).map(s => html`<div key=${`${s.kind}:${s.scope}`} class="scope-health-row">
              <div class="row between wrap small">
                <span class="row wrap">
                  <${Badge} kind=${s.status === 'warn' ? 'warn' : ''}>${memoryKindLabel(s.kind)}<//>
                  <strong>${s.scopeName ?? s.scope}</strong>
                  ${s.status === 'warn' ? html`<${Badge} kind="warn">${t(`${s.refusedWrites} writes over limit in the last hour`, `近一小时 ${s.refusedWrites} 次写入超限`)}<//>` : null}
                  <span class="muted">(${s.entryCount})</span>
                </span>
                <span class="mono">${s.charsUsed} / ${s.limit} (${percent(s.ratio, 0)})</span>
              </div>
              <div class="meter"><span class=${s.status === 'warn' ? 'warn' : ''} style=${`width:${Math.min(100, Math.round(s.ratio * 100))}%`}></span></div>
            </div>`)}
          </div>` : html`<p class="muted small health-empty">${t('No active development scopes recorded.', '尚无活跃的发展作用域。')}</p>`}
        <//></div>
      </details>

      <details class="health-fold index-health" open=${hasIndexWarn}>
        <summary class="health-fold-summary"><${Icon} name="memories" />
          <strong>${t('Semantic index & aging memories', '语义索引与长期零回忆经历')}</strong>
          <${Badge} kind=${hasIndexWarn ? 'warn' : ''}>${!data.embeddingIndex.enabled ? t('Off', '未开启') : indexedRatio == null ? t('No memories to index', '暂无可索引的记忆') : percent(indexedRatio, 0) + t(' indexed', ' 已索引')}<//>
        </summary>
        <div class="stack health-fold-body">
          <${Card} title=${t('Embedding index', '语义索引')}
            actions=${html`<${Badge} kind=${data.embeddingIndex.enabled ? (hasIndexWarn ? 'warn' : 'ok') : ''}>${data.embeddingIndex.enabled ? t('On', '已开启') : t('Off', '未开启')}<//>`}>
            ${data.embeddingIndex.enabled ? html`<div class="row between small">
              <span class="muted">${t('Indexed active memories', '已建索引的生效记忆')}${data.embeddingIndex.model ? ` (${data.embeddingIndex.model})` : ''}</span>
              <span class="mono">${data.embeddingIndex.indexedCount} / ${data.embeddingIndex.recallableTotal} (${percent(indexedRatio, 0)})</span>
            </div>
            <div class="meter"><span class=${hasIndexWarn ? 'warn' : ''} style=${`width:${Math.round(indexedRatio * 100)}%`}></span></div>` : null}
            <p class="small muted health-recall">${t(`Recall errors (7d): ${data.embeddingIndex.recentRecallErrors}`, `近 7 天检索错误：${data.embeddingIndex.recentRecallErrors} 次`)}</p>
            ${data.embeddingIndex.rejectedMemories.length ? html`<h3>${t('Indexing failures', '索引失败的记忆')}</h3>
              <div class="compact-list">${data.embeddingIndex.rejectedMemories.map(item => html`<div key=${item.memoryId} class="compact-list-item">
                <div class="row between wrap">
                  <button class="link small" onClick=${() => setInspectMemoryId(item.memoryId)}>${item.title || t('View related memory', '查看关联记忆')}</button>
                  <span class="muted small mono">${time(item.at, false)}</span>
                </div>
                <div class="small error">${item.message}</div>
              </div>`)}</div>` : null}
            ${data.embeddingIndex.unindexedSamples.length ? html`<h3>${t(`Unindexed samples (${data.embeddingIndex.unindexedCount})`, `未建索引样本（${data.embeddingIndex.unindexedCount}）`)}</h3>
              <div class="compact-list">${data.embeddingIndex.unindexedSamples.slice(0, 6).map(item => html`<div key=${item.id} class="compact-list-item row between wrap">
                <span class="row wrap"><${Badge}>${memoryKindLabel(item.kind)}<//><button class="link small" onClick=${() => setInspectMemoryId(item.id)}>${item.title}</button></span>
                <span class="muted small mono">${time(item.createdAt, false)}</span>
              </div>`)}</div>` : null}
          <//>

          <${Card} title=${t('0-recall aging experiences', '长期零回忆经历')}
            actions=${html`<${Badge}>${data.agingExperiences.agingZeroRecallCount} ${t('entries', '条')}<//>`}>
            ${data.agingExperiences.samples.length ? html`<div class="compact-list">
              ${data.agingExperiences.samples.slice(0, 10).map(item => html`<div key=${item.id} class="compact-list-item row between wrap">
                <span class="row wrap">
                  <button class="link small" onClick=${() => setInspectMemoryId(item.id)}>${item.title}</button>
                  ${item.fictional ? html`<${Badge} kind="warn">${t('Fiction', '虚构')}<//>` : null}
                </span>
                <span class="muted small mono">${t(`${item.ageDays}d old`, `${item.ageDays} 天前`)} · ${t('imp', '重要度')} ${item.importance}</span>
              </div>`)}
            </div>` : html`<p class="muted small health-empty">${t('No aging 0-recall experiences.', '没有超过阈值的零回忆经历。')}</p>`}
          <//>
        </div>
      </details>
    <//>

    ${lastBackup ? html`<${Card} title=${t('Latest hot backup manifest', '最近一次热备份清单')}
      subtitle=${html`<span class="mono">${lastBackup.backupDir}</span>`}
      actions=${html`
        ${lastBackup.manifest?.version ? html`<${Badge} kind="info">${t(`Snapshot v${lastBackup.manifest.version}`, `快照 v${lastBackup.manifest.version}`)}<//>` : null}
        <button class="ghost tiny" onClick=${() => setLastBackup(null)}>${t('Dismiss', '收起')}</button>
      `}>
      <div class="mem-facts-grid">
        <div><span>${t('Database snapshot', '数据库快照')}</span><strong>${lastBackup.manifest?.database?.file} · ${formatBytes(lastBackup.manifest?.database?.bytes)}</strong></div>
        <div><span>${t('Gallery drawings', '作品库备份')}</span><strong>${t(`${lastBackup.manifest?.drawings?.count ?? 0} files`, `${lastBackup.manifest?.drawings?.count ?? 0} 个文件`)} · ${formatBytes(lastBackup.manifest?.drawings?.bytes ?? 0)}</strong></div>
        ${backupAppsData ? html`<div>
          <span>${t('App instance data', '应用实例数据')}</span>
          <strong>${t(`${backupAppsData.instances?.length ?? 0} instances · ${backupAppsData.count ?? 0} files`, `${backupAppsData.instances?.length ?? 0} 个实例 · ${backupAppsData.count ?? 0} 个文件`)} · ${formatBytes(backupAppsData.bytes ?? 0)}</strong>
          ${backupAppsData.instances?.length ? html`<span class="mono small muted">${backupAppsData.instances.join(', ')}</span>` : null}
        </div>` : null}
        ${backupInstalledApps ? html`<div>
          <span>${t('Installed apps', '已安装应用清单')}</span>
          <strong>${t(`${backupInstalledApps.length} installed app(s)`, `共 ${backupInstalledApps.length} 个已安装应用`)}</strong>
          ${backupInstalledApps.length ? html`<span class="mono small muted">${backupInstalledApps.map(a => a.version ? `${a.id}@${a.version}` : a.id).join(', ')}</span>` : null}
        </div>` : null}
        <div><span>${t('Operator files included', '包含配置文件')}</span><span class="mono small">${(lastBackup.manifest?.files ?? []).join(', ') || '—'}</span></div>
        <div><span>${t('Excluded', '未备份')}</span><span class="mono small">${(lastBackup.manifest?.excluded ?? []).join(', ') || 'credentialsFile'}</span></div>
      </div>
      ${lastBackup.pruned?.length ? html`<p class="muted small snapshot-pruned">${t(`Rotated & pruned ${lastBackup.pruned.length} older backup(s).`, `已按保留策略清理 ${lastBackup.pruned.length} 份旧备份。`)}</p>` : null}
    <//>` : null}

    ${snapshots}
  </div>`;
}

export function WorkbenchPage({ overview, live, subtab, refresh }) {
  const revision = useForgetRevision(overview, live);
  const [tab, setTab] = useSection('workbench', subtab, ['health', 'eval', 'replay']);

  return html`
    <${PageHeader} title=${t('Health & evaluation', '诊断与评测')} />
    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['health', t('Health diagnostics', '健康诊断')],
      ['eval', t('Evaluation & history', '行为评测')],
      ['replay', t('Replay drafts & export', '回放样本')],
    ]} />
    ${tab === 'health' ? html`<${HealthTab} key=${overview?.configPath} revision=${revision} overview=${overview} refresh=${refresh}
      attention=${currentHealth(overview, live)} />` : null}
    ${tab === 'eval' ? html`<${EvalWorkbench} overview=${overview} />` : null}
    ${tab === 'replay' ? html`<${ReplayWorkbench} />` : null}
  `;
}

import { api, Card, compactNumber, fullDate, html, Loading, number, t, useAsync, useState } from './lib.js';

const zh = {
  base: '系统模板', persona: '核心人格 · persona.md', platformNotes: '平台说明', guidance: '活动引导说明', deferredTools: '按需加载的工具目录',
  system: '系统指令', tools: '已声明的工具定义', summary: '连续性摘要', runtime_data: '运行时数据', observations: '观察与聊天记录',
  images: '图片', media: '音视频与文档', calls: '工具调用', notes: '内部笔记', results: '工具结果',
  myHabits: '个人习惯', practices: '惯例', impressions: '印象', impressionIndex: '印象索引', recalled: '唤醒的记忆',
  pursuits: '追求', activeCommitmentsAndPlans: '承诺与计划', actualActions: '行动', recentEvents: '近期事件', other: '其他状态与格式开销',
};
const label = row => t(row.label, zh[row.id] ?? row.label);
const percent = share => share == null ? '—' : share > 0 && share < .001 ? '<0.1%' : `${(share * 100).toFixed(1)}%`;
const colors = ['chart-cache', 'chart-input', 'chart-output', 'accent-art', 'bad', 'info', 'accent', 'warn', 'muted'];
const color = index => `var(--${colors[index % colors.length]})`;

function TokenRow({ row, index, prompt }) {
  const [expanded, setExpanded] = useState(Boolean(row.detail));
  const name = label(row);
  return html`<tr>
    <td><span class="token-swatch" style=${{ background: color(index) }}></span>
      ${prompt || row.detail ? html`<button class="link" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>
        ${expanded ? '▾' : '▸'} ${name}
      </button>` : name}
      ${row.formats ? html`<div class="muted small">${t('Snapshots', '快照')} ${row.formats.snapshot} · ${t('Deltas', '增量')} ${row.formats.delta}</div>` : null}
    </td>
    <td>${number(prompt ? row.chars : row.count)}</td><td>${number(row.tokens)}</td>
    <td>${percent(row.share)}</td><td>${percent(row.budgetShare)}</td>
  </tr>
  ${expanded && prompt ? html`<tr><td colspan="5"><pre class="preview">${row.content}</pre></td></tr>` : null}
  ${expanded && row.detail?.map(part => html`<tr class="token-detail" key=${part.id}>
    <td>${label(part)}</td><td>${number(part.count)}</td><td>${number(part.tokens)}</td><td>${percent(part.share)}</td><td>${percent(part.budgetShare)}</td>
  </tr>`)}`;
}

export function TokenBreakdown({ data, prompt = false }) {
  const rows = prompt ? data.blocks : data.categories;
  const { tokens, contextBudget, totalTokens } = data;
  const used = contextBudget ? tokens / contextBudget : null;
  return html`<div class="token-breakdown">
    <div class="row between wrap">
      <strong>${number(tokens)}${contextBudget ? ` / ${number(contextBudget)}` : ''} ${t('tokens', '词元')}</strong>
      <span class="muted small">${contextBudget ? t(`${percent(used)} of context window`, `占上下文窗口 ${percent(used)}`) : t('Window unknown', '窗口大小未知')}</span>
    </div>
    ${used != null ? html`<div class="meter"><span class=${used >= 1 ? 'bad' : used >= .85 ? 'warn' : ''} style=${{ width: `${Math.min(1, used) * 100}%` }}></span></div>` : null}
    <p class="muted small">${data.basis === 'usage'
      ? t(`${number(data.measuredTokens)} from measured usage + ${number(data.estimatedTokens)} estimated since. Category estimates total ${number(totalTokens)} tokens.`,
          `已计量 ${number(data.measuredTokens)}，之后新增约 ${number(data.estimatedTokens)}。下方分类估算合计 ${number(totalTokens)} 个词元。`)
      : t('Estimated from content. Provider token counts may differ.', '根据内容估算，实际用量以模型服务商为准。')}</p>
    <div class="token-stack" aria-hidden="true">${rows.map((row, index) => html`<span key=${row.id}
      title=${`${label(row)} · ${number(row.tokens)} · ${percent(row.share)}`} style=${{ width: `${row.share * 100}%`, background: color(index) }}></span>`)}</div>
    <div class="table-wrap"><table class="table">
      <thead><tr><th>${t('Section', '组成')}</th><th>${prompt ? t('Chars', '字符') : t('Count', '数量')}</th>
        <th>${t('Est. tokens', '估算词元')}</th><th>${prompt ? t('Prompt %', '提示词占比') : t('Estimate %', '估算占比')}</th><th>${t('Window %', '窗口占比')}</th></tr></thead>
      <tbody>${rows.map((row, index) => html`<${TokenRow} key=${row.id} row=${row} index=${index} prompt=${prompt} />`)}</tbody>
    </table></div>
  </div>`;
}

function ContextItems({ data }) {
  const names = new Map(data.categories.map(row => [row.id, label(row)]));
  return html`<details class="context-items">
    <summary>${t(`Inspect the last ${data.items.length} messages`, `检查最近 ${data.items.length} 条消息`)}</summary>
    <p class="muted small">${t('Redacted excerpts in saved order. System and tool changes are counted once in the current header.', '按保存顺序显示脱敏片段。系统指令与工具变更在当前声明中统一计量。')}</p>
    ${data.items.map(item => html`<details key=${item.index}>
      <summary>#${item.index} · ${names.get(item.category)}
        ${item.format ? item.format === 'delta' ? t(' · Delta', ' · 增量') : t(' · Snapshot', ' · 快照') : ''}
        ${item.tokens == null ? '' : t(` · ~${number(item.tokens)} tokens`, ` · 约 ${number(item.tokens)} 个词元`)}</summary>
      <pre class="preview">${item.preview}</pre>
    </details>`)}
  </details>`;
}

export function LiveWorkingContext({ saved }) {
  const state = useAsync(signal => api('/api/context/breakdown', { signal }), [saved?.at, saved?.current]);
  const data = state.data;
  return html`<${Card} title=${t('Live Working Context Breakdown', '实时工作上下文分析')}
    actions=${html`<button class="ghost tiny" disabled=${state.loading} onClick=${state.reload}>${t('Refresh', '刷新')}</button>`}>
    ${!data ? html`<${Loading} state=${state} />` : !data.available ? html`<p class="small muted">${data.reason === 'unreadable-context'
      ? t('The saved context could not be read safely.', '无法安全读取保存的上下文。')
      : t('No current Working Context is saved yet.', '还没有保存当前工作上下文。')}</p>`
      : html`<p class="small muted">${t('Last saved', '最近保存')} ${fullDate(data.updatedAt)} · ${t('Generation', '代次')} ${data.generation} · ${t(`${data.messageCount} messages`, `${data.messageCount} 条消息`)}</p>
        <${TokenBreakdown} data=${data} />
        <${ContextItems} key=${data.updatedAt} data=${data} />`}
  <//>`;
}

/** Mounted only with Thought X-Ray. Never fetch private message excerpts here. */
export function ContextBudgetStrip({ live }) {
  const { data } = useAsync(signal => api('/api/context/breakdown?summary=1', { signal }), [live?.status?.lastRun?.id]);
  if (!data?.available) return null;
  const top = [...data.categories].sort((a, b) => b.tokens - a.tokens).slice(0, 3);
  return html`<details class="context-strip small">
    <summary>${t('Working Context', '工作上下文')} · ${compactNumber(data.tokens)}${data.contextBudget ? ` / ${compactNumber(data.contextBudget)} · ${percent(data.utilizationPct / 100)}` : ''}</summary>
    <p class="muted">${t('Largest estimates', '占用最多的分类（估算）')}</p>
    ${top.map(row => html`<div class="row between" key=${row.id}><span>${label(row)}</span><span class="mono">${number(row.tokens)}</span></div>`)}
    <a href="#/persona/prompt/context">${t('Inspect full context →', '查看完整上下文 →')}</a>
  </details>`;
}

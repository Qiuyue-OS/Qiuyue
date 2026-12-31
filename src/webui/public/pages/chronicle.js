import { Recap } from '../life/cards.js';
import { ShareCard } from '../life/share.js';
import { instanceLabel } from '../action-labels.js';
import { api, Badge, EmptyState, html, Loading, Modal, PageTitle, t, Toggle, useEffect, useLayoutEffect, useMemo, useRef, useState } from '../lib.js';
import { openExternalUrl } from '../desktop-bridge.js';
import { Icon } from '../icons.js';
import { MemoryDetailModal, memoryKindLabel, sourceKindLabel } from '../memory-modals.js';

const icon = { rest: 'moon', life_wake: 'sun', online: 'social', drawing: 'gallery', pursuit: 'bookmark', social: 'chat', diary: 'diary', growth: 'spark' };
const categories = () => [
  ['all', t('All', '全部')],
  ['life', t('Life & creativity', '自主生活与创作')],
  ['social', t('Social', '社交互动')],
  ['writing', t('Diary & growth', '日记与成长')],
];
const category = kind => kind === 'social' ? 'social' : ['diary', 'growth'].includes(kind) ? 'writing' : 'life';
const dayUrl = day => day ? `#/chronicle/${day}` : '#/chronicle';
const entryCount = n => t(`${n} ${n === 1 ? 'entry' : 'entries'}`, `${n} 条记录`);
// Arithmetic on calendar labels, independent of the browser's time zone and the day's duration.
export const moveDay = (day, delta) => new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
const dayLabel = day => new Date(`${day}T12:00:00Z`).toLocaleDateString(t('en-US', 'zh-CN'), {
  timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
});
export function calendar(timeZone, day) {
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return {
    time: at => clock.format(at),
    day: at => date.format(at),
    moment: at => date.format(at) === day ? clock.format(at) : `${date.format(at)} ${clock.format(at)}`,
  };
}

function DateNavigator({ day, today, days, loading, onReload, defaultDay, partial }) {
  const picker = useRef(null);
  const go = value => {
    picker.current.open = false;
    if (!value && defaultDay) onReload();
    else location.hash = dayUrl(value);
  };
  useEffect(() => {
    const outside = event => {
      if (picker.current?.open && !picker.current.contains(event.target)) picker.current.open = false;
    };
    const close = event => {
      if (event.key === 'Escape' && picker.current?.open) {
        picker.current.open = false;
        picker.current.querySelector('summary').focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', close);
    };
  }, []);
  return html`<div class="chron-nav">
    <button class="ghost icon" disabled=${!day} aria-label=${t('Previous day', '前一天')} onClick=${() => go(moveDay(day, -1))}><${Icon} name="previous" /></button>
    <details class="chron-picker" ref=${picker}>
      <summary><${Icon} name="calendar" />${day || t('Choose a day', '选择日期')}${days.data?.some(entry => entry.day === day) ? html`<i></i>` : null}</summary>
      <div class="chron-dropdown">
        <label>${t('Jump to date', '跳转日期')}<input type="date" value=${day} onChange=${event => event.currentTarget.value && go(event.currentTarget.value)} /></label>
        <strong>${t('Days with stories', '有故事的日子')}</strong>
        ${!days.data ? html`<${Loading} state=${days} />` : days.data.length ? html`<div class="chron-days">
          ${days.data.map(entry => html`<button class="ghost" key=${entry.day} aria-current=${entry.day === day ? 'date' : undefined} onClick=${() => go(entry.day)}>
            <i></i>${entry.day}${partial && entry.day === day ? null : html`<span>${entryCount(entry.totalItems)}</span>`}
          </button>`)}
        </div>` : partial ? null : html`<p class="small muted">${t('No entries yet.', '还没有记录。')}</p>`}
      </div>
    </details>
    <button class="ghost icon" disabled=${!day} aria-label=${t('Next day', '后一天')} onClick=${() => go(moveDay(day, 1))}><${Icon} name="next" /></button>
    <button class="chron-today" disabled=${day ? day === today : defaultDay} onClick=${() => go('')}>${t('Today', '回到今天')}</button>
    <button class="ghost icon" disabled=${loading} title=${t('Refresh entries', '刷新记录')} aria-label=${t('Refresh entries', '刷新记录')} onClick=${onReload}><${Icon} name="refresh" /></button>
  </div>`;
}

/** A small glass garden in the resident's accent colour. */
function Terrarium() {
  return html`<svg class="chron-garden" viewBox="0 0 260 195" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
    <ellipse cx="130" cy="176" rx="112" ry="10" fill="currentColor" opacity=".09" stroke="none" />
    <path d="M52 165V96a78 78 0 0 1 156 0v69z" fill="var(--panel)" fill-opacity=".64" stroke-width="1.5" />
    <path d="M62 115V96a68 68 0 0 1 39-62M198 103v-7a68 68 0 0 0-20-48" opacity=".35" />
    <path d="M148 41a20 20 0 0 0 20 29 21 21 0 1 1-20-29Z" class="chron-moon" stroke="none" />
    <path d="M52 132q40-41 79-13t77-11v57H52Z" fill="var(--accent-art)" fill-opacity=".45" stroke="none" />
    <path d="M52 150q56 9 93-15t63-8v38H52Z" fill="var(--accent-art)" stroke="none" />
    <path d="M52 145q41-24 87 2t69 3v16H52Z" fill="currentColor" opacity=".78" stroke="none" />
    <g stroke-width="1.5">
      <path d="M101 151q3-37-11-66m9 33q3-17 14-23m-12 40q-5-12-24-16m81 19q6-27 23-39m-18 24q-3-11-12-17" />
      <path fill="var(--accent-art)" d="M92 90q-18-3-12-23 13 5 12 23ZM103 107q5-19 22-18-4 14-22 18ZM92 126q-17 2-23-16 18 1 23 16ZM171 110q1-15 15-18-1 12-15 18ZM161 117q-16-3-16-17 12 1 16 17Z" />
      <path d="M44 165h172v6q0 5-7 5H51q-7 0-7-5z" fill="var(--panel)" />
      <path d="M109 47v12m-6-6h12m58 22v8m-4-4h8m45 13v14m-7-7h14M33 64v10m-5-5h10m84 18v5m-2.5-2.5h5" />
    </g>
    <g fill="currentColor" stroke="none"><circle cx="38" cy="132" r="2"/><circle cx="79" cy="99" r="2"/><circle cx="186" cy="68" r="1.5"/><circle cx="236" cy="136" r="2"/><circle cx="140" cy="89" r="2"/></g>
  </svg>`;
}

function DayOverview({ state, clock }) {
  const report = state.data;
  const { day, timeZone, identityName, stats } = report.summary;
  const partial = report.partial === true;
  const activePursuits = partial ? [] : report.summary.activePursuits;
  const changed = activePursuits.filter(item => clock.day(item.updatedAt) === day).length;
  const figures = partial ? [] : [
    [t(stats.onlineReads === 1 ? 'Online activity' : 'Online activities', '线上探索'), stats.onlineReads],
    [t(stats.drawingsCreated === 1 ? 'Drawing' : 'Drawings', '画作'), stats.drawingsCreated],
    [t(stats.diaryEntries === 1 ? 'Diary entry' : 'Diary entries', '日记'), stats.diaryEntries],
    [t(stats.growthUpdates === 1 ? 'Growth update' : 'Growth updates', '自我成长'), stats.growthUpdates],
    [t(stats.socialConversations === 1 ? 'Chat' : 'Chats', '会话'), stats.socialConversations],
    [t(stats.repliesSent === 1 ? 'Reply sent' : 'Replies sent', '已发回复'), stats.repliesSent],
    ...(stats.restHoursEstimate ? [[t('Est. rest', '估计休息'), `${stats.restHoursEstimate} h`]] : []),
  ];
  return html`<section class="chron-hero">
    <div class="chron-cover">
      <div>
        <div class="eyebrow">${day === report.today ? t('Today at a glance', '今日速览') : t('Day at a glance', '当日速览')} · ${timeZone}</div>
        <h2>${t(`A day with ${identityName}`, `${identityName}的一天`)}</h2>
        <p>${dayLabel(day)}</p>
        ${partial ? state.error ? html`<div role="alert" class="row wrap small">
          ${t('Could not load the rest of the day.', '当天记录未能补全。')}
          <button class="tiny" onClick=${state.reload}>${t('Retry', '重试')}</button>
        </div>` : html`<div role="status" class="small muted">${t('Loading the rest of the day…', '正在补全当天记录…')}</div>`
        : html`<dl class="chron-stats">${figures.map(([name, value]) => html`<div key=${name}><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>`}
      </div>
      <${Terrarium} />
    </div>
    ${activePursuits.length ? html`<details class="chron-pursuits">
      <summary>
        <${Icon} name="bookmark" /><strong>${t('Ongoing pursuits', '跨天追求')}</strong>
        <progress max=${activePursuits.length} value=${changed} aria-label=${t('Pursuits updated that day', '当天有进展的追求')}></progress>
        <span>${t(`${changed} of ${activePursuits.length} updated`, `当天有进展 ${changed} / ${activePursuits.length}`)}</span>
      </summary>
      ${activePursuits.map(item => html`<div class="chron-pursuit">
        <strong>${item.title}</strong> <${Origin} item=${item} />
        <p>${item.progress || t('Earlier progress is unavailable.', '没有保留当时的进度。')}</p>
      </div>`)}
    </details>` : null}
  </section>`;
}

function Origin({ item }) {
  return item.fictional
    ? html`<${Badge} kind="warn">${t('Fictional Daily Life', '虚构日常')}<//>`
    : html`<span class="chron-origin">${t('Actual Experience', '真实经历')}</span>`;
}

function HourStrip({ items, clock }) {
  const hours = Array.from({ length: 24 }, () => []);
  items.forEach((item, index) => hours[Number(clock.time(item.at).slice(0, 2))].push(index));
  const peak = Math.max(...hours.map(list => list.length), 1);
  return html`<div class="chron-hours" role="group" aria-label=${t('Jump to the first entry of an hour', '跳到该小时的第一条记录')}>
    ${hours.map((list, i) => {
      const label = `${String(i).padStart(2, '0')}:00`;
      const text = `${label} · ${entryCount(list.length)}`;
      return html`<button key=${i} disabled=${!list.length} title=${text} aria-label=${text}
        onClick=${() => document.getElementById(`chron-entry-${list[0]}`)?.focus()}>
        <i style=${`height:${list.length ? 4 + Math.round(list.length / peak * 16) : 2}px`}></i>
        <span>${i % 4 === 0 ? label : ''}</span>
      </button>`;
    })}
  </div>`;
}

const planStatus = value => ({
  pending: t('Scheduled', '已安排'), queued: t('Due', '已到期'), done: t('Completed', '已完成'), cancelled: t('Cancelled', '已取消'),
})[value];
const socialSummary = item => [
  item.messages && t(`${item.messages} ${item.messages === 1 ? 'message' : 'messages'} received`, `收到 ${item.messages} 条消息`),
  item.notices && t(`${item.notices} ${item.notices === 1 ? 'notice' : 'notices'}`, `${item.notices} 条通知`),
  item.repliesSent && t(`${item.repliesSent} ${item.repliesSent === 1 ? 'reply' : 'replies'} sent`, `发出 ${item.repliesSent} 条回复`),
  item.otherActions && t(`Other interactions ${item.otherActions}`, `另有 ${item.otherActions} 次互动`),
  item.unconfirmed && t(`Unconfirmed outcomes ${item.unconfirmed}`, `${item.unconfirmed} 次结果未确认`),
  !item.repliesSent && !item.unconfirmed && !item.otherActions && t('No reply recorded', '没有回复记录'),
].filter(Boolean).join(' · ');

function RestEntry({ item, clock }) {
  const watch = item.watch;
  const period = item.startAt != null && item.endAt != null ? `${clock.moment(item.startAt)} – ${clock.moment(item.endAt)}` : '';
  if (item.phase === 'interval' || (item.phase === 'backlog' && item.messages == null)) {
    return html`<h3>${period || t('Rest period', '休息时段')}</h3>`;
  }
  if (item.phase === 'backlog') return html`<div>
    <h3>${t(`${item.observed ? 'Caught up on' : 'Waiting to read'} ${item.messages} ${item.messages === 1 ? 'message' : 'messages'} in ${item.conversations} ${item.conversations === 1 ? 'chat' : 'chats'}`,
      `${item.observed ? '补看了' : '待补看'} ${item.conversations} 个群的 ${item.messages} 条消息`)}</h3>
    <p>${[period, item.notices && t(`Notices ${item.notices}`, `另有 ${item.notices} 条通知`)].filter(Boolean).join(' · ')}</p>
  </div>`;
  return html`<div>
    <h3>${item.title}</h3>
    <p>${planStatus(item.status)} · ${period || t(`Wake planned for ${clock.moment(item.dueAt)}`, `计划在 ${clock.moment(item.dueAt)} 醒来`)}</p>
    ${watch ? html`<details class="chron-more">
      <summary>${t('Conditional wake rules', '条件唤醒规则')}</summary>
      ${[['people', t('People', '留意的人')], ['conversations', t('Conversations', '会话')], ['keywords', t('Keywords', '关键词')]].map(([key, label]) =>
        watch[key]?.length ? html`<p key=${key}><strong>${label}</strong> · ${watch[key].join(' / ')}</p>` : null)}
    </details>` : null}
  </div>`;
}

function GrowthEntry({ item, onInspect, clock }) {
  const changes = { created: t('New', '新增'), revised: t('Revised', '修订'), retired: t('Retired', '停用'), restored: t('Restored', '恢复') };
  return html`<div>
    <h3>${item.title} <span class="small muted">${changes[item.change]}</span></h3>
    ${item.previous ? html`<div class="chron-before">${t('Before', '原先')} · ${item.previous}</div>` : null}
    <p class="chron-prose">${item.previous ? t('Revised to · ', '改为 · ') : ''}${item.content}</p>
    ${item.sourcePreviews.length ? html`<details class="chron-more">
      <summary>${t('External evidence', '外部证据')} · ${item.sourcePreviews.length}</summary>
      ${item.sourcePreviews.map(source => html`<blockquote key=${source.id}>
        <div class="muted small">${[clock.moment(source.at), source.conversationName, source.actorName || sourceKindLabel(source.kind)].filter(Boolean).join(' · ')}</div>
        ${source.text}
      </blockquote>`)}
    </details>` : null}
    <button type="button" class="link small" onClick=${() => onInspect(item.memoryId)}>${t('Trace sources', '溯源详情')}</button>
  </div>`;
}

function EntryBody({ instanceMeta, item, onInspect, onPreviewDrawing, clock }) {
  switch (item.kind) {
    case 'rest': return html`<${RestEntry} item=${item} clock=${clock} />`;
    case 'life_wake': return html`<div>
      <h3>${item.freeTime ? t('A little free time', '一段空闲时光') : item.opening ? t('Their own days begin', '开始过自己的日子') : item.title}</h3>
      ${item.activity ? html`<p>${t('Activity', '当时的活动')} · ${item.activity}</p>` : null}
    </div>`;
    case 'online': {
      const op = { read: t('Read', '读取'), reading: t('Reading', '阅读'), write: t('Write', '写入'), delete: t('Delete', '删除'),
        discovery: t('Discovery', '发现'), search: t('Search', '搜索'), share: t('Share', '分享'), ready: t('Creation', '创作'), send: t('Send', '发送') }[item.operation] ?? item.operation;
      return html`<div>
        <h3>${item.title === item.operation ? op : item.title}</h3>
        <div class="row wrap small">
          <${Badge} kind="info">${instanceLabel(item.platform, instanceMeta)}<//><span>${op}</span>
          ${item.outcome ? html`<${Badge} kind="warn">${item.outcome === 'failed' ? t('Failed', '未成功') : t('Unconfirmed', '结果未确认')}<//>` : null}
          ${item.url ? html`<button type="button" class="link" onClick=${() => openExternalUrl(item.url)}>${t('Open source ↗', '打开来源 ↗')}</button>` : null}
        </div>
      </div>`;
    }
    case 'drawing': return html`<figure class="chron-art">
      ${item.available ? html`<button type="button" class="chron-art-preview" onClick=${() => onPreviewDrawing(item)} aria-label=${t('Enlarge image', '放大查看图片')}>
        <img loading="lazy" decoding="async" src=${item.thumbnailUrl} alt=${item.description || item.title || t('Drawing', '画作')} />
      </button>` : html`<span class="muted">${t('Original file unavailable', '原图暂不可用')}</span>`}
      <figcaption>
        <h3>${item.title || t('Untitled work', '未命名作品')}</h3>
        ${item.description ? html`<p>${item.description}</p>` : null}
        <div class="row wrap">${item.tags.map(tag => html`<${Badge} key=${tag}>${tag}<//>`)}</div>
      </figcaption>
    </figure>`;
    case 'pursuit': return html`<div>
      <h3>${item.title} <span class="small muted">${{ started: t('Started', '开始'), updated: t('Updated', '推进'), finished: t('Finished', '已完成'), dropped: t('Set aside', '已放下') }[item.change]}</span></h3>
      ${item.progress ? html`<p class="chron-prose">${item.progress}</p>` : null}
    </div>`;
    case 'social': return html`<div><h3>${item.title}</h3><p>${socialSummary(item)}</p></div>`;
    case 'diary': return html`<div><h3>${item.title}</h3><p class="chron-prose">${item.content}</p>
      ${!item.fictional && html`<${ShareCard} diaryId=${item.memoryId} />`}</div>`;
    case 'growth': return html`<${GrowthEntry} item=${item} onInspect=${onInspect} clock=${clock} />`;
  }
}

function Timeline({ instanceMeta, items, clock, target }) {
  const [inspect, setInspect] = useState(null);
  const [previewDrawing, setPreviewDrawing] = useState(null);
  const labels = { rest: t('Rest', '休息'), life_wake: t('Life wake', '生活唤醒'), online: t('Online activity', '线上探索'),
    drawing: t('Gallery', '画廊创作'), pursuit: t('Pursuit', '跨天追求'), social: t('Social', '社交互动'), diary: t('Diary', '日记') };
  return html`<ol class="chron-timeline">
    ${items.map((item, index) => html`<li class=${`chron-entry chron-${item.kind}${item.fictional ? ' is-fiction' : ''}`}
      id=${`chron-entry-${index}`} key=${item.id} tabIndex="-1">
      <time dateTime=${new Date(item.at).toISOString()}>${clock.time(item.at)}
        ${item.kind === 'social' && clock.time(item.endAt) !== clock.time(item.at) ? html`<span>${clock.time(item.endAt)}</span>` : null}
      </time>
      <span class="chron-marker"><${Icon} name=${icon[item.kind]} /></span>
      <article>
        <header><strong>${item.kind === 'growth' ? memoryKindLabel(item.memoryKind) : labels[item.kind]}</strong><${Origin} item=${item} /></header>
        <${EntryBody} instanceMeta=${instanceMeta} item=${item} onInspect=${setInspect} onPreviewDrawing=${setPreviewDrawing} clock=${clock} />
        ${item === target && html`<a class="small" href=${`#/memories/habits/${encodeURIComponent(item.memoryId)}`}>${t('Back to habits & practices', '返回习惯与惯例')} →</a>`}
      </article>
    </li>`)}
  </ol>
  ${previewDrawing ? html`<${Modal} title=${previewDrawing.title || t('Drawing', '画作')} wide class="feed-lightbox" onClose=${() => setPreviewDrawing(null)} footer=${html`<a class="button ghost" href=${`/api/gallery/${encodeURIComponent(previewDrawing.id)}/image?download=true`} download>${t('Download original', '下载原图')}</a>`}><img src=${`/api/gallery/${encodeURIComponent(previewDrawing.id)}/image`} alt=${previewDrawing.description || previewDrawing.title || t('Drawing', '画作')} /><//>` : null}
  ${inspect ? html`<${MemoryDetailModal} id=${inspect} onClose=${() => setInspect(null)} onSelectMemory=${setInspect} />` : null}`;
}

function ExportModal({ report, includeFiction, onClose }) {
  const [format, setFormat] = useState('html');
  const [includeImages, setIncludeImages] = useState(false);
  const [includeSocial, setIncludeSocial] = useState(true);
  const { day, stats } = report.summary;
  const hasSocial = stats.socialConversations > 0 || report.items.some(item => item.phase === 'backlog' && item.messages != null);
  const params = new URLSearchParams({ day, format, anonymize: 'true', includeFiction: String(includeFiction),
    includeSocial: String(includeSocial), includeImages: String(format === 'html' && includeImages) });
  return html`<${Modal} title=${t('Export anonymized journal', '导出脱敏手账')} onClose=${onClose} footer=${html`
    <button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button>
    <a class="button primary" href=${`/api/chronicle/export?${params}`} download onClick=${() => setTimeout(onClose, 0)}>
      <${Icon} name="download" />${format === 'html' ? t('Download HTML', '下载 HTML') : t('Download Markdown', '下载 Markdown')}
    </a>`}>
    <div class="chron-export">
      <p>${day} · ${includeFiction ? t('Full day, including fictional daily life', '导出全天，包含虚构日常') : t('Full day, actual experiences only', '导出全天，仅含真实经历')}</p>
      <fieldset>
        <legend>${t('File format', '文件格式')}</legend>
        ${[['html', 'HTML', t('A standalone page with light and dark themes.', '独立网页，自适应浅色和暗色。')],
          ['markdown', 'Markdown', t('Plain text for a blog or notebook.', '适合粘贴到博客或笔记应用。')]].map(([key, label, hint]) => html`
          <label key=${key}><input name="chron-format" type="radio" value=${key} checked=${format === key} onChange=${() => setFormat(key)} />
            <span><strong>${label}</strong><small>${hint}</small></span>
          </label>`)}
      </fieldset>
      ${hasSocial ? html`<${Toggle} value=${includeSocial} onChange=${setIncludeSocial} label=${t('Include anonymized conversation counts', '包含脱敏的社交统计')} />` : null}
      ${format === 'html' && stats.drawingsCreated ? html`<${Toggle} value=${includeImages} onChange=${setIncludeImages} label=${t('Embed artwork previews (≤ 4 MB)', '内嵌画作缩略图（≤ 4 MB）')} />` : null}
      <div class="note"><${Icon} name="shield" /> ${t(
        'IDs and raw chat logs are omitted; check names and images before sharing.',
        '已隐去账号与聊天原文；分享前请留意正文人名和图片细节。')}</div>
    </div>
  <//>`;
}

// The live snapshot can precede a poll. Counters are monotonic within one
// database, but restoring an older snapshot can put both back at zero.
export function useForgetRevision(overview, live) {
  const last = useRef({ dbId: null, forgetSeq: 0, polledTrace: 0, trace: 0, revision: 0 });
  const stale = useRef(null);
  const previous = last.current;
  const incoming = overview?.forgetRevision;
  const dbId = incoming?.dbId || previous.dbId;
  const replaced = previous.dbId && dbId !== previous.dbId;
  const forgetSeq = Math.max(replaced ? 0 : previous.forgetSeq, incoming?.forgetSeq ?? 0);
  const polledTrace = Math.max(replaced ? 0 : previous.polledTrace, incoming?.lastForgetTraceId ?? 0);
  if (replaced) {
    // Retained live items can outlast a restore. Ignore those objects only,
    // since the next connected snapshot can legitimately reuse trace IDs.
    stale.current = new WeakSet(live?.items ?? []);
    last.current = { dbId, forgetSeq, polledTrace, trace: polledTrace, revision: previous.revision + 1 };
    return last.current.revision;
  }
  let trace = Math.max(previous.trace, polledTrace);
  for (const item of live?.items ?? []) {
    if (item.type !== 'system' || item.title !== 'memory_forgotten' || stale.current?.has(item)) continue;
    const id = /^trace:(\d+)$/.exec(item.id);
    if (id) trace = Math.max(trace, Number(id[1]));
  }
  // A poll confirming a live trace is not another forget. A sequence advance
  // without a new trace still matters when the trace has already been pruned.
  const baseline = dbId && !previous.dbId;
  const changed = !baseline && (trace > previous.trace || (forgetSeq > previous.forgetSeq && polledTrace === previous.polledTrace));
  last.current = { dbId, forgetSeq, polledTrace, trace, revision: previous.revision + (changed ? 1 : 0) };
  return last.current.revision;
}

// A poll can invalidate the current snapshot before SSE replaces it. Do not
// project retained objects again, even if the next database reuses their IDs.
export function useCurrentLive(overview, snapshot) {
  const revision = useForgetRevision(overview, snapshot);
  const previous = useRef({ revision });
  const items = useMemo(() => new WeakSet(snapshot?.items ?? []), [snapshot?.items]);
  const stale = useRef(new WeakSet());
  if (revision !== previous.current.revision) {
    for (const item of snapshot?.items ?? []) {
      if (previous.current.items?.has(item)) stale.current.add(item);
    }
  }
  previous.current = { revision, items };
  const live = useMemo(() => snapshot?.items ? {
    ...snapshot, items: snapshot.items.filter(item => !stale.current.has(item)),
  } : snapshot, [snapshot, revision]);
  return { revision, live };
}

export function ChroniclePage({ sections, subtab, detail, live, overview }) {
  const revision = useForgetRevision(overview, live);
  const [includeFiction, setIncludeFiction] = useState(true);
  const [filter, setFilter] = useState(detail ? 'writing' : 'all');
  const [newest, setNewest] = useState(false);
  // Discard both reads and the inspectors immediately, retaining only view preferences.
  return html`<${PageTitle}>${t('Life chronicle', '生活记录')}<//>
    ${sections}
    <${ChronicleView} instanceMeta=${overview?.instanceMeta} key=${revision} ...${{ subtab, detail, includeFiction, setIncludeFiction, filter, setFilter, newest, setNewest }} />`;
}

// The first callback runs before paint. Give the committed view a frame before
// starting another potentially blocking read on the same management service.
function afterPaint(run) {
  if (!window.requestAnimationFrame) { run(); return; }
  let frame = window.requestAnimationFrame(() => { frame = window.requestAnimationFrame(run); });
  return () => window.cancelAnimationFrame(frame);
}

// Earlier entries and the hour strip can appear above a reader who has
// scrolled or expanded a card, even on a preview too short to scroll.
function readingPosition() {
  const focused = document.activeElement?.closest('.chron-entry');
  const element = focused ?? (window.scrollY > 0 &&
    [...document.querySelectorAll('.chron-entry')].find(entry => entry.getBoundingClientRect().bottom > 0));
  if (!element) return;
  const { top, bottom } = element.getBoundingClientRect();
  if (top < window.innerHeight && bottom > 0) return { element, top };
}

function useReport(subtab, includeFiction, refresh) {
  const query = useMemo(() => {
    const params = new URLSearchParams({ includeFiction: String(includeFiction), includeSocial: 'true' });
    if (subtab) params.set('day', subtab);
    return params;
  }, [subtab, includeFiction, refresh]);
  const [result, setResult] = useState({});
  const state = result.query === query ? result : { loading: true };
  const preview = state.data?.partial === true ? state.data : null;
  const anchor = useRef(null);
  useLayoutEffect(() => {
    if (!state.loading) {
      const saved = anchor.current;
      if (saved?.element.isConnected) window.scrollBy(0, saved.element.getBoundingClientRect().top - saved.top);
      anchor.current = null;
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      const params = new URLSearchParams(query);
      // Pin a server-selected "today" even if midnight falls between reads.
      if (preview) params.set('day', preview.summary.day);
      else params.set('preview', 'true');
      try {
        const data = await api(`/api/chronicle?${params}`, { signal });
        if (signal.aborted) return;
        if ((params.has('day') && data.summary.day !== params.get('day')) || (preview && data.partial === true)) {
          throw new Error(t('Could not confirm the selected day.', '无法确认所选日期的记录。'));
        }
        if (preview) anchor.current = readingPosition();
        // Replace with the authoritative timeline. Its stable item keys keep
        // expanded entries mounted without retaining any omitted preview items.
        setResult({ query, data, loading: data.partial === true });
      } catch (error) {
        if (!signal.aborted) setResult({ query, data: preview, error, loading: false });
      }
    };
    const cancel = preview ? afterPaint(read) : undefined;
    if (!preview) read();
    return () => { cancel?.(); controller.abort(); };
  }, [query, preview, state.loading]);
  return { ...state, reload: () => setResult({ query, data: preview, loading: true }) };
}

// Mounted only when the operator picks a day on Now. Use the same preview
// and complete report as the archive, without requesting its date index.
export function DayEntries({ day, instanceMeta }) {
  const state = useReport(day, true);
  const report = state.data;
  if (!report) return html`<${Loading} state=${state} />`;
  const items = report.items.filter(item => !report.partial || item.kind !== 'rest').reverse();
  return html`<div class="chronicle now-day">
    <div class="row between wrap">
      <span class="small muted">${dayLabel(day)}</span>
      <button type="button" class="ghost icon" aria-label=${t('Refresh entries', '刷新记录')}
        disabled=${state.loading} onClick=${state.reload}><${Icon} name="refresh" /></button>
    </div>
    ${report.partial && (state.error ? html`<${Loading} state=${state} />`
      : html`<p role="status">${t('Loading the rest of the day…', '正在补全当天记录…')}</p>`)}
    ${items.length ? html`<${Timeline} instanceMeta=${instanceMeta} items=${items.slice(0, 6)}
      clock=${calendar(report.summary.timeZone, day)} />`
      : !report.partial && html`<p class="muted">${t('No entries for this day.', '这天还没有记录。')}</p>`}
    ${items.length > 6 && html`<a href=${dayUrl(day)}>${t('View the full day', '查看当天全部记录')} →</a>`}
  </div>`;
}

// A change of day or filter postpones a queued index read, but can reuse
// one already in flight. Only an explicit refresh or invalidation replaces it.
function useDays(refresh, waiting) {
  const [result, setResult] = useState({});
  const days = result.refresh === refresh ? result : null;
  useLayoutEffect(() => {
    if (waiting || days) return;
    return afterPaint(() => setResult({ refresh, loading: true }));
  }, [waiting, days, refresh]);
  useLayoutEffect(() => {
    if (!days?.loading) return;
    const controller = new AbortController();
    const { signal } = controller;
    api('/api/chronicle/days?limit=60', { signal }).then(data => {
      if (!signal.aborted) setResult({ refresh, data, loading: false });
    }, error => {
      if (!signal.aborted) setResult({ refresh, error, loading: false });
    });
    return () => controller.abort();
  }, [days, refresh]);
  return { ...days, reload: () => setResult({}) };
}

function ChronicleView({ instanceMeta, subtab, detail, includeFiction, setIncludeFiction, filter, setFilter, newest, setNewest }) {
  const [exporting, setExporting] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  const state = useReport(subtab, includeFiction, revision);
  const days = useDays(revision, state.loading);
  useLayoutEffect(() => {
    setExporting(false);
  }, [subtab, includeFiction, revision]);
  useLayoutEffect(() => {
    const visible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, []);
  const report = state.data;
  const partial = report?.partial === true;
  const day = report?.summary.day ?? (/^\d{4}-\d{2}-\d{2}$/.test(subtab) && Number.isFinite(Date.parse(subtab)) ? subtab : '');
  const clock = useMemo(() => report ? calendar(report.summary.timeZone, day) : null, [day, report?.summary.timeZone]);
  const items = report?.items.filter(item => !(partial && item.kind === 'rest') && (filter === 'all' || category(item.kind) === filter)) ?? [];
  if (newest) items.reverse();
  // Link to the write itself, not a later retirement or restoration of the same memory.
  const target = detail && items.find(item => item.kind === 'growth' && item.memoryKind !== 'impression' && encodeURIComponent(item.id) === detail);
  const focused = useRef(null);
  useLayoutEffect(() => {
    if (!detail) focused.current = null;
    if (target && focused.current !== detail) {
      focused.current = detail;
      document.getElementById(`chron-entry-${items.indexOf(target)}`)?.focus();
    }
  }, [detail, target]);
  return html`<div class="chronicle">
    <div class="chron-toolbar">
      <${DateNavigator} day=${day} today=${report?.today} days=${days} loading=${state.loading} onReload=${refresh}
        defaultDay=${!subtab} partial=${partial} />
      <${Recap} timeZone=${report?.summary.timeZone} />
      <button class="primary" disabled=${!report || partial} onClick=${() => setExporting(true)}>
        <${Icon} name="download" />${t('Export anonymized journal', '导出脱敏手账')}
      </button>
    </div>
    ${!report ? html`<${Loading} state=${state} />` : html`
      <${DayOverview} state=${state} clock=${clock} />
      <div class="chron-filters">
        <div role="group" aria-label=${t('Filter entries', '筛选记录')}>
          ${categories().map(([id, label]) => html`<button key=${id} aria-pressed=${filter === id} onClick=${() => setFilter(id)}>${label}</button>`)}
        </div>
        <${Toggle} label=${t('Include fictional daily life', '包含虚构日常')} value=${includeFiction} onChange=${setIncludeFiction} />
      </div>
      ${items.length ? html`
        <div class="chron-section">
          <h2>${t('The day in hours', '一天的故事')} ${partial ? null : html`<span>${entryCount(items.length)}</span>`}</h2>
          <button class="tiny ghost" onClick=${() => setNewest(value => !value)}>${newest ? t('↓ Newest first', '↓ 从晚到早') : t('↑ Oldest first', '↑ 从早到晚')}</button>
        </div>
        ${partial ? null : html`<${HourStrip} items=${items} clock=${clock} />`}
        <${Timeline} instanceMeta=${instanceMeta} items=${items} clock=${clock} target=${target} />
      ` : partial ? null : report.items.length || !includeFiction ? html`
        <${EmptyState} icon=${html`<${Icon} name="search" />`} title=${t('No entries match these filters', '当前筛选下没有记录')}
          action=${html`<button onClick=${() => { setFilter('all'); setIncludeFiction(true); }}>${t('Show everything', '查看全部')}</button>`} />
      ` : html`<${EmptyState} icon=${html`<${Icon} name="moon" />`}
        title=${t('A quiet day', '安静的一天')}
        description=${report.lifeEnabled ? t('No entries for this date. Choose a day with a dot to revisit its story.', '这天还没有记录。可以从日期菜单里选一个带圆点的日子。')
          : t('Autonomous life is off. You can turn it on in Overview or start a local chat.', '自主生活已关闭。可以在总览开启「自主生活」，也可以去本地对话聊几句。')}
        action=${!report.lifeEnabled ? html`<a class="button" href="#/overview">${t('Go to Overview', '前往总览')}</a>` : null} />`}
      ${exporting && !partial ? html`<${ExportModal} report=${report} includeFiction=${includeFiction} onClose=${() => setExporting(false)} />` : null}
    `}
  </div>`;
}

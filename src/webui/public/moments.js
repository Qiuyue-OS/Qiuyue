import { useId } from 'preact/hooks';
import { Card, html, t, time, useRef, useState } from './lib.js';
import { Icon } from './icons.js';
import { TechnicalDetails } from './technical-details.js';
import { nonempty, ReadNotice, useProjection, validTime } from './projection.js';

export const momentCategories = () => ({
  all: [t('All', '全部'), 'pulse'],
  read: [t('Reading', '阅读'), 'memory'],
  create: [t('Creation', '创作'), 'gallery'],
  diary: [t('Diary', '日记'), 'diary'],
  rest: [t('Rest', '休息'), 'moon'],
});

function MomentRows({ group, items, compact }) {
  let lastDay;
  const labels = momentCategories();
  return html`<ol class="moment-feed">${items.map(item => {
    const [label, icon] = labels[item.category];
    const day = new Date(item.at).toLocaleDateString(t('en-US', 'zh-CN'), { month: 'long', day: 'numeric', year: 'numeric' });
    const separate = !compact && day !== lastDay;
    lastDay = day;
    const thumbnail = item.media?.available === true && item.media.thumbnailUrl;
    const plan = item.provenance.triggerKinds?.includes('rest_plan');
    const title = plan ? t('Planned rest', '休息安排') : item.title?.startsWith('app:') ? label : item.title || label;
    const summary = html`<span class="moment-summary">
      <span class="moment-icon"><${Icon} name=${icon} /></span>
      <span class="moment-copy"><strong>${title}</strong>
        ${!plan && item.summary && item.summary !== title ? html`<span>${item.summary}</span>` : null}
      </span>
      ${typeof thumbnail === 'string' && /^\/api\/gallery\/drawing(?:%3A|:)[a-f0-9-]+\/image\?thumbnail=true$/i.test(thumbnail)
        ? html`<img src=${thumbnail} loading="lazy" alt="" />` : null}
      <time title=${time(item.at)} dateTime=${new Date(item.at).toISOString()}>${time(item.at, false)}</time>
    </span>`;
    return html`<li key=${item.id} class="moment">
      ${separate ? html`<div class="feed-day"><span>${day}</span><span></span></div>` : null}
      <${TechnicalDetails} summary=${summary} group=${group}
        fields=${[[t('Record ID', '记录编号'), item.detail?.recordId || item.id]]}>
        <div class="small muted">${label} · ${time(item.at)}</div>
        ${item.detail?.text && item.detail.text !== item.summary ? html`<p>${plan ? t('Plan · ', '计划 · ') : ''}${item.detail.text}</p>` : null}
      <//>
    </li>`;
  })}</ol>`;
}

export function useMoments(overview, category, compact) {
  const [generation, reset] = useState(0);
  const retried = useRef(false);
  return useProjection({
    path: `/api/life-feed?category=${category}&limit=${compact ? 4 : 30}`,
    overview, generation,
    validate: data => data.items.every(item => item?.provenance?.verified === true && nonempty(item.id)
      && validTime(item.at) && item.category !== 'all' && Object.hasOwn(momentCategories(), item.category)
      && (category === 'all' || item.category === category)),
    onInvalid: status => {
      if (status === 409 && !retried.current) { retried.current = true; reset(n => n + 1); }
    },
    onChange: () => { retried.current = false; },
  });
}

function MomentList({ overview, category, compact }) {
  const group = useId();
  const { page, error, loading, reload, more } = useMoments(overview, category, compact);
  if (!page) return html`<${ReadNotice} error=${error} retry=${reload} />`;
  if (!page.items.length) return html`<p class="read-notice muted">${t('No autonomous activity here yet.', '暂无自主生活动态。')}</p>`;
  return html`<${MomentRows} key=${page.revision} group=${group} compact=${compact} items=${page.items} />
    ${!compact && page.hasMore ? html`<button class="ghost" type="button" disabled=${loading} onClick=${more}>
      ${t('Earlier activity', '更早的动态')}</button>` : null}`;
}

export function Moments({ overview, stale, compact = false, onExpand }) {
  const [category, setCategory] = useState('all');
  const heading = compact ? t('Recent moments', '最近发生') : t('All activity', '全部动态');
  return html`<${Card} class="activity-feed autonomous-feed"
    title=${html`<span class="feed-heading"><${Icon} name="pulse" />${heading}<small>${t('Autonomous life', '自主生活')}</small></span>`}
    actions=${onExpand && html`<button class="feed-all" type="button" onClick=${onExpand}>${t('All activity', '全部动态')} <${Icon} name="next" /></button>`}>
    ${!compact && html`<div class="feed-filters" role="group" aria-label=${t('Filter activity', '筛选动态')}>
      ${Object.entries(momentCategories()).map(([id, [label]]) => html`<button key=${id} class=${category === id ? 'active' : ''}
        type="button" aria-pressed=${category === id} onClick=${() => setCategory(id)}>${label}</button>`)}
    </div>`}
    ${stale || !overview.config.valid ? html`<${ReadNotice} error=${{}} />`
      : html`<${MomentList} key=${JSON.stringify([overview.config.hash, overview.forgetRevision?.dbId, category])}
          overview=${overview} compact=${compact} category=${category} />`}
  <//>`;
}

import { Badge, html, t, useEffect, useRef, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { momentCategories, useMoments } from '../moments.js';
import { ReadNotice } from '../projection.js';
import { runtimeState } from '../runtime-state.js';
import { buildLocalChatInstance } from './apps.js';
import { useForgetRevision } from './chronicle.js';
import { ConversationsPage } from './conversations.js';
import { DrawingDetails } from './gallery.js';

function Link({ to, children }) {
  return html`<a class="now-link" href=${to}>${children}<${Icon} name="next" /></a>`;
}

// Only the timestamp of the most recent visible event is kept. A background
// poll or an inactive tab must not advance the marker.
function useLastSeen(dbId, at) {
  const key = dbId && 'qiuyue.now.seen.' + dbId;
  const [previous] = useState(() => {
    try { return key ? Number(localStorage.getItem(key)) : 0; }
    catch { return 0; }
  });
  const first = useRef(null);
  useEffect(() => {
    const node = first.current;
    if (!node || !key || !at || !globalThis.IntersectionObserver) return;
    let visible = false;
    const mark = () => {
      if (visible && !document.hidden) {
        try {
          if (!(Number(localStorage.getItem(key)) >= at)) localStorage.setItem(key, String(at));
        } catch { /* Optional marker. */ }
      }
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; mark(); });
    observer.observe(node);
    document.addEventListener('visibilitychange', mark);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', mark); };
  }, [key, at]);
  return { first, previous };
}

function Activity({ overview, shared, starter }) {
  const { page, error, reload } = useMoments(overview, 'all', true);
  const [drawing, selectDrawing] = useState();
  const items = page?.items ?? [];
  const { first, previous } = useLastSeen(overview.forgetRevision?.dbId, items[0]?.at);
  if (!page) return html`<${ReadNotice} error=${error} retry=${reload} />`;
  const options = { timeZone: overview.timeZone };
  const day = at => new Date(at).toLocaleDateString('sv-SE', options);
  const today = day(Date.now());
  const date = at => new Date(at).toLocaleDateString(t('en-US', 'zh-CN'), {
    ...options, weekday: 'short', month: 'long', day: 'numeric',
    year: day(at).slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric',
  });
  const clock = at => new Date(at).toLocaleTimeString(t('en-GB', 'zh-CN'), {
    ...options, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const categories = momentCategories();
  return html`
    ${(!items.length || day(items[0].at) !== today) && html`<p class="now-quiet">
      <${Icon} name="moon" />${t('No new activity today.', '今天还没有新动态。')}</p>`}
    <ol class="now-timeline">
      ${items.map((item, index) => {
        const newer = items[index - 1];
        const [label, icon] = categories[item.category];
        const plan = item.provenance.triggerKinds?.includes('rest_plan');
        const title = plan ? t('Planned rest', '休息安排') : item.title?.startsWith('app:') ? label : item.title || label;
        const copy = plan ? '' : item.detail?.text || item.summary;
        const image = item.category === 'create' && item.media?.available === true
          && /^drawing:[a-f0-9-]+$/i.test(item.id) && item.media.thumbnailUrl === '/api/gallery/' + encodeURIComponent(item.id) + '/image?thumbnail=true';
        const canDiscuss = image && shared.split(' ').includes(item.media.thumbnailUrl);
        const startsDay = !newer || day(newer.at) !== day(item.at);
        return html`<li key=${item.id}>
          ${previous > 0 && newer?.at > previous && item.at <= previous &&
            html`<div class="now-marker">${t('Last seen here', '上次看到这里')}</div>`}
          ${startsDay && html`<div class="now-date">${date(item.at)}</div>`}
          <div class="now-entry" data-kind=${item.category}>
            <time dateTime=${new Date(item.at).toISOString()}>${clock(item.at)}</time>
            <span class="now-symbol"><${Icon} name=${icon} /></span>
            <div>
              <a ref=${index === 0 ? first : null} class="now-title" href=${'#/chronicle/' + day(item.at)}>
                ${label !== title && html`<span>${label} · </span>`}<bdi>${title}</bdi></a>
              ${copy && copy !== title && html`<p dir="auto">${copy}</p>`}
              ${image && html`<button class="now-art ghost" type="button" onClick=${() => selectDrawing(item.id)}>
                <img src=${item.media.thumbnailUrl} alt=${title} loading="lazy" /></button>
                <div class="row wrap">
                  <button class="link small" onClick=${() => selectDrawing(item.id)}>${t('Work details', '看创作过程')}</button>
                  ${canDiscuss && html`<button class="link small" onClick=${() => starter.current?.(title)}>
                    <${Icon} name="reply" />${t('Talk about this drawing', '聊聊这张画')}</button>`}
                </div>`}
            </div>
          </div>
        </li>`;
      })}
    </ol>
    ${drawing && html`<${DrawingDetails} key=${drawing} id=${drawing} instanceMeta=${overview.instanceMeta}
      onClose=${() => selectDrawing(null)} onSelect=${selectDrawing} preview />`}`;
}

function Pursuits({ status }) {
  const pursuits = status?.pursuits ?? [];
  if (!pursuits.length) return null;
  return html`<section class="now-pursuits">
    <header><h2>${t('In progress', '还在做的事')}</h2><${Link} to="#/chronicle">${t('See progress', '看进展')}<//></header>
    ${pursuits.slice(0, 3).map(item => html`<div key=${item.id} class="now-project">
      <${Icon} name="bookmark" /><div><strong dir="auto">${item.title}</strong>
        ${item.fictional && html` <${Badge} kind="warn">${t('Fiction', '虚构')}<//>`}
        <p dir="auto">${item.progress}</p></div>
    </div>`)}
  </section>`;
}

export function NowPage(props) {
  const { overview, live, accessLost, stale } = props;
  const revision = useForgetRevision(overview, live);
  const [shared, setShared] = useState('');
  const starter = useRef(null);
  const state = runtimeState(overview, live, stale);
  const scope = JSON.stringify([overview.config.hash, overview.forgetRevision?.dbId, revision]);
  const local = buildLocalChatInstance(overview.onboarding);
  if (accessLost || !overview.config.valid) return html`<${ReadNotice} error=${{ status: accessLost ? 403 : 0 }} />
    <a href="#/overview">${t('Open management', '打开管理')}</a>`;
  return html`<div class="now-page">
    <section class="now-activity">
      <header><h1 tabindex="-1">${t('Recent activity', '最近动态')}</h1><${Link} to="#/chronicle">${t('All records', '全部记录')}<//></header>
      ${stale ? html`<${ReadNotice} error=${{}} />`
        : html`<${Activity} key=${scope} overview=${overview} shared=${shared} starter=${starter} />`}
    </section>
    <div class="now-side">
      <section>
        <header><h2>${t('Recent chat', '最近对话')}</h2>
          <${Link} to="#/conversations">${t('All conversations', '全部会话')}<//></header>
        ${state.paused && state.ready && html`<p class="muted small">${t('Messages are saved until thinking resumes.', '暂停期间仍可留言，恢复运行后再处理。')}</p>`}
        ${!state.ready && !stale && html`<a class="now-service" href="#/overview">${state.label} · ${t('Check status', '查看运行状态')}</a>`}
        ${local ? html`<${ConversationsPage} ...${props} preview discussion=${{ starter, setShared }} />`
          : html`<a class="now-service" href="#/apps">${t('Set up Local Chat', '设置本地对话')}</a>`}
      </section>
      ${!stale && html`<${Pursuits} status=${overview.status} />`}
    </div>
  </div>`;
}

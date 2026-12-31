import { Badge, html, PageTitle, t, Tabs, useEffect, useMemo, useRef, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { Moments, momentCategories, useMoments } from '../moments.js';
import { ReadNotice } from '../projection.js';
import { runtimeState } from '../runtime-state.js';
import { buildLocalChatInstance } from './apps.js';
import { calendar, DayEntries, moveDay, useCurrentLive } from './chronicle.js';
import { wakeLabel } from '../feed-model.js';
import { useSection } from '../navigation.js';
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

function Activity({ overview, shared, starter, clock, today }) {
  const { page, error, reload } = useMoments(overview, 'all', true);
  const [drawing, selectDrawing] = useState();
  const items = page?.items ?? [];
  const { first, previous } = useLastSeen(overview.forgetRevision?.dbId, items[0]?.at);
  if (!page) return html`<${ReadNotice} error=${error} retry=${reload} />`;
  const date = at => new Date(at).toLocaleDateString(t('en-US', 'zh-CN'), {
    timeZone: overview.timeZone, weekday: 'short', month: 'long', day: 'numeric',
    year: clock.day(at).slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric',
  });
  const categories = momentCategories();
  return html`
    ${(!items.length || clock.day(items[0].at) !== today) && html`<p class="now-quiet">
      <${Icon} name="moon" />${t('No autonomous activity today.', '今天还没有自主动态。')}</p>`}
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
        const startsDay = !newer || clock.day(newer.at) !== clock.day(item.at);
        return html`<li key=${item.id}>
          ${previous > 0 && newer?.at > previous && item.at <= previous &&
            html`<div class="now-marker">${t('Last seen here', '上次看到这里')}</div>`}
          ${startsDay && html`<div class="now-date">${date(item.at)}</div>`}
          <div class="now-entry" data-kind=${item.category}>
            <time dateTime=${new Date(item.at).toISOString()}>${clock.time(item.at)}</time>
            <span class="now-symbol"><${Icon} name=${icon} /></span>
            <div>
              <a ref=${index === 0 ? first : null} class="now-title" href=${'#/chronicle/' + clock.day(item.at)}>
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

function More({ count, expanded, toggle }) {
  if (count <= 0) return null;
  return html`<button type="button" class="link small now-more" aria-expanded=${expanded} onClick=${toggle}>
    ${expanded ? t('Show less', '收起') : t(`Show ${count} more`, `展开其余 ${count} 项`)}
  </button>`;
}

function Upcoming({ wakes = [], today, clock }) {
  const [expanded, setExpanded] = useState(false);
  const pending = wakes.filter(wake => wake.status === 'pending' || wake.status === 'queued')
    .sort((a, b) => a.dueAt - b.dueAt);
  if (!pending.length) return null;
  const tomorrow = moveDay(today, 1);
  const shown = expanded ? pending : pending.slice(0, 5);
  return html`<section class="now-upcoming">
    <header><h2>${t('Coming up', '接下来的安排')}</h2></header>
    <ol>
      ${shown.map((wake, index) => {
        const day = clock.day(wake.dueAt);
        const first = !index || day !== clock.day(shown[index - 1].dueAt);
        const commitment = wake.kind === 'commitment';
        return html`<li key=${wake.id}>
          ${first && html`<div class="now-day-label">
            ${day === today ? t('Today', '今天') : day === tomorrow ? t('Tomorrow', '明天') : ''}
            <span>${day.slice(0, 4) === today.slice(0, 4) ? day.slice(5) : day}</span>
          </div>`}
          <div class="now-plan">
            <time dateTime=${new Date(wake.dueAt).toISOString()}>${clock.time(wake.dueAt)}</time>
            <div>
              <div class="row wrap small muted">
                <span>${commitment ? t('Commitment', '承诺') : wake.rest ? t('Rest until', '休息至此时') : t('Life', '生活')}</span>
                ${wake.status === 'queued' && html`<${Badge} kind="info">${t('Queued', '已进入队列')}<//>`}
              </div>
              <p dir="auto">${commitment ? wake.title : wakeLabel(wake.title)}</p>
            </div>
          </div>
        </li>`;
      })}
    </ol>
    <${More} count=${pending.length - 5} expanded=${expanded} toggle=${() => setExpanded(!expanded)} />
  </section>`;
}

function Pursuits({ pursuits = [], clock }) {
  const [expanded, setExpanded] = useState(false);
  if (!pursuits.length) return null;
  return html`<section class="now-pursuits">
    <h2><${Icon} name="bookmark" />${t('In progress', '持续在做的事')}</h2>
    ${(expanded ? pursuits : pursuits.slice(0, 3)).map(item => html`<details key=${item.id} class="now-project">
      <summary>
        <bdi>${item.title}</bdi>
        ${item.fictional && html`<${Badge} kind="warn">${t('Fiction', '虚构')}<//>`}
      </summary>
      <p dir="auto">${item.progress}</p>
      ${Number.isFinite(item.updatedAt) && html`<a class="small" href=${'#/chronicle/' + clock.day(item.updatedAt)}>
        ${t('Updated', '更新于')} ${clock.moment(item.updatedAt)}</a>`}
    </details>`)}
    <${More} count=${pursuits.length - 3} expanded=${expanded} toggle=${() => setExpanded(!expanded)} />
  </section>`;
}

export function NowPage(props) {
  const { overview, live, accessLost, stale } = props;
  const { revision, live: filtered } = useCurrentLive(overview, live);
  const clock = useMemo(() => calendar(overview.timeZone), [overview.timeZone]);
  const today = clock.day(Date.now());
  const [tab, setTab] = useSection('now', props.subtab, ['recent', 'today', 'yesterday', 'timeline']);
  const day = tab === 'today' ? today : tab === 'yesterday' ? moveDay(today, -1) : null;
  const [shared, setShared] = useState('');
  const starter = useRef(null);
  const state = runtimeState(overview, live, stale);
  const scope = JSON.stringify([overview.config.hash, overview.forgetRevision?.dbId, revision]);
  const local = buildLocalChatInstance(overview.onboarding);
  // The live forget notification may arrive before the polled plans catch up.
  const ahead = filtered.items?.some(item => item.title === 'memory_forgotten'
    && Number(item.id?.split(':')[1]) > (overview.forgetRevision?.lastForgetTraceId ?? 0));
  const status = !stale && !ahead ? overview.status : null;
  const activity = status && state.ready && !state.paused && (state.current.activity ?? status.activity);
  if (accessLost || !overview.config.valid) return html`<${PageTitle}>${t('Now', '此刻')}<//><${ReadNotice} error=${{ status: accessLost ? 403 : 0 }} />
    <a href="#/overview">${t('Open management', '打开管理')}</a>`;
  return html`<div class="now-page">
    <section class="now-activity">
      <header><${PageTitle} compact=${t('Now', '此刻')}>${t('Life chronicle', '生活记录')}<//>
        <${Link} to=${day ? '#/chronicle/' + day : '#/chronicle'}>${t('Browse by date', '按日回看')}<//>
      </header>
      ${activity && html`<div class="now-current"><${Icon} name="pulse" /><bdi>${activity}</bdi></div>`}
      ${status && html`<${Pursuits} pursuits=${status.pursuits} clock=${clock} />`}
      <${Tabs} value=${tab} onChange=${setTab} tabs=${[
        ['recent', t('Recent', '最近动态')], ['today', t('Today', '今天')],
        ['yesterday', t('Yesterday', '昨天')], ['timeline', t('All activity', '全部动态')],
      ]} />
      ${stale ? html`<${ReadNotice} error=${{}} />`
        : day ? html`<${DayEntries} key=${scope + day} day=${day} instanceMeta=${overview.instanceMeta} />`
          : tab === 'timeline' ? html`<${Moments} key=${scope} overview=${overview} clock=${clock} />`
            : html`<${Activity} key=${scope} overview=${overview} shared=${shared} starter=${starter} clock=${clock} today=${today} />`}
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
      ${status && html`<${Upcoming} wakes=${status.wakes} clock=${clock} today=${today} />`}
    </div>
  </div>`;
}

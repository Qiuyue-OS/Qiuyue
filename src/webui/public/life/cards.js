import { DetailLink } from '../navigation.js';
import { api, html, t, useAsync, useState } from '../lib.js';
import { openExternalUrl } from '../desktop-bridge.js';
import { counts, thumbnail } from './paper.js';
import { CardDialog, ShareCard } from './share.js';

function Drawing({ url, title }) {
  const [missing, setMissing] = useState(false);
  const src = thumbnail(url);
  return src && !missing
    ? html`<img src=${src} alt=${title || t('Drawing', '画作')} onError=${() => setMissing(true)} />`
    : html`<span>${t('Image unavailable', '图片暂时无法显示')}</span>`;
}

function label(item) {
  switch (item.kind) {
    case 'diary': return t('Diary', '日记');
    case 'reflection': return t('Reflection', '感悟');
    case 'pursuit': return item.status === 'done' ? t('Completed', '已完成') : t('In progress', '进行中');
    case 'drawing': return t('Drawing', '画作');
    case 'reading': return t('Reading', '阅读');
  }
}

const title = item => item.title || (item.kind === 'drawing' ? t('Untitled drawing', '未命名画作') : label(item));

async function readHighlight(item, timeZone, signal) {
  if (item.kind === 'drawing') return;
  if (item.kind === 'diary' || item.kind === 'reflection') {
    const entry = await api('/api/memory/' + encodeURIComponent(item.id), { signal });
    return entry?.memory;
  }
  // The chronicle distinguishes pursuit revisions by their update time.
  const day = new Date(item.at).toLocaleDateString('sv-SE', { timeZone });
  const report = await api('/api/chronicle?day=' + day + '&includeFiction=false&includeSocial=false', { signal });
  const ref = item.kind === 'pursuit' ? item.id + ':' + item.at : item.id;
  return report.items.find(entry => entry.id === ref);
}

function Highlight({ item, timeZone, close }) {
  const { data, loading } = useAsync(signal => readHighlight(item, timeZone, signal), [item.id, timeZone]);
  const detail = data?.content ?? data?.progress ?? item.excerpt;
  return html`<${CardDialog} title=${label(item)} close=${close}
    footer=${item.kind === 'diary' && html`<${ShareCard} diaryId=${item.id} />`}>
    <article class="life-highlight">
      <small>${new Date(item.at).toLocaleString(t('en-US', 'zh-CN'), { timeZone, dateStyle: 'medium', timeStyle: 'short' })}</small>
      <h3>${title(item)}</h3>
      ${item.kind === 'drawing' && html`<${Drawing} url=${item.url} title=${item.title} />`}
      ${detail && html`<div dir="auto">${detail}</div>`}
      ${item.kind === 'reading' && data?.url && html`<button type="button" onClick=${() => openExternalUrl(data.url)}>${t('Open article ↗', '打开原文 ↗')}</button>`}
      ${loading && html`<small role="status">${t('Loading…', '载入中…')}</small>`}
    </article>
  <//>`;
}

export function Away({ summary, timeZone, folded, toggle, dismiss }) {
  const [selected, select] = useState();
  if (summary?.hasHighlights !== true) return null;
  const items = summary.highlights.slice(0, 6);
  const current = items.find(item => item.id === selected);
  return html`<aside class="life-away">
    <header>
      <button type="button" aria-expanded=${!folded} onClick=${toggle}>
        <i aria-hidden="true"></i>${t('While you were away', '你不在的时候，TA 做了这些')}
      </button>
      <button type="button" aria-label=${t('Dismiss summary', '关闭摘要')} onClick=${dismiss}>×</button>
    </header>
    ${!folded && html`<div class="life-highlights">
      ${summary.downtimeNote?.pausedOrOffline === true && html`<div class="life-downtime">${t(
        'Life was paused or offline for part of that time.', '这段时间里，有一阵子暂停了运行或没有连接。')}</div>`}
      ${items.map(item => html`<button type="button" key=${item.id} data-kind=${item.kind} onClick=${() => select(item.id)}>
        <small>${label(item)}</small>
        <span dir="auto">${title(item)}</span>
        ${item.kind === 'drawing' && html`<${Drawing} url=${item.url} title=${item.title} />`}
      </button>`)}
    </div>`}
    ${current && html`<${Highlight} item=${current} timeZone=${timeZone} close=${() => select()} />`}
  </aside>`;
}

export function Recap({ timeZone }) {
  const [open, setOpen] = useState(false);
  return html`<button class="ghost" onClick=${() => setOpen(true)}>${t('Past seven days', '近七天')}</button>
    ${open && html`<${Week} timeZone=${timeZone} close=${() => setOpen(false)} />`}`;
}

function Week({ timeZone, close }) {
  const { data, loading, reload } = useAsync(signal => api('/api/life/share-card?kind=week', { signal }));
  const away = useAsync(signal => api('/api/life/away-summary', { signal }));
  const [folded, fold] = useState(true);
  const [dismissed, dismiss] = useState(false);
  return html`<${CardDialog} title=${t('Past seven days', '近七天')} close=${close}
    footer=${data && html`<${ShareCard} />`}>
    <article class="life-week">
      ${!dismissed && html`<${Away} timeZone=${timeZone} summary=${away.data} folded=${folded}
        toggle=${() => fold(!folded)} dismiss=${() => dismiss(true)} />`}
      ${data && html`<time>${data.startDate} — ${data.endDate}</time>`}
      ${data ? html`
        <h2>${counts(data)}</h2>
        <div class="week-themes">${data.themes.map(theme => html`<span>${'# ' + theme}</span>`)}</div>
        <div class="week-art">${data.drawingUrls.map(url => html`<${Drawing} key=${url} url=${url} />`)}</div>
        ${data.featuredDiaries.map(entry => html`<section>
          <time>${entry.date}</time><h3>${entry.title}</h3><p>${entry.excerpt}</p>
        </section>`)}
        <${DetailLink} href="/#/memories/diary">${t('Read the diary', '翻看日记')}<//>
      ` : loading ? html`<p role="status">${t('Loading…', '载入中…')}</p>`
        : html`<button onClick=${reload}>${t('Try again', '重试')}</button>`}
    </article>
  <//>`;
}

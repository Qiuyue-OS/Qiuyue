import { TechnicalDetails, numberedFields } from './technical-details.js';
import { Badge, Card, duration, html, Modal, t, time, useState } from './lib.js';
import { openExternalUrl } from './desktop-bridge.js';
import { Icon } from './icons.js';
import { MessagePart } from './message-part.js';
import { retainedPreview } from './preview-path.js';
import { feedItems, imageUrl, isSettled, outcomeLabel } from './feed-model.js';
import { ReplayCaptureModal } from './replay-capture.js';

const partLabel = kind => ({ image: t('Image', '图片'), record: t('Voice message', '语音消息'), video: t('Video', '视频'), file: t('File', '文件'), forward: t('Forwarded conversation', '合并转发'), card: t('Shared card', '分享卡片'), attachment: t('Attachment', '附件') })[kind] ?? t('Attachment', '附件');

function replaySeedFor(view) {
  const { item } = view;
  const triggers = item.type === 'environment' && typeof item.id === 'string' && item.id.startsWith('e:')
    ? [item.id]
    : Array.isArray(item.eventIds) && item.eventIds.length
      ? item.eventIds
      : null;
  if (!triggers) return null;
  return {
    triggers,
    at: item.at,
    query: (view.text || item.text || '').trim().slice(0, 160),
    preview: {
      sender: view.title,
      conversation: item.source,
      conversationName: view.source || item.sourceName,
      text: (view.text || item.text || '').slice(0, 400),
      eventKind: item.eventKind || item.type,
    },
  };
}

function Picture({ part, onPreview }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const url = imageUrl(part.url);
  const label = part.text || t('Chat image', '聊天图片');
  if (!url || failed) return html`<span class="feed-image-missing"><${Icon} name="gallery" /><span><strong>${label}</strong><small>${url ? t('The image could not load; its link may have expired.', '图片未能加载，链接可能已失效。') : t('No preview is available for this image.', '这张图片暂时没有可用的预览。')}</small></span>${url ? html`<button class="ghost tiny" onClick=${() => { setAttempt(attempt + 1); setFailed(false); }}>${t('Retry', '重试')}</button>` : null}</span>`;
  return html`<button class="feed-picture" onClick=${() => onPreview({ url, label })} aria-label=${t('Enlarge image', '放大查看图片')}>
    <img key=${`${url}:${attempt}`} src=${url} alt=${label} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError=${() => setFailed(true)} />
    <span>${t('View image', '查看大图')}</span>
  </button>`;
}

function MessageContent({ parts, onPreview }) {
  return html`<div class="feed-message-content">${parts.map((part, index) => {
    if (part.kind === 'text') return html`<span key=${index}>${part.text}</span>`;
    if (part.kind === 'image') return html`<${Picture} key=${`${index}:${part.url}`} part=${part} onPreview=${onPreview} />`;
    if (part.kind === 'record' && retainedPreview(part.url, 'record')) {
      return html`<audio key=${part.url} controls preload="none" aria-label=${part.text || partLabel(part.kind)} src=${part.url} />`;
    }
    if (part.kind === 'mention' || part.kind === 'face') return html`<${MessagePart} key=${index} part=${part} />`;
    if (part.kind === 'reply') return html`<span class="feed-quote"><${Icon} name="reply" />${t('Reply to', '回复消息')} ${part.text}</span>`;
    return html`<span class="feed-attachment"><${Icon} name="attachment" />${partLabel(part.kind)}${part.text ? ` · ${part.text}` : ''}</span>`;
  })}</div>`;
}

function recordFields(item) {
  return [
    [t('Record ID', '记录编号'), item.id],
    [t('Tool', '工具名'), item.actionKind ?? (item.type === 'tool' || item.type === 'action' ? item.title : undefined)],
    [t('Conversation', '会话标识'), item.source],
    [t('Thought ID', '思考编号'), item.runId],
    ...numberedFields(t('Event ID', '事件编号'), item.eventIds),
  ];
}

function RecordBody({ item }) {
  return html`<div class="feed-record-meta">${time(item.at)} · ${item.title}${item.state ? ` · ${item.state}` : ''}</div>
    ${item.text ? html`<pre class="tl-details">${item.text}</pre>` : null}
    ${item.details ? html`<pre class="tl-details">${item.details}</pre>` : null}`;
}

function RecordDetails({ item, tool }) {
  const fields = recordFields(item);
  if (item.toolCallId) fields.push([t('Tool call ID', '工具调用编号'), item.toolCallId]);
  return html`<${TechnicalDetails} class="feed-details" fields=${fields}>
    <${RecordBody} item=${item} />
    ${tool && html`<strong>${t('Tool call', '工具调用')}</strong><${RecordBody} item=${tool} />`}
  <//>`;
}

function Facts({ facts }) {
  return facts.length ? html`<dl class="feed-facts">${facts.map(fact => html`<div><dt>${fact.label}</dt><dd>${fact.value}</dd></div>`)}</dl>` : null;
}

/**
 * Three shapes, by the level the model gives an entry: a chat bubble, a borderless note for what they do
 * alongside the chat (a failure is the same note on a tinted card), and a one-line mark for bookkeeping.
 */
function FeedEntry({ view, onPreview, onSaveReplay }) {
  const [expanded, setExpanded] = useState(false);
  const { item, message, tool } = view;
  const outgoing = message?.direction === 'outgoing';
  const long = view.text.length > 500;
  const seed = replaySeedFor(view);
  const media = view.media?.length ? html`<${MessageContent} parts=${view.media} onPreview=${onPreview} />` : null;
  const elapsed = item.durationMs ?? tool?.durationMs;
  const verify = view.state === 'unknown' ? html`<a href="#/workbench/health/receipts">${t('Check receipts', '核查回执')}</a>` : null;
  const timestamp = html`<time dateTime=${new Date(item.at).toISOString()} title=${time(item.at)}>${time(item.at, false)}</time>`;
  const replayBtn = seed ? html`<button type="button" class="feed-replay-btn" onClick=${() => onSaveReplay(seed)} title=${t('Save this moment to your private replay dataset', '将此刻保存为私密回放样本')}><${Icon} name="bookmark" />${t('Save as replay case', '存为回放用例')}</button>` : null;
  // An ordinary ending needs no badge; only what is unfinished or went wrong is named.
  const stateBadge = isSettled(view.state) ? null : html`<${Badge} kind=${view.tone}>${outcomeLabel(view.state)}<//>`;

  if (view.level === 'primary') {
    const sent = outgoing && (item.state === 'success' || item.type === 'environment');
    return html`<li class=${`feed-entry feed-chat ${outgoing ? 'outgoing' : 'incoming'}`}>
      <div class="feed-avatar" aria-hidden="true">${outgoing ? html`<${Icon} name="moon" />` : [...view.title][0]}</div>
      <article class="feed-chat-body" aria-label=${`${view.title} · ${time(item.at)}`}>
        <header class="feed-message-head"><strong>${view.title}</strong>${view.action ? html`<span class="small">${view.action}</span>` : null}${view.source ? html`<span class="feed-source">${view.source}</span>` : null}${timestamp}
          ${sent ? html`<span class="feed-delivery ok" title=${view.stateLabel} aria-label=${view.stateLabel}>✓</span>` : outgoing && view.stateLabel ? html`<span class=${`feed-delivery ${view.tone}`}>${view.stateLabel}</span>` : stateBadge}</header>
        <div class=${`feed-bubble ${view.tone === 'bad' || view.tone === 'warn' ? view.tone : ''}`}>
          <div class=${long && !expanded ? 'feed-folded' : ''}><${MessageContent} parts=${message.parts} onPreview=${onPreview} /></div>
          ${long ? html`<button class="feed-more" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>${expanded ? t('Show less', '收起') : t('Read the full message', '展开整条消息')}</button>` : null}
        </div>
        ${media}<${Facts} facts=${view.facts} />
        <footer class="feed-actions">${verify}${replayBtn}<${RecordDetails} item=${item} tool=${tool} /></footer>
      </article>
    </li>`;
  }

  if (view.level === 'minor') {
    const live = ['running', 'streaming'].includes(view.state);
    const aside = [view.text, ...view.facts.map(fact => `${fact.label} ${fact.value}`), item.durationMs != null ? `${t('took', '用时')} ${duration(item.durationMs)}` : ''].filter(Boolean).join(' · ');
    return html`<li class=${`feed-entry feed-mark ${view.tone} ${live ? 'live' : ''}`}>
      <${TechnicalDetails} fields=${recordFields(item)} summary=${html`<span class="feed-mark-dot" aria-hidden="true"></span><span class="feed-mark-title">${view.title}</span>${aside ? html`<span class="feed-mark-text">${aside}</span>` : null}${live || isSettled(view.state) ? null : html`<span class="feed-mark-state">${outcomeLabel(view.state)}</span>`}${timestamp}`}>
        <div class="feed-mark-more">${view.source ? html`<div class="feed-record-meta">${view.source}</div>` : null}
          <${RecordBody} item=${item} />${replayBtn ? html`<div class="feed-mark-tools">${replayBtn}</div>` : null}</div>
      <//>
      ${verify}
      ${view.href ? html`<a href=${view.href}>${view.action}</a>` : null}
    </li>`;
  }

  const alert = view.level === 'alert';
  return html`<li class=${`feed-entry feed-note ${view.tone} ${alert ? 'alert' : ''}`}>
    <div class="feed-note-icon" aria-hidden="true"><${Icon} name=${alert ? 'alert' : view.icon} /></div>
    <article class="feed-note-body">
      <header class="feed-note-head"><strong>${view.title}</strong>${view.source ? html`<span class="feed-source">${view.source}</span>` : null}${timestamp}${stateBadge}</header>
      ${view.text ? html`<p class=${long && !expanded ? 'feed-prose clamp' : 'feed-prose'}>${view.text}</p>` : null}
      ${long ? html`<button class="feed-more" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>${expanded ? t('Show less', '收起') : t('Read more', '展开内容')}</button>` : null}
      ${media}<${Facts} facts=${view.facts} />
      <footer class="feed-actions">${elapsed != null ? html`<span>${t('Took', '用时')} ${duration(elapsed)}</span>` : null}${verify}${replayBtn}<${RecordDetails} item=${item} tool=${tool} /></footer>
    </article>
  </li>`;
}

function dayLabel(at) {
  const date = new Date(at), today = new Date(), yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? t('Today', '今天') : date.toDateString() === yesterday.toDateString() ? t('Yesterday', '昨天') : date.toLocaleDateString(t('en-US', 'zh-CN'), { year: 'numeric', month: 'long', day: 'numeric' });
}

export function ActivityFeed({ items, recorded = false, recentActions = false, instanceMeta, compact = false, onExpand, connected = false, title, limit, actions, onReplaySaved }) {
  const [quiet, setQuiet] = useState(false);
  const [filter, setFilter] = useState(recentActions ? 'actions' : 'all');
  const [preview, setPreview] = useState(null);
  const [replaySeed, setReplaySeed] = useState(null);
  const visible = feedItems(items, { quiet, limit: Infinity, instanceMeta });
  const since = Date.now() - 3_600_000;
  const matches = (view, id) => id === 'actions'
    ? view.item.type === 'action' && view.item.at > since
    : id === 'all' || view.category === id;
  const shown = compact ? feedItems(items, { compact, quiet, filter, limit, instanceMeta })
    : visible.filter(view => matches(view, filter)).slice(0, limit ?? 120);
  const filters = [
    ['all', t('All', '全部动态')], ['messages', t('Conversations', '聊天消息')],
    ['life', t('Life & thoughts', '生活与思考')], ['system', t('Runtime', '运行状态')],
  ];
  if (recentActions) filters.push(['actions', t('Actions in the last hour', '近一小时行动')]);
  let lastDay;
  const controls = recorded ? null : compact
    ? onExpand && html`<button class="feed-all" onClick=${onExpand}>${t('View all', '查看全部')} <${Icon} name="next" /></button>`
    : html`<span class="feed-connection"><span class=${`dot ${connected ? 'ok' : 'warn'}`}></span>${connected ? t('Updating live', '动态实时更新中') : t('Waiting to reconnect', '等待重新连接')}</span>`;
  return html`<${Card} class=${`activity-feed ${compact ? 'compact' : ''}`}
    title=${html`<span class="feed-heading"><${Icon} name="pulse" />${title ?? (compact ? t('Recent moments', '最近发生') : t('Live moments', '实时动态'))}</span>`}
    actions=${[controls, actions]}>
    ${!compact && html`<div class="feed-toolbar">
      <div class="feed-filters" role="group" aria-label=${t('Filter events', '筛选动态')}>
        ${filters.map(([id, label]) => html`<button class=${filter === id ? 'active' : ''} aria-pressed=${filter === id}
          onClick=${() => setFilter(id)}>${label}<span>${visible.filter(view => matches(view, id)).length}</span></button>`)}
      </div>
      <label class="check"><input type="checkbox" checked=${quiet} onChange=${event => setQuiet(event.currentTarget.checked)} />${t('Include routine activity', '显示过程记录')}</label>
    </div>`}
    ${filter === 'actions' && html`<p class="muted small">${recorded ? t('Recent recorded actions from the last hour.', '最近保存的近一小时行动。') : t('Only actions in the recent live feed are shown.', '仅显示实时动态中保留的近一小时行动。')}</p>`}
    ${shown.length ? html`<ol class="moment-feed">${shown.flatMap(view => {
      const day = dayLabel(view.item.at), separate = !compact && day !== lastDay; lastDay = day;
      const entry = html`<${FeedEntry} key=${view.item.id} view=${view} onPreview=${setPreview} onSaveReplay=${setReplaySeed} />`;
      return separate ? [html`<li class="feed-day" key=${`day:${day}`}><span>${day}</span><span></span></li>`, entry] : [entry];
    })}</ol>` : html`<div class="feed-empty"><${Icon} name=${filter === 'messages' ? 'chat' : 'moon'} /><h3>${items.length ? t('A quiet moment here', '这里暂时很安静') : t('Waiting for a new moment', '等待新的故事发生')}</h3><p>${items.length ? t('No events match this view. Try another filter or include routine activity.', '还没有符合筛选的动态，可以切换分类或显示过程记录。') : t('Conversations and everyday moments will appear here as they happen.', '收到的消息、说过的话和生活中的小事，都会出现在这里。')}</p></div>`}
    ${preview ? html`<${Modal} title=${t('Chat image', '聊天图片')} wide class="feed-lightbox" onClose=${() => setPreview(null)} footer=${/^https?:\/\//i.test(preview.url)
      ? html`<button type="button" class="link" onClick=${event => { event.stopPropagation(); openExternalUrl(preview.url); }}>${t('Open original image', '打开原图')} ↗</button>`
      : html`<a class="button ghost" href=${`${preview.url}?download=true`} download>${t('Download original', '下载原图')}</a>`}><img src=${preview.url} alt=${preview.label} referrerPolicy="no-referrer" /><//>` : null}
    ${replaySeed ? html`<${ReplayCaptureModal} seed=${replaySeed} onSaved=${onReplaySaved} onClose=${() => setReplaySeed(null)} />` : null}
  <//>`;
}

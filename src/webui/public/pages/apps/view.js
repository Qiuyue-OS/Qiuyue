import { LocalChatComposer, LocalChatMedia, ThoughtXray, ReplyStatus, useChatScroll } from '../../local-chat.js';
import { openExternalUrl } from '../../desktop-bridge.js';
import { useUnsavedChanges } from '../../navigation.js';
import { Icon } from '../../icons.js';
import { TechnicalDetails } from '../../technical-details.js';
import { MemoryDetailModal } from '../../memory-modals.js';
import { computeRoomReplyStatus, hasChatReceipt } from '../../reply-status.js';
import {
  api, Badge, confirmAction, EmptyState, failed, formatBytes, html, Loading, Modal, t, toast, useAsync, useEffect, useMemo, useRef, useState,
} from '../../lib.js';
import { categoryIcon, formatViewTimestamp, safeExternalUrl, appViewAudioUrl, notifyAppReload } from './shared.js';
import { dialogModule } from './dialog.js';

const TextDetailModal = dialogModule(suffix => import('./text-detail.js' + suffix)).dialog('TextDetailModal');

export function AppView({ instance, onClose, live, overview, refresh, onReloaded, revision, stale, initialView }) {
  const views = instance.views ?? [];
  const [activeViewId, setActiveViewId] = useState(initialView ?? '');
  const activeView = views.find(v => v.id === activeViewId) ?? views[0];
  const composer = instance.composer;
  const legacy = !composer && instance.appId === 'local-chat';
  const isLocalChat = legacy || Boolean(composer && composer.view === activeView?.id);
  const disconnected = isLocalChat && (stale || live?.connected === false);
  const defaultRoom = composer?.defaultRoom ?? (typeof instance.settings?.defaultRoom === 'string' && instance.settings.defaultRoom.trim()
    ? instance.settings.defaultRoom.trim() : 'main');
  const secondaryRoom = defaultRoom === 'lounge' ? 'study' : 'lounge';
  const accountId = instance.account?.accountId ?? instance.accountId ?? 'default';
  const platform = composer?.platform ?? 'local';
  const canInspect = isLocalChat && composer?.xray !== false;
  const canGroup = isLocalChat && composer?.groups !== false;
  const canUpload = isLocalChat && composer?.imageUploads !== false;

  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [roomInput, setRoomInput] = useState(defaultRoom);
  const [appliedRoom, setAppliedRoom] = useState(defaultRoom);
  const [groupRooms, setGroupRooms] = useState([]);
  const [xrayOpen, setXrayOpen] = useState(false);
  const [preview, setPreview] = useState(null);
  const [readingFile, setReadingFile] = useState(null);
  const [memoryId, setMemoryId] = useState('');
  const [submitting, setSending] = useState(false);
  const [reading, setReading] = useState(false);
  const sending = submitting || reading;
  const drafts = useRef(new Map()).current;
  const [dirty, setDirty] = useState(false);
  const warning = submitting
    ? t('Delivery is still unconfirmed. Closing discards the drafts. Check the conversation before resending.',
      '发送结果尚未确认。关闭会放弃草稿，请先查看对话记录再决定是否重发。')
    : t('Close chat and discard all unsent drafts?', '关闭对话会放弃各房间未发送的草稿，确定关闭？');
  useUnsavedChanges(dirty || sending, warning);
  const closeView = async () => {
    if ((sending || drafts.size) && !await confirmAction(warning, t('Discard and close', '放弃并关闭'), true)) return;
    onClose?.();
  };
  const [sendError, setSendError] = useState('');
  const [lastSentByRoom, setLastSentByRoom] = useState({});
  const [resuming, setResuming] = useState(false);
  const [reloadingInstance, setReloadingInstance] = useState(false);
  const [showFilter, setShowFilter] = useState(false);
  const positions = useRef(new Map()).current;

  const fileReader = activeView?.detail?.kind === 'text' && activeView.detail.manageCommand === 'read';

  // Hide private state on the first render, before effects clear it. Keep the
  // selected room and its composer mounted throughout the replacement read.
  const detailRevision = useRef(revision);
  const invalidated = disconnected || detailRevision.current !== revision;
  useEffect(() => {
    if (!invalidated) return;
    detailRevision.current = revision;
    setMemoryId('');
    setPreview(null);
    setReadingFile(null);
    setLastSentByRoom({});
    setSendError('');
  }, [disconnected, revision]);
  const viewState = useAsync(async signal => {
    if (!activeView || disconnected) return null;
    const params = new URLSearchParams({ limit: '50' });
    if (appliedQuery.trim()) params.set('query', appliedQuery.trim());
    if (isLocalChat && appliedRoom.trim()) params.set('roomId', appliedRoom.trim());
    const response = await api(`/api/apps/${encodeURIComponent(instance.instanceId)}/view/${encodeURIComponent(activeView.id)}?${params.toString()}`, { signal });
    return { revision, room: appliedRoom, viewId: activeView.id, query: appliedQuery, data: response.data, mediaRules: response.mediaRules };
  }, [instance.instanceId, activeView?.id, appliedQuery, appliedRoom, isLocalChat, disconnected, revision]);

  // useAsync keeps the last result while loading. Never display an earlier revision.
  const payload = !invalidated && viewState.data && viewState.data.revision === revision
    && viewState.data.room === appliedRoom && viewState.data.viewId === activeView?.id && viewState.data.query === appliedQuery
    ? viewState.data.data : undefined;
  const currentRoom = !isLocalChat || !payload?.roomId || payload.roomId === appliedRoom;
  // The legacy modal keeps its own room drafts. After a failed overview
  // poll, wait for its replacement room read and any outstanding send.
  const recovering = useRef(false);
  if (stale) recovering.current = true;
  else if (payload && currentRoom && !sending && !viewState.loading) recovering.current = false;
  const items = currentRoom && Array.isArray(payload?.items) ? payload.items : [];
  const displayItems = useMemo(() => (isLocalChat ? [...items].reverse() : items), [isLocalChat, items]);
  const latestItemId = items[0]?.id ?? '';
  const scroll = useChatScroll(positions, JSON.stringify([revision, appliedRoom, appliedQuery]), latestItemId);
  const total = typeof payload?.total === 'number' ? payload.total : items.length;
  const totalBytes = typeof payload?.totalBytes === 'number' ? payload.totalBytes : null;
  const rooms = isLocalChat && Array.isArray(payload?.rooms) ? payload.rooms.filter(r => typeof r === 'string' && r) : [];
  const roomDetails = Array.isArray(payload?.roomDetails) ? payload.roomDetails : [];
  const roomOptions = isLocalChat
    ? [...new Set([defaultRoom, ...(legacy ? [secondaryRoom] : []), ...rooms, ...roomDetails.map(r => r.roomId), ...groupRooms, ...(appliedRoom && appliedRoom !== '*' ? [appliedRoom] : [])])]
    : [];
  const isGroupRoom = room => {
    const known = roomDetails.find(r => r.roomId === room)?.roomType ?? items.find(item => item.roomId === room)?.roomType;
    return known ? known === 'group' : groupRooms.includes(room);
  };
  const group = isGroupRoom(appliedRoom);

  // Auto-refresh Local Chat messages when the live SSE stream receives a local-chat event or a run settles.
  const liveSignature = useMemo(() => {
    if (!isLocalChat || !live?.connected) return null;
    const prefix = `${platform}:${encodeURIComponent(accountId)}:`;
    const parts = [];
    for (const item of live.items ?? []) {
      if (!item) continue;
      if (typeof item.source === 'string' && item.source.startsWith(prefix)) {
        parts.push(`${item.id}:${item.state ?? ''}:${item.at ?? 0}`);
      } else if (item.type === 'run' && item.state && item.state !== 'running') {
        parts.push(`${item.id}:${item.state}:${item.actionCount ?? ''}`);
      }
    }
    const lastRun = live.status?.lastRun;
    if (lastRun?.id) parts.push(`lr:${lastRun.id}:${lastRun.state ?? ''}:${lastRun.actionCount ?? ''}`);
    return parts.slice(-12).join('|');
  }, [isLocalChat, live, platform, accountId]);

  const prevSignatureRef = useRef(null);
  useEffect(() => {
    if (liveSignature === null || prevSignatureRef.current === null) {
      prevSignatureRef.current = liveSignature;
      return;
    }
    if (liveSignature === prevSignatureRef.current) return;
    prevSignatureRef.current = liveSignature;
    const timer = setTimeout(() => { viewState.reload(); }, 250);
    return () => clearTimeout(timer);
  }, [liveSignature, viewState.reload]);

  // Once a receipt is visible, it must stay acknowledged even after history is filtered or evicted.
  useEffect(() => {
    const seen = Object.values(lastSentByRoom).filter(sent => hasChatReceipt(sent, live?.items, items));
    if (!seen.length) return;
    setLastSentByRoom(prev => {
      const next = { ...prev };
      for (const sent of seen) if (next[sent.roomId] === sent) delete next[sent.roomId];
      return next;
    });
  }, [lastSentByRoom, live?.items, items]);

  const replyStatus = isLocalChat && (overview?.daemon || live || sendError)
    ? computeRoomReplyStatus({
      overview,
      live,
      instance,
      roomId: appliedRoom,
      roomType: group ? 'group' : 'private',
      viewItems: items,
      lastSent: invalidated ? undefined : lastSentByRoom[appliedRoom],
      sendError: invalidated ? '' : sendError,
    })
    : null;

  const viewTitle = activeView ? t(activeView.title, activeView.titleZh ?? activeView.title) : t('App view', '应用视图');
  const viewDescription = activeView ? t(activeView.description ?? '', activeView.descriptionZh ?? activeView.description ?? '') : '';

  const selectRoom = nextRoom => {
    if (sending) return;
    setRoomInput(nextRoom);
    setAppliedRoom(nextRoom);
    if (sendError) setSendError('');
  };

  const addGroup = () => {
    if (sending || !canGroup) return;
    let room = legacy ? 'cafe_group' : 'group';
    let suffix = 2;
    if (legacy && roomOptions.includes(room)) room = 'dev_group';
    while (roomOptions.includes(room)) room = (legacy ? 'cafe_group_' : 'group_') + suffix++;
    setGroupRooms([...groupRooms, room]);
    selectRoom(room);
  };

  const applyFilter = event => {
    event?.preventDefault();
    if (sending) return;
    setAppliedQuery(queryInput.trim());
    if (isLocalChat) selectRoom(roomInput.trim() || defaultRoom);
  };

  const handleResume = async () => {
    setResuming(true);
    try {
      await api('/api/control', { method: 'POST', body: { args: ['resume'] } });
      toast(t('Thinking resumed.', '已恢复思考。'), 'ok');
      refresh?.();
    } catch (err) {
      failed(err);
    } finally {
      setResuming(false);
    }
  };

  const handleHotReloadInstance = async () => {
    setReloadingInstance(true);
    try {
      const result = await api('/api/apps/reload', { method: 'POST', body: { target: instance.instanceId } });
      notifyAppReload(result);
      if (result.status === 'done') await viewState.reload();
      onReloaded?.();
      refresh?.();
    } catch (err) {
      failed(err);
    } finally {
      setReloadingInstance(false);
    }
  };

  const messageSent = async result => {
    if (detailRevision.current !== revision) return;
    scroll.latest();
    if (result?.messageId) setLastSentByRoom(prev => ({
      ...prev, [appliedRoom]: { ...result, roomId: appliedRoom },
    }));
    if (appliedQuery) { setQueryInput(''); setAppliedQuery(''); }
    else await viewState.reload();
  };

  const renderItem = item => {
    const href = safeExternalUrl(item.url);
    const audioSrc = appViewAudioUrl(instance.instanceId, activeView, item);
    const stamp = formatViewTimestamp(item.createdAt ?? item.updatedAt);
    const layout = activeView?.layout ?? 'list';
    const title = item.title && item.title !== item.mediaRef ? item.title
      : layout === 'audio' ? t('Voice clip', '语音片段') : t('Untitled', '未命名条目');
    const mediaDetails = !isLocalChat && !fileReader && (item.mediaRef || !item.title)
      ? html`<${TechnicalDetails} key=${item.mediaRef ?? item.id} fields=${[
        [t('Media reference', '媒体标识'), item.mediaRef],
        [t('Item ID', '条目编号'), item.id !== item.mediaRef && item.id],
      ]} />` : null;

    if (layout === 'audio') {
      return html`<article key=${item.id} class="app-view-item app-view-audio-item">
        <div class="row between wrap app-row-compact">
          <div class="row app-row-compact app-view-title">
            <span class="app-view-audio-icon" aria-hidden="true"><${Icon} name="play" /></span>
            <strong class="app-view-item-title">${title}</strong>
          </div>
          ${stamp ? html`<span class="muted small mono nowrap">${stamp}</span>` : null}
        </div>
        ${item.subtitle ? html`<div class="small muted">${item.subtitle}</div>` : null}
        <div class="row wrap small app-row-tight">
          ${item.meta ? html`<${Badge}>${item.meta}<//>` : null}
        </div>
        ${audioSrc ? html`<audio class="app-view-audio-player" controls preload="none" src=${audioSrc}></audio>` : null}
        ${mediaDetails}
      </article>`;
    }

    if (layout === 'cards' || layout === 'grid') {
      return html`<article key=${item.id} class=${`app-view-item app-view-${layout}-item`}>
        <div class="row between wrap app-row-tight app-view-heading">
          <strong class="app-view-item-title">${title}</strong>
          ${href ? html`<button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); openExternalUrl(href); }}>${t('Open ↗', '打开 ↗')}</button>` : null}
        </div>
        ${item.subtitle ? html`<div class="small muted app-view-item-sub">${item.subtitle}</div>` : null}
        <div class="row between wrap small muted app-view-item-foot">
          <span>${item.meta || ''}</span>
          ${stamp ? html`<span class="mono nowrap">${stamp}</span>` : null}
        </div>
        ${mediaDetails}
      </article>`;
    }

    const isOutgoing = isLocalChat && (item.direction === 'outgoing' || /^outgoing\b/.test(item.meta ?? ''));
    const displaySubtitle = isOutgoing && item.subtitle === 'Digital Life' && overview?.identityName
      ? overview.identityName
      : item.subtitle;
    const detailPath = fileReader && typeof item.id === 'string' ? item.id : '';
    const openDetail = () => {
      if (detailPath) setReadingFile({ view: activeView.id, path: detailPath, title: item.title || detailPath });
    };

    return html`<article key=${item.id} data-message=${isLocalChat ? item.id : undefined}
      class=${`app-view-item app-view-list-item${isLocalChat ? (isOutgoing ? ' is-outgoing' : ' is-incoming') : ''}${detailPath ? ' is-readable' : ''}`}
      onClick=${detailPath ? openDetail : undefined}>
      <div class="row between wrap app-row-compact app-view-heading">
        <div class="app-view-title">
          <div class="row wrap app-row-tight">
            ${isLocalChat && item.media?.length && !item.text && item.text !== undefined ? null : detailPath
              ? html`<button type="button" class="link app-view-item-title app-view-file-link" onClick=${event => { event.stopPropagation(); openDetail(); }}>${item.title || detailPath}</button>`
              : html`<strong class="app-view-item-title">${isLocalChat ? item.text || item.title || item.id : title}</strong>`}
          </div>
          ${displaySubtitle ? html`<div class=${`small muted app-view-item-sub${detailPath ? ' mono' : ''}`}>${displaySubtitle}</div>` : null}
        </div>
        <div class="row wrap app-row-tight app-view-actions">
          ${stamp ? html`<span class="muted small mono nowrap">${stamp}</span>` : null}
          ${detailPath ? html`<button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); openDetail(); }}><${Icon} name="diary" />${t('Read', '阅读')}</button>` : null}
          ${href ? html`<button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); openExternalUrl(href); }}>${t('Open ↗', '打开 ↗')}</button>` : null}
        </div>
      </div>
      ${mediaDetails}
      ${isLocalChat ? html`<${LocalChatMedia} item=${item} mediaRules=${viewState.data?.mediaRules} instanceId=${instance.instanceId} onPreview=${setPreview} />` : null}
      ${isLocalChat && item.roomId ? html`<div class="small muted app-view-item-meta">
        ${item.roomType === 'group' ? t('Group', '群聊') : t('Private', '私聊')} · ${item.roomId}
        ${item.roomType === 'group' && item.addressed ? html`<${Badge} kind="info">${t('@Mention', '@TA（点名）')}<//>` : null}
      </div>` : item.meta ? html`<div class="small muted mono app-view-item-meta">${item.meta}</div>` : null}
    </article>`;
  };

  const showInlineGuide = legacy && !items.length && !appliedQuery && !(!payload && (viewState.loading || viewState.error));
  const roomStrip = useRef(null);
  useEffect(() => {
    const strip = roomStrip.current;
    if (!strip) return;
    const reveal = () => strip.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(reveal);
    resize.observe(strip);
    return () => resize.disconnect();
  }, [appliedRoom]);
  const localChatGuide = variant => html`<details class=${`local-chat-guide ${variant}`}>
    <summary><span class="full-label">${t('Try four ways to chat', '四步体验本地对话')}</span><span class="short-label">${t('Guide', '指南')}</span></summary>
    <ol class="small">
      <li><button type="button" class="link" onClick=${() => selectRoom(defaultRoom)}>${t(`Share a photo and a favorite drink in ${defaultRoom}.`, `在「${defaultRoom}」私聊发图，聊聊喜欢的饮品。`)}</button></li>
      <li><button type="button" class="link" onClick=${() => selectRoom(secondaryRoom)}>${t(`Ask about your preference in ${secondaryRoom} to explore shared memory.`, `切到「${secondaryRoom}」追问刚才的偏好，体验跨房间记忆。`)}</button></li>
      <li><button type="button" class="link" onClick=${() => {
        const room = roomOptions.find(isGroupRoom);
        if (room) selectRoom(room); else addGroup();
      }}>${t('Try a group chat. Mentions get priority. Your digital life decides whether to reply.', '试试模拟群聊。@TA 的消息优先处理，是否回复由 TA 决定。')}</button></li>
      <li><button type="button" class="link" onClick=${() => setXrayOpen(true)}>${t('Open Thought X-Ray to inspect recall and actions.', '打开思考透视窗，查看唤醒的记忆和本轮行动。')}</button></li>
    </ol>
  </details>`;

  const filterForm = html`<form class="row wrap app-view-toolbar" hidden=${isLocalChat && !showFilter && !appliedQuery} onSubmit=${applyFilter}>
    <div class="search-field app-view-search">
      <${Icon} name="search" />
      <input type="search" value=${queryInput}
        placeholder=${t('Search items…', '搜索条目…')}
        onInput=${event => setQueryInput(event.currentTarget.value)} />
    </div>
    ${isLocalChat ? html`<input type="text" class="mono app-view-room-input" value=${roomInput}
      placeholder=${t('Room ID or *', '房间 ID 或 *')} aria-label=${t('Room ID', '房间 ID')}
      onInput=${event => setRoomInput(event.currentTarget.value)} />` : null}
    <button type="submit" class="ghost tiny" disabled=${sending}>${t('Filter', '筛选')}</button>
    ${appliedQuery ? html`<button type="button" class="ghost tiny" onClick=${() => { setQueryInput(''); setAppliedQuery(''); }}>${t('Clear', '清除')}</button>` : null}
    <div class="row wrap small muted app-row-tight">
      <${Badge} kind="info">${t(`${total} ${total === 1 ? 'item' : 'items'}`, `共 ${total} 条`)}<//>
      ${totalBytes !== null ? html`<${Badge}>${formatBytes(totalBytes)}<//>` : null}
    </div>
  </form>`;

  // The composer announces its error next to the draft. Avoid repeating it
  // as a room status, or suggesting another send while delivery is uncertain.
  const composerShowsError = sendError && appliedRoom !== '*' && !invalidated;
  const emptyStateNode = html`<${EmptyState} compact icon=${html`<${Icon} name=${categoryIcon(instance.category)} />`}
    title=${disconnected ? t('Chat history will refresh on reconnect', '重连后会刷新对话记录')
      : appliedQuery ? t('No matching items', '没有匹配的条目')
      : isLocalChat ? t('No messages yet', '暂无消息') : t('No items recorded yet', '暂无内容记录')}
    description=${disconnected || composerShowsError ? null : appliedQuery
      ? t('Try another search term or clear the filter.', '尝试其他关键词或清除筛选条件。')
      : isLocalChat && appliedRoom === '*' ? t('Select a room to send a message.', '请选择一个房间发送消息。') : null} />`;

  const reloadErrorCard = html`<div class="card error-card">
    <div class="row between wrap app-row-compact">
      <p class="error app-view-error">${viewState.error?.message}</p>
      <div class="row app-row-tight">
        <button type="button" class="primary tiny" disabled=${reloadingInstance} onClick=${handleHotReloadInstance}>
          <${Icon} name="refresh" />${reloadingInstance ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载生效')}
        </button>
        <button type="button" class="ghost tiny" onClick=${viewState.reload}>${t('Retry', '重试')}</button>
      </div>
    </div>
  </div>`;

  const localChatContent = html`
    ${roomOptions.length ? html`<div class="local-chat-rooms">
      <div class="kind-pills" ref=${roomStrip} role="group" aria-label=${t('Local chat rooms', '本地对话房间')}>
        <button type="button" class=${`kind-pill ${appliedRoom === '*' ? 'active' : ''}`}
          disabled=${sending} onClick=${() => selectRoom('*')}>
          ${t('All rooms', '全部房间')}
        </button>
        ${roomOptions.map(r => html`<button key=${r} type="button" class=${`kind-pill mono ${appliedRoom === r ? 'active' : ''}`}
          aria-pressed=${appliedRoom === r} disabled=${sending} onClick=${() => selectRoom(r)}>
          ${r}${isGroupRoom(r) ? html`<span>${t('Group', '群聊')}</span>` : null}
        </button>`)}
      </div>
      ${canGroup && html`<button type="button" class="ghost tiny local-chat-add-group" disabled=${sending} onClick=${addGroup}>
        ${t('+ Group', '+ 模拟群聊')}
      </button>`}
      ${legacy && !showInlineGuide ? localChatGuide('is-menu') : null}
    </div>` : null}

    ${filterForm}

    ${replyStatus && !composerShowsError ? html`<div class="local-chat-status-wrap">
      <${ReplyStatus} status=${replyStatus} busy=${live?.status?.busy}>
        ${replyStatus.kind === 'paused' && overview?.daemon?.running && live?.connected !== false ? html`
          <button type="button" class="primary tiny" disabled=${resuming} onClick=${handleResume}>
            ${resuming ? t('Resuming…', '恢复中…') : t('Resume thinking', '恢复思考')}
          </button>
        ` : null}
      <//>
    </div>` : null}

    <div class="local-chat-stage">
      ${!payload && viewState.error && viewState.error.status === 409 && overview?.daemon?.running
        ? html`<div class="local-chat-stage-notice">${reloadErrorCard}</div>`
        : !payload && (viewState.loading || viewState.error)
          ? html`<div class="local-chat-stage-notice"><${Loading} state=${viewState} /></div>`
          : !items.length
            ? html`<div class="local-chat-empty-wrap">
                ${emptyStateNode}
                ${showInlineGuide ? localChatGuide('is-inline') : null}
              </div>`
            : html`<div ref=${scroll.ref} onScroll=${scroll.remember} tabindex="0" class=${`app-view-container layout-${activeView?.layout ?? 'list'} local-chat-stream`}>
                <div class="local-chat-stream-inner">
                  ${displayItems.map(renderItem)}
                </div>
              </div>`}
    </div>

    ${!recovering.current && appliedRoom !== '*' && (!group || canGroup) ? html`<div class="local-chat-dock">
      <div class="local-chat-dock-inner">
        <${LocalChatComposer} key=${appliedRoom} roomId=${appliedRoom} group=${group}
          drafts=${drafts} onDirty=${setDirty} reading=${reading} setReading=${setReading}
          instance=${instance} canUpload=${canUpload} sending=${sending} setSending=${setSending} error=${sendError} setError=${setSendError} onSent=${messageSent} />
      </div>
    </div>` : null}
  `;

  const viewTabs = views.length > 1 ? html`<div class="segmented" role="tablist" aria-label=${t('App views', '应用视图')}>
      ${views.map(v => html`<button key=${v.id} type="button" role="tab" aria-selected=${v.id === activeView?.id}
        class=${v.id === activeView?.id ? 'active' : ''}
        disabled=${sending} onClick=${() => setActiveViewId(v.id)}>
        ${t(v.title, v.titleZh ?? v.title)}
      </button>`)}
    </div>` : null;
  const genericContent = html`
    ${viewDescription ? html`<p class="muted small">${viewDescription}</p>` : null}

    ${filterForm}

    ${!payload && (viewState.loading || viewState.error) ? html`<${Loading} state=${viewState} />` : !items.length ? emptyStateNode : html`
      <div class=${`app-view-container layout-${activeView?.layout ?? 'list'}`}>
        ${displayItems.map(renderItem)}
      </div>`}
  `;

  const localChatHeaderActions = isLocalChat ? html`
    <button type="button" class="ghost tiny local-chat-tab-chat" aria-pressed=${!xrayOpen} onClick=${() => setXrayOpen(false)}>
      <${Icon} name="chat" /><span>${t('Chat', '对话')}</span>
    </button>
    <button type="button" class="ghost tiny local-chat-head-btn" aria-pressed=${showFilter || Boolean(appliedQuery)}
      onClick=${() => setShowFilter(!showFilter)} title=${t('Search & filter', '搜索与筛选')} aria-label=${t('Search', '搜索')}>
      <${Icon} name="search" /><span class="local-chat-head-label">${t('Search', '搜索')}</span>
    </button>
    <button type="button" class="ghost tiny local-chat-head-btn" disabled=${viewState.loading}
      onClick=${viewState.reload} title=${t('Refresh', '刷新')} aria-label=${t('Refresh', '刷新')}>
      <${Icon} name="refresh" /><span class="local-chat-head-label">${t('Refresh', '刷新')}</span>
    </button>
    ${canInspect && html`<button type="button" class="ghost tiny local-chat-xray-toggle" aria-expanded=${xrayOpen} aria-controls="thought-xray"
      onClick=${() => setXrayOpen(!xrayOpen)}>
      <${Icon} name="pulse" /><span>${t('Thought X-Ray', '思考透视')}</span>
    </button>`}
    <span class="local-chat-head-sep" aria-hidden="true"></span>
  ` : null;

  return html`<${Modal} wide class=${isLocalChat ? 'local-chat-modal' : ''}
    title=${isLocalChat ? viewTitle : `${instance.name} (${instance.instanceId}) · ${viewTitle}`}
    ariaLabel=${isLocalChat ? viewTitle : undefined}
    headerBadge=${isLocalChat ? html`<span class="local-chat-instance-badge">${legacy ? t('Local Chat', '本地对话') : instance.name}</span>` : null}
    headerActions=${localChatHeaderActions}
    onClose=${preview ? () => setPreview(null) : readingFile ? () => setReadingFile(null) : memoryId ? () => setMemoryId('') : closeView}
    footer=${isLocalChat ? null : html`
      <span class="spacer"></span>
      <button type="button" class="ghost" disabled=${viewState.loading} onClick=${viewState.reload}>
        <${Icon} name="refresh" />${t('Refresh', '刷新')}
      </button>
      <button type="button" class="primary" onClick=${closeView}>${t('Close', '关闭')}</button>
    `}>
    ${viewTabs}
    ${isLocalChat ? html`
      <div class=${`local-chat-layout${xrayOpen ? ' with-xray' : ''}`}>
        <div class="local-chat-room">${localChatContent}</div>
        ${canInspect && xrayOpen ? html`<${ThoughtXray} key=${revision} live=${stale ? null : live} overview=${overview} onMemory=${setMemoryId} inspecting=${Boolean(memoryId)} />` : null}
      </div>
    ` : genericContent}
  <//>
  ${!invalidated && preview ? html`<${Modal} wide class="feed-lightbox" title=${t('Chat image', '聊天图片')} onClose=${() => setPreview(null)}>
    <img src=${preview.url} alt=${preview.label} />
  <//>` : null}
  ${!invalidated && fileReader && readingFile?.view === activeView.id ? html`<${TextDetailModal}
    instanceId=${instance.instanceId}
    file=${readingFile}
    overview=${overview}
    onClose=${() => setReadingFile(null)} />` : null}
  ${!invalidated && memoryId ? html`<${MemoryDetailModal} id=${memoryId} onSelectMemory=${setMemoryId} onClose=${() => setMemoryId('')} />` : null}`;
}

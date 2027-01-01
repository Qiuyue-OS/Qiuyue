import { imageToken } from '../media-reference.js';
import { Choice } from '../choice.js';
import { useId } from 'preact/hooks';
import { api, html, Modal, PageTitle, t, time, useLayoutEffect, useMediaQuery, useMemo, useRef, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { openExternalUrl } from '../desktop-bridge.js';
import { numberedFields, TechnicalDetails } from '../technical-details.js';
import { MessagePart } from '../message-part.js';
import { useUnsavedChanges } from '../navigation.js';
import { useCurrentLive, useForgetRevision } from './chronicle.js';
import { runtimeState } from '../runtime-state.js';
import { buildLocalChatInstance } from './apps.js';
import { composerRequest, LocalChatComposer, ReplyStatus, ThoughtXray, useChatScroll } from '../local-chat.js';
import { computeRoomReplyStatus } from '../reply-status.js';
import { MemoryDetailModal } from '../memory-modals.js';
import { nonempty, ReadNotice, sameConversation, useProjection, validConversation, validTime } from '../projection.js';

const chatType = type => ({
  private: t('Private', '私聊'), group: t('Group', '群聊'), channel: t('Channel', '频道'), thread: t('Thread', '话题'),
})[type] || t('Conversation', '对话');
const nameOf = (name, ...ids) => nonempty(name) && !ids.includes(name) && !/^\d{8,}$/.test(name)
  && !/^[a-z]+:[^\s]+:/i.test(name) ? name : '';
const platformName = ({ platform, label }) => platform === 'local' ? t('Local', '本地') : label || t('Chat app', '聊天应用');
const waiting = status => ['unknown', 'partial', 'pending'].includes(status);
const verifyLabel = () => t('Needs verification', '待核实');

function speaker(message, identity, local) {
  if (message.speakerRole === 'resident') return identity;
  const name = nameOf(message.speakerName, message.speakerRef);
  if (local && message.speakerRole === 'owner') return name || t('You', '我');
  return name || t('Participant', '会话成员');
}

function snippet(room, identity) {
  const last = room.snippet;
  if (!last) return t('No messages yet', '还没有消息');
  if (last.deliveryState === 'pending') return t('Sending…', '发送中…');
  if (waiting(last.deliveryState)) return verifyLabel();
  if (last.deliveryState === 'failed') return t('Failed to send', '发送失败');
  const summary = last.imageOnly && last.hasMedia
    ? t('[Image]', '[图片]') : last.text || (last.hasMedia ? t('[Attachment]', '[附件]') : '');
  if (!summary) return t('Message recorded', '有消息记录');
  const local = room.capabilities?.canSend === true && !room.readOnly;
  if (room.chatType === 'private') {
    if (local && last.speakerRole === 'owner') return t('You: ', '我：') + summary;
    if (local && last.speakerRole === 'resident' || !local && last.speakerRole === 'peer') return summary;
  }
  return speaker(last, identity, local) + t(': ', '：') + summary;
}

function conversationImage(room, url, avatar = false) {
  if (typeof url !== 'string') return;
  const match = /^\/api\/conversations\/([\w-]+)\/images\/(avatar-(?:user|group)-(?:id|event)-[\w-]{1,256}|(?:event|card)-\d+-\d)-[a-f0-9]{32}$/.exec(url);
  if (match && match[1] === room.key && match[2].startsWith('avatar-') === avatar) return url;
}

function Face({ name, resident, group, room, item }) {
  const [failed, setFailed] = useState(null);
  const url = !resident && conversationImage(room, item ? item.avatarUrl : room.avatarUrl, true);
  return html`<span aria-hidden="true" class="conversation-face">
    ${url && url !== failed
      ? html`<img key=${url} src=${url} loading="lazy" alt="" onError=${() => setFailed(url)} />`
      : resident && /^(秋月|qiuyue)$/i.test(name)
      ? html`<img src="/app/life/portrait.webp" alt="" />`
      : group ? html`<${Icon} name="people" />` : [...name][0]}
  </span>`;
}

// Number otherwise indistinguishable rooms for this page only.
// Display labels never participate in selection, authorization, or dispatch.
function describe(room, platform, identity, roomNumbers, duplicated) {
  const alias = nameOf(room.accountAlias, room.instanceId, room.accountId);
  const n = room.accountNumber;
  const numbered = n ? t(`Account ${n}`, `账号 ${n}`) : '';
  const account = alias && duplicated && numbered ? `${alias} · ${numbered}` : alias || numbered;
  const resident = room.capabilities?.canSend === true && !room.readOnly && room.chatType === 'private';
  const group = room.chatType !== 'private';
  let title = nameOf(room.displayName, room.instanceId, room.accountId, room.roomId, room.conversationRef);
  if (!title && resident && room.pinned) title = identity;
  if (!title && !group) title = nameOf(room.fallbackName, room.roomId, room.accountId);
  if (!title) {
    if (!roomNumbers.has(room.key)) roomNumbers.set(room.key, roomNumbers.size + 1);
    title = `${chatType(room.chatType)} ${roomNumbers.get(room.key)}`;
  }
  const meta = [platform, account, chatType(room.chatType)].filter(Boolean).join(' · ');
  return { room, title, resident, group, platform, meta };
}

function composerAccounts(onboarding) {
  const accounts = new Map();
  const add = instance => {
    const key = JSON.stringify([instance.account.platform, instance.accountId]);
    accounts.set(key, accounts.has(key) ? null : instance);
  };
  for (const composer of onboarding?.composers ?? []) {
    if (!composer.binding || !composer.accountId || !composer.platform || !composer.instanceId) continue;
    add({ appId: composer.appId, instanceId: composer.instanceId, accountId: composer.accountId,
      account: { platform: composer.platform, accountId: composer.accountId },
      settings: { defaultRoom: composer.defaultRoom, defaultSenderName: composer.defaultSenderName }, composer });
  }
  // Older Local Chat manifests do not declare the composer protocol.
  for (const item of onboarding?.localChatInstances ?? []) {
    if (!item.enabled || !item.accountId || onboarding.composers?.some(c => c.instanceId === item.instanceId)) continue;
    const instance = buildLocalChatInstance(onboarding, item.instanceId);
    if (instance) add(instance);
  }
  return [...accounts.values()].filter(Boolean);
}

function composerTarget(overview, room) {
  if (room.readOnly !== false || room.capabilities?.canSend !== true
    || !['private', 'group'].includes(room.chatType) || !/^[a-zA-Z0-9_-]{1,64}$/.test(room.roomId)) return null;
  return composerAccounts(overview.onboarding).find(instance => instance.instanceId === room.instanceId
    && instance.account.platform === room.platform && instance.accountId === room.accountId
    && (room.chatType !== 'group' || instance.composer?.groups !== false)) ?? null;
}

// Never let a reused key transfer a draft to a different instance or room.
const draftKey = room => JSON.stringify([room.key, room.instanceId, room.conversationRef]);

// The mobile page heading receives focus when the room opens. Only the
// enclosing summary itself should respond to keyboard disclosure commands.
function keepHeadingClosed(event) {
  if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
}

function ConversationsHeading() {
  return html`<${PageTitle}>${t('Conversations', '对话')}<//>`;
}

function NewChatGroup({ accounts, locked, setCreating, cancel, created }) {
  const [title, setTitle] = useState('');
  const [id, setId] = useState(accounts[0].instanceId);
  const [error, setError] = useState('');
  const account = accounts.find(item => item.instanceId === id);
  const multiplePlatforms = new Set(accounts.map(item => item.account.platform)).size > 1;
  const pending = useRef(null);
  const name = useRef(null);
  useLayoutEffect(() => {
    name.current?.focus();
    return () => pending.current?.abort();
  }, []);
  const submit = async event => {
    event.preventDefault();
    if (!account || !title.trim() || locked || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setCreating(true);
    setError('');
    try {
      const { url, binding } = composerRequest(account);
      const result = await api(url + '/groups', {
        method: 'POST', signal: controller.signal, sensitive: true,
        body: { accountId: account.accountId, title: title.trim(), binding },
      });
      if (!nonempty(result?.key)) throw new Error();
      if (!controller.signal.aborted) created(result.key);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.status === 501
        ? t('Update and reload the chat app to create groups.', '请更新并重载聊天应用后再建群。')
        : t('Could not confirm creation. Check the conversation list before trying again.', '未能确认建群结果，请先查看会话列表再重试。'));
    } finally {
      pending.current = null;
      setCreating(false);
    }
  };
  return html`<form class="new-local-group" onSubmit=${submit}
    onKeyDown=${event => { if (!locked && event.key === 'Escape' && !event.isComposing) cancel(); }}>
    ${accounts.length > 1 && html`<${Choice} mode="search" compact disabled=${locked} value=${id}
      aria-label=${t('Chat account', '聊天账号')} onChange=${event => setId(event.currentTarget.value)}>
      ${accounts.map(item => html`<option key=${item.instanceId} value=${item.instanceId}>${multiplePlatforms ? item.account.platform + " · " + item.accountId : item.accountId}</option>`)}
    <//>`}
    <input type="text" ref=${name} maxlength="64" autocomplete="off" value=${title} disabled=${locked}
      aria-label=${t('Group name', '群聊名称')} placeholder=${t('Group name', '群聊名称')}
      onInput=${event => setTitle(event.currentTarget.value)} />
    ${error && html`<div role="alert" class="error small">${error}</div>`}
    <div class="row">
      <button type="button" class="ghost tiny" disabled=${locked} onClick=${cancel}>${t('Cancel', '取消')}</button>
      <button type="submit" class="primary tiny" disabled=${locked || !title.trim() || !account}>${t('Create group', '创建群聊')}</button>
    </div>
  </form>`;
}

function ConversationList({ showHeading, filters, update, platforms, rows, selected, select, data, drafts, identity, locked,
  listRef, onOpenLocalChat, localReady, accounts, setCreating, created }) {
  const { q, type, platform } = filters;
  const filtered = q || type !== 'all' || platform !== 'all';
  const [adding, setAdding] = useState(false);
  const trigger = useRef(null);
  const canAdd = accounts.length > 0 && Boolean(data.page);
  const cancel = () => { setAdding(false); trigger.current?.focus(); };
  return html`<aside class="conversation-list" aria-label=${t('Conversations', '对话')}>
    <div class="conversation-filters">
      <div class="row between wrap">
        ${showHeading && html`<${ConversationsHeading} />`}
        ${canAdd && html`<button class="ghost tiny new-group-toggle" type="button" ref=${trigger}
          disabled=${locked} aria-expanded=${adding} onClick=${() => setAdding(!adding)}>
          <${Icon} name="plus" />${accounts.some(item => item.account.platform !== 'local') ? t('New group', '新建群聊') : t('New local group', '新建本地群聊')}
        </button>`}
      </div>
      ${adding && canAdd ? html`<${NewChatGroup} accounts=${accounts} locked=${locked} setCreating=${setCreating}
        cancel=${cancel} created=${key => { setAdding(false); created(key); }} />` : html`
      <div class="row conversation-search">
        <label class="search-field"><${Icon} name="search" />
          <input type="search" maxlength="100" autocomplete="off" value=${q} disabled=${locked}
            aria-label=${t('Find conversations', '搜索会话')} placeholder=${t('Search', '搜索会话')}
            onInput=${event => update({ ...filters, q: event.currentTarget.value })} />
        </label>
        <${Choice} mode="search" compact value=${platform} aria-label=${t('Platform', '筛选平台')} disabled=${locked}
          onChange=${e => update({ ...filters, platform: e.currentTarget.value })}>
          <option value="all">${t('All platforms', '全部平台')}</option>
          ${platforms.map(item => html`<option key=${item.platform} value=${item.platform}>${platformName(item)}</option>`)}
        <//>
      </div>
      <div class="conversation-types" role="group" aria-label=${t('Chat type', '会话类型')}>
        ${['all', 'private', 'group'].map(id => html`<button key=${id} class="ghost" type="button" aria-pressed=${type === id}
          disabled=${locked} onClick=${() => update({ ...filters, type: id })}>${id === 'all' ? t('All', '全部') : chatType(id)}</button>`)}
      </div>`}
    </div>
    <div ref=${listRef} class="conversation-rows">
      ${!data.page ? html`<${ReadNotice} error=${data.error} retry=${data.reload} />` : rows.length ? rows.map(row => {
        const { room, title, meta } = row;
        return html`<button key=${room.key} type="button" class="conversation-row" aria-pressed=${selected === room.key}
          disabled=${locked} onClick=${() => { setAdding(false); select(room.key); }}>
          <${Face} name=${title} resident=${row.resident} group=${row.group} room=${room} />
          <span class="conversation-lines">
            <span class="conversation-title"><strong dir="auto">${title}</strong>
              ${room.pinned && row.resident && html`<span class="pinned">${t('Pinned', '置顶')}</span>`}
              ${room.lastAt && html`<time title=${time(room.lastAt)}>${time(room.lastAt, false)}</time>`}
            </span>
            <small>${meta}</small>
            <span class="conversation-snippet" dir="auto">${drafts.has(draftKey(room))
              ? html`<b>${t('Draft', '草稿')}</b>` : snippet(room, identity)}</span>
          </span>
        </button>`;
      }) : html`<div class="read-notice"><p>${filtered ? t('No matching conversations', '没找到匹配的对话') : t('No conversations yet', '暂无对话')}</p>
        ${filtered ? html`<button class="ghost tiny" onClick=${() => update(defaults)}>${t('Reset filters', '清除筛选')}</button>`
          : html`<a href="#/apps">${t('Apps & accounts', '应用与账号')}</a>`}</div>`}
      ${data.page?.hasMore ? html`<button type="button" class="ghost" onClick=${data.more} disabled=${data.loading}>
        ${t('More conversations', '更多对话')}</button>` : null}
      ${data.error?.status === 404 && localReady ? html`<button class="ghost" onClick=${onOpenLocalChat}>
        <${Icon} name="chat" />${t('Open Local Chat', '打开本地对话')}</button>` : null}
    </div>
  </aside>`;
}

// Only accept URLs supplied with this message. Never follow a platform
// attachment, an arbitrary same-origin route or another instance's media.
function mediaUrl(media, room, item) {
  if (media?.available !== true || typeof media.url !== 'string') return;
  const { url, kind } = media;
  const composer = room.readOnly === false && room.capabilities?.canSend === true;
  if (kind === 'image' && conversationImage(room, url)) return url;
  const delivered = item.speakerRole === 'resident' && item.delivery?.status === 'success' && !item.delivery.needsVerification;
  if (kind === 'drawing' && delivered && (composer || room.capabilities?.canPreviewDrawings === true)
    && /^\/api\/gallery\/drawing%3A[0-9a-f-]{36}\/image\?thumbnail=true$/i.test(url)) return url;
  if (!composer) return;
  const match = /^\/api\/apps\/([a-z0-9_-]+)\/(local-chat|composer)\/media\/([^/]+)$/.exec(url);
  if (!match || match[1] !== room.instanceId || (match[2] === 'local-chat' && room.platform !== 'local')) return;
  const file = match[3];
  if (delivered && kind === 'voice' && /^[a-z][a-z0-9_-]{0,63}%3A[0-9a-f-]{36}$/i.test(file)) return url;
  if (delivered && kind === 'image' && /^resource%3A[0-9a-f-]{36}$/i.test(file)) return url;
  if (kind === 'image' && item.speakerRole !== 'resident' && room.capabilities?.canUpload !== false && imageToken.test(file)) return url;
}

function Attachment({ url, kind }) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const unavailable = () => setFailed(true);
  if (!url || failed) {
    const [icon, label] = {
      image: ['gallery', t('Image unavailable', '图片暂时无法查看')],
      drawing: ['gallery', t('Drawing unavailable', '画作暂时无法查看')],
      voice: ['pulse', t('Voice message unavailable', '语音暂时无法播放')],
      audio: ['pulse', t('Audio unavailable', '音频暂时无法播放')],
      video: ['play', t('Video unavailable', '视频暂时无法播放')],
    }[kind] || ['attachment', t('Attachment unavailable', '附件不可预览')];
    return html`<span class="small muted message-unavailable"><${Icon} name=${icon} />${label}</span>`;
  }
  if (kind === 'voice') return html`<audio src=${url} controls preload="none"
    aria-label=${t('Voice message', '语音消息')} onError=${unavailable}></audio>`;
  const label = kind === 'drawing' ? t('Drawing', '画作') : t('Chat image', '聊天图片');
  return html`<button class="local-chat-image" type="button" onClick=${() => setOpen(true)}
    aria-label=${t(`Enlarge ${label}`, `放大查看${label}`)}>
    <img src=${url} loading="lazy" alt=${label} onError=${unavailable} />
  </button>
  ${open && html`<${Modal} wide class="feed-lightbox" title=${label} onClose=${() => setOpen(false)}>
    <img src=${url} alt=${label} onError=${unavailable} />
  <//>`}`;
}

function MessageMedia({ item, room }) {
  if (!Array.isArray(item.media) || !item.media.length) return null;
  return html`<div class="local-chat-media">${item.media.map((media, i) => {
    const url = mediaUrl(media, room, item);
    return html`<${Attachment} key=${`${i}:${url}`} kind=${media?.kind} url=${url} />`;
  })}</div>`;
}

function Thumbnail({ room, path }) {
  const [failed, setFailed] = useState(null);
  const url = conversationImage(room, path);
  return url && url !== failed
    ? html`<img class="message-thumbnail" src=${url} loading="lazy" alt="" onError=${() => setFailed(url)} />` : null;
}

function SharedPost({ card, room }) {
  let link;
  try {
    const url = new URL(card.url);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash) link = url;
  } catch { /* A card can have a title without an external destination. */ }
  const body = html`<${Thumbnail} room=${room} path=${card.imageUrl} />
    <span class="message-card-body">
      ${card.source && card.source !== card.title && html`<small dir="auto">${card.source}</small>`}
      <strong dir="auto">${card.title}</strong>
      ${card.description && card.description !== card.title && html`<span dir="auto">${card.description}</span>`}
      ${link && html`<small class="message-card-link" dir="ltr">${link.hostname} ↗</small>`}
    </span>`;
  return link
    ? html`<button type="button" class="message-card" onClick=${() => openExternalUrl(link.href)}>${body}</button>`
    : html`<div class="message-card">${body}</div>`;
}

function Quote({ reply, room }) {
  if (!reply) return null;
  const name = nameOf(reply.speakerName, reply.id);
  return html`<blockquote class="message-quote">
    <${Thumbnail} room=${room} path=${reply.imageUrl} />
    <span>
      ${name && html`<strong dir="auto">${name}</strong>`}
      ${reply.needsVerification && html`<strong class="warn-text">${t('Delivery unconfirmed', '发送结果待核实')}</strong>`}
      <span dir="auto">${reply.imageOnly ? t('[Image]', '[图片]') : reply.text || t('Quoted message unavailable', '引用内容不可用')}</span>
    </span>
  </blockquote>`;
}

function Receipt({ item, group, inspecting }) {
  const delivery = item.delivery;
  const pending = delivery?.status === 'pending' && !delivery.needsVerification;
  const verify = delivery?.needsVerification || !pending && waiting(delivery?.status);
  const failed = delivery?.status === 'failed';
  if (!inspecting && !pending && !failed && !verify) return null;
  const ids = kind => [...new Set(item.parts?.filter(part => part.kind === kind && part.id).map(part => part.id))];
  const outcome = verify ? verifyLabel() : pending ? t('Sending…', '发送中…') : failed ? t('Send failed', '发送失败')
    : delivery?.status === 'success' ? t('Receipt recorded', '有回执') : '';
  const summary = html`${inspecting && html`<time dateTime=${new Date(item.at).toISOString()}>${time(item.at)}</time>`}
    ${outcome && html`<span class=${verify || failed ? 'verify' : ''}>${outcome}</span>`}`;
  return html`<div class="message-record">
    <${TechnicalDetails} group=${group} summary=${summary} fields=${[
      [t('Record ID', '记录编号'), item.id], [t('Speaker', '发言人标识'), item.speakerRef],
      [t('Quoted message ID', '引用消息编号'), item.replyTo?.id],
      ...numberedFields(t('Mentioned account', '提及账号'), ids('mention')),
      ...numberedFields(t('Emoji ID', '表情编号'), ids('face')),
      [t('Action ID', '行动编号'), delivery?.actionId], [t('Result', '结果'), delivery?.status],
    ]} />
    ${verify && html`<a href="#/workbench/health/receipts">${t('Check receipts', '核查回执')}</a>`}
  </div>`;
}

// A peer's name is not evidence that two messages came from the same person.
function sameSpeaker(a, b) {
  if (a.speakerRole !== b.speakerRole) return false;
  if (a.speakerRef || b.speakerRef) return a.speakerRef === b.speakerRef && a.speakerName === b.speakerName;
  return a.speakerRole !== 'peer' && a.speakerName === b.speakerName;
}

function Message({ onPerson, item, previous, identity, group, room, compactNames, inspecting }) {
  const local = room.capabilities?.canSend === true && !room.readOnly;
  const resident = item.speakerRole === 'resident';
  const right = local ? item.speakerRole === 'owner' : resident;
  const placeholder = item.media?.length && item.imageOnly;
  const name = speaker(item, identity, local);
  const date = new Date(item.at);
  const stamp = !previous || item.at - previous.at >= 600_000 || date.toDateString() !== new Date(previous.at).toDateString();
  const joined = compactNames && !stamp && sameSpeaker(previous, item);
  const label = `${name} · ${date.toLocaleString(t('en-US', 'zh-CN'))}`;
  return html`${stamp && html`<time class="thread-stamp" dateTime=${date.toISOString()}>${time(item.at, false)}</time>`}
    <article class=${`conversation-message${right ? ' mine' : ''}${joined ? ' joined' : ''}`}
      data-message=${item.id} aria-label=${label} title=${label}>
      ${!right && !joined && (onPerson && item.speakerRole === 'peer' && nonempty(item.speakerRef)
        ? html`<button class="ghost speaker-profile" type="button" onClick=${() => onPerson(item.speakerRef)}
          aria-label=${t(`View impressions of ${name}`, `查看对${name}的印象`)}>
          <${Face} name=${name} room=${room} item=${item} /></button>`
        : html`<${Face} name=${name} resident=${resident} room=${room} item=${item} />`)}
      <div class="message-content">
        ${!compactNames && !joined && html`<strong class="message-author" dir="auto">${name}</strong>`}
        <${Quote} reply=${item.replyTo} room=${room} />
        ${item.text && !placeholder && html`<div class="conversation-bubble" dir="auto">${item.parts?.length
          ? item.parts.map((part, i) => html`<${MessagePart} key=${i} part=${part} />`) : item.text}</div>`}
        ${item.cards?.map((card, i) => html`<${SharedPost} key=${i} card=${card} room=${room} />`)}
        <${MessageMedia} item=${item} room=${room} />
        ${!item.text && !item.media?.length && !item.cards?.length && !item.replyTo && (!item.delivery || item.delivery.status === 'success') && html`<span class="small muted">${t('Message unavailable', '消息内容不可用')}</span>`}
        <${Receipt} item=${item} group=${group} inspecting=${inspecting} />
      </div>
    </article>`;
}

const defaults = { q: '', platform: 'all', type: 'all' };

function Thread({ preview, primaryChat, discussion, onPerson, mobileThread, focusHeader, row, revision, back, overview, live, reloadList, drafts, positions, identity,
  onDirty, locks, invalidate, loaded }) {
  const { title, meta, room, platform } = row;
  const group = useId();
  const info = useId();
  const [xray, setXray] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [privateName, setPrivateName] = useState(() => drafts.get(draftKey(room))?.senderName);
  const [memoryId, setMemoryId] = useState('');
  const [error, setError] = useState('');
  const [sent, setSent] = useState(null);
  const header = useRef(null);
  const { sending, reading } = locks;
  const locked = sending || reading || locks.blocked;
  // A fresh thread can mount before a previous editor receives its receipt.
  const pendingAtEntry = useRef(sending);
  if (!sending) pendingAtEntry.current = false;
  const path = `/api/conversations/${encodeURIComponent(room.key)}/messages?` + new URLSearchParams({ limit: preview ? '4' : '40', revision });
  // Recheck the binding before each step, including after a slow upload.
  const verifyTarget = async () => {
    const current = await api(path, { sensitive: true });
    if (current?.revision !== revision || current.conversation?.readOnly !== false || !sameConversation(room, current.conversation)) {
      throw Object.assign(new Error(), { status: 409 });
    }
  };
  const history = useProjection({
    path, history: true, overview,
    validate: data => data.revision === revision && sameConversation(room, data.conversation)
      && room.readOnly === data.conversation.readOnly && data.items.every(item => nonempty(item?.id) && validTime(item.at)
        && ['owner', 'resident', 'peer'].includes(item.speakerRole)),
    onInvalid: invalidate, onChange: loaded,
  });
  const { page } = history;
  const items = page?.items ?? [];
  const scroll = useChatScroll(positions, room.key, items.at(-1)?.id);
  const instance = composerTarget(overview, room);
  const canChat = instance && page && runtimeState(overview, live).ready;
  const canInspect = canChat && room.capabilities.canXray === true && instance.composer?.xray !== false;
  // A polled command channel can stay ready while the stream that supplied
  // this memory is disconnected. Never reopen its ID on the next snapshot.
  const inspectingLive = canInspect && xray && live?.connected;
  useLayoutEffect(() => {
    if (!inspectingLive) setMemoryId('');
  }, [inspectingLive]);
  useLayoutEffect(() => {
    if (!focusHeader) return;
    const target = mobileThread ? header.current?.querySelector('h1') : header.current;
    target?.focus?.({ preventScroll: true });
  }, []);
  const local = room.capabilities?.canSend === true && !room.readOnly;
  const owners = items.filter(item => item.speakerRole === 'owner');
  const compactNames = local && !row.group && !items.some(item => item.speakerRole === 'peer')
    && owners.every(owner => sameSpeaker(owners[0], owner));
  const last = items.at(-1);
  const status = page ? computeRoomReplyStatus({
    overview, live, instance, roomId: room.roomId, roomType: room.chatType, conversationRef: room.conversationRef, lastSent: sent,
  }) : null;
  // Only offer a conversation starter for a drawing actually delivered to
  // this private thread. Operator gallery access alone is not a share.
  const shared = preview && canChat && compactNames
    ? items.flatMap(item => (Array.isArray(item.media) ? item.media : []).filter(media => media?.kind === 'drawing')
      .map(media => mediaUrl(media, room, item))).filter(Boolean).join(' ') : '';
  const setShared = discussion?.setShared;
  useLayoutEffect(() => {
    setShared?.(shared);
    return () => setShared?.('');
  }, [setShared, shared]);
  const needsCheck = last?.delivery?.needsVerification || waiting(last?.delivery?.status);
  const showStatus = status && !error && !needsCheck && !['idle', 'replied'].includes(status.kind)
    && (instance || status.href || status.kind === 'silent');
  const sentMessage = result => {
    setSent(result);
    scroll.latest();
    reloadList();
    history.reload();
  };
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const shown = preview ? items.slice(-1) : query ? items.filter(item => [item.text, item.replyTo?.text,
    ...(item.parts ?? []).flatMap(part => [part.kind === 'mention' && part.id ? '@' + part.id : part.id, part.name]),
    ...(item.cards ?? []).flatMap(card => [card.source, card.title, card.description])].some(text =>
    text?.toLowerCase().includes(query.trim().toLowerCase()))) : items;
  const nickname = canChat && !row.group && !preview && html`<label class="thread-nickname">
    ${t('My nickname in this chat', '我在本次对话中的昵称')}
    <input type="text" maxlength="64" autocomplete="off" disabled=${locked}
      value=${privateName ?? instance.settings.defaultSenderName} placeholder=${instance.settings.defaultSenderName || t('You', '我')}
      onInput=${event => setPrivateName(event.currentTarget.value)} />
  </label>`;
  return html`<section data-primary-chat=${primaryChat && !preview ? '' : undefined} class=${`conversation-thread${xray && canInspect ? ' inspecting' : ''}`} aria-label=${title}>
    ${!preview && html`<header class="thread-head">
      <button class="icon ghost conversation-back" aria-label=${t('Back to conversations', '返回对话列表')}
        disabled=${locked} onClick=${back}><${Icon} name="previous" /></button>
      <${Face} name=${title} resident=${row.resident} group=${row.group} room=${room} />
      <div class="conversation-lines" ref=${header} tabindex="-1"
        title=${nickname ? t('My nickname, conversation details and receipts', '我的昵称、对话信息与回执')
          : t('Conversation details, timestamps and receipts', '对话信息、消息时间与回执')}>
        <${TechnicalDetails} group=${info} onExpand=${setInspecting} beforeFields=${nickname}
          summary=${html`${mobileThread ? html`<h1 tabindex="-1" dir="auto" onKeyDown=${keepHeadingClosed}>${title}</h1>` : html`<h2 dir="auto">${title}</h2>`}<small>${meta}</small>`}
          fields=${[[t('Instance', '实例标识'), room.instanceId], [t('Account', '账号标识'), room.accountId],
            [t('Conversation', '会话标识'), room.conversationRef]]} />
      </div>
      <button class="icon ghost" aria-pressed=${search} aria-label=${t('Search loaded messages', '搜索已加载的消息')}
        onClick=${() => { setQuery(''); setSearch(!search); setXray(false); }}><${Icon} name="search" /></button>
      ${canInspect && html`<button type="button" class="ghost tiny local-chat-xray-toggle" aria-expanded=${xray}
        aria-label=${t('Thought X-Ray', '思考透视')} onClick=${() => setXray(!xray)}>
        <${Icon} name="pulse" /><span>${t('Thought X-Ray', '思考透视')}</span>
      </button>`}
    </header>`}
    <div class="thread-body">
      ${search && html`<input type="search" class="thread-search" autoFocus value=${query}
        aria-label=${t('Search loaded messages', '搜索已加载的消息')} placeholder=${t('Search loaded messages', '搜索已加载的消息')}
        onInput=${e => setQuery(e.currentTarget.value)} />`}
      ${showStatus && html`<${ReplyStatus} status=${status} busy=${live?.status?.busy} />`}
      ${!page ? html`<${ReadNotice} error=${history.error} retry=${history.reload} />`
        : html`<div class="thread-middle">
          <div class="thread-stream" role="log" tabindex="0" aria-label=${t('Messages', '聊天记录')}
            ref=${scroll.ref} onScroll=${scroll.remember}>
            <div class="thread-timeline">
              ${!preview && page.hasMore && html`<button type="button" class="ghost tiny thread-more" disabled=${history.loading}
                onClick=${history.more}>${t('Earlier messages', '更早的消息')}</button>`}
              ${shown.length ? shown.map((item, index) => html`<${Message} onPerson=${onPerson} key=${item.id} item=${item} previous=${shown[index - 1]}
                identity=${identity} group=${group} room=${room} compactNames=${compactNames} inspecting=${inspecting} />`)
                : preview ? html`<p class="muted">${t(`Say hello to ${identity}.`, `和${identity}打个招呼吧。`)}</p>`
                : html`<div class="read-notice">${query ? t('No matches in loaded messages', '已加载的消息中没有匹配内容')
                  : canChat && row.group ? t(`Switch speakers below to chat with ${identity} as different group members.`, `在下方切换发言人，扮演不同群友和${identity}聊天。`)
                  : t('No messages yet', '暂无消息')}</div>`}
            </div>
          </div>
          ${scroll.away && html`<button class="thread-latest tiny" onClick=${scroll.latest}>↓ ${t('Latest', '回到最新')}</button>`}
        </div>`}
      ${pendingAtEntry.current ? html`<p class="read-notice" role="status">${t('Waiting for the send result…', '正在等待发送结果…')}</p>`
        : canChat ? html`<div class="thread-dock">
        <${LocalChatComposer} compact starter=${discussion?.starter} privateName=${privateName} showSender=${!compactNames} roomId=${room.roomId} group=${row.group} instance=${instance}
          draftKey=${draftKey(room)} drafts=${drafts} onDirty=${onDirty} ...${locks}
          canUpload=${room.capabilities.canUpload === true && instance.composer?.imageUploads !== false} conversationRef=${room.conversationRef} verifyTarget=${verifyTarget}
          onInvalid=${invalidate} onSent=${sentMessage} error=${error} setError=${setError} />
      </div>` : page ? html`<footer class="thread-readonly"><${Icon} name="memory" />
        ${instance ? t('Start the service to chat', '启动服务后即可聊天') : t(`Read only · ${platform}`, `仅供查看 · ${platform}`)}
      </footer>` : null}
    </div>
    ${canInspect && xray && html`<${ThoughtXray} live=${live} overview=${overview} onMemory=${setMemoryId} inspecting=${Boolean(memoryId)} />`}
    ${inspectingLive && memoryId && html`<${MemoryDetailModal} id=${memoryId} onSelectMemory=${setMemoryId} onClose=${() => setMemoryId('')} />`}
  </section>`;
}

function draftSession(setDirty) {
  const drafts = new Map();
  return { drafts, revision: null, setDirty, clear() { drafts.clear(); setDirty(false); } };
}

// One in-memory draft map for Now and Conversations. No private text,
// attachments or actor identifiers are persisted in browser storage.
export function useConversationDrafts(overview, live, denied) {
  const revision = useForgetRevision(overview, live);
  const valid = !denied && overview.config.valid;
  const composerBindings = JSON.stringify(overview.onboarding?.composers?.map(instance => instance.binding));
  const [dirty, setDirty] = useState(null);
  const session = useMemo(() => {
    const id = Symbol();
    const update = value => setDirty(current => value ? id : current === id ? null : current);
    return { id, ...draftSession(update) };
  }, [valid, overview.config.hash, overview.forgetRevision?.dbId, revision, composerBindings]);
  useUnsavedChanges(dirty === session.id, '', true);
  return session;
}

// Keep only unsent edits and their navigation guard through a failed poll.
// Unmounting Directory aborts its reads, closes private views and retires
// the composer. Recovery must read both the directory and the target again.
function DraftScope({ stale, draftSession: session, ...props }) {
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState(false);
  const { drafts } = session;
  // A confirmed departure during an upload or send explicitly discards
  // drafts. Never put the in-flight message back in a fresh composer.
  const pending = useRef(false);
  pending.current = sending || reading;
  useLayoutEffect(() => () => {
    if (pending.current) session.clear();
  }, [session]);
  useUnsavedChanges(sending || reading, sending
    ? t('Delivery is unconfirmed. Leave and discard drafts? Check the conversation before resending.',
      '发送结果待核实。确定离开并放弃草稿？请先核对记录再决定是否重发。')
    : t('Discard unsent drafts and leave conversations?', '离开对话并放弃未发送的草稿？'));
  if (stale) return html`${!props.preview && html`<${ConversationsHeading} />`}<p class="read-notice" role="status">${t('Waiting for a fresh status.', '正在等待最新状态。')}</p>`;
  const checkDrafts = page => {
    if (session.revision !== page.revision) drafts.clear();
    session.revision = page.revision;
    for (const room of page.items) {
      const key = draftKey(room);
      const draft = drafts.get(key);
      if (draft && (!composerTarget(props.overview, room) || (draft.images.length && room.capabilities.canUpload !== true))) {
        drafts.delete(key);
      }
    }
    session.setDirty(drafts.size > 0);
  };
  return html`<${Directory} ...${props} drafts=${drafts} onDirty=${session.setDirty} checkDrafts=${checkDrafts}
    locks=${{ sending, setSending, reading, setReading }} />`;
}

function Directory({ preview, discussion, onPerson, overview, live, subtab, onOpenLocalChat, invalidate, loaded, preferences,
  drafts, onDirty, checkDrafts, locks }) {
  const [filters, update] = useState(preferences.filters);
  const [choice, choose] = useState(preferences.choice);
  const [creating, setCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState('');
  const locked = locks.sending || locks.reading || creating;
  const positions = useRef(new Map()).current;
  const roomNumbers = useRef(new Map()).current;
  const listRef = useRef(null);
  const platforms = useRef([]);
  const narrow = useMediaQuery('(max-width: 760px)');
  const direct = preview || subtab === 'local';
  const mobileThread = narrow && (subtab === 'thread' || direct);
  const identity = overview.identityName || t('Digital Life', '数字生命');
  const primary = buildLocalChatInstance(overview.onboarding);
  const { q, platform, type } = filters;
  const params = new URLSearchParams(preview
    ? { platform: 'local', type: 'private', limit: String(overview.onboarding.localChatInstances.length) } : { platform, type, limit: '40' });
  if (q.trim()) params.set('q', q.trim());
  const data = useProjection({
    path: '/api/conversations?' + params, overview, delay: q ? 180 : 0, generation: createdKey,
    validate: page => Array.isArray(page.platforms) && page.platforms.every(item => nonempty(item?.platform))
      && page.items.every(room => validConversation(room) && (room.lastAt == null || validTime(room.lastAt)))
      && new Set(page.items.map(room => room.key)).size === page.items.length,
    onInvalid: status => { if (status !== 404 || preferences.available) invalidate(status); },
    onChange: page => {
      checkDrafts(page);
      preferences.available = true;
      platforms.current = page.platforms;
    },
  });
  const items = data.page?.items ?? [];
  const aliases = new Map();
  for (const room of items) {
    const alias = room.accountAlias;
    if (!aliases.has(alias)) aliases.set(alias, room.instanceId);
    else if (aliases.get(alias) !== room.instanceId) aliases.set(alias, null);
  }
  const rows = items.map(room => describe(room,
    platformName(platforms.current.find(item => item.platform === room.platform) || room),
    identity, roomNumbers, aliases.get(room.accountAlias) === null));
  const pinned = rows.find(({ room }) => room.pinned && room.platform === 'local' && room.chatType === 'private'
    && room.instanceId === primary?.instanceId && room.accountId === primary.accountId && room.roomId === primary.settings.defaultRoom);
  if (pinned && pinned !== rows[0]) rows.unshift(...rows.splice(rows.indexOf(pinned), 1));
  const selected = choice ? rows.find(row => row.room.key === choice) : direct ? pinned : pinned || rows[0];
  const open = selected && (!narrow || mobileThread);
  const previous = useRef(false);
  useLayoutEffect(() => {
    if (previous.current && !mobileThread) listRef.current?.querySelector('[aria-pressed=true]')?.focus?.({ preventScroll: true });
    previous.current = mobileThread;
  }, [mobileThread]);
  const select = (key, justCreated = false) => {
    if (locked && !justCreated) return;
    if (justCreated) {
      // Supersede any pre-creation poll and reveal the new group even if
      // the current search or platform filter would hide it.
      preferences.filters = defaults;
      update(defaults);
      setCreatedKey(key);
      if (listRef.current) listRef.current.scrollTop = 0;
    }
    preferences.choice = key;
    choose(key);
    if (narrow) location.hash = '#/conversations/thread';
  };
  const back = () => { if (!locked) location.hash = '#/conversations'; };
  const change = next => {
    if (locked) return;
    preferences.choice = '';
    preferences.filters = next;
    choose('');
    update(next);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (direct) location.hash = '#/conversations';
  };
  // A notification can be activated while another thread is selected, even
  // when the URL is already #/conversations/local. Keep drafts in the session.
  useLayoutEffect(() => {
    if (preview) return;
    const openPrimary = () => {
      if (locked) return;
      preferences.choice = '';
      preferences.filters = defaults;
      choose('');
      update(defaults);
    };
    window.addEventListener('qiuyue:open-private-chat', openPrimary);
    return () => window.removeEventListener('qiuyue:open-private-chat', openPrimary);
  }, [preview, locked]);
  const localReady = primary && runtimeState(overview, live).ready;
  const accounts = !preview && runtimeState(overview, live).ready
    ? composerAccounts(overview.onboarding).filter(item => item.composer?.groups !== false) : [];
  const detail = Boolean(open);
  // Check before the list is hidden. On a phone the thread heading replaces
  // the focused list heading when a deep link finishes loading.
  const focusHeader = (choice && choice === createdKey) || document.activeElement?.matches?.('.conversation-row')
    || (mobileThread && document.activeElement?.matches?.('.conversation-filters h1'));
  if (preview && !detail) return data.page
    ? html`<a href="#/apps">${t('Check Local Chat settings', '检查本地对话设置')}</a>`
    : html`<${ReadNotice} error=${data.error} retry=${data.reload} />`;
  return html`<div class=${preview ? 'now-preview' : `conversation-layout${detail ? ' has-detail' : ''}`}>
    ${!preview && html`<${ConversationList} showHeading=${!mobileThread || !detail} filters=${filters} update=${change} platforms=${platforms.current} rows=${rows}
      selected=${selected?.room.key} select=${select} data=${data} drafts=${drafts} identity=${identity} locked=${locked}
      listRef=${listRef} onOpenLocalChat=${onOpenLocalChat} localReady=${localReady}
      accounts=${accounts} setCreating=${setCreating} created=${key => select(key, true)} />`}
    ${detail ? html`<${Thread} primaryChat=${selected === pinned} preview=${preview} discussion=${discussion} onPerson=${onPerson} mobileThread=${mobileThread} focusHeader=${focusHeader} key=${JSON.stringify([draftKey(selected.room), data.page.revision,
      selected.room.readOnly, selected.room.capabilities?.canSend, selected.room.capabilities?.canUpload])}
      row=${selected} revision=${data.page.revision} overview=${overview} live=${live}
      reloadList=${data.reload} identity=${identity} back=${back} drafts=${drafts} positions=${positions}
      locks=${{ ...locks, blocked: creating }} onDirty=${onDirty} invalidate=${invalidate} loaded=${loaded} />`
      : html`<div class="thread-placeholder"><${Icon} name="chat" />${t('Select a conversation', '选择一个对话')}</div>`}
  </div>`;
}

export function ConversationsPage({ overview, live: snapshot, accessLost, ...props }) {
  const { live, revision } = useCurrentLive(overview, snapshot);
  if (accessLost || !overview.config.valid) return html`<${ConversationsHeading} /><${ReadNotice} error=${{ status: accessLost ? 403 : 0 }} />`;
  const scope = JSON.stringify([overview.config.hash, overview.forgetRevision?.dbId, revision]);
  return html`<${ConversationSession} key=${scope} ...${props} overview=${overview} live=${live} />`;
}

function ConversationSession(props) {
  const [dirty, setDirty] = useState(false);
  const session = useMemo(() => props.draftSession ?? draftSession(setDirty), [props.draftSession]);
  useUnsavedChanges(dirty);
  const preferences = useRef({ choice: '', filters: defaults, available: false });
  const [generation, reset] = useState(0);
  const [error, setError] = useState(null);
  const retried = useRef(false);
  const reload = () => { setError(null); reset(n => n + 1); };
  const invalidate = status => {
    // A cursor conflict invalidates the page. Recheck draft ownership against the fresh directory.
    if (status !== 409) session.clear();
    if (status === 409 && !retried.current) {
      retried.current = true;
      reload();
    } else {
      preferences.current = { choice: '', filters: defaults, available: true };
      setError({ status });
    }
  };
  if (error) return html`${!props.preview && html`<${ConversationsHeading} />`}<${ReadNotice} error=${error} retry=${reload} />`;
  return html`<${DraftScope} key=${generation} preferences=${preferences.current}
    ...${props} draftSession=${session} invalidate=${invalidate} loaded=${() => { retried.current = false; }} />`;
}

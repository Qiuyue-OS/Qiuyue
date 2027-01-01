import { useId } from 'preact/hooks';
import { api, Badge, html, t, time, useLayoutEffect, useMemo, useRef, useState } from './lib.js';
import { Icon } from './icons.js';
import { chatMediaReference } from './media-reference.js';
import { actionLabel } from './action-labels.js';
import { TechnicalDetails, numberedFields } from './technical-details.js';
import { thoughtXrayRuns, turnLimitStatus } from './reply-status.js';
import { ContextBudgetStrip } from './token-breakdown.js';

function readChatImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ filename: file.name, mimeType: file.type, url: reader.result });
    reader.onerror = () => reject(new Error(t('Could not read this image.', '无法读取这张图片。')));
    reader.readAsDataURL(file);
  });
}

export function composerRequest(instance) {
  const id = encodeURIComponent(instance.instanceId);
  const binding = instance.composer?.binding;
  return { url: `/api/apps/${id}/${binding ? 'composer' : 'local-chat'}`, binding };
}

export function LocalChatComposer({ roomId, group, instance, onSent, sending, setSending, error, setError, drafts, onDirty, reading, setReading, draftKey = roomId,
  starter, blocked = false, compact = false, privateName, showSender = false, canUpload = true, conversationRef, onInvalid, verifyTarget }) {
  const saved = drafts.get(draftKey);
  const defaultName = instance.composer?.defaultSenderName ?? instance.settings?.defaultSenderName ?? '';
  const [nicknameInput, setSenderName] = useState(saved?.senderName ?? defaultName);
  const senderName = privateName ?? nicknameInput;
  const [speaker, setSpeaker] = useState(saved?.speaker ?? 0);
  const ownerId = instance.composer?.defaultSenderId ?? 'owner';
  const [people, setPeople] = useState(() => saved?.people ?? [
    { senderId: ownerId === 'alice' ? 'alice_2' : 'alice', senderName: 'Alice' },
    { senderId: ownerId === 'bob' ? 'bob_2' : 'bob', senderName: 'Bob' },
    { senderId: ownerId, senderName: t('Me', '我') },
  ]);
  const [addressed, setAddressed] = useState(saved?.addressed ?? false);
  const [text, setText] = useState(saved?.text ?? '');
  const [images, setImages] = useState(saved?.images ?? []);
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef(null);
  // Drafts exist only inside this instance's open view. Keep each sender
  // and attachment with its room, separate from the server's message history.
  useLayoutEffect(() => {
    if (text || images.length) drafts.set(draftKey, { senderName, speaker, people, addressed, text, images });
    else drafts.delete(draftKey);
    onDirty(drafts.size > 0);
  }, [draftKey, senderName, speaker, people, addressed, text, images, drafts, onDirty]);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof el.scrollHeight !== 'number' || !el.style) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${Math.min(168, Math.max(44, el.scrollHeight))}px`;
  }, [text, roomId]);
  const picker = useRef(null);
  const busy = useRef(false);
  const disabled = blocked || reading || sending;
  useLayoutEffect(() => {
    if (!starter || disabled) return;
    starter.current = title => {
      setText(current => current || t(`About “${title}”… `, `说到《${title}》，`));
      textareaRef.current?.focus();
    };
    return () => { starter.current = null; };
  }, [starter, disabled]);
  const composing = useRef(false);
  const active = useRef(true);
  useLayoutEffect(() => () => { active.current = false; }, []);
  const person = people[speaker];
  const changePerson = (field, value) => {
    setPeople(people.map((entry, i) => i === speaker ? { ...entry, [field]: value } : entry));
    setError('');
  };
  const attach = async files => {
    if (!canUpload || disabled || busy.current || !files?.length) return;
    if (files.length + images.length > 4) return setError(t('Choose up to four images per message.', '每条消息最多选择 4 张图片。'));
    const selected = [...files];
    if (selected.some(file => !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024)) {
      return setError(t('Use PNG, JPEG, WebP or GIF images up to 5 MB each.', '仅支持 PNG、JPEG、WebP 或 GIF，每张最多 5 MB。'));
    }
    busy.current = true;
    setReading(true);
    setError('');
    try {
      const loaded = await Promise.all(selected.map(readChatImage));
      setImages(prev => [...prev, ...loaded]);
    } catch (err) { setError(err.message); }
    finally { busy.current = false; setReading(false); }
  };
  const send = async event => {
    event.preventDefault();
    if (disabled || composing.current || busy.current || (!text.trim() && !images.length)) return;
    if (!active.current || (!canUpload && images.length) || !instance.instanceId || !roomId || roomId === '*') return;
    if (!instance.composer?.binding && instance.appId !== 'local-chat') return;
    if (group && (!/^[a-zA-Z0-9_-]{1,64}$/.test(person.senderId.trim()) || !person.senderName.trim()
      || people.some((entry, i) => i !== speaker && entry.senderId.trim() === person.senderId.trim()))) {
      return setError(t('Each speaker needs a name and a unique ID using letters, digits, _ or -.', '请为每位群友填写昵称和不同的 ID，ID 仅可用英文字母、数字、_ 或 -。'));
    }
    busy.current = true;
    setSending(true);
    setError('');
    const submittedDraft = drafts.get(draftKey);
    const { url, binding } = composerRequest(instance);
    let submitted = false;
    try {
      if (verifyTarget) await verifyTarget();
      if (!active.current) return;
      const uploadTokens = [];
      for (const image of images) {
        const { token } = await api(`${url}/uploads`, {
          method: 'POST', sensitive: true,
          body: { binding, filename: image.filename, mimeType: image.mimeType, dataBase64: image.url.split(',')[1] },
        });
        if (!active.current) return;
        if (!token) throw new Error();
        uploadTokens.push(token);
      }
      if (verifyTarget && images.length) await verifyTarget();
      if (!active.current) return;
      submitted = true;
      const result = await api(url, {
        method: 'POST', sensitive: true, body: {
          binding, text: text.trim(), roomId,
          ...(group ? { roomType: 'group', addressed, senderId: person.senderId.trim(), senderName: person.senderName.trim() }
            : { roomType: 'private', ...(senderName.trim() ? { senderName: senderName.trim() } : {}) }),
          ...(uploadTokens.length ? { uploadTokens } : {}),
        },
      });
      const kind = group ? 'group' : 'private';
      const matches = conversationRef
        ? result?.ok === true && result.conversation === conversationRef && result.roomId === roomId && result.roomType === kind
        : result?.ok !== false && (!result?.roomId || result.roomId === roomId) && (!result?.roomType || result.roomType === kind);
      if (!matches || typeof result.messageId !== 'string' || !result.messageId.trim()) throw new Error();
      // Back or a failed status poll may retire this editor after dispatch.
      // A matching receipt still settles exactly the draft that was submitted.
      if (!active.current) {
        if (submittedDraft && drafts.get(draftKey) === submittedDraft) {
          drafts.delete(draftKey);
          onDirty(drafts.size > 0);
        }
        return;
      }
      setText('');
      setImages([]);
      await onSent(result);
    } catch (err) {
      if (active.current && [401, 403, 404, 409].includes(err.status)) onInvalid?.(err.status);
      if (active.current) setError(submitted
        ? t('Delivery is unconfirmed. Check the conversation before resending.', '发送结果待核实，请先查看对话记录再决定是否重发。')
        : t('Could not prepare this message. Check the room and attachments.', '未提交消息，请检查房间和附件。'));
    } finally { busy.current = false; setSending(false); }
  };
  const attachButton = canUpload ? html`<input ref=${picker} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple
      onChange=${event => { attach(event.currentTarget.files); event.currentTarget.value = ''; }} />
    <button class="ghost tiny local-chat-attach-btn" title=${t('Add images', '选图')} type="button" disabled=${disabled || images.length >= 4} onClick=${() => picker.current.click()}
      aria-label=${t(`Add images ${images.length}/4`, `选图 ${images.length}/4`)}>
      <${Icon} name=${compact ? 'gallery' : 'attachment'} />${!compact && html`<span><span class="attach-label">${t('Add images', '选图')} </span>${images.length}/4</span>`}
    </button>` : null;
  const nickname = html`<label class="local-chat-sender-pill" title=${t('Sender name (optional)', '发送者昵称（可选）')}>
      <${Icon} name="persona" />
      <input type="text" value=${senderName} maxlength="64" disabled=${disabled}
        placeholder=${t('Sender', '昵称')} aria-label=${t('Sender name', '发送者昵称')}
        onInput=${event => setSenderName(event.currentTarget.value)} />
    </label>`;
  const sendButton = html`<button type="submit" class="primary tiny local-chat-send-btn"
      aria-label=${compact ? sending ? t('Sending…', '发送中…') : t('Send', '发送') : undefined} disabled=${disabled || (!text.trim() && !images.length)}>
      ${compact ? html`<${Icon} name=${sending ? 'clock' : 'arrow'} />` : sending ? t('Sending…', '发送中…') : t('Send message', '发送消息')}
    </button>`;
  const message = html`<div class=${`local-chat-composer-fields${group ? ' group' : ''}`}>
      <textarea ref=${textareaRef} rows=${compact ? 1 : 2} value=${text} maxlength="4000" disabled=${blocked || sending}
        placeholder=${compact || !canUpload ? t('Message…', '说点什么…') : t('Write a message, drop an image or paste here…', '输入消息、拖入图片或在这里粘贴…')}
        aria-label=${t('Local chat message', '本地对话消息')}
        onpaste=${event => {
          const files = event.clipboardData?.files;
          if (files?.length) { event.preventDefault(); attach(files); }
        }}
        onInput=${event => { setText(event.currentTarget.value); if (error) setError(''); }}
        oncompositionstart=${() => { composing.current = true; }}
        oncompositionend=${() => { composing.current = false; }}
        onKeyDown=${event => {
          if (event.key !== 'Enter' || event.isComposing || composing.current || event.keyCode === 229 || event.shiftKey) return;
          if (!compact && !event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          if (!event.repeat) send(event);
        }}></textarea>
    </div>`;
  const customName = senderName.trim() && senderName.trim() !== defaultName;
  return html`<form class=${`local-chat-composer${group ? ' is-group' : ''}${dragging ? ' is-dragging' : ''}`} onSubmit=${send}
    onDragOver=${event => { event.preventDefault(); if (!dragging) setDragging(true); }}
    onDragLeave=${event => { if (event.currentTarget === event.target) setDragging(false); }}
    onDrop=${event => { event.preventDefault(); setDragging(false); attach(event.dataTransfer?.files); }}>
    ${group ? html`<div class="local-chat-group">
      <div class="row between wrap">
        <div class="local-chat-speakers" role="group" aria-label=${t('Speaker', '选择发言人')}>
          ${people.map((entry, i) => html`<button key=${i} type="button" class="ghost tiny" disabled=${disabled}
            aria-pressed=${speaker === i} title=${entry.senderName} onClick=${() => { setSpeaker(i); setError(''); }}>
            ${entry.senderName || '…'} <span class=${entry.senderName && !people.some(other => other !== entry && other.senderName === entry.senderName) ? 'mono speaker-id' : 'mono'}>(${entry.senderId})</span>
          </button>`)}
        </div>
        <label class="row small local-chat-mention-toggle"><input type="checkbox" name="addressed" checked=${addressed} disabled=${disabled}
          onChange=${event => setAddressed(event.currentTarget.checked)} />${t('@Mention', '@TA（点名）')}</label>
      </div>
      <details class="speaker-editor" open=${!compact}>
        <summary>${t('Edit speaker', '编辑发言人')}</summary>
      <div class="local-chat-identity">
        <label>${t('Sender ID', '发言人 ID')}<input name="senderId" value=${person.senderId} maxlength="64" disabled=${disabled}
          onInput=${event => changePerson('senderId', event.currentTarget.value)} /></label>
        <label>${t('Name', '昵称')}<input name="senderName" value=${person.senderName} maxlength="64" disabled=${disabled}
          onInput=${event => changePerson('senderName', event.currentTarget.value)} /></label>
      </div>
      </details>
    </div>` : null}
    ${error ? html`<p class="note error small local-chat-composer-error" role="alert">${error}</p>` : null}
    ${images.length ? html`<div class="local-chat-attachments">
      ${images.map((image, index) => html`<div key=${index}>
        <img src=${image.url} alt=${image.filename} />
        <button type="button" class="tiny" aria-label=${t(`Remove ${image.filename}`, `移除 ${image.filename}`)}
          disabled=${disabled} onClick=${() => { setImages(images.filter((_, i) => i !== index)); setError(''); }}>×</button>
      </div>`)}
    </div>` : null}
    ${compact ? html`
      ${!group && (showSender || customName) && html`<span class="current-sender">
        ${t('Sending as', '发言人')} · ${senderName.trim() || instance.settings?.defaultSenderName || t('You', '我')}
      </span>`}
      <div class="composer-line">${attachButton}${message}${sendButton}</div>` : html`
    ${message}
    <div class="local-chat-composer-bar">
      <div class="local-chat-composer-tools">
        ${attachButton}
        <span class="local-chat-target" title=${roomId}>${group ? t('Group', '群聊') : t('Private', '私聊')} · <span class="mono">${roomId}</span></span>
        ${!group && nickname}
      </div>
      <div class="local-chat-composer-submit">
        <span class="local-chat-hint">${canUpload ? t('5 MB each · Ctrl/⌘ + Enter', '每张 5 MB · Ctrl/⌘ + Enter') : 'Ctrl/⌘ + Enter'}</span>
        ${sendButton}
      </div>
    </div>
    `}
  </form>`;
}

export function LocalChatMedia({ item, instanceId, mediaRules, onPreview }) {
  const media = Array.isArray(item.media) ? item.media : item.mediaRef ? [{ ref: item.mediaRef }] : [];
  if (!media.length) return null;
  return html`<div class="local-chat-media">
    ${media.map(({ ref, filename, mimeType }, index) => {
      const reference = chatMediaReference(ref, instanceId, mediaRules);
      if (!reference) return null;
      const { url, kind } = reference;
      const mime = typeof mimeType === 'string' ? mimeType : '';
      if (kind === 'audio' || (kind === 'resource' && mime.startsWith('audio/'))) {
        return html`<audio key=${index} controls preload="none" src=${url}></audio>`;
      }
      if (kind === 'resource' && !mime.startsWith('image/')) return null;
      const drawing = kind === 'artwork';
      const label = filename || (drawing ? t('Drawing', '画作') : t('Chat image', '聊天图片'));
      return html`<button key=${index} class="local-chat-image" type="button" aria-label=${t(`Enlarge ${label}`, `放大查看 ${label}`)}
        onClick=${() => onPreview({ url, label })}>
        <img src=${drawing ? `${url}?thumbnail=true` : url} alt=${label} loading="lazy" />
      </button>`;
    })}
  </div>`;
}

export function ThoughtXray({ live, overview, onMemory, inspecting }) {
  const items = live?.connected ? live.items : undefined;
  const cards = useMemo(() => thoughtXrayRuns(items), [items]);
  const names = new Map();
  for (const item of items ?? []) if (item.source && item.sourceName) names.set(item.source, item.sourceName);
  const group = useId();
  const chat = ref => {
    const name = names.get(ref);
    if (name && name !== ref && !/^\d{8,}$/.test(name) && !ref.endsWith(':' + name)) return name;
    if (ref.includes(':group:')) return t('Group chat', '群聊');
    if (ref.includes(':private:')) return t('Private chat', '私聊');
    return t('Conversation', '对话');
  };
  const embeddingDisabled = overview?.config?.embedding?.enabled === false
    || overview?.embedding?.enabled === false;
  const limit = turnLimitStatus();
  const results = {
    acted: ['ok', t('Thought completed with action', '本轮已采取行动')],
    silent: ['', t('Chose silence', '主动保持沉默')],
    turn_limit: [limit.tone, limit.label],
    preempted: ['warn', t('Preempted by a new message', '被新消息打断重想')],
    error: ['bad', t('Execution error', '执行出错')],
    interrupted: ['warn', t('Interrupted', '已中断')],
    unknown: ['warn', t('Outcome unconfirmed', '结果待确认')],
  };
  const labels = { habits: t('Habit', '习惯'), practices: t('Practice', '惯例'), impressions: t('Impression', '印象') };
  const openMemory = memory => html`<button type="button" class="link" onClick=${() => onMemory(memory.id)}>${memory.title || t('View related memory', '查看关联记忆')}</button>`;
  return html`<aside class="thought-xray" id="thought-xray" aria-label=${t('Thought X-Ray', '思考透视窗')}>
    <header class="thought-xray-head">
      <div class="thought-xray-title"><${Icon} name="pulse" /><strong>${t('Thought X-Ray', '思考透视窗')}</strong></div>
      <p class="thought-xray-count muted small">${t('Last 5 thoughts', '最近 5 轮思考')}</p>
    </header>
    <div class="thought-xray-body">
      ${live?.connected ? html`<${ContextBudgetStrip} live=${live} />` : null}
      ${!cards.length ? html`<p class="thought-xray-empty small" role="status">${live?.connected
        ? t('No thought details yet.', '暂无思考记录。')
        : t('Connection lost. Thought X-Ray will refresh after reconnecting.', '连接已断开，思考透视窗将在重连后刷新。')}</p>` : null}
      ${cards.map(card => {
        const [tone, label] = results[card.outcome] ?? ['info', t('Thinking…', '正在思考…')];
        const summary = html`<span class="row between wrap">
          <${Badge} kind=${tone}>${label}<//>
          <time class="muted small">${time(card.at)}</time>
        </span>${card.conversations.length ? html`<span class="muted small">${card.conversations.map(chat).join(' / ')}</span>` : null}`;
        return html`<article class="thought-xray-card" data-outcome=${card.outcome ?? 'prepared'} key=${card.runId}>
          <${TechnicalDetails} key=${inspecting} group=${group} summary=${summary} fields=${[
            ...numberedFields(t('Tool', '工具名'), card.actionKinds),
            ...numberedFields(t('Conversation', '会话标识'), card.conversations),
            [t('Thought ID', '思考编号'), card.runId],
            ...numberedFields(t('Event ID', '事件编号'), card.observationEventIds),
          ]} />
          ${card.outcome === 'unknown' ? html`<a class="small" href="#/workbench/health/receipts">${t('Check action receipts', '核查行动回执')}</a>` : null}
          ${card.outcome === 'turn_limit' ? html`<a class="small" href=${limit.href}>${limit.action}</a>` : null}
          <section class="thought-xray-recall">
            <h4>${t('Spontaneous recall', '自动唤醒的记忆')}</h4>
            ${card.recalled.length ? card.recalled.map(memory => html`<div key=${memory.id}>
              <div class="row between wrap">
                ${openMemory(memory)}
                ${memory.similarity != null ? html`<span class="mono muted small" title=${t('Similarity', '相似度')}>${Math.round(memory.similarity * 100)}%</span>` : null}
              </div>
              ${memory.matchedLine ? html`<p class="muted small">${memory.matchedLine}</p>` : null}
            </div>`) : embeddingDisabled ? html`<div class="thought-xray-hint small muted">
              <span>${t(
                'Semantic search is disabled. Enable embeddings to see spontaneous memory recall for each thought.',
                '未启用向量检索，启用后可在此查看每轮自动唤醒的记忆。',
              )}</span>
              <a href="#/models/embedding">${t('Configure', '前往配置')}</a>
            </div>` : html`<span class="muted small">${t('No recall shown', '暂无召回记录')}</span>`}
          </section>
          <section>
            <h4>${t('Active development', '在场生效的自我成长')}</h4>
            <div class="row wrap">
              ${card.growth.map(entry => html`<span class="thought-xray-chip" key=${entry.id}>${labels[entry.kind]} · ${entry.title}</span>`)}
              ${card.pursuits.map(entry => html`<span class="thought-xray-chip" key=${entry.id}>${t('Pursuit', '追求')} · ${entry.title}</span>`)}
              ${!card.growth.length && !card.pursuits.length ? html`<span class="muted small">${t('None shown', '暂无生效条目')}</span>` : null}
            </div>
            ${card.impressionIndexCount ? html`<span class="muted small">${t(`${card.impressionIndexCount} indexed impressions`, `另有 ${card.impressionIndexCount} 条印象索引`)}</span>` : null}
          </section>
          <section>
            <h4>${t('Tools invoked', '本轮发起的调用')}</h4>
            <div class="row wrap">
              ${card.actionKinds.length ? card.actionKinds.map((name, index) => html`<span class="thought-xray-chip" key=${index}>${actionLabel(name, overview?.instanceMeta)}</span>`)
                : html`<span class="muted small">${card.outcome ? t('No tools used', '未调用工具') : t('Waiting for the result…', '等待本轮结果…')}</span>`}
            </div>
            ${card.memoriesWritten.length ? html`<h4>${t('New memories', '新写入的记忆')}</h4>` : null}
            ${card.memoriesWritten.map(memory => html`<div class="row" key=${memory.id}><${Icon} name="memory" />${openMemory(memory)}</div>`)}
            ${card.outcome && !card.memoriesWritten.length ? html`<span class="muted small">${t('No new memories', '未写入新记忆')}</span>` : null}
          </section>
          ${card.outcome ? html`<footer class="small mono muted">${t(`${card.requestCount} model request${card.requestCount === 1 ? '' : 's'}`, `${card.requestCount} 次模型请求`)} · ${card.durationMs} ms</footer>` : null}
        </article>`;
      })}
    </div>
  </aside>`;
}

// Preserve the first visible message when older records are prepended or
// the bounded view advances. Store offsets and keys only, never message bodies.
export function useChatScroll(positions, key, latestId) {
  const ref = useRef(null);
  const [away, setAway] = useState(false);
  const remember = () => {
    const el = ref.current;
    if (!el?.clientHeight) return;
    const reading = el.scrollHeight - el.scrollTop - el.clientHeight > 48;
    setAway(reading);
    if (!reading) return positions.delete(key);
    const top = el.getBoundingClientRect().top;
    const anchor = [...el.querySelectorAll('[data-message]')].find(node => node.getBoundingClientRect().bottom > top);
    positions.set(key, { top: el.scrollTop, id: anchor?.dataset.message, offset: anchor?.getBoundingClientRect().top - top });
  };
  const latest = () => {
    positions.delete(key);
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
    setAway(false);
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const restore = () => {
      if (!el.clientHeight) return;
      const position = positions.get(key);
      if (!position) return latest();
      const anchor = [...el.querySelectorAll('[data-message]')].find(node => node.dataset.message === position.id);
      el.scrollTop = anchor ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - position.offset
        : position.top;
      setAway(true);
    };
    restore();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(restore);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [key, latestId]);
  return { ref, remember, latest, away };
}

const replyIcons = {
  resting: 'moon', paused: 'pause', thinking: 'pulse', received: 'clock', replied: 'reply',
  silent: 'chat', no_reply: 'chat', idle: 'chat', transition: 'refresh',
};

export function ReplyStatus({ status, busy, overview = false, children }) {
  const group = useId();
  const fields = status.kind === 'thinking' && busy
    ? [[t('Tool', '工具名'), busy.tool], [t('Thought ID', '思考编号'), busy.runId]] : [];
  // Error details and run summaries can contain raw application diagnostics.
  const summary = html`<strong>${status.label}</strong>
    ${status.detail && !['error', 'unknown', 'interrupted'].includes(status.kind)
      ? html`<span class="small">${status.detail}</span>` : null}`;
  const surface = overview ? 'reply-status-strip' : 'local-chat-status';
  const icon = status.kind === 'thinking' && busy?.stage === 'writing' ? 'writing' : replyIcons[status.kind] ?? 'alert';
  return html`<div class=${`reply-status ${surface} tone-${status.tone || 'neutral'}`} role="status" data-reply-kind=${status.kind}>
    <${Icon} name=${icon} />
    <div class="reply-content">
      ${fields.some(([, value]) => value)
        ? html`<${TechnicalDetails} key=${busy.runId} group=${group} fields=${fields} summary=${summary} />` : summary}
      ${status.href ? html`<a href=${status.href}>${status.action}</a>` : null}
      ${status.kind === 'unknown' ? html`<a href="#/workbench/health/receipts">${t('Check receipts', '核查回执')}</a>` : null}
      ${status.kind === 'error' ? html`<a href="#/overview/logs">${t('View logs', '查看日志')}</a>` : null}
      ${children}
    </div>
  </div>`;
}

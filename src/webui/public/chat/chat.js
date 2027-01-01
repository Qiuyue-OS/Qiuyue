import { appActivityLabel, html, t, useEffect, useLayoutEffect, useOperation, useRef, useState } from '../lib.js';
import { phaseLabel, presence } from './companion.js';
import { useUnsavedChanges } from '../navigation.js';

const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const paths = {
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z',
  photo: 'M4 3h16a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM2 16l6-6 5 5 3-3 6 5',
  arrow: 'M5 19 19 5M7 5h12v12',
  close: 'M5 5l14 14M19 5 5 19',
  download: 'M12 2v14m-6-6 6 6 6-6M3 17v3a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-3',
  expand: 'M8 3H4a1 1 0 0 0-1 1v4m13-5h4a1 1 0 0 1 1 1v4M3 16v4a1 1 0 0 0 1 1h4m13-5v4a1 1 0 0 1-1 1h-4',
  shrink: 'M3 8h5V3m8 0v5h5M3 16h5v5m8 0v-5h5',
  add: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12h9M12 7.5v9',
  send: 'M12 20V4m-7 7 7-7 7 7',
};
const icon = key => html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${paths[key]} /></svg>`;

function stamp(at, withTime = true) {
  const date = new Date(at), now = new Date();
  if (Number.isNaN(date.getTime())) return '';
  const day = date.toDateString() === now.toDateString() ? t('Today', '今天')
    : date.toLocaleDateString(t('en-US', 'zh-CN'), {
      month: 'short', day: 'numeric', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    });
  return withTime ? `${day}  ${date.toTimeString().slice(0, 5)}` : day;
}

function Attachment({ media, enlarged }) {
  const [failed, setFailed] = useState(false);
  const voice = media.kind === 'voice';
  if (failed || !media.url) return html`<span class="life-chat-unavailable">${voice
    ? t('Voice message unavailable', '语音暂时无法播放') : t('Image unavailable', '图片暂时无法查看')}</span>`;
  if (voice) return html`<audio controls preload="none" src=${media.url} onError=${() => setFailed(true)}
    aria-label=${media.title || t('Voice message', '语音消息')}></audio>`;
  return html`<img src=${media.url} alt=${media.title || (media.kind === 'drawing' ? t('Drawing', '画作') : t('Photo', '照片'))}
    loading=${enlarged ? 'eager' : 'lazy'} onError=${() => setFailed(true)} />`;
}

function Picture({ name, message, media, story, expanded, toggle, close, closeButton }) {
  const title = media.title || story?.title || (media.kind === 'drawing' ? t('Drawing', '画作') : t('Photo', '照片'));
  const author = message.from === 'me' ? t('You', '你')
    : media.kind === 'drawing' ? t(`Art by ${name}`, `${name}的画`) : name;
  const expandLabel = expanded ? t('Show conversation', '显示聊天') : t('Expand image', '放大图片');
  return html`<figure class="life-chat-picture">
    <div class="life-chat-canvas"><${Attachment} key=${media.url} media=${media} enlarged /></div>
    <figcaption>
      <strong title=${title}>${title}</strong><span>${author}</span>
      <a href=${media.url} download="" aria-label=${t('Download image', '下载图片')}>${icon('download')}</a>
      <button class="life-chat-expand" aria-label=${expandLabel} onClick=${toggle}>${icon(expanded ? 'shrink' : 'expand')}</button>
      <button ref=${closeButton} aria-label=${t('Close image', '关闭图片')} onClick=${close}>${icon('close')}</button>
    </figcaption>
  </figure>`;
}

function drawingSource(story) {
  // Only quote a source supplied with this drawing. Proximity in the thread is not evidence of a link.
  const earlier = story.entries.filter(entry => entry.id !== story.id);
  return earlier.find(entry => entry.from === 'me' && entry.media.some(item => item.kind === 'image'))
    || earlier.find(entry => entry.media.some(item => item.kind === 'drawing'));
}

function Source({ name, source, onClick }) {
  const media = source.media.find(item => item.kind !== 'voice');
  return html`<button class="life-chat-source" onClick=${() => onClick(media)}>
    <${Attachment} key=${media.url} media=${media} />
    <span><small>${source.from === 'me' ? t('You', '你') : name} · ${stamp(source.at, false)}</small>
      <span>${source.text || media.title}</span></span>
  </button>`;
}

function StoryLink({ story, openStory }) {
  return html`<button class="life-chat-story" onClick=${() => openStory(story.id)}>
    ${icon('photo')}${t('The story behind this drawing', '看这张画的来历')}${icon('arrow')}
  </button>`;
}

function Avatar({ name, avatarUrl }) {
  return html`<span class="life-chat-avatar" aria-hidden="true">${Array.from(name)[0]}
    ${avatarUrl && html`<img key=${avatarUrl} src=${avatarUrl} alt="" onError=${event => { event.currentTarget.hidden = true; }} />`}
  </span>`;
}

function Message({ message, previous, name, avatarUrl, selected, story, openStory, show }) {
  const { at, text, media, from } = message;
  const mine = from === 'me';
  const showTime = !previous || at - previous.at >= 10 * 60_000 || new Date(at).toDateString() !== new Date(previous.at).toDateString();
  const grouped = !showTime && previous.from === from;
  const sender = mine ? t('You', '你') : name;
  const date = stamp(at);
  const label = `${sender} · ${date}`;
  return html`<div class=${`life-chat-message${mine ? ' mine' : ''}${grouped ? ' grouped' : ''}`} aria-label=${label} role="group" title=${label}>
    ${showTime && date && html`<time datetime=${new Date(at).toISOString()}>${date}</time>`}
    ${!mine && !grouped && html`<${Avatar} name=${name} avatarUrl=${avatarUrl} />`}
    <div class="life-chat-parts">
      ${text && html`<div class="life-chat-bubble" dir="auto">${text}</div>`}
      ${media.map((item, index) => item.kind === 'voice'
        ? html`<${Attachment} key=${item.url} media=${item} />`
        : html`<button key=${index} class="life-chat-thumb" aria-pressed=${item === selected}
            onClick=${event => show(message.id, item, event.currentTarget)}>
            <${Attachment} key=${item.url} media=${item} />
            <span>${icon('photo')}${item.title || (item.kind === 'drawing' ? t('Drawing', '画作') : t('Photo', '照片'))}</span>
          </button>`)}
      ${story && html`<${StoryLink} story=${story} openStory=${openStory} />`}
    </div>
  </div>`;
}

function DraftImage({ file, remove, busy }) {
  const [preview, setPreview] = useState('');
  useEffect(() => {
    if (typeof FileReader === 'undefined') return;
    const reader = new FileReader();
    reader.onload = () => setPreview(reader.result);
    reader.readAsDataURL(file);
    return () => reader.abort();
  }, [file]);
  return html`<button type="button" disabled=${busy} aria-label=${t(`Remove ${file.name}`, `移除 ${file.name}`)} onClick=${remove}>
    ${preview ? html`<img src=${preview} alt="" onError=${() => setPreview('')} />` : file.name}<span>${icon('close')}</span>
  </button>`;
}

function Welcome({ welcome, choose, text, busy }) {
  const { name, tagline, timeOfDay, avatarUrl } = welcome;
  const when = { morning: t('Morning', '清晨'), afternoon: t('Afternoon', '午后'),
    evening: t('Evening', '傍晚'), night: t('Night', '夜里') }[timeOfDay];
  const greetings = [t(`Hi ${name}, nice to meet you!`, `${name}，很高兴认识你！`),
    t('What have you been enjoying lately?', '最近喜欢做些什么？')];
  return html`<section class="life-welcome">
    <${Avatar} name=${name} avatarUrl=${avatarUrl} />
    <small>${when} · ${phaseLabel(welcome)}</small>
    <h3 dir="auto">${name}</h3>
    ${tagline && html`<p dir="auto">${tagline}</p>`}
    <div>${greetings.map(line => html`<button type="button" disabled=${busy || (text && !greetings.includes(text))}
      onClick=${() => choose(line)}>${line}</button>`)}</div>
  </section>`;
}

function Composer({ canSend, notice, onSend, welcome }) {
  const [text, setText] = useState('');
  const [busy, run] = useOperation();
  const input = useRef();
  const choose = line => { setText(line); setError(''); input.current?.focus(); };
  const [files, setFiles] = useState([]);
  const [error, setError] = useState('');
  const picker = useRef(null);
  useUnsavedChanges(Boolean(text.trim() || files.length || busy));
  const ready = canSend && !busy && (text.trim() || files.length);
  const attach = additions => {
    if (!additions?.length || busy) return;
    const next = [...files, ...additions];
    if (next.length > 4) return setError(t('Choose up to four images per message.', '每条消息最多选择 4 张图片。'));
    if (next.some(file => !imageTypes.includes(file.type) || !file.size || file.size > 5 * 1024 * 1024)) {
      return setError(t('Choose PNG, JPEG, WebP or GIF images up to 5 MB each.', '请选择 PNG、JPEG、WebP 或 GIF 图片，每张最多 5 MB。'));
    }
    setError('');
    setFiles(next);
  };
  const send = event => {
    event.preventDefault();
    if (!ready || event.repeat) return;
    run('send', async () => {
      setError('');
      try {
        await onSend({ text: text.trim(), files });
        setText('');
        setFiles([]);
      } catch (err) {
        setError(err?.message || t('Delivery unconfirmed. Check the conversation before resending.', '尚未确认是否送达，请先查看聊天记录再决定是否重发。'));
      }
    });
  };
  const status = notice || (!canSend && t('Sending is unavailable right now.', '暂时无法发送消息。'));
  const sendLabel = busy ? t('Sending…', '发送中…') : t('Send', '发送');
  return html`${welcome && html`<div class="life-chat-intro">
    <${Welcome} welcome=${welcome} choose=${choose} text=${text} busy=${Boolean(busy)} />
  </div>`}
  <form class="life-chat-compose" onSubmit=${send} aria-busy=${Boolean(busy)}
    onDragOver=${event => event.preventDefault()} onDrop=${event => { event.preventDefault(); attach(event.dataTransfer?.files); }}>
    ${status && html`<div role="status">${status}</div>`}
    ${error && html`<div role="alert">${error}</div>`}
    ${!!files.length && html`<div class="life-chat-files">${files.map((file, i) => html`<${DraftImage} key=${file} file=${file}
      busy=${Boolean(busy)} remove=${() => { setFiles(files.filter((_, index) => index !== i)); setError(''); }} />`)}</div>`}
    <div class="life-chat-input">
      <input ref=${picker} type="file" multiple hidden accept=${imageTypes.join(',')}
        onChange=${event => { attach(event.currentTarget.files); event.currentTarget.value = ''; }} />
      <button type="button" disabled=${Boolean(busy) || files.length === 4} aria-label=${t('Add images', '添加图片')}
        onClick=${() => picker.current.click()}>${icon('add')}</button>
      <textarea ref=${input} rows=${Math.min(4, text.split('\n').length)} value=${text} maxlength="4000" readOnly=${Boolean(busy)}
        aria-label=${t('Message', '消息')} placeholder=${t('Say something…', '说点什么…')} enterkeyhint="send"
        onInput=${event => { setText(event.currentTarget.value); setError(''); }}
        onPaste=${event => {
          if (event.clipboardData?.files?.length) { event.preventDefault(); attach(event.clipboardData.files); }
        }}
        onKeyDown=${event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) send(event);
        }}></textarea>
      <button type="submit" disabled=${!ready} aria-label=${sendLabel} title=${sendLabel}>${icon('send')}</button>
    </div>
  </form>`;
}

function chatFocus(messages, stories, id, storyId) {
  if (!id) return {};
  const recent = messages.find(item => item.id === id);
  let entry;
  if (storyId !== undefined) {
    // Each story may reference a different photo from the same message.
    entry = stories.find(story => story.id === storyId)?.entries.find(item => item.id === id);
    if (!entry) return {};
  } else if (!recent) {
    // Older links without a story ID are only unambiguous with a single match.
    const matches = stories.flatMap(story => story.entries.filter(item => item.id === id));
    if (matches.length !== 1) return {};
    entry = matches[0];
  }
  const focus = recent ?? entry;
  const picture = entry ? entry.media.find(item => item.kind !== 'voice')
    : focus.media.find(item => item.kind === 'drawing') || focus.media.find(item => item.kind === 'image');
  if (entry && picture && (!picture.url?.trim() || !focus.media.some(item => item.kind === picture.kind && item.url === picture.url))) return {};
  return { focus, older: !recent, picture };
}

function chatStatus(data) {
  const phase = presence(data);
  const activity = appActivityLabel(phase);
  if (activity) return activity + '…';
  switch (phase) {
    case 'unavailable': return t('Temporarily unable to respond. Your message is saved and will be processed later.', '暂时无法回应，消息已保存，稍后会继续处理');
    case 'thinking': return t('Thinking…', '正在想…');
    case 'acting': return phaseLabel(data) + '…';
    default: return null;
  }
}

export function LifeChat({ name, messages, stories, phase, activity, focusId, focusStoryId, canSend, notice, onSend, openStory, avatarUrl, welcome }) {
  const status = messages.at(-1)?.from === 'me' ? chatStatus({ phase, activity }) : null;
  // Keep only the selection in state. Refreshes may remove an image or its provenance.
  const [view, setView] = useState(null);
  // A retained story can outlast the recent chat window. Show just the
  // selected source with a visible break before the recent conversation.
  const { focus, older, picture } = chatFocus(messages, stories, focusId, focusStoryId);
  if (older) messages = [focus, ...messages];
  const index = messages.findIndex(item => item.id === view?.id);
  const message = messages[index];
  const media = message?.media.find(item => item.url === view.url && item.kind !== 'voice');
  const byId = new Map(stories.map(story => [story.id, story]));
  const story = media?.kind === 'drawing' && byId.get(message.id);
  const source = story && drawingSource(story);
  const previous = messages[index - 1];
  // In the wide view the quote can stand in for the immediately preceding photo,
  // but must never hide unrelated attachments or other entries in the thread.
  const fold = source && source.from === 'me' && previous?.id === source.id && previous.media.length === 1
    && previous.media[0].url === source.media[0]?.url && previous.text === source.text;
  const log = useRef(null), target = useRef(null), following = useRef(true);
  const opener = useRef(null), closeButton = useRef(null);
  const last = messages.at(-1);

  useLayoutEffect(() => {
    opener.current = null;
    setView(focus ? { id: focus.id, url: picture?.url } : null);
  }, [focusId, focusStoryId, focus?.id, focusStoryId && picture?.url]);

  const show = (id, item, button) => {
    opener.current = button;
    setView({ id, url: item.url, manual: true });
  };
  const close = () => setView({ id: view.id });
  const toggle = () => setView({ ...view, expanded: !view.expanded });
  const track = () => {
    const el = log.current;
    if (el.clientHeight) following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
  };
  useLayoutEffect(() => {
    if (last?.from === 'me') following.current = true;
  }, [last?.id]);
  useLayoutEffect(() => {
    if (following.current) log.current.scrollTop = log.current.scrollHeight;
  }, [last?.id, status]);
  useLayoutEffect(() => {
    const el = log.current;
    let anchor = target.current;
    const place = () => {
      if (anchor) {
        anchor.scrollIntoView?.({ block: media ? 'start' : 'center' });
        if (el.clientHeight) { anchor = null; track(); }
      } else if (following.current) el.scrollTop = el.scrollHeight;
    };
    place();
    if (view?.manual) closeButton.current?.focus({ preventScroll: true });
    else if (opener.current) { opener.current.focus({ preventScroll: true }); opener.current = null; }
    // Shared works hide the thread without discarding its draft. Defer positioning until the thread has a size.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view, media?.url]);

  const mode = !media ? '' : view.expanded ? ' expanded' : view.manual ? ' split manual' : ' split';
  const heading = t(`You and ${name}`, `你和${name}`);
  return html`<section class=${`life-chat${mode}`} aria-label=${heading}
    onKeyDown=${event => {
      if (media && event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        view.expanded ? toggle() : close();
      }
    }}>
    ${media && html`<${Picture} name=${name} message=${message} media=${media} story=${story} expanded=${view.expanded}
      toggle=${toggle} close=${close} closeButton=${closeButton} />`}
    <div class="life-chat-conversation">
      <h2>${icon('lock')}<span>${heading}</span></h2>
      ${focusId && !focus && html`<div role="status">${t('This message is unavailable.', '这条消息暂时无法查看。')}</div>`}
      <div class="life-chat-log" hidden=${welcome && !messages.length} ref=${log} tabIndex="0" onScroll=${track}>
        ${!welcome && !messages.length && html`<div class="life-chat-empty">
          <${Avatar} name=${name} avatarUrl=${avatarUrl} />${t('No messages yet.', '还没有消息。')}
        </div>`}
        <div role="log" aria-label=${t('Messages', '聊天记录')}>
          ${messages.map((item, i) => html`<div key=${item.id} ref=${item === message ? target : null}
            class=${fold && item === previous ? 'life-chat-quoted' : undefined}>
            ${older && i === 1 && html`<div class="life-chat-break">${t('Recent messages', '以下是最近的消息')}</div>`}
            ${source && item === message && html`<${Source} name=${name} source=${source}
              onClick=${image => fold ? show(source.id, image) : openStory(story.id)} />`}
            <${Message} message=${item} previous=${(fold && item === message) || (older && i === 1) ? null : messages[i - 1]}
              name=${name} avatarUrl=${avatarUrl} show=${show}
              selected=${item === message ? media : null} story=${byId.get(item.id)} openStory=${openStory} />
          </div>`)}
        </div>
        <div class="life-chat-status" aria-live="polite" aria-atomic="true">${status}</div>
      </div>
      ${story && html`<${StoryLink} story=${story} openStory=${openStory} />`}
      <${Composer} canSend=${canSend} notice=${notice} onSend=${onSend} welcome=${welcome} />
    </div>
  </section>`;
}

import { render } from 'preact';
import { api, confirmAction, html, setLang, t, useEffect, useRef, useState } from '../lib.js';
import { Away, useLifeCards, Week } from './cards.js';
import { LifeChat } from './chat.js';
import { LifeStories } from './stories.js';
import { LifeCompanion, phaseLabel, presence, wantsBackgroundUpdates } from './companion.js';
import { isDesktopShell } from '../desktop-bridge.js';
import { followLife, lifeRoute, sendMessage } from './client.js';

const mark = html`<svg viewBox="0 0 40 36" class="life-moon" aria-hidden="true" fill="currentColor">
  <path d="M21 2A16 16 0 1 0 31 27 14 14 0 0 1 21 2Z"/><path d="M33 1q.5 7 7 7-6.5.5-7 7-.5-6.5-7-7 6.5-.5 7-7"/>
</svg>`;
const arrow = html`<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 19 19 5M6 5h13v13"/></svg>`;
const openChat = (id, storyId) => {
  const story = storyId ? '/' + encodeURIComponent(storyId) : '';
  location.hash = id ? '#/chat/' + encodeURIComponent(id) + story : '#/chat';
};
const openStory = id => { location.hash = id ? '#/stories/' + encodeURIComponent(id) : '#/stories'; };

function messageLine(message) {
  if (message.text.trim()) return message.text;
  if (message.media.some(item => item.kind === 'voice')) return t('Voice message', '语音消息');
  return message.media.some(item => item.kind === 'drawing') ? t('Shared a drawing', '发来一张画') : t('Picture', '图片');
}

function shortTime(at, today) {
  const date = new Date(at);
  const time = date.toLocaleTimeString(t('en-GB', 'zh-CN'), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return date.toDateString() === today.toDateString() ? time : date.toLocaleDateString(t('en-US', 'zh-CN'), {
    month: 'short', day: 'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

function Recent({ messages, today }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef(null);
  const popup = useRef(null);
  useEffect(() => {
    if (!open) return;
    const outside = event => { if (!popup.current?.contains(event.target)) setOpen(false); };
    const escape = event => { if (event.key === 'Escape') { setOpen(false); toggle.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  const title = t('Recent messages', '最近收到');
  const recent = messages.filter(m => m.from === 'resident').slice(-4).reverse();
  return html`<div class="life-inbox" ref=${popup}>
    <button class="life-tool" ref=${toggle} type="button" onClick=${() => setOpen(!open)} aria-expanded=${open} aria-label=${title} title=${title}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10a7 7 0 0114 0v3l2 3a1 1 0 01-1 1.5H4a1 1 0 01-1-1.5l2-3ZM9 20a3.5 3.5 0 006 0"/></svg>
    </button>
    ${open && html`<div class="life-recent">
      <strong>${title}</strong>
      ${recent.length ? recent.map(m => html`<button key=${m.id} onClick=${() => { setOpen(false); openChat(m.id); }}>
        <span dir="auto">${messageLine(m)}</span><time>${shortTime(m.at, today)}</time>
      </button>`) : html`<p>${t('No messages yet.', '暂时没有收到消息。')}</p>`}
    </div>`}
  </div>`;
}

function Disconnect({ signedOut }) {
  const [problem, setProblem] = useState(false);
  const leave = async () => {
    const message = t('Disconnect and discard drafts? You will need a new code to reconnect.', '断开连接并丢弃草稿？重新连接需要新的连接码。');
    if (!await confirmAction(message, t('Disconnect', '断开连接'), true, { focusCancel: true })) return;
    try {
      await api('/api/life/logout', { method: 'POST', timeout: 10_000, reloadOnSignOut: false });
      signedOut();
    } catch (error) { if (error.status === 401) signedOut(); else setProblem(true); }
  };
  const label = t('Disconnect this browser', '断开此浏览器');
  return html`<button type="button" class="life-tool" onClick=${leave} title=${label} aria-label=${label}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3H4v18h6M9 12h12m-5-5 5 5-5 5"/></svg>
  </button>
  ${problem && html`<div class="life-recent" role="alert">${t('Disconnect unconfirmed. Check the device list.', '未确认是否断开，请在工作台核对设备列表。')}</div>`}`;
}

function heading(name, data) {
  switch (presence(data)) {
    case 'drawing': return t(name + ' is drawing', name + '在画画');
    case 'reading': return t(name + ' is reading', name + '在阅读');
    case 'searching': return t(name + ' is looking something up', name + '在查资料');
    case 'paused': return t('Life paused', '已暂停运行');
    case 'offline': return t('Offline', '暂时未连接');
    case 'unavailable': return phaseLabel(data);
    case 'resting': return t(name + ' is resting', name + '在休息');
    case 'thinking': return t(name + ' is thinking', name + '在想事情');
    case 'acting': return t(name + ' is busy', name + '在忙');
    case 'reviewing': return t(name + ' is revisiting memories', name + '在整理回忆');
    default: return t(name + ' is here', name + '在这里');
  }
}

function Moment({ data, today, notice, summary }) {
  const { name, phase, messages, configured } = data;
  const last = messages.findLast(m => m.from === 'resident');
  const photo = last?.media.find(item => item.kind !== 'voice');
  const [missing, setMissing] = useState('');
  const canReply = phase !== 'offline' && last && messages.at(-1)?.id === last.id;
  const action = !configured ? t('Set up local chat', '设置本地对话')
    : canReply ? t('Reply', '回一句') : messages.length ? t('Open chat', '回到聊天') : t('Say hello', '打个招呼');
  const date = today.toLocaleDateString(t('en-US', 'zh-CN'), { month: 'long', day: 'numeric' });
  return html`<section class="life-moment">
    <div class="life-intro">
      <time datetime=${today.toISOString()}>${date}　${shortTime(today, today)}</time>
      <h1>${heading(name, data)}</h1>
      <p>${notice || t('Illustrated daily life', '角色日常')}</p>
      ${configured && last ? html`
        <button type="button" class="life-post" onClick=${() => openChat(last.id)}>
          ${photo && photo.url !== missing && html`<img alt="" src=${photo.url} onError=${() => setMissing(photo.url)}/>`}
          <span class="life-post-body">
            <span class="life-post-meta">${photo?.kind === 'drawing' ? t('Shared a drawing', '发来一张画') : t('Last received', '最近收到')} · ${shortTime(last.at, today)}</span>
            <span class="life-post-line" dir="auto">${last.text.trim() || photo?.title || messageLine(last)}</span>
            <span class="life-cta">${action} ${arrow}</span>
          </span>
        </button>` : html`
        <a class="life-cta" href=${!data.operator ? '#/chat' : !configured ? '/#/apps' : phase === 'offline' && !messages.length ? '/#/overview' : '#/chat'}>
          ${data.operator && configured && phase === 'offline' && !messages.length ? t('Check connection', '查看连接') : action} ${arrow}
        </a>`}
    </div>
    ${summary}
  </section>`;
}

function Life({ data, refresh, signedOut, visit }) {
  const [route, setRoute] = useState(() => lifeRoute(location.hash));
  const [today, setToday] = useState(() => new Date());
  const operator = data.operator === true;
  const { tab, id } = !operator && route.tab === 'week' ? { tab: 'now' } : route;
  const { welcome, summary } = useLifeCards(operator, data.revision, visit);
  const [sent, setSent] = useState(false);
  const firstEncounter = welcome?.firstEncounter === true && !sent && !data.messages.some(m => m.from === 'me');
  const [dismissed, setDismissed] = useState(false);
  const [folded, setFolded] = useState(false);
  const recap = !dismissed && summary?.hasHighlights && html`<${Away} summary=${summary} timeZone=${welcome?.timeZone}
    folded=${folded} toggle=${() => setFolded(!folded)} dismiss=${() => setDismissed(true)} />`;
  const portrait = welcome?.avatarUrl === '/api/persona/avatar' ? welcome.avatarUrl + '?v=' + welcome.now : null;
  const [missing, setMissing] = useState();
  const avatar = portrait && portrait !== missing ? portrait : null;
  useEffect(() => {
    const change = () => setRoute(lifeRoute(location.hash));
    window.addEventListener('hashchange', change);
    const timer = setInterval(() => setToday(new Date()), 15_000);
    return () => { clearInterval(timer); window.removeEventListener('hashchange', change); };
  }, []);
  const { name, phase, configured, messages, stories } = data;
  const art = /^(秋月|qiuyue)$/i.test(name);
  const away = ['paused', 'resting', 'offline', 'unavailable'].includes(phase);
  const hour = today.getHours();
  const scene = !art || away ? 'room' : data.activity === 'drawing' || hour < 7 || hour >= 17 ? 'studio' : 'day';
  const notice = !configured ? t('Local chat is not set up.', '尚未设置本地对话。')
    : phase === 'paused' ? t('Messages are saved until the operator resumes life.', '仍会接收并保存消息，恢复运行后再处理。')
    : phase === 'offline' ? t('Only saved messages are available.', '目前只能查看已保存的消息。') : '';
  const tabs = [['now', t('Now', '此刻')], ['chat', t('Chat', '聊天')], ['stories', t('Us', '我们')]];
  if (operator) tabs.push(['week', t('Week', '本周')]);
  const [update, setUpdate] = useState(false);
  useEffect(() => {
    if (!operator || !isDesktopShell()) return;
    const controller = new AbortController();
    api('/api/desktop/updates', { signal: controller.signal, reloadOnSignOut: false })
      .then(info => setUpdate(Boolean(info?.updateAvailable)), () => {});
    return () => controller.abort();
  }, [operator]);
  const admin = update ? t('Update available in the workbench', '工作台中有新版本可用') : t('Open management', '返回管理工作台');
  const onSend = async input => {
    try { await sendMessage(data.revision, input); setSent(true); }
    finally { refresh(); }
  };
  return html`<div class=${'life life-page-' + tab} data-scene=${scene}>
    <header class="life-header">
      <a class="life-brand" href="#/now" title=${name}>
        ${avatar ? html`<img class="life-portrait" src=${avatar} alt="" onError=${() => setMissing(avatar)} />` : mark}<span dir="auto">${name}</span></a>
      <nav aria-label=${t('Life', '生活')}>
        ${tabs.map(([key, label]) => html`<a key=${key} href=${'#/' + key} aria-current=${key === tab ? 'page' : undefined}>${label}</a>`)}
      </nav>
      <div class="life-tools">
        <${LifeCompanion} data=${data} openChat=${openChat} />
        <${Recent} key=${tab} messages=${messages} today=${today} />
        ${operator ? html`<a class="life-tool" href="/#/overview" data-update=${update} title=${admin} aria-label=${admin}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 2-.7 2.3-2 .9-2.2-1.1-2 2L4.3 9l-.7 1.2L1.5 11v2l2.1.8.7 1.2-1.2 2.9 2 2 2.2-1.1 2 .9L10 22h4l.7-2.3 2-.9 2.2 1.1 2-2-1.2-2.9.7-1.2 2.1-.8v-2l-2.1-.8-.7-1.2 1.2-2.9-2-2-2.2 1.1-2-.9L14 2Z"/><circle cx="12" cy="12" r="3.6"/></svg>
        </a>` : html`<${Disconnect} signedOut=${signedOut} />`}
      </div>
    </header>
    <main class="life-pane">
      ${tab === 'now' && html`<${Moment} data=${data} today=${today} notice=${notice} summary=${recap} />`}
      ${tab === 'week' && html`<${Week} visit=${visit} />`}
      <div class="life-thread" hidden=${tab !== 'chat'}>
        <${LifeChat} name=${name} avatarUrl=${avatar || (art ? '/app/life/portrait.webp' : undefined)}
          summary=${tab === 'chat' && recap}
          welcome=${firstEncounter && { ...welcome, phase, avatarUrl: avatar }}
          phase=${phase} activity=${data.activity}
          messages=${messages} stories=${stories} focusId=${tab === 'chat' ? id : undefined} focusStoryId=${route.storyId}
          canSend=${configured && phase !== 'offline'} notice=${notice} onSend=${onSend} openStory=${openStory} />
      </div>
      ${tab === 'stories' && html`<${LifeStories} name=${name} stories=${stories} storyId=${id} openStory=${openStory} openChat=${openChat} />`}
    </main>
  </div>`;
}

function LifePage() {
  const [data, setData] = useState();
  const [state, setState] = useState('loading');
  const subscription = useRef();
  const [visit, setVisit] = useState(0);
  const returning = useRef(false);
  const signedOut = () => {
    subscription.current?.stop();
    setData(undefined);
    setState('disconnected');
  };
  // Release the draft's beforeunload listener and discard private content
  // before navigating, including when another browser revoked this grant.
  useEffect(() => { if (state === 'disconnected') location.replace('/life'); }, [state]);
  useEffect(() => {
    // Revalidate access before reloading portraits or private cards on return.
    const live = subscription.current = followLife(next => {
      if (returning.current && !document.hidden) { returning.current = false; setVisit(value => value + 1); }
      setLang(miniLanguage ?? next.lang);
      document.title = next.name + t(' · Life', ' · 生活');
      setData(next);
      setState(document.hidden ? 'loading' : 'ready');
    }, () => setState('failed'), () => { returning.current = true; setState('loading'); }, wantsBackgroundUpdates, signedOut);
    return live.stop;
  }, []);
  const refresh = () => subscription.current?.refresh();
  useEffect(() => {
    if (data?.operator !== true || !window.BroadcastChannel) return;
    const channel = new window.BroadcastChannel('qiuyue.persona');
    channel.onmessage = () => { returning.current = true; refresh(); };
    return () => channel.close();
  }, [data?.operator]);
  return html`<div hidden=${state !== 'ready'}>
    ${data && html`<${Life} key=${data.viewKey ?? data.revision} data=${data} visit=${visit} refresh=${refresh} signedOut=${signedOut} />`}
  </div>
  ${state !== 'ready' && html`<div class="life-fallback" role="status">
    ${mark}
    ${state === 'failed' && html`<p>${t('Could not load this life.', '暂时无法打开生活界面。')}</p>
      <button onClick=${refresh}>${t('Retry', '重试')}</button>${data?.operator !== false && html`<a href="/#/overview">${t('Open management', '返回管理工作台')}</a>`}`}
  </div>`}`;
}

const miniLanguage = window.__QIUYUE_MINI_LANGUAGE__;
setLang(miniLanguage ?? (navigator.language?.startsWith('zh') ? 'zh' : 'en'));
render(html`<${LifePage} />`, document.getElementById('life'));

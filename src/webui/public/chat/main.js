import { render } from 'preact';
import { api, confirmAction, html, setLang, t, useEffect, useRef, useState } from '../lib.js';
import { LifeChat } from './chat.js';
import { LifeStories } from './stories.js';
import { LifeCompanion, phaseLabel, wantsBackgroundUpdates } from './companion.js';
import { followPrivateChat, sendMessage } from './client.js';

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
  return html`<button type="button" class="chat-disconnect" onClick=${leave} title=${label} aria-label=${label}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3H4v18h6M9 12h12m-5-5 5 5-5 5"/></svg>
  </button>
  ${problem && html`<div class="disconnect-error" role="alert">${t('Disconnect unconfirmed. Check the device list.', '未确认是否断开，请在工作台核对设备列表。')}</div>`}`;
}

// One private thread for the tray window and linked browsers. Keep the
// composer mounted while looking at shared drawings, including older sources.
function PrivateThread({ data, refresh, signedOut }) {
  const { name, configured, phase, messages, stories } = data;
  const [focus, setFocus] = useState({});
  const [collection, setCollection] = useState(null);
  const [welcome, setWelcome] = useState();
  const [sent, setSent] = useState(false);
  const operator = data.operator === true;
  useEffect(() => {
    if (!operator) return;
    const controller = new AbortController();
    const channel = window.BroadcastChannel && new window.BroadcastChannel('qiuyue.persona');
    const load = () => api('/api/life/welcome', { signal: controller.signal, reloadOnSignOut: false })
      .then(result => { if (!controller.signal.aborted) setWelcome(result); }, () => {});
    if (channel) channel.onmessage = load;
    load();
    return () => { controller.abort(); channel?.close(); };
  }, [operator, data.revision]);
  const avatar = welcome?.avatarUrl === '/api/persona/avatar' ? welcome.avatarUrl + '?v=' + welcome.now
    : /^(秋月|qiuyue)$/i.test(name) ? '/app/life/portrait.webp' : undefined;
  const first = welcome?.firstEncounter && !sent && !messages.some(m => m.from === 'me');
  const openChat = (id, storyId) => {
    setCollection(null);
    setFocus({ id, storyId });
  };
  const openStory = id => setCollection({ id });
  const send = async input => {
    try { await sendMessage(data.revision, input); setSent(true); }
    finally { refresh(); }
  };
  const notice = !configured ? t('Local chat is not set up.', '尚未设置本地对话。')
    : phase === 'paused' ? t('Messages are saved until the operator resumes life.', '仍会接收并保存消息，恢复运行后再处理。')
    : phase === 'offline' ? t('Only saved messages are available.', '目前只能查看已保存的消息。') : '';
  return html`<header class="private-toolbar">
    <span>${phaseLabel(data)}</span>
    ${(collection || stories.length > 0) && html`<button type="button" onClick=${() => collection ? openChat() : openStory()}>
      ${collection ? t('Back to chat', '回到聊天') : t('Shared works', '共同作品')}
    </button>`}
    ${!operator && html`<${LifeCompanion} data=${data} openChat=${openChat} reading=${!collection} />
      <${Disconnect} signedOut=${signedOut} />`}
  </header>
  <main hidden=${Boolean(collection)}>
    <${LifeChat} name=${name} avatarUrl=${avatar} welcome=${first && { ...welcome, phase, avatarUrl: avatar }}
      messages=${messages} stories=${stories} phase=${phase} activity=${data.activity}
      focusId=${focus.id} focusStoryId=${focus.storyId} openStory=${openStory}
      canSend=${configured && phase !== 'offline'} notice=${notice} onSend=${send} />
  </main>
  ${collection && html`<${LifeStories} name=${name} stories=${stories} storyId=${collection.id}
    openStory=${openStory} openChat=${openChat} />`}`;
}

const miniLanguage = window.__QIUYUE_MINI_LANGUAGE__;
function PrivateChat() {
  const [data, setData] = useState();
  const [state, setState] = useState('loading');
  const subscription = useRef();
  const signedOut = () => {
    subscription.current?.stop();
    setData(undefined);
    setState('disconnected');
  };
  // Unmount unsent drafts and private content before returning to pairing.
  useEffect(() => { if (state === 'disconnected') location.replace('/chat'); }, [state]);
  useEffect(() => {
    const live = subscription.current = followPrivateChat(next => {
      setLang(miniLanguage ?? next.lang);
      document.title = next.name + t(' · Private chat', ' · 私聊');
      setData(next);
      setState(document.hidden ? 'loading' : 'ready');
    }, {
      unavailable: () => setState('failed'), conceal: () => setState('loading'),
      background: wantsBackgroundUpdates, signedOut,
    });
    return live.stop;
  }, []);
  const refresh = () => subscription.current?.refresh();
  return html`<div data-private-view class="private-window" hidden=${state !== 'ready'}>
    ${data && html`<${PrivateThread} key=${data.viewKey ?? data.revision} data=${data} refresh=${refresh} signedOut=${signedOut} />`}
  </div>
  ${state !== 'ready' && html`<div class="life-fallback" role="status">
    ${state === 'failed' ? html`<p>${t('Could not load chat.', '暂时无法打开私聊。')}</p>
      <button onClick=${refresh}>${t('Retry', '重试')}</button>` : t('Loading…', '载入中…')}
  </div>`}`;
}
setLang(miniLanguage ?? (navigator.language?.startsWith('zh') ? 'zh' : 'en'));
render(html`<${PrivateChat} />`, document.getElementById('private-chat'));

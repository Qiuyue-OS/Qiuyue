import { api, t } from '../lib.js';

export function lifeRoute(hash) {
  if (hash === '#/week') return { tab: 'week' };
  const [, tab, ref, story] = /^#\/(chat|stories)(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(hash) ?? [];
  if (!tab || (story && tab !== 'chat')) return { tab: 'now' };
  try {
    const id = ref && decodeURIComponent(ref);
    return story ? { tab, id, storyId: decodeURIComponent(story) } : { tab, id };
  } catch { return { tab }; }
}

// Never display an operator feed or let status polling replay a submission.
// Suppress stale reads that were overtaken by a send, a forget or a restore.
export function followLife(receive, unavailable, conceal, background = () => false, signedOut = unavailable) {
  let active;
  let timer;
  let stopped = false;
  const refresh = async () => {
    if (stopped) return;
    clearTimeout(timer);
    active?.abort();
    if (document.hidden && !background()) return;
    const controller = active = new AbortController();
    try {
      const data = await api('/api/life', { signal: controller.signal, timeout: 12_000, reloadOnSignOut: false });
      if (!controller.signal.aborted) receive(data);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.status === 401) {
        stopped = true;
        signedOut();
      } else unavailable();
    } finally {
      if (!stopped && !controller.signal.aborted) timer = setTimeout(refresh, document.hidden ? 10_000 : 4000);
    }
  };
  // An operator may have switched profiles or forgotten content in another
  // window. Hide the old view until a fresh read confirms its revision.
  const hide = () => {
    clearTimeout(timer);
    active?.abort();
    conceal();
  };
  const visibility = () => {
    if (document.hidden) hide();
    if (!document.hidden || background()) refresh();
  };
  const restore = event => { if (event.persisted) refresh(); };
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', restore);
  refresh();
  return {
    refresh,
    stop() {
      stopped = true;
      active?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
    },
  };
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reader.onabort = () => reject(new Error(t('Cannot read this picture.', '无法读取这张图片。')));
    reader.readAsDataURL(file);
  });
}

export async function sendMessage(revision, { text, files }) {
  const uploadTokens = [];
  const post = (route, body) => api('/api/life/' + route, { method: 'POST', timeout: 30_000, reloadOnSignOut: false, body: { ...body, revision } });
  try {
    for (const file of files) {
      const dataBase64 = await readImage(file);
      const stage = await post('uploads', { mimeType: file.type, dataBase64 });
      if (!stage?.token) throw new Error();
      uploadTokens.push(stage.token);
    }
  } catch {
    throw new Error(t('Could not attach the image. Nothing was sent.', '图片未能添加，消息尚未发送。'));
  }
  try {
    const sent = await post('messages', { text, uploadTokens });
    if (!sent?.messageId) throw new Error();
  } catch (error) {
    if (error.status === 409) throw new Error(t('The conversation changed. Check before sending.', '对话已变化，请重新核对。'));
    throw new Error(t('Delivery unconfirmed. Check the conversation before sending again.', '暂时无法确认是否送达，请先查看对话，避免重复发送。'));
  }
}

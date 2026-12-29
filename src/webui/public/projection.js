import { api, html, t, useEffect, useLayoutEffect, useRef, useState } from './lib.js';

export const nonempty = value => typeof value === 'string' && Boolean(value.trim());
export const validTime = at => Number.isFinite(at) && Number.isFinite(new Date(at).getTime());
const binding = ['key', 'conversationRef', 'platform', 'instanceId', 'accountId', 'chatType', 'roomId'];

export function validConversation(room) {
  // Validate the canonical SDK reference independently of the opaque URL key.
  return binding.every(field => nonempty(room?.[field]))
    && ['private', 'group', 'channel', 'thread'].includes(room.chatType)
    && room.conversationRef === [room.platform, encodeURIComponent(room.accountId), room.chatType, encodeURIComponent(room.roomId)].join(':');
}

export function sameConversation(a, b) {
  return binding.every(field => a[field] === b?.[field]);
}

// The path includes every filter and, for a thread, the opaque key and revision.
// Unmounts and changes supersede even fetch implementations that ignore abort.
// Ordinary polls must not interrupt a slow initial read or a page the operator requested.
export function useProjection({ path, overview, validate, history = false, onInvalid, onChange, generation, delay = 0 }) {
  const [state, set] = useState({});
  const request = useRef(null);
  const callbacks = useRef(null);
  callbacks.current = { validate, onInvalid, onChange };
  const current = state.path === path ? state : {};
  const { page, error } = current;
  const read = async (more = false) => {
    if (!path || request.current || more && !page?.hasMore) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const query = new URLSearchParams();
    if (more) {
      query.set('before', page.nextBefore);
      if (!history) query.set('revision', page.revision);
    }
    set({ path, page, loading: true });
    try {
      const data = await api(path + (more ? '&' + query : ''), { signal, sensitive: true });
      if (signal.aborted) return;
      if (!nonempty(data?.revision) || !Array.isArray(data.items) || !callbacks.current.validate(data)
        || data.hasMore && !nonempty(data.nextBefore)) throw new Error();
      if (more && (data.revision !== page.revision || data.nextBefore && data.nextBefore === page.nextBefore)) {
        throw Object.assign(new Error(), { status: 409 });
      }
      const keepCursor = !more && page?.paged && data.revision === page.revision;
      const previous = more || keepCursor ? page.items : [];
      const id = item => history ? item.id : item.key ?? item.id;
      const fresh = new Set(data.items.map(id));
      const retained = previous.filter(item => !fresh.has(id(item)));
      // Conversation lists and activity are newest first. Threads grow upward.
      const prepend = history ? more : !more;
      const merged = prepend ? [...data.items, ...retained] : [...retained, ...data.items];
      if (history) merged.sort((a, b) => a.at - b.at);
      const next = { ...data, items: merged, paged: more || keepCursor,
        hasMore: keepCursor ? page.hasMore : data.hasMore, nextBefore: keepCursor ? page.nextBefore : data.nextBefore };
      callbacks.current.onChange?.(next, page);
      set({ path, page: next });
    } catch (failure) {
      if (signal.aborted) return;
      const status = failure.status ?? 0;
      set({ path, error: { status } });
      if ([401, 403, 404, 409].includes(status)) callbacks.current.onInvalid?.(status);
    } finally {
      if (request.current === controller) request.current = null;
    }
  };
  useLayoutEffect(() => {
    const timer = delay ? setTimeout(() => read(), delay) : null;
    if (!delay) read();
    return () => {
      clearTimeout(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [path, generation]);
  useEffect(() => {
    if (page && !document.hidden) read();
  }, [overview]);
  return { page, error, loading: current.loading, reload: () => read(), more: () => read(true) };
}

export function ReadNotice({ error, retry }) {
  if (!error) return html`<p class="read-notice muted small" role="status">${t('Loading…', '正在加载…')}</p>`;
  const restricted = [401, 403].includes(error.status);
  return html`<div class="read-notice" role="alert">
    <p>${restricted ? t('Operator access required.', '需要管理权限。')
      : [404, 409].includes(error.status) ? t('This view is no longer available.', '当前记录已失效。')
        : t('Could not load records.', '暂时无法读取记录。')}</p>
    ${retry && html`<button class="ghost tiny" type="button" onClick=${retry}>${t('Reload records', '重新读取')}</button>`}
  </div>`;
}

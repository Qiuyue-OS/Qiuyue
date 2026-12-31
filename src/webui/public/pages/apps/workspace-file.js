import { openExternalUrl } from '../../desktop-bridge.js';
import { Markdown } from '../../markdown.js';
import { api, Badge, formatBytes, html, Loading, Modal, t, useEffect, useRef, useState } from '../../lib.js';
import { formatViewTimestamp, safeExternalUrl } from './shared.js';

/** Read-only Workspace file viewer modal (`GET /api/apps/:instanceId/read?path=...`). */
export function WorkspaceFileModal({ instanceId, file, overview, onClose }) {
  const [content, setContent] = useState('');
  const [meta, setMeta] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const seqRef = useRef(0);
  const abortRef = useRef(null);
  const loadingMoreRef = useRef(false);
  const proseRef = useRef(null);

  const loadChunk = async (offset = null) => {
    const isAppend = typeof offset === 'number' && offset > 0;
    if (isAppend && loadingMoreRef.current) return;
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (isAppend) { loadingMoreRef.current = true; setLoadingMore(true); }
    else { loadingMoreRef.current = false; setLoading(true); setError(null); }
    try {
      const params = new URLSearchParams({ path: file.path });
      if (isAppend) params.set('offset', String(offset));
      const res = await api(`/api/apps/${encodeURIComponent(instanceId)}/read?${params.toString()}`, { signal: controller.signal });
      if (seqRef.current !== seq) return;
      const doc = res?.data ?? {};
      const chunk = typeof doc.content === 'string' ? doc.content : '';
      setContent(prev => (isAppend ? prev + chunk : chunk));
      setMeta({
        path: doc.path ?? file.path,
        title: doc.title ?? file.title ?? file.path,
        bytes: doc.bytes,
        updatedAt: doc.updatedAt,
        totalChars: doc.totalChars,
        truncated: Boolean(doc.truncated),
        nextOffset: typeof doc.nextOffset === 'number' ? doc.nextOffset : null,
      });
      setError(null);
    } catch (err) {
      if (seqRef.current !== seq || controller.signal.aborted) return;
      setError(err);
    } finally {
      if (seqRef.current === seq) {
        loadingMoreRef.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    setContent('');
    setMeta(null);
    if (overview?.daemon?.running === false) {
      setLoading(false);
      setError(Object.assign(
        new Error(t(
          'The daemon is offline. Start it to read workspace files.',
          '请启动常驻进程后阅读工作区文件。',
        )),
        { status: 503 },
      ));
      return () => { abortRef.current?.abort(); };
    }
    void loadChunk(null);
    return () => {
      seqRef.current++;
      abortRef.current?.abort();
    };
  }, [instanceId, file.path, overview?.daemon?.running]);

  const isMarkdown = (meta?.path ?? file.path).toLowerCase().endsWith('.md');
  const displayTitle = meta?.title || file.title || file.path;
  const isOffline = error?.status === 503 || overview?.daemon?.running === false;

  useEffect(() => {
    const el = proseRef.current;
    if (!el || !isMarkdown) return;
    const handleProseClick = event => {
      const anchor = event.target?.closest?.('a[href]');
      if (!anchor) return;
      const ext = safeExternalUrl(anchor.getAttribute('href'));
      if (ext) {
        event.preventDefault();
        openExternalUrl(ext);
      }
    };
    el.addEventListener('click', handleProseClick);
    return () => el.removeEventListener('click', handleProseClick);
  }, [isMarkdown, loading, Boolean(error), content]);

  return html`<${Modal} wide class="workspace-reader-modal"
    title=${displayTitle}
    onClose=${onClose}
    footer=${html`
      <span class="muted small mono spacer">${meta?.path ?? file.path}</span>
      ${meta?.truncated && meta.nextOffset !== null ? html`
        <button type="button" class="ghost" disabled=${loadingMore} onClick=${event => { event.stopPropagation(); loadChunk(meta.nextOffset); }}>
          ${loadingMore ? t('Loading…', '加载中…') : t('Load more', '加载更多')}
        </button>
      ` : null}
      <button type="button" class="primary" onClick=${onClose}>${t('Close', '关闭')}</button>
    `}>
    <div class="row wrap small workspace-reader-meta">
      <span class="os-chip mono">${meta?.path ?? file.path}</span>
      ${meta?.bytes != null ? html`<${Badge}>${formatBytes(meta.bytes)}<//>` : null}
      ${meta?.totalChars != null ? html`<${Badge} kind="info">${t(`${content.length} / ${meta.totalChars} chars`, `已显示 ${content.length} / ${meta.totalChars} 字`)}<//>` : null}
      ${meta?.updatedAt ? html`<span class="muted mono">${t('Updated ', '更新于 ')}${formatViewTimestamp(meta.updatedAt)}</span>` : null}
    </div>
    ${error ? html`<div class=${`note ${isOffline ? 'warn' : 'error'}`} role="alert">
      <div class="row between wrap app-row-compact">
        <span>${isOffline
          ? t('The daemon is offline. Start it to read workspace files.', '请启动常驻进程后阅读工作区文件。')
          : error.message}</span>
        <button type="button" class="ghost tiny" onClick=${() => loadChunk(null)}>${t('Retry', '重试')}</button>
      </div>
    </div>` : null}
    ${loading ? html`<${Loading} state=${{ loading: true }} />` : !error ? html`
      <div ref=${proseRef} class="workspace-reader-body">
        ${content
          ? (isMarkdown
            ? html`<${Markdown} text=${content} />`
            : html`<pre class="workspace-plain-content mono"><code>${content}</code></pre>`)
          : html`<p class="muted small">${t('This file is empty.', '该文件当前为空。')}</p>`}
      </div>
      ${meta?.truncated && meta.nextOffset !== null ? html`
        <div class="row between wrap workspace-reader-more">
          <span class="small muted">${t(`Showing first ${content.length} of ${meta.totalChars} characters.`, `当前已显示前 ${content.length} / ${meta.totalChars} 字符。`)}</span>
          <button type="button" class="ghost tiny" disabled=${loadingMore} onClick=${event => { event.stopPropagation(); loadChunk(meta.nextOffset); }}>
            ${loadingMore ? t('Loading…', '加载中…') : t('Load more', '加载更多')}
          </button>
        </div>
      ` : null}
    ` : null}
  <//>`;
}

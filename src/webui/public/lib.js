import { createContext, render, toChildArray } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { html } from 'htm/preact';
export { html, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState };

let lang = 'en';
export const getLang = () => lang;
export const setLang = value => { lang = value; document.documentElement.lang = value === 'zh' ? 'zh-CN' : 'en'; };
/** Every string in both languages, as the daemon's own ui() does. */
export const t = (en, zh) => lang === 'zh' ? zh : en;

// Private chat and the operator's status bar share this closed vocabulary.
export function appActivityLabel(kind) {
  switch (kind) {
    case 'drawing': return t('Drawing', '正在画画');
    case 'reading': return t('Reading', '正在阅读');
    case 'writing': return t('Writing', '正在写作');
    case 'listening': return t('Listening', '正在听');
    case 'watching': return t('Watching', '正在观看');
    case 'speaking': return t('Synthesizing speech', '正在合成语音');
    case 'searching': return t('Looking something up', '正在查资料');
  }
}

/** Keep the parser's position, without copying fragments of configuration into a translated error. */
export function jsonError(error) {
  const message = error.message;
  if (getLang() !== 'zh') return message;
  const offset = /\bposition (\d+)/i.exec(message)?.[1];
  const location = /\bline (\d+) column (\d+)/i.exec(message);
  const where = [location && `第 ${location[1]} 行，第 ${location[2]} 列`, offset && `位置 ${offset}`].filter(Boolean).join('，');
  const hint = /property name/i.test(message) ? '属性名要用双引号，末项后不要加逗号。'
    : /expected ':'/i.test(message) ? '属性名后需要冒号。'
    : /unexpected end|unterminated/i.test(message) ? '请补全内容并检查引号和括号是否成对。'
    : '请检查双引号、逗号和括号。';
  return `JSON 格式有误${where ? `（${where}）` : ''}。${hint}`;
}

/** The server refused a connection that is not loopback, before doing anything. `message` already says so. */
export const LOCAL_ACCESS = 'local_access_required';

// Short reads should recover from a stalled connection. Long jobs (eval, backup,
// package installs, reloads) have their own budgets and must not be replayed.
export async function api(path, { method = 'GET', body, signal, timeout = method === 'GET' ? 20_000 : 0, reloadOnSignOut = true, sensitive = false, asBlob = false } = {}) {
  const send = method !== 'GET';
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = timeout && setTimeout(() => controller.abort(), timeout);
  const unconfirmed = () => new Error(t(
    'Could not confirm this change. Check the current state before trying again.',
    '暂时无法确认结果，请先查看当前状态再决定是否重试。',
  ));
  try {
    const response = await fetch(path, {
      ...(sensitive ? { mode: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'same-origin' } : {}),
      method, headers: send ? { 'Content-Type': 'application/json' } : {},
      body: send ? JSON.stringify(body ?? {}) : undefined,
      ...(signal || timeout ? { signal: controller.signal } : {}),
    });
    if (asBlob && response.ok) return await response.blob();
    const data = await response.json().catch(() => undefined);
    if (response.status === 401) {
      if (reloadOnSignOut) location.reload();
      throw Object.assign(new Error(t('Signed out', '已退出登录')), { status: 401 });
    }
    if (!response.ok) {
      const error = new Error((!sensitive && data?.error) || `HTTP ${response.status}`);
      if (path === '/api/overview' && response.status === 423) error.desktopVault = data?.desktopVault;
      // Only the management status controls login and revision conflicts.
      // Never carry arbitrary OAuth response fields into the UI.
      for (const key of ['category', 'errorCategory', 'upstreamStatus', 'requestTimedOut', 'target', 'billingMode', 'provider', 'retryAt',
        'quotaExceeded', 'hint', 'safeDetail', 'rawDetail', 'latencyMs', 'authOk', 'vision', 'toolCalling']) {
        if (data?.[key] !== undefined) error[key] = data[key];
      }
      if (response.status === 409 && ['secret_revision_mismatch', 'credential_binding_mismatch', 'config_changed', 'session_changed'].includes(data?.code)) {
        error.code = data.code;
      }
      // Safe even for sensitive requests: this refusal is a fixed sentence about the connection.
      if (data?.code === LOCAL_ACCESS) {
        error.code = data.code;
        error.message = t(
          `Needs a local connection: open this page at 127.0.0.1 or through an SSH tunnel. Under Docker, use the current installer or Compose file. (${data.error})`,
          `需要本机连接：请用 127.0.0.1 打开本页，或通过 SSH 隧道访问。Docker 部署请使用当前的一键安装脚本或 Compose 文件。（${data.error}）`,
        );
      }
      throw Object.assign(error, { status: response.status });
    }
    if (data === undefined) throw send ? unconfirmed() : new Error(t('Unexpected response from the server.', '服务返回了无法读取的内容。'));
    return data;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (controller.signal.aborted || error instanceof TypeError) {
      if (send) throw unconfirmed();
      throw new Error(t('Cannot reach the management service. Check the connection and retry.', '无法连接管理服务，请检查连接后重试。'));
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function downloadFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// A second submit can arrive before Preact paints a disabled button (e.g.
// Enter followed by a click). Hold the lock synchronously until work settles.
export function useOperation() {
  const active = useRef(false);
  const [busy, setBusy] = useState('');
  const run = async (name, work) => {
    if (active.current) return;
    active.current = true;
    setBusy(name);
    try { return await work(); }
    finally { active.current = false; setBusy(''); }
  };
  return [busy, run];
}

// --- notices ---
const toastListeners = new Set();
let toastSeq = 0;
export function toast(text, kind = 'info') {
  const item = { id: ++toastSeq, text: String(text), kind };
  for (const listener of toastListeners) listener(items => [...items, item]);
  const dismiss = () => {
    clearTimeout(timer);
    for (const listener of toastListeners) listener(items => items.filter(other => other.id !== item.id));
  };
  const timer = setTimeout(dismiss, kind === 'error' ? 8000 : 3800);
  return dismiss;
}
export const failed = error => toast(error?.message ?? error, 'error');

const toastMarks = {
  ok: 'm5.5 10 3 3 6-6',
  info: 'M10 6h.01M10 9v5',
  warn: 'M10 5.5v5M10 14h.01',
  error: 'M7 7l6 6M13 7l-6 6',
};

export function Toasts() {
  const [items, setItems] = useState([]);
  useEffect(() => { toastListeners.add(setItems); return () => toastListeners.delete(setItems); }, []);
  return html`<div class="toasts" role="status" aria-live="polite" aria-atomic="false">
    ${items.map(item => html`<div key=${item.id} class=${`toast ${item.kind}`}>
      <svg class="toast-mark" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="9.5" fill="currentColor" />
        <path d=${toastMarks[item.kind] ?? toastMarks.info} />
      </svg>
      <span>${item.text}</span>
    </div>`)}
  </div>`;
}

// --- formatting ---
const pad = value => String(value).padStart(2, '0');
export function time(ms, seconds = true) {
  if (!ms) return '—';
  const date = new Date(ms); const now = new Date();
  const day = date.toDateString() === now.toDateString() ? '' : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} `;
  return `${day}${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? `:${pad(date.getSeconds())}` : ''}`;
}
export function fullDate(ms) {
  if (!ms) return '—';
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export function editorialDate(ms) {
  if (!ms) return '—';
  const date = new Date(ms);
  return date.toLocaleDateString(t('en-US', 'zh-CN'), { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
}
export function duration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t(`${s}s`, `${s} 秒`);
  const m = Math.floor(s / 60);
  if (m < 60) return t(`${m}m ${s % 60}s`, `${m} 分 ${s % 60} 秒`);
  const hours = Math.floor(m / 60);
  if (hours < 48) return t(`${hours}h ${m % 60}m`, `${hours} 小时 ${m % 60} 分`);
  return t(`${Math.floor(hours / 24)}d ${hours % 24}h`, `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`);
}
export const ago = ms => ms ? t(`${duration(Date.now() - ms)} ago`, `${duration(Date.now() - ms)}前`) : '—';
export const number = value => value == null ? '—' : Number(value).toLocaleString();
export function compactNumber(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return String(Math.round(n));
}
export function formatBytes(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
export function percent(value, digits = 1) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return `${(Number(value) * 100).toFixed(digits)}%`;
}
export function money(value, currency = 'USD') {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  const symbol = currency === 'CNY' || currency === 'RMB' || currency === 'JPY' ? '¥' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : currency === 'USD' ? '$' : `${currency} `;
  if (n > 0 && n < 0.0001) return `${symbol}${n.toLocaleString('en-US', { maximumSignificantDigits: 4, useGrouping: false })}`;
  const decimals = n === 0 ? 2 : n < 0.01 ? 4 : n < 1 ? 3 : 2;
  return `${symbol}${n.toFixed(decimals)}`;
}

// --- paths in the configuration object ---
export function getPath(object, path) { return path.split('.').reduce((value, key) => value == null ? undefined : value[key], object); }
export function setPath(object, path, value) {
  const copy = structuredClone(object ?? {}); const keys = path.split('.');
  let target = copy;
  for (const key of keys.slice(0, -1)) { if (target[key] == null || typeof target[key] !== 'object') target[key] = {}; target = target[key]; }
  if (value === undefined) delete target[keys.at(-1)]; else target[keys.at(-1)] = value;
  return copy;
}

// --- data loading ---
export function useAsync(load, deps = [], { retainOnError = false } = {}) {
  const [state, setState] = useState({ loading: true });
  const seq = useRef(0);
  const pending = useRef(null);
  const reload = useCallback(async () => {
    const id = ++seq.current;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setState(previous => ({ ...previous, loading: true }));
    try {
      const data = await load(controller.signal);
      if (seq.current === id) setState({ data, loading: false });
    } catch (error) {
      if (seq.current === id && !controller.signal.aborted) {
        setState(previous => ({ data: retainOnError ? previous.data : undefined, error, loading: false }));
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }, deps);
  useEffect(() => {
    reload();
    return () => { seq.current++; pending.current?.abort(); };
  }, [reload]);
  const set = useCallback(data => {
    seq.current++;
    pending.current?.abort();
    setState({ data, loading: false });
  }, []);
  const poll = useCallback(() => { if (!pending.current) return reload(); }, [reload]);
  return { ...state, reload, poll, set };
}

// --- line diff ---
/** Lines kept, removed, and added, by longest common subsequence after the shared start and end are set aside. */
export function diffLines(before, after) {
  const a = before.split('\n'); const b = after.split('\n');
  let start = 0; while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0; while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end); const y = b.slice(start, b.length - end);
  const result = a.slice(0, start).map(text => ({ op: ' ', text }));
  if (x.length * y.length > 4_000_000) result.push(...x.map(text => ({ op: '-', text })), ...y.map(text => ({ op: '+', text })));
  else {
    const table = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) table[i][j] = x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0; let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { result.push({ op: ' ', text: x[i] }); i++; j++; }
      // On a tie the removed line comes first, as diffs are read.
      else if (i < x.length && (j >= y.length || table[i + 1][j] >= table[i][j + 1])) result.push({ op: '-', text: x[i++] });
      else result.push({ op: '+', text: y[j++] });
    }
  }
  result.push(...a.slice(a.length - end).map(text => ({ op: ' ', text })));
  return result;
}
/** Within a changed line, mark only the part that differs. */
function marked(text, other) {
  let start = 0; while (start < text.length && start < other.length && text[start] === other[start]) start++;
  let end = 0; while (end < text.length - start && end < other.length - start && text[text.length - 1 - end] === other[other.length - 1 - end]) end++;
  return html`${text.slice(0, start)}<mark>${text.slice(start, text.length - end)}</mark>${text.slice(text.length - end)}`;
}
export function DiffView({ before, after, context = 3 }) {
  const lines = useMemo(() => diffLines(before ?? '', after ?? ''), [before, after]);
  if (!lines.some(line => line.op !== ' ')) return html`<p class="muted">${t('No changes.', '没有改动。')}</p>`;
  const show = lines.map((line, index) => line.op !== ' ' || lines.slice(Math.max(0, index - context), index + context + 1).some(near => near.op !== ' '));
  const rows = []; let skipped = 0;
  lines.forEach((line, index) => {
    if (!show[index]) { skipped++; return; }
    if (skipped) { rows.push(html`<div class="diff-skip">… ${t(`${skipped} unchanged lines`, `${skipped} 行未改动`)}</div>`); skipped = 0; }
    const partner = line.op === '-' && lines[index + 1]?.op === '+' ? lines[index + 1].text : line.op === '+' && lines[index - 1]?.op === '-' ? lines[index - 1].text : undefined;
    rows.push(html`<div class=${`diff-line ${line.op === '+' ? 'add' : line.op === '-' ? 'del' : ''}`}><span class="diff-op">${line.op}</span><span>${partner !== undefined ? marked(line.text, partner) : line.text || ' '}</span></div>`);
  });
  if (skipped) rows.push(html`<div class="diff-skip">… ${t(`${skipped} unchanged lines`, `${skipped} 行未改动`)}</div>`);
  return html`<div class="diff">${rows}</div>`;
}

// --- building blocks ---
export function Card({ title, subtitle, actions, children, class: extra = '' }) {
  return html`<section class=${`card ${extra}`.trim()}>${title || actions ? html`<header class="card-head"><div class="card-head-title"><h2>${title}</h2>${subtitle ? html`<div class="card-subtitle">${subtitle}</div>` : null}</div><div class="row">${actions}</div></header>` : null}${children}</section>`;
}

export function chooseOption(select, option) {
  if (!option || option.parentElement !== select || select.matches(':disabled') || option.disabled || option.selected) return;
  option.selected = true;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

// The native select stays in the tab order for keyboard and screen reader
// navigation. Pointer users can choose a value in one click.
export function Segments({ children, class: extra = '', ...props }) {
  const field = useRef(null);
  const [pointerFocus, setPointerFocus] = useState(false);
  const options = toChildArray(children);
  const choose = (event, index) => {
    event.preventDefault();
    const select = field.current;
    if (select.matches(':disabled')) return;
    // Keep arrow keys working after a click. A focused select can match
    // :focus-visible even when the user chose a segment with the pointer.
    setPointerFocus(true);
    select.focus({ preventScroll: true });
    chooseOption(select, select.options[index]);
  };
  return html`<span class=${`choice-segments ${extra}`.trim()} data-pointer-focus=${pointerFocus ? '' : undefined}
    onKeyDown=${() => setPointerFocus(false)} onFocusOut=${() => setPointerFocus(false)}>
    <select ref=${field} ...${props}>${options}</select>
    ${options.map(({ props: option }, i) => html`<span key=${option.value} aria-hidden="true"
      class=${String(option.value) === String(props.value) ? 'selected' : ''}
      data-disabled=${option.disabled ? '' : undefined}
      onClick=${event => choose(event, i)}>${option.children}</span>`)}
  </span>`;
}

// A switch's caption names the control without making the text a click target.
const toggleLabelId = id => `label-${id}`;

export function FieldLabel({ id, toggle, children, ...props }) {
  return toggle
    ? html`<span id=${toggleLabelId(id)} ...${props}>${children}</span>`
    : html`<label for=${id} ...${props}>${children}</label>`;
}

export function Toggle({ value, onChange, disabled, label, id, accessibleName }) {
  return html`<span class=${`switch ${disabled ? 'disabled' : ''}`}>
    <input class="slider" type="checkbox" id=${id} aria-labelledby=${id ? toggleLabelId(id) : undefined}
      aria-label=${id ? undefined : accessibleName ?? label} checked=${Boolean(value)} disabled=${disabled}
      onChange=${event => onChange(event.currentTarget.checked)} />
    ${label ? html`<span>${label}</span>` : null}
  </span>`;
}
export function Badge({ kind = '', children, title }) { return html`<span title=${title} class=${`badge ${kind}`.trim()}>${children}</span>`; }

export function useMediaQuery(condition) {
  const query = useMemo(() => globalThis.matchMedia?.(condition), [condition]);
  const [matches, setMatches] = useState(Boolean(query?.matches));
  useLayoutEffect(() => {
    const resize = () => setMatches(Boolean(query?.matches));
    resize();
    query?.addEventListener?.('change', resize);
    return () => query?.removeEventListener?.('change', resize);
  }, [query]);
  return matches;
}

// The workbench can turn a page's existing heading into its navigation control.
// Standalone pages and the configuration repair screen keep a plain heading.
export const PageTitleContext = createContext(null);
export function PageTitle({ id, children, compact }) {
  const renderTitle = useContext(PageTitleContext);
  return renderTitle ? renderTitle(compact ?? children, id) : html`<h1 id=${id} tabindex="-1">${children}</h1>`;
}

export function PageHeader({ title, description, children }) {
  return html`<header class="page-head"><div class="page-head-copy"><${PageTitle}>${title}<//>${description ? html`<p class="page-description">${description}</p>` : null}</div><div class="row wrap page-head-actions">${children}</div></header>`;
}
export function StatTile({ label, value, sub, kind = '', badge, meter }) {
  return html`<div class=${`stat ${kind}`.trim()}>
    <div class="stat-top"><span class="stat-label">${label}</span>${badge ?? null}</div>
    <div class="stat-value">${value}</div>
    ${meter != null ? html`<div class="meter"><span style=${`width:${Math.round(Math.min(1, Math.max(0, meter)) * 100)}%`}></span></div>` : null}
    ${sub ? html`<div class="stat-sub">${sub}</div>` : null}
  </div>`;
}
export function EmptyState({ icon, title, description, action, compact = false }) {
  return html`<div class=${`empty-box ${compact ? 'compact' : ''}`}>
    ${icon ? html`<div class="empty-box-icon" aria-hidden="true">${icon}</div>` : null}
    <h3>${title}</h3>
    ${description ? html`<p>${description}</p>` : null}
    ${action ? html`<div class="empty-box-action">${action}</div>` : null}
  </div>`;
}
const openDialogs = [];
let savedPageScroll = null;

// Compensate for classic (layout-taking) viewport scrollbars when locking page
// scroll so opening/closing any modal causes zero horizontal reflow or shift.
function measureScrollbarGap(applyOverflow) {
  const root = document.documentElement;
  const view = document.defaultView ?? globalThis;
  const rectWidth = () => {
    const width = root?.getBoundingClientRect?.().width;
    return Number.isFinite(width) && width > 0 ? width : 0;
  };
  const beforeWidth = rectWidth();
  const innerWidth = view?.innerWidth ?? globalThis.innerWidth;
  const fallback = Number.isFinite(innerWidth) && Number.isFinite(root?.clientWidth) && root.clientWidth > 0
    ? Math.max(0, innerWidth - root.clientWidth)
    : 0;
  applyOverflow();
  const afterWidth = rectWidth();
  const raw = beforeWidth > 0 && afterWidth > 0 ? Math.max(0, afterWidth - beforeWidth) : fallback;
  return raw >= 0.01 ? Math.round(raw * 1000) / 1000 : 0;
}

function lockPageScroll() {
  const root = document.documentElement;
  const body = document.body;
  savedPageScroll = {
    overflow: body.style.overflow,
    paddingRight: body.style.paddingRight,
    scrollbarVar: root.style.getPropertyValue('--modal-scrollbar-width'),
  };
  const gap = measureScrollbarGap(() => {
    body.style.overflow = 'hidden';
  });
  if (gap > 0) {
    const value = `${gap}px`;
    root.style.setProperty('--modal-scrollbar-width', value);
    body.style.paddingRight = savedPageScroll.paddingRight
      ? `calc(${savedPageScroll.paddingRight} + ${value})`
      : value;
  } else {
    root.style.removeProperty('--modal-scrollbar-width');
  }
}

function unlockPageScroll() {
  if (!savedPageScroll) return;
  const root = document.documentElement;
  const body = document.body;
  body.style.overflow = savedPageScroll.overflow;
  body.style.paddingRight = savedPageScroll.paddingRight;
  if (savedPageScroll.scrollbarVar) root.style.setProperty('--modal-scrollbar-width', savedPageScroll.scrollbarVar);
  else root.style.removeProperty('--modal-scrollbar-width');
  savedPageScroll = null;
}

export function Modal({ title, ariaLabel, headerBadge, headerActions, onClose, children, footer, wide, busy = false, closeOnBackdrop = true, suspendParent = false, restoreFocus = () => true, class: extra = '' }) {
  const dialog = useRef(null);
  const hostRef = useRef(null);
  const focusedRef = useRef(false);
  const close = useRef();
  close.current = () => { if (!busy) onClose?.(); };

  const overlay = html`<div class=${`modal-back ${extra}`.trim()} onClick=${event => { if (closeOnBackdrop && event.target === event.currentTarget) close.current(); }}>
    <div ref=${dialog} tabIndex="-1" class=${`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label=${ariaLabel ?? title}>
      <header class="card-head">
        ${headerBadge ? html`<div class="modal-head-title"><h2>${title}</h2>${headerBadge}</div>` : html`<h2>${title}</h2>`}
        ${headerActions ? html`<div class="modal-head-actions">${headerActions}<button type="button" class="ghost icon modal-close-btn" disabled=${busy} onClick=${() => close.current()} aria-label=${t('Close', '关闭')}>✕</button></div>`
          : html`<button type="button" class="ghost icon" disabled=${busy} onClick=${() => close.current()} aria-label=${t('Close', '关闭')}>✕</button>`}
      </header>
      <div class="modal-body" inert=${busy ? '' : undefined} aria-busy=${busy}>${children}</div>
      ${footer ? html`<footer class="modal-foot">${footer}</footer>` : null}
    </div></div>`;

  // Mount every modal in a top-level portal on document.body so ancestor
  // stacking contexts (e.g. .topbar sticky z-index)
  // can never trap the backdrop below unrelated page controls.
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const parent = suspendParent && openDialogs.at(-1)?.current?.parentElement;
    if (parent) parent.hidden = true;
    if (!openDialogs.length) lockPageScroll();
    openDialogs.push(dialog);
    const host = document.createElement('div');
    host.className = 'modal-portal';
    document.body.appendChild(host);
    hostRef.current = host;
    focusedRef.current = false;
    const key = event => {
      if (openDialogs.at(-1) !== dialog || !dialog.current || event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
      if (event.key === 'Tab') {
        const items = [...dialog.current.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex="0"]')]
          .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
        const first = items[0], last = items.at(-1);
        if (!items.includes(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        } else if (event.shiftKey && document.activeElement === first) { last?.focus(); event.preventDefault(); }
        else if (!event.shiftKey && document.activeElement === last) { first?.focus(); event.preventDefault(); }
      }
    };
    addEventListener('keydown', key);
    return () => {
      removeEventListener('keydown', key);
      if (hostRef.current) {
        render(null, hostRef.current);
        hostRef.current.remove();
        hostRef.current = null;
      }
      const top = openDialogs.at(-1) === dialog;
      const index = openDialogs.indexOf(dialog);
      if (index >= 0) openDialogs.splice(index, 1);
      if (!openDialogs.length) unlockPageScroll();
      if (parent) parent.hidden = false;
      if (top && previous?.isConnected && restoreFocus()) previous.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!host.isConnected) document.body.appendChild(host);
    render(overlay, host);
    if (!focusedRef.current) {
      focusedRef.current = true;
      if (openDialogs.at(-1) === dialog && dialog.current && !dialog.current.contains(document.activeElement)) {
        (dialog.current.querySelector('[data-autofocus]') ?? dialog.current).focus({ preventScroll: true });
      }
    }
  });

  return null;
}
// The desktop dialog plugin replaces window.confirm with an asynchronous
// function. A Promise is truthy even when the operator later cancels, and
// the loopback page deliberately has no native dialog permission.
let confirmationOpen = false;
export function confirmAction(message, label = t('Confirm', '确认'), danger = false, { focusCancel = false } = {}) {
  if (confirmationOpen) return Promise.resolve(false);
  confirmationOpen = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  return new Promise(resolve => {
    let settled = false;
    const finish = approved => {
      if (settled) return;
      settled = true;
      removeEventListener('hashchange', cancel);
      render(null, host);
      host.remove();
      confirmationOpen = false;
      resolve(approved);
    };
    const cancel = () => finish(false);
    addEventListener('hashchange', cancel);
    render(html`<${Modal} class="confirm-choice" title=${t('Confirm action', '请确认操作')} onClose=${cancel}
      footer=${html`<button class="ghost" data-autofocus=${focusCancel ? '' : undefined} onClick=${cancel}>${t('Cancel', '取消')}</button>
        <button class=${danger ? 'danger' : 'primary'} onClick=${() => finish(true)}>${label}</button>`}>
      <p>${message}</p>
    <//>`, host);
  });
}

export function Tabs({ tabs, value, onChange, ariaLabel = t('Sections', '页面分区') }) {
  const strip = useRef(null);
  // Reveal a deep-linked section without moving the whole page vertically.
  useEffect(() => {
    const bar = strip.current;
    const selected = bar?.querySelector('[aria-selected="true"]');
    if (!selected || !(bar.scrollWidth > bar.clientWidth)) return;
    const item = selected.getBoundingClientRect(), view = bar.getBoundingClientRect();
    if (item.left < view.left) bar.scrollLeft -= view.left - item.left;
    if (item.right > view.right) bar.scrollLeft += item.right - view.right;
  }, [value]);
  const move = event => {
    const index = tabs.findIndex(([id]) => id === value);
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault(); onChange(tabs[next][0]); event.currentTarget.children[next]?.focus();
  };
  return html`<div ref=${strip} class="tabs" role="tablist" aria-label=${ariaLabel} onKeyDown=${move}>${tabs.map(([id, label, count]) => html`<button key=${id} role="tab" tabIndex=${value === id ? 0 : -1} aria-selected=${value === id} class=${value === id ? 'active' : ''} onClick=${() => onChange(id)}><span>${label}</span>${count !== undefined && count !== null ? html`<span class="tab-count">${count}</span>` : null}</button>`)}</div>`;
}
export function Loading({ state }) {
  if (state?.loading === false && state.data === null && !state.error) {
    return html`<div class="note" role="status">${t('This item is no longer available.', '此条记录已不可用。')}</div>`;
  }
  if (state?.error) return html`<div class="card error-card" role="alert"><div class="row between wrap"><p class="error" style="margin:0">${state.error.message}</p><button onClick=${state.reload}>${t('Retry', '重试')}</button></div></div>`;
  return html`<div class="card skeleton-card" aria-busy="true"><div class="skeleton-line short"></div><div class="skeleton-line"></div><div class="skeleton-line med"></div></div>`;
}
/** What saving means for the working context: kept across the restart, or begun afresh (persona, prompt, model, tools, and account make up its identity). */
export function ContextNote({ context }) {
  if (!context) return null;
  if (context.unknown) return html`<p class="note">${t('External app tools are checked on reload; memories are kept.', '外部应用工具将在重载时校验，记忆不受影响。')}</p>`;
  if (context.continues) return html`<p class="note ok">${t('Current context continues after restart.', '重启后会接着当前上下文继续。')}</p>`;
  if (!context.saved) return html`<p class="note">${t('No saved context yet; next start begins one.', '尚无已保存上下文，下次启动将新建。')}</p>`;
  return html`<p class="note warn">${t('Restarting starts a fresh context; memories are kept.', '重启后会开启新一轮对话上下文，记忆不受影响。')}</p>`;
}

/** One field of the configuration: shows the default in grey until set, and can go back to it. */
export function ConfigField({ form, path, type = 'string', label, help, nullable, options, select: Select = Segments, defaultValue, min, max, step, warn, placeholder, wide }) {
  const value = form.get(path);
  const fallback = defaultValue ?? (value === undefined && getPath(form.raw, path) !== undefined ? undefined : getPath(form.effective, path));
  const unset = value === undefined;
  const shown = unset ? fallback : value;
  const set = next => form.set(path, next);
  const buffered = form.buffers[path];
  const text = buffered?.text;
  const [decimal, setDecimal] = useState(null);
  const [unit, setUnit] = useState(() => typeof shown === 'number' && shown >= 60000 ? 60000 : typeof shown === 'number' && shown >= 1000 ? 1000 : 1);
  const displayLabel = type === 'ms' ? label.replace(/\s*\(ms\)|（毫秒）/g, '') : label;
  let control;
  if (type === 'bool') control = html`<${Toggle} id=${`field-${path}`} value=${shown} onChange=${set} />`;
  else if (type === 'select') control = html`<${Select} id=${`field-${path}`} value=${shown ?? ''} onChange=${event => set(event.currentTarget.value || undefined)}>${options.map(([id, name]) => html`<option value=${id}>${name}</option>`)}<//>`;
  else if (type === 'int' || type === 'number' || type === 'ms') {
    const isNull = shown === null;
    const scale = type === 'ms' ? unit : 1;
    // Reassigning a numeric value while typing discards the decimal point,
    // trailing zeros and the minus sign in inputs such as -0.05.
    const display = isNull || value === undefined ? ''
      : type === 'number' && decimal !== null && Number(decimal) === value ? decimal : String(value / scale);
    control = html`<div class="row">
      <input id=${`field-${path}`} type="number" class="num" value=${display} placeholder=${isNull ? t('unlimited', '不限') : fallback == null ? placeholder ?? '' : fallback / scale} min=${min == null ? undefined : min / scale} max=${max == null ? undefined : max / scale} step=${step ?? (type === 'number' || type === 'ms' ? 'any' : 1)} disabled=${isNull}
        onInput=${event => {
          const raw = event.currentTarget.value;
          if (type === 'number') setDecimal(raw);
          set(raw === '' ? undefined : type === 'number' ? Number(raw) : Math.round(Number(raw) * scale));
        }} onBlur=${() => setDecimal(null)} />
      ${type === 'ms' ? html`<${Segments} class="time-unit" aria-label=${t(`${displayLabel} unit`, `${displayLabel}单位`)} value=${unit} onChange=${event => setUnit(Number(event.currentTarget.value))}>${[[1, t('ms', '毫秒')], [1000, t('seconds', '秒')], [60000, t('minutes', '分钟')], [3600000, t('hours', '小时')]].map(([scale, name]) => html`<option value=${scale}>${name}</option>`)}<//>` : null}
      ${nullable ? html`<label class="check"><input type="checkbox" checked=${isNull} onChange=${event => set(event.currentTarget.checked ? null : fallback ?? 1)} />${t('unlimited', '不限')}</label>` : null}
    </div>`;
  } else if (type === 'list' || type === 'intlist' || type === 'json') {
    const list = type !== 'json';
    const current = list ? (Array.isArray(shown) ? shown.join('\n') : '') : JSON.stringify(shown, null, 2) ?? '';
    const edit = event => {
      const input = event.currentTarget.value;
      let parsed;
      if (list) {
        const items = input.split('\n').map(item => item.trim()).filter(Boolean);
        parsed = type === 'intlist' ? items.map(item => /^\d+$/.test(item) ? Number(item) : item) : items;
      } else {
        try { parsed = input.trim() ? JSON.parse(input) : undefined; }
        catch {
          form.buffer(path, { text: input, error: t(`Fix the JSON in ${label}.`, `请修正「${label}」的 JSON 格式。`) });
          return;
        }
      }
      set(parsed);
      form.buffer(path, { text: input });
    };
    control = html`<textarea id=${`field-${path}`} class=${list ? '' : 'mono'} rows=${list ? Math.min(8, Math.max(2, (text ?? current).split('\n').length + 1)) : 6}
      aria-invalid=${Boolean(buffered?.error)} aria-describedby=${buffered?.error ? 'invalid-' + path : undefined}
      value=${text ?? (list && unset ? '' : current)} placeholder=${list && unset ? current : ''}
      onInput=${edit} onBlur=${() => { if (!buffered?.error) form.buffer(path, null); }}></textarea>
      ${buffered?.error ? html`<p class="field-help error" id=${'invalid-' + path}>${buffered.error}</p>` : null}`;
  } else control = html`<input id=${`field-${path}`} type="text" value=${value ?? ''} placeholder=${fallback ?? placeholder ?? ''} onInput=${event => set(event.currentTarget.value === '' ? undefined : event.currentTarget.value)} spellcheck="false" />`;
  return html`<div class=${`field ${type === 'bool' ? 'field-bool' : ''} ${wide ? 'wide' : ''}`.trim()}>
    <div class="field-label"><${FieldLabel} id=${`field-${path}`} toggle=${type === 'bool'}>${displayLabel}<//>${unset && fallback !== undefined ? html`<${Badge}>${t('default', '默认')}<//>` : null}
      ${!unset ? html`<button class="ghost tiny" title=${t('Back to the default', '恢复默认')} aria-label=${t(`Reset ${displayLabel}`, `重置${displayLabel}`)} onClick=${() => form.set(path, undefined)}>↺</button>` : null}</div>
    <div class="field-control">${control}</div>
    ${help ? html`<div class="field-help">${help}</div>` : null}
    ${warn ? html`<div class="field-help warn">${warn}</div>` : null}
  </div>`;
}

// A conflict invalidates the whole set of results, not just the failing call.
// Read a new snapshot without advancing the versions on an open editor. Only
// the operator can adopt it, and adoption never resubmits the failed operation.
export function useRevisionReview(adopt, { providers = false, invalidate } = {}) {
  const [state, set] = useState(null);
  const epoch = useRef(0);
  useLayoutEffect(() => () => { epoch.current++; }, []);
  const version = epoch.current;
  const active = () => version === epoch.current;
  const recover = async () => {
    if (!active()) return;
    const id = ++epoch.current;
    invalidate?.();
    set({ loading: true });
    try {
      const [config, secrets, account, profiles] = await Promise.all([
        api('/api/config'), api('/api/secrets', { sensitive: true }),
        api('/api/oauth/deepseek/status', { sensitive: true }).catch(() => null),
        providers ? api('/api/providers') : null,
      ]);
      if (!config?.hash || !secrets?.revision || (account?.secretRevision && account.secretRevision !== secrets.revision)
        || (providers && !Array.isArray(profiles?.providers))) throw new Error();
      if (epoch.current === id) set({ config, secrets, status: account?.status, profiles });
    } catch {
      if (epoch.current === id) set({ failed: true });
    }
  };
  const reject = error => {
    if (![409, 422].includes(error?.status)) return false;
    if (!state) void recover();
    return true;
  };
  const acknowledge = () => {
    if (!active() || !state || state.loading) return;
    if (state.failed) return recover();
    epoch.current++;
    adopt(state);
    set(null);
  };
  return { active, reject, version, blocked: Boolean(state), state, acknowledge };
}

export function RevisionNotice({ review }) {
  const { state, acknowledge } = review;
  const notice = useRef(null);
  useLayoutEffect(() => {
    if (state) notice.current?.scrollIntoView?.({ block: 'nearest' });
  }, [Boolean(state)]);
  if (!state) return null;
  return html`<div ref=${notice} class="note warn row wrap between revision-notice" role="alert">
    <span>${state.failed ? t('Could not reload the settings.', '未能读取最新设置。')
      : t('Settings changed elsewhere. Check the endpoint and credential again. Your draft is kept.',
        '配置或凭据已变更，草稿已保留。请重新核对接口和凭据。')}</span>
    <button type="button" disabled=${state.loading} onClick=${acknowledge}>
      ${state.failed ? t('Retry', '重试') : t('Load latest', '加载最新设置')}
    </button>
  </div>`;
}

/**
 * The configuration as one draft shared by a page's fields. Saving sends the whole file with the version it was read at,
 * so an edit made elsewhere in the meantime is refused rather than overwritten.
 */
export function useConfigDraft(profiles) {
  const secrets = useAsync(signal => api('/api/secrets', { signal, sensitive: true }), [], { retainOnError: true });
  const state = useAsync(signal => api('/api/config', { signal }));
  const revisionReview = useRevisionReview(snapshot => {
    state.set(snapshot.config);
    secrets.set(snapshot.secrets);
    profiles?.set(snapshot.profiles);
  }, { providers: Boolean(profiles) });
  const [edited, edit] = useState(null);
  // Multiline editors keep the exact text while typing. Invalid buffers must
  // never silently fall back to the previously parsed value during review.
  const [buffers, setBuffers] = useState({});
  const buffer = (path, entry) => setBuffers(previous => {
    const next = { ...previous };
    if (entry) next[path] = entry;
    else delete next[path];
    return next;
  });
  const raw = state.data?.raw;
  const draft = edited ?? raw;
  const latest = useRef(null);
  latest.current = { draft, buffers };
  const blocked = Object.values(buffers).find(entry => entry.error)?.error;
  const dirty = Boolean(raw && (blocked || JSON.stringify(raw) !== JSON.stringify(draft)));
  // Schema controls can also keep an in-progress JSON editor of their own.
  // A whole-draft replacement (including Discard) resets these controls.
  const [draftEpoch, setDraftEpoch] = useState(0);
  const replace = value => { setBuffers({}); edit(value); setDraftEpoch(epoch => epoch + 1); };
  const accept = (saved, result) => {
    if (!result?.hash) throw new Error(t('Missing save confirmation. Check the file before retrying.', '没有收到保存确认，请先检查文件。'));
    state.set({ ...state.data, ...result, raw: saved, text: JSON.stringify(saved, null, 2) + '\n', error: null });
    // Do not let a late response reset edits made since this exact submission.
    edit(current => current === saved ? null : current);
  };
  const reload = async () => {
    const next = await api('/api/config');
    if (draft !== latest.current.draft || buffers !== latest.current.buffers) {
      throw new Error(t('The draft changed while loading. Your edits are still here.', '加载时草稿有改动，已保留你的输入。'));
    }
    state.set(next);
    replace(null);
  };
  return {
    state, raw, draft, draftEpoch, dirty, blocked, buffers, buffer,
    secrets, credentialRevision: secrets.data?.revision, revisionReview,
    effective: state.data?.effective ?? {}, hash: state.data?.hash, error: state.data?.error,
    get: path => getPath(draft, path),
    set: (path, value) => {
      if (value === undefined) {
        setBuffers(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== path && !key.startsWith(path + '.'))));
      }
      edit(current => setPath(current ?? raw, path, value));
    },
    replace, accept, discard: () => replace(null), reload,
  };
}

export function SaveBar({ form, onSaved, savedMessage }) {
  const [checked, setChecked] = useState(null);
  const [busy, run] = useOperation();
  const [error, setError] = useState(null);
  const guard = form.revisionReview;
  const review = !form.blocked && !guard.blocked && checked?.epoch === guard.version
    && checked?.role === form.activePath && checked?.secretRevision === form.credentialRevision && checked?.draft === form.draft && checked?.hash === form.hash && checked?.target === form.saveTarget ? checked : null;
  const discard = () => { form.discard(); setChecked(null); setError(null); };
  if (guard.blocked) return html`<div class="savebar"><${RevisionNotice} review=${guard} /></div>`;
  if (!form.dirty && !review) return null;
  const open = () => run('check', async () => {
    if (form.blocked || !guard.active()) return;
    setError(null);
    try {
      const result = await api('/api/config/check', { method: 'POST', body: { raw: form.draft }, timeout: 20_000 });
      setChecked({ ...result, draft: form.draft, hash: form.hash, secretRevision: form.credentialRevision, epoch: guard.version, role: form.activePath, target: form.saveTarget });
    } catch (err) { if (!guard.reject(err)) setError(err); }
  });
  const save = () => run('save', async () => {
    if (!review?.valid) return;
    setError(null);
    try {
      if (form.beforeSave) await form.beforeSave();
      if (!guard.active()) return;
      const result = await api('/api/config', { method: 'PUT', body: { raw: review.draft, hash: review.hash, secretRevision: review.secretRevision }, timeout: 30_000 });
      if (!guard.active()) return;
      form.accept(review.draft, result);
      setChecked(null);
      toast(savedMessage ?? t('Saved. Restart to apply.', '已保存，重启后生效。'), 'ok');
      onSaved?.(result);
    } catch (err) {
      if (!guard.reject(err)) setError(err);
      setChecked(null);
    }
  });
  return html`
    <div class="savebar"><div aria-live="polite">
      <strong>${form.blocked || t('Unsaved settings', '设置尚未保存')}</strong>
      ${error ? html`<div class="small error" role="alert">${error.message}</div>` : null}
    </div>
    <div class="row wrap">
      <button class="ghost" disabled=${Boolean(busy)} onClick=${discard}>${t('Discard', '放弃')}</button>
      <button class="primary" disabled=${Boolean(busy || form.blocked || form.secrets.loading)} onClick=${open}>${busy === 'check' ? t('Checking…', '检查中…') : t('Review and save…', '检查并保存…')}</button>
    </div></div>
    ${review ? html`<${Modal} wide busy=${Boolean(busy)} title=${t('Save config.json', '保存 config.json')} onClose=${() => setChecked(null)}
      footer=${html`<button class="ghost" disabled=${Boolean(busy)} onClick=${() => setChecked(null)}>${t('Cancel', '取消')}</button><button class="primary" disabled=${Boolean(busy) || !review.valid} onClick=${save}>${busy === 'save' ? t('Saving…', '保存中…') : t('Save', '保存')}</button>`}>
      ${review.valid ? html`<${ContextNote} context=${review.context} />` : html`<p class="note error">${review.error}</p>`}
      ${review.valid && review.context?.models?.problems.length ? html`<div class="note warn"><p>${t('Models are not ready to start yet:', '模型尚未就绪，启动前需要修复：')}</p>${review.context.models.problems.map(problem => html`<div>${problem}</div>`)}</div>` : null}
      <${DiffView} before=${JSON.stringify(form.raw, null, 2)} after=${JSON.stringify(review.draft, null, 2)} />
    <//>` : null}`;
}

import { APPEARANCE_KEY, DEFAULT_APPEARANCE, applyAppearance, readAppearance } from './theme.js';

function restoreAppearance() {
  let appearance = DEFAULT_APPEARANCE;
  try { appearance = readAppearance(localStorage); } catch { /* Private browsing can deny storage. */ }
  applyAppearance(appearance);
}
restoreAppearance();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', restoreAppearance);
addEventListener('storage', event => { if (event.key === APPEARANCE_KEY || event.key === null) restoreAppearance(); });

const token = document.getElementById('login-token');
const reveal = document.getElementById('login-reveal');
reveal.hidden = false;
reveal.addEventListener('click', () => {
  const visible = token.type === 'password';
  token.type = visible ? 'text' : 'password';
  reveal.setAttribute('aria-pressed', String(visible));
  reveal.textContent = visible ? reveal.dataset.hide : reveal.dataset.show;
});
token.addEventListener('input', () => {
  token.setAttribute('aria-invalid', 'false');
  const error = document.getElementById('login-error');
  if (error) error.hidden = true;
});

function showAutoSignInError(message) {
  let el = document.getElementById('login-error');
  if (!el && token?.form) {
    el = document.createElement('p');
    el.id = 'login-error';
    el.className = 'login-error';
    el.setAttribute('role', 'alert');
    token.form.insertBefore(el, token.form.querySelector('.login-submit'));
  }
  if (el) {
    el.hidden = false;
    el.textContent = message;
  }
}

/**
 * In the Tauri desktop shell, fetch the per-session random token from origin-checked Rust IPC
 * (never exposed in URL query strings, preserving ADR-0020) and submit the standard
 * same-origin POST /login form once to obtain the HttpOnly session cookie.
 */
async function tryDesktopAutoSignIn() {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return;
  const form = token?.form;
  if (!form) return;

  // Never loop automatically if the previous login attempt already returned a 401 error.
  if (document.getElementById('login-error')) {
    try { sessionStorage.removeItem('qiuyue_auto_login_tried'); } catch { /* ignore */ }
    return;
  }
  try {
    if (sessionStorage.getItem('qiuyue_auto_login_tried') === '1') return;
    sessionStorage.setItem('qiuyue_auto_login_tried', '1');
  } catch { /* private storage fallback */ }

  try {
    const desktopToken = await invoke('consume_session_token');
    if (typeof desktopToken === 'string' && desktopToken.length > 0) {
      token.value = desktopToken;
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
      return;
    }
    showAutoSignInError('Desktop session token was empty. Restart Qiuyue OS desktop client.');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    showAutoSignInError(`Desktop automatic sign-in failed: ${detail}`);
  }
}
void tryDesktopAutoSignIn();

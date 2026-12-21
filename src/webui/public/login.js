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

/**
 * In the Tauri desktop shell, fetch the per-session random token from Rust IPC
 * (never exposed in URL query strings, preserving ADR-0020) and submit the
 * same-origin POST login form automatically to obtain the HttpOnly session cookie.
 */
async function tryDesktopAutoSignIn() {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return;
  const form = token?.form;
  if (!form) return;
  try {
    const desktopToken = await invoke('consume_session_token');
    if (typeof desktopToken === 'string' && desktopToken.length > 0) {
      token.value = desktopToken;
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    }
  } catch {
    // Fall back to the standard manual token form if desktop IPC is unavailable.
  }
}
void tryDesktopAutoSignIn();

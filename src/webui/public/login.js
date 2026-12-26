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

// Keep the desktop credential inside the origin-checked bridge and the same
// POST form as a browser login. A failed IPC call never consumes an attempt.
function desktopSignIn(invoke, form) {
  const zh = document.documentElement.lang.startsWith('zh') || navigator.language?.toLowerCase().startsWith('zh');
  const t = (en, cn) => zh ? cn : en;
  const status = document.getElementById('desktop-status');
  const retry = document.getElementById('desktop-retry');
  const key = 'qiuyue_auto_login_tried';
  let pending = false;
  let timer;
  document.getElementById('manual-signin').hidden = true;
  document.getElementById('desktop-signin').hidden = false;
  document.getElementById('login-title').textContent = t('Open the control panel', '进入控制面板');
  retry.textContent = t('Retry sign-in', '重试登录');
  token.autocomplete = 'off';

  function recover() {
    clearTimeout(timer);
    token.value = '';
    pending = false;
    retry.hidden = retry.disabled = false;
    status.textContent = t('Sign-in interrupted. If retrying fails, quit from the tray and reopen Qiuyue OS.',
      '自动登录中断。若重试失败，请从托盘退出后重新打开。');
    retry.focus();
  }
  async function signIn() {
    if (pending) return;
    pending = true;
    retry.hidden = retry.disabled = true;
    status.textContent = t('Signing in on this device…', '正在使用本机会话登录…');
    try {
      const value = await Promise.race([
        invoke('consume_session_token'),
        new Promise((_, reject) => { timer = setTimeout(reject, 8000); }),
      ]);
      clearTimeout(timer);
      if (typeof value !== 'string' || !value) { recover(); return; }
      token.value = value;
      try { sessionStorage.setItem(key, '1'); } catch { /* Private browsing */ }
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
      timer = setTimeout(recover, 12_000);
    } catch { recover(); }
  }
  retry.addEventListener('click', signIn);
  // A rejected POST or a disabled cookie jar must not cause a redirect loop.
  let previous = Boolean(document.getElementById('login-error'));
  try { previous ||= sessionStorage.getItem(key) === '1'; } catch { /* Private browsing */ }
  if (previous) recover();
  else void signIn();
}

if (typeof window.__TAURI_INTERNALS__?.invoke === 'function' && token?.form) {
  desktopSignIn(window.__TAURI_INTERNALS__.invoke, token.form);
}

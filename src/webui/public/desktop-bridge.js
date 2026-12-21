/** Thin browser-side bridge to Tauri v2 IPC commands; safely degrades to no-ops in ordinary browsers. */

function tauriInvoke() {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function'
    ? window.__TAURI_INTERNALS__.invoke
    : null;
}

export function isDesktopShell() {
  return Boolean(tauriInvoke());
}

export async function invokeDesktop(command, args = {}) {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  return invoke(command, args);
}

export async function openDataDir() {
  return invokeDesktop('open_data_dir');
}

export async function openExternalUrl(url) {
  if (!url) return;
  if (isDesktopShell()) {
    try {
      await invokeDesktop('open_external_url', { url });
      return;
    } catch { /* fall through to browser open */ }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function applyDesktopProxySettings() {
  return invokeDesktop('apply_proxy_settings');
}

export async function getDesktopAutostart() {
  const result = await invokeDesktop('get_autostart');
  return Boolean(result);
}

export async function setDesktopAutostart(enabled) {
  return invokeDesktop('set_autostart', { enabled: Boolean(enabled) });
}

export async function quitDesktopApp() {
  if (isDesktopShell()) {
    return invokeDesktop('quit_app');
  }
  return null;
}

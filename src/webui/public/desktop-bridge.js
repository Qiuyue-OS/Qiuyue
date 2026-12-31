import { failed, t } from './lib.js';

/** Thin browser-side bridge to Tauri v2 IPC commands; safely degrades to no-ops in ordinary browsers. */

function tauriInvoke() {
  const bridge = typeof window !== 'undefined' && window.__TAURI_INTERNALS__;
  // Only the main window has desktop permissions. The mini chat uses ordinary browser controls.
  if (bridge?.metadata?.currentWindow?.label === 'mini') return null;
  return typeof bridge?.invoke === 'function' ? bridge.invoke : null;
}

export function isDesktopShell() {
  return Boolean(tauriInvoke());
}

export async function invokeDesktop(command, args = {}) {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  let timer;
  try {
    return await Promise.race([
      invoke(command, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(t('Desktop did not respond. Check its state before retrying.', '桌面端未响应，请先核对当前状态。'))), 10_000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function openDataDir() {
  return invokeDesktop('open_data_dir');
}

export async function openExternalUrl(url, { privateUrl = false } = {}) {
  if (!url) return;
  if (isDesktopShell()) {
    try {
      await invokeDesktop('open_external_url', { url });
      return;
    } catch (err) {
      // Opener errors can contain the entire URL. Never expose a sign-in request in a toast.
      if (privateUrl) return false;
      failed(err);
      return;
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function getDesktopAutostart() {
  const result = await invokeDesktop('get_autostart');
  if (typeof result !== 'boolean') throw new Error(t('Cannot read login startup settings.', '未能读取登录时启动设置。'));
  return result;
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

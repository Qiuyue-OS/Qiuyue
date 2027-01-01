import { api, t } from './lib.js';

// This only establishes eligibility. The daemon can be ready while a
// nonessential App failed to start, so verify its view before navigating.
export function openLifeAtLaunch(overview, hash) {
  return !hash && Boolean(overview.desktop?.desktop && overview.desktop.settings?.openLife !== false
    && overview.onboarding?.ready && overview.onboarding.hasEnabledLocalChat && overview.config?.valid
    && overview.status?.ready === true && !['activating', 'deactivating'].includes(overview.service?.ActiveState)
    && overview.daemon?.running !== false && !overview.daemon?.changed?.length && !shouldOpenSetup(overview, hash));
}

export function awaitingLifeStartup(overview, hash) {
  const setup = overview.onboarding;
  return !hash && Boolean(overview.desktop?.desktop && overview.desktop.settings?.openLife !== false
    && setup?.modelReady && setup?.personaExists && setup?.hasEnabledLocalChat && overview.config?.valid
    && !overview.daemon?.changed?.length && overview.service?.ActiveState !== 'deactivating'
    && (overview.service?.ActiveState === 'activating' || overview.status?.ready === false));
}

// The step is a hint only. Configuration and credential readiness live on disk.
const WIZARD_STEP_KEY = 'qiuyue_wizard_step';
const SETUP_LANG_KEY = 'qiuyue_setup_language';
export const BACKUPS_ROUTE = '#/backups';

// Before initialization overview.lang is a placeholder. Keep the chosen
// language for recovery in this tab without creating a profile on disk.
export function setupLanguage(overview) {
  if (overview?.onboarding?.configExists) return overview.lang || 'en';
  try {
    const lang = sessionStorage.getItem(SETUP_LANG_KEY);
    if (lang === 'zh' || lang === 'en') return lang;
  } catch { /* optional storage */ }
  return globalThis.navigator?.language?.toLowerCase().startsWith('zh') ? 'zh' : (overview?.lang || 'en');
}

export function rememberSetupLanguage(lang) {
  try {
    if (lang) sessionStorage.setItem(SETUP_LANG_KEY, lang);
    else sessionStorage.removeItem(SETUP_LANG_KEY);
  } catch { /* The current page still retains its language. */ }
}

export function writeSavedWizardStep(step) {
  try {
    if (step == null) sessionStorage.removeItem(WIZARD_STEP_KEY);
    else sessionStorage.setItem(WIZARD_STEP_KEY, String(step));
  } catch { /* The next launch can derive a safe step from the saved files. */ }
}

function savedStep() {
  try {
    const value = Number(sessionStorage.getItem(WIZARD_STEP_KEY));
    return [1, 2, 3].includes(value) ? value : null;
  } catch { return null; }
}

export function shouldOpenSetup(overview, hash) {
  const setup = overview?.onboarding;
  if (!setup) return false;
  const step = savedStep();
  // Respect a link from the panel, particularly the repair editor.
  if (hash && (!step || hash === BACKUPS_ROUTE)) return false;
  if (setup.ready && (setup.hasEnabledLocalChat || !overview?.desktop?.desktop)) return false;
  if (setup.configExists === false) return true;
  if (setup.configValid === false || setup.personaExists === false) return false;
  if (setup.ready && setup.hasEnabledLocalChat) return false;
  return Boolean(step || !setup.modelReady);
}

export function initialStepFor(overview) {
  const setup = overview?.onboarding;
  if (!setup?.configExists) return 1;
  const step = savedStep();
  if (step === 1) return 1;
  if (step === 2 || !setup.modelReady) return 2;
  return 3;
}

const READY_POLL_MS = 500;

/** Verify readiness before every retry. A successful start command is not
 * evidence that this profile's Local Chat view is actually available. */
export async function openStarterChat({
  refresh, progress, expectedHash, secretRevision, onInstalled, readyTimeout = 30_000,
}) {
  const read = async () => {
    const overview = await refresh();
    if (!overview?.onboarding || !overview.daemon || !overview.config?.hash) {
      throw new Error(t('Cannot verify service status. Check the connection and retry.', '暂时无法确认服务状态，请检查连接后重试。'));
    }
    return overview;
  };
  const changed = () => Object.assign(new Error(t(
    'The settings or keys changed. Load the latest version before starting.',
    '配置或密钥有改动，请加载最新设置后再启动。',
  )), { status: 409, changed: true });
  progress('check');
  let current = await read();
  if (!expectedHash || current.config.hash !== expectedHash) throw changed();
  if (!secretRevision || (await api('/api/secrets'))?.revision !== secretRevision) throw changed();
  const setup = current.onboarding;
  if (!setup.configValid || !setup.personaExists || !setup.modelReady) {
    throw new Error(setup.modelProblem || current.config.error || t('Review the model and its key first.', '请先检查模型和密钥。'));
  }
  if (['waiting', 'running'].includes(current.job?.state) || ['activating', 'deactivating'].includes(current.service?.ActiveState)) {
    throw new Error(t('The service is changing state. Check again shortly.', '服务正在切换状态，请稍后重新检查。'));
  }
  if (current.daemon.running && current.daemon.changed?.length) {
    throw new Error(t('Restart from Overview to apply your saved settings.', '请进入总览重启服务，应用刚保存的设置。'));
  }

  if (!setup.hasEnabledLocalChat) {
    progress('install');
    const result = await api('/api/onboarding/local-chat', {
      method: 'POST', body: { hash: current.config.hash }, timeout: 60_000,
    });
    current = await read();
    if (!result?.instanceId || !current.onboarding.hasEnabledLocalChat) {
      throw new Error(t('Local Chat is not enabled. Check Apps in the panel.', '本地对话尚未启用，请到面板的「应用与账号」检查。'));
    }
    await onInstalled(current.config.hash);
    if (result.reloadError || result.reload?.status === 'failed') {
      throw new Error(result.reloadError || result.reload.error || t('Check Local Chat in Apps.', '请在「应用与账号」中检查本地对话。'));
    }
    if (result.reload?.status === 'restart_required') {
      throw new Error(t('Restart from Overview to enable Local Chat.', '请进入总览重启服务，启用本地对话。'));
    }
    expectedHash = current.config.hash;
  }

  if (!current.daemon.running) {
    progress('start');
    await api('/api/service', { method: 'POST', body: { action: 'start' }, timeout: 35_000 });
    current = await read();
  }
  // systemd reports the start before the daemon has finished initializing.
  const ready = () => current.daemon.running && current.status?.ready === true;
  const deadline = Date.now() + readyTimeout;
  while (!ready() && current.config.hash === expectedHash
    && current.service?.ActiveState !== 'failed' && Date.now() < deadline) {
    progress('start');
    await new Promise(resolve => setTimeout(resolve, READY_POLL_MS));
    // One missed reading while the daemon boots is not a verdict.
    current = await read().catch(() => current);
  }
  if (current.config.hash !== expectedHash) throw changed();
  if (!ready()) {
    throw new Error(current.service?.lastError || t('The service is not ready. Retry to check its status.', '服务尚未就绪。重试会先检查当前状态。'));
  }

  progress('verify');
  await verifyLocalChatView(current.onboarding);
  return current;
}

// Read the same primary instance and room used by Life. Never install, start,
// or send anything as part of this check, and do not retain the returned item.
export async function verifyLocalChatView(setup, { signal, timeout, reloadOnSignOut } = {}) {
  const chat = setup.localChatInstances?.find(instance => instance.enabled);
  if (!chat?.instanceId || !setup.hasEnabledLocalChat) {
    throw new Error(t('Local Chat is not enabled.', '本地对话尚未启用。'));
  }
  const view = setup.localChatViews?.[0]?.id || 'messages';
  const roomId = chat.defaultRoom || 'main';
  const query = new URLSearchParams({ roomId, limit: '1' });
  const result = await api(`/api/apps/${encodeURIComponent(chat.instanceId)}/view/${encodeURIComponent(view)}?${query}`, {
    signal, timeout, reloadOnSignOut,
  });
  if (result?.instanceId !== chat.instanceId || result.appId !== 'local-chat'
    || (result.view && result.view.id !== view) || !Array.isArray(result.data?.items)
    || (result.data.roomId !== undefined && result.data.roomId !== roomId)) {
    throw new Error(t('Cannot confirm the Local Chat view. Retry or inspect Apps.', '暂时无法打开本地对话，请重试或前往「应用与账号」检查。'));
  }
}

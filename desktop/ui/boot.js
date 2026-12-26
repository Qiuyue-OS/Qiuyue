const zh = navigator.language?.toLowerCase().startsWith('zh');
const t = (en, cn) => zh ? cn : en;
const byId = id => document.getElementById(id);
const boot = byId('boot'), title = byId('title'), statusLine = byId('status');
const actions = byId('actions'), details = byId('error-details'), log = byId('error');
const retry = byId('retry'), copy = byId('copy');
const copyLabel = t('Copy diagnostics', '复制诊断信息');
document.documentElement.lang = t('en', 'zh-CN');
byId('product').textContent = t('Qiuyue OS', '秋月 OS');
byId('details-summary').textContent = t('Technical details', '技术详情');
retry.textContent = t('Retry', '重试');
copy.textContent = copyLabel;

let running = false;
let pollTimer;
let copyTimer;
let copyGeneration = 0;
function preparing() {
  copyGeneration++;
  clearTimeout(copyTimer);
  copy.textContent = copyLabel;
  boot.classList.remove('failed');
  retry.disabled = true;
  actions.hidden = details.hidden = true;
  details.open = false;
  title.textContent = t('Starting Qiuyue OS', '正在启动秋月 OS');
  statusLine.textContent = t('Preparing the local service…', '正在准备本地服务…');
}

function failed(detail, guidance, heading = t('Startup status unavailable', '无法确认启动状态')) {
  clearTimeout(pollTimer);
  running = false;
  boot.classList.add('failed');
  title.textContent = heading;
  statusLine.textContent = guidance;
  log.textContent = String(detail);
  actions.hidden = details.hidden = false;
  retry.disabled = false;
  retry.focus();
}

copy.addEventListener('click', async () => {
  const generation = ++copyGeneration;
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(log.textContent);
    if (generation !== copyGeneration) return;
    copy.textContent = t('Copied', '已复制');
    copyTimer = setTimeout(() => { copy.textContent = copyLabel; }, 1800);
  } catch {
    if (generation !== copyGeneration) return;
    details.open = true;
    log.focus();
    copy.textContent = t('Select and copy below', '请手动复制下方内容');
  }
});

async function invoke(command, budget) {
  const send = window.__TAURI_INTERNALS__?.invoke;
  if (typeof send !== 'function') throw new Error(t('Desktop bridge unavailable.', '桌面连接未就绪。'));
  let timer;
  try {
    return await Promise.race([
      send(command),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(t('Desktop status timed out.', '读取桌面状态超时。'))), budget);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function loginUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/login'
    || url.username || url.password || url.search || url.hash) {
    throw new Error(t('Invalid local sign-in address.', '本地登录地址无效。'));
  }
  return url.href;
}

// Only the splash navigates. On a lost IPC reply check the supervisor before
// requesting a restart, so a late successful boot is never torn down.
async function check(restart = false, started = Date.now()) {
  try {
    const state = await invoke('get_boot_state', 4000);
    if (state?.loginUrl) {
      title.textContent = t('Local service ready', '本地服务已就绪');
      statusLine.textContent = t('Opening the control panel…', '正在打开控制面板…');
      location.replace(loginUrl(state.loginUrl));
      pollTimer = setTimeout(() => failed(t('Navigation did not complete.', '登录页未响应。'),
        t('Retry to reconnect to the local service.', '请重试连接本地服务。'),
        t('Could not open the control panel', '无法打开控制面板')), 10_000);
      return;
    }
    if (state?.error) {
      if (!restart) {
        failed(state.error,
          t('Check app files and data folder access, then retry.', '请检查应用文件和数据目录权限后重试。'),
          t('Could not start Qiuyue OS', '秋月 OS 启动失败'));
        return;
      }
      await invoke('retry_boot', 26_000);
      return check(false);
    }
    if (Date.now() - started > 26_000) {
      failed(t('No confirmed service status.', '还未收到服务的启动结果。'),
        t('Retry to check whether startup has completed.', '点击“重试”查看启动结果。'));
      return;
    }
    pollTimer = setTimeout(() => check(false, started), 240);
  } catch (error) {
    failed(error?.message ?? error, t('Retry. If that fails, quit from the tray and reopen the app.',
      '请重试。若仍无法连接，请从托盘退出后重新打开。'));
  }
}

retry.addEventListener('click', () => {
  if (running) return;
  running = true;
  preparing();
  void check(true);
});
running = true;
preparing();
pollTimer = setTimeout(() => check(), 120);

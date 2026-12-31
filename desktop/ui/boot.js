const language = window.location?.hash;
const zh = language === '#zh' || (language !== '#en' && navigator.language?.toLowerCase().startsWith('zh'));
const t = (en, cn) => zh ? cn : en;
const byId = id => document.getElementById(id);
const boot = byId('boot'), title = byId('title'), statusLine = byId('status');
const actions = byId('actions'), details = byId('error-details'), log = byId('error');
const retry = byId('retry'), copy = byId('copy');
const progress = byId('progress'), logs = byId('logs');
const logsLabel = t('Open logs folder', '打开日志文件夹');
const copyLabel = t('Copy diagnostics', '复制诊断信息');
document.documentElement.lang = t('en', 'zh-CN');
byId('product').textContent = document.title = t('Qiuyue OS', '秋月 OS');
byId('details-summary').textContent = t('Technical details', '技术详情');
retry.textContent = t('Retry startup', '重新启动');
logs.textContent = logsLabel;
copy.textContent = copyLabel;

const stages = [
  t('Starting the core service', '启动核心服务'),
  t('Waiting for the service to respond', '等待接口就绪'),
  t('Opening Qiuyue OS', '打开秋月界面'),
];
function stage(step) {
  if (!progress.hidden && progress.value === step) return;
  progress.hidden = false;
  progress.value = step;
  statusLine.textContent = `${step} / 3 · ${stages[step - 1]}`;
}

const reasons = {
  portBusy: [t('Port in use', '端口被占用'),
    t('Close the app using the port, then retry.', '关闭占用端口的应用后重试。')],
  runtimeMissing: [t('Runtime files missing', '运行文件缺失'),
    t('Reinstall Qiuyue OS or extract the full portable archive.', '请重新安装秋月 OS，或完整解压便携版。')],
  timeout: [t('Startup timed out', '启动超时'),
    t('Retry startup. If it times out again, check the logs.', '请重试。若再次超时，请查看日志。')],
  exited: [t('Service exited during startup', '服务在启动时退出'),
    t('Check the logs, then retry.', '请查看日志后重试。')],
  interface: [t('Local interface unavailable', '本地接口未就绪'),
    t('Retry startup. If this continues, check the app files.', '请重试。若仍无法连接，请检查应用文件。')],
  launch: [t('Could not start Qiuyue OS', '秋月 OS 启动失败'),
    t('Check app files and data folder access, then retry.', '请检查应用文件和数据目录权限后重试。')],
};

let running = false;
let pollTimer;
let copyTimer;
let copyGeneration = 0;
function preparing() {
  copyGeneration++;
  clearTimeout(copyTimer);
  copy.textContent = copyLabel;
  logs.textContent = logsLabel;
  logs.disabled = false;
  boot.classList.remove('failed');
  retry.disabled = true;
  actions.hidden = details.hidden = true;
  details.open = false;
  title.textContent = t('Starting Qiuyue OS', '正在启动秋月 OS');
  progress.hidden = true;
  stage(1);
}

function failed(detail, guidance, heading = t('Startup status unavailable', '无法确认启动状态')) {
  clearTimeout(pollTimer);
  running = false;
  boot.classList.add('failed');
  progress.hidden = true;
  title.textContent = heading;
  statusLine.textContent = guidance;
  log.textContent = String(detail);
  actions.hidden = details.hidden = false;
  retry.disabled = false;
  retry.focus();
}

logs.addEventListener('click', async () => {
  logs.disabled = true;
  try { await invoke('open_logs_folder', 4000); }
  catch { logs.textContent = t('Cannot open logs', '无法打开日志'); }
  finally { logs.disabled = false; }
});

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
      stage(3);
      location.replace(loginUrl(state.loginUrl));
      pollTimer = setTimeout(() => failed(t('Navigation did not complete.', '登录页未响应。'),
        t('Retry to reconnect to the local service.', '请重试连接本地服务。'),
        t('Could not open the control panel', '无法打开控制面板')), 10_000);
      return;
    }
    if (state?.error) {
      if (!restart) {
        const [heading, guidance] = reasons[state.error.kind] ?? reasons.launch;
        failed(state.error.diagnostics ?? heading, guidance, heading);
        return;
      }
      await invoke('retry_boot', 4000);
      return check(false);
    }
    stage(state?.stage === 'waiting' ? 2 : 1);
    if (Date.now() - started > 26_000) {
      failed(t('No confirmed service status.', '还未收到服务的启动结果。'),
        t('Retry to check whether startup has completed.', '点击“重试”查看启动结果。'));
      return;
    }
    pollTimer = setTimeout(() => check(false, started), 240);
  } catch {
    failed(t('Desktop connection unavailable.', '桌面连接未就绪。'), t('Retry. If that fails, quit from the tray and reopen the app.',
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

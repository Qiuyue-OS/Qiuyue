import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { DesktopSettings } from '../../src/webui/public/desktop-settings.js';
import { getLang, html, setLang } from '../../src/webui/public/lib.js';
import { parseHTML } from 'linkedom';
import { loginPage } from '../../src/webui/login.js';

const boot = readFileSync(new URL('../../desktop/ui/index.html', import.meta.url), 'utf8');
const bootScript = boot.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  ?? readFileSync(new URL('../../desktop/ui/boot.js', import.meta.url), 'utf8');

test('the bundled splash CSP covers only its local assets and Tauri IPC', () => {
  const config = JSON.parse(readFileSync(new URL('../../desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  assert.equal(config.build.frontendDist, '../ui');
  assert.deepEqual(config.app.security.csp, {
    'default-src': "'none'",
    'script-src': "'self'",
    'style-src': "'self'",
    'connect-src': 'ipc: http://ipc.localhost',
    'worker-src': "'none'",
    'base-uri': "'none'",
    'form-action': "'none'",
    'frame-ancestors': "'none'",
  });
  const { document } = parseHTML(boot);
  assert.deepEqual([...document.querySelectorAll('script, link, [src], [href]')].map(el =>
    [el.localName, el.getAttribute('src') ?? el.getAttribute('href'), el.textContent]), [
    ['link', './boot.css', ''], ['script', './boot.js', ''],
  ]);
  assert.equal(document.querySelector('link')?.getAttribute('rel'), 'stylesheet');
  assert.equal(document.querySelector('style, [style], [srcset], iframe, object, embed'), null);
  assert.doesNotMatch(boot, /\son\w+\s*=/i);
  const css = readFileSync(new URL('../../desktop/ui/boot.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /@import|url\s*\(/i);
  assert.doesNotMatch(bootScript, /\b(?:fetch|import|WebSocket|EventSource|Worker)\s*\(/);
});

test('the splash uses the shell language before its first IPC reply even when the browser disagrees', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [hash, language, lang, heading] of [
    ['#zh', 'en-US', 'zh-CN', '正在启动秋月 OS'],
    ['#en', 'zh-CN', 'en', 'Starting Qiuyue OS'],
  ]) {
    const { document } = parseHTML(boot);
    runInNewContext(bootScript, { window: { location: { hash } }, document, navigator: { language }, setTimeout, clearTimeout });
    assert.equal(document.documentElement.lang, lang);
    assert.equal(document.title, lang === 'en' ? 'Qiuyue OS' : '秋月 OS');
    assert.equal(document.getElementById('title')!.textContent, heading);
  }
});

for (const result of ['denied', 'success', 'late rejection', 'late success']) {
  test(`diagnostic copy (${result}) cannot overwrite a new boot attempt`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { document } = parseHTML(boot);
    let settle!: () => void;
    const pending = new Promise<void>((resolve, reject) => {
      settle = () => result.endsWith('success') ? resolve() : reject(new Error('blocked'));
    });
    let attempt = 1;
    const invoke = async (cmd: string) => {
      if (cmd === 'retry_boot') { attempt++; return; }
      return { error: { kind: 'exited', diagnostics: `error ${attempt}` } };
    };
    let focused = '';
    for (const id of ['error', 'retry']) document.getElementById(id)!.addEventListener('focus', () => { focused = id; });
    runInNewContext(bootScript, {
      window: { __TAURI_INTERNALS__: { invoke } }, document,
      navigator: { language: 'en', clipboard: { writeText: () => pending } },
      setTimeout, clearTimeout, URL,
    });
    t.mock.timers.tick(120);
    await setImmediate();
    const copy = document.getElementById('copy')!;
    const details = document.getElementById('error-details') as HTMLDetailsElement;
    copy.click();
    if (!result.startsWith('late')) {
      settle();
      await setImmediate();
      assert.equal(copy.textContent, result === 'denied' ? 'Select and copy below' : 'Copied');
      assert.equal(details.open, result === 'denied');
    }
    document.getElementById('retry')!.click();
    await setImmediate();
    assert.equal(document.getElementById('error')!.textContent, 'error 2');
    settle();
    await setImmediate();
    assert.equal(copy.textContent, 'Copy diagnostics');
    assert.equal(details.open, false);
    assert.equal(focused, 'retry');
  });
}

test('splash progress follows the supervisor through failure, opening logs and retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const language of ['zh-CN', 'en']) {
    const { document } = parseHTML(boot);
    const zh = language === 'zh-CN';
    const text = (id: string) => document.getElementById(id)!.textContent!;
    const calls: string[] = [], visits: string[] = [];
    let waiting = true, retried = false;
    const invoke = async (cmd: string) => {
      calls.push(cmd);
      if (cmd === 'open_logs_folder') return;
      if (cmd === 'retry_boot') { retried = true; return; }
      if (waiting) return { stage: 'waiting' };
      if (retried) return { stage: 'opening', loginUrl: 'http://127.0.0.1:55002/login' };
      return { error: { kind: 'portBusy', diagnostics: 'Waiting / PortBusy' } };
    };
    runInNewContext(bootScript, {
      window: { __TAURI_INTERNALS__: { invoke } }, document, navigator: { language },
      location: { replace: (url: string) => visits.push(url) }, setTimeout, clearTimeout, URL,
    });
    assert.match(text('status'), /^1 \/ 3/);
    t.mock.timers.tick(120);
    await setImmediate();
    assert.match(text('status'), zh ? /2 \/ 3 · 等待接口就绪/ : /2 \/ 3 · Waiting/);
    waiting = false;
    t.mock.timers.tick(240);
    await setImmediate();
    assert.equal(text('title'), zh ? '端口被占用' : 'Port in use');
    assert.equal(text('error'), 'Waiting / PortBusy');
    document.getElementById('logs')!.click();
    await setImmediate();
    assert.equal(calls.at(-1), 'open_logs_folder');
    document.getElementById('retry')!.click();
    await setImmediate();
    assert.match(text('status'), /^3 \/ 3/);
    assert.deepEqual(visits, ['http://127.0.0.1:55002/login']);
  }
});

test('a lost splash reply leaves startup unconfirmed and Retry can open a late success without restarting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const language of ['zh-CN', 'en']) {
    const { document } = parseHTML(boot);
    const calls: string[] = [], visits: string[] = [];
    const loginUrl = 'http://127.0.0.1:55001/login';
    const invoke = async (command: string) => {
      calls.push(command);
      return calls.length === 1 ? new Promise(() => {}) : { loginUrl };
    };
    runInNewContext(bootScript, {
      window: { __TAURI_INTERNALS__: { invoke } }, document, navigator: { language },
      location: { replace: (url: string) => visits.push(url) }, setTimeout, clearTimeout, URL,
    });
    t.mock.timers.tick(120);
    t.mock.timers.tick(4000);
    await setImmediate();
    assert.equal(document.getElementById('title')!.textContent,
      language === 'zh-CN' ? '无法确认启动状态' : 'Startup status unavailable');
    assert.equal(document.getElementById('actions')!.hidden, false);
    document.getElementById('retry')!.click();
    await setImmediate();
    assert.deepEqual(calls, ['get_boot_state', 'get_boot_state']);
    assert.deepEqual(visits, [loginUrl]);
    t.mock.timers.tick(10_000);
    await setImmediate();
    assert.equal(document.getElementById('title')!.textContent,
      language === 'zh-CN' ? '无法打开控制面板' : 'Could not open the control panel');
  }
});

test('the splash presents recovery when IPC is unavailable and a single retry navigates only to loopback login', async t => {
  const { document } = parseHTML(boot);
  const calls: string[] = [], visits: string[] = [];
  const shell: { __TAURI_INTERNALS__?: { invoke: (command: string) => Promise<unknown> } } = {};
  t.mock.timers.enable({ apis: ['setTimeout'] });
  runInNewContext(bootScript, {
    window: shell, document, navigator: { language: 'zh-CN' }, location: { replace: (url: string) => visits.push(url) },
    setTimeout, clearTimeout, URL,
  });
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
  await tick(1500);
  const button = document.querySelector<HTMLButtonElement>('#retry')!;
  assert.match(document.getElementById('title')!.textContent!, /问题|无法|失败|未连接/);
  assert.equal(button.disabled, false);
  let retried = false;
  shell.__TAURI_INTERNALS__ = { async invoke(command) {
    calls.push(command);
    if (command === 'retry_boot') { retried = true; return null; }
    return retried ? { loginUrl: 'http://127.0.0.1:55001/login' } : { error: { kind: 'runtimeMissing', diagnostics: 'RuntimeMissing' } };
  } };
  button.click();
  await tick(300);
  if (!retried) { button.click(); button.click(); }
  await tick(700);
  await tick(700);
  assert.equal(calls.filter(c => c === 'retry_boot').length, 1);
  assert.deepEqual(visits, ['http://127.0.0.1:55001/login']);
});

test('an interrupted desktop login offers an explicit retry without leaking the session token', async t => {
  const { document, window } = parseHTML(loginPage(false, 'WEBUI_TOKEN'));
  const token = document.querySelector<HTMLInputElement>('#login-token')!;
  const form = document.querySelector('form')!;
  Object.defineProperty(token, 'form', { value: form });
  let submitted = 0, calls = 0;
  const marker = 'session-placeholder';
  Object.assign(form, { requestSubmit() { submitted++; assert.equal(token.value, marker); } });
  const globals = {
    document, window, addEventListener() {}, location: { reload() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  });
  Object.assign(window, { __TAURI_INTERNALS__: {
    async invoke(name: string) {
      assert.equal(name, 'consume_session_token');
      if (++calls === 1) throw new Error('Bridge unavailable');
      return marker;
    },
  } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await import('../../src/webui/public/login.js');
  await setImmediate();
  const retry = document.querySelector<HTMLButtonElement>('#desktop-retry');
  assert.ok(retry && !retry.hidden, 'the user must be able to retry automatic login');
  retry.click();
  retry.click();
  await setImmediate();
  assert.equal(submitted, 1);
  assert.equal(calls, 2);
  assert.equal(form.getAttribute('action'), '/login');
  assert.equal(form.getAttribute('method'), 'post');
  assert.ok(!document.body.textContent?.includes(marker));
});
test('the desktop quit action waits for an explicit decision even when the platform replaces window.confirm with a Promise', async t => {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const ipc: string[] = [];
  const globals = {
    document, window, confirm: async () => false,
    addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    __TAURI_INTERNALS__: { async invoke(command: string) { ipc.push(command); return false; } },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, root);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const click = async (selector: string) => act(async () => {
    const control = document.querySelector<HTMLButtonElement>(selector);
    assert.ok(control, selector);
    control.click();
    await setImmediate();
  });
  await act(() => render(html`<${DesktopSettings} desktop=${{ desktop: true, proxy: { mode: 'system' }, settings: {} }} active />`, root));
  await act(() => setImmediate());
  const toolButtons = [...document.querySelectorAll<HTMLButtonElement>('.desktop-tools button')];
  assert.equal(toolButtons.length, 3);
  assert.equal(toolButtons[0]!.classList.contains('ghost'), false, 'Open data folder uses a standard bordered button aligned with form controls');
  assert.equal(toolButtons[1]!.classList.contains('ghost'), false, 'Check for updates uses a standard bordered button matching Open data folder');
  assert.ok(toolButtons[2]!.classList.contains('ghost') && toolButtons[2]!.classList.contains('danger'), 'Quit keeps ghost danger styling');
  const quit = () => click('.desktop-tools .danger');
  await quit();
  assert.deepEqual(ipc, ['get_autostart']);
  await click('.confirm-choice .modal-foot .ghost');
  assert.deepEqual(ipc, ['get_autostart']);
  await quit();
  await click('.confirm-choice .modal-foot .danger');
  assert.deepEqual(ipc, ['get_autostart', 'quit_app']);
});

test('desktop startup guidance distinguishes login, vault unlock and Linux boot without executing commands', async t => {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const ipc: string[] = [];
  const reads: string[] = [];
  let keyAvailable = false;
  const globals = {
    document, window,
    addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    __TAURI_INTERNALS__: { async invoke(command: string) { ipc.push(command); return true; } },
    fetch: async (path: string, init?: RequestInit) => {
      reads.push((init?.method ?? 'GET') + ' ' + path);
      return Response.json({ vaultStartup: keyAvailable ? 'file' : 'file-unavailable' });
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const lang = getLang();
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, root);
    setLang(lang);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const show = async (platform: string, vaultStartup: string, autoStartDaemon = true) => {
    const desktop = { desktop: true, platform, vaultStartup, settings: { autoStartDaemon } };
    await act(() => render(html`<${DesktopSettings} desktop=${desktop} active />`, root));
    await act(() => setImmediate());
    return root.textContent!;
  };
  setLang('zh');
  const password = await show('linux', 'password');
  assert.match(password, /登录系统时打开秋月 OS/);
  assert.match(password, /输入凭据库密码/);
  assert.match(password, /service install --autostart/);
  assert.doesNotMatch(await show('linux', 'password', false), /输入凭据库密码/);
  setLang('en');
  assert.match(await show('linux', 'system'), /unlocked login keyring/);
  assert.doesNotMatch(await show('darwin', 'system'), /login keyring|service install/);
  assert.deepEqual(reads, []);
  assert.match(await show('linux', 'file'), /Restore the original key file/);
  keyAvailable = true;
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.desktop-switches button.link')!.click();
    await setImmediate();
  });
  assert.doesNotMatch(root.textContent!, /Restore the original key file/);
  assert.deepEqual(reads, ['GET /api/desktop/info', 'GET /api/desktop/info']);
  assert.deepEqual(ipc, ['get_autostart']);
});

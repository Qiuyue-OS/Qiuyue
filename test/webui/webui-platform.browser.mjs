// After npm run build and npm run build:apps -- qq-bot discord telegram,
// set PLAYWRIGHT_MODULE to a local playwright-core/index.mjs and run with Node.
// Only the upstream providers and managed process lifecycle are simulated.
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { AppHost } from '../../dist/app-host.js';
import { AppManager } from '../../dist/app-manager.js';
import { AppRegistry } from '../../dist/app-registry.js';
import { loadConfig } from '../../dist/config.js';
import { serveControl } from '../../dist/control.js';
import { Monitor } from '../../dist/monitor.js';
import { Store } from '../../dist/store.js';
import { WebUi } from '../../dist/webui/server.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
const bundledAppsDir = fileURLToPath(new URL('../../output/apps', import.meta.url));
const qr = '/api/apps/qq-bot/qr';
const accountId = '1234567890123456789';
const token = '2468:fixture-private-token';
const secretValue = 'fixture-private-appsecret';
const unsafe = /fixture-private|api\.telegram\.org\/bot|connect\.html\?task_id=/;

async function run(lang, width) {
  const pick = (en, zh) => lang === 'zh' ? zh : en;
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-platform-'));
  const configPath = join(dir, 'config.json');
  const credentials = join(dir, 'credentials.json');
  const config = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url)));
  writeFileSync(configPath, JSON.stringify({ ...config, uiLanguage: lang, apps: {} }));
  writeFileSync(join(dir, 'persona.md'), 'Test');
  writeFileSync(credentials, JSON.stringify({ version: 1, credentials: {}, changes: [] }));
  const operator = randomUUID();
  const paths = WebUi.paths(configPath);
  const store = new Store(paths.database);
  const monitor = new Monitor(loadConfig(configPath), store);
  const pause = value => store.setSetting('paused', value);
  const counts = { apps: 0, secrets: 0, writes: 0, starts: 0, deletes: 0, services: 0, checks: 0, sends: 0, leaks: 0, errors: 0, external: 0 };
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(gateway, 'listening');
  let manager, firstCheck, releaseCheck, key, task = -1;
  const identified = Promise.withResolvers();
  gateway.on('connection', ws => {
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
    ws.on('message', bytes => {
      if (JSON.parse(bytes.toString()).op === 2) identified.resolve(ws);
    });
  });
  const control = await serveControl(paths.socket, ({ args }) => {
    if (args[0] === 'status') return { ...store.status(), ready: true };
    if (args.join(' ') === 'apps status') return manager?.status() ?? { ready: true, apps: [] };
    throw new Error('Unexpected control command');
  }, monitor, { configPath, database: paths.database });
  const managedDaemon = {
    async waitForStartup() {},
    state: () => ({ ActiveState: 'active' }),
    async command(action) {
      assert.equal(action, 'restart');
      if (++counts.services === 1) throw new Error('QQ Bot 40023002');
      const cfg = loadConfig(configPath);
      manager = new AppManager({
        config: { ...cfg, apps: { qqbot_main: cfg.apps.qqbot_main } },
        registry: new AppRegistry({ appsDirectory: cfg.appsDirectory }),
        host: new AppHost(), store, credential: app.files.credentials().get,
      });
      await manager.start();
    },
    async close() { await manager?.stop(); },
  };
  const app = new WebUi(configPath, operator, paths, { bundledAppsDir, managedDaemon });
  const server = await app.listen('127.0.0.1', 0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width, height: width === 375 ? 812 : 850 }, locale: lang });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const original = globalThis.fetch;
  const renew = Promise.withResolvers(), bind = Promise.withResolvers();
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const body = init.body && JSON.parse(init.body);
    if (path === 'https://q.qq.com/lite/create_bind_task') {
      key = Buffer.from(body.key, 'base64');
      return Response.json({ retcode: 0, data: { task_id: 'fixture-private-qr-' + ++task } });
    }
    if (path === 'https://q.qq.com/lite/poll_bind_result') {
      if (!task) {
        await once(init.signal, 'abort');
        return Response.json({ retcode: 0, data: { status: 1 } });
      }
      const data = await (task === 1 ? renew.promise : bind.promise);
      return Response.json({ retcode: 0, data });
    }
    if (path === 'https://bots.qq.com/app/getAppAccessToken' && body.clientSecret === secretValue) {
      return Response.json({ access_token: 'fixture-private-qq', expires_in: 7200 });
    }
    if (path === 'https://api.sgroup.qq.com/gateway') {
      return Response.json({ url: 'ws://127.0.0.1:' + gateway.address().port });
    }
    const discord = 'https://discord.com/api/v10';
    const auth = new Headers(init.headers).get('Authorization');
    if (path === discord + '/users/@me') {
      if (auth.endsWith('-slow')) {
        await new Promise(resolve => { releaseCheck = resolve; firstCheck(); });
        return Response.json({ bot: true, id: '987654321234567890' });
      }
      return Response.json({ bot: true, id: accountId });
    }
    if (path === discord + '/applications/@me') {
      if (auth.endsWith('-other')) throw new Error('Permission lookup failed');
      return Response.json({ flags: 1 << 19 });
    }
    if (path === discord + '/channels/987654321012345678/messages') {
      counts.sends++;
      return Response.json({ id: '887654321012345678' });
    }
    const telegram = 'https://api.telegram.org/bot' + token;
    if (path === telegram + '/getMe') return Response.json({ ok: true, result: { id: 2468, is_bot: true, can_read_all_group_messages: false } });
    if (path === telegram + '/sendMessage' && body.chat_id === '-100123456789123456') {
      counts.sends++;
      throw new Error('Lost receipt from ' + path);
    }
    counts.errors++;
    throw new Error('Unexpected provider request');
  };
  const intervals = [];
  let lastPoll;
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path === '/api/apps') counts.apps++;
    if (path === '/api/secrets') req.method() === 'GET' ? counts.secrets++ : counts.writes++;
    if (path === qr) counts.starts++;
    if (path.startsWith(qr + '/') && req.method() === 'GET') {
      intervals.push(Date.now() - lastPoll);
      lastPoll = Date.now();
    }
    if (path.startsWith(qr + '/') && req.method() === 'DELETE') counts.deletes++;
    if (path.endsWith('/diagnose')) counts.checks++;
    if (path === '/api/service') assert.deepEqual(req.postDataJSON(), { action: 'restart', whenIdle: true });
  });
  page.on('response', res => { if (res.url() === base + qr && res.ok()) lastPoll = Date.now(); });
  const button = (en, zh) => page.getByRole('button', { name: pick(en, zh), exact: true });
  const modal = page.locator('.modal:visible');
  const qrImage = page.locator('.account-scan svg');
  const secret = page.locator('.inline-secret-input');
  const account = page.locator('#add-account-id');
  const target = page.locator('.bot-checks input');
  const check = button('Diagnose', '自检');
  const send = button('Send test message', '发测试消息');
  const text = (en, zh) => modal.getByText(pick(en, zh), { exact: false }).first().waitFor();
  const tile = id => page.locator('.app-picker-tile').filter({ hasText: id }).click();
  async function capture(name) {
    const state = await page.evaluate(() => {
      const dialog = [...document.querySelectorAll('.modal')].find(el => el.getClientRects().length);
      const close = dialog.querySelector('header button.icon');
      const box = close.getBoundingClientRect();
      return {
        clear: close.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
        overflow: Math.max(...[document.documentElement, dialog, dialog.querySelector('.modal-body')].map(el => el.scrollWidth - el.clientWidth)),
        content: [document.body.innerHTML, location.href, JSON.stringify([localStorage, sessionStorage, history.state])].join(' '),
      };
    });
    assert.ok(!unsafe.test(state.content), 'Credential or QR link visible in ' + name);
    assert.ok(state.overflow <= 1, `${name} ${lang} ${width} overflow by ${state.overflow}px`);
    assert.ok(state.clear, `${name} ${lang} ${width} close control obscured`);
    if (process.env.PROOF_DIR) await page.screenshot({ path: join(process.env.PROOF_DIR, `${lang}-${width}-${name}.png`), animations: 'disabled' });
  }
  await context.route('**/*', route => {
    const url = route.request().url();
    if (unsafe.test(url)) counts.leaks++;
    if (new URL(url).origin !== base) { counts.external++; return route.abort(); }
    return route.continue();
  });
  page.on('pageerror', () => counts.errors++);
  page.on('console', msg => {
    if (unsafe.test(msg.text())) counts.leaks++;
    // Chromium reports the intentionally injected HTTP conflict in its network console.
    if (msg.type() === 'error' && !/^Failed to load resource: .*409/.test(msg.text())) counts.errors++;
  });
  try {
    assert.ok((await context.request.post(base + '/login', { form: { token: operator } })).ok());
    for (const source of ['discord', 'telegram']) {
      const response = await context.request.post(base + '/api/apps/packages/install', { data: { source } });
      assert.ok(response.ok(), 'Installing ' + source);
    }
    // On a fresh profile the catalog can install the official bundle in one
    // step. Cancelling should leave the package available for manual setup.
    await page.goto(base + '/#/apps/catalog');
    await button('Scan QR', '扫码接入').click();
    await qrImage.waitFor();
    await capture('first-install');
    const cancelled = page.waitForResponse(res => res.request().method() === 'DELETE');
    await button('Cancel', '取消').click();
    assert.equal((await (await cancelled).json()).state, 'cancelled');
    await modal.waitFor({ state: 'hidden' });
    assert.ok(!app.files.raw().apps.qqbot_main);
    await page.goto(base + '/#/apps');
    const open = () => page.locator('.page-head .primary').click();
    await open();
    await tile('qq-bot');
    await page.locator('#add-qq-bot-receive').selectOption('webhook');
    appendFileSync(configPath, ' ');
    await page.locator('.scan-entry button').click();
    await text('credentials changed', '凭据已变更');
    await capture('conflict');
    await button('Refresh and retry', '刷新后重试').click();
    await qrImage.waitFor();
    const pattern = await qrImage.locator('path').getAttribute('d');
    await capture('qr');
    renew.resolve({ status: 3 });
    await page.waitForFunction(old => document.querySelector('.account-scan path')?.getAttribute('d') !== old, pattern);
    await capture('renewed');
    const before = { ...counts };
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const secretBytes = Buffer.concat([iv, cipher.update(secretValue), cipher.final(), cipher.getAuthTag()]);
    bind.resolve({ status: 2, bot_appid: '102030405', bot_encrypt_secret: secretBytes.toString('base64') });
    await setImmediate();
    assert.ok(app.files.credentials().get('QQ_BOT_SECRET_102030405') === secretValue);
    assert.equal(app.files.raw().apps.qqbot_main.settings.receive, 'websocket');
    const disk = readFileSync(credentials, 'utf8');
    const cancellation = page.waitForResponse(res => res.request().method() === 'DELETE');
    await modal.locator('header button.icon').click();
    assert.equal((await (await cancellation).json()).state, 'saved');
    await text('QQ bot saved', 'QQ 机器人已保存');
    await page.locator('.app-card').filter({ hasText: 'qqbot_main' }).waitFor();
    assert.ok(counts.apps > before.apps && counts.secrets > before.secrets);
    const restart = () => button('Restart when idle', '空闲时重启').click();
    await restart();
    await text('IP allowlist', 'IP 白名单');
    await text('QQ bot saved', 'QQ 机器人已保存');
    assert.doesNotMatch(await modal.innerText(), /online|在线/);
    await capture('restart-failed');
    await restart();
    const ws = await Promise.race([identified.promise, delay(5000, null, { ref: false })]);
    assert.ok(ws, 'Gateway did not receive Identify');
    assert.doesNotMatch(await modal.innerText(), /online|在线/);
    ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 'session', user: { id: 'bot' } } }));
    await text('QQ is online', 'QQ 已在线');
    await capture('ready');
    await modal.locator('header button.icon').click();

    await open();
    await tile('discord');
    await page.locator('.inline-secret-trigger').click();
    const slow = async () => {
      const started = new Promise(resolve => { firstCheck = resolve; });
      await secret.fill(token + '-slow');
      await check.click();
      await started;
    };
    await slow();
    await secret.fill(token);
    await check.click();
    await text('fewer than 100', '少于 100');
    releaseCheck();
    await text('Subscribed', '已订阅');
    assert.equal(await account.inputValue(), accountId);
    await target.fill('987654321012345678');
    await send.click();
    await text('Test message sent', '测试消息已发送');
    await capture('discord');
    await page.locator('#add-discord-intents').fill('0');
    assert.equal(await target.count(), 0);
    await account.fill('999999999999999999');
    await secret.fill(token + '-other');
    await check.click();
    await text('Token valid', '令牌有效');
    await text('Unknown', '未知');
    await text('Not subscribed', '未订阅');
    assert.equal(await account.inputValue(), '999999999999999999');
    assert.ok(await send.isDisabled());
    await capture('discord-unknown');
    await account.fill('');
    await slow();
    await page.locator('#add-instance-id').fill('different_draft');
    releaseCheck();
    await delay(100);
    assert.equal(await account.inputValue(), '');
    assert.equal(await target.count(), 0);
    await slow();
    await tile('telegram');
    releaseCheck();
    await page.locator('.inline-secret-trigger').click();
    await secret.fill(token);
    await check.click();
    await text('/setprivacy', '/setprivacy');
    await text('admins are exempt', '群管理员');
    assert.equal(await account.inputValue(), '2468');
    await target.fill('-100123456789123456');
    pause(true);
    await text('while paused', '暂停期间');
    assert.ok(await send.isDisabled());
    await capture('paused');
    pause(false);
    await send.click();
    await text('Delivery unknown', '发送结果未知');
    await capture('telegram');
    await delay(2100);
    assert.equal(counts.sends, 2);
    assert.equal(counts.writes + counts.errors + counts.leaks + counts.external, 0);
    assert.equal(counts.deletes, 2);
    assert.equal(counts.starts, 3);
    assert.ok(readFileSync(credentials, 'utf8') === disk, 'Diagnostics changed the credential file');
    assert.ok(!unsafe.test(readFileSync(configPath, 'utf8')));
    assert.ok(intervals.length >= 1 && intervals.every(ms => ms >= 1850 && ms < 2600));
    console.log({ lang, width, intervals, counts });
  } finally {
    releaseCheck?.();
    await context.close();
    await app.closeAsync();
    globalThis.fetch = original;
    server.closeAllConnections();
    server.close();
    control.closeClients();
    control.close();
    monitor.close();
    store.close();
    for (const ws of gateway.clients) ws.terminate();
    gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  for (const lang of ['en', 'zh']) for (const width of [1366, 375]) await run(lang, width);
} finally {
  await browser.close();
}

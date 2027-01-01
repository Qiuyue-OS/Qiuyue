// Run after npm run build. Set PLAYWRIGHT_MODULE and CHROMIUM_PATH as needed.
// Real management assets and login, synthetic operator data and transport.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebUi } from '../../dist/webui/server.js';
import { assertIconAligned } from './webui-icon-alignment.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
const dir = mkdtempSync(join(tmpdir(), 'conversation-browser-'));
const configPath = join(dir, 'config.json');
writeFileSync(configPath, '{}');
const operator = randomUUID();
const app = new WebUi(configPath, operator, WebUi.paths(configPath));
const server = await app.listen('127.0.0.1', 0);
const base = 'http://127.0.0.1:' + server.address().port;

async function run(width, lang, colorScheme) {
  const mobile = width <= 760;
  const context = await browser.newContext({ viewport: { width, height: mobile ? width === 320 ? 640 : 812 : 870 }, colorScheme });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.open = (...args) => { window.lastOpened = args; };
    window.EventSource = class {
      constructor() {
        window.snapshot = (status = {}, items = []) => this.onmessage?.({ data: JSON.stringify({
          type: 'snapshot', connected: true, status, items,
        }) });
        queueMicrotask(() => window.snapshot());
      }
      close() {}
    };
  });
  const failures = [], writes = [], reads = [];
  const txt = (en, zh) => lang === 'zh' ? zh : en;
  const name = txt('Qiuyue', '秋月');
  // Avoid crossing midnight when comparing the gap and group markers.
  const now = Date.parse('2026-12-31T22:55:00+08:00');
  await page.clock.setFixedTime(now);
  const midnight = Date.parse('2027-01-01T00:00:00+08:00');
  const overview = {
    lang, identityName: name, config: { valid: true, hash: 'config' }, daemon: { running: true, changed: [], startedAt: now - 500_000 },
    timeZone: 'Asia/Shanghai',
    context: { apps: ['local-chat', 'reading', 'gallery'] },
    service: { ActiveState: 'active' },
    budget: { currency: 'USD', modelCallsToday: 24, modelCallsPerDayLimit: 100, remainingCalls: 76,
      apiCostToday: 0.65, subscriptionEquivalentToday: 0.17 },
    status: { activity: txt('Sorting the recordings from the station', '正在整理车站的雨声录音'), wakes: [
      { id: 'a', dueAt: now - 60000, title: txt('Finish the evening notes', '整理今晚的随笔'), kind: 'life', status: 'queued' },
      { id: 'b', dueAt: midnight - 1200000, title: txt('Listen to the latest mix', '去阳台听一遍下午剪好的混音'), kind: 'life', status: 'pending' },
      { id: 'c', dueAt: midnight - 60000, title: txt('Remind the book club to open the countdown', '提醒读书会的朋友打开跨年倒计时'), kind: 'commitment', status: 'pending' },
      { id: 'd', dueAt: midnight, title: txt('Send New Year wishes to the sound club', '给录音小组的朋友们送上新年祝福'), kind: 'commitment', status: 'pending' },
      { id: 'e', dueAt: midnight, title: txt('Share the cover with the listening group', '把刚完成的冬季封面分享给听歌会的朋友'), kind: 'commitment', status: 'pending' },
      { id: 'f', dueAt: midnight + 3600000, title: 'Later plan', kind: 'life', status: 'pending' },
    ], pursuits: [
      { id: 'p1', updatedAt: now - 860000, title: txt('Street sounds', '街边声音集'), progress: txt('Listen for the last drops after the rain.', '想再找一段雨停时的声音。') },
      { id: 'p2', updatedAt: now - 86399800, fictional: true, title: txt('A cover for each season', '给四季各画一张封面'), progress: txt('The winter cover is ready.', '冬天这张完成了，下一张想试试春天的屋顶。') },
    ], paused: false, lifeEnabled: true, ready: true, actions: [], memories: 12, pendingEvents: 0, modelCallsToday: 2 },
    activity: {}, counts: {}, live: { connected: true }, databaseId: 'fixture',
    onboarding: { configValid: true, ready: true, modelReady: true, configExists: true, personaExists: true, hasEvents: true,
      hasEnabledChat: true, localChatInstalled: true, localChatInstances: [
        { enabled: true, instanceId: 'local_private', accountId: 'desk', defaultRoom: 'main', defaultSenderName: txt('Sky', '云舟') },
      ], composers: [
        { appId: 'local-chat', instanceId: 'local_private', accountId: 'desk', platform: 'local', binding: 'fixture-binding', view: 'messages',
          groups: true, imageUploads: true, xray: true, defaultRoom: 'main', defaultSenderId: 'owner', defaultSenderName: txt('Sky', '云舟') },
      ] },
  };
  const platforms = [{ platform: 'local', label: 'Local' }, { platform: 'telegram', label: 'Telegram' }];
  const makeRoom = (key, accountAlias, chatType, displayName, text) => {
    const local = key === 'home' || key === 'lounge';
    const roomId = local ? key === 'home' ? 'main' : 'lounge' : '1234567890';
    const accountId = local ? 'desk' : 'secret_account_' + key[0];
    const platform = local ? 'local' : 'telegram';
    return {
      key, platform, instanceId: local ? 'local_private' : 'private_slot_' + key[0], accountId, accountAlias, chatType, roomId,
      conversationRef: [platform, accountId, chatType, roomId].join(':'), displayName, pinned: key === 'home', readOnly: !local,
      capabilities: { canSend: local, canUpload: local, canXray: local }, lastAt: now - key.length * 60000,
      snippet: { text, speakerRole: local ? 'resident' : 'peer', speakerName: txt('Xiaoman', '小满') },
    };
  };
  const book = txt('Weekend reading', '周末读书会'), west = txt('West', '西岸'), east = txt('East', '东岸');
  const rooms = [
    makeRoom('home', '', 'private', null, txt('I kept a seat for you by the window.', '我在窗边给你留了一个座位。')),
    makeRoom('a-group', west, 'group', book, txt('See you at the library', '周六图书馆见')),
    makeRoom('b-group', east, 'group', book, txt('What are you reading?', '你们最近在读什么？')),
    makeRoom('a-private', west, 'private', txt('Xiaoman', '小满'), txt('How about Saturday?', '周六怎么样？')),
    makeRoom('b-private', east, 'private', txt('Xiaoman', '小满'), txt('Good morning', '早上好')),
    makeRoom('lounge', '', 'group', txt('Garden', '小花园'), txt('Coffee?', '喝咖啡吗？')),
  ];
  const localMessages = [
    ['owner', txt('Are you still at the bookshop?', '还在书店吗？')],
    ['resident', txt('Yes. The rain has just stopped.', '在啊。外面的雨刚停。')],
    ['resident', txt('The window is open.', '窗户也打开了。')],
    ['owner', txt('I will walk over after work.', '下班后我从河边走过来。')],
    ['resident', rooms[0].snippet.text],
  ];
  const groupPath = '/api/apps/local_private/composer/groups';
  const groupMessages = [];
  const moments = ['read', 'create', 'diary', 'rest'].map((category, index) => ({
    id: 'private-record-' + index, category, at: now - (index + 1) * 3600000,
    title: [txt('Reading about tides', '读了一篇关于潮汐的文章'), txt('A rainy alley', '雨后的小巷'),
      txt('A page in the diary', '写下一页日记'), txt('A quiet break', '休息片刻')][index],
    provenance: { verified: true }, detail: { recordId: 'private-record-' + index },
  }));
  const drawing = 'drawing:00000000-0000-0000-0000-000000000001';
  const thumbnail = '/api/gallery/' + encodeURIComponent(drawing) + '/image?thumbnail=true';
  const highlights = [
    { ...moments[0], id: drawing, category: 'create', title: txt('One light', '留一盏灯'), detail: {
      text: txt('Painted a record cover from your photo of the evening sky.', '把你拍的晚霞画成了唱片封面。') },
      media: { available: true, thumbnailUrl: thumbnail } },
    { ...moments[1], category: 'diary', title: txt('Last bus', '末班车'),
      detail: { text: txt('My favorite part is the silence after the bus leaves.', '录了十分钟的雨，最喜欢的却是车开走以后那两秒。') } },
    { ...moments[2], category: 'read', title: txt('Recording in the rain', '怎么在雨里录音') },
    moments[3],
  ];
  let home = true, quiet = false;
  let revision = 'r1', conflict = false, denied = false, offline = false, historyDenied = false;
  let slow, release, stalled, failNextOverview = false;
  page.on('pageerror', error => failures.push(error.message));
  page.on('console', msg => { if (/secret_account_|private_slot_|private-record-|raw-request/.test(msg.text())) failures.push('leak'); });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname, query = url.searchParams;
    if (url.origin !== base) { failures.push('external request'); return route.abort(); }
    if (!path.startsWith('/api/')) return route.continue();
    const reply = (json, status = 200) => route.fulfill({ status, json });
    if (req.method() !== 'GET') {
      writes.push([path, req.postDataJSON()]);
      if (path === groupPath) {
        rooms.push({ ...rooms.at(-1), key: 'new-room', roomId: 'new-group', displayName: req.postDataJSON().title,
          conversationRef: 'local:desk:group:new-group', snippet: null });
        return reply({ key: 'new-room' });
      }
      if (path === '/api/apps/local_private/composer/uploads') return reply({ token: 'local-photo.png' });
      if (path !== '/api/apps/local_private/composer') { failures.push('unexpected write'); return reply({}, 400); }
      if (req.postDataJSON().roomType === 'group') {
        const { senderName, text } = req.postDataJSON();
        groupMessages.push({ id: 'g1', speakerRole: 'peer', at: now, speakerName: senderName, text });
        return reply({ ok: true, conversation: 'local:desk:group:new-group', roomType: 'group', roomId: 'new-group', messageId: 'g1' });
      }
      localMessages.push(['owner', req.postDataJSON().text]);
      return reply({ ok: true, conversation: rooms[0].conversationRef, roomType: 'private', roomId: 'main', messageId: 'sent' });
    }
    reads.push(path + url.search);
    if (path === '/api/overview' && failNextOverview) {
      failNextOverview = false;
      return reply({}, 503);
    }
    if (path === '/api/overview') return reply(overview);
    if (path === '/api/chronicle') {
      const day = query.get('day');
      return reply({ summary: { day, timeZone: overview.timeZone }, items: [
        { id: 'note', at: day === '2026-12-31' ? now : now - 86400000, kind: 'diary', fictional: true,
          title: txt('Winter street', '冬日街景'), content: txt('The windows lit up one by one.', '整条街的灯一盏一盏亮了起来。') },
      ] });
    }
    if (path === '/api/life-feed' && home) return reply({ revision, items: quiet ? [] : highlights });
    if (path === '/api/apps') return reply({ daemonRunning: true, instances: [
      { instanceId: 'local_private', name: 'Local Chat', appId: 'local-chat', state: 'running', enabled: true, views: [{ id: 'messages', title: 'Messages' }] },
      { instanceId: 'old', name: 'Removed', appId: 'old', state: 'running', enabled: true, removedFromConfig: true, views: [{ id: 'old' }] },
    ] });
    if (path + url.search === thumbnail || path.startsWith('/api/conversations/a-group/images/')) {
      return route.fulfill({ path: 'website/assets/evening-cover.webp', contentType: 'image/webp' });
    }
    if (path === '/api/people') return reply({ people: ['other', 'lin'].map(id => ({
      personRef: 'telegram:user:' + id, name: txt('Xiaoman', '小满'), linkedRefs: [], topImpressions: [],
    })) });
    if (path.startsWith('/api/people/')) {
      const personRef = decodeURIComponent(path.split('/').at(-1));
      return reply({ personRef, name: personRef === 'telegram:user:lin' ? 'Lin' : 'Other', platform: 'telegram',
        impressions: [], historicalImpressions: [], impressionIndex: [], relatedMemories: [], linkedAccounts: [],
        interactions: { total: 1, conversations: [], recentEvents: [] } });
    }
    if (path === '/api/life-feed') return reply({ revision, items: moments.filter(row => ['all', row.category].includes(query.get('category'))) });
    if (path === '/api/conversations') {
      if (offline || denied) return reply({ error: 'raw-request' }, denied ? 403 : 503);
      const items = rooms.filter(room => (!query.get('q') || room.displayName?.includes(query.get('q')))
        && ['all', room.platform].includes(query.get('platform')) && ['all', room.chatType].includes(query.get('type')));
      return reply({ revision, platforms, items });
    }
    const room = rooms.find(room => path === '/api/conversations/' + room.key + '/messages');
    if (!room) return reply({});
    if (historyDenied) return reply({ error: 'raw-request' }, 404);
    if (conflict && query.has('before')) {
      conflict = false;
      revision = 'r2';
      return reply({ code: 'revision_mismatch' }, 409);
    }
    if (room.key === slow) { stalled(); await release.promise; }
    if (room.key === 'new-room') return reply({ revision, conversation: room, items: groupMessages });
    if (home && room.key === 'home') return reply({ revision, conversation: room, items: [
      { id: 'm1', speakerRole: 'resident', at: now, delivery: { status: 'success' },
        media: [{ kind: 'drawing', available: true, url: thumbnail }] },
      { id: 'm2', speakerRole: 'resident', at: now + 1000, text: txt('Should I put the song title on the cover?', '我只留了右下角那盏灯。要不要把歌名也写上去？') },
    ] });
    const items = room.key === 'home' ? localMessages.map(([speakerRole, text], i) => ({
      id: 'm' + i, at: now + i * 10000 + (i >= 3 ? 600000 : 0), speakerRole, text, media: [],
    })) : [
      { id: 'e:1', at: now - 20000, speakerRef: 'telegram:user:lin', speakerRole: 'peer', speakerName: txt('Xiaoman', '小满'), text: room.snippet.text,
        media: [{ available: false, url: 'https://example.invalid/secret_account_' }] },
      { id: 'a:2', at: now, speakerRole: 'resident', text: room.accountAlias || name, delivery: { status: 'unknown', needsVerification: true } },
    ];
    if (room.key === 'a-group') {
      const prefix = '/api/conversations/a-group/images/';
      const mention = '@' + name;
      items[0].parts = [{ kind: 'mention', id: '123456789', text: mention },
        { kind: 'text', text: items[0].text }, { kind: 'face', text: '🤔', symbol: '🤔', id: '32' }];
      items[0].text = mention + ' ' + items[0].text + '🤔';
      items[0].cards = [{ title: txt('A walk in the hills', '到山里散步'), source: txt('Travel journal', '旅行手记'),
        imageUrl: prefix + 'card-3-0-' + 'a'.repeat(32), url: 'https://share.example.org/5' }];
      items[0].replyTo = { id: '-8', speakerName: 'Lin', imageOnly: true, imageUrl: prefix + 'event-2-0-' + 'b'.repeat(32) };
    }
    if (room.key === 'b-private') {
      items.unshift(...Array.from({ length: 35 }, (_, i) => ({
        id: 'history-' + i, at: now - 200000 + i * 1000, speakerRole: 'peer', speakerName: 'Sam', text: 'Line ' + i,
      })));
    }
    if (room.key === 'a-private') {
      items[0].replyTo = { id: '88', text: txt('Dinner tonight?', '今晚吃火锅吧？'), needsVerification: true };
    }
    return reply({ revision, conversation: room, items, hasMore: !query.has('before'), nextBefore: 'older' });
  });
  const capture = async file => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, 'overflow ' + overflow);
    assert.doesNotMatch(await page.locator('body').innerText(), /secret_account_|private_slot_|local_private|raw-request|Technical details|技术详情/);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, file + '-' + width + '.png'), fullPage: ['now', 'overview'].includes(file) });
  };
  const visible = text => page.getByText(text, { exact: true }).first().waitFor();
  const row = i => page.locator('.conversation-row').nth(i);
  const back = () => page.locator('.conversation-back').click();
  const dailyPage = async id => {
    if (new URL(page.url()).hash === '#/overview') await page.locator('.mode-switch[data-mode=daily]').click();
    await page.locator('.daily-nav:not([aria-hidden])').waitFor({ state: 'attached' });
    if (await page.locator('.nav-trigger').isVisible()) await page.locator('.nav-trigger').click();
    const link = `.daily-nav a[href="#/${id}"]`;
    await page.locator(link).click();
    await page.locator(link + '[aria-current=page]').waitFor({ state: 'attached' });
  };
  const input = page.locator('.thread-dock textarea');
  try {
    assert.ok((await context.request.post(base + '/login', { form: { token: operator } })).ok());
    await page.addInitScript(at => localStorage.setItem('qiuyue.now.seen.fixture', String(at)), now - 9000000);
    await page.goto(base + '/');
    await page.waitForURL(base + '/#/now');
    await page.locator('.now-marker').waitFor();
    await input.waitFor();
    assert.equal(await page.locator('.now-entry').count(), 4);
    assert.equal(await page.locator('.now-project').count(), 2);
    assert.equal(await page.locator('.daily-nav a').count(), 5);
    const chronicleLink = page.locator('.daily-nav a[href="#/chronicle"]');
    assert.equal(await chronicleLink.getAttribute('title'), txt('Life chronicle', '生活记录'));
    assert.equal((await chronicleLink.textContent()).trim(), width <= 980 ? txt('Life chronicle', '生活记录') : txt('Chronicle', '记录'));
    assert.equal(await page.locator('.daily-nav a[href*="people"], .side, .top-chat').count(), 0);
    const discuss = page.getByRole('button', { name: txt('Talk about this drawing', '聊聊这张画'), exact: true });
    await assertIconAligned(discuss);
    await page.waitForFunction(() => document.querySelector('.now-art img')?.naturalWidth > 0);
    assert.ok(await page.locator('.daily-nav').evaluate(nav => nav.scrollWidth <= nav.clientWidth + 1));
    assert.equal(await page.locator('.now-plan').count(), 5);
    assert.equal(await page.locator('.now-plan time').nth(2).innerText(), '23:59');
    assert.equal(await page.locator('.now-plan time').nth(3).innerText(), '00:00');
    assert.equal(await page.locator('.now-plan time').nth(4).innerText(), '00:00');
    assert.match(await page.locator('.now-day-label').last().innerText(), /2027-01-01/);
    assert.equal(await page.locator('.now-current').innerText(), overview.status.activity);
    assert.ok(!reads.some(path => path.startsWith('/api/chronicle')));
    const pursuits = page.locator('.now-pursuits');
    const bounds = await pursuits.boundingBox();
    const tabs = await page.locator('.now-activity > .tabs').boundingBox();
    const latest = await page.locator('.now-title').first().boundingBox();
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= tabs.y, 'pursuits precede the activity tabs');
    assert.ok(latest.y + latest.height <= page.viewportSize().height, 'the latest activity title still fits on the first screen');
    await capture('now');
    await page.evaluate(() => window.snapshot({ paused: true }));
    const paused = page.locator('.now-preview [data-reply-kind="paused"]');
    await assertIconAligned(paused);
    assert.ok(await paused.evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.evaluate(() => window.snapshot());
    await paused.waitFor({ state: 'detached' });
    const project = pursuits.locator('.now-project').last();
    const summary = project.locator('summary');
    assert.ok(await summary.getByText(overview.status.pursuits[1].title).isVisible());
    assert.ok(await summary.getByText(txt('Fiction', '虚构')).isVisible());
    assert.equal(await project.locator('p').isVisible(), false);
    await summary.press('Enter');
    await visible(overview.status.pursuits[1].progress);
    assert.equal(await project.locator('a').getAttribute('href'), '#/chronicle/2026-12-30');
    await summary.press('Space');
    assert.equal(await project.locator('p').isVisible(), false);
    const morePlans = page.locator('.now-upcoming .now-more');
    await morePlans.click();
    await visible('Later plan');
    await morePlans.click();
    await discuss.click();
    assert.ok((await input.inputValue()).includes(highlights[0].title));
    await input.fill('same room only');
    for (const [name, day] of [[txt('Today', '今天'), '2026-12-31'], [txt('Yesterday', '昨天'), '2026-12-30']]) {
      await page.getByRole('tab', { name, exact: true }).click();
      await page.getByRole('tab', { name, exact: true, selected: true }).waitFor();
      await page.locator('.now-day .chron-entry.is-fiction').waitFor();
      assert.equal(await page.locator('.now-activity .detail-link').getAttribute('href'), '#/chronicle/' + day);
      assert.ok(reads.some(path => path.startsWith('/api/chronicle?') && path.includes('day=' + day)));
      assert.equal(await input.inputValue(), 'same room only');
      await capture(day);
    }
    assert.ok(!reads.some(path => path.startsWith('/api/chronicle/days')));
    await page.locator('.area-link[href="#/apps/library"]').click();
    await page.locator('.app-library a[href="#/conversations/local"]').waitFor();
    assert.equal(await page.locator('.app-library > *').count(), 1);
    assert.equal(await page.locator('.apps-head [aria-selected=true]').innerText(), txt('Quick launch', '快捷打开'));
    assert.ok(!reads.includes('/api/apps/packages') && !reads.includes('/api/secrets'));
    assert.equal(await page.locator('a[href="/life"]').count(), 0);
    assert.equal(await page.locator('.side').count(), 0);
    quiet = true;
    await dailyPage('now');
    await page.locator('.now-quiet').waitFor();
    assert.equal(await input.inputValue(), 'same room only');
    assert.equal(await page.locator('.now-entry').count(), 0);
    home = false;
    await dailyPage('conversations');
    if (mobile) await row(0).click();
    await page.locator('.thread-head').waitFor();
    assert.equal(await input.inputValue(), 'same room only');
    await input.fill('');
    if (mobile) await back();
    await row(1).click();
    await page.locator('.speaker-profile').first().click();
    await page.waitForURL(base + '/#/memories/people');
    await page.locator('.person-row').nth(1).and(page.locator('[aria-selected=true]')).waitFor();
    await page.locator('.person-hero h2').filter({ hasText: 'Lin' }).waitFor();
    assert.equal(await page.locator('.daily-nav [aria-current=page]').getAttribute('href'), '#/memories');
    assert.deepEqual(writes, []);
    await page.goto(base + '/#/overview');
    await page.locator('.service-bar').waitFor();
    assert.equal(await page.locator('.overview-head [role=tab]').count(), 2);
    assert.equal(await page.locator('.top-chat, :is(.topbar, .side) [href="#/conversations/local"]').count(), 0);
    assert.equal(await page.locator('.now-project, .now-plan, .autonomous-feed, .hero-shortcut-primary').count(), 0);
    assert.ok(!(await page.locator('main').innerText()).includes(overview.status.activity));
    assert.ok(!reads.some(path => path.startsWith('/api/events/recent')));
    await capture('overview');
    await page.goto(base + '/#/now/timeline');
    const feed = page.locator('.autonomous-feed');
    await page.locator('.autonomous-feed .feed-filters').waitFor();
    const records = page.locator('.moment summary');
    await records.nth(3).waitFor();
    assert.equal((await feed.locator('.feed-filters').boundingBox()).x, (await records.first().boundingBox()).x);
    await capture('activity');
    await records.first().press('Enter');
    await visible('private-record-0');
    await records.nth(1).press('Space');
    await visible('private-record-1');
    assert.equal(await page.locator('.moment details[open]').count(), 1);
    await capture('expanded');
    await records.nth(1).click();
    assert.equal(await page.locator('.moment details[open]').count(), 0);
    await page.locator('.autonomous-feed .feed-filters button').nth(2).click();
    await page.waitForFunction(() => document.querySelectorAll('.moment').length === 1);
    await page.goto(base + '/#/overview');
    await dailyPage('conversations');
    if (mobile) await row(0).click();
    await input.waitFor();
    assert.equal(await page.locator('.conversation-message.mine').count(), 2);
    assert.equal(await page.locator('.thought-xray').count(), 0);
    assert.equal(await page.locator('.message-author').count(), 0);
    assert.equal(await page.locator('.thread-stamp').count(), 2);
    assert.equal(await page.locator('.conversation-message.joined').count(), 1);
    assert.equal(await page.locator('.thread-dock input[type=text]').count(), 0);
    const dock = page.locator('.thread-dock');
    const initialHeight = (await dock.boundingBox()).height;
    if (mobile) assert.ok(initialHeight >= 60 && initialHeight <= 72, 'dock height ' + initialHeight);
    const [picker, body, send] = await Promise.all(['.local-chat-attach-btn', 'textarea', '.local-chat-send-btn']
      .map(selector => dock.locator(selector).boundingBox()));
    assert.ok(picker.x < body.x && body.x < send.x && Math.abs(picker.y - send.y) < 4 && Math.abs(body.y - send.y) < 4);
    assert.doesNotMatch(await page.locator('.thread-head').innerText(), /Account 1|账号 1/);
    await capture('local');
    const notice = page.locator('.thread-body [role=status][data-reply-kind]');
    await page.evaluate(() => window.snapshot({}, [{ kind: 'embodiment', embodiment: { resting: true } }]));
    await assertIconAligned(notice.filter({ hasText: txt('Resting', '休息中') }));
    assert.ok(await notice.evaluate(el => {
      const box = el.getBoundingClientRect(), parent = el.parentElement.getBoundingClientRect();
      const label = el.querySelector('strong').getBoundingClientRect(), detail = el.querySelector('.small').getBoundingClientRect();
      return Math.abs(box.left + box.right - parent.left - parent.right) < 2
        && box.width < parent.width && detail.left - label.right < 20 && el.scrollWidth <= el.clientWidth;
    }), 'short status stays centered with its explanation nearby');
    await capture('resting');
    await page.evaluate(() => window.snapshot({ busy: { runId: 'run-1234567890abcdef1234567890abcdef', stage: 'thinking' } }));
    await assertIconAligned(notice.filter({ has: page.locator('summary') }));
    await notice.locator('summary').press('Enter');
    await notice.locator('.tech-field code').waitFor();
    assert.ok(await notice.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1));
    await page.evaluate(() => window.snapshot({ health: { state: 'budget_exhausted', resumesAt: Date.now() + 60000 } }));
    await notice.locator('a[href="#/config/limits"]').waitFor();
    assert.ok(await notice.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1));
    await page.evaluate(() => window.snapshot());
    await notice.waitFor({ state: 'detached' });
    await page.locator('.thread-head summary').press('Enter');
    await page.locator('.message-record time').first().waitFor();
    assert.equal(await page.locator('.message-record time').count(), localMessages.length);
    assert.equal(await page.locator('.thread-head > button').count(), 3); // Back, search, X-Ray
    const nickname = page.getByLabel(txt('My nickname in this chat', '我在本次对话中的昵称'));
    await nickname.fill('Sunny');
    await page.locator('.thread-head summary').press('Space');
    await visible(txt('Sending as', '发言人') + ' · Sunny');
    await input.fill('First');
    await input.press('Shift+Enter');
    await input.pressSequentially('Next');
    assert.ok((await dock.boundingBox()).height > initialHeight);
    await input.fill('More words '.repeat(80));
    assert.ok((await input.boundingBox()).height <= 168);
    await input.fill('');
    await page.locator('.thread-head summary').press('Enter');
    await nickname.fill(txt('Sky', '云舟'));
    await page.locator('.thread-head summary').press('Space');
    assert.equal((await dock.boundingBox()).height, initialHeight);
    if (mobile) await back();
    await row(5).click();
    await dock.locator('.local-chat-speakers button').nth(1).click();
    await dock.locator('input[name=addressed]').check();
    await input.fill('group draft');
    if (mobile) await back();
    await row(0).click();
    await input.fill('draft only');
    await page.locator('.thread-dock input[type=file]').setInputFiles({
      name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRnkAAAAASUVORK5CYII=', 'base64'),
    });
    await page.locator('.local-chat-attachments img').waitFor();
    // One failed status poll, with the event stream still connected.
    failNextOverview = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('.refresh-error').waitFor();
    assert.ok(await page.locator('.refresh-error').evaluate(el => {
      const message = el.querySelector('span').getBoundingClientRect(), retry = el.querySelector('button').getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && (retry.top >= message.bottom || retry.left - message.right < 24);
    }), 'retry stays beside or below the message');
    assert.equal(await page.locator('.thread-stream, .thread-dock, .conversation-row').count(), 0);
    await page.keyboard.press('Enter');
    await page.locator('.refresh-error button').click();
    await input.waitFor();
    assert.equal(await input.inputValue(), 'draft only');
    assert.equal(await dock.locator('.local-chat-attachments img').count(), 1);
    if (mobile) await back();
    await row(5).click();
    assert.equal(await input.inputValue(), 'group draft');
    assert.equal(await dock.locator('.local-chat-attachments img').count(), 0);
    assert.equal(await dock.locator('.local-chat-speakers button[aria-pressed=true]').getAttribute('title'), 'Bob');
    assert.ok(await dock.locator('input[name=addressed]').isChecked());
    await input.fill('');
    if (mobile) await back();
    await row(1).click();
    await assertIconAligned(page.locator('.thread-readonly'));
    if (mobile) await page.locator('.thread-head h1').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.thread-head details[open]').count(), 0);
    assert.equal(await page.locator('.thread-dock, .local-chat-composer').count(), 0);
    assert.equal(writes.length, 0);
    await page.waitForFunction(() => [...document.querySelectorAll('.message-thumbnail')].filter(i => i.naturalWidth > 0).length === 2);
    assert.match(await page.locator('.message-quote').innerText(), /Lin/);
    const bubble = page.locator('.conversation-bubble').first();
    assert.equal(await bubble.locator('.message-mention').innerText(), '@' + name);
    assert.equal(await bubble.locator('.message-mention').getAttribute('title'), '@123456789');
    assert.equal(await bubble.locator('.message-emoji').innerText(), '🤔');
    assert.doesNotMatch(await bubble.innerText(), /123456789|face 32/);
    assert.ok(await bubble.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.equal(await page.evaluate(() => window.lastOpened), undefined);
    await page.locator('button.message-card').click();
    assert.deepEqual(await page.evaluate(() => window.lastOpened), ['https://share.example.org/5', '_blank', 'noopener,noreferrer']);
    await capture('external');
    const search = page.getByRole('button', { name: txt('Search loaded messages', '搜索已加载的消息') });
    await search.click();
    await page.locator('.thread-search').fill('123456789');
    await bubble.locator('.message-mention').waitFor();
    assert.equal(await page.locator('.conversation-message').count(), 1);
    await search.click();
    if (mobile) {
      const toggle = page.locator('.thread-head summary');
      await toggle.press('Enter');
      await page.locator('.thread-head .tech-fields').waitFor();
      await toggle.press('Space');
      await page.locator('.thread-head .tech-fields').waitFor({ state: 'hidden' });
    }
    const residentName = page.locator('.conversation-message.mine .message-author');
    assert.equal(await residentName.innerText(), name);
    assert.equal(await page.locator('.conversation-message:not(.mine) .message-author').innerText(), txt('Xiaoman', '小满'));
    await page.locator('.conversation-bubble').first().click();
    assert.equal(await page.locator('.message-record details[open]').count(), 0);
    assert.ok(await page.locator('.message-record a[href="#/workbench/health/receipts"]').count());
    if (mobile) await back();
    await row(0).click();
    await input.waitFor();
    assert.equal(await input.inputValue(), 'draft only');
    assert.equal(await page.locator('.local-chat-attachments img').count(), 1);
    await input.dispatchEvent('compositionstart');
    await input.press('Enter');
    await input.dispatchEvent('compositionend');
    assert.equal(writes.length, 0);
    await input.press('Enter');
    await page.locator('.conversation-bubble').filter({ hasText: 'draft only' }).waitFor();
    assert.equal(writes.length, 2);
    assert.equal(writes[1][1].roomId, 'main');
    await input.fill('private draft');
    if (mobile) await back();
    const newGroup = page.getByRole('button', { name: txt('New local group', '新建本地群聊') });
    const groupName = page.getByLabel(txt('Group name', '群聊名称'), { exact: true });
    await newGroup.click();
    await groupName.press('Escape');
    assert.equal(writes.length, 2);
    await newGroup.click();
    await groupName.fill('果园小组');
    await capture('new-group');
    await groupName.press('Enter');
    await page.locator('.thread-head').getByText('果园小组').waitFor();
    await dock.locator('.local-chat-speakers button').nth(1).click();
    assert.equal(await page.locator('.local-chat-modal, .thread-nickname').count(), 0);
    assert.equal(await input.inputValue(), '');
    assert.deepEqual(writes[2], [groupPath, { binding: 'fixture-binding', accountId: 'desk', title: '果园小组' }]);
    await capture('group');
    await dock.locator('input[name=addressed]').check();
    await input.fill('Hello');
    await input.press('Enter');
    await page.locator('.conversation-bubble').filter({ hasText: 'Hello' }).waitFor();
    assert.deepEqual(writes[3][1], { binding: 'fixture-binding', roomId: 'new-group', roomType: 'group', senderId: 'bob', senderName: 'Bob', text: 'Hello', addressed: true });
    if (mobile) await back();
    await row(0).click();
    await input.waitFor();
    assert.equal(await input.inputValue(), 'private draft');
    await input.fill('');
    if (mobile) await back();
    await row(3).click();
    await page.locator('.thread-readonly').waitFor();
    assert.equal(await residentName.innerText(), name);
    const quote = page.locator('.message-quote');
    await quote.getByText(txt('Delivery unconfirmed', '发送结果待核实'), { exact: true }).waitFor();
    await quote.getByText(txt('Dinner tonight?', '今晚吃火锅吧？'), { exact: true }).waitFor();
    await capture('private');
    assert.equal(await page.locator('.thread-dock').count(), 0);
    if (mobile) await back();
    await row(4).click();
    const stream = page.locator('.thread-stream');
    await stream.getByText('Line 1', { exact: true }).waitFor();
    await stream.evaluate(el => { el.scrollTop = 440; });
    await page.locator('.thread-latest').waitFor();
    const position = () => stream.evaluate(el => el.scrollTop);
    const saved = await position();
    await Promise.all([
      page.waitForResponse(r => r.url().includes('b-private/messages')),
      page.evaluate(() => window.dispatchEvent(new Event('online'))),
    ]);
    assert.ok(Math.abs(await position() - saved) < 2);
    if (mobile) {
      await back();
      await row(4).click();
      await page.locator('.thread-latest').waitFor();
      assert.ok(Math.abs(await position() - saved) < 2);
      await back();
    }
    await page.locator('.conversation-filters select').selectOption('telegram');
    await page.locator('.conversation-types button').last().click();
    await page.waitForFunction(() => document.querySelectorAll('.conversation-row').length === 2);
    await page.locator('.conversation-filters input').fill('unmatched');
    await visible(txt('No matching conversations', '没找到匹配的对话'));
    await page.locator('.conversation-filters input').fill(book);
    await row(1).waitFor();
    await capture('list');
    await row(1).click();
    await page.locator('.conversation-bubble').filter({ hasText: east }).waitFor();
    if (mobile) {
      await back();
      assert.equal(await page.locator('.conversation-filters input').inputValue(), book);
      assert.equal(await page.locator('.conversation-filters select').inputValue(), 'telegram');
    } else {
      slow = 'a-group';
      release = Promise.withResolvers();
      const waiting = new Promise(resolve => { stalled = resolve; });
      await row(0).click();
      await waiting;
      await row(1).click();
      await page.locator('.conversation-bubble').filter({ hasText: east }).waitFor();
      release.resolve();
      slow = undefined;
      assert.doesNotMatch(await page.locator('.thread-stream').innerText(), new RegExp(west));
      conflict = true;
      await Promise.all([page.waitForResponse(r => r.url().includes('revision=r2')), page.locator('.thread-more').click()]);
      await page.locator('.conversation-bubble').filter({ hasText: east }).waitFor();
      assert.equal(await page.locator('.thread-dock').count(), 0);
      offline = true;
      await page.locator('.conversation-filters input').fill('unavailable');
      await page.locator('.read-notice[role=alert]').waitFor();
      offline = false;
      await page.locator('.read-notice button').click();
      await visible(txt('No matching conversations', '没找到匹配的对话'));
      historyDenied = true;
      await page.locator('.conversation-filters input').fill('');
      await page.locator('.read-notice[role=alert]').waitFor();
      assert.equal(await page.locator('.conversation-message, .local-chat-composer, .conversation-row').count(), 0);
      historyDenied = false;
      denied = true;
      await page.locator('.read-notice button').click();
      await visible(txt('Operator access required.', '需要管理权限。'));
      assert.equal(await page.locator('.conversation-row, .thread-stream, .thread-dock').count(), 0);
    }
    assert.deepEqual(failures, []);
    console.log(JSON.stringify({ width, lang, colorScheme, initialHeight, writes: writes.map(([path]) => path), failures }));
  } catch (error) {
    console.error((await page.locator('body').innerText()).slice(-1100), failures);
    throw error;
  } finally { await context.close(); }
}

try {
  await run(1440, 'zh', 'light');
  await run(375, 'en', 'dark');
  await run(320, 'zh', 'dark');
  await run(320, 'en', 'light');
} finally {
  await browser.close();
  app.close();
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

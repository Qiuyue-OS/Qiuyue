import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { conversationRef } from '@qiuyue-os/app-sdk';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { conversationPolicyMode, loadConfig, type ConversationPolicyMode } from '../../src/config.js';
import { Store } from '../../src/store.js';
import { WebUi } from '../../src/webui/server.js';
import { html, setLang } from '../../src/webui/public/lib.js';
import { groupPolicy, isGroupRef, ParticipationPage } from '../../src/webui/public/pages/participation.js';

const ref = 'sample:900:group:100';
const group = 'sample:900:group:*';
const other = 'sample:901:group:100';

test('a group target must round-trip through the canonical encoding and name just one non-private setting', () => {
  for (const type of ['group', 'thread', 'channel'] as const) {
    assert.equal(isGroupRef(conversationRef({ platform: 'new-app', accountId: 'a:b' }, type, '山/雨:100')), true);
    assert.equal(isGroupRef(conversationRef({ platform: 'new-app', accountId: 'a' }, type, '海'.repeat(256))), true);
  }
  for (const input of [null, 'group', '*', 'sample:900:private:100', 'sample:*:group:100', group,
    'sample:900:group:a:b', 'Sample:900:group:1', 'sample::group:1', 'sample:900:group:',
    'sample:900:group:%', 'sample:900:group:%2f', 'sample:900:group:%61', 'sample:900:group:山',
    'sample:900:group:' + 'a'.repeat(257)]) {
    assert.equal(isGroupRef(input), false, String(input));
  }
});

test('the winning rule and inheritance match the kernel, including mixed rule formats and ties', () => {
  const entries: [string, ConversationPolicyMode][] = [
    ['*', 'observe-only'], ['group', 'addressed-only'], ['*:*:*:*', 'normal'],
    ['sample:*:group:*', 'observe-only'], ['*:900:group:*', 'normal'],
    [group, 'addressed-only'], [other, 'normal'], [ref, 'observe-only'],
  ];
  const expected = [null, '*', 'group', '*:*:*:*', 'sample:*:group:*', 'sample:*:group:*', group, group, ref];
  for (const [n, key] of expected.entries()) {
    const subset = entries.slice(0, n);
    const rules = Object.fromEntries(subset.map(([id, mode], i) => [id, i % 2 ? mode : { mode }]));
    const conversations = Object.fromEntries(subset.map(([id, mode]) => [id, { mode }]));
    const mode = conversationPolicyMode({ conversations, ignoredActors: [] }, ref);
    assert.deepEqual(groupPolicy(rules, ref), { key, mode });
    if (key === ref) assert.deepEqual(groupPolicy(rules, ref, true), { key: group, mode: 'addressed-only' });
  }
});

function page(t: TestContext, lang = 'en') {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.body;
  const mount = document.querySelector('main')!;
  const globals = {
    document, window, addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  setLang(lang);
  t.after(() => {
    render(null, mount);
    setLang('en');
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const get = (selector: string) => {
    const control = root.querySelector<HTMLInputElement>(selector);
    assert.ok(control, selector + ' in ' + root.textContent);
    return control;
  };
  const show = async (props: Record<string, unknown> = {}) => {
    await act(async () => { render(html`<${ParticipationPage} ...${props} />`, mount); await setImmediate(); });
    await t.waitFor(() => assert.ok(root.querySelector('.participation'), root.textContent ?? ''));
  };
  const choose = (mode: string) => act(() => {
    get(`input[value="${mode}"]`).dispatchEvent(new window.Event('change'));
  });
  const type = (value: string) => act(() => {
    const input = get('.participation-target input');
    input.value = value;
    input.dispatchEvent(new window.Event('input'));
  });
  const click = (selector: string) => act(async () => { get(selector).click(); await setImmediate(); });
  const review = async () => {
    await click('.participation-submit');
    await t.waitFor(() => assert.ok(root.querySelector('.participation-review'), root.textContent ?? ''));
  };
  const confirm = async () => {
    await act(() => {
      const button = get('.participation-review .primary');
      button.click();
      button.click();
    });
    await t.waitFor(() => assert.ok(!root.querySelector('.participation-review')));
  };
  return { show, get, root, choose, type, click, review, confirm, window };
}

test('recent groups, cancellation, exact edits and removal persist via the real revision-guarded API only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-participation-'));
  const path = join(dir, 'config.json');
  const raw = JSON.parse(readFileSync(new URL('../../config.example.json', import.meta.url), 'utf8'));
  raw.identity.name = 'Iris';
  raw.model.apiKeyEnv = 'QI_TEST_UNSET_PARTICIPATION_KEY';
  raw.policies = {
    conversations: { '*': 'normal', [group]: 'addressed-only', [other]: { mode: 'observe-only' } },
    ignoredActors: ['sample:user:timer'],
  };
  writeFileSync(path, JSON.stringify(raw));
  writeFileSync(join(dir, raw.personaFile), 'Iris.');
  const paths = WebUi.paths(path);
  const store = new Store(paths.database, true);
  try {
    for (const type of ['group', 'private'] as const) {
      store.receive({
        key: type, kind: 'message', at: Date.now(), text: 'Do not use this text', payload: {},
        source: {
          platform: 'sample', accountId: '900', instance: 'demo', conversationType: type,
          conversation: 'sample:900:' + type + ':100', conversationName: type === 'group' ? 'Cinema' : 'Private name',
          actor: 'sample:user:a', actorName: 'Real participant', attention: 'normal', own: false, addressed: true,
        },
      }, true);
    }
  } finally { store.close(); }
  const token = 'test-participation-operator-token';
  const web = new WebUi(path, token, paths);
  const server = await web.listen('127.0.0.1', 0);
  t.after(() => {
    web.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const calls: string[] = [];
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const call = init.method + ' ' + url;
    calls.push(call);
    assert.ok(['GET /api/config', 'GET /api/events/recent?limit=150', 'GET /api/secrets', 'POST /api/config/check', 'PUT /api/config'].includes(call), call);
    return request(origin + url, { ...init, headers: { Authorization: 'Bearer ' + token, ...init.headers } });
  });
  const { show, get, root, choose, review, confirm, click, window } = page(t);
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  const refresh = t.mock.fn();
  const overview = { daemon: { running: true, startedAt: 100, changed: [] } };
  await show({ overview, refresh, live: { items: [{ source: ref, sourceName: 'Cinema' }, { source: 'sample:900:channel:101' }] } });
  assert.equal(root.querySelectorAll('option').length, 4, 'two recent settings, one configured and one manual option');
  assert.match(get('select').textContent!, /Cinema/);
  assert.match(get('.participation-rule').textContent!, /sample:900:group:\*/);
  assert.match(root.textContent!, /stored locally.*model/);
  assert.match(root.textContent!, /ignored accounts still won’t wake/);
  assert.match(get('.participation-sample').textContent!, /@Iris.*Never sent/);
  assert.doesNotMatch(root.textContent!, /Private name|Do not use this text|Real participant|:private:/);
  await choose('normal');
  assert.match(get('.participation-sample').textContent!, /silent comedy/);
  await choose('observe-only');
  assert.match(get('.participation-sample').textContent!, /Replies are blocked/);
  assert.equal(root.querySelector('.participation-message.self'), null);
  assert.equal(calls.length, 3, 'changing the example must be local');
  await review();
  assert.match(get('.modal').textContent!, /sample:900:group:100.*Observe only/);
  assert.match(get('.modal').textContent!, /won’t connect.*join.*send/);
  await act(() => { window.dispatchEvent(Object.assign(new window.Event('keydown'), { key: 'Escape' })); });
  assert.equal(root.querySelector('.modal'), null);
  assert.deepEqual(read(), raw);
  await click('.participation-actions .participation-link');
  assert.equal(get('.chosen input').value, 'addressed-only');

  await choose('observe-only');
  await review();
  await confirm();
  assert.equal(refresh.mock.callCount(), 1);
  assert.match(get('.participation-status').textContent!, /Saved.*Restart/);
  assert.deepEqual(read(), { ...raw, policies: { ...raw.policies, conversations: { ...raw.policies.conversations, [ref]: 'observe-only' } } });
  assert.equal(conversationPolicyMode(loadConfig(path).policies, ref), 'observe-only');
  await click('.participation-modes button');
  await review();
  assert.match(get('.modal').textContent!, /Remove exact rule.*sample:900:group:\*/);
  await confirm();
  assert.deepEqual(read(), raw);
  assert.equal(conversationPolicyMode(loadConfig(path).policies, ref), 'addressed-only');
  assert.deepEqual(calls.sort(), ['GET /api/config', 'GET /api/events/recent?limit=150', 'GET /api/secrets',
    'POST /api/config/check', 'POST /api/config/check', 'POST /api/config/check', 'PUT /api/config', 'PUT /api/config']);
});

test('pre-access in Chinese rejects patterns, validates first, keeps an exact encoded target, and reports service status', async t => {
  const { get, show, root, type, choose, click, review, confirm } = page(t, 'zh');
  const calls: string[] = [];
  const target = 'sample:a%3Ab:thread:9%2F10';
  const raw = { apps: { demo: { accountId: 'a:b', enabled: false } } };
  let valid = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + url);
    if (url === '/api/events/recent?limit=150') return Response.json({ items: [{ conversation: other }] });
    if (url === '/api/secrets') return Response.json({ revision: 's', entries: [] });
    if (init.method === 'GET') return Response.json({ raw, effective: raw, hash: 'first' });
    if (url === '/api/config/check') return Response.json({ valid, error: '请检查配置' });
    assert.deepEqual(JSON.parse(String(init.body)), { hash: 'first', secretRevision: 's', raw: { ...raw, policies: { conversations: { [target]: 'addressed-only' } } } });
    return Response.json({ hash: 'second', effective: raw });
  });
  const props = { subtab: 'sample', detail: 'demo' };
  await show({ ...props, overview: { daemon: { running: false } } });
  assert.match(root.textContent!, /在群里，怎么参与？.*接收并在本机保存.*所选模型处理.*不会发到群里/);
  assert.match(root.textContent!, /下次|启动后生效/);
  await click('#participation-help button');
  assert.equal(get('.participation-target input').value, 'sample:a%3Ab:');
  await type(group);
  assert.ok(get('.participation-submit').disabled);
  await type(target);
  await choose('addressed-only');
  assert.match(root.textContent!, /其他时候仍可主动发言/);
  await click('.participation-submit');
  assert.equal(root.querySelector('.modal'), null);
  assert.match(get('[role=alert]').textContent!, /请检查配置/);
  valid = true;
  await review();
  await confirm();
  assert.equal(calls.filter(call => call.startsWith('PUT')).length, 1);
  assert.match(root.textContent!, /已保存.*启动后生效/);
  const status = (changed: string[]) => ({
    daemon: { running: true, startedAt: 200, changed }, status: { ready: true }, config: { hash: 'second' },
  });
  await show({ ...props, overview: status(['config']) });
  assert.match(root.textContent!, /需重启/);
  await show({ ...props, overview: status([]) });
  assert.match(root.textContent!, /已使用这份配置启动/);
  await show({ ...props, overview: status([]), stale: true });
  assert.match(root.textContent!, /暂时无法确认运行状态/);
  await choose('observe-only');
  await show({ subtab: 'anotherapp', detail: 'next' });
  assert.equal(get('.participation-target input').value, '');
  assert.doesNotMatch(root.textContent!, /a%3Ab/);
  assert.equal(get('.chosen input').value, 'addressed-only');
});

for (const conflict of [true, false]) test(`a ${conflict ? 'conflict' : 'lost save receipt'} requires a reread and fresh confirmation`, async t => {
  const { get, show, choose, click, review, confirm } = page(t);
  let writes = 0;
  const edits: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('/api/events')) return Response.json({ items: [] });
    if (url === '/api/secrets') return Response.json({ revision: 's', entries: [] });
    if (init.method === 'GET') return Response.json({
      raw: { policies: { conversations: { [ref]: { mode: writes ? 'normal' : 'observe-only' } } } }, hash: 'version' + writes,
    });
    if (init.method === 'POST') return Response.json({ valid: true });
    edits.push(JSON.parse(String(init.body)));
    writes++;
    if (conflict) return Response.json({ error: 'A conflicting edit' }, { status: 409 });
    throw new TypeError('lost connection');
  });
  await show();
  await choose('addressed-only');
  await review();
  await confirm();
  assert.deepEqual(edits, [{ hash: 'version0', secretRevision: 's', raw: { policies: { conversations: { [ref]: { mode: 'addressed-only' } } } } }]);
  assert.match(get('[role=alert]').textContent!, conflict ? /changed elsewhere/ : /Could not confirm/);
  await click('.participation-submit');
  if (!conflict) await click('.confirm-choice .danger');
  assert.equal(get('.chosen input').value, conflict ? 'addressed-only' : 'normal');
  assert.equal(writes, 1);
});

test('same-name groups stay distinct across accounts, and switching targets never applies an earlier draft', async t => {
  const { get, root, window, show, choose, click, review, confirm } = page(t);
  const raw = { policies: { conversations: { [ref]: 'observe-only', [other]: 'normal' } } };
  const edits: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('/api/events')) return Response.json({ items: [ref, other].map(conversation => ({ conversation, conversationName: 'Cinema' })) });
    if (url === '/api/secrets') return Response.json({ revision: 's', entries: [] });
    if (init.method === 'GET') return Response.json({ raw, hash: 'latest' });
    if (init.method === 'POST') return Response.json({ valid: true });
    edits.push(JSON.parse(String(init.body)));
    return Response.json({ hash: 'next' });
  });
  await show();
  const pick = (target: string) => act(() => {
    const option = root.querySelector<HTMLOptionElement>(`option[value="${target}"]`)!;
    assert.ok(option.textContent?.includes(target), 'the identifier disambiguates equal names');
    option.selected = true;
    get('select').dispatchEvent(new window.Event('change'));
  });
  await pick(other);
  assert.equal(get('.chosen input').value, 'normal');
  await choose('addressed-only');
  await pick(ref);
  await click('.confirm-choice .ghost');
  assert.equal(get('.participation-target code').textContent, other);
  assert.equal(get('.chosen input').value, 'addressed-only');
  await pick(ref);
  await click('.confirm-choice .danger');
  assert.equal(get('.chosen input').value, 'observe-only');
  assert.equal(get('.participation-target code').textContent, ref);
  assert.equal(edits.length, 0);
  await choose('addressed-only');
  await review();
  await confirm();
  assert.deepEqual(edits, [{ hash: 'latest', secretRevision: 's', raw: { policies: { conversations: { [ref]: 'addressed-only', [other]: 'normal' } } } }]);
});

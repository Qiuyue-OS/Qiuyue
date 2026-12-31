import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { APPS } from '../packages/build.mjs';
import { missingAppFieldTranslations, validateAppManifest, type AppSetupProbe, type AppSetupScan } from '../src/app-sdk.js';
import { BUILTIN_APP_MANIFESTS } from '../src/apps/index.js';
import { AccountScans } from '../src/webui/account-scans.js';
import { diagnoseBot, sendBotTest, setupRequest } from '../src/webui/bot-diagnostics.js';
import { forms } from '../src/webui/bundled-management.mjs';
import { probes, scans } from '../src/webui/account-providers.mjs';
import { actionLabel, sendsText } from '../src/webui/public/action-labels.js';
import { deferred } from './helpers.js';
import { setLang } from '../src/webui/public/lib.js';

const name = { en: 'Example', zh: '示例' };
const operation = { en: 'Post reply', zh: '回复消息' };

test('settings translations are optional and report gaps by dotted path, including array rows', () => {
  const validate = (enumLabels: unknown) => {
    const mode = { type: 'string', title: 'Mode', enum: ['auto', 'manual'], enumLabels };
    const rows = { type: 'array', title: 'Rows', items: { type: 'object', properties: { mode } } };
    const url = { type: 'string', title: 'Address', description: 'Address help' };
    return validateAppManifest({
      id: 'example', apiVersion: 3,
      configSchema: { type: 'object', properties: {
        retired: { type: 'string', deprecated: true, readOnly: true },
        group: { type: 'object', title: 'Group', description: 'Group help', properties: { rows, url } },
      } },
      management: { fieldsZh: {
        group: { title: '分组', description: '' },
        'group.rows': { title: '条目' }, 'group.rows.mode': { title: '模式' }, 'group.url': { title: '地址' },
      } },
    });
  };
  const manifest = validate({ auto: name });
  assert.deepEqual(missingAppFieldTranslations(manifest), ['group.rows.mode', 'group.url']);
  assert.deepEqual(missingAppFieldTranslations(validate({ auto: name, manual: operation })), ['group.url']);
  assert.deepEqual(missingAppFieldTranslations({ ...manifest, management: undefined }),
    ['group', 'group.rows', 'group.rows.mode', 'group.url']);
  for (const enumLabels of [
    { unknown: name }, { auto: { en: 'Automatic' } }, { auto: { ...name, url: 'example' } },
    { auto: { ...name, zh: ' ' } }, { auto: { ...name, en: 'x\ny' } }, [name],
  ]) {
    assert.throws(() => validate(enumLabels), /items.properties.mode.enumLabels/);
  }
});

test('built-in and packaged Apps translate all settings and select options', () => {
  const packages = APPS.map(id => validateAppManifest(
    JSON.parse(readFileSync(new URL(`../packages/${id}/app.json`, import.meta.url), 'utf8')), id,
  ));
  const builtins = Object.values(BUILTIN_APP_MANIFESTS).map(app => validateAppManifest(app));
  const gaps = [...builtins, ...packages].flatMap(app =>
    missingAppFieldTranslations(app).map(path => app.id + '.' + path));
  assert.deepEqual(gaps, []);
});

test('App management metadata is static text and does not authorize delivery or requests', t => {
  const manifest = { id: 'sample', apiVersion: 3, management: { label: name, operations: { postReply: operation } } };
  const { management } = validateAppManifest(manifest);
  const meta = [{ instanceId: 'custom', appId: manifest.id, management }];
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.assign(globalThis, { document: { documentElement: {} } });
  t.after(() => {
    setLang('en');
    if (old) Object.defineProperty(globalThis, 'document', old);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  setLang('en');
  assert.equal(actionLabel('custom__postReply', meta), 'Post reply · Example');
  setLang('zh');
  assert.equal(actionLabel('custom__postReply', meta), '回复消息 · 示例');
  assert.equal(actionLabel('postReply', [{ ...meta[0], singleton: true }]), '回复消息');
  assert.equal(sendsText('custom__postReply', meta), false);
  assert.equal(actionLabel('custom__constructor', meta), '应用操作');
  for (const invalid of [
    { setup: 'index.mjs' }, { operations: { send: { en: 'Only one' } } },
    { account: { ...name, url: 'https://example.invalid/token' } },
    { fieldsZh: { 'channels.id': { title: false } } }, { label: { en: 'text\nmore', zh: '文本' } },
  ]) assert.throws(() => validateAppManifest({ ...manifest, management: invalid }), /management/);
  assert.deepEqual(Object.keys(forms).sort(), [...probes, ...scans].map(p => p.id).sort());
  assert.ok(!Object.hasOwn(forms, manifest.id));
});

test('a new setup probe uses only its fixed origin and honours identity, pause and unknown outcomes', async t => {
  let checks = 0;
  const posts: string[] = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.equal(new URL(url).origin, 'https://example.invalid');
    if (init.method === 'GET') {
      checks++;
      return Response.json({ id: 'acct-01' });
    }
    posts.push(String(init.body));
    throw new Error('unconfirmed');
  });
  const provider: AppSetupProbe = {
    id: 'sample', origin: 'https://example.invalid', target: /^room-.+$/,
    async identify(_, request) {
      const result = await request('/self');
      return { auth: 'valid', accountId: (await result.json()).id };
    },
    async testMessage(_, target, text, request) {
      await request('/sample', { body: { target, text } });
      return { outcome: 'success', messageId: 'never' };
    },
  };
  await assert.rejects(setupRequest(provider.origin)('//other.invalid/'), /Invalid setup origin/);
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual(await diagnoseBot(provider, 'draft', {}), { auth: 'valid', accountId: 'acct-01' });
  const send = (id: string, paused = () => false) => sendBotTest(provider, 'draft', id, 'room-a', paused);
  assert.deepEqual(await send('other'), { outcome: 'failed', code: 'account_mismatch' });
  assert.deepEqual(await send('acct-01', () => checks >= 3), { outcome: 'failed', code: 'paused' });
  assert.equal(posts.length, 0);
  assert.deepEqual(await send('acct-01'), { outcome: 'unknown', code: 'unconfirmed' });
  assert.equal(posts.length, 1);
  assert.match(posts[0]!, /Qiuyue OS/);
});

test('account scan sessions cannot cross providers or publish a late result after cancellation', async () => {
  const sessions = new AccountScans();
  const pending = deferred<{ state: 'ready'; accountId: string; secret: string }>();
  let disposed = false, commits = 0;
  const provider: AppSetupScan = {
    id: 'sample', origin: 'https://example.invalid', lifetimeMs: 10_000, instancePrefix: 'sample',
    settings: () => ({ tokenEnv: 'SAMPLE', settings: {} }),
    create: () => ({
      begin: async () => 'https://example.invalid/scan',
      poll: () => pending.promise,
      dispose() { disposed = true; },
    }),
  };
  try {
    const { id } = await sessions.start(provider, () => { commits++; throw Error('late commit'); });
    assert.equal(sessions.snapshot({ ...provider, id: 'other' }, id), undefined);
    assert.equal(sessions.snapshot(provider, id, true)?.state, 'cancelled');
    assert.equal(disposed, true);
    pending.resolve({ state: 'ready', accountId: 'sample', secret: 'synthetic' });
    await pending.promise;
    assert.equal(commits, 0);
    assert.deepEqual(sessions.snapshot(provider, id), { id, state: 'cancelled', code: 'cancelled' });
  } finally { sessions.clear(); }
});

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { plainText, type DisplayItem } from '../../src/monitor.js';
import { DisplayModel, Timeline } from '../../src/tui.js';
import { feedItems, imageUrl } from '../../src/webui/public/feed-model.js';
import { retainedPreview } from '../../src/webui/public/preview-path.js';
import { html, setLang } from '../../src/webui/public/lib.js';
import { Overview } from '../../src/webui/public/pages/overview.js';

const uuid = '12345678-90ab-1234-5678-90ab12345678';
const audio = '/api/collections/player/clips/resource%3A' + uuid + '/media';
const name = 'home___like-post';
const instance = { instanceId: 'home', appId: 'forum', management: {
  label: { en: 'Forum', zh: '论坛' }, operations: { '_like-post': { en: 'Like post', zh: '点赞动态' } },
} };
const tool = { id: 'tool:call1', runId: 'r', type: 'tool', title: name, at: 10, state: 'done',
  text: '{"query":"private query"}', details: 'native result', durationMs: 347 };
const action = { id: 'a:1', runId: 'r', type: 'action', title: name, actionKind: name, at: 11, state: 'unknown',
  text: '{"text":"private message","title":"private title"}', details: 'receipt', toolCallId: 'call1',
  appId: instance.appId, operationTitle: { en: 'Like post · Forum', zh: '点赞动态 · 论坛' },
  activity: { target: 'Mira', summary: 'Sunset', media: [{ kind: 'image', text: 'Poster', url: 'javascript:alert(1)' },
    { kind: 'record', text: 'Clip', url: audio }, { kind: 'record', text: 'Unavailable', url: '/api/secrets' }] } };
const feed = feedItems as (items: unknown[], options?: object) => any[];

function mount(t: TestContext) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const globals = { window, document, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, root);
    setLang('en');
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { window, root };
}

test('only stable, authenticated operator routes can be retained and replayed as media', () => {
  const drawing = '/api/gallery/drawing:' + uuid + '/image';
  const upload = '/api/apps/desk/composer/media/' + uuid + '.webp';
  const resource = '/api/apps/desk/local-chat/media/resource:' + uuid;
  const voice = '/api/apps/desk/composer/media/narration%3A' + uuid;
  for (const path of [drawing, upload, resource, audio]) {
    assert.equal(retainedPreview(path, 'image'), path);
    assert.equal(imageUrl(path), path);
  }
  for (const path of [resource, audio, voice]) assert.equal(retainedPreview(path, 'record'), path);
  assert.equal(retainedPreview(drawing, 'record'), undefined);
  assert.equal(retainedPreview(upload, 'record'), undefined);
  assert.equal(imageUrl(voice), undefined);
  for (const path of [
    '/api/secrets', '/api/chat/media/token', 'https://media.invalid/private', '//media.invalid/path',
    audio + '?token=private', upload + '#private', resource + '/other', audio.replace('player', '..'),
    audio.replace('clips', '%2e%2e'), drawing.replace(uuid, 'abc'), voice.replace('%3A', '%2f'),
  ]) assert.equal(retainedPreview(path), undefined, path);
});

test('App feed uses declared operation names, scoped captions and localizable recorded labels even after removal', t => {
  mount(t);
  for (const language of ['en', 'zh']) {
    setLang(language);
    const title = language === 'en' ? 'Like post · Forum' : '点赞动态 · 论坛';
    const instanceMeta = [instance];
    const [call] = feed([tool], { instanceMeta });
    assert.equal(call.title, title);
    assert.equal(call.text, '');
    const [retained] = feed([action]);
    assert.equal(retained.title, title);
    assert.equal(retained.text, 'Sunset');
    assert.equal(retained.facts[0].value, 'Mira');
    assert.equal(retained.media[0].text, 'Poster');
    assert.equal(retained.state, 'unknown');
    const replacement = { ...instance, appId: 'different', management: {
      ...instance.management, operations: { '_like-post': { en: 'Wrong action', zh: '另一操作' } },
    } };
    assert.equal(feed([action], { instanceMeta: [replacement] })[0].title, title);
    const custom = { ...action, activity: { title: { en: 'Unlike post', zh: '取消点赞' } } };
    assert.equal(feed([custom], { instanceMeta })[0].title, language === 'en' ? 'Unlike post · Forum' : '取消点赞 · 论坛');
    const [unprojected] = feed([{ ...action, activity: undefined }]);
    assert.equal(unprojected.text, '');
    assert.equal(unprojected.message, undefined);
  }
});

test('only explicit links fold calls and independent receipts, differing runs and wrapper failures stay visible', () => {
  assert.equal(feed([action, tool]).length, 1);
  assert.equal(feed([action, tool])[0].tool, tool);
  assert.equal(feed([action, { ...action, id: 'a:2' }, tool]).length, 2);
  assert.equal(feed([{ ...action, toolCallId: undefined }, tool]).length, 2);
  assert.equal(feed([action, { ...tool, id: 'tool:call2' }]).length, 2);
  assert.equal(feed([action, { ...tool, runId: 'other' }]).length, 2);
  assert.equal(feed([{ ...action, state: 'success' }, { ...tool, state: 'error' }]).length, 2);
  const message = { direction: 'outgoing', parts: [{ kind: 'text', text: 'Hello' }] };
  const [chat] = feed([tool, { ...action, state: 'failed', message }], { filter: 'messages' });
  assert.equal(chat.tool, tool);
  assert.equal(chat.action, 'Like post · Forum');
  assert.equal(chat.text, 'Hello');
  assert.equal(chat.stateLabel, 'Not sent');
});

test('live diagnostics and offline history share the same presentation and keep tool payloads behind details', async t => {
  const { root, window } = mount(t);
  const overview = { config: { valid: true, hash: 'hash' }, daemon: { running: false, changed: [] }, activity: {}, instanceMeta: [instance] };
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    requests.push(path);
    return Response.json({ items: [], actions: path.endsWith('actions=1') ? [action] : [] });
  });
  const show = async (connected: boolean) => {
    const live = { connected, items: connected ? [tool, action] : [] };
    await act(() => { render(html`<${Overview} live=${live} overview=${overview} subtab="logs" />`, root); });
    await act(() => setImmediate());
    assert.equal(root.querySelectorAll('.feed-entry').length, 1);
    const row = root.querySelector('.feed-entry')!;
    assert.match(row.textContent!, /Like post · Forum.*Outcome unconfirmed.*Sunset.*Poster.*Mira/s);
    assert.doesNotMatch(row.textContent!, /private|native result|receipt\b/);
    assert.equal(row.querySelector('img'), null);
    assert.equal(row.querySelectorAll('audio').length, 1);
    assert.equal(row.querySelector('audio')!.getAttribute('src'), audio);
    assert.equal(row.querySelector('audio')!.getAttribute('preload'), 'none');
  };
  await show(false);
  assert.match(root.textContent!, /Recorded actions/);
  await show(true);
  assert.doesNotMatch(root.textContent!, /Recorded actions/);
  assert.deepEqual(requests, ['/api/events/recent?limit=12&actions=1', '/api/events/recent?limit=12']);
  const details = root.querySelector<HTMLDetailsElement>('.feed-entry details')!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new window.Event('toggle'));
    await setImmediate();
  });
  assert.match(details.textContent!, /call1.*receipt.*Tool call.*private query.*native result/s);
});

test('the terminal shows the retained action summary and outcome without exposing the raw request', () => {
  const model = new DisplayModel();
  model.items.set(action.id, action as DisplayItem);
  const displayed = new Timeline(model).render(100).map(plainText).join('\n');
  assert.match(displayed, /Like post · Forum.*Unknown.*Mira.*Sunset/s);
  assert.doesNotMatch(displayed, /private title|private message/);
  model.filter = 'sunset';
  assert.equal(model.visible().length, 1);
});

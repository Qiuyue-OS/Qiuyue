import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { getLang, html, setLang } from '../src/webui/public/lib.js';
import { LifeChat } from '../src/webui/public/life/chat.js';
import { lifeRoute } from '../src/webui/public/life/client.js';

const photo = {
  id: 'private:/#1', at: new Date(2025, 4, 3, 15, 2).getTime(), from: 'me', text: 'From the park',
  media: [{ kind: 'image', url: '/park' }, { kind: 'image', url: '/benches' }],
};
const drawing = {
  id: 'art["2"]', at: new Date(2025, 4, 4, 8, 46).getTime(), from: 'resident', text: 'Spring',
  media: [{ kind: 'drawing', url: '/sketch' }],
};
const voice = {
  id: 'voice', at: drawing.at + 60_000, from: 'resident', text: 'Listen',
  media: [{ kind: 'voice', url: '/sound' }],
};
const story = { id: drawing.id, title: 'Blossoms', entries: [{ ...photo, media: [photo.media[1]] }, drawing] };
const messages = [photo, drawing, voice];
type Draft = { text: string; files: File[] };

function mount(t: TestContext, onSend: (draft: Draft) => Promise<void> = async () => assert.fail('Unexpected send')) {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const language = getLang();
  Object.assign(globalThis, { document });
  const opened: string[] = [];
  const scrolled: Element[] = [];
  const prototype = window.HTMLElement.prototype;
  const scroll = Object.getOwnPropertyDescriptor(prototype, 'scrollIntoView');
  prototype.scrollIntoView = function () { scrolled.push(this); };
  t.after(() => {
    render(null, root);
    setLang(language);
    if (scroll) Object.defineProperty(prototype, 'scrollIntoView', scroll);
    else Reflect.deleteProperty(prototype, 'scrollIntoView');
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const props = { name: '柳', messages, stories: [story], canSend: true, avatarUrl: '/avatar',
    onSend, openStory: (id: string) => opened.push(id) };
  const show = (overrides = {}) => act(() => { render(html`<${LifeChat} ...${props} ...${overrides} />`, root); });
  const field = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
  const click = (selector: string) => act(() => { field(selector).click(); });
  const enter = (value: string) => act(() => {
    field('textarea').value = value;
    field('textarea').dispatchEvent(new window.Event('input'));
  });
  const attach = (...files: File[]) => act(() => {
    const input = field('input[type=file]');
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new window.Event('change'));
  });
  const key = (options = {}) => field('textarea').dispatchEvent(Object.assign(
    new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter', ...options }));
  const submit = () => field('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  return { root, window, opened, scrolled, show, field, click, enter, attach, key, submit };
}

test('Life chat announces one quiet line for the latest outgoing message and clears it on silence', async t => {
  const { show, field, window } = mount(t);
  setLang('zh');
  const sent = { messages: [photo] };
  await show({ ...sent, phase: 'idle' });
  const line = field('.life-chat-log [aria-live="polite"]');
  assert.ok(line);
  assert.equal(line.getAttribute('aria-atomic'), 'true');
  assert.equal(line.closest('[role=log]'), null, 'the message log must not announce the same update');
  assert.equal(line.textContent, '');
  const log = field('.life-chat-log');
  Object.defineProperties(log, { clientHeight: { value: 400 }, scrollHeight: { value: 1200 } });
  log.scrollTop = 75;
  log.dispatchEvent(new window.Event('scroll'));
  for (const [phase, activity, label] of [
    ['thinking', undefined, '正在想…'], ['acting', undefined, '正在忙…'],
    ['acting', 'reading', '正在阅读…'], ['acting', 'searching', '正在查资料…'],
    ['idle', 'drawing', '正在画画…'], ['unavailable', 'drawing', '暂时无法回应，消息已保存，稍后会继续处理'],
    ['thinking', undefined, '正在想…'], ['idle', undefined, ''], ['reviewing', undefined, ''],
    ['offline', undefined, ''], ['resting', undefined, ''], ['paused', undefined, ''],
  ]) {
    await show({ ...sent, phase, activity });
    assert.equal(line.textContent, label);
    const text = line.firstChild;
    if (!label) assert.equal(text, null, 'leave the live region empty after silence');
    await show({ ...structuredClone(sent), phase, activity });
    assert.equal(line.firstChild, text, 'polling should preserve the text node');
    assert.equal(log.scrollTop, 75, 'do not jump away from earlier messages');
  }
  await show({ messages: [], phase: 'unavailable' });
  assert.equal(line.textContent, '');
  await show({ messages, phase: 'thinking' });
  assert.equal(line.textContent, '');
  setLang('en');
  await show({ ...sent, phase: 'thinking' });
  assert.equal(line.textContent, 'Thinking…');
  await show({ ...sent, phase: 'unavailable' });
  assert.match(line.textContent!, /message.*saved/i);
});

test('the private thread uses the supplied order, dates, avatar, voice and exact drawing provenance', async t => {
  const { root, field, click, show, opened, window } = mount(t);
  setLang('zh');
  await show();
  assert.equal(field('h2').textContent, '你和柳');
  assert.equal(field('figure'), null);
  assert.equal(field('.life-chat-avatar img').getAttribute('src'), '/avatar');
  assert.deepEqual([...root.querySelectorAll('.life-chat-bubble')].map(el => el.textContent), messages.map(msg => msg.text));
  assert.match(field('time').textContent!, /15:02/);
  assert.equal(field('audio').getAttribute('preload'), 'none');
  assert.equal(field('audio').getAttribute('src'), '/sound');
  await click('.life-chat-thumb:has([src="/sketch"])');
  assert.equal(field('figure strong').textContent, story.title);
  assert.equal(field('figure a[download]').getAttribute('href'), '/sketch');
  assert.equal(field('.life-chat-source img').getAttribute('src'), '/benches');
  assert.equal(field('.life-chat-quoted'), null, 'the other photo must stay accessible');
  await click('.life-chat-conversation > .life-chat-story');
  assert.deepEqual(opened, [drawing.id]);
  await click('[aria-label="放大图片"]');
  assert.ok(field('[aria-label="显示聊天"]'));
  await click('[aria-label="关闭图片"]');
  assert.equal(field('figure'), null);
  await click('.life-chat-thumb:has([src="/park"])');
  assert.equal(field('figure img').getAttribute('src'), '/park');
  assert.equal(field('.life-chat-source'), null);
  await act(() => { field('figure img').dispatchEvent(new window.Event('error')); });
  assert.match(field('figure').textContent!, /图片暂时无法查看/);
});

test('an adjacent single-photo source opens its original and never replaces an unrelated message', async t => {
  const { show, field, click } = mount(t);
  const single = { ...photo, media: [photo.media[1]] };
  await show({ focusId: drawing.id, messages: [single, drawing] });
  assert.ok(field('.life-chat-quoted'));
  await click('.life-chat-source');
  assert.equal(field('figure img').getAttribute('src'), '/benches');
  assert.equal(field('.life-chat-quoted'), null);
  await show({ focusId: photo.id, messages: [single, drawing] });
  await show({ focusId: drawing.id, messages: [single, drawing], stories: [{ ...story, entries: [drawing] }] });
  assert.equal(field('.life-chat-quoted'), null);
  assert.equal(field('.life-chat-source'), null);
});

test('only chat routes accept an extra encoded story ID and malformed IDs drop the whole focus', () => {
  const path = '#/chat/' + encodeURIComponent(photo.id);
  assert.deepEqual(lifeRoute(path), { tab: 'chat', id: photo.id });
  assert.deepEqual(lifeRoute(path + '/art%2F%23%3F'), { tab: 'chat', id: photo.id, storyId: 'art/#?' });
  assert.deepEqual(lifeRoute(path + '/bad%'), { tab: 'chat' });
  assert.deepEqual(lifeRoute('#/stories/a/b'), { tab: 'now' });
  assert.deepEqual(lifeRoute('#/chat/a/b/c'), { tab: 'now' });
});

test('a story selects its own photo in both recent and retained messages with the same ID', async t => {
  const { field, show, click } = mount(t);
  const other = { ...drawing, id: 'another', media: [{ kind: 'drawing', url: '/other' }] };
  const first = { id: other.id, title: 'Park', entries: [{ ...photo, media: [photo.media[0]] }, other] };
  const target = { focusId: photo.id, focusStoryId: story.id, stories: [first, story] };
  await show(target);
  assert.equal(field('figure img').getAttribute('src'), '/benches');
  assert.equal(field('.life-chat-thumb[aria-pressed=true] img').getAttribute('src'), '/benches');
  assert.ok(field('.life-chat-thumb img[src="/park"]'));
  await click('[aria-label="Close image"]');
  await show(structuredClone(target));
  assert.equal(field('figure'), null);
  await show({ ...target, focusStoryId: first.id });
  assert.equal(field('figure img').getAttribute('src'), '/park');
  await show({ ...target, messages: [voice] });
  assert.equal(field('figure img').getAttribute('src'), '/benches');
  assert.equal(field('img[src="/park"]'), null);
  await show({ ...target, messages: [voice], stories: [first] });
  assert.equal(field('figure'), null);
  assert.equal(field('.life-chat-break'), null);
  assert.match(field('[role=status]').textContent!, /unavailable/);
  await show({ focusId: photo.id, messages: [voice], stories: [first, story] });
  assert.equal(field('figure'), null, 'an ambiguous old link cannot pick either story');
});

test('a missing story reference or revoked attachment never falls back to another recent photo', async t => {
  const { field, show } = mount(t);
  const target = { focusId: photo.id, focusStoryId: story.id };
  await show(target);
  assert.equal(field('figure img').getAttribute('src'), '/benches');
  await show({ ...target, messages: [{ ...photo, media: [photo.media[0]] }] });
  assert.equal(field('figure'), null);
  assert.match(field('[role=status]').textContent!, /unavailable/);
  await show({ ...target, stories: [{ ...story, entries: [drawing] }] });
  assert.equal(field('figure'), null);
  assert.match(field('[role=status]').textContent!, /unavailable/);
  await show({ focusId: photo.id });
  assert.equal(field('figure img').getAttribute('src'), '/park');
});

test('a retained story can open its exact older source without copying unrelated attachments or keeping forgotten data', async t => {
  const { show, field, scrolled } = mount(t);
  await show({ focusId: photo.id, messages: [voice], stories: [story] });
  assert.match(scrolled.at(-1)!.textContent!, /From the park/);
  assert.equal(field('figure img').getAttribute('src'), '/benches');
  assert.equal(field('img[src="/park"]'), null);
  assert.ok(field('.life-chat-break'));
  await show({ focusId: photo.id, messages: [voice], stories: [] });
  assert.equal(field('img[src="/benches"]'), null);
  assert.equal(field('.life-chat-break'), null);
});

test('focus changes while mounted scroll to the exact message and never keep removed sources or artwork', async t => {
  const { show, scrolled, field, click } = mount(t);
  await show({ focusId: drawing.id });
  assert.match(scrolled.at(-1)!.textContent!, /Spring/);
  assert.equal(field('figure img').getAttribute('src'), '/sketch');
  await show({ focusId: drawing.id, stories: [{ ...story, entries: [drawing] }] });
  assert.equal(field('.life-chat-source'), null);
  await click('[aria-label="Close image"]');
  await show({ focusId: drawing.id, messages: structuredClone(messages) });
  assert.equal(field('figure'), null, 'a refresh must not reopen a closed picture');
  await show({ focusId: voice.id });
  assert.match(scrolled.at(-1)!.textContent!, /Listen/);
  assert.equal(field('figure'), null);
  await show({ focusId: photo.id });
  assert.equal(field('figure img').getAttribute('src'), '/park');
  await show({ focusId: photo.id, stories: [], messages: [voice] });
  assert.equal(field('img[src="/park"]'), null);
  assert.match(field('[role=status]').textContent!, /unavailable/);
  await show({ focusId: photo.id });
  assert.match(scrolled.at(-1)!.textContent!, /From the park/);
});

test('a welcome suggestion only fills an empty draft and a failed send keeps the introduction', async t => {
  const sent: Draft[] = [];
  const { field, show, click, enter, submit } = mount(t, async draft => {
    sent.push(draft);
    throw new Error('Unconfirmed');
  });
  const welcome = { timeOfDay: 'morning', phase: 'idle', name: 'River', tagline: '<img onerror=run()>', firstEncounter: true };
  await show({ welcome, messages: [] });
  assert.equal(field('.life-welcome p').textContent, welcome.tagline);
  assert.equal(field('[role=log] .life-welcome, .life-welcome p img, .life-chat-bubble, .life-chat-message, .life-chat-empty'), null);
  await click('.life-welcome button');
  assert.equal(field('textarea').value, 'Hi River, nice to meet you!');
  assert.deepEqual(sent, []);
  await enter('My own greeting');
  assert.ok(field('.life-welcome button').disabled);
  await act(async () => { submit(); await setImmediate(); });
  assert.deepEqual(sent, [{ text: 'My own greeting', files: [] }]);
  assert.ok(field('.life-welcome'));
  await show({ welcome: undefined, messages: [photo] });
  assert.equal(field('.life-welcome'), null);
  assert.equal(field('textarea').value, 'My own greeting');
});

test('offline drafts survive navigation, composition and a pending send without a second submission', async t => {
  const attempts: Draft[] = [];
  let finish!: () => void;
  const { root, show, field, enter, attach, submit, key } = mount(t, async draft => {
    attempts.push(draft);
    await new Promise<void>(resolve => { finish = resolve; });
  });
  await show({ canSend: false, notice: 'Offline', messages: [], stories: [] });
  assert.match(root.textContent!, /No messages yet.*Offline/s);
  await enter('  Hello  ');
  const file = new File(['image'], 'park.jpg', { type: 'image/jpeg' });
  await attach(file);
  await act(() => { submit(); });
  assert.equal(attempts.length, 0);
  root.hidden = true;
  await show({ focusId: drawing.id, notice: 'Paused' });
  root.hidden = false;
  assert.equal(field('textarea').value, '  Hello  ');
  assert.equal(field('[role=status]').textContent, 'Paused');
  await act(() => { key({ isComposing: true }); key({ keyCode: 229 }); key({ shiftKey: true }); key({ repeat: true }); });
  assert.equal(attempts.length, 0);
  await act(() => { key(); submit(); });
  assert.deepEqual(attempts, [{ text: 'Hello', files: [file] }]);
  assert.equal(field('button[type=submit]').disabled, true);
  await act(async () => { submit(); finish(); await setImmediate(); });
  assert.equal(attempts.length, 1);
  assert.equal(field('textarea').value, '');
  assert.equal(field('[aria-label="Remove park.jpg"]'), null);
});

test('attachment limits apply across picks and an unconfirmed image-only send retains the draft', async t => {
  const attempts: Draft[] = [];
  const { show, field, click, attach, submit } = mount(t, async draft => {
    attempts.push(draft);
    throw new Error('Delivery unconfirmed. Check the conversation.');
  });
  await show();
  const files = ['png', 'jpeg', 'webp', 'gif'].map(ext => new File(['data'], 'a.' + ext, { type: 'image/' + ext }));
  await attach(new File(['text'], 'x.png', { type: 'text/plain' }));
  assert.match(field('[role=alert]').textContent!, /PNG/);
  await attach(new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'x.png', { type: 'image/png' }));
  assert.match(field('[role=alert]').textContent!, /5 MB/);
  assert.equal(field('button[type=submit]').disabled, true);
  await attach(...files);
  await attach(files[0]!);
  assert.match(field('[role=alert]').textContent!, /four/);
  await click('[aria-label="Remove a.png"]');
  await act(() => { submit(); });
  await show({ messages: structuredClone(messages) });
  assert.match(field('[role=alert]').textContent!, /Delivery unconfirmed/);
  assert.ok(field('[aria-label="Remove a.jpeg"]'));
  assert.deepEqual(attempts, [{ text: '', files: files.slice(1) }]);
});

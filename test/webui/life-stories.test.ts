import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { getLang, html, setLang } from '../../src/webui/public/lib.js';
import { LifeStories } from '../../src/webui/public/chat/stories.js';

const photo = {
  id: 'photo:1', at: new Date(2024, 11, 31, 23, 59).getTime(), from: 'me', text: '沿着小河走。',
  media: [{ kind: 'image', url: '/photo', title: '小河' }],
};
const sketch = {
  id: 'reply:2', at: new Date(2025, 0, 1, 0, 1).getTime(), from: 'resident', text: '先画座桥。',
  media: [{ kind: 'drawing', url: '/sketch' }],
};
const drawing = {
  id: 'reply:3/#', at: new Date(2025, 0, 3, 20).getTime(), from: 'resident', text: '桥上有灯了。',
  media: [{ kind: 'drawing', url: '/art', title: '河上的灯' }],
};
const story = { id: drawing.id, title: '过桥', entries: [photo, sketch, drawing] };

function mount(t: TestContext) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const language = getLang();
  Object.assign(globalThis, { document });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 0, 4).getTime() });
  t.after(() => {
    render(null, root);
    setLang(language);
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const opened: string[][] = [];
  const messages: string[][] = [];
  const openStory = (...ids: string[]) => opened.push(ids);
  const openChat = (...ids: string[]) => messages.push(ids);
  const show = (stories: unknown[], storyId?: string) => render(html`
    <${LifeStories} name="木槿" stories=${stories} storyId=${storyId} openStory=${openStory} openChat=${openChat} />
  `, root);
  const images = () => [...root.querySelectorAll('img')].map(img => img.getAttribute('src'));
  return { root, window, opened, messages, show, images };
}

test('the gallery opens stories in supplied order and uses the shared drawing for each cover', t => {
  const { root, show, images, opened, messages } = mount(t);
  show([story, { id: sketch.id, title: '桥', entries: [photo, sketch] }]);
  assert.deepEqual(images(), ['/art', '/sketch']);
  assert.doesNotMatch(root.textContent!, /沿着小河走|先画座桥/);
  const prints = root.querySelectorAll<HTMLButtonElement>('li button');
  assert.match(prints[0]!.textContent!, /Jan 3.*木槿.*过桥/s);
  prints[0]!.click();
  prints[1]!.click();
  assert.deepEqual(opened, [[drawing.id], [sketch.id]]);
  assert.deepEqual(messages, []);
});

test('each moment leads to its own message, with local dates across New Year and the configured name', t => {
  const { root, show, images, opened, messages } = mount(t);
  setLang('zh');
  show([story], story.id);
  assert.equal(root.querySelector('h1')!.textContent, story.title);
  assert.deepEqual(images(), ['/photo', '/sketch', '/art']);
  const prints = root.querySelectorAll<HTMLButtonElement>('li button');
  assert.match(prints[0]!.textContent!, /2024 年 12 月 31 日.*你.*沿着小河走/s);
  assert.match(prints[1]!.textContent!, /1 月 1 日.*木槿.*先画座桥/s);
  assert.match(prints[2]!.textContent!, /1 月 3 日.*木槿.*桥上有灯了/s);
  assert.doesNotMatch(root.textContent!, /仅你们可见/);
  for (const button of prints) button.click();
  root.querySelector<HTMLButtonElement>('.story-chat')!.click();
  assert.deepEqual(messages, [[photo.id, story.id], [sketch.id, story.id], [drawing.id, story.id], [drawing.id, story.id]]);
  root.querySelector<HTMLButtonElement>('.story-back')!.click();
  assert.deepEqual(opened, [[]]);
});

test('a single drawing stands alone and unavailable images retain their message link', async t => {
  const { root, window, show, images, messages } = mount(t);
  const single = { ...story, entries: [drawing] };
  show([single], story.id);
  assert.equal(root.querySelectorAll('li').length, 1);
  assert.deepEqual(images(), ['/art']);
  await act(() => { root.querySelector('img')!.dispatchEvent(new window.Event('error')); });
  assert.deepEqual(images(), []);
  assert.match(root.textContent!, /Image unavailable/);
  root.querySelector<HTMLButtonElement>('li button')!.click();
  assert.deepEqual(messages, [[drawing.id, story.id]]);
  show([{ ...story, entries: [{ ...drawing, media: [{ kind: 'drawing', url: '' }] }] }], story.id);
  assert.deepEqual(images(), []);
  show([{ ...story, entries: [{ ...drawing, media: [{ kind: 'drawing', url: '/replacement' }] }] }], story.id);
  assert.deepEqual(images(), ['/replacement']);
});

test('a reply to text and several pictures keep their original message boundaries', t => {
  const { root, show, images, messages } = mount(t);
  const request = { ...photo, id: 'text', media: [], text: 'Where did we stop?' };
  const pictures = { ...photo, media: [...photo.media, { kind: 'image', url: '/other-photo' }] };
  show([{ ...story, title: '', entries: [request, pictures, sketch, drawing] }], story.id);
  assert.equal(root.querySelector('h1')!.textContent, 'Untitled');
  assert.deepEqual(images(), ['/photo', '/other-photo', '/sketch', '/art']);
  const prints = root.querySelectorAll<HTMLButtonElement>('li button');
  assert.equal(prints.length, 4);
  assert.ok(prints[0]!.textContent!.includes(request.text));
  assert.equal(prints[1]!.querySelectorAll('img').length, 2);
  prints[0]!.click();
  prints[1]!.click();
  assert.deepEqual(messages, [[request.id, story.id], [photo.id, story.id]]);
});

test('an empty gallery or a missing shared message cannot expose an earlier source as a story', t => {
  const { root, show, images, opened } = mount(t);
  show([story], story.id);
  show([{ ...story, entries: [photo] }], story.id);
  assert.match(root.textContent!, /Story unavailable/);
  assert.doesNotMatch(root.textContent!, /过桥|沿着小河走|桥上有灯了|Back to chat/);
  assert.deepEqual(images(), []);
  root.querySelector('button')!.click();
  assert.deepEqual(opened, [[]]);
  show([], story.id);
  assert.equal(root.querySelectorAll('button').length, 1);
  show([]);
  assert.match(root.textContent!, /Drawings 木槿 shares/);
  assert.equal(root.querySelector('button'), null);
});

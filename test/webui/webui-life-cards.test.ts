import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { api, html } from '../../src/webui/public/lib.js';
import { Away } from '../../src/webui/public/life/cards.js';
import { useLifeDialog } from '../../src/webui/public/chat/dialog.js';
import { lines, renderPaper, thumbnail } from '../../src/webui/public/life/paper.js';
import { savePersona } from '../../src/webui/public/persona-portrait.js';

const art = '/api/gallery/drawing%3A2c2d38cc-12b6-4ad6-87f5-92ebdbc67ed8/image?thumbnail=only';

test('the summary only shows supplied highlights and an explicit downtime note', async t => {
  const { document } = parseHTML('<main></main>');
  const root = document.querySelector('main')!;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.assign(globalThis, { document });
  t.after(() => {
    render(null, root);
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const highlights = [
    { kind: 'drawing', title: '', url: art }, { kind: 'pursuit', title: 'Study', status: 'active' },
    { kind: 'pursuit', title: 'Painting', status: 'done' }, { kind: 'reflection', title: 'Light' },
    { kind: 'diary', title: 'Evening' }, { kind: 'reading', title: 'The sea' }, { kind: 'reading', title: 'Seventh' },
  ].map((item, id) => ({ ...item, id: String(id), at: id }));
  const show = (options = {}, folded = false) => act(() => {
    const summary = { highlights, hasHighlights: true, downtimeNote: null, ...options };
    render(html`<${Away} summary=${summary} folded=${folded} />`, root);
  });
  await show();
  assert.equal(root.querySelectorAll('[data-kind]').length, 6);
  assert.equal(root.querySelector('img')!.getAttribute('src'), art);
  assert.match(root.textContent!, /Untitled drawing.*In progress.*Completed/);
  assert.doesNotMatch(root.textContent!, /Seventh|paused|offline/);
  await show({ downtimeNote: { pausedOrOffline: true, offlineApproxMs: 400_000 } });
  assert.match(root.textContent!, /paused or offline/);
  await show({}, true);
  assert.ok(root.querySelector('button[aria-expanded=false]'));
  assert.equal(root.querySelector('.life-highlights'), null);
  await show({ hasHighlights: false });
  assert.equal(root.querySelector('aside'), null);
});

test('a Life dialog releases its modal lock while the reconnect screen is visible', async t => {
  const { document, window } = parseHTML('<html><body><div id="private-chat"><div data-private-view></div></div></body></html>');
  const view = document.querySelector<HTMLElement>('[data-private-view]')!;
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, { document, MutationObserver: window.MutationObserver });
  t.after(() => {
    render(null, view);
    for (const key of ['document', 'MutationObserver']) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  function Panel() {
    const panel: { current?: HTMLDialogElement | null } = useLifeDialog();
    const bind = (node: HTMLDialogElement | null) => {
      if (!node) return;
      panel.current = node;
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; };
    };
    return html`<dialog ref=${bind}></dialog>`;
  }
  await act(() => { render(html`<${Panel} />`, view); });
  const dialog = view.querySelector('dialog')!;
  assert.equal(dialog.open, true);
  view.hidden = true;
  await Promise.resolve();
  assert.equal(dialog.open, false);
  view.hidden = false;
  await Promise.resolve();
  assert.equal(dialog.open, true);
});

test('paper text wraps English, CJK, explicit breaks and long tokens within the measured width', () => {
  const ctx = { measureText: (text: string) => ({ width: [...text].length }) };
  assert.deepEqual(lines(ctx, 'Rain falls\n细雨落在花瓣上', 6, 6), ['Rain', 'falls', '细雨落在花瓣', '上']);
  assert.deepEqual(lines(ctx, 'abcdefghijk', 4, 2), ['abcd', 'efg…']);
});

test('share PNG renders raw markup as text and ignores missing or non-gallery images', async t => {
  const calls: [string, RequestInit][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    calls.push([url, opts]);
    return new Response(null, { status: 404 });
  });
  for (const url of ['//external.invalid' + art, 'data:image/png;base64,AAAA', art.split('?')[0], art + '&token=x']) {
    assert.equal(thumbnail(url), null);
  }
  const text: string[] = [];
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({
      canvas,
      measureText: (line: string) => ({ width: line.length * 8 }),
      fillText: (line: string) => text.push(line),
      createLinearGradient: () => ({ addColorStop() {} }),
      fillRect() {}, beginPath() {}, moveTo() {}, bezierCurveTo() {}, quadraticCurveTo() {}, stroke() {},
      save() {}, translate() {}, rotate() {}, ellipse() {}, fill() {}, arc() {}, restore() {},
    }),
    toBlob: (done: (blob: Blob) => void, type: string) => done(new Blob(['fixture'], { type })),
  };
  const name = '<script>name</script>', body = '<img onerror=run()>', title = 'After rain';
  for (const card of [
    { kind: 'diary', name, body, title, date: '2026-01-07', drawingUrl: art },
    { kind: 'week', name, startDate: '2026-01-01', endDate: '2026-01-07', themes: [title],
      diaryCount: 1, drawingCount: 0, featuredDiaries: [{ date: '2026-01-07', title, excerpt: body }], drawingUrls: [] },
  ]) {
    text.length = 0;
    const png = await renderPaper(canvas, card, new AbortController().signal) as Blob;
    assert.equal(png.type, 'image/png');
    assert.ok(canvas.width >= 1200 && canvas.height > 0);
    for (const field of [name, title, body, '2026-01-07']) assert.ok(text.includes(field));
  }
  assert.deepEqual(calls.map(([url]) => url), [art]);
  assert.equal(calls[0]![1].credentials, 'same-origin');
  assert.equal(calls[0]![1].redirect, 'error');
});

test('portrait updates distinguish keep, clear and replace, and report stale or oversized drafts', async t => {
  const writes: unknown[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_url: string, opts: RequestInit) => {
    writes.push(JSON.parse(String(opts.body)));
    return Response.json(status === 200 ? { hash: 'saved' } : { error: 'technical detail' }, { status });
  });
  const draft = { text: 'River', hash: 'prior' };
  const png = 'data:image/png;base64,AAAA';
  for (const portrait of [undefined, null, png]) await savePersona(draft.text, draft.hash, portrait);
  assert.deepEqual(writes, [draft, { ...draft, avatarDataUrl: null }, { ...draft, avatarDataUrl: png }]);
  status = 409;
  await assert.rejects(savePersona(draft.text, draft.hash, png), { status, message: /Reload/ });
  status = 413;
  await assert.rejects(savePersona(draft.text, draft.hash, png), { status, message: /too large/ });
});

test('adoption downloads preserve binary responses and JSON error status', async t => {
  const path = '/api/persona/export-card-png';
  const body = { hash: 'original' };
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_url: string, opts: RequestInit) => {
    assert.deepEqual(JSON.parse(String(opts.body)), body);
    return status === 200 ? new Response('png', { headers: { 'Content-Type': 'image/png' } })
      : Response.json({ error: 'Refused' }, { status });
  });
  const options = { method: 'POST', body, asBlob: true };
  const download = () => api(path, options);
  assert.equal((await download()).type, 'image/png');
  for (status of [400, 409]) await assert.rejects(download(), { status, message: 'Refused' });
});

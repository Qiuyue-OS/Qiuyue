import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { api, html, setLang } from '../src/webui/public/lib.js';
import { actionLabel } from '../src/webui/public/action-labels.js';
import { distinctNames, presentItem } from '../src/webui/public/feed-model.js';
import { computeOverallReplyStatus } from '../src/webui/public/reply-status.js';
import { affectedRows, ForgetMemoryModal, MemoryDetailModal, scopeLabel, sourceKindLabel, useForgetDialog } from '../src/webui/public/memory-modals.js';

function mount(t: TestContext) {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const root = document.querySelector('main')!;
  const globals = { window, document, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    render(null, root);
    setLang('en');
    for (const key of [...Object.keys(globals), 'navigator']) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const toggle = () => act(async () => {
    const details = document.querySelector<HTMLDetailsElement>('.tech-details')!;
    details.open = !details.open;
    details.dispatchEvent(new window.Event('toggle'));
    await setImmediate();
  });
  // linkedom calls ancestor handlers with the original target as "this".
  const fire = (element: Element, type: string, init = {}) =>
    element.dispatchEvent(Object.assign(new window.Event(type, { cancelable: true }), init));
  const click = (element: Element) => fire(element, 'click');
  return { root, body: document.body, toggle, click, fire };
}

test('all frequent official tools match the right instance, with identical neutral text in status and feed', t => {
  mount(t);
  const apps = ['local-chat', 'telegram', 'discord', 'qq-bot', 'bilibili', 'rss', 'music', 'youtube', 'xiaohongshu', 'voice-tts', 'mcp-bridge'];
  const instanceMeta = apps.map((appId, i) => ({ appId, instanceId: 'alias_' + i }));
  const feed = presentItem as (item: unknown, options: unknown) => any;
  const status = computeOverallReplyStatus as (input: unknown) => { detail: string };
  for (const lang of ['en', 'zh']) {
    setLang(lang);
    for (const { appId, instanceId } of instanceMeta) {
      const catalog = JSON.parse(readFileSync(new URL('../packages/' + appId + '/catalog.json', import.meta.url), 'utf8'));
      for (const op of catalog.frequent) {
        const name = instanceId + '__' + op;
        const label = actionLabel(name, instanceMeta);
        assert.notEqual(label, name);
        assert.doesNotMatch(label, /\bSent\b|已发送/);
        assert.equal(feed({ type: 'tool', title: name, state: 'running' }, { instanceMeta }).title, label);
        assert.ok(status({ overview: { instanceMeta }, live: { connected: true, status: { busy: { stage: 'tool', tool: name } } } }).detail.includes(label));
      }
    }
    assert.equal(actionLabel('alias_0__send_message', instanceMeta), lang === 'en' ? 'Send message' : '发送消息');
    assert.notEqual(actionLabel('alias_4__read', instanceMeta), actionLabel('alias_5__read', instanceMeta));
    for (const name of ['send', 'alias_0__read', 'alias_1__send_message', 'alias_0__x__send_message', 'obsolete__sendMessage',
      'alias_2__constructor', 'alias_3__createMessage', 'mcp_main__call_tool', 'custom__' + 'long'.repeat(60)]) {
      const fallback = lang === 'en' ? 'App action' : '应用操作';
      assert.equal(actionLabel(name, instanceMeta), fallback);
      assert.ok(status({ overview: { instanceMeta }, live: { connected: true, status: { busy: { stage: 'tool', tool: name } } } }).detail.includes(fallback));
      const view = feed({ type: 'action', actionKind: name, text: '{"text":"private"}' }, { instanceMeta });
      assert.equal(view.title, fallback);
      assert.equal(view.message, undefined);
      assert.doesNotMatch(view.text, /private/);
    }
    for (const name of ['find_tools', 'view_event_media', 'update_drawing', 'search_drawings', 'workspace_list', 'workspace_read', 'workspace_write', 'workspace_delete']) {
      assert.notEqual(actionLabel(name, []), name);
    }
    for (const kind of ['message', 'missing', 'operator_correction', 'notice:reaction', 'app:custom:read', 'memory_revision', 'experience', 'habit', 'practice', 'impression', 'understanding', 'note', 'fiction']) {
      assert.notEqual(sourceKindLabel(kind), kind);
    }
  }
});

test('provenance displays evidence, links only existing memories, copies single fields and drops delayed feedback on navigation', async t => {
  const { root, body, toggle, click } = mount(t);
  const actor = 'local:user:friend';
  const conversation = 'local:desk:group:reading';
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    seen.push(url);
    const id = decodeURIComponent(url.split('/').at(-1)!);
    return Response.json({
      memory: { id, kind: 'impression', content: 'Prose', title: id === 'm:first' ? 'First' : 'Second', subjects: [actor], conversations: [conversation] },
      subjectNames: { [actor]: 'Mira' }, conversationNames: { [conversation]: 'Reading club' },
      sources: id === 'm:first' ? [
        { id: 'e:source', kind: 'message', actorName: 'Mira', text: 'Private quote' },
        { id: 'm:second', kind: 'experience', fictional: true, text: 'Related memory' },
        { id: 'm:gone', kind: 'missing', text: '' },
      ] : [],
    });
  });
  const show = async (id: string) => {
    await act(() => { render(html`<${MemoryDetailModal} id=${id} onSelectMemory=${(target: string) => seen.push(target)} />`, root); });
    await act(() => setImmediate());
  };
  await show('m:first');
  assert.match(body.textContent!, /Mira.*Reading club.*Private quote.*Related memory.*unavailable/is);
  assert.doesNotMatch(body.textContent!, /m:first|e:source|m:second|m:gone|local:desk|local:user/);
  const links = body.querySelectorAll('button.link');
  assert.equal(links.length, 1);
  assert.equal(links[0]!.textContent, 'Related memory');
  assert.match(links[0]!.closest('.provenance-item')!.textContent!, /Experience.*Fictional/s);
  const copied: string[] = [];
  let done!: () => void;
  const delayed = new Promise<void>(resolve => { done = resolve; });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: {
    writeText: async (value: string) => { copied.push(value); if (copied.length > 1) await delayed; },
  } } });
  await toggle();
  const fields = body.querySelector('.tech-fields')!;
  assert.match(fields.textContent!, /m:first.*e:source.*m:second.*m:gone/s);
  assert.doesNotMatch(fields.textContent!, /Private quote|Prose/);
  assert.ok([...fields.querySelectorAll('button')].every(button => button.getAttribute('aria-label')?.startsWith('Copy ')));
  await act(async () => { click(fields.querySelector('button')!); await setImmediate(); });
  assert.deepEqual(copied, ['m:first']);
  assert.match(fields.textContent!, /Copied/);
  await toggle();
  await toggle();
  assert.doesNotMatch(body.textContent!, /Copied/);
  click(body.querySelector('.tech-field button')!);
  click(links[0]!);
  assert.equal(seen.at(-1), 'm:second');
  await show('m:second');
  done();
  await act(() => setImmediate());
  assert.deepEqual(seen, ['/api/memory/m%3Afirst', 'm:second', '/api/memory/m%3Asecond']);
  assert.doesNotMatch(body.textContent!, /Private quote|Copied|m:first/);
  assert.equal(body.querySelector('.tech-fields'), null);
  assert.equal(scopeLabel({ scope: 'person:' + actor, scopeName: 'Mira' }), 'Mira');
  const name = distinctNames([[actor, 'Mira'], ['local:user:2', 'Mira']]);
  assert.notEqual(name(actor, 'Mira'), name('local:user:2', 'Mira'));
});

test('forget preview shows exact IDs for ambiguous, missing, mismatched and legacy rows', async t => {
  const { root, body, toggle } = mount(t);
  const ids = ['m:first', 'm:second', 'w:unique', 'e:private', 'e:mismatch', 'future:1'];
  const affectedItems = [
    { id: ids[0], entityType: 'memory', kind: 'note', fictional: true, title: 'Same', at: 1000 },
    { id: ids[1], entityType: 'memory', kind: 'note', fictional: true, title: 'Same', at: 2000 },
    { id: ids[2], entityType: 'wake', kind: 'commitment', title: 'Unique' },
    { id: ids[3], entityType: 'event', kind: 'message', actorName: 'Mira' },
    { id: 'm:other', entityType: 'memory', title: 'Wrong' },
  ];
  const rows = affectedRows({ affectedIds: ids, affectedItems });
  assert.deepEqual(rows.map((row: any) => row.showId), [true, true, false, true, true, true]);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.body, '{}');
    return Response.json({ affectedIds: ids, message: 'use --yes', ...(!url.includes('legacy') && { affectedItems }) });
  });
  const show = async (id: string) => {
    await act(() => { render(html`<${ForgetMemoryModal} entry=${{ id, title: 'Preview' }} />`, root); });
    await act(() => setImmediate());
  };
  await show('m:first');
  assert.equal(body.querySelectorAll('.forget-list li').length, ids.length);
  assert.match(body.querySelector('.forget-list li')!.textContent!, /Diary note · Fictional/);
  assert.match(body.textContent!, /m:first.*m:second.*Unique.*e:private.*e:mismatch.*future:1/s);
  assert.doesNotMatch(body.textContent!, /--yes|w:unique|Wrong/);
  await toggle();
  assert.deepEqual([...body.querySelectorAll('.tech-field code')].map(code => code.textContent), ids);
  await show('m:legacy');
  assert.equal(body.querySelector<HTMLButtonElement>('.modal-foot .danger')!.disabled, true);
  assert.deepEqual([...body.querySelectorAll('.forget-list code')].map(code => code.textContent), ids);
  assert.doesNotMatch(body.textContent!, /--yes|Unique/);
});

const emptyDrawings = { active: [], archived: [], deleted: [], total: 0 };
const plainPlan = {
  affectedIds: ['m:root'], drawings: emptyDrawings, pendingDrawingTasks: [], hasDrawings: false, planVersion: 'opaque / root',
};
const changedPlan = {
  affectedIds: ['m:root', 'drawing:a', 'drawing:b', 'drawing:c', 'drawing:d'],
  drawings: { active: ['drawing:a'], archived: ['drawing:b'], deleted: ['drawing:c'], total: 3 },
  pendingDrawingTasks: ['drawing:a', 'drawing:d'], hasDrawings: true, planVersion: 'different + version',
};
const conflict = (preview?: unknown) => Response.json({ error: 'Changed', code: 'FORGET_PLAN_CHANGED', preview }, { status: 409 });

test('forget reviews the exact replacement plan in one dialog and acknowledges pending files without replay', async t => {
  const { root, body, toggle, click, fire } = mount(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: RequestInit[] = [];
  const done = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/memory/m%3Aroot/forget');
    requests.push(init);
    if (requests.length === 1) return Response.json(plainPlan);
    if (requests.length === 2) return conflict(changedPlan);
    return Response.json({ forgotten: changedPlan.affectedIds, fileCleanupPending: true });
  });
  await act(() => { render(html`<${ForgetMemoryModal} entry=${{ id: 'm:root', title: 'Private' }} onDone=${done} />`, root); });
  await act(() => setImmediate());
  const dialog = body.querySelector('[role=dialog]')!;
  const submit = () => body.querySelector<HTMLButtonElement>('.modal-foot .danger')!;
  const confirm = () => act(async () => { click(submit()); click(submit()); await setImmediate(); });
  assert.equal(submit().textContent, 'Forget all affected');
  assert.doesNotMatch(dialog.textContent!, /drawing/i);
  await toggle();
  await confirm();
  assert.equal(requests.length, 2);
  assert.deepEqual(JSON.parse(String(requests[1]?.body)), { yes: true, planVersion: plainPlan.planVersion, deleteDrawings: false });
  assert.deepEqual([...body.querySelectorAll('[role=dialog]')], [dialog]);
  assert.equal(dialog.querySelector('.tech-fields'), null);
  assert.match(dialog.textContent!, /The scope changed or permanent deletion needs confirmation. Review the updated list\./);
  assert.match(dialog.textContent!, /Also permanently delete the originals and thumbnails of these 3 drawings\./);
  assert.match(dialog.textContent!, /Also cancel 2 drawing tasks\./);
  assert.equal(submit().textContent, 'Review changes…');
  assert.equal(dialog.querySelectorAll('.forget-list li').length, changedPlan.affectedIds.length);
  await toggle();
  assert.deepEqual([...dialog.querySelectorAll('.tech-field code')].map(code => code.textContent),
    ['drawing:a', 'drawing:b', 'drawing:c', 'drawing:a', 'drawing:d', ...changedPlan.affectedIds]);
  assert.equal(done.mock.callCount(), 0);
  await act(() => { t.mock.timers.tick(800); });
  assert.equal(submit().textContent, 'Forget and permanently delete 3 drawings');
  fire(submit(), 'pointerdown');
  await confirm();
  assert.equal(requests.length, 3);
  assert.deepEqual(JSON.parse(String(requests[2]?.body)), { yes: true, planVersion: changedPlan.planVersion, deleteDrawings: true });
  assert.ok(requests.every(init => init.method === 'POST' && init.mode === 'same-origin' && init.redirect === 'error' && init.cache === 'no-store'));
  assert.ok(body.querySelector('[role=dialog]') === dialog);
  assert.match(dialog.textContent!, /Database cleared\. File cleanup pending\./);
  assert.doesNotMatch(dialog.textContent!, /Private|drawing:a|Forgot |Retry/);
  assert.equal(submit(), null);
  assert.equal(done.mock.callCount(), 1);
});

test('task-only review and missing conflict preview never authorize another submission', async t => {
  const { root, body, click } = mount(t);
  setLang('zh');
  let count = 0;
  const tasks = { ...plainPlan, affectedIds: ['m:root', 'drawing:t'], pendingDrawingTasks: ['drawing:t'], hasDrawings: true };
  t.mock.method(globalThis, 'fetch', async () => ++count === 1 ? Response.json(tasks) : conflict());
  await act(() => { render(html`<${ForgetMemoryModal} entry=${{ id: 'm:root', title: 'Private' }} />`, root); });
  await act(() => setImmediate());
  const submit = () => body.querySelector<HTMLButtonElement>('.modal-foot .danger')!;
  assert.equal(submit().textContent, '遗忘并取消 1 个绘图任务');
  assert.match(body.textContent!, /同时取消 1 个绘图任务.*清理未完成的图片文件/s);
  assert.doesNotMatch(body.textContent!, /永久删除这/);
  await act(async () => { click(submit()); await setImmediate(); });
  assert.equal(submit().disabled, true);
  assert.match(body.textContent!, /关闭.*重新打开.*核对/);
  assert.doesNotMatch(body.textContent!, /drawing:t|Private/);
  await act(async () => { click(submit()); await setImmediate(); });
  assert.equal(count, 2);
});

test('late confirmations cannot affect another entry or a closed forget dialog', async t => {
  const { root, body, click } = mount(t);
  const pending: { signal: AbortSignal; resolve: (r: Response) => void }[] = [];
  const done = t.mock.fn();
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    if (init.body === '{}') return Promise.resolve(Response.json({ ...plainPlan, planVersion: url }));
    assert.equal(JSON.parse(String(init.body)).planVersion, url);
    return new Promise<Response>(resolve => pending.push({ signal: init.signal!, resolve }));
  });
  const show = async (id: string) => {
    await act(() => { render(html`<${ForgetMemoryModal} entry=${{ id, title: id }} onClose=${() => render(null, root)} onDone=${done} />`, root); });
    await act(() => setImmediate());
    await act(() => { click(body.querySelector('.modal-foot .danger')!); });
  };
  await show('first');
  await show('next');
  assert.equal(pending[0]!.signal.aborted, true);
  await act(async () => { pending[0]!.resolve(conflict(changedPlan)); await setImmediate(); });
  assert.doesNotMatch(body.textContent!, /drawing:a/);
  await act(() => { click(body.querySelector('.card-head button')!); });
  assert.equal(pending[1]!.signal.aborted, true);
  await act(async () => { pending[1]!.resolve(Response.json({ forgotten: [], fileCleanupPending: true })); await setImmediate(); });
  assert.equal(body.querySelector('[role=dialog]'), null);
  assert.equal(done.mock.callCount(), 0);
});

test('only the forget endpoint exposes a changed plan and its server error on sensitive requests', async t => {
  t.mock.method(globalThis, 'fetch', async () => conflict(changedPlan));
  const options = { method: 'POST', sensitive: true };
  await assert.rejects(api('/api/memory/m%3Aroot/forget', options), {
    status: 409, message: 'HTTP 409', error: 'Changed', code: 'FORGET_PLAN_CHANGED', preview: changedPlan,
  });
  await assert.rejects(api('/api/oauth/deepseek/start', options), (error: Error) =>
    error.message === 'HTTP 409' && !('error' in error || 'code' in error || 'preview' in error));
});

test('an external forget refresh discards in-flight confirmation even if the transport ignores abort', async t => {
  const { root, body, click } = mount(t);
  let resolve!: (value: Response) => void;
  const response = new Promise<Response>(fulfill => { resolve = fulfill; });
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.body === '{}') return Response.json(plainPlan);
    signal = init.signal!;
    return response;
  });
  const done = t.mock.fn();
  const show = (revision: number) => act(() => {
    render(html`<${ForgetMemoryModal} entry=${{ id: 'm:root', title: 'Old preview' }} revision=${revision}
      live=${{ items: [{ type: 'system', title: 'memory_forgotten', text: JSON.stringify({ ids: ['m:other'] }) }] }}
      onClose=${() => render(null, root)} onDone=${done} />`, root);
  });
  await show(1);
  await act(() => setImmediate());
  await act(() => { click(body.querySelector('.modal-foot .danger')!); });
  await show(2);
  assert.equal(signal!.aborted, true);
  await act(async () => { resolve(conflict(changedPlan)); await setImmediate(); });
  assert.equal(body.querySelector('[role=dialog]'), null);
  assert.equal(done.mock.callCount(), 0);
});

for (const input of ['pointerdown', 'touchstart', 'keydown']) {
  test(`a changed forget plan requires a fresh ${input} after the review interval`, async t => {
    const { root, body, click, fire } = mount(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
      if (init.body === '{}') return Response.json(plainPlan);
      writes.push(JSON.parse(String(init.body)).planVersion);
      return writes.length === 1 ? conflict(changedPlan) : conflict();
    });
    await act(() => { render(html`<${ForgetMemoryModal} entry=${{ id: 'm:root', title: 'Review' }} />`, root); });
    await act(() => setImmediate());
    const button = () => body.querySelector<HTMLButtonElement>('.modal-foot .danger')!;
    const down = (repeat = false) => fire(button(), input, { key: 'Enter', repeat });
    const activate = (detail = input === 'keydown' ? 0 : 1) =>
      act(async () => { fire(button(), 'click', { detail }); await setImmediate(); });
    await act(async () => { click(button()); await setImmediate(); });
    await act(() => { t.mock.timers.tick(125); });
    down();
    await activate();
    assert.deepEqual(writes, [plainPlan.planVersion]);
    assert.equal(button().disabled, true);
    await act(() => { t.mock.timers.tick(670); });
    down();
    await act(() => { t.mock.timers.tick(5); });
    assert.equal(button().disabled, true);
    await act(() => { t.mock.timers.tick(795); });
    assert.equal(button().disabled, false);
    await activate(); // Release a press begun during cooldown.
    if (input === 'keydown') down(true);
    else down();
    await activate(input === 'keydown' ? 0 : 2);
    await activate(); // No new press.
    assert.deepEqual(writes, [plainPlan.planVersion]);
    down();
    await activate();
    assert.deepEqual(writes, [plainPlan.planVersion, changedPlan.planVersion]);
    await act(() => { t.mock.timers.tick(2000); });
    assert.equal(button().disabled, true);
  });
}

for (const order of ['http', 'sse', 'poll']) {
  test(`pending file cleanup survives ${order} first and a second click on the backdrop`, async t => {
    const { root, body, click } = mount(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let respond!: (response: Response) => void;
    let signal: AbortSignal | undefined;
    let writes = 0;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (init.body === '{}') return Response.json(changedPlan);
      writes++;
      signal = init.signal!;
      return new Promise<Response>(resolve => { respond = resolve; });
    });
    const done = t.mock.fn(), close = t.mock.fn();
    const show = (revision: number) => {
      // An earlier, unrelated trace may still be in the retained live snapshot.
      const id = order === 'sse' && revision ? 'm:root' : 'm:older';
      const live = { items: [{ type: 'system', title: 'memory_forgotten', text: JSON.stringify({ ids: [id] }) }] };
      return act(() => {
        render(html`<${ForgetMemoryModal} entry=${{ id: 'm:root', title: 'Old title' }} revision=${revision}
          forgetSeq=${order === 'poll' ? revision : 0} live=${live} onDone=${done} onClose=${close} />`, root);
      });
    };
    await show(0);
    await act(() => setImmediate());
    const dialog = body.querySelector('[role=dialog]')!;
    const backdrop = body.querySelector('.modal-back')!;
    await act(() => { click(dialog.querySelector('.modal-foot .danger')!); });
    if (order !== 'http') {
      await show(1);
      assert.equal(signal!.aborted, false);
      assert.ok(!dialog.querySelector('.forget-list, .modal-foot .danger'));
      assert.doesNotMatch(dialog.textContent!, /Old title|drawing:a/);
      await act(() => { click(backdrop); });
      assert.equal(close.mock.callCount(), 0);
    }
    await act(async () => {
      respond(Response.json({ forgotten: changedPlan.affectedIds, fileCleanupPending: true }));
      await setImmediate();
    });
    if (order === 'http') await show(1);
    await act(() => { click(backdrop); });
    assert.equal(close.mock.callCount(), 0);
    assert.equal(done.mock.callCount(), 1);
    assert.equal(writes, 1);
    assert.ok(body.querySelector('[role=dialog]') === dialog);
    assert.match(dialog.textContent!, /Database cleared\. File cleanup pending\./);
    assert.doesNotMatch(dialog.textContent!, /Old title|drawing:a|Retry/);
    await act(() => { t.mock.timers.tick(800); });
    await act(() => { click(backdrop); });
    assert.equal(close.mock.callCount(), 1);
  });
}

test('a configuration or database switch cannot deliver an old cleanup receipt to the same ID', async t => {
  const { root, body, click } = mount(t);
  let resolve!: (value: Response) => void;
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.body === '{}') return Response.json(plainPlan);
    signal = init.signal!;
    return new Promise<Response>(done => { resolve = done; });
  });
  const refresh = t.mock.fn();
  function Page({ hash, dbId }: { hash: string; dbId: string }) {
    const overview = { config: { hash }, forgetRevision: { dbId, forgetSeq: 0 } };
    const forget = useForgetDialog(0, { overview, live: {}, refresh });
    return html`<button onClick=${() => forget.open({ id: 'm:root', title: hash + dbId })}>Open</button>${forget.modal}`;
  }
  const show = async (hash: string, dbId: string) => {
    await act(() => { render(html`<${Page} hash=${hash} dbId=${dbId} />`, root); });
    assert.equal(body.querySelector('[role=dialog]'), null);
    await act(() => { click(root.querySelector('button')!); });
    await act(() => setImmediate());
  };
  await show('A', '1');
  for (const [hash, dbId] of [['B', '1'], ['B', '2']] as const) {
    await act(() => { click(body.querySelector('.modal-foot .danger')!); });
    await show(hash, dbId);
    assert.equal(signal!.aborted, true);
    await act(async () => { resolve(Response.json({ forgotten: [], fileCleanupPending: true })); await setImmediate(); });
    assert.ok(body.querySelector('.forget-list'));
    assert.doesNotMatch(body.textContent!, /cleanup pending/);
    assert.equal(refresh.mock.callCount(), 0);
  }
});

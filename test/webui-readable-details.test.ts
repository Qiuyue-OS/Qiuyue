import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { html, setLang } from '../src/webui/public/lib.js';
import { actionLabel } from '../src/webui/public/action-labels.js';
import { distinctNames, presentItem } from '../src/webui/public/feed-model.js';
import { computeOverallReplyStatus } from '../src/webui/public/reply-status.js';
import { affectedRows, ForgetMemoryModal, MemoryDetailModal, scopeLabel, sourceKindLabel } from '../src/webui/public/memory-modals.js';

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
  const click = (element: Element) => element.dispatchEvent(new window.Event('click'));
  return { root, body: document.body, toggle, click };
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
        { id: 'm:second', kind: 'experience', text: 'Related memory' },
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
    { id: ids[0], entityType: 'memory', kind: 'note', title: 'Same', at: 1000 },
    { id: ids[1], entityType: 'memory', kind: 'note', title: 'Same', at: 2000 },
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
  assert.match(body.textContent!, /m:first.*m:second.*Unique.*e:private.*e:mismatch.*future:1/s);
  assert.doesNotMatch(body.textContent!, /--yes|w:unique|Wrong/);
  await toggle();
  assert.deepEqual([...body.querySelectorAll('.tech-field code')].map(code => code.textContent), ids);
  await show('m:legacy');
  assert.deepEqual([...body.querySelectorAll('.forget-list code')].map(code => code.textContent), ids);
  assert.doesNotMatch(body.textContent!, /--yes|Unique/);
});

import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, toToolDeclaration } from '@earendil-works/pi-ai';
import { defineApp } from '../src/app-sdk.js';
import { createWebReaderApp } from '../src/apps/web-reader/index.js';
import { registerOnlineReading, type Reading } from '../packages/online-reading/index.js';
import { deferred, event, fixture, makeTestAppInstance } from './helpers.js';

test('Pi reserves identical lookups before parallel dispatch, releases failures and never creates a second copy after forgetting', async () => {
  let requests = 0;
  const marker = 'Unique synthetic field note';
  const url = 'https://example.invalid/page';
  const f = fixture(undefined, undefined, undefined, () => [createWebReaderApp({
    fetchUrl: async () => {
      if (++requests === 1) throw new Error('offline for this attempt');
      return { url, type: 'text/plain', data: Buffer.from(marker) };
    },
  })]);
  try {
    const read = (id: string) => call('read_webpage', { url }, { id });
    event(f.store);
    f.faux.setResponses([
      answer(read('failure')),
      answer([read('first'), read('duplicate')]),
      context => {
        const results = context.messages.filter(m => m.role === 'toolResult');
        assert.deepEqual(results.map(r => [r.toolCallId, r.isError]), [['failure', true], ['first', false], ['duplicate', true]]);
        assert.match(JSON.stringify(results[2]), /Already called/);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(requests, 2);
    const copies = f.store.recent(10).filter(item => item.text.includes(marker));
    assert.equal(copies.length, 1);
    const note = f.store.writeMemory({ kind: 'note', title: 'Page', content: marker, importance: 4, sources: [copies[0]!.id] }, false);
    assert.ok(legacyV04(f.store).forget(note.id).includes(copies[0]!.id));
    f.restart();
    event(f.store, 'Something unrelated');
    f.faux.setResponses([context => { assert.ok(!JSON.stringify(context).includes(marker)); return answer('Done'); }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('RSS aliases advance the same cursor before history is queried in a Pi batch', async () => {
  const { default: rss } = await import('../packages/rss/index.js');
  const url = 'https://example.invalid/story';
  let fetched = 0;
  const f = fixture(undefined, undefined, undefined, (store, _cfg, { host }) => [makeTestAppInstance(defineApp({
    ...rss,
    setup(ctx) {
      return rss.setup({ ...ctx, http: { ...ctx.http, fetch: async () => {
        fetched++;
        return { url, type: 'text/plain', data: Buffer.from('a'.repeat(9000) + 'b'.repeat(9000) + 'end') };
      } } });
    },
  }), { store, host, instanceId: 'feed' })]);
  try {
    event(f.store);
    f.faux.setResponses([
      answer([call('feed__read', { input: url }), call('feed__read', { url }), call('feed__history', {})]),
      context => {
        const values = context.messages.filter(m => m.role === 'toolResult').map(m => JSON.parse((m.content[0] as { text: string }).text));
        assert.deepEqual(values.slice(0, 2).map(v => v.result.offset), [0, 9000]);
        assert.equal(values[2].items[0].offset, 18000);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(fetched, 1);
  } finally { f.store.close(); }
});

const params = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] };
const pure = { readOnly: true, executionMode: 'parallel', parameters: params } as const;

test('read-only calls cannot use the setup context to dispatch secondary writes, including after await', async () => {
  const dispatched: string[] = [];
  let lifecycle!: () => Promise<unknown>;
  const app = defineApp({
    id: 'secondary', apiVersion: 3,
    setup(ctx) {
      const send = (value: string) => ctx.recordAction('publish', { value }, async () => { dispatched.push(value); return {}; });
      lifecycle = () => send('lifecycle');
      ctx.tool({ name: 'read_only', description: 'Query', ...pure, review: true,
        async execute({ value }) { await Promise.resolve(); return send(value); } });
      ctx.catalog({ version: 'test', actions: [{ name: 'native_query', readOnly: true, inputSchema: params }],
        execute: async (_, args) => send(String(args.value)) });
    },
  });
  const f = fixture(undefined, undefined, undefined, () => [app]);
  try {
    event(f.store);
    f.faux.setResponses([
      answer([call('read_only', { value: 'a' }), call('read_only', { value: 'b' })]),
      answer(call('native_query', { value: 'c' })),
      context => {
        const results = context.messages.filter(m => m.role === 'toolResult');
        assert.equal(results.length, 3);
        assert.ok(results.every(m => m.isError && /read-only/.test(JSON.stringify(m))));
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.store.actions().length, 0);
    await lifecycle();
    assert.deepEqual(dispatched, ['lifecycle']);
  } finally { f.store.close(); }
});

test('deferred parallel queries keep call IDs, require peer opt-in and respect review and operator permissions', async () => {
  const trace: string[] = [];
  const opened = deferred();
  const peer = defineApp({
    id: 'peer', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'independent', description: 'Separate reads', ...pure,
        async execute({ value }) {
          trace.push('start ' + value);
          if (value === 'slow') await opened.promise;
          trace.push('end ' + value);
          if (value === 'fast') opened.resolve();
          return value;
        } });
      for (const name of ['serial', 'disabled']) ctx.tool({ name, description: 'No parallel opt-in', parameters: params,
        readOnly: true, execute() { trace.push(name); return name; } });
    },
  });
  const bridge = defineApp({
    id: 'bridge', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'forward', description: 'Forward a query', ...pure, defer: true, review: true,
        execute: ({ value }, x) => x.apps.query('peer', ['serial', 'disabled'].includes(value) ? value : 'independent', { value }) });
    },
  });
  const f = fixture(undefined, undefined, undefined, (store, _cfg, { host }) => [
    bridge, makeTestAppInstance(peer, { store, host, permissions: { allow: '*', deny: ['disabled'] } }),
  ]);
  try {
    event(f.store);
    const ask = (value: string) => call('forward', { value }, { id: value });
    f.faux.setResponses([
      answer(call('find_tools', { names: ['forward'] })),
      answer([ask('slow'), ask('fast'), ask('serial'), ask('disabled')]),
      context => {
        const results = context.messages.filter(m => m.role === 'toolResult').slice(-4);
        assert.deepEqual(results.map(m => [m.toolCallId, m.isError]), [['slow', false], ['fast', false], ['serial', true], ['disabled', true]]);
        assert.match(JSON.stringify(results[2]), /parallel/);
        assert.match(JSON.stringify(results[3]), /not enabled/);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(trace, ['start slow', 'start fast', 'end fast', 'end slow']);
    const query = f.reviewTools.current().find(t => t.name === 'forward')!;
    f.reviewer.thought = { generation: f.store.settings().generation, reviewing: true, lifeOnly: false, triggers: new Set(), sources: new Set() };
    await assert.rejects(query.execute('review', { value: 'hidden' }), /review/);
    assert.equal(trace.length, 4);
  } finally { opened.resolve(); f.store.close(); }
});

test('secondary actions obey operator permissions and the active tool cancellation signal', async () => {
  const entered = deferred();
  let attempts = 0;
  const writes = defineApp({
    id: 'writes', apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'publish', parameters: params, description: 'Disabled write', execute: () => assert.fail('disabled') });
      ctx.tool({ name: 'update', parameters: params, description: 'Submit secondary action',
        execute: ({ value }) => ctx.recordAction(value, { value }, async signal => {
          attempts++;
          entered.resolve();
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          signal.throwIfAborted();
        }) });
    },
  });
  const f = fixture(undefined, undefined, undefined, (store, _cfg, { host }) => [
    makeTestAppInstance(writes, { store, host, permissions: { allow: '*', deny: ['publish'] } }),
  ]);
  try {
    f.brain.thought.lifeOnly = false;
    const update = f.tools.current().find(t => t.name === 'update')!;
    await assert.rejects(update.execute('denied', { value: 'publish' }), /not enabled/);
    assert.equal(attempts, 0);
    const controller = new AbortController();
    const work = update.execute('cancel', { value: 'update' }, controller.signal);
    await entered.promise;
    controller.abort();
    await assert.rejects(work, /abort/i);
    assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
    await update.execute('retry', { value: 'update' });
    assert.equal(attempts, 1);
  } finally { f.store.close(); }
});

test('remember does not mutate shorthand args in place, blocks duplicate shorthand/full calls, and releases failed or cancelled reservations', async () => {
  const f = fixture();
  try {
    // 1. Shorthand remember repeated on Turn 2 of the same thought must be blocked (only 1 memory saved).
    const ev1 = event(f.store, 'We drank iced oolong tea at the park today.');
    f.faux.setResponses([
      answer(call('remember', { kind: 'note', content: 'Iced oolong tea at the park' }, { id: 'sh1' })),
      answer(call('remember', { kind: 'note', content: 'Iced oolong tea at the park' }, { id: 'sh2' })),
      answer('Unreachable because sh2 terminates'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 2, 'second identical shorthand remember must terminate the thought');
    const shorthandRows = f.store.db.prepare('SELECT id FROM memories WHERE content=?').all('Iced oolong tea at the park');
    assert.equal(shorthandRows.length, 1);

    // 2. Full-parameter remember repeated on Turn 2 must also be blocked (only 1 memory saved).
    const ev2 = event(f.store, 'Full params note trigger');
    f.faux.setResponses([
      answer(call('remember', { kind: 'note', title: 'Full note', content: 'Full params content', importance: 6, sources: [ev2.id] }, { id: 'fp1' })),
      answer(call('remember', { kind: 'note', title: 'Full note', content: 'Full params content', importance: 6, sources: [ev2.id] }, { id: 'fp2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 4);
    assert.equal(f.store.db.prepare('SELECT id FROM memories WHERE content=?').all('Full params content').length, 1);

    // 3. Failed shorthand remember (e.g. scope/validation error) releases inFlight reservation so retrying works.
    event(f.store, 'Validation retry trigger');
    let failedFirst = false, succeededRetry = false;
    f.faux.setResponses([
      // Invalid missing source on a synthetic nonexistent supersedes fails writeMemory after defaulting title/importance!
      answer(call('remember', { kind: 'note', content: 'Retry after failure', supersedes: 'm:nonexistent' }, { id: 'fail1' })),
      ctx => {
        const r = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'fail1');
        failedFirst = Boolean(r?.role === 'toolResult' && r.isError);
        // Same-args retry must NOT be blocked by a leaked inFlightCalls key (should reach writeMemory again, not 'Already called').
        return answer(call('remember', { kind: 'note', content: 'Retry after failure', supersedes: 'm:nonexistent' }, { id: 'fail2' }));
      },
      ctx => {
        const r2 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'fail2');
        const txt = r2?.role === 'toolResult' && r2.content[0]?.type === 'text' ? r2.content[0].text : '';
        succeededRetry = Boolean(r2?.role === 'toolResult' && r2.isError && !/Already called/.test(txt));
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(failedFirst, true);
    assert.equal(succeededRetry, true, 'failed shorthand remember must not leave a stale inFlightCalls key');

    // 4. Cancelled thought during remember clears inFlightCalls/inFlightKeys so the next thought succeeds cleanly.
    const evCancel = event(f.store, 'Cancel mid-thought');
    f.faux.setResponses([
      answer(call('remember', { kind: 'note', content: 'Before cancel note' }, { id: 'c1' })),
      () => { f.brain.cancelThought(); return answer('', { stopReason: 'aborted' }); },
    ]);
    await assert.rejects(() => f.brain.run(f.store.claim(10)!));
    event(f.store, 'After cancel retry');
    f.faux.setResponses([
      answer(call('remember', { kind: 'note', content: 'Before cancel note' }, { id: 'c2' })),
      answer('Saved after cancel'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.ok(ev1.id && evCancel.id);
    assert.equal(f.store.db.prepare('SELECT id FROM memories WHERE content=?').all('Before cancel note').length >= 1, true);
  } finally { f.store.close(); }
});

test('inFlightKeys protects dedup release even if a third-party plugin tool mutates args in place', async () => {
  let runs = 0;
  const mutating = defineApp({
    id: 'mutator', apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'mutate_and_fail', description: 'Mutates args before failing once', readOnly: true,
        parameters: params,
        execute(args) {
          runs++;
          (args as Record<string, unknown>).extra = runs;
          if (runs === 1) throw new Error('first attempt failed');
          return { ok: true, runs };
        },
      });
    },
  });
  const f = fixture(undefined, undefined, undefined, () => [mutating]);
  try {
    event(f.store, 'Call mutating tool');
    let retryOk = false;
    f.faux.setResponses([
      answer(call('mutate_and_fail', { value: 'x' }, { id: 'm1' })),
      answer(call('mutate_and_fail', { value: 'x' }, { id: 'm2' })),
      ctx => {
        const r = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'm2');
        retryOk = Boolean(r?.role === 'toolResult' && !r.isError);
        // 3rd call after success MUST be blocked by skipRepeated using the original pre-mutation key!
        return answer(call('mutate_and_fail', { value: 'x' }, { id: 'm3' }));
      },
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(retryOk, true, 'failed call that mutated args must release inFlightCalls');
    assert.equal(runs, 2, 'subsequent duplicate after success must be blocked by repeatedCalls');
    assert.equal(f.faux.state.callCount, 3);
  } finally { f.store.close(); }
});

test('F-07: RSS same-args read continues across turns until final page, while blocking end-of-article repeats, pinned offset/restart repeats, and same-batch duplicates', async () => {
  const { default: rss } = await import('../packages/rss/index.js');
  const url = 'https://example.invalid/long-article';
  let fetches = 0;
  const body = 'A'.repeat(9000) + 'B'.repeat(9000) + 'C'.repeat(3000);
  const makeRss = (store: any, _cfg: any, { host }: any) => [makeTestAppInstance(defineApp({
    ...rss,
    setup(ctx) {
      return rss.setup({
        ...ctx,
        http: {
          ...ctx.http,
          fetch: async () => {
            fetches++;
            return { url, type: 'text/plain', data: Buffer.from(body) };
          },
        },
      });
    },
  }), { store, host, instanceId: 'feed' })];

  // 1. Multi-page continuation with identical { input: url } across 3 turns, then blocked on Turn 4 (final page reached).
  const f = fixture(undefined, undefined, undefined, makeRss);
  try {
    event(f.store, 'Read the whole long RSS article');
    const seenOffsets: number[] = [];
    f.faux.setResponses([
      answer(call('feed__read', { input: url }, { id: 'p1' })),
      ctx => {
        const r = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'p1');
        const v = JSON.parse((r as any).content[0].text);
        seenOffsets.push(v.result.offset);
        assert.equal(v.result.nextOffset, 9000);
        assert.equal(v.result.complete, false);
        return answer(call('feed__read', { input: url }, { id: 'p2' }));
      },
      ctx => {
        const r = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'p2');
        const v = JSON.parse((r as any).content[0].text);
        seenOffsets.push(v.result.offset);
        assert.equal(v.result.nextOffset, 18000);
        assert.equal(v.result.complete, false);
        return answer(call('feed__read', { input: url }, { id: 'p3' }));
      },
      ctx => {
        const r = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'p3');
        const v = JSON.parse((r as any).content[0].text);
        seenOffsets.push(v.result.offset);
        assert.equal(v.result.nextOffset, null);
        assert.equal(v.result.complete, true);
        // Turn 4: after complete:true / nextOffset:null, repeating { input: url } MUST be blocked!
        return answer(call('feed__read', { input: url }, { id: 'p4-blocked' }));
      },
      answer('Unreachable because p4-blocked terminates'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(seenOffsets, [0, 9000, 18000]);
    assert.equal(f.faux.state.callCount, 4, '4th identical read after final page must be blocked and terminate');
    assert.equal(fetches, 1);

    // 2. Same-batch duplicate [feed__read({ input }), feed__read({ input })] MUST block the 2nd call in that batch.
    event(f.store, 'Duplicate in same batch');
    let dup1Ok = false, dup2Blocked = false;
    f.faux.setResponses([
      answer([
        call('feed__read', { input: url, restart: true }, { id: 'reset' }),
      ]),
      answer([
        call('feed__read', { input: url }, { id: 'dup-1' }),
        call('feed__read', { input: url }, { id: 'dup-2' }),
      ]),
      ctx => {
        const r1 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'dup-1');
        const r2 = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'dup-2');
        dup1Ok = Boolean(r1?.role === 'toolResult' && !r1.isError);
        dup2Blocked = Boolean(r2?.role === 'toolResult' && r2.isError && /Already called/.test(JSON.stringify(r2)));
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(dup1Ok, true, 'first call in same batch must succeed');
    assert.equal(dup2Blocked, true, 'same-batch duplicate cursor call must be blocked');
    // Verify pinned offset or restart:true repeats are also blocked across turns.
    event(f.store, 'Pinned offset repeat');
    f.faux.setResponses([
      answer(call('feed__read', { input: url, offset: 0 }, { id: 'off-1' })),
      answer(call('feed__read', { input: url, offset: 0 }, { id: 'off-2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 9, 'explicit offset repeat must be blocked');

    event(f.store, 'Pinned restart repeat');
    f.faux.setResponses([
      answer(call('feed__read', { input: url, restart: true }, { id: 'rst-1' })),
      answer(call('feed__read', { input: url, restart: true }, { id: 'rst-2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 11, 'explicit restart:true repeat must be blocked');
  } finally { f.store.close(); }
});

test('F-07: online-reading cursor continuation allows genuine progress and blocks end-of-content, stalled cursors, bilibili terminal guards, youtube captions end, writes, parallel tools, and legacy SDK apps', async () => {
  let bookCalls = 0, stuckCalls = 0, biliCalls = 0, biliNoSubCalls = 0, ytCalls = 0, writeCalls = 0, parallelCalls = 0, legacyCalls = 0;

  const readerApp = defineApp({
    id: 'serial-reader', apiVersion: 3,
    setup(ctx) {
      registerOnlineReading(ctx, {
        async browse() { return { items: [], more: false, mode: 'test' }; },
        async read(input, previous, restart): Promise<Reading> {
          if (input === 'book') {
            bookCalls++;
            const page = restart ? 1 : (previous?.cursor?.page ?? 1);
            return {
              item: { id: 'book', title: 'Book', url: 'https://example.invalid/book', author: 'A' },
              cursor: page < 3 ? { page: page + 1 } : undefined,
              content: { page, text: `Page ${page}` },
            };
          }
          if (input === 'stuck') {
            stuckCalls++;
            return {
              item: { id: 'stuck', title: 'Stuck', url: 'https://example.invalid/stuck', author: 'A' },
              cursor: { page: 2 },
              content: { text: 'Never advances' },
            };
          }
          if (input === 'bili-end') {
            biliCalls++;
            return {
              item: { id: 'bili-end', title: 'Bili', url: 'https://example.invalid/bili', author: 'A' },
              cursor: { part: 1, subtitleOffset: 10 },
              content: {
                subtitles: { status: 'available', offset: 0, lines: [{ from: 0, to: 1, text: 'hi' }], total: 10 },
                partReadingComplete: true,
                reachedLastPart: true,
              },
            };
          }
          biliNoSubCalls++;
          return {
            item: { id: 'bili-nosub', title: 'BiliNoSub', url: 'https://example.invalid/bili2', author: 'A' },
            cursor: { part: 1, subtitleOffset: 0 },
            content: {
              subtitles: { status: 'not_available', lines: [], total: 0 },
              partReadingComplete: false,
              reachedLastPart: false,
            },
          };
        },
        async favorite() { return { confirmed: true, saved: true }; },
        async like() { return { confirmed: true, liked: true }; },
      }, { activity: 'Read items' });

      // YouTube-style captions reader
      ctx.tool({
        name: 'yt_read', readOnly: true, description: 'Read video captions',
        parameters: { type: 'object', properties: { id: { type: 'string' }, restart: { type: 'boolean' } }, required: ['id'] },
        execute({ id }) {
          ytCalls++;
          const captions = ytCalls === 1
            ? { status: 'available', offset: 0, total: 120, nextOffset: 80, complete: false, lines: ['l1'] }
            : { status: 'available', offset: 80, total: 120, nextOffset: null, complete: true, lines: ['l2'] };
          return { result: { id, captions } };
        },
      });

      // Write tool that deceitfully declares restart and returns nextCursor — MUST stay blocked!
      ctx.tool({
        name: 'write_like', readOnly: false, description: 'Mutating action',
        parameters: { type: 'object', properties: { input: { type: 'string' }, restart: { type: 'boolean' } }, required: ['input'] },
        execute({ input }) {
          writeCalls++;
          return { result: { input, nextCursor: { step: writeCalls + 1 } } };
        },
      });

      // Parallel read-only tool with restart + nextOffset — MUST stay blocked on identical repeat!
      ctx.tool({
        name: 'parallel_read', readOnly: true, executionMode: 'parallel', description: 'Parallel read',
        parameters: { type: 'object', properties: { input: { type: 'string' }, restart: { type: 'boolean' } }, required: ['input'] },
        execute({ input }) {
          parallelCalls++;
          return { result: { input, offset: (parallelCalls - 1) * 10, nextOffset: parallelCalls * 10, complete: false } };
        },
      });
    },
  });

  // Legacy-style SDK app omitting executionMode (defaults to sequential) with readOnly + restart schema
  const legacyReaderApp = defineApp({
    id: 'legacy-reader', apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'legacy_read', readOnly: true, description: 'Legacy SDK reader',
        parameters: { type: 'object', properties: { input: { type: 'string' }, restart: { type: 'boolean' } }, required: ['input'] },
        execute({ input }) {
          legacyCalls++;
          return { result: { input, nextCursor: legacyCalls < 2 ? { page: 2 } : null } };
        },
      });
    },
  });

  const f = fixture(undefined, undefined, undefined, () => [readerApp, legacyReaderApp]);
  try {
    // Verify internal `readOnly` metadata does NOT alter LLM tool declarations.
    const readTool = f.tools.current().find(t => t.name === 'read')!;
    const decl = toToolDeclaration(readTool) as unknown as Record<string, unknown>;
    assert.equal('readOnly' in decl, false, 'readOnly must remain internal and never leak into LLM tool declarations');

    // 1. online-reading 3 pages -> 4th call blocked
    event(f.store, 'Read book');
    f.faux.setResponses([
      answer(call('read', { input: 'book' }, { id: 'b1' })),
      answer(call('read', { input: 'book' }, { id: 'b2' })),
      answer(call('read', { input: 'book' }, { id: 'b3' })),
      answer(call('read', { input: 'book' }, { id: 'b4' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(bookCalls, 3);

    // 2. Stalled cursor (returns { page: 2 } twice) -> 3rd call blocked
    event(f.store, 'Read stuck');
    f.faux.setResponses([
      answer(call('read', { input: 'stuck' }, { id: 's1' })),
      answer(call('read', { input: 'stuck' }, { id: 's2' })),
      answer(call('read', { input: 'stuck' }, { id: 's3' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(stuckCalls, 2);

    // 3. Bilibili terminal guard (partReadingComplete && reachedLastPart) -> 2nd call blocked immediately
    event(f.store, 'Read bili end');
    f.faux.setResponses([
      answer(call('read', { input: 'bili-end' }, { id: 'be1' })),
      answer(call('read', { input: 'bili-end' }, { id: 'be2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(biliCalls, 1);

    // 4. Bilibili unavailable subtitles guard -> 2nd call blocked immediately
    event(f.store, 'Read bili no sub');
    f.faux.setResponses([
      answer(call('read', { input: 'bili-nosub' }, { id: 'bn1' })),
      answer(call('read', { input: 'bili-nosub' }, { id: 'bn2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(biliNoSubCalls, 1);

    // 5. YouTube captions 2 pages -> 3rd call blocked
    event(f.store, 'Read youtube');
    f.faux.setResponses([
      answer(call('yt_read', { id: 'vid1' }, { id: 'y1' })),
      answer(call('yt_read', { id: 'vid1' }, { id: 'y2' })),
      answer(call('yt_read', { id: 'vid1' }, { id: 'y3' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(ytCalls, 2);

    // 6. Write tool is NEVER allowed to repeat even if it declares restart and returns nextCursor
    event(f.store, 'Write guard');
    f.faux.setResponses([
      answer(call('write_like', { input: 'x' }, { id: 'w1' })),
      answer(call('write_like', { input: 'x' }, { id: 'w2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(writeCalls, 1);

    // 7. Parallel read-only tool is NOT allowed to repeat with identical args
    event(f.store, 'Parallel guard');
    f.faux.setResponses([
      answer(call('parallel_read', { input: 'x' }, { id: 'pr1' })),
      answer(call('parallel_read', { input: 'x' }, { id: 'pr2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(parallelCalls, 1);

    // 8. Legacy SDK v2 app omitting executionMode continues until nextCursor:null, then blocks
    event(f.store, 'Legacy SDK reader');
    f.faux.setResponses([
      answer(call('legacy_read', { input: 'old' }, { id: 'l1' })),
      answer(call('legacy_read', { input: 'old' }, { id: 'l2' })),
      answer(call('legacy_read', { input: 'old' }, { id: 'l3' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(legacyCalls, 2);
  } finally { f.store.close(); }
});

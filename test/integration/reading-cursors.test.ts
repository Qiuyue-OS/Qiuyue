import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, toToolDeclaration } from '@earendil-works/pi-ai';
import { defineApp } from '../../src/app-sdk.js';
import { registerOnlineReading, type Reading } from '../../packages/online-reading/index.js';
import readingCatalog from '../../packages/bilibili/catalog.json' with { type: 'json' };
import { event, fixture, makeTestAppInstance } from '../helpers/runtime.js';

test('RSS aliases advance the same cursor before history is queried in a Pi batch', async () => {
  const { default: rss } = await import('../../packages/rss/index.js');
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

test('RSS same-args read continues across turns until final page, while blocking end-of-article repeats, pinned offset/restart repeats, and same-batch duplicates', async () => {
  const { default: rss } = await import('../../packages/rss/index.js');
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

test('online-reading cursor continuation allows genuine progress and blocks end-of-content, stalled cursors, writes, and parallel tools', async () => {
  let bookCalls = 0, stuckCalls = 0, writeCalls = 0, parallelCalls = 0;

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
              continuation: page < 3 ? `page:${page + 1}` : null,
              content: { page, text: `Page ${page}` },
            };
          }
          stuckCalls++;
          return {
            item: { id: 'stuck', title: 'Stuck', url: 'https://example.invalid/stuck', author: 'A' },
            cursor: { page: 2 },
            continuation: 'page:2',
            content: { text: 'Never advances' },
          };
        },
        async favorite() { return { confirmed: true, saved: true }; },
        async like() { return { confirmed: true, liked: true }; },
      }, { catalog: readingCatalog, activity: 'Read items' });

      // Write tool that tries to report progress — MUST stay blocked!
      ctx.tool({
        name: 'write_like', readOnly: false, description: 'Mutating action',
        parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
        execute({ input }, call) {
          writeCalls++;
          call.continuation?.(`step:${writeCalls + 1}`);
          return { result: { input } };
        },
      });

      // Parallel read-only tool that tries to report progress — MUST stay blocked on identical repeat!
      ctx.tool({
        name: 'parallel_read', readOnly: true, executionMode: 'parallel', description: 'Parallel read',
        parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
        execute({ input }, call) {
          parallelCalls++;
          call.continuation?.(`offset:${parallelCalls * 10}`);
          return { result: { input } };
        },
      });
    },
  });

  const f = fixture(undefined, undefined, undefined, () => [readerApp]);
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

    // 3. Write tool is NEVER allowed to repeat even if it reports a cursor
    event(f.store, 'Write guard');
    f.faux.setResponses([
      answer(call('write_like', { input: 'x' }, { id: 'w1' })),
      answer(call('write_like', { input: 'x' }, { id: 'w2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(writeCalls, 1);

    // 4. Parallel read-only tool is NOT allowed to repeat with identical args
    event(f.store, 'Parallel guard');
    f.faux.setResponses([
      answer(call('parallel_read', { input: 'x' }, { id: 'pr1' })),
      answer(call('parallel_read', { input: 'x' }, { id: 'pr2' })),
      answer('Unreachable'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(parallelCalls, 1);
  } finally { f.store.close(); }
});

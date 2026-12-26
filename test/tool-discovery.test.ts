import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call, getCurrentTools, toToolDeclaration, type Message } from '@earendil-works/pi-ai';
import { createTelegramApp } from '../packages/telegram/index.js';
import { event, fixture, makeTestAppInstance } from './helpers.js';

const common = ['getChat', 'sendMessage', 'sendPhoto', 'sendSticker', 'sendVoice', 'sendDocument', 'sendVideo', 'setMessageReaction'];
const heavy = 'telegram_main__answerInlineQuery';
const payload = { inline_query_id: 'query-1', results: [] };

function lookup(messages: Message[]) {
  const result = messages.findLast(m => m.role === 'toolResult' && m.toolName === 'find_tools');
  assert.ok(result?.role === 'toolResult' && !result.isError && result.content[0]?.type === 'text');
  return JSON.parse(result.content[0].text);
}

async function telegram(t: TestContext, allow: '*' | string[], contextTokens = 128_000) {
  const requests: { method: string; args: unknown }[] = [];
  const app = createTelegramApp({
    fetcher: async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      if (method === 'getMe') return Response.json({ ok: true, result: { id: 900 } });
      if (method === 'getWebhookInfo') return Response.json({ ok: true, result: {} });
      requests.push({ method, args: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, result: true });
    },
  });
  const f = fixture(undefined, undefined, undefined, (store, cfg, { host }) => {
    cfg.model = {
      provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
      apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: contextTokens, maxTokens: 32_768,
    };
    cfg.limits.contextTokens = contextTokens;
    return [makeTestAppInstance(app, {
      store, host, instanceId: 'telegram_main', account: { platform: 'telegram', accountId: '900' },
      settings: { receive: 'manual', url: 'https://telegram.example' }, credential: () => '900:fixture',
      permissions: { allow, deny: ['deleteMessage'] },
    })];
  });
  t.after(async () => { await f.plugins.stop(); f.store.close(); });
  await f.plugins.get('telegram_main')!.start();
  event(f.store);
  return { f, requests };
}

test('a single large native operation can load and run with its complete schema in 128k', async t => {
  const { f, requests } = await telegram(t, [...common, 'answerInlineQuery']);
  const expected = toToolDeclaration(f.tools.current().find(tool => tool.name === heavy)!);
  f.faux.setResponses([
    context => {
      assert.ok(!getCurrentTools(context.messages).some(tool => tool.name === heavy));
      return answer(call('find_tools', { names: [heavy] }));
    },
    context => {
      assert.equal(lookup(context.messages).tools[0].status, 'loaded');
      assert.deepEqual(getCurrentTools(context.messages).find(tool => tool.name === heavy), expected);
      return answer(call(heavy, payload));
    },
    answer('Done.'),
  ]);
  await f.brain.run(f.store.claim(20)!);
  assert.deepEqual(requests, [{ method: 'answerInlineQuery', args: payload }]);
  assert.deepEqual(f.store.actions().map(action => action.status), ['success']);
});

const another = 'telegram_main__answerWebAppQuery';
const small = 'telegram_main__getChatMember';

test('find_tools loads what fits in request order and skips a second large schema without dropping later small ones', async t => {
  const { f, requests } = await telegram(t, '*');
  f.faux.setResponses([
    answer(call('find_tools', { names: [heavy, another, small, 'telegram_main__deleteMessage'] })),
    context => {
      const result = lookup(context.messages);
      assert.deepEqual(result.tools.map((item: any) => [item.name, item.status]), [
        [heavy, 'loaded'], [another, 'deferred'], [small, 'loaded'],
      ]);
      assert.match(result.hint, /budget.*compaction/i);
      assert.equal(result.unknown[0].name, 'telegram_main__deleteMessage');
      const names = getCurrentTools(context.messages).map(tool => tool.name);
      assert.ok(names.includes(heavy) && names.includes(small) && !names.includes(another));
      return answer(call(heavy, payload));
    },
    answer('Done.'),
  ]);
  await f.brain.run(f.store.claim(20)!);
  assert.deepEqual(requests, [{ method: 'answerInlineQuery', args: payload }]);
});

test('two lookups in one reply share the next request budget', async t => {
  const { f } = await telegram(t, '*');
  f.faux.setResponses([
    answer([call('find_tools', { names: [heavy] }), call('find_tools', { names: [another] })]),
    context => {
      assert.equal(lookup(context.messages).tools[0].status, 'deferred');
      const names = getCurrentTools(context.messages).map(tool => tool.name);
      assert.ok(names.includes(heavy) && !names.includes(another));
      return answer('Done.');
    },
  ]);
  await f.brain.run(f.store.claim(20)!);
  assert.equal(f.faux.state.callCount, 2);
});

test('a small window can still load a smaller operation and read a page of the deferred one', async t => {
  const { f, requests } = await telegram(t, ['answerInlineQuery', 'getChatMember'], 64_000);
  f.faux.setResponses([
    answer(call('find_tools', { names: [heavy, small] })),
    context => {
      const result = lookup(context.messages);
      assert.deepEqual(result.tools.map((item: any) => item.status), ['deferred', 'loaded']);
      assert.equal(result.tools[0].documentation.nextOffset, 0);
      return answer(call('find_tools', { names: [heavy], documentationOffset: 0 }));
    },
    context => {
      const page = lookup(context.messages).tools[0];
      assert.equal(page.status, 'deferred');
      assert.ok(page.documentation.nextOffset > 0);
      assert.match(page.documentation.text, /inline_query_id/);
      assert.ok(!getCurrentTools(context.messages).some(tool => tool.name === heavy));
      return answer(call(small, { chat_id: 7, user_id: 12 }));
    },
    answer('Done.'),
  ]);
  await f.brain.run(f.store.claim(20)!);
  assert.deepEqual(requests, [{ method: 'getChatMember', args: { chat_id: 7, user_id: 12 } }]);
});

test('documentation pages preserve native details without loading a tool or crossing accounts', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.cfg.model = {
    provider: 'test', id: 'accounts', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  const first = f.cfg.apps.telegram_main!;
  first.enabled = true;
  first.tools = { allow: ['answerInlineQuery', 'getChat', 'sendVoice'], deny: ['sendVoice'] };
  f.cfg.apps.telegram_other = { ...first, accountId: '202', tools: { allow: ['answerInlineQuery'], deny: [] } };
  f.restart();
  f.brain.thought.lifeOnly = false;
  const finder = f.tools.current().find(tool => tool.name === 'find_tools')!;
  async function find(names: string[], documentationOffset?: number) {
    const result = await finder.execute('lookup', { names, documentationOffset });
    return JSON.parse((result.content[0] as { text: string }).text);
  }
  const denied = ['answerInlineQuery', 'telegram_main__sendVoice', 'telegram_other__getChat'];
  assert.deepEqual((await find(denied)).unknown.map((item: any) => item.name), denied);
  assert.deepEqual((await find([denied[1]!], 0)).tools, []);
  const chunks: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const item: { status: string; documentation: { offset: number; text: string; nextOffset: number | null } } =
      (await find([heavy], offset)).tools[0];
    assert.equal(item.status, 'deferred');
    assert.equal(item.documentation.offset, offset);
    assert.ok(item.documentation.nextOffset === null || item.documentation.nextOffset > offset);
    chunks.push(item.documentation.text);
    offset = item.documentation.nextOffset;
  }
  const original = f.tools.current().find(tool => tool.name === heavy) as { documentation?: () => unknown };
  assert.ok(chunks.length > 1);
  assert.deepEqual(JSON.parse(chunks.join('')), original.documentation!());
  const declared = () => f.tools.declared().filter(tool => tool.name.startsWith('telegram_')).map(tool => tool.name).sort();
  assert.deepEqual(declared(), ['telegram_main__getChat']);
  assert.equal((await find([heavy])).tools[0].status, 'loaded');
  assert.deepEqual(declared(), [heavy, 'telegram_main__getChat']);
  assert.deepEqual(f.store.actions(), []);
});

test('a later large result in the same batch can still defer a pending declaration before the next request', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.cfg.model = {
    provider: 'test', id: 'other-results', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  f.cfg.apps.telegram_main!.enabled = true;
  f.cfg.apps.discord_main!.enabled = true;
  f.cfg.memory.recentEvents = 0;
  f.restart();
  const large = event(f.store, '字'.repeat(8000));
  f.store.acknowledge(f.store.claim(20)!.batchId);
  event(f.store, 'Look up an old event');
  f.faux.setResponses([
    answer([call('find_tools', { names: [heavy] }), call('read_event', { id: large.id })]),
    context => {
      const result = lookup(context.messages);
      assert.equal(result.tools[0].status, 'deferred');
      assert.match(result.hint, /budget/i);
      assert.ok(!getCurrentTools(context.messages).some(tool => tool.name === heavy));
      const record = context.messages.findLast(m => m.role === 'toolResult' && m.toolName === 'read_event');
      assert.ok(record?.role === 'toolResult' && record.content[0]?.type === 'text' && record.content[0].text.includes('字'.repeat(6000)));
      return answer('Done.');
    },
  ]);
  await f.brain.run(f.store.claim(20)!);
  assert.equal(f.faux.state.callCount, 2);
  assert.ok(!f.tools.declared().some(tool => tool.name === heavy));
});

for (const order of ['first', 'last']) {
  for (const [recallSize, activitySize, expected] of [[2600, 200, 'loaded'], [2800, 200, 'loaded'], [3050, 200, 'deferred'], [0, 1400, 'deferred']] as const) {
    test(`find_tools ${order}: the next runtime delta fits beside a ${recallSize}-character recall and ${activitySize}-character activity`, async t => {
      const f = fixture(), s = f.store;
      t.after(() => s.close());
      f.cfg.apps.telegram_main!.enabled = true;
      f.cfg.apps.discord_main!.enabled = true;
      f.cfg.model = {
        provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
        apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
      };
      f.cfg.memory.recentEvents = 1;
      f.restart();
      const activity = '春'.repeat(activitySize);
      const batch = [call('set_activity', { activity }, { id: 'act' })];
      let id: string | undefined;
      if (recallSize) {
        id = s.writeMemory({ kind: 'note', title: 'old', content: '茶'.repeat(recallSize), importance: 4, sources: [event(s, 'independent').id] }, false).id;
        s.acknowledge(s.claim(1)!.batchId);
        event(s, 'filler'); s.acknowledge(s.claim(1)!.batchId);
        batch.unshift(call('recall', { ids: [id] }, { id: 'read' }));
      }
      event(s, 'Find the operation');
      const find = call('find_tools', { names: [heavy] }, { id: 'lookup' });
      f.faux.setResponses([
        answer(order === 'first' ? [find, ...batch] : [...batch, find]),
        ctx => {
          assert.equal(lookup(ctx.messages).tools[0].status, expected);
          assert.equal(getCurrentTools(ctx.messages).some(tool => tool.name === heavy), expected === 'loaded');
          assert.ok(JSON.stringify(ctx.messages.at(-1)).includes(activity));
          if (id) {
            assert.ok(JSON.stringify(ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'read')).includes('茶'.repeat(recallSize)));
            assert.equal(s.recalls(id), undefined);
          }
          return answer('Done');
        },
      ]);
      await f.brain.run(s.claim(1)!);
      assert.equal(f.faux.state.callCount, 2);
      assert.equal(f.tools.declared().some(tool => tool.name === heavy), expected === 'loaded');
      assert.equal(s.settings().activity, activity);
      if (id) {
        assert.equal(s.recalls(id)?.deliberate, 1);
        assert.ok(!s.forgetPlan(id).includes('state:activity'), 'the write preceded presentation');
      }
      const lookups = s.visibleHistory().messages.map(row => row.message).filter(m => m.role === 'toolResult' && m.toolName === 'find_tools');
      assert.equal(lookups.length, 1);
      assert.equal(lookup(lookups as Message[]).tools[0].status, expected);
      assert.equal(s.visibleHistory().messages.filter(m => m.message.role === 'toolResult' && m.message.toolCallId === 'act').length, 1);
    });
  }
}

test('late activity growth defers only the unaffordable new schema, including after restart', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  f.cfg.apps.telegram_main!.enabled = true;
  f.cfg.apps.discord_main!.enabled = true;
  f.cfg.model = {
    provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  f.restart();
  const prior = 'telegram_main__getFile';
  event(f.store, 'load a small tool');
  f.faux.setResponses([answer(call('find_tools', { names: [prior] })), answer('ready')]);
  await f.brain.run(f.store.claim(1)!);
  event(f.store, 'add two more');
  const check = (messages: Message[]) => {
    const response = lookup(messages);
    assert.deepEqual(response.tools.map((entry: any) => [entry.name, entry.status]), [[heavy, 'deferred'], [small, 'loaded']]);
    const names = getCurrentTools(messages).map(t => t.name);
    assert.ok(names.includes(prior) && names.includes(small) && !names.includes(heavy));
    return answer('done');
  };
  f.faux.setResponses([
    answer([call('find_tools', { names: [heavy, small] }), call('set_activity', { activity: '春'.repeat(1600) })]),
    ctx => check(ctx.messages),
  ]);
  await f.brain.run(f.store.claim(1)!);
  const live = f.tools.declared().map(t => t.name);
  assert.ok(live.includes(prior) && live.includes(small) && !live.includes(heavy));
  f.restart();
  event(f.store, 'verify saved declarations');
  f.faux.setResponses([ctx => check(ctx.messages)]);
  await f.brain.run(f.store.claim(1)!);
  assert.equal(f.store.actions().length, 0);
});

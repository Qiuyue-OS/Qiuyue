import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call, getCurrentTools, toToolDeclaration, type Message } from '@earendil-works/pi-ai';
import { createDiscordRegistration, DISCORD_MANIFEST } from '../../packages/discord/index.js';
import { createTelegramApp, createTelegramRegistration, TELEGRAM_MANIFEST } from '../../packages/telegram/index.js';
import { estimateTokens, textTokens } from '../../src/context.js';
import { event, fixture, makeTestAppInstance } from '../helpers/runtime.js';

const common = ['getChat', 'sendMessage', 'sendPhoto', 'sendSticker', 'sendVoice', 'sendDocument', 'sendVideo', 'setMessageReaction'];
const heavy = 'telegram_main__answerInlineQuery';
const payload = { inline_query_id: 'query-1', results: [] };

const chatPackages = [createDiscordRegistration(), createTelegramRegistration()];

function withChatPackages() {
  const f = fixture();
  const { apps } = f.cfg;
  apps.discord_main = {
    app: 'discord',
    enabled: false,
    accountId: '1234567890123456789',
    tokenEnv: 'DISCORD_BOT_TOKEN',
    tools: { allow: '*', deny: ['bulkDeleteMessages', 'deleteMessage', 'createWebhook', 'executeWebhook'] },
    settings: structuredClone(DISCORD_MANIFEST.defaults ?? {}),
  };
  apps.telegram_main = {
    app: 'telegram',
    enabled: false,
    accountId: '123456789',
    tokenEnv: 'TELEGRAM_BOT_TOKEN',
    tools: { allow: '*', deny: ['deleteMessage', 'deleteMessages', 'banChatMember', 'logOut', 'close', 'setWebhook', 'deleteWebhook'] },
    settings: structuredClone(TELEGRAM_MANIFEST.defaults ?? {}),
  };
  return f;
}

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
  const f = withChatPackages();
  t.after(() => f.store.close());
  f.cfg.model = {
    provider: 'test', id: 'accounts', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  const first = f.cfg.apps.telegram_main!;
  first.enabled = true;
  first.tools = { allow: ['answerInlineQuery', 'getChat', 'sendVoice'], deny: ['sendVoice'] };
  f.cfg.apps.telegram_other = { ...first, accountId: '202', tools: { allow: ['answerInlineQuery'], deny: [] } };
  f.restart(chatPackages);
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
  const f = withChatPackages();
  t.after(() => f.store.close());
  f.cfg.model = {
    provider: 'test', id: 'other-results', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  f.cfg.apps.telegram_main!.enabled = true;
  f.cfg.apps.discord_main!.enabled = true;
  f.cfg.memory.recentEvents = 0;
  f.restart(chatPackages);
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
      const f = withChatPackages(), s = f.store;
      t.after(() => s.close());
      f.cfg.apps.telegram_main!.enabled = true;
      f.cfg.apps.discord_main!.enabled = true;
      f.cfg.model = {
        provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
        apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
      };
      f.cfg.memory.recentEvents = 1;
      f.restart(chatPackages);
      // Keep the same space for the observation, results and next delta as the
      // system prompt changes. The smaller batches fit in 4,400 tokens.
      const requested = f.tools.current().find(tool => tool.name === heavy)!;
      const header = textTokens(f.brain.agent.state.systemPrompt) + estimateTokens([...f.tools.declared(), requested].map(toToolDeclaration));
      f.cfg.limits.contextTokens = header + 4_400 + f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens;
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
        assert.ok(!s.revisionReach(id).activityEvidence?.sourceIds.includes(id), 'the write preceded presentation');
      }
      const lookups = s.visibleHistory().messages.map(row => row.message).filter(m => m.role === 'toolResult' && m.toolName === 'find_tools');
      assert.equal(lookups.length, 1);
      assert.equal(lookup(lookups as Message[]).tools[0].status, expected);
      assert.equal(s.visibleHistory().messages.filter(m => m.message.role === 'toolResult' && m.message.toolCallId === 'act').length, 1);
    });
  }
}

test('late activity growth defers only the unaffordable new schema, including after restart', async t => {
  const f = withChatPackages();
  t.after(() => f.store.close());
  f.cfg.apps.telegram_main!.enabled = true;
  f.cfg.apps.discord_main!.enabled = true;
  f.cfg.model = {
    provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  f.restart(chatPackages);
  const prior = 'telegram_main__getFile';
  event(f.store, 'load a small tool');
  f.faux.setResponses([answer(call('find_tools', { names: [prior] })), answer('ready')]);
  await f.brain.run(f.store.claim(1)!);
  // Keep the available space independent of the default chat catalog.
  const requested = f.tools.current().find(tool => tool.name === heavy)!;
  const header = textTokens(f.brain.agent.state.systemPrompt) + estimateTokens([...f.tools.declared(), requested].map(toToolDeclaration));
  f.cfg.limits.contextTokens = header + 4400 + f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens;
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
  f.restart(chatPackages);
  event(f.store, 'verify saved declarations');
  f.faux.setResponses([ctx => check(ctx.messages)]);
  await f.brain.run(f.store.claim(1)!);
  assert.equal(f.store.actions().length, 0);
});

for (const mode of ['no-restart', 'restart', 'pause-resume', 'idle-compact', 'restart-with-send15'] as const) {
  test(`final-turn (maxTurnsPerRun=16) find_tools loaded receipt stays consistent across ${mode} without duplicate dispatch`, async t => {
    const fileTool = 'telegram_main__getFile';
    const { f, requests } = await telegram(t, '*');
    f.cfg.limits.maxTurnsPerRun = 16;
    if (mode === 'idle-compact') {
      f.faux.setResponses([answer('Warmup before long turn')]);
      await f.brain.run(f.store.claim(20)!);
      event(f.store, 'Start 16-turn thought');
    }
    f.faux.setResponses([
      ...Array.from({ length: 14 }, (_, i) => answer(call('set_activity', { activity: `step-${i + 1}` }))),
      mode === 'restart-with-send15'
        ? answer([
            call('telegram_main__sendMessage', { chat_id: 777, text: 'turn-15 hello' }),
            call('set_activity', { activity: 'step-15' }),
          ])
        : answer(call('set_activity', { activity: 'step-15' })),
      answer(call('find_tools', { names: [fileTool] }, { id: 'load_turn16' })),
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(f.faux.state.callCount, mode === 'idle-compact' ? 17 : 16);
    assert.ok(getCurrentTools(f.brain.agent.state.messages.filter(m => m.role !== 'observation') as Message[]).some(tool => tool.name === fileTool));

    if (mode === 'restart' || mode === 'restart-with-send15') {
      f.restart(chatPackages);
    } else if (mode === 'pause-resume') {
      f.store.setSetting('paused', true);
      f.store.bumpGeneration(true);
      f.store.setSetting('paused', false);
      f.store.bumpGeneration(true);
    } else if (mode === 'idle-compact') {
      f.cfg.compaction.idleRatio = 0.001;
      f.cfg.compaction.keepRecentTokens = 2000;
      f.faux.setResponses([answer('Idle summary keeping recent turns')]);
      await f.brain.consolidate();
    }

    event(f.store, 'Use loaded tool on next thought');
    let declaredOnNext = false;
    let directCallOk = false;
    f.faux.setResponses([
      ctx => {
        declaredOnNext = getCurrentTools(ctx.messages).some(tool => tool.name === fileTool);
        // Ensure no duplicate toolsAdded declarations for the same tool across consecutive thoughts.
        const addedEntries = ctx.messages
          .filter((m): m is Extract<Message, { role: 'system' }> => m.role === 'system')
          .flatMap(m => m.toolsAdded ?? [])
          .filter(tool => tool.name === fileTool);
        assert.equal(addedEntries.length, 1, 'tool must be declared once without duplicates');
        return answer(call(fileTool, { file_id: 'file-1' }, { id: 'use_file' }));
      },
      ctx => {
        const res = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'use_file');
        directCallOk = Boolean(res?.role === 'toolResult' && !res.isError);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(declaredOnNext, true, 'loaded tool must be declared on the next thought');
    assert.equal(directCallOk, true, 'direct call must succeed without re-running find_tools');
    assert.equal(requests.filter(r => r.method === 'getFile').length, 1);
    assert.equal(
      requests.filter(r => r.method === 'sendMessage').length,
      mode === 'restart-with-send15' ? 1 : 0,
      'earlier sendMessage must never duplicate across restart',
    );
  });
}

test('final-turn find_tools respects permission tightening and insufficient context budget across restart', async t => {
  const fileTool = 'telegram_main__getFile';
  // 1. Permission tightening after final-turn load: restarting with getFile denied removes it cleanly.
  {
    const f = withChatPackages();
    t.after(() => f.store.close());
    f.cfg.model = {
      provider: 'test', id: 'perm-tighten', api: 'openai-completions', baseUrl: 'https://model.example/v1',
      apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
    };
    f.cfg.limits.contextTokens = 128_000;
    f.cfg.limits.maxTurnsPerRun = 1;
    f.cfg.apps.telegram_main!.enabled = true;
    f.cfg.apps.telegram_main!.tools = { allow: '*', deny: ['deleteMessage'] };
    f.restart(chatPackages);
    event(f.store, 'Load getFile on turn 1');
    f.faux.setResponses([answer(call('find_tools', { names: [fileTool] }))]);
    await f.brain.run(f.store.claim(20)!);
    assert.ok(f.tools.declared().some(tool => tool.name === fileTool));
    // Tighten permissions to deny getFile and restart.
    f.cfg.apps.telegram_main!.tools = { allow: '*', deny: ['deleteMessage', 'getFile'] };
    f.cfg.limits.maxTurnsPerRun = 4;
    f.restart(chatPackages);
    event(f.store, 'Try denied tool after restart');
    let declaredAfterDeny = true;
    let deniedCallErrored = false;
    f.faux.setResponses([
      ctx => {
        declaredAfterDeny = getCurrentTools(ctx.messages).some(tool => tool.name === fileTool);
        return answer(call(fileTool, { file_id: 'file-denied' }, { id: 'try_denied' }));
      },
      ctx => {
        const res = ctx.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'try_denied');
        deniedCallErrored = Boolean(res?.role === 'toolResult' && res.isError);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(declaredAfterDeny, false, 'denied tool must not stay declared after permission tightening');
    assert.equal(deniedCallErrored, true);
    assert.equal(f.store.actions().length, 0);
  }
  // 2. Insufficient context budget on final turn: deferred tool stays deferred and undeclared after restart.
  {
    const { f, requests } = await telegram(t, ['answerInlineQuery', 'getChatMember'], 64_000);
    f.cfg.limits.maxTurnsPerRun = 1;
    f.faux.setResponses([answer(call('find_tools', { names: [heavy, small] }))]);
    await f.brain.run(f.store.claim(20)!);
    f.restart(chatPackages);
    event(f.store, 'Check final-turn budget deferral after restart');
    let namesAfterRestart: string[] = [];
    let receiptStatuses: [string, string][] = [];
    f.faux.setResponses([
      ctx => {
        namesAfterRestart = getCurrentTools(ctx.messages).map(tool => tool.name);
        receiptStatuses = lookup(ctx.messages).tools.map((item: any) => [item.name, item.status]);
        return answer('Done');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.deepEqual(receiptStatuses, [[heavy, 'deferred'], [small, 'loaded']]);
    assert.equal(namesAfterRestart.includes(heavy), false, 'over-budget deferred tool must not be declared after restart');
    assert.equal(namesAfterRestart.includes(small), true, 'fitting tool from same final turn must stay declared after restart');
    assert.equal(requests.length, 0);
  }
});

test('Telegram fits beside other chat Apps, shrinks upfront schemas, and loads a permitted rare tool on the next request', async t => {
  const f = withChatPackages();
  t.after(() => f.store.close());
  f.cfg.apps.telegram_main!.enabled = true;
  f.cfg.apps.discord_main!.enabled = true;
  f.cfg.model = {
    provider: 'test', id: 'mixed-chat', api: 'openai-completions', baseUrl: 'https://model.example/v1',
    apiKeyEnv: 'TEST_KEY', input: ['text', 'image'], contextWindow: 128_000, maxTokens: 32_768,
  };
  f.restart(chatPackages);
  const telegram = (messages: Message[]) => getCurrentTools(messages)
    .map(tool => tool.name).filter(name => name.startsWith('telegram_main__')).sort();
  const rare = 'telegram_main__getChatMember', denied = 'telegram_main__deleteMessage';
  const upfrontTokens = estimateTokens(
    f.tools.declared().filter(tool => tool.name.startsWith('telegram_main__')).map(toToolDeclaration),
  );
  const requests: string[][] = [];
  event(f.store);
  f.faux.setResponses([
    context => {
      requests.push(telegram(context.messages));
      return answer(call('find_tools', { names: [rare, denied] }));
    },
    context => { requests.push(telegram(context.messages)); return answer('Ready.'); },
  ]);
  await f.brain.run(f.store.claim(20)!);
  const common = ['getChat', 'sendDocument', 'sendMessage', 'sendPhoto', 'sendSticker', 'sendVideo', 'sendVoice', 'setMessageReaction']
    .map(name => 'telegram_main__' + name);
  assert.deepEqual(requests, [common, [...common, rare].sort()]);
  assert.equal(f.store.actions().length, 0);

  f.cfg.model.deferredTools = 'never';
  f.restart(chatPackages);
  const allTelegram = f.tools.declared().filter(tool => tool.name.startsWith('telegram_main__'));
  const upfront = allTelegram.map(tool => tool.name);
  assert.ok(upfront.includes(rare));
  assert.ok(!upfront.includes(denied));
  assert.equal(f.tools.deferred().length, 0);
  const allTokens = estimateTokens(allTelegram.map(toToolDeclaration));
  assert.ok(upfrontTokens < allTokens * 0.15, `expected deferred Telegram upfront schema tokens (${upfrontTokens}) to be <15% of full (${allTokens})`);
});

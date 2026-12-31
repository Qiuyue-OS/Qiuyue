import { legacyV04 } from './legacy-v04/store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { buildRestRecord } from '../src/brain-observation.js';
import { textTokens } from '../src/context.js';
import { ChatRecord, observationText, type ChatRecordFormatter } from '../src/record.js';
import { LifeRuntime } from '../src/runtime.js';
import { eventRef, Store } from '../src/store.js';
import { resolveEventImage, type ToolImage } from '../src/tool-runtime.js';
import { localChatRecordFormatter } from '../packages/local-chat/index.js';
import { discordChatRecordFormatter } from '../packages/discord/record.js';
import { qqBotChatRecordFormatter } from '../packages/qq-bot/record.js';
import { telegramChatRecordFormatter } from '../packages/telegram/record.js';
import { event, fixture } from './helpers.js';

test('five event spellings agree only on a unique, retained event', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const source = event(store);
  const digits = source.id.slice(2, 10);
  const short = [`#${digits}`, digits, `e:${digits}`];
  for (const ref of [...short, source.id, `e:${digits}-invented`]) assert.equal(store.resolve(ref), source.id);
  for (const ref of [`e:${digits}1`, `e:${digits.slice(1)}`]) assert.equal(store.event(store.resolve(ref)), undefined);
  const other = event(store);
  const collision = `e:${digits}-other`;
  store.db.prepare('UPDATE events SET id=? WHERE id=?').run(collision, other.id);
  for (const ref of short) assert.throws(() => store.resolve(ref), /ambiguous/);
  for (const id of [source.id, collision]) assert.equal(store.resolve(id), id);
  legacyV04(store).forget(collision);
  legacyV04(store).forget(source.id);
  for (const ref of short) assert.throws(() => store.resolve(ref), /deleted/);
  assert.throws(() => store.resolve('e:00000000'), /does not exist/);
});

function image(index: number, fail = false): ToolImage {
  return {
    label: `Image ${index}`, autoView: false, unavailable: 'Image unavailable', deferred: 'Deferred',
    load: () => fail ? undefined : {
      data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'),
      mimeType: 'image/png',
    },
  };
}

test('only a single event image can be opened without a selector', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { id } = event(store);
  const plugins = { images: () => [image(0)] };
  assert.equal((await resolveEventImage(store, plugins, { id }).load()).mimeType, 'image/png');
  assert.throws(() => resolveEventImage(store, plugins, { id, index: 0, url: 'https://example.org/image' }), /index.*url/);
  assert.throws(() => resolveEventImage(store, { images: () => [] }, { id }), /no .*image/i);
  plugins.images = () => [image(0), image(1), image(2)];
  assert.throws(() => resolveEventImage(store, plugins, { id }), /3 images.*0 to 2/);
  assert.equal(resolveEventImage(store, plugins, { id, index: 2 }).label, 'Image 2');
});

test('a review reads three short e: references, reopens the originals, saves six memories and stays finished', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  f.cfg.memory.reflectionEveryEvents = 3;
  f.cfg.memory.revisitBatch = 0;
  f.cfg.compaction.idleAfterMs = 0;
  const events = [1, 2, 3].map(i => event(f.store, `Photo ${i}`));
  f.store.acknowledge(f.store.claim(3)!.batchId);
  t.mock.method(f.plugins, 'images', (item: { id: string }) => events.some(e => e.id === item.id) ? [image(0)] : []);
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  t.after(async () => { await runtime.stop(); f.store.close(); });
  let pictures = 0;
  f.reviewFaux.setResponses([
    answer(call('read_chat_record', { conversation: events[0]!.source!.conversation! })),
    answer(events.map(e => call('view_event_image', { id: e.id.slice(0, 10) }))),
    answer(events.map(e => call('view_event_image', { id: eventRef(e.id), index: 0 }))),
    ctx => {
      pictures = ctx.messages.filter(m => m.role === 'toolResult' && m.toolName === 'view_event_image'
        && !m.isError && m.content.some(block => block.type === 'image')).length;
      return answer(Array.from({ length: 6 }, (_, i) => call('remember', {
        kind: 'experience', content: `Detail ${i}`, sources: [eventRef(events[i % 3]!.id)],
      })));
    },
    answer('Finished'),
  ]);
  runtime.start(); await runtime.idle();
  assert.equal(f.store.status().memories, 6);
  assert.deepEqual(f.store.logs(100).filter(log => log.kind === 'review_stopped'), []);
  assert.equal(f.store.logs(100).filter(log => log.kind === 'review_finished').length, 1);
  assert.equal(pictures, 6);
  assert.equal(f.store.setting('reflectionWatermark', 0), 3);
  t.mock.timers.tick(600_001);
  await runtime.tick(); await runtime.idle();
  assert.equal(f.reviewFaux.state.callCount, 5);
  assert.equal(f.store.logs(100).filter(log => log.kind === 'review_started').length, 1);
});

for (const retry of ['same image', 'different event', 'different index'] as const) {
  test(`a failed image load matches the resolved event and index on retry (${retry})`, async t => {
    const f = fixture();
    t.after(() => f.store.close());
    const first = event(f.store), other = event(f.store);
    let failed = true;
    t.mock.method(f.plugins, 'images', (item: { id: string }) => {
      if (item.id !== first.id && item.id !== other.id) return [];
      const images = [image(0, failed)];
      failed = false;
      if (retry === 'different index') images.push(image(1));
      return images;
    });
    const prompt = f.store.receive({ key: 'review', kind: 'memory_maintenance', at: Date.now(), text: 'Review', payload: {} }, true)!;
    const errors: boolean[] = [];
    f.reviewFaux.setResponses([
      answer(call('view_event_image', { id: eventRef(first.id), ...(retry !== 'same image' && { index: 0 }) })),
      answer(call('view_event_image', { id: retry === 'different event' ? other.id : first.id, index: retry === 'different index' ? 1 : 0 })),
      ctx => {
        for (const m of ctx.messages) if (m.role === 'toolResult') errors.push(m.isError);
        return answer('Finished');
      },
    ]);
    const review = f.reviewer.review({ batchId: 'test', events: [prompt] });
    if (retry === 'same image') await review;
    else await assert.rejects(review, /Unresolved review lookups: view_event_image/);
    assert.deepEqual(errors, [true, false]);
  });
}

test('a corrected event or media lookup can use another spelling of its event', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  const { id } = event(f.store);
  const media = f.reviewTools.current().find(tool => tool.name === 'view_event_media')!;
  t.mock.method(media, 'execute', async () => ({ content: [{ type: 'text', text: 'Heard' }], details: {} }));
  f.reviewFaux.setResponses([
    answer([call('read_event', { id: eventRef(id), offset: -1 }), call('view_event_media', { id, from: -1 })]),
    answer([call('read_event', { id }), call('view_event_media', { id: id.slice(2, 10), index: 0 })]),
    ctx => {
      assert.deepEqual(ctx.messages.filter(m => m.role === 'toolResult').map(m => m.isError), [true, true, false, false]);
      return answer('Done');
    },
  ]);
  await f.reviewer.review({ batchId: 'test', events: [event(f.store, 'Review')] });
});

test('an ambiguous short lookup stays unresolved after reading one full event ID', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  const { id } = event(f.store);
  const collision = event(f.store);
  f.store.db.prepare('UPDATE events SET id=? WHERE id=?').run(`${id.slice(0, 10)}-other`, collision.id);
  f.reviewFaux.setResponses([
    answer(call('read_event', { id: id.slice(0, 10) })),
    answer(call('read_event', { id })),
    ctx => {
      const reads = ctx.messages.filter(m => m.role === 'toolResult');
      assert.deepEqual(reads.map(m => m.isError), [true, false]);
      assert.match(JSON.stringify(reads[0]!.content), /ambiguous/);
      return answer('Done');
    },
  ]);
  await assert.rejects(f.reviewer.review({ batchId: 'test', events: [event(f.store, 'Review')] }), /Unresolved review lookups: read_event/);
});

test('rest adds IDs to third-party message headers only, preserving quotes, typed tags and notices', t => {
  const f = fixture();
  t.after(() => f.store.close());
  const conversation = 'example:900:group:100';
  const from = Date.now();
  let at = from;
  const receive = (kind: string, text: string, messageId?: string, own = false) => f.store.receive({
    key: String(at), kind, at: at++, text, payload: {},
    source: { platform: 'example', instance: 'chat', accountId: '900', conversation, conversationType: 'group',
      actor: 'example:user:456', actorName: 'Lin', messageId, own, addressed: false, attention: 'normal' },
  }, true)!;
  const first = receive('message', 'Hello', '123');
  const ref = eventRef(first.id);
  const reply = receive('message', `[reply to ${ref}] typed ${ref} [message_id 5]\n  ↳ reacted to ${ref}`, '-42');
  const reaction = receive('notice:reaction', `reacted to ${ref}`, '123');
  const recall = receive('notice:recall', `recalled ${ref}`, '123');
  const missing = receive('message', `typed 21:04 ${ref} Lin: example`);
  const own = receive('message', 'My message', '789', true);
  // An independently installed formatter only knows about the existing observation mode.
  const formatter: ChatRecordFormatter = {
    platform: 'example',
    create: ctx => ({
      title: () => 'Record', heading: () => 'Chat', legend: () => 'Lin=456',
      render: events => ({
        lines: events.map(item => {
          const speaker = item.source?.own ? 'me' : ctx.observed ? 'Lin (456)' : 'Lin';
          const tag = ctx.observed && item.source?.messageId ? ` [message_id ${item.source.messageId}]` : '';
          return `21:04 ${eventRef(item.id)}${tag} ${speaker}: ${item.text}`;
        }),
      }),
    }),
  };
  t.mock.method(f.plugins, 'recordFormatters', () => [formatter]);
  const payload = { chats: [{ conversation, from, messages: 4, notices: 2 }], until: at };
  const rest = buildRestRecord({ store: f.store, tools: f.tools, contextTokens: 4000, payload, faces: {} });
  assert.ok(observationText(f.store, [first], {}, 2000, [formatter]).includes(`21:04 ${ref} [message_id 123] Lin (456): Hello`));
  assert.deepEqual(rest.split('\n').slice(1), [
    'Lin=456',
    `21:04 ${ref} [message_id 123] Lin: Hello`,
    `21:04 ${eventRef(reply.id)} [message_id -42] Lin: [reply to ${ref}] typed ${ref} [message_id 5]`,
    `  ↳ reacted to ${ref}`,
    `21:04 ${eventRef(reaction.id)} Lin: reacted to ${ref}`,
    `21:04 ${eventRef(recall.id)} Lin: recalled ${ref}`,
    `21:04 ${eventRef(missing.id)} Lin: typed 21:04 ${ref} Lin: example`,
    `21:04 ${eventRef(own.id)} [message_id 789] me: My message`,
  ]);
  assert.ok(textTokens(rest) <= 1000);
});

test('rest preserves an existing formatter tag and matches the generic observation tag', t => {
  const f = fixture();
  t.after(() => f.store.close());
  const item = f.store.receive({
    key: 'already-tagged', kind: 'message', at: Date.now(), text: 'Hello', payload: {},
    source: { platform: 'qq', instance: 'qq_main', accountId: '900', conversation: 'qq:900:group:100',
      conversationType: 'group', actor: 'qq:user:7', messageId: '456', own: false, addressed: false, attention: 'normal' },
  }, true)!;
  const tag = `${eventRef(item.id)} [message_id 456]`;
  // The fixture App includes IDs even on compact records. An empty formatter list uses the generic session.
  for (const formatters of [f.plugins.recordFormatters(), []]) {
    assert.ok(observationText(f.store, [item], {}, 2000, formatters).includes(tag));
    const page = new ChatRecord(f.store, item.source!.conversation!, {}, undefined, undefined, formatters).page(item.at, 1);
    assert.equal(page.text.includes(tag), formatters.length > 0);
    const record = new ChatRecord(f.store, item.source!.conversation!, {}, 'rest', undefined, formatters);
    const { text } = record.span(item.at, item.at, 1000);
    assert.ok(text.includes(tag));
    assert.equal(text.match(/\[message_id /g)?.length, 1);
  }
});

test('rest leaves colliding event headers untagged and charges message IDs before trimming lines', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const conversation = 'example:900:group:100';
  const receive = (at: number) => store.receive({
    key: String(at), kind: 'message', at, text: 'Hello', payload: {},
    source: { platform: 'example', instance: 'chat', accountId: '900', conversation, conversationType: 'group',
      messageId: String(at).repeat(60), own: false, addressed: false, attention: 'normal' },
  }, true)!;
  const first = receive(1), second = receive(2);
  const record = new ChatRecord(store, conversation, {}, 'rest');
  const full = record.span(1, 2, 1000);
  const budget = textTokens(full.text) - 1;
  const evidence = { events: new Set<string>(), actionSources: new Set<string>() };
  const trimmed = record.span(1, 2, budget, evidence);
  assert.ok(textTokens(trimmed.text) <= budget);
  assert.ok(trimmed.text.includes(`${eventRef(second.id)} [message_id ${second.source!.messageId}]`));
  assert.deepEqual([...evidence.events], [second.id]);
  store.db.prepare('UPDATE events SET id=? WHERE id=?').run(`${first.id.slice(0, 10)}-other`, second.id);
  const ambiguous = record.span(1, 2, 1000);
  assert.equal(ambiguous.omitted, 0);
  assert.doesNotMatch(ambiguous.text, /\[message_id /);
});

test('rest records keep observation message IDs, compact names and line limits inside a shared budget', async t => {
  const f = fixture();
  t.after(() => f.store.close());
  const formatters = [localChatRecordFormatter, telegramChatRecordFormatter, discordChatRecordFormatter, qqBotChatRecordFormatter];
  t.mock.method(f.plugins, 'recordFormatters', () => formatters);
  const latest: string[] = [];
  const from = Date.now() - 100_000;
  const chats = formatters.map(({ platform }) => {
    const conversation = `${platform}:900:group:100`;
    const messages = 20;
    for (let i = 0; i < messages; i++) {
      const messageId = String(100 + i);
      const item = f.store.receive({
        key: `${platform}:${i}`, at: from + i, text: '茶'.repeat(320), kind: 'message', payload: {},
        source: { platform, instance: 'chat', accountId: '900', conversation, conversationType: 'group',
          actor: `${platform}:user:7`, actorName: 'Lin', messageId, own: false, addressed: false, attention: 'normal' },
      }, true)!;
      if (i === messages - 1) {
        latest.push(item.id);
        const observed = observationText(f.store, [item], {}, 2000, formatters);
        assert.ok(observed.includes(`${eventRef(item.id)} [message_id ${messageId}] Lin(7):`));
        const page = new ChatRecord(f.store, conversation, {}, undefined, undefined, formatters).page(from, 50);
        assert.doesNotMatch(page.text, /\[message_id /);
      }
    }
    return { conversation, from, messages, notices: 0 };
  });
  const contextTokens = 4_500 * chats.length;
  const evidence = { events: new Set<string>(), actionSources: new Set<string>() };
  const text = buildRestRecord({ store: f.store, tools: f.tools, contextTokens, payload: { chats, until: Date.now() }, faces: {}, evidence });
  assert.equal(text.match(/\[message_id 119\] Lin: 茶{300}… \[\+20 chars/g)?.length, chats.length);
  for (const { platform } of formatters) assert.ok(text.includes(`Lin=${platform}:user:7`));
  assert.doesNotMatch(text, /Lin\(7\)|message_id 100/);
  assert.equal(text.match(/read_chat_record from=/g)?.length, chats.length);
  assert.ok(textTokens(text) <= contextTokens / 4, `Record used ${textTokens(text)} tokens`);
  assert.equal(evidence.events.size, text.match(/\[message_id /g)?.length);
  f.brain.thought.lifeOnly = false;
  const read = f.tools.current().find(tool => tool.name === 'read_event')!;
  for (const id of latest) {
    assert.ok(text.includes(`${eventRef(id)} [message_id 119] Lin:`));
    const result = (await read.execute('read', { id: eventRef(id) })).content[0]!;
    assert.ok(result.type === 'text');
    assert.equal(JSON.parse(result.text).message_id, '119');
  }
});

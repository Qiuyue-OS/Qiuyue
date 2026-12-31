import { legacyV04 } from './legacy-v04/store.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call, type FauxResponseFactory, type Message } from '@earendil-works/pi-ai';
import { HEALTHY } from '../src/attention-health.js';
import { createWebReaderApp } from '../src/apps/web-reader/index.js';
import { contextIdentity } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { event, fixture, textMsg } from './helpers.js';

const picture = Buffer.from('synthetic refused content');
const marker = picture.toString('base64');
const page = (id: string) => call('read_webpage', { url: 'https://example.invalid/' + id }, { id });
const send = (text: string) => call('qq_main__send_group_msg', { group_id: 100, message: textMsg(text) });
const filter = '400: ' + JSON.stringify({ error: { code: 'content_filter', message: 'Private diagnostic' } });
const rejected = (errorMessage = filter) => answer('', { stopReason: 'error', errorMessage });
const results = (messages: Message[]) => messages.filter(m => m.role === 'toolResult');
const note = /provider refused.*left out.*without it.*elsewhere/i;

function setup(t: TestContext, file = ':memory:') {
  const reads: string[] = [];
  const f = fixture(undefined, new Store(file), undefined, () => [createWebReaderApp({
    fetchUrl: async url => {
      reads.push(url);
      return { url, type: 'text/plain', data: Buffer.from(url.includes('safe') ? 'Available page ' + url : marker) };
    },
  })]);
  f.cfg.limits.batchSize = 1;
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer, () => 0);
  const close = async () => { if (f.store.db.isOpen) { await runtime.stop(); f.store.close(); } };
  t.after(close);
  const requests: Message[][] = [];
  function provider(decide: (request: number) => ReturnType<typeof answer>, refusal = filter, review = false) {
    const respond: FauxResponseFactory = context => {
      requests.push(structuredClone(context.messages));
      return JSON.stringify(context).includes(marker) ? rejected(refusal) : decide(requests.length);
    };
    (review ? f.reviewFaux : f.faux).setResponses(Array(24).fill(respond));
  }
  return {
    ...f, runtime, requests, reads, provider, close,
    saved: () => f.store.loadContext(contextIdentity(f.cfg, f.tools)),
    logs: (kind: string) => f.store.logs(300).filter(entry => entry.kind === kind).map(entry => entry.data),
    async tick() { await runtime.tick(); await runtime.idle(); },
    async start() { runtime.start(); await runtime.idle(); },
  };
}

for (const image of [false, true]) {
  test('a refused ' + (image ? 'image' : 'webpage') + ' still gets one answer and leaves the next two messages healthy', async t => {
    const f = setup(t);
    const source = f.store.receive({ key: 'picture', kind: 'picture', at: Date.now(), text: 'Photo', payload: {} }, true)!;
    if (image) t.mock.method(f.plugins, 'images', (item: { id: string }) => item.id === source.id ? [{
      label: 'Private caption', unavailable: 'Missing', deferred: 'Later', autoView: false,
      load: () => ({ data: picture, mimeType: 'image/png' }),
    }] : []);
    const lookup = image ? call('view_event_image', { id: source.id }) : page('article');
    f.provider(i => answer(i === 1 ? lookup : send('Reply ' + i)));
    const first = event(f.store, 'Can you check this?');
    await f.start();
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.event(first.id)?.status, 'processed');
    for (const text of ['Second question', 'Third question']) { event(f.store, text); await f.tick(); }
    assert.deepEqual(f.sent.map(item => item.args.message), [3, 4, 5].map(i => textMsg('Reply ' + i)));
    assert.equal(f.store.dailyCalls(), 5);
    assert.deepEqual(f.store.attentionHealth(), HEALTHY);
    const before = results(f.requests[1]!)[0]!, after = results(f.requests[2]!)[0]!;
    assert.ok(JSON.stringify(before.content).includes(marker));
    assert.equal(before.content.some(block => block.type === 'image'), image);
    assert.equal(after.toolCallId, before.toolCallId);
    assert.equal(after.content.length, 1);
    assert.match(JSON.stringify(after.content), note);
    assert.ok(!JSON.stringify(f.requests.slice(2)).includes(marker));
    const traces = f.logs('lookup_content_omitted');
    assert.equal(traces.length, 1);
    assert.ok(JSON.stringify(traces).includes(lookup.name));
    assert.doesNotMatch(JSON.stringify(traces), /Private|example\.invalid|https:|content_filter/);
    assert.ok(!JSON.stringify(traces).includes(marker));
    if (!image) {
      assert.equal(f.reads.length, 1);
      const archived = () => f.store.db.prepare('SELECT id FROM context_records WHERE instr(message,?)').all(marker);
      assert.equal(archived().length, 1);
      const reading = f.store.recent(30).find(item => item.text.includes(marker))!;
      legacyV04(f.store).forget(reading.id);
      assert.equal(archived().length, 0);
    }
  });
}

test('a refused lookup beside a send preserves the exact receipt and never repeats the send', async t => {
  const f = setup(t);
  f.provider(i => i === 1 ? answer([send('Already sent'), page('article')]) : answer('Done'));
  event(f.store);
  await f.start();
  assert.equal(f.requests.length, 3);
  const [before, after] = [f.requests[1]!, f.requests[2]!].map(messages => results(messages).find(item => item.toolName.endsWith('send_group_msg'))!);
  assert.match(JSON.stringify(before), /success/);
  assert.deepEqual(after, before);
  assert.equal(f.sent.length, 1);
  assert.equal(f.reads.length, 1);
  assert.equal(f.store.actions().filter(a => a.status === 'success').length, 1);
  assert.match(JSON.stringify(f.saved()), note);
});

test('one recovery omits all unread lookups together and leaves an accepted result intact', async t => {
  const f = setup(t);
  f.provider(i => i === 1 ? answer(page('safe-first')) : i === 2 ? answer([page('article'), page('safe-second')]) : answer(send('Reply')));
  event(f.store);
  await f.start();
  assert.equal(f.requests.length, 4);
  const before = results(f.requests[2]!), after = results(f.requests[3]!);
  assert.deepEqual(after[0], before[0]);
  assert.equal(after.length, 3);
  for (const item of after.slice(1)) assert.match(JSON.stringify(item.content), note);
  assert.deepEqual(after.map(item => item.toolCallId), before.map(item => item.toolCallId));
  assert.equal(f.reads.length, 3);
  assert.equal(f.logs('lookup_content_omitted').length, 1);
  assert.equal((f.logs('lookup_content_omitted')[0] as { results: number }).results, 2);
});

test('a third refused batch ends the thought after six calls and saves only omission notes', async t => {
  const f = setup(t);
  f.cfg.limits.maxTurnsPerRun = null;
  f.provider(i => answer(page('article-' + i)));
  event(f.store);
  await f.start();
  assert.equal(f.store.dailyCalls(), 6);
  assert.equal(f.reads.length, 3);
  assert.equal(f.logs('lookup_content_omitted').length, 2);
  assert.equal(f.logs('thought_error').length, 1);
  assert.ok(!JSON.stringify(f.saved()).includes(marker));
  const pages = f.saved()!.messages.filter(m => m.role === 'toolResult');
  assert.equal(pages.length, 3);
  for (const item of pages) assert.match(JSON.stringify(item.content), note);
});

test('a marker in the message takes just the original and isolated calls', async t => {
  const f = setup(t);
  f.provider(() => answer('No'));
  const bad = event(f.store, marker);
  await f.start(); await f.tick(); await f.tick();
  assert.equal(f.store.event(bad.id)?.status, 'quarantined');
  assert.equal(f.store.dailyCalls(), 2);
  assert.equal(f.logs('lookup_content_omitted').length, 0);
  assert.deepEqual(f.store.attentionHealth(), { ...HEALTHY, quarantined: 1 });
});

test('restart after a failed recovery restores the note and the next message succeeds', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'life.sqlite');
  const first = setup(t, file);
  first.provider(i => i === 1 ? answer(page('article')) : rejected());
  event(first.store);
  await first.start();
  assert.equal(first.logs('thought_error').length, 1);
  assert.ok(!JSON.stringify(first.saved()).includes(marker));
  assert.equal(first.store.dailyCalls(), 3);
  await first.close();
  const next = setup(t, file);
  next.provider(() => answer(send('After restart')));
  event(next.store);
  await next.start();
  assert.equal(next.sent.length, 1);
  assert.match(JSON.stringify(next.requests[0]), note);
});

test('two innocent messages reset an already refused saved context once and both get answers', async t => {
  const f = setup(t);
  event(f.store, 'Earlier conversation');
  f.faux.setResponses([answer(page('article')), answer('Earlier note')]);
  await f.brain.run(f.store.claim(1)!);
  assert.ok(JSON.stringify(f.saved()).includes(marker));
  f.runtime.brain = f.restart();
  f.provider(i => answer(send('Reply ' + i)));
  const first = event(f.store, 'First question'), second = event(f.store, 'Second question');
  await f.start(); await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.store.event(second.id)?.status, 'processed');
  assert.equal(f.store.event(first.id)?.status, 'pending');
  assert.equal(f.logs('working_context_reset').length, 1);
  assert.ok(!JSON.stringify(f.saved()).includes(marker));
  await f.tick();
  event(f.store, 'Third question'); await f.tick();
  assert.equal(f.store.event(first.id)?.status, 'processed');
  assert.equal(f.requests.length, 7);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.store.attentionHealth(), HEALTHY);
  assert.equal(f.store.failureStreak(), null);
});

test('a previously unread result is replaced even when the new thought completes no turn', async t => {
  const f = setup(t);
  f.cfg.limits.maxTurnsPerRun = 1;
  event(f.store, 'Look it up');
  f.faux.setResponses([answer(page('article'))]);
  await f.start();
  assert.ok(JSON.stringify(f.saved()).includes(marker));
  f.runtime.brain = f.restart();
  f.cfg.limits.maxTurnsPerRun = 3;
  f.provider(i => i === 2 ? rejected() : answer(send('After isolation')));
  const next = event(f.store, 'Another question');
  await f.tick();
  assert.equal(f.store.event(next.id)?.status, 'pending');
  assert.ok(!JSON.stringify(f.saved()).includes(marker));
  assert.match(JSON.stringify(f.saved()), note);
  await f.tick();
  assert.equal(f.store.event(next.id)?.status, 'processed');
  assert.equal(f.requests.length, 3);
  assert.equal(f.reads.length, 1);
});

test('an unspecific 400 adds one fresh attempt per streak, restores the identical checkpoint and backs off', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = setup(t);
  event(f.store, 'Prior checkpoint');
  f.faux.setResponses([answer('Saved reply')]);
  await f.brain.run(f.store.claim(1)!);
  const raw = () => f.store.db.prepare('SELECT * FROM working_context').get();
  const old = raw(), messages = JSON.stringify(f.brain.agent.state.messages);
  f.provider(() => rejected('400: unsupported parameter'));
  for (const text of ['one', 'two', 'three']) event(f.store, text);
  await f.start(); await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.requests.length, 5);
  assert.doesNotMatch(JSON.stringify(f.requests[4]), /Prior checkpoint/);
  assert.deepEqual(raw(), old);
  assert.equal(JSON.stringify(f.brain.agent.state.messages), messages);
  for (const ms of [30_000, 60_000, 120_000]) {
    assert.equal(f.store.attentionHealth().resumesAt, Date.now() + ms);
    await f.tick();
    t.mock.timers.tick(ms); await f.tick();
  }
  assert.equal(f.requests.length, 7);
  assert.match(JSON.stringify(f.requests[6]), /Prior checkpoint/);
  assert.equal(f.store.attentionHealth().quarantined, 3);
  assert.deepEqual(raw(), old);
  assert.equal(f.logs('working_context_reset').length, 0);
});

test('a review can finish after refusal without counting an omitted page as read', async t => {
  const f = setup(t);
  f.cfg.memory.reflectionEveryEvents = 1;
  f.cfg.compaction.idleAfterMs = 0;
  // Only the requested page should contain the marker.
  f.cfg.memory.recentEvents = 0;
  const safe = event(f.store, 'Birds at the feeder'), hidden = event(f.store, marker, 200);
  for (let i = 0; i < 2; i++) f.store.acknowledge(f.store.claim(1)!.batchId);
  const chat = safe.source!.conversation!, other = hidden.source!.conversation!;
  f.provider(i => {
    if (i === 1) return answer(call('read_chat_record', { conversation: chat }));
    if (i === 2) return answer([call('remember', { kind: 'experience', title: 'Birds', content: 'Saw birds', importance: 6, sources: [safe.id] }), call('read_chat_record', { conversation: other })]);
    return answer('Finished');
  }, filter, true);
  await f.start();
  assert.equal(f.reviewFaux.state.callCount, 4);
  assert.equal(f.logs('review_finished').length, 1);
  assert.equal(f.store.setting('reflectionWatermark', 0), 2);
  assert.ok(f.store.reviewMark(chat) > safe.at);
  assert.ok(f.store.reviewMark(other) <= hidden.at);
  assert.equal(f.store.search('birds').length, 1);
  assert.equal(f.logs('lookup_content_omitted').length, 1);
});

test('three explicit content refusals let a harmless fourth message through without backoff', async t => {
  const f = setup(t);
  f.provider(() => answer(send('Harmless reply')));
  for (let i = 1; i <= 3; i++) event(f.store, marker + ' question ' + i);
  const good = event(f.store, 'Harmless question');
  await f.start();
  for (let i = 0; i < 6; i++) await f.tick();
  assert.equal(f.store.event(good.id)?.status, 'processed');
  assert.deepEqual(f.store.attentionHealth(), { ...HEALTHY, quarantined: 3 });
  assert.equal(f.sent.length, 1);
  assert.equal(f.requests.length, 8);
  assert.equal(f.logs('attention_health').length, 0);
});

test('a later unspecific 400 quoting a filter still backs off after explicit refusals', async t => {
  const f = setup(t);
  f.provider(() => answer('Done'));
  for (const text of ['one', 'two']) event(f.store, marker + text);
  await f.start(); await f.tick(); await f.tick(); await f.tick();
  assert.deepEqual(f.store.attentionHealth(), { ...HEALTHY, quarantined: 2 });
  f.provider(() => rejected('400: {"error":{"type":"bad_request","message":"Unknown parameter: content_filter"}}'));
  event(f.store, 'Next');
  await f.tick();
  assert.equal(f.store.attentionHealth().state, 'retrying');
  assert.equal(f.requests.length, 6);
});

for (const stop of ['operator', 'preemption', 'timeout', 'turn limit', 'daily limit'] as const) {
  test(stop + ' prevents another call during lookup recovery', async t => {
    const f = setup(t);
    if (stop === 'turn limit') f.cfg.limits.maxTurnsPerRun = 2;
    if (stop === 'daily limit') f.cfg.limits.modelCallsPerDay = 2;
    if (stop === 'timeout') {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      f.cfg.limits.runTimeoutMs = 50;
    }
    const source = event(f.store);
    let preparations = 0;
    const unsubscribe = f.store.subscribe(notice => {
      if (notice.kind !== 'trace' || notice.name !== 'context_budget' || ++preparations !== 3) return;
      if (stop === 'operator') f.runtime.cancelTask('thought');
      if (stop === 'timeout') t.mock.timers.tick(50);
      if (stop === 'preemption') {
        const next = event(f.store, 'Urgent');
        void f.brain.steer({ batchId: 'urgent', events: [{ ...next, source: { ...next.source!, addressed: true } }] });
      }
    });
    f.provider(i => answer(i === 1 ? page('article') : send('Too late')));
    await f.start();
    unsubscribe();
    assert.equal(f.requests.length, 2);
    assert.equal(f.faux.state.callCount, 2);
    assert.equal(f.store.dailyCalls(), 2);
    assert.equal(f.sent.length, 0);
    const settled = f.logs('thought_xray')[0] as { outcome: string; requestCount: number };
    assert.equal(settled.requestCount, 2);
    assert.equal(settled.outcome, stop === 'operator' ? 'interrupted' : stop === 'preemption' ? 'preempted' : 'error');
    assert.equal(f.store.event(source.id)?.status, stop === 'operator' ? 'pending' : 'processed');
    if (stop !== 'operator') {
      assert.ok(!JSON.stringify(f.saved()).includes(marker));
      assert.match(JSON.stringify(f.saved()), note);
    }
    if (stop === 'daily limit') assert.equal(f.store.attentionHealth().state, 'budget_exhausted');
    if (stop === 'timeout') assert.equal(f.store.attentionHealth().category, 'timeout');
  });
}

test('the recovery call can spend the final turn but cannot start a fourth request', async t => {
  const f = setup(t);
  f.cfg.limits.maxTurnsPerRun = 3;
  event(f.store);
  f.provider(i => answer(page(i === 1 ? 'article' : 'safe-final')));
  await f.start();
  assert.equal(f.requests.length, 3);
  assert.match(JSON.stringify(f.requests[2]), /last step in this thought/i);
  assert.equal(f.logs('thought_turn_limit').length, 1);
  assert.equal((f.logs('thought_xray')[0] as { outcome: string }).outcome, 'turn_limit');
  assert.equal(f.store.dailyCalls(), 3);
});

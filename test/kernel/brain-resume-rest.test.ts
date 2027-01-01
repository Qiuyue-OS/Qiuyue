import assert from 'node:assert/strict';
import test from 'node:test';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { parseRuntimeMessage } from '../../src/runtime-context.js';
import { deferred, event, fixture, textMsg } from '../helpers/runtime.js';

const goodnight = () => call('chat_main__send_message', { group_id: 100, message: textMsg('Good night') });

for (const order of ['before', 'after']) {
  test(`resume_rest ${order} a goodnight message closes the conversation in one turn and keeps the alarm`, async () => {
    const f = fixture();
    try {
      f.store.setSetting('lifeEnabled', true);
      const alarm = f.store.schedule('Breakfast', 'life', Date.now() + 3_600_000, [], true, { keywords: ['tea'] });
      event(f.store, 'More tea?');
      f.faux.setResponses([context => {
        const snapshot = context.messages.map(parseRuntimeMessage).find(frame => frame?.format === 'snapshot');
        assert.partialDeepStrictEqual(snapshot?.settings, { temporarilyAwakeIn: ['chat:900:group:100'] });
        const rest = call('resume_rest', {});
        return answer(order === 'before' ? [rest, goodnight()] : [goodnight(), rest]);
      }]);
      await f.brain.run(f.store.claim(10, true, true)!);
      assert.equal(f.faux.state.callCount, 1);
      assert.equal(f.sent.length, 1);
      assert.equal(f.store.actions()[0]?.status, 'success');
      assert.deepEqual(f.store.wakes(), [alarm]);
      const later = event(f.store, 'See you tomorrow');
      assert.deepEqual(f.store.restHeld().map(e => e.id), [later.id]);
    } finally { f.store.close(); }
  });
}

test('each new wake can end silently with resume_rest, even after repeated interruptions', async () => {
  const f = fixture();
  try {
    f.store.setSetting('lifeEnabled', true);
    f.store.schedule('Breakfast', 'life', Date.now() + 3_600_000, [], true, { people: ['chat:user:7'] });
    for (let n = 0; n < 5; n++) {
      event(f.store, 'Still awake?');
      f.faux.setResponses([answer(call('resume_rest', {}))]);
      const observation = f.store.claim(10, true, true)!;
      assert.deepEqual(f.store.temporarilyAwakeIn(), ['chat:900:group:100']);
      await f.brain.run(observation);
      assert.deepEqual(f.store.temporarilyAwakeIn(), []);
    }
    assert.equal(f.faux.state.callCount, 5);
    assert.equal(f.sent.length, 0);
  } finally { f.store.close(); }
});

test('resume_rest stays out of reviews and reports a missing rest to the main thought', async () => {
  const f = fixture();
  try {
    assert.ok(!f.reviewTools.current().some(tool => tool.name === 'resume_rest'));
    assert.ok(f.tools.declared().some(tool => tool.name === 'resume_rest'));
    event(f.store);
    f.faux.setResponses([
      answer(call('resume_rest', {})),
      context => {
        const result = context.messages.findLast(message => message.role === 'toolResult');
        assert.equal(result?.toolName, 'resume_rest');
        assert.equal(result?.isError, true);
        assert.match(JSON.stringify(result?.content), /no pending rest/i);
        return answer('I have no rest planned.');
      },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(f.faux.state.callCount, 2);
    assert.equal(f.store.wakes().length, 0);
  } finally { f.store.close(); }
});

test('resume_rest does not mask an unknown send outcome in the same batch', async () => {
  const f = fixture({ execute: async () => { throw new Error('receipt lost'); } });
  try {
    f.store.setSetting('lifeEnabled', true);
    f.store.schedule('Breakfast', 'life', Date.now() + 3_600_000, [], true, { people: ['chat:user:7'] });
    event(f.store, 'Good night');
    f.faux.setResponses([
      answer([goodnight(), call('resume_rest', {})]),
      context => {
        const delta = context.messages.map(parseRuntimeMessage).findLast(frame => frame?.format === 'delta');
        assert.deepEqual(delta?.settings, f.store.settings(), 'the next request clears temporary attention');
        return answer('Leave it unconfirmed.');
      },
    ]);
    await f.brain.run(f.store.claim(10, true, true)!);
    assert.equal(f.faux.state.callCount, 2);
    assert.deepEqual(f.store.actions().map(a => a.status), ['unknown']);
    assert.deepEqual(f.store.temporarilyAwakeIn(), []);
  } finally { f.store.close(); }
});

test('a decision to sleep cannot close a newly steered conversation it has not seen', async () => {
  const f = fixture();
  const deciding = deferred(), release = deferred();
  try {
    f.store.setSetting('lifeEnabled', true);
    f.store.schedule('Breakfast', 'life', Date.now() + 3_600_000, [], true, { keywords: ['awake'] });
    event(f.store, 'Still awake?', 100);
    f.faux.setResponses([
      async () => { deciding.resolve(); await release.promise; return answer(call('resume_rest', {})); },
      context => {
        assert.match(JSON.stringify(context.messages), /Are you awake too/);
        return answer(call('chat_main__send_message', { group_id: 200, message: textMsg('Go on') }));
      },
    ]);
    const work = f.brain.run(f.store.claim(10, true, true)!);
    await deciding.promise;
    event(f.store, 'Are you awake too?', 200);
    assert.equal(await f.brain.steer(f.store.claim(10, true, true, Date.now(), true)!), true);
    release.resolve();
    await work;
    assert.deepEqual(f.store.temporarilyAwakeIn(), ['chat:900:group:200']);
    event(f.store, 'Later', 100);
    const followUp = event(f.store, 'About tomorrow', 200);
    assert.deepEqual(f.store.claim(10, true, true)?.events.map(e => e.id), [followUp.id]);
  } finally { release.resolve(); f.store.close(); }
});

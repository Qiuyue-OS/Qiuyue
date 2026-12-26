import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { estimatedContextTokens } from '../src/context.js';
import { parseRuntimeMessage } from '../src/runtime-context.js';
import { Store } from '../src/store.js';
import { deferred, event, fixture, textMsg } from './helpers.js';

const marker = 'Rehearse the Tuesday bridge';
const decide = () => answer([
  call('set_activity', { activity: marker }),
  call('schedule_activity', { kind: 'life', title: marker, at: new Date(Date.now() + 86_400_000).toISOString() }),
  call('update_pursuit', { title: marker, progress: 'Started', fictional: false }),
]);
const evidence = (store: Store, id: string) => store.writeMemory({
  kind: 'experience', title: 'Reminder', content: 'Tuesday bridge', importance: 6, sources: [id],
}, false);
function dependsOn(store: Store, root: string, expected: boolean) {
  const plan = store.forgetPlan(root);
  for (const id of ['state:activity', store.wakes()[0]!.id, store.pursuits()[0]!.id]) {
    assert.equal(plan.includes(id), expected, `dependency on ${root} for ${id}`);
  }
}
async function verifyReopen(path: string) {
  const store = new Store(path, true);
  try {
    const f = fixture(undefined, store);
    event(store, 'After reopening');
    f.faux.setResponses([context => {
      assert.ok(!JSON.stringify(context.messages).includes(marker));
      return answer('Quiet');
    }]);
    await f.brain.run(store.claim(10)!);
  } finally { store.close(); }
}

for (const mode of ['overflow', 'idle', 'foreground', 'background', 'seed'] as const) {
  test(`${mode} replacement contributes evidence to the first thought that sees it`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'presentation-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'life.sqlite');
    const store = new Store(path, true);
    const f = fixture(undefined, store);
    const finish = deferred();
    let background: Promise<void> | undefined;
    try {
      f.cfg.compaction.keepRecentTokens = 200;
      f.cfg.compaction.summaryMaxTokens = 350;
      f.cfg.limits.outputReserveTokens = 4096;
      f.cfg.limits.contextTokens = 200_000;
      const older: string[] = [];
      for (let i = 0; i < (mode === 'seed' ? 1 : 3); i++) {
        older.push(event(store, ('History ' + i + ' ').repeat(mode === 'seed' ? 1 : 480)).id);
        f.faux.setResponses([mode === 'seed'
          ? answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Noted') }))
          : answer('Earlier ' + i)]);
        await f.brain.run(store.claim(10)!);
      }
      const source = evidence(store, older[0]!);
      if (mode === 'seed') {
        f.cfg.persona = 'Changed persona';
        f.restart();
      }
      if (mode === 'idle' || mode === 'background' || mode === 'foreground') {
        const size = estimatedContextTokens(f.brain.agent.state.messages);
        f.cfg.limits.contextTokens = f.cfg.limits.outputReserveTokens + f.cfg.limits.contextSafetyTokens
          + (mode === 'foreground' ? size - 100 : Math.ceil(size / 0.85));
        f.cfg.compaction.idleRatio = 0.75;
      }
      if (mode === 'idle') {
        f.faux.setResponses([answer('Short summary')]);
        await f.brain.consolidate();
        f.restart(); // the replacement has been saved but never shown to a deciding model
      }
      if (mode === 'background') {
        const started = deferred();
        f.faux.setResponses([
          async () => { started.resolve(); await finish.promise; return answer('Short summary'); },
          async () => { finish.resolve(); await background; return answer(call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Concurrent reply') })); },
        ]);
        background = f.brain.consolidate();
        await started.promise;
        event(store, 'Concurrent message');
        await f.brain.run(store.claim(10)!);
        assert.ok(!store.actions()[0]!.sources.includes(older[0]!), 'a summary in flight is not evidence');
      }
      event(store, mode === 'foreground' ? 'Latest '.repeat(300) : 'Latest');
      f.faux.setResponses([
        ...(mode === 'overflow' ? [answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' })] : []),
        ...(['foreground', 'overflow'].includes(mode) ? [answer('Short summary')] : []),
        context => {
          const events = context.messages.flatMap(m => (parseRuntimeMessage(m)?.recentEvents ?? []) as { id: string }[]);
          assert.deepEqual(events.map(item => item.id), mode === 'seed' ? [] : mode === 'idle' || mode === 'background' ? older.slice(0, 2) : older);
          assert.ok(JSON.stringify(context.messages).includes('History 0'));
          return decide();
        }, answer('Done'),
      ]);
      await f.brain.run(store.claim(10)!);
      if (mode === 'idle' || mode === 'background') dependsOn(store, older[2]!, false);
      dependsOn(store, source.id, true);
      // A new thought still has the cached prefix. It must not acquire its dependencies again.
      f.cfg.limits.contextTokens = 200_000;
      f.restart();
      event(store, 'New independent thought');
      f.faux.setResponses([context => {
        assert.ok(JSON.stringify(context.messages).includes('History 0'));
        return answer(call('schedule_activity', { title: 'Independent plan', kind: 'life', at: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
      }, answer('Done')]);
      await f.brain.run(store.claim(10)!);
      const independent = store.wakes().find(item => item.title === 'Independent plan')!;
      assert.ok(!store.forgetPlan(source.id).includes(independent.id));
      store.forget(source.id);
      assert.equal(store.settings().activity, '');
      assert.deepEqual(store.wakes().map(w => w.id), [independent.id]);
      assert.deepEqual(store.pursuits(), []);
    } finally { finish.resolve(); await background; store.close(); }
    await verifyReopen(path);
  });
}

test('a rejected first presentation cannot contribute an event dropped from the accepted retry', async () => {
  const f = fixture();
  const { store } = f;
  try {
    store.setSetting('lifeEnabled', true);
    f.cfg.compaction.keepRecentTokens = 200;
    f.cfg.compaction.summaryMaxTokens = 350;
    f.cfg.limits.outputReserveTokens = 4096;
    f.cfg.limits.contextTokens = 200_000;
    const older = [];
    for (let i = 0; i < 3; i++) {
      older.push(event(store, ('Reminder ' + i + ' ').repeat(480)));
      f.faux.setResponses([answer('Earlier ' + i)]);
      await f.brain.run(store.claim(10)!);
    }
    const hidden = evidence(store, older[0]!.id);
    f.cfg.compaction.idleRatio = 0.01;
    f.faux.setResponses([answer('First summary')]);
    await f.brain.consolidate();
    const latest = event(store, 'New question');
    f.faux.setResponses([
      context => {
        assert.match(JSON.stringify(context.messages), /Reminder 0/);
        f.cfg.memory.recentEvents = 0;
        return answer('', { stopReason: 'error', errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum' });
      },
      answer('Second summary'),
      context => {
        assert.doesNotMatch(JSON.stringify(context.messages), /Reminder 0/);
        return decide();
      },
      answer('Done'),
    ]);
    await f.brain.run(store.claim(10)!);
    dependsOn(store, hidden.id, false);
    dependsOn(store, latest.id, true);
    store.forget(hidden.id);
    assert.equal(store.settings().activity, marker);
    assert.equal(store.wakes().length, 1);
    assert.equal(store.pursuits().length, 1);
  } finally { store.close(); }
});

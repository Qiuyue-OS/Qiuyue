import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { lifePhase } from '../src/webui/life/preview.js';
import { followLife, lifeRoute, sendMessage } from '../src/webui/public/life/client.js';
import type { LivePacket } from '../src/webui/daemon.js';
import { deferCleanup } from './cleanup.js';

test('Life publishes a phase, never the activity of another conversation, and disconnect supersedes rest', () => {
  const data: LivePacket = {
    type: 'snapshot', connected: true, message: '', items: [{
      id: 'embodiment:state', type: 'system', at: 0, title: '', text: '',
      embodiment: { phase: 'resting', paused: false, resting: true, lifeEnabled: true, at: 0, activity: 'private group' },
    }],
  };
  assert.equal(lifePhase(data), 'resting');
  assert.equal(lifePhase({ ...data, connected: false }), 'offline');
  assert.equal(lifePhase({ ...data, items: [] }), 'idle');
});

test('Life route accepts exact encoded references and ignores malformed or management paths', () => {
  assert.deepEqual(lifeRoute('#/stories/photo%2F%23%3F'), { tab: 'stories', id: 'photo/#?' });
  assert.deepEqual(lifeRoute('#/chat/bad%'), { tab: 'chat' });
  assert.deepEqual(lifeRoute('#/config'), { tab: 'now' });
});

test('A background or superseded read cannot restore a forgotten message or the previous profile', async t => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = new EventTarget();
  for (const [key, value] of Object.entries({ document: doc, window: win })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    deferCleanup(t, () => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const calls: ((value: Response) => void)[] = [];
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => calls.push(resolve)));
  const seen: string[] = [];
  const sub = followLife((data: string) => seen.push(data), () => seen.push('error'), () => seen.push('hidden'));
  deferCleanup(t, () => sub.stop());
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  calls[0]!(Response.json('previous'));
  await setImmediate();
  assert.deepEqual(seen, ['hidden']);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  const newest = sub.refresh();
  calls[2]!(Response.json('new'));
  await newest;
  calls[1]!(Response.json('stale'));
  await setImmediate();
  assert.deepEqual(seen, ['hidden', 'new']);
  win.dispatchEvent(new Event('pagehide'));
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.deepEqual(seen, ['hidden', 'new', 'hidden']);
  sub.stop();
  calls[3]!(Response.json('ignored'));
  await setImmediate();
  assert.equal(seen.at(-1), 'hidden');
});

test('Delivery without a receipt stays unconfirmed and is never repeated in the background', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await assert.rejects(sendMessage('rev', { text: 'hello', files: [] }), /unconfirmed/);
  assert.equal(request.mock.callCount(), 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { lifeActivity, lifePhase } from '../src/webui/life/preview.js';
import { LifeAccess, lifeCookie, lifetime } from '../src/webui/life/access.js';
import { awaitingLifeStartup, openLifeAtLaunch } from '../src/webui/public/setup-flow.js';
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
  assert.equal(lifeActivity(data, true), undefined);
  assert.equal(lifeActivity({ ...data, items: [] }, true), 'drawing');
  assert.equal(lifeActivity({ ...data, connected: false }, true), undefined);
});

test('A desktop with a ready conversation opens Life without overriding explicit recovery links or preferences', () => {
  const overview = {
    desktop: { desktop: true }, config: { valid: true }, daemon: { changed: [] },
    onboarding: { ready: true, hasEnabledLocalChat: true, configExists: true },
  };
  assert.equal(openLifeAtLaunch(overview, ''), true);
  assert.equal(openLifeAtLaunch(overview, '#/overview'), false);
  assert.equal(openLifeAtLaunch(overview, '#/config/raw'), false);
  assert.equal(openLifeAtLaunch({ ...overview, desktop: { desktop: true, settings: { openLife: false } } }, ''), false);
  assert.equal(openLifeAtLaunch({ ...overview, desktop: { desktop: false } }, ''), false);
  assert.equal(openLifeAtLaunch({ ...overview, daemon: { changed: ['config'] } }, ''), false);
  assert.equal(openLifeAtLaunch({ ...overview, onboarding: { ready: false } }, ''), false);
  const starting = { ...overview, service: { ActiveState: 'activating' },
    onboarding: { ...overview.onboarding, modelReady: true, personaExists: true } };
  assert.equal(awaitingLifeStartup(starting, ''), true);
  assert.equal(awaitingLifeStartup(starting, '#/overview'), false);
  assert.equal(openLifeAtLaunch(starting, ''), false);
});

test('Life access is single use, scoped, revocable and time limited', () => {
  const access = new LifeAccess();
  const first = access.issue('a', 'Old', 0);
  const next = access.issue('a', 'New', 1);
  assert.equal(access.redeem(first.code, 'a', 2), undefined);
  assert.equal(access.redeem(next.code, 'b', 2), undefined);
  assert.equal(access.redeem(next.code, 'a', next.expires), undefined);
  const cancelled = access.issue('a', 'Cancelled', 3);
  access.revoke('pending');
  assert.equal(access.redeem(cancelled.code, 'a', 4), undefined);
  const grant = access.issue('a', 'My phone', 5);
  const value = access.redeem(grant.code, 'a', 6)!;
  assert.ok(value);
  assert.equal(access.redeem(grant.code, 'a', 7), undefined);
  const cookie = lifeCookie + '=' + value;
  assert.equal(access.find(cookie, 8)?.label, 'My phone');
  const list = JSON.stringify(access.status('a', 9));
  assert.ok(!list.includes(value) && !list.includes(grant.code));
  assert.equal(access.find(cookie, 6 + lifetime * 1_000), undefined);
  const pending = access.issue('a', 'New', 10);
  access.clear();
  assert.equal(access.redeem(pending.code, 'a', 11), undefined);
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

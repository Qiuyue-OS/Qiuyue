import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { HEALTHY } from '../src/attention-health.js';
import type { DisplayStatus, EmbodimentPhase } from '../src/monitor.js';
import { runtimeState } from '../src/webui/public/runtime-state.js';
import { lifeActivity, lifePhase } from '../src/webui/life/preview.js';
import { LifeAccess, lifeCookie, lifetime } from '../src/webui/life/access.js';
import { awaitingLifeStartup, openLifeAtLaunch } from '../src/webui/public/setup-flow.js';
import { followPrivateChat, sendMessage } from '../src/webui/public/chat/client.js';
import type { LivePacket } from '../src/webui/daemon.js';
import { deferCleanup } from './cleanup.js';

test('Life combines every embodiment phase with attention health, including older daemons', () => {
  const phases: EmbodimentPhase[] = ['idle', 'thinking', 'acting', 'resting', 'paused', 'reviewing'];
  for (const state of [undefined, 'ok', 'retrying', 'budget_exhausted', 'model_unavailable'] as const) {
    const status: DisplayStatus = {
      model: 'private', connection: '', phase: '', paused: false, lifeEnabled: true,
      pendingEvents: 1, modelCallsToday: 2, actionsThisHour: 3, activity: '', contextLimit: 100,
      ...(state && { health: { ...HEALTHY, state, quarantined: 4 } }),
    };
    const packet = { type: 'snapshot' as const, connected: true, message: '', status, items: [] };
    const waiting = state && state !== 'ok';
    assert.equal(lifePhase(packet), waiting ? 'unavailable' : 'idle');
    assert.equal(lifePhase({ ...packet, status: { ...status, busy: { stage: 'waiting', since: 1 } } }), 'thinking');
    const acting = { ...packet, status: { ...status, busy: { stage: 'tool' as const, tool: 'read_webpage', since: 1 } } };
    assert.equal(lifePhase(acting), 'acting');
    assert.equal(lifeActivity(acting), undefined, 'a tool name alone is not a declared signal');
    assert.equal(lifeActivity({ ...acting, status: { ...acting.status, appActivity: 'reading' } }), 'reading');
    assert.equal(lifeActivity({ ...acting, status: { ...acting.status, appActivity: 'private job' as never } }), undefined);
    for (const phase of phases) {
      const data: LivePacket = { ...packet, items: [{
        id: 'embodiment:state', type: 'system', at: 0, title: '', text: '',
        embodiment: { phase, paused: phase === 'paused', resting: phase === 'resting', lifeEnabled: true, at: 0, activity: 'private' },
      }] };
      const expected = waiting && (phase === 'idle' || phase === 'reviewing') ? 'unavailable' : phase;
      assert.equal(lifePhase(data), expected, `${phase} with ${state ?? 'no health field'}`);
      assert.equal(lifePhase({ ...data, status: { ...status, paused: true } }), 'paused');
      assert.equal(lifePhase({ ...data, connected: false }), 'offline');
      if (expected === 'unavailable') assert.equal(lifeActivity({ ...data, status: { ...status, appActivity: 'drawing' } }), undefined);
    }
  }
});

test('Life publishes a phase, never the activity of another conversation, and disconnect supersedes rest', () => {
  const data: LivePacket = {
    type: 'snapshot', connected: true, message: '',
    status: { model: 'private', connection: '', phase: '', paused: false, lifeEnabled: true,
      pendingEvents: 0, modelCallsToday: 0, actionsThisHour: 0, activity: '', contextLimit: 100, appActivity: 'drawing' },
    items: [{
      id: 'embodiment:state', type: 'system', at: 0, title: '', text: '',
      embodiment: { phase: 'resting', paused: false, resting: true, lifeEnabled: true, at: 0, activity: 'private group' },
    }],
  };
  assert.equal(lifePhase(data), 'resting');
  assert.equal(lifePhase({ ...data, connected: false }), 'offline');
  assert.equal(lifePhase({ ...data, items: [] }), 'idle');
  assert.equal(lifeActivity(data), undefined);
  assert.equal(lifeActivity({ ...data, items: [] }), 'drawing');
  assert.equal(lifeActivity({ ...data, connected: false }), undefined);
});

test('operator presence uses a live App activity, with pause, rest and disconnect taking precedence', () => {
  const overview = { daemon: { running: true }, status: { ready: true } };
  const live = { connected: true, status: { appActivity: 'speaking' } };
  assert.equal(runtimeState(overview, live).phaseLabel, 'Synthesizing speech');
  assert.equal(runtimeState(overview, { ...live, status: { ...live.status, paused: true } }).phaseLabel, '');
  assert.equal(runtimeState(overview, { ...live, status: { ...live.status, embodimentPhase: 'resting' } }).phaseLabel, 'Resting');
  assert.equal(runtimeState(overview, { ...live, connected: false }).phaseLabel, '');
});

test('Desktop launch requires confirmed readiness and respects recovery links and preferences', () => {
  const overview = {
    desktop: { desktop: true }, config: { valid: true }, daemon: { changed: [] }, status: { ready: true },
    onboarding: { ready: true, hasEnabledLocalChat: true, configExists: true },
  };
  assert.equal(openLifeAtLaunch(overview, ''), true);
  for (const status of [undefined, null, {}, { ready: false }, { ready: 1 }]) {
    assert.equal(openLifeAtLaunch({ ...overview, status }, ''), false);
  }
  assert.equal(openLifeAtLaunch({ ...overview, service: { ActiveState: 'deactivating' } }, ''), false);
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

for (const mode of ['desktop', 'paired', 'unclassified', 'browser']) {
  test('Private chat ignores old navigation and keeps management controls out (' + mode + ')', async t => {
    const { document } = parseHTML('<html><body><div id="private-chat"></div></body></html>');
    const root = document.getElementById('private-chat')!;
    const window = Object.assign(new EventTarget(), mode === 'browser' ? {} : {
      __TAURI_INTERNALS__: { invoke: async () => false },
    });
    const limited = mode === 'paired' || mode === 'unclassified';
    const globals = {
      document, window, location: { hash: limited ? '#/week' : '' }, navigator: { language: 'en' },
      addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    };
    for (const [key, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      deferCleanup(t, () => {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      });
    }
    deferCleanup(t, () => render(null, root));
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
      requests.push(init.method + ' ' + path);
      if (path === '/api/life') return Response.json({
        revision: 'initial', name: 'River', lang: 'en', phase: mode === 'paired' ? 'unavailable' : 'idle',
        operator: mode === 'unclassified' ? undefined : !limited,
        configured: true, messages: [], stories: [],
      });
      throw new TypeError('offline');
    });
    await act(async () => { await import(`../src/webui/public/chat/main.js?updates=${mode}`); await setImmediate(); });
    await act(() => setImmediate());
    await act(() => setImmediate());
    assert.ok(root.querySelector('.life-chat'));
    const expected = ['GET /api/life'];
    if (!limited) expected.push('GET /api/life/welcome');
    assert.deepEqual(requests.sort(), expected.sort());
    assert.equal(root.querySelector('nav, .life-moment, .life-week, .life-away, .share-card, .life-pin, a[href="/#/overview"]'), null);
    assert.equal(Boolean(root.querySelector('.chat-disconnect')), limited);
    if (mode === 'paired') {
      assert.equal(root.querySelector('.private-toolbar span')?.textContent, 'Temporarily unable to respond');
      Object.assign(window, { confirm: async () => false });
      const button = root.querySelector<HTMLButtonElement>('[aria-label="Disconnect this browser"]')!;
      await act(() => button.click());
      const cancel = document.querySelector<HTMLButtonElement>('.confirm-choice .modal-foot [data-autofocus]');
      assert.equal(cancel?.textContent, 'Cancel');
      await act(() => cancel!.click());
      assert.equal(document.querySelector('.confirm-choice'), null);
      assert.deepEqual(requests, ['GET /api/life']);
    }
  });
}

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
  const sub = followPrivateChat((data: string) => seen.push(data), {
    unavailable: () => { seen.push('error'); }, conceal: () => { seen.push('hidden'); },
  });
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

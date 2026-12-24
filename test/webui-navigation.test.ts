import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { api } from '../src/webui/public/lib.js';

test('a non-JSON 200 cannot confirm a write and a timed out request is never repeated', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('<html>Offline</html>'));
  await assert.rejects(api('/api/control', { method: 'POST' }), /confirm|response/i);
  mock.mock.mockImplementation((_path: RequestInfo | URL, options?: RequestInit) => new Promise<Response>((_, reject) => {
    options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
  }));
  await assert.rejects(api('/api/control', { method: 'POST', timeout: 10 }), /confirm|check/i);
  assert.equal(mock.mock.callCount(), 2);
});

test('the shell recovers from a failed boot, respects section links and ignores superseded polls', async t => {
  const { document, window } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.getElementById('app')!;
  const location = new URL('http://localhost/#/persona/missing');
  const globals = {
    window, document, location, navigator: { language: 'en' },
    EventSource: class { close() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  let calls = 0;
  let resolveDelayed!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { resolveDelayed = resolve; });
  const ok = (identityName: string) => Response.json({
    lang: 'en', identityName, daemon: { running: false, changed: [] }, config: { valid: true }, activity: {},
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/overview') {
      switch (++calls) {
        case 1: case 5: return Response.json({ error: 'Service unavailable' }, { status: 503 });
        case 3: return delayed;
        default: return ok(calls === 2 ? 'Original' : 'Newest');
      }
    }
    if (url === '/api/persona') return Response.json({ path: 'persona.md', text: 'Hello' });
    if (url === '/api/prompt') return Response.json({ builtin: '{{persona}}' });
    if (url.startsWith('/api/history') || url === '/api/development') return Response.json([]);
    return Response.json({ items: [], entries: [] });
  });
  t.after(() => {
    render(null, root);
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const flush = async (operation: () => void) => {
    await act(async () => { operation(); await setImmediate(); });
    await act(() => setImmediate());
  };
  const refresh = () => flush(() => document.dispatchEvent(new window.Event('visibilitychange')));
  await act(async () => { await import('../src/webui/public/main.js'); await setImmediate(); });
  await act(() => setImmediate());
  assert.match(root.textContent!, /Service unavailable/);
  const retry = root.querySelector('button');
  assert.ok(retry, 'initial API errors must provide retry');
  await flush(() => retry.click());
  const selected = () => root.querySelector('.tabs [aria-selected="true"]')?.textContent;
  assert.equal(selected(), 'Core persona', root.textContent!);
  await flush(() => root.querySelectorAll<HTMLButtonElement>('.tabs > button')[1]!.click());
  assert.equal(location.hash, '#/persona/prompt');
  // A fast Back goes to the same route the parent last rendered. Both
  // queued hashchange events can already see the restored location.
  location.hash = '#/persona/missing';
  await flush(() => window.dispatchEvent(new window.Event('hashchange')));
  assert.equal(selected(), 'Core persona', 'a pending tab click cannot outrun browser history');
  location.hash = '#/persona/prompt';
  await flush(() => window.dispatchEvent(new window.Event('hashchange')));
  assert.equal(selected(), 'System prompt');
  location.hash = '#/persona';
  await flush(() => window.dispatchEvent(new window.Event('hashchange')));
  assert.equal(selected(), 'Core persona');
  await refresh();
  await refresh();
  await flush(() => resolveDelayed(ok('Obsolete')));
  assert.match(root.textContent!, /Newest/);
  assert.doesNotMatch(root.textContent!, /Obsolete/);
  await refresh();
  assert.match(root.textContent!, /Service unavailable/);
  assert.equal(selected(), 'Core persona', 'poll failure must keep the page mounted');
  await refresh();
  assert.doesNotMatch(root.textContent!, /Service unavailable/);
});

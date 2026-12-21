import type { TestContext } from 'node:test';

const cleanups = new WeakMap<TestContext, AsyncDisposableStack>();

// node:test runs after hooks in registration order. Unwind dependencies instead:
// stop apps before closing their store, and close the store before removing its directory.
export function deferCleanup(t: TestContext, release: () => void | Promise<void>): void {
  let stack = cleanups.get(t);
  if (!stack) {
    stack = new AsyncDisposableStack();
    cleanups.set(t, stack);
    t.after(stack.disposeAsync.bind(stack));
  }
  stack.defer(release);
}

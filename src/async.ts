/** Stop waiting on cancellation while still observing a late rejection from cooperative work. */
export function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** Node turns a delay over 2^31-1 ms into 1 ms. Schedule long waits in bounded steps. */
export function callTimer(ms: number, expire: () => void) {
  let deadline = performance.now() + ms;
  const schedule = (delay: number): NodeJS.Timeout => setTimeout(() => {
    const remaining = deadline - performance.now();
    if (remaining > 0) timer = schedule(remaining);
    else expire();
  }, Math.min(Math.ceil(delay), 2_147_483_647));
  let timer = schedule(ms);
  return {
    refresh() { deadline = performance.now() + ms; },
    stop() { clearTimeout(timer); },
  };
}

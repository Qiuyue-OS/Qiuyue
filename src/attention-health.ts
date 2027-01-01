/**
 * Whether the digital life can think right now, and if not, why and until when.
 *
 * One value for every surface: the runtime decides it, `status` and the live display carry it as `health`, and the
 * workbench, Life, the tray and the TUI only render it. None of them infers it again from errors or traces.
 */

/**
 * - `ok`: a waiting event starts a thought.
 * - `retrying`: a passing failure; thinking resumes by itself at `resumesAt`.
 * - `model_unavailable`: the model refuses in a way that waiting does not fix (key, permission, model ID); it waits
 *   for the operator.
 * - `budget_exhausted`: `limits.modelCallsPerDay` is spent; thinking resumes at `resumesAt`.
 */
export type AttentionHealthState = 'ok' | 'retrying' | 'model_unavailable' | 'budget_exhausted';

/** `rejected`: the provider refused this input, such as a content filter. `timeout`: `limits.runTimeoutMs` ran out. */
export type FailureCategory =
  | 'auth' | 'quota_or_rate_limit' | 'not_found' | 'network' | 'server_error' | 'rejected' | 'timeout' | 'unknown';

export interface AttentionHealth {
  state: AttentionHealthState;
  /** When the state began; null while `ok`. */
  since: number | null;
  /** When thinking resumes without the operator; null while `ok` or when it waits for the operator. */
  resumesAt: number | null;
  /** What kind of failure it was. Never its text, which can quote private content. */
  category: FailureCategory | null;
  /** Events set aside after failing repeatedly, until the operator retries or dismisses them. Independent of `state`. */
  quarantined: number;
}

export const HEALTHY: Readonly<AttentionHealth> = Object.freeze({
  state: 'ok', since: null, resumesAt: null, category: null, quarantined: 0,
});

const states: readonly string[] = ['ok', 'retrying', 'model_unavailable', 'budget_exhausted'];

/** Read `health` from a status packet. Without one, as while disconnected, nothing is known to be wrong. */
export function readHealth(value: unknown): AttentionHealth {
  const health = value as Partial<AttentionHealth> | null | undefined;
  return health && states.includes(String(health.state)) ? { ...HEALTHY, ...health } : { ...HEALTHY };
}

/** `limits.runTimeoutMs` ended the thought. Unlike an operator's stop, it is a failure, so completed turns stay. */
export class ThoughtTimeoutError extends Error {
  override readonly name = 'ThoughtTimeoutError';
  constructor(readonly timeoutMs: number) { super(`The thought exceeded limits.runTimeoutMs (${timeoutMs} ms).`); }
}

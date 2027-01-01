import type { CredentialReader } from './credentials.js';
import type { ModelConfig } from './model-config.js';
import type { NativeCheckpoint } from './context.js';
import { bindDeepSeek, DEEPSEEK, deepSeekReserved } from './deepseek-store.js';
import { CHATGPT } from './oauth-store.js';
import { bindPi, piAccount, type PiSession } from './pi-login.js';
import { assertSubscription, awaitSubscription, captureSubscription, SubscriptionChanged, subscriptionFetch, type SubscriptionSession } from './oauth-openai.js';

/** Includes prepaid logins as well as subscriptions, never ordinary API keys. */
export const accountSource = (name: string) => name === DEEPSEEK || name === CHATGPT || !!piAccount(name);

export function requireIndependentKey(name: unknown, purpose: string) {
  const account = piAccount(name);
  if (account) throw new Error(`${account.label} sign-in does not support ${purpose}. Configure an independent API key.`);
  if (deepSeekReserved(name)) throw new Error(`DeepSeek account login does not support ${purpose}. Configure an independent API key.`);
  if (name === CHATGPT) throw new Error(`ChatGPT subscription does not support ${purpose}. Configure an independent API key or disable this feature.`);
}

/** One request's encrypted input and terminal result. Never attach either to a tool or trace. */
export interface CompactionExchange {
  previous?: NativeCheckpoint['item'];
  trigger?: boolean;
  result?: NativeCheckpoint['item'];
  rejected?: 'trigger' | 'item';
}

/** Pass only the frozen registration and generation through Pi, never tokens or a credential reader. */
export interface SubscriptionOptions {
  nativeCompaction?: CompactionExchange;
  subscriptionSession?: SubscriptionSession;
  piSession?: PiSession;
  deepSeekGeneration?: string;
  onDeepSeekDispatch?: () => void;
  onSubscriptionRefused?: (code: string) => void;
}

export type BoundModelSession = NonNullable<ReturnType<typeof bindModelSession>>;

/** A thought, evaluation or compaction owns the same account until its last tool and result. */
export function bindModelSession(credential: CredentialReader, name: string, parent?: BoundModelSessionRef) {
  const account = piAccount(name);
  if (account) return bindPi(credential, account, parent?.piSession);
  if (name === CHATGPT) return { ...bindSubscription(credential, parent?.session), deepSeekGeneration: undefined, piSession: undefined };
  if (name === DEEPSEEK) {
    const binding = bindDeepSeek(credential, parent?.deepSeekGeneration);
    return { session: undefined, piSession: undefined, deepSeekGeneration: binding.generation, sentBatches: new Set<string>(),
      check: binding.check, ready: binding.ready, wait: binding.wait };
  }
}
type BoundModelSessionRef = { session?: SubscriptionSession; deepSeekGeneration?: string; piSession?: PiSession };

export function bindSubscription(credential: CredentialReader, bound?: SubscriptionSession) {
  // An existing binding carries identity, never permission. In-flight calls
  // revalidate it at each boundary, including the final transport.
  const session = bound ?? captureSubscription(credential);
  return {
    session,
    check: () => assertSubscription(credential, session),
    wait: (signal?: AbortSignal) => awaitSubscription(credential, session, signal),
    ready: () => captureSubscription(credential, session),
    fetch: (request?: typeof fetch) => subscriptionFetch(credential, request, session),
  };
}

/** One automatic role's admission decision. Do not write a request error to
 * the credential store or apply it to a different role, registration or model. */
export class SubscriptionPolicy {
  private refusal?: { session: SubscriptionSession; model: string; code: string };

  options(bound: BoundModelSession, model: ModelConfig, batches?: readonly string[]): SubscriptionOptions {
    if (bound.piSession) return { piSession: bound.piSession };
    const session = bound.session;
    if (!session) return {
      deepSeekGeneration: bound.deepSeekGeneration,
      onDeepSeekDispatch: batches && (() => { for (const id of batches) bound.sentBatches.add(id); }),
    };
    const key = JSON.stringify(model);
    return {
      subscriptionSession: session,
      onSubscriptionRefused: code => { this.refusal = { session, model: key, code }; },
    };
  }

  blocked(credential: CredentialReader, model: ModelConfig) {
    if (!this.refusal) return;
    if (this.refusal.model === JSON.stringify(model)) {
      try {
        assertSubscription(credential, this.refusal.session);
        return this.refusal.code;
      } catch (error) {
        // A private rotation checkpoint cannot revoke a prior policy refusal.
        // Keep it until the registration or generation actually changes.
        if (!(error instanceof SubscriptionChanged)) return this.refusal.code;
      }
    }
    this.refusal = undefined;
  }
}

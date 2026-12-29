import type { CredentialReader } from './credentials.js';
import type { ModelConfig } from './model-config.js';
import { CHATGPT } from './oauth-store.js';
import { assertSubscription, captureSubscription, subscriptionFetch, type SubscriptionSession } from './oauth-openai.js';

export function requireIndependentKey(name: unknown, purpose: string) {
  if (name === CHATGPT) throw new Error(`ChatGPT subscription does not support ${purpose}. Configure an independent API key or disable this feature.`);
}

/** Pass only the frozen registration and generation through Pi, never tokens or a credential reader. */
export interface SubscriptionOptions {
  subscriptionSession?: SubscriptionSession;
  onSubscriptionRefused?: (code: string) => void;
}

export type BoundSubscription = ReturnType<typeof bindSubscription>;

export function bindSubscription(credential: CredentialReader, bound?: SubscriptionSession) {
  const session = captureSubscription(credential, bound);
  return {
    session,
    check: () => assertSubscription(credential, session),
    ready: () => captureSubscription(credential, session),
    fetch: (request?: typeof fetch) => subscriptionFetch(credential, request, session),
  };
}

/** One automatic role's admission decision. Do not write a request error to
 * the credential store or apply it to a different role, registration or model. */
export class SubscriptionPolicy {
  private refusal?: { session: SubscriptionSession; model: string; code: string };

  options(session: SubscriptionSession, model: ModelConfig): SubscriptionOptions {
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
      } catch { /* No longer the active registration. */ }
    }
    this.refusal = undefined;
  }
}

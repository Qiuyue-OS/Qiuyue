import type { CredentialReader } from './credentials.js';
import { CHATGPT } from './oauth-store.js';
import { assertSubscription, captureSubscription, subscriptionFetch, type SubscriptionSession } from './oauth-openai.js';

export function requireIndependentKey(name: unknown, purpose: string) {
  if (name === CHATGPT) throw new Error(`ChatGPT subscription does not support ${purpose}. Configure an independent API key or disable this feature.`);
}

/** Pass only the frozen registration and generation through Pi, never tokens or a credential reader. */
export interface SubscriptionOptions {
  subscriptionSession?: SubscriptionSession;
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

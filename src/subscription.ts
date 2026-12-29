import type { CredentialReader } from './credentials.js';
import { CHATGPT, REAUTH, credentialReady, oauthStatus, readOAuth } from './oauth-store.js';
import { USAGE_URL, subscriptionFetch } from './oauth-openai.js';

export function requireIndependentKey(name: unknown, purpose: string) {
  if (name === CHATGPT) throw new Error(`ChatGPT subscription does not support ${purpose}. Configure an independent API key or disable this feature.`);
}

// Local transport backoff is not an estimate of the plan reset time. Durable
// quota and authentication state belong to the OAuth store.
const backoffs = new Map<string, { until: number; quota: boolean }>();
export function subscriptionBackoff(file: string) {
  const generation = readOAuth(file).generation;
  const pause = generation && backoffs.get(generation);
  return pause && pause.until > Date.now() ? pause : undefined;
}

export class SubscriptionChanged extends Error {
  constructor() { super('ChatGPT session changed. Start a new request.'); }
}

export type SubscriptionSession = ReturnType<typeof bindSubscription>;

/** A logical request follows token rotation, but never a logout or a different sign-in. */
export function bindSubscription(credential: CredentialReader) {
  const file = credential.oauthFile;
  if (!file) throw new Error(REAUTH);
  const generation = readOAuth(file).generation;
  if (!generation) throw new Error(REAUTH);
  const check = () => {
    if (readOAuth(file).generation !== generation) throw new SubscriptionChanged();
  };
  const ready = () => {
    if (!credentialReady(CHATGPT, credential)) throw new Error(REAUTH);
    const pause = subscriptionBackoff(file);
    if (oauthStatus(file).quotaExceeded || pause?.quota) throw new Error(`ChatGPT usage limit reached. See ${USAGE_URL}`);
    if (pause) throw new Error('ChatGPT requests are temporarily paused. Try again later.');
    check();
  };
  ready();
  return {
    check, ready,
    quotaExceeded: () => oauthStatus(file).quotaExceeded,
    backoff(quota: boolean) {
      check();
      const now = Date.now();
      for (const [key, pause] of backoffs) if (pause.until <= now) backoffs.delete(key);
      backoffs.set(generation, { until: now + 30_000, quota: quota || !!backoffs.get(generation)?.quota });
    },
    fetch(request: typeof fetch = fetch) {
      return subscriptionFetch(credential, (input, init) => {
        // Includes retries performed by the credential transport.
        check();
        return request(input, init);
      });
    },
  };
}

import type { CredentialReader } from './credentials.js';
import { CHATGPT, REAUTH, credentialReady, oauthStatus, readOAuth } from './oauth-store.js';
import { USAGE_URL, subscriptionFetch } from './oauth-openai.js';

export function requireIndependentKey(name: unknown, purpose: string) {
  if (name === CHATGPT) throw new Error(`ChatGPT subscription does not support ${purpose}. Configure an independent API key or disable this feature.`);
}

// Local transport backoff is not an estimate of the plan reset time. Durable
// quota and authentication state belong to the OAuth store.
const backoffs = new Map<string, number>();
export function subscriptionBackoff(file: string) {
  const generation = readOAuth(file).generation;
  const until = generation && backoffs.get(generation);
  return until && until > Date.now() ? until : undefined;
}

/** A logical request follows token rotation, but never a logout or a different sign-in. */
export function bindSubscription(credential: CredentialReader) {
  const file = credential.oauthFile;
  if (!file) throw new Error(REAUTH);
  const generation = readOAuth(file).generation;
  if (!generation || !credentialReady(CHATGPT, credential)) throw new Error(REAUTH);
  const status = oauthStatus(file);
  if (status.quotaExceeded) throw new Error(`ChatGPT usage limit reached. See ${USAGE_URL}`);
  if (subscriptionBackoff(file)) throw new Error('ChatGPT requests are temporarily paused. Try again later.');
  const check = () => {
    if (readOAuth(file).generation !== generation) throw new Error('ChatGPT session changed. Start a new request.');
  };
  check();
  return {
    check,
    quotaExceeded: () => oauthStatus(file).quotaExceeded,
    backoff() {
      check();
      const now = Date.now();
      for (const [key, until] of backoffs) if (until <= now) backoffs.delete(key);
      backoffs.set(generation, now + 30_000);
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

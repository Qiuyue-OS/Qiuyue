import type { CredentialReader } from './credentials.js';
import { CHATGPT, REAUTH, credentialReady, oauthStatus, readOAuth } from './oauth-store.js';
import { USAGE_URL, subscriptionFetch } from './oauth-openai.js';

export function requireIndependentKey(name: unknown, purpose: string) {
  if (name === CHATGPT) throw new Error(`ChatGPT subscription does not support ${purpose}. Configure an independent API key or disable this feature.`);
}

/** A logical request follows token rotation, but never a logout or a different sign-in. */
export function bindSubscription(credential: CredentialReader) {
  const file = credential.oauthFile;
  if (!file) throw new Error(REAUTH);
  const generation = readOAuth(file).generation;
  if (!generation || !credentialReady(CHATGPT, credential)) throw new Error(REAUTH);
  const status = oauthStatus(file);
  if (status.quotaExceeded) throw new Error(`ChatGPT usage limit reached. See ${USAGE_URL}`);
  const check = () => {
    if (readOAuth(file).generation !== generation) throw new Error('ChatGPT session changed. Start a new request.');
  };
  check();
  return {
    check,
    fetch(request: typeof fetch = fetch) {
      return subscriptionFetch(credential, (input, init) => {
        // Includes retries performed by the credential transport.
        check();
        return request(input, init);
      });
    },
  };
}

import { setTimeout as delay } from 'node:timers/promises';
import { createLocalJWKSet, jwtVerify } from 'jose';

export const ISSUER = 'https://auth.openai.com';

async function metadata(key: 'jwks_uri' | 'revocation_endpoint', signal: AbortSignal) {
  const response = await fetch(ISSUER + '/.well-known/openid-configuration', { signal, redirect: 'error' });
  if (!response.ok) throw new Error('ChatGPT discovery unavailable.');
  const doc = await response.json();
  const url = new URL(doc[key]);
  if (doc.issuer !== ISSUER || url.origin !== ISSUER || url.username || url.password || url.hash || url.search) {
    throw new Error('Invalid ChatGPT discovery document.');
  }
  return url.href;
}

/** Discovery and public key retrieval can be retried without repeating a grant. */
export class IdentityUnavailable extends Error {}

async function signingKeys() {
  try {
    const signal = AbortSignal.timeout(8_000);
    const url = await metadata('jwks_uri', signal);
    const response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok) throw new Error();
    return createLocalJWKSet(await response.json());
  } catch {
    throw new IdentityUnavailable('ChatGPT identity verification is temporarily unavailable.');
  }
}

/** Never select an issuer, signing algorithm or JWKS endpoint from the untrusted JWT. */
export async function verifyIdentity(token: unknown, clientId: string, nonce: string, refreshing: boolean) {
  if (typeof token !== 'string' || !token) throw new Error('Missing ChatGPT ID token.');
  const keys = await signingKeys();
  try {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ['RS256'], issuer: ISSUER, audience: clientId,
      requiredClaims: ['sub', 'exp', 'iat'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 255
      || payload.iat! > Date.now() / 1000 + 60 || payload.exp! <= payload.iat!
      || (Array.isArray(payload.aud) && payload.aud.length !== 1)
      || (payload.azp !== undefined && payload.azp !== clientId)
      || ((!refreshing || payload.nonce !== undefined) && payload.nonce !== nonce)) throw new Error();
    const auth = payload['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
    const plan = auth?.chatgpt_plan_type ?? payload.chatgpt_plan_type ?? payload.plan;
    const label = payload.email ?? payload.account_label;
    return {
      subject: payload.sub, issuer: ISSUER,
      accountLabel: typeof label === 'string' ? label.slice(0, 256) : undefined,
      plan: typeof plan === 'string' ? plan.slice(0, 64) : undefined,
    };
  } catch {
    // Library errors may include claims or a parser excerpt.
    throw new Error('ChatGPT identity verification failed. Start sign-in again.');
  }
}

export async function revokeSession(clientId: string, token: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await delay(200 * attempt);
    try {
      const signal = AbortSignal.timeout(3_000);
      const endpoint = await metadata('revocation_endpoint', signal);
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal,
        body: new URLSearchParams({ client_id: clientId, token, token_type_hint: 'refresh_token' }),
      });
      await response.body?.cancel();
      if (response.status < 500) return response.status === 200;
    } catch { /* Network failure leaves the remote outcome unknown. */ }
  }
  return false;
}

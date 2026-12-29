import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { CredentialReader } from './credentials.js';
import {
  ACCOUNT, CHATGPT, DIRECT_SCOPE, REAUTH, RESOURCE, oauthStatus, readOAuth, updateOAuth, type Account,
} from './oauth-store.js';

const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`;
const EXPIRY_MARGIN_MS = 3 * 60_000;
const random = () => randomBytes(32).toString('base64url');

class InvalidGrant extends Error {}
class QuotaExceeded extends Error {}

// The SDK hides fetch exceptions behind "Connection error". Preserve actionable local errors as HTTP responses.
function providerError(error: unknown) {
  if (!(error instanceof InvalidGrant || error instanceof QuotaExceeded)) throw error;
  return Response.json({ error: { message: error.message } }, {
    status: error instanceof InvalidGrant ? 401 : 429,
    headers: { 'x-should-retry': 'false' },
  });
}

async function grant(fields: Record<string, string>, previous?: Account) {
  const response = await fetch(TOKEN_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, resource: RESOURCE }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 || data?.error === 'invalid_grant' || data?.error?.code === 'invalid_grant') throw new InvalidGrant(REAUTH);
    throw new Error(`ChatGPT token request failed (HTTP ${response.status}).`);
  }
  const scopes = typeof data?.scope === 'string' ? data.scope.trim().split(/\s+/) : [];
  if (!scopes.includes(DIRECT_SCOPE)) throw new InvalidGrant(`ChatGPT did not grant ${DIRECT_SCOPE}. ${REAUTH}`);
  if (![data.access_token, data.refresh_token].every(v => typeof v === 'string' && v && !/[\s\0]/.test(v))
    || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || (data.client_id && data.client_id !== fields.client_id)
    || (!previous && (typeof data.id_token !== 'string' || !data.id_token))) throw new InvalidGrant('Invalid ChatGPT token response. ' + REAUTH);
  // Display metadata only. Never authorize a request based on unverified ID token claims.
  let accountLabel = previous?.accountLabel;
  let plan = previous?.plan;
  if (data.id_token) try {
    const claims = JSON.parse(Buffer.from(data.id_token.split('.')[1], 'base64url').toString('utf8'));
    const label = claims.email ?? claims.account_label;
    const tier = claims['https://api.openai.com/auth']?.chatgpt_plan_type ?? claims.chatgpt_plan_type ?? claims.plan;
    if (typeof label === 'string') accountLabel = label.slice(0, 256);
    if (typeof tier === 'string') plan = tier.slice(0, 64);
  } catch { /* Missing display metadata is harmless. */ }
  const now = Date.now();
  const rawEarliest = data.earliest_refresh_at;
  const earliest = typeof rawEarliest === 'string' && !Number.isFinite(Number(rawEarliest)) ? Date.parse(rawEarliest) : Number(rawEarliest);
  return {
    accessToken: data.access_token as string, refreshToken: data.refresh_token as string,
    expiresAt: now + data.expires_in * 1000,
    earliestRefreshAt: Number.isFinite(earliest) && earliest > 0 ? earliest < 1e12 ? earliest * 1000 : earliest : undefined,
    scopes, accountLabel, plan, updatedAt: now, status: 'ok' as const,
  };
}

interface Pending {
  sessionId: string;
  file: string;
  generation?: string;
  clientId?: string;
  extAgentHostId: string;
  redirectUri: string;
  callbackPath: NonNullable<Account['callbackPath']>;
  verifier: string;
  expires: number;
}

export class OpenAILogins {
  private sessions = new Map<string, Pending>();

  clear() { this.sessions.clear(); }

  async start(file: string, port: number, preferred: Pending['callbackPath'] = '/auth/openai/callback') {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid OAuth callback port.');
    const registration = await updateOAuth(file, doc => {
      const a = doc.accounts[ACCOUNT];
      doc.extAgentHostId ??= a?.extAgentHostId ?? 'urn:uuid:' + randomUUID();
      return { extAgentHostId: doc.extAgentHostId, clientId: a?.clientId, generation: doc.generation, callbackPath: a?.callbackPath ?? preferred };
    });
    const state = random();
    const sessionId = random();
    const verifier = random();
    const redirectUri = `http://127.0.0.1:${port}${registration.callbackPath}`;
    const params = new URLSearchParams({
      ...(registration.clientId ? { client_id: registration.clientId } : { client_id: 'dynamic_agent_client', agent_name_hint: 'Qiuyue OS' }),
      ext_agent_host_id: registration.extAgentHostId, response_type: 'code', redirect_uri: redirectUri,
      resource: RESOURCE, scope: SCOPE, state, nonce: random(),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    for (const [key, session] of this.sessions) if (session.expires <= Date.now()) this.sessions.delete(key);
    if (this.sessions.size >= 32) throw new Error('Too many pending ChatGPT logins.');
    this.sessions.set(state, { ...registration, sessionId, file, verifier, redirectUri, expires: Date.now() + 600_000 });
    return { sessionId, authUrl: AUTHORIZE_URL + '?' + params, redirectUri, supportsManualPaste: true };
  }

  async complete(file: string, redirectUrl: string, sessionId?: string) {
    let url: URL;
    try { url = new URL(redirectUrl); } catch { throw new Error('Paste the full callback URL.'); }
    const state = url.searchParams.get('state') ?? '';
    const pending = this.sessions.get(state);
    if (!pending || pending.file !== file || pending.expires <= Date.now() || (sessionId !== undefined && pending.sessionId !== sessionId)
      || url.username || url.password || url.origin + url.pathname !== pending.redirectUri) throw new Error('Invalid or expired ChatGPT callback or state.');
    this.sessions.delete(state);
    const clientId = url.searchParams.get('client_id') ?? pending.clientId;
    const code = url.searchParams.get('code');
    if (url.searchParams.has('error') || !code || !clientId || !/^oaiapp_[\w-]+$/.test(clientId)
      || (pending.clientId && clientId !== pending.clientId)) throw new Error('ChatGPT authorization failed or returned an invalid client ID.');
    await updateOAuth(file, async doc => {
      if (doc.generation !== pending.generation) throw new Error('ChatGPT account changed. Start sign-in again.');
      const tokens = await grant({
        grant_type: 'authorization_code', client_id: clientId, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri,
      });
      doc.accounts[ACCOUNT] = {
        provider: 'openai', billingMode: 'subscription', clientId,
        extAgentHostId: pending.extAgentHostId, callbackPath: pending.callbackPath, ...tokens,
      };
      doc.generation = randomUUID();
    });
    return oauthStatus(file);
  }
}

export const USAGE_URL = 'https://chatgpt.com/settings/usage';
function quotaMessage(until: number) {
  return `ChatGPT subscription quota exhausted until ${until}. See ${USAGE_URL}`;
}

function usable(a?: Account): Account {
  if (!a || a.status !== 'ok') throw new InvalidGrant(REAUTH);
  if (a.quotaUntil && a.quotaUntil > Date.now()) throw new QuotaExceeded(quotaMessage(a.quotaUntil));
  return a;
}

function fresh(a: Account) {
  return a.expiresAt > Date.now() + EXPIRY_MARGIN_MS || Date.now() < (a.earliestRefreshAt ?? 0);
}

export async function resolveAccessToken(file: string, options: { force?: boolean; rejected?: string } = {}) {
  const initial = usable(readOAuth(file).accounts[ACCOUNT]);
  if (!options.force && fresh(initial)) return initial.accessToken;
  const token = await updateOAuth(file, async doc => {
    const a = usable(doc.accounts[ACCOUNT]);
    if (options.force ? a.accessToken !== (options.rejected ?? initial.accessToken) : fresh(a)) return a.accessToken;
    try {
      const next = await grant({ grant_type: 'refresh_token', client_id: a.clientId, refresh_token: a.refreshToken }, a);
      Object.assign(a, next);
      return next.accessToken;
    } catch (error) {
      if (!(error instanceof InvalidGrant)) throw error;
      a.status = 'reauth_required';
    }
  });
  if (!token) throw new InvalidGrant(REAUTH);
  return token;
}

function fileFor(credential: CredentialReader) {
  if (!credential.oauthFile) throw new InvalidGrant(REAUTH);
  return credential.oauthFile;
}

export function modelKey(name: string, credential: CredentialReader) {
  return name === CHATGPT ? resolveAccessToken(fileFor(credential)) : credential(name);
}

/** Retry only an explicit HTTP rejection, before any response stream or tool execution. */
export function subscriptionFetch(credential: CredentialReader, request: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(RESOURCE + '/')) throw new Error('ChatGPT credentials require the OpenAI API endpoint.');
    const file = fileFor(credential);
    const send = (token: string) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', 'Bearer ' + token);
      return request(input, { ...init, headers, redirect: 'error' });
    };
    let token: string;
    try { token = await resolveAccessToken(file); }
    catch (error) { return providerError(error); }
    let response = await send(token);
    if (response.status === 401) {
      await response.body?.cancel();
      try { token = await resolveAccessToken(file, { force: true, rejected: token }); }
      catch (error) { return providerError(error); }
      response = await send(token);
      if (response.status === 401) {
        await response.body?.cancel();
        await updateOAuth(file, doc => {
          const a = doc.accounts[ACCOUNT];
          if (a?.accessToken === token) a.status = 'reauth_required';
        });
        return providerError(new InvalidGrant(REAUTH));
      }
    }
    if (response.status === 429) {
      const body = await response.clone().text();
      if (/subscription_sharing_(?:workplace_individual_)?usage_limit_exceeded/.test(body)) {
        const retry = response.headers.get('retry-after') ?? '';
        const at = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        const until = Number.isFinite(at) && at > Date.now() ? at : Date.now() + 900_000;
        await updateOAuth(file, doc => {
          const a = doc.accounts[ACCOUNT];
          if (a?.accessToken === token) a.quotaUntil = Math.max(a.quotaUntil ?? 0, until);
        });
        return providerError(new QuotaExceeded(quotaMessage(until)));
      }
    }
    return response;
  };
}

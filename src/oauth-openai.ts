import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { CredentialReader } from './credentials.js';
import { failure, protectResponse, quotaMessage, type Cooldown } from './oauth-response.js';
export { USAGE_URL } from './oauth-response.js';
import { ISSUER, verifyIdentity } from './oauth-identity.js';
import {
  ACCOUNT, CHATGPT, DIRECT_SCOPE, PLAN_DISABLED, REAUTH, RESOURCE, clearTokens, issuedClient, oauthStatus, subscriptionDelays,
  readOAuth, registrations, updateOAuth, type Account, type CallbackPath,
} from './oauth-store.js';

const AUTHORIZE_URL = ISSUER + '/api/accounts/authorize';
const TOKEN_URL = ISSUER + '/api/accounts/oauth/token';
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`;
const EXPIRY_MARGIN_MS = 3 * 60_000;
const random = () => randomBytes(32).toString('base64url');
const terminal = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused']);
class InvalidGrant extends Error {}
export class SubscriptionChanged extends InvalidGrant {}
class InvalidClient extends Error {}
class InvalidCode extends Error {}
class QuotaExceeded extends Error {}
const validToken = (v: unknown): v is string => typeof v === 'string' && !!v && !/[\s\0]/.test(v);

async function grant(fields: Record<string, string>, nonce: string, previous?: Account) {
  const refreshing = fields.grant_type === 'refresh_token';
  const exchange = async () => fetch(TOKEN_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, resource: RESOURCE }),
  });
  const response = await exchange().catch(() => { throw new Error('ChatGPT token service unavailable.'); });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof data?.error === 'string' ? data.error : data?.error?.code;
    if (response.status < 500 && response.status !== 429) {
      if (refreshing && terminal.has(code)) throw new InvalidGrant(REAUTH);
      if (!refreshing && code === 'invalid_grant') throw new InvalidCode('Authorization code expired. Start sign-in again.');
      if (code === 'invalid_client') throw new InvalidClient('Invalid ChatGPT client configuration.');
    }
    throw new Error(`ChatGPT token request failed (HTTP ${response.status}).`);
  }

  if (!data || (data.client_id !== undefined && data.client_id !== fields.client_id)
    || (data.token_type !== undefined && String(data.token_type).toLowerCase() !== 'bearer')) {
    throw new InvalidGrant('Invalid ChatGPT token response. ' + REAUTH);
  }
  const identity = refreshing && data.id_token === undefined ? undefined
    : await verifyIdentity(data.id_token, fields.client_id!, nonce, refreshing);
  if (identity && previous?.subject && (identity.subject !== previous.subject || identity.issuer !== previous.issuer)) {
    throw new InvalidGrant('The selected ChatGPT account does not match the verified identity.');
  }

  const scopes: string[] = typeof data.scope === 'string' ? data.scope.trim().split(/\s+/).filter(Boolean) : [];
  const enabled = scopes.includes(DIRECT_SCOPE);
  const now = Date.now();
  const expiresAt = now + data.expires_in * 1000;
  if (enabled && (!validToken(data.access_token) || !validToken(data.refresh_token)
    || !Number.isFinite(data.expires_in) || !Number.isSafeInteger(expiresAt) || expiresAt <= now)) {
    throw new InvalidGrant('Invalid ChatGPT token response. ' + REAUTH);
  }
  const raw = data.earliest_refresh_at;
  const earliest = typeof raw === 'string' && !Number.isFinite(Number(raw)) ? Date.parse(raw) : Number(raw);
  return {
    ...identity, nonce, scopes, updatedAt: now, status: enabled ? 'ok' as const : 'plan_disabled' as const,
    accessToken: enabled ? data.access_token as string : undefined,
    refreshToken: validToken(data.refresh_token) ? data.refresh_token : undefined,
    expiresAt: enabled ? expiresAt : undefined,
    earliestRefreshAt: enabled && Number.isFinite(earliest) && earliest > 0 ? earliest < 1e12 ? earliest * 1000 : earliest : undefined,
  };
}

export interface LoginOptions {
  accountId?: string;
  addAccount?: boolean;
  reconsent?: boolean;
}
interface Pending {
  sessionId: string;
  file: string;
  generation?: string;
  logoutRevision?: string;
  accountId?: string;
  clientId?: string;
  extAgentHostId: string;
  redirectUri: string;
  callbackPath: CallbackPath;
  verifier: string;
  nonce: string;
  expires: number;
}

export class OpenAILogins {
  private sessions = new Map<string, Pending>();

  clear() { this.sessions.clear(); }

  async start(file: string, port: number, preferred: CallbackPath = '/auth/openai/callback', options: LoginOptions = {}) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid OAuth callback port.');
    const { accountId, addAccount, reconsent } = options;
    if ((accountId !== undefined && !validToken(accountId)) || (accountId && addAccount)
      || [addAccount, reconsent].some(v => v !== undefined && typeof v !== 'boolean')) throw new Error('Invalid ChatGPT account selection.');
    for (const [key, session] of this.sessions) if (session.expires <= Date.now()) this.sessions.delete(key);
    const registration = await updateOAuth(file, doc => {
      if (doc.accounts[ACCOUNT]?.status === 'revoking') throw new Error('Finish ChatGPT logout before signing in.');
      const retry = !accountId && !addAccount ? doc.retry : undefined;
      const selected = accountId ? registrations(doc).find(a => a.accountId === accountId)
        : addAccount || retry ? undefined : doc.accounts[ACCOUNT];
      if (accountId && !selected) throw new Error('Unknown ChatGPT account.');
      if (reconsent && !selected?.subject) throw new Error('Choose a verified ChatGPT registration first.');
      doc.extAgentHostId ??= 'urn:uuid:' + randomUUID();
      return {
        extAgentHostId: doc.extAgentHostId, accountId: selected?.accountId,
        clientId: selected?.clientId ?? retry?.clientId, generation: doc.generation, logoutRevision: doc.logoutRevision,
        callbackPath: selected?.callbackPath ?? retry?.callbackPath ?? preferred,
      };
    });
    if (this.sessions.size >= 32) throw new Error('Too many pending ChatGPT logins.');
    const state = random(), sessionId = random(), verifier = random(), nonce = random();
    const redirectUri = `http://127.0.0.1:${port}${registration.callbackPath}`;
    // Intentionally do not retain an ID token or put one in the printed CLI URL.
    const params = new URLSearchParams({
      ...(registration.clientId ? { client_id: registration.clientId } : { client_id: 'dynamic_agent_client', agent_name_hint: 'Qiuyue OS' }),
      ...(reconsent ? { prompt: 'consent' } : {}),
      ext_agent_host_id: registration.extAgentHostId, response_type: 'code', redirect_uri: redirectUri,
      resource: RESOURCE, scope: SCOPE, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    this.sessions.set(state, { ...registration, sessionId, file, verifier, nonce, redirectUri, expires: Date.now() + 600_000 });
    return { sessionId, authUrl: AUTHORIZE_URL + '?' + params, redirectUri, supportsManualPaste: true };
  }

  async complete(file: string, redirectUrl: string, sessionId?: string) {
    let url: URL;
    try { url = new URL(redirectUrl); } catch { throw new Error('Paste the full callback URL.'); }
    const state = url.searchParams.get('state') ?? '';
    const pending = this.sessions.get(state);
    if (!pending || pending.file !== file || pending.expires <= Date.now() || (sessionId !== undefined && pending.sessionId !== sessionId)
      || url.username || url.password || url.hash || url.origin + url.pathname !== pending.redirectUri) throw new Error('Invalid or expired ChatGPT callback or state.');
    this.sessions.delete(state);
    const clientId = url.searchParams.get('client_id') ?? pending.clientId;
    const code = url.searchParams.get('code');
    if (url.searchParams.has('error') || !code || !issuedClient(clientId)
      || ['state', 'client_id', 'code'].some(key => url.searchParams.getAll(key).length > 1)
      || (pending.clientId && clientId !== pending.clientId)) throw new Error('ChatGPT authorization failed or returned an invalid client ID.');
    await updateOAuth(file, async (doc, checkpoint) => {
      if (doc.generation !== pending.generation || doc.logoutRevision !== pending.logoutRevision
        || doc.extAgentHostId !== pending.extAgentHostId || pending.expires <= Date.now()) {
        throw new Error('ChatGPT account changed or login expired. Start sign-in again.');
      }
      const previous = registrations(doc).find(a => a.clientId === clientId);
      if (previous?.accountId !== pending.accountId) throw new Error('ChatGPT client ID already registered. Select that account.');
      const tokens = await grant({
        grant_type: 'authorization_code', client_id: clientId, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri,
      }, pending.nonce, previous).catch(error => {
        if (error instanceof InvalidCode && !previous) {
          doc.retry = { clientId, callbackPath: pending.callbackPath };
          checkpoint();
        }
        throw error;
      });
      doc.saved = registrations(doc).filter(a => a !== previous);
      doc.accounts[ACCOUNT] = {
        provider: 'openai', billingMode: 'subscription', clientId, accountId: previous?.accountId ?? randomUUID(),
        extAgentHostId: pending.extAgentHostId, callbackPath: pending.callbackPath, ...tokens,
      };
      delete doc.retry;
      doc.generation = randomUUID();
    });
    return oauthStatus(file);
  }
}

export interface SubscriptionSession {
  readonly accountId: string;
  readonly generation: string;
}

function fileFor(credential: CredentialReader) {
  if (!credential.oauthFile) throw new InvalidGrant(REAUTH);
  return credential.oauthFile;
}

function active(doc: ReturnType<typeof readOAuth>, session?: SubscriptionSession) {
  const a = doc.accounts[ACCOUNT];
  if (session && (doc.generation !== session.generation || a?.accountId !== session.accountId)) {
    throw new SubscriptionChanged('ChatGPT session changed. Start a new request.');
  }
  if (!a || !doc.generation) throw new InvalidGrant(REAUTH);
  if (a.status === 'plan_disabled') throw new InvalidGrant(PLAN_DISABLED);
  if (a.status !== 'ok' || !a.scopes.includes(DIRECT_SCOPE)) throw new InvalidGrant(REAUTH);
  return a;
}

function available(doc: ReturnType<typeof readOAuth>, session?: SubscriptionSession) {
  const a = active(doc, session);
  const delay = subscriptionDelays(a);
  if (delay.quotaExceeded) throw new QuotaExceeded(quotaMessage(delay.quotaUntil));
  if (delay.rateLimitUntil) throw new QuotaExceeded('ChatGPT requests are temporarily paused (rate limited). Try again later.');
  if (delay.retryAt) throw new QuotaExceeded('ChatGPT access expired before refresh is available.');
  return a;
}

/** Capture once per logical call. No tokens or file paths cross the runtime boundary. */
export function captureSubscription(credential: CredentialReader, bound?: SubscriptionSession): SubscriptionSession {
  const doc = readOAuth(fileFor(credential));
  const a = available(doc, bound);
  return bound ?? Object.freeze({ accountId: a.accountId, generation: doc.generation! });
}

/** Check again before delivering a result or dispatching any new tool work. */
export function assertSubscription(credential: CredentialReader, session: SubscriptionSession) {
  active(readOAuth(fileFor(credential)), session);
}

function reusable(a: Account, force: boolean, rejected?: string) {
  const now = Date.now();
  const valid = a.expiresAt! > now;
  const early = (a.earliestRefreshAt ?? 0) > now;
  if (force && rejected === a.accessToken) {
    if (early) throw new QuotaExceeded('ChatGPT refresh is not available yet.');
    return false;
  }
  if (early && !valid) throw new QuotaExceeded('ChatGPT access expired before refresh is available.');
  return valid && (force || early || a.expiresAt! > now + EXPIRY_MARGIN_MS);
}

export async function resolveAccessToken(file: string, options: { force?: boolean; rejected?: string; session?: SubscriptionSession } = {}) {
  const doc = readOAuth(file);
  const initial = available(doc, options.session);
  const session = options.session ?? { accountId: initial.accountId, generation: doc.generation! };
  const rejected = options.rejected ?? initial.accessToken;
  if (reusable(initial, !!options.force, rejected)) return initial.accessToken!;
  const token = await updateOAuth(file, async current => {
    const a = available(current, session);
    if (reusable(a, !!options.force, rejected)) return a.accessToken!;
    try {
      const next = await grant({ grant_type: 'refresh_token', client_id: a.clientId, refresh_token: a.refreshToken! }, a.nonce!, a);
      Object.assign(a, next);
      if (next.status !== 'ok') current.generation = randomUUID();
      return next.accessToken;
    } catch (error) {
      if (!(error instanceof InvalidGrant)) throw error;
      clearTokens(a, 'reauth_required');
      current.generation = randomUUID();
    }
  });
  if (!token) {
    const current = readOAuth(file).accounts[ACCOUNT];
    if (current?.accountId === session.accountId && current.status === 'plan_disabled') {
      throw new InvalidGrant(PLAN_DISABLED);
    }
    throw new InvalidGrant(REAUTH);
  }
  return token;
}

export function modelKey(name: string, credential: CredentialReader) {
  // Pi needs a non-sk marker for Responses shaping. Keep the real bearer at the fetch boundary.
  if (name !== CHATGPT) return credential(name);
  captureSubscription(credential);
  return 'chatgpt-oauth';
}

async function recordCooldown(file: string, session: SubscriptionSession, delay: Cooldown) {
  await updateOAuth(file, doc => {
    const a = active(doc, session);
    for (const key of ['quotaUntil', 'backoffUntil', 'rateLimitUntil'] as const) {
      if (delay[key]) a[key] = Math.max(a[key] ?? 0, delay[key]);
    }
  });
}

/** Bind once, before the first await. Only an explicit initial HTTP rejection can be retried. */
export function subscriptionFetch(credential: CredentialReader, request: typeof fetch = fetch, bound?: SubscriptionSession): typeof fetch {
  let session: SubscriptionSession;
  try { session = bound ?? captureSubscription(credential); }
  catch (error) { return async () => localError(error); }
  const file = fileFor(credential);
  const check = () => assertSubscription(credential, session);
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const catalog = method === 'GET' && url === RESOURCE + '/models';
    if (!catalog && !(method === 'POST' && url === RESOURCE + '/responses')) {
      throw new Error('ChatGPT supports only OpenAI GET /v1/models and POST /v1/responses. Use a separate API key.');
    }
    let token: string;
    const send = async () => {
      const current = available(readOAuth(file), session);
      if (current.expiresAt! <= Date.now()) throw new InvalidGrant(REAUTH);
      token = current.accessToken!;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.delete('host');
      headers.set('Authorization', 'Bearer ' + token);
      const response = await request(input instanceof Request ? input.clone() : url, { ...init, method, headers, redirect: 'error' });
      try { check(); } catch (error) { await response.body?.cancel(); throw error; }
      return response;
    };
    try {
      await resolveAccessToken(file, { session });
      let response = await send();
      if (response.status === 401) {
        await response.body?.cancel();
        if (init?.signal?.aborted || (input instanceof Request && input.signal.aborted)) throw new Error();
        await resolveAccessToken(file, { session, force: true, rejected: token! });
        response = await send();
        if (response.status === 401) {
          await response.body?.cancel();
          await updateOAuth(file, doc => {
            const a = active(doc, session);
            if (a.accessToken === token) {
              clearTokens(a, 'reauth_required');
              doc.generation = randomUUID();
            }
          });
          return failure(401, REAUTH);
        }
      }
      return await protectResponse(response, catalog, check, delay => recordCooldown(file, session, delay), token!);
    } catch (error) { return localError(error); }
  };
}

function localError(error: unknown) {
  if (error instanceof InvalidClient) return failure(400, error.message, 'invalid_client');
  if (error instanceof InvalidGrant) return failure(401, error.message, 'reauth_required');
  if (error instanceof QuotaExceeded) return failure(429, error.message, 'temporarily_unavailable');
  return failure(503, 'ChatGPT service unavailable. Try again later.');
}

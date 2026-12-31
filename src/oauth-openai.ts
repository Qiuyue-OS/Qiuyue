import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { CredentialReader } from './credentials.js';
import { failure, protectResponse, quotaMessage, type Cooldown } from './oauth-response.js';
export { USAGE_URL } from './oauth-response.js';
import { IdentityUnavailable, ISSUER, verifyIdentity } from './oauth-identity.js';
import {
  ACCOUNT, CHATGPT, DIRECT_SCOPE, PLAN_DISABLED, REAUTH, RESOURCE, clearTokens, issuedClient, oauthStatus, subscriptionDelays,
  readOAuth, registrations, updateOAuth, withFileLock, type Account, type CallbackPath,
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
class QuotaExceeded extends Error {}
const validToken = (v: unknown): v is string => typeof v === 'string' && !!v && !/[\s\0]/.test(v);

type FailureStage = 'token' | 'connect' | 'response';

// fetch can wrap a multi-address connection failure in both a cause and an
// AggregateError. Inspect codes only, never echo a message, address or code.
function failureCause(error: unknown) {
  const errors = new Set([error]);
  for (const item of errors) {
    if (!item || typeof item !== 'object') continue;
    const { code, cause } = item as NodeJS.ErrnoException;
    if (item instanceof Error && item.name === 'TimeoutError') return 'timeout';
    if (typeof code === 'string') {
      if (/^(ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_CONNECTION_TIMEOUT|ERR_TLS_HANDSHAKE_TIMEOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(code)) return 'timeout';
      if (code === 'ECONNREFUSED') return 'refused';
      if (/^(ECONNRESET|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE)$/.test(code)) return 'reset';
      if (/^(ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NONAME)$/.test(code)) return 'dns';
      if (/^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE))/.test(code)) return 'tls';
      if (/^(UND_ERR_PRX_TLS|UND_ERR_SOCKS5_|UND_ERR_PROXY|ERR_PROXY_|ERR_TUNNEL_CONNECTION_FAILED)/.test(code)) return 'proxy';
    }
    if (cause) errors.add(cause);
    if (item instanceof AggregateError) for (const nested of item.errors) errors.add(nested);
  }
  return 'internal';
}

// Login also uses grant directly. Keep its safe message without retaining the raw error.
class TokenRequestError extends Error {
  readonly reason;
  constructor(message: string, error: unknown) {
    super(message);
    this.reason = failureCause(error);
  }
}

async function grant(fields: Record<string, string>, onAccepted?: () => void) {
  const refreshing = fields.grant_type === 'refresh_token';
  const exchange = async () => fetch(TOKEN_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, resource: RESOURCE }),
  });
  const response = await exchange().catch(error => { throw new TokenRequestError('ChatGPT token service unavailable.', error); });
  if (!response.ok) {
    const message = `ChatGPT token request failed (HTTP ${response.status}).`;
    const data = await response.json().catch(error => { throw new TokenRequestError(message, error); });
    const code = typeof data?.error === 'string' ? data.error : data?.error?.code;
    if (response.status < 500 && response.status !== 429) {
      if (refreshing && terminal.has(code)) throw new InvalidGrant(REAUTH);
      if (!refreshing && code === 'invalid_grant') throw new Error('Authorization code expired. Start sign-in again.');
      if (code === 'invalid_client') throw new InvalidClient('Invalid ChatGPT client configuration.');
    }
    throw new Error(message);
  }

  // Once a successful refresh has reached us the predecessor may be spent,
  // even when the rest of the body or signing keys never arrive.
  onAccepted?.();
  const data = await response.json().catch(error => { throw new TokenRequestError('Invalid ChatGPT token response. ' + REAUTH, error); });
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || (refreshing && !validToken(data.refresh_token))
    || (data.client_id !== undefined && data.client_id !== fields.client_id)
    || (data.token_type !== undefined && (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer'))) {
    throw new Error('Invalid ChatGPT token response. ' + REAUTH);
  }
  const scopes: string[] = typeof data.scope === 'string' ? data.scope.trim().split(/\s+/).filter(Boolean) : [];
  const enabled = scopes.includes(DIRECT_SCOPE);
  const now = Date.now();
  const expiresAt = now + Number(data.expires_in) * 1000;
  if (enabled && (!validToken(data.access_token) || !validToken(data.refresh_token)
    || !Number.isFinite(data.expires_in) || !Number.isSafeInteger(expiresAt) || expiresAt <= now)) {
    throw new Error('Invalid ChatGPT token response. ' + REAUTH);
  }
  const raw = data.earliest_refresh_at;
  const earliest = typeof raw === 'string' && !Number.isFinite(Number(raw)) ? Date.parse(raw) : Number(raw);
  return {
    idToken: data.id_token as unknown, scopes, updatedAt: now,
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

function checkSelected(a?: Account) {
  if (a?.status === 'revoking') throw new Error('Finish ChatGPT logout before signing in.');
  if (a?.pendingRefresh) throw new Error('Finish verifying the rotated ChatGPT identity or sign out first.');
}

export class OpenAILogins {
  private sessions = new Map<string, Pending>();

  clear() { this.sessions.clear(); }

  async start(file: string, port: number, preferred: CallbackPath = '/auth/openai/callback', options: LoginOptions = {}, setupId?: string) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid OAuth callback port.');
    const { accountId, addAccount, reconsent } = options;
    if ((accountId !== undefined && !validToken(accountId)) || (accountId && addAccount)
      || [addAccount, reconsent].some(v => v !== undefined && typeof v !== 'boolean')) throw new Error('Invalid ChatGPT account selection.');
    for (const [key, session] of this.sessions) if (session.expires <= Date.now()) this.sessions.delete(key);
    const registration = await updateOAuth(file, doc => {
      if (setupId) {
        if (doc.extAgentHostId && doc.setupId !== setupId) throw new Error('ChatGPT setup profile changed.');
        doc.setupId = setupId;
      }
      if (doc.accounts[ACCOUNT]?.status === 'revoking') throw new Error('Finish ChatGPT logout before signing in.');
      const retry = !accountId && !addAccount ? doc.retry : undefined;
      const selected = accountId ? registrations(doc).find(a => a.accountId === accountId)
        : addAccount || retry ? undefined : doc.accounts[ACCOUNT];
      checkSelected(selected);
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
    // Never put an ID token in the printed CLI URL, including during recovery.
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
      checkSelected(previous);
      if (doc.accounts[ACCOUNT]?.status === 'revoking') throw new Error('Finish ChatGPT logout before signing in.');
      if (previous?.accountId !== pending.accountId) throw new Error('ChatGPT client ID already registered. Select that account.');
      // The issued registration survives code-exchange and discovery failures.
      // Keep it separate from the active account and never persist the code.
      if (!previous) {
        doc.retry = { clientId, callbackPath: pending.callbackPath };
        checkpoint();
      }
      const { idToken, ...tokens } = await grant({
        grant_type: 'authorization_code', client_id: clientId, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri,
      });
      const identity = await verifyIdentity(idToken, clientId, pending.nonce, false);
      if (previous?.subject && (identity.subject !== previous.subject || identity.issuer !== previous.issuer)) {
        throw new InvalidGrant('The selected ChatGPT account does not match the verified identity.');
      }
      doc.saved = registrations(doc).filter(a => a !== previous);
      doc.accounts[ACCOUNT] = {
        provider: 'openai', billingMode: 'subscription', clientId, accountId: previous?.accountId ?? randomUUID(),
        extAgentHostId: pending.extAgentHostId, callbackPath: pending.callbackPath,
        nonce: pending.nonce, ...identity, ...tokens, status: tokens.scopes.includes(DIRECT_SCOPE) ? 'ok' : 'plan_disabled',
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

function rotating(doc: ReturnType<typeof readOAuth>, session: SubscriptionSession) {
  const a = doc.accounts[ACCOUNT];
  return doc.generation === session.generation && a?.accountId === session.accountId
    && a.status === 'reauth_required' && !!(a.refreshUnknown || a.pendingRefresh);
}

/** An in-flight operation can encounter either private checkpoint of a normal
 * rotation. Join only that writer, never resume a grant or authorize a pending
 * token. Once the lock is released, an unresolved checkpoint stays unusable. */
export async function awaitSubscription(credential: CredentialReader, session: SubscriptionSession, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = fileFor(credential);
  const doc = readOAuth(file);
  if (!rotating(doc, session)) { active(doc, session); return; }
  await withFileLock(file + '.lock', () => {
    active(readOAuth(file), session);
  }, signal);
  signal?.throwIfAborted();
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

async function verifyRotation(account: Account) {
  const pending = account.pendingRefresh!;
  const identity = await verifyIdentity(pending.idToken, account.clientId, account.nonce!, true);
  if (identity.subject !== account.subject || identity.issuer !== account.issuer) throw new InvalidGrant(REAUTH);
  delete account.pendingRefresh;
  Object.assign(account, identity);
  account.scopes = pending.scopes;
  account.updatedAt = pending.updatedAt;
  account.status = pending.scopes.includes(DIRECT_SCOPE) ? 'ok' : 'plan_disabled';
  if (account.status === 'ok') {
    account.accessToken = pending.accessToken;
    account.expiresAt = pending.expiresAt;
    account.earliestRefreshAt = pending.earliestRefreshAt;
  }
}

/** Recovery verifies only the protected replacement. Never submit another grant. */
export async function resumeVerification(file: string, accountId: string) {
  const verified = await updateOAuth(file, async doc => {
    const account = registrations(doc).find(a => a.accountId === accountId);
    if (account?.status !== 'reauth_required' || !account.pendingRefresh) {
      throw new Error('No pending ChatGPT verification for the selected account.');
    }
    try {
      await verifyRotation(account);
    } catch (error) {
      if (error instanceof IdentityUnavailable) throw error;
      clearTokens(account, 'reauth_required');
      return false;
    }
    if (doc.accounts[ACCOUNT] === account) doc.generation = randomUUID();
    return true;
  });
  if (!verified) throw new InvalidGrant(REAUTH);
  return oauthStatus(file);
}

export async function resolveAccessToken(file: string, options: { force?: boolean; rejected?: string; session?: SubscriptionSession; signal?: AbortSignal } = {}) {
  options.signal?.throwIfAborted();
  const doc = readOAuth(file);
  const pending = doc.accounts[ACCOUNT];
  if (pending?.status === 'reauth_required' && (pending.refreshUnknown || pending.pendingRefresh)) {
    // We may have observed a checkpoint during another process's normal rotation.
    // Join its lock, then reuse only a verified result in the captured generation.
    const waiting = options.session ?? { accountId: pending.accountId, generation: doc.generation! };
    if (!rotating(doc, waiting)) throw new SubscriptionChanged('ChatGPT session changed. Start a new request.');
    const current = await withFileLock(file + '.lock', () => readOAuth(file), options.signal);
    options.signal?.throwIfAborted();
    if (current.accounts[ACCOUNT]?.status === 'ok') {
      const rotated = available(current, waiting);
      if (rotated.expiresAt! <= Date.now()) throw new InvalidGrant(REAUTH);
      return rotated.accessToken!;
    }
    if (options.session || !pending.pendingRefresh || current.generation !== waiting.generation) throw new InvalidGrant(REAUTH);
    await resumeVerification(file, pending.accountId);
    const verified = available(readOAuth(file));
    if (verified.accountId !== pending.accountId || verified.expiresAt! <= Date.now()) throw new InvalidGrant(REAUTH);
    return verified.accessToken!;
  }
  const initial = available(doc, options.session);
  const session = options.session ?? { accountId: initial.accountId, generation: doc.generation! };
  const rejected = options.rejected ?? initial.accessToken;
  if (reusable(initial, !!options.force, rejected)) return initial.accessToken!;
  const token = await updateOAuth(file, async (current, checkpoint) => {
    const a = available(current, session);
    if (reusable(a, !!options.force, rejected)) return a.accessToken!;
    try {
      const { idToken, refreshToken, ...tokens } = await grant({
        grant_type: 'refresh_token', client_id: a.clientId, refresh_token: a.refreshToken!,
      }, () => {
        // A crash during body consumption must not turn into another use of
        // the old rotating grant. Retain it for best-effort logout only.
        a.refreshUnknown = true;
        a.status = 'reauth_required';
        a.scopes = [];
        delete a.accessToken;
        delete a.expiresAt;
        delete a.earliestRefreshAt;
        checkpoint();
      });
      a.refreshToken = refreshToken;
      delete a.refreshUnknown;
      if (idToken !== undefined) {
        if (!validToken(idToken)) throw new InvalidGrant(REAUTH);
        a.pendingRefresh = { ...tokens, idToken };
        checkpoint();
        try { await verifyRotation(a); }
        catch (error) {
          if (error instanceof IdentityUnavailable) throw error;
          throw new InvalidGrant(REAUTH);
        }
      } else {
        Object.assign(a, tokens);
        a.status = tokens.scopes.includes(DIRECT_SCOPE) ? 'ok' : 'plan_disabled';
      }
      if (a.status !== 'ok') current.generation = randomUUID();
      return a.accessToken;
    } catch (error) {
      if (error instanceof InvalidGrant) clearTokens(a, 'reauth_required');
      else if (!a.refreshUnknown && !a.pendingRefresh) throw error;
      current.generation = randomUUID();
      checkpoint();
      if (!(error instanceof InvalidGrant)) throw error;
    }
  }, options.signal);
  options.signal?.throwIfAborted();
  if (!token) {
    const current = readOAuth(file).accounts[ACCOUNT];
    if (current?.accountId === session.accountId && current.status === 'plan_disabled') {
      throw new InvalidGrant(PLAN_DISABLED);
    }
    throw new InvalidGrant(REAUTH);
  }
  if (available(readOAuth(file), session).expiresAt! <= Date.now()) throw new InvalidGrant(REAUTH);
  return token;
}

export function modelKey(name: string, credential: CredentialReader) {
  // Pi needs a non-sk marker for Responses shaping. Keep the real bearer at the fetch boundary.
  if (name !== CHATGPT) return credential(name);
  captureSubscription(credential);
  return 'chatgpt-oauth';
}

async function recordCooldown(file: string, session: SubscriptionSession, delay: Cooldown, signal: AbortSignal) {
  await updateOAuth(file, doc => {
    const a = active(doc, session);
    for (const key of ['quotaUntil', 'backoffUntil', 'rateLimitUntil'] as const) {
      if (delay[key]) a[key] = Math.max(a[key] ?? 0, delay[key]);
    }
  }, signal);
}

/** Bind once, before the first await. Only an explicit initial HTTP rejection can be retried. */
export function subscriptionFetch(credential: CredentialReader, request: typeof fetch = fetch, bound?: SubscriptionSession): typeof fetch {
  let session: SubscriptionSession;
  try { session = bound ?? captureSubscription(credential); }
  catch (error) { return async () => localError(error, 'token'); }
  const file = fileFor(credential);
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const catalog = method === 'GET' && url === RESOURCE + '/models';
    if (!catalog && !(method === 'POST' && url === RESOURCE + '/responses')) {
      throw new Error('ChatGPT supports only OpenAI GET /v1/models and POST /v1/responses. Use a separate API key.');
    }
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, ...(init?.signal ? [init.signal] : []),
      ...(input instanceof Request ? [input.signal] : [])]);
    const check = () => awaitSubscription(credential, session, signal);
    let stage: FailureStage = 'token';
    const send = async () => {
      signal.throwIfAborted();
      let doc = readOAuth(file);
      if (rotating(doc, session)) { await check(); doc = readOAuth(file); }
      const current = available(doc, session);
      if (current.expiresAt! <= Date.now()) throw new InvalidGrant(REAUTH);
      const token = current.accessToken!;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.delete('host');
      headers.set('Authorization', 'Bearer ' + token);
      stage = 'connect';
      const response = await request(input instanceof Request ? input.clone() : url, { ...init, method, headers, signal, redirect: 'error' });
      stage = 'response';
      const receivedAt = Date.now();
      try { await check(); } catch (error) { await response.body?.cancel(); throw error; }
      return { response, token, receivedAt, signal };
    };
    try {
      await resolveAccessToken(file, { session, signal });
      let attempt = await send();
      if (attempt.response.status === 401) {
        await attempt.response.body?.cancel();
        stage = 'token';
        await resolveAccessToken(file, { session, signal, force: true, rejected: attempt.token });
        attempt = await send();
        // A second admission rejection is not a terminal refresh error. It may
        // even refer to a token already rotated by another caller. Report it
        // through the same sanitized boundary without mutating the grant.
      }
      return await protectResponse(attempt, catalog, check, delay => recordCooldown(file, session, delay, signal), () => cancel.abort());
    } catch (error) {
      if (signal.aborted) throw new DOMException('ChatGPT request cancelled.', 'AbortError');
      return localError(error, stage);
    }
  };
}

function localError(error: unknown, stage: FailureStage) {
  if (error instanceof InvalidClient) return failure(400, error.message, 'invalid_client');
  if (error instanceof InvalidGrant) return failure(401, error.message, 'reauth_required');
  if (error instanceof QuotaExceeded) return failure(429, error.message, 'temporarily_unavailable');
  const cause = error instanceof TokenRequestError ? error.reason : failureCause(error);
  return failure(503, `ChatGPT service unavailable. Try again later. stage=${stage} cause=${cause}`);
}

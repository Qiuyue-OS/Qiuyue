import { createSecretReader, decodeSecret, encodeSecret } from './vault.js';
import { DEEPSEEK, deepSeekStore } from './deepseek-store.js';
import { ISSUER, revokeSession } from './oauth-identity.js';
import { piAccount, validatePiGrants, type PiGrants } from './pi-accounts.js';
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writePrivate } from './platform-io.js';
import type { CredentialReader } from './credentials.js';

export const CHATGPT = 'OPENAI_CHATGPT_OAUTH';
export const RESOURCE = 'https://api.openai.com/v1';
export const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
export const ACCOUNT = 'openai-chatgpt';
export const PLAN_DISABLED = 'Enable ChatGPT plan usage with --reconsent or configure a separate API key.';
export const REAUTH = 'Sign in again with ChatGPT using qiuyue auth openai login.';

export type CallbackPath = '/auth/openai/callback' | '/auth/callback';
export const issuedClient = (v: unknown): v is string => typeof v === 'string' && /^oaiapp_[\w-]{1,240}$/.test(v);
export const validToken = (v: unknown): v is string => typeof v === 'string' && !!v && !/[\s\0]/.test(v);

export interface AccessGrant {
  accessToken?: string;
  expiresAt?: number;
  earliestRefreshAt?: number;
  updatedAt: number;
  scopes: string[];
}

/** The replacement refresh token stays on the account for best-effort logout. */
export interface PendingRefresh extends AccessGrant {
  idToken: string;
}

export interface Account extends AccessGrant {
  accountId: string;
  provider: 'openai';
  billingMode: 'subscription';
  clientId: string;
  extAgentHostId: string;
  callbackPath: CallbackPath;
  issuer?: string;
  subject?: string;
  nonce?: string;
  refreshToken?: string;
  pendingRefresh?: PendingRefresh;
  refreshUnknown?: true;
  accountLabel?: string;
  plan?: string;
  status: 'ok' | 'plan_disabled' | 'reauth_required' | 'signed_out' | 'revoking';
  quotaUntil?: number;
  backoffUntil?: number;
  rateLimitUntil?: number;
}

export interface OAuthDocument {
  version: 2;
  accounts: { [ACCOUNT]?: Account };
  saved: Account[];
  pi?: PiGrants;
  setupId?: string;
  extAgentHostId?: string;
  generation?: string;
  logoutRevision?: string;
  retry?: { clientId: string; callbackPath: CallbackPath };
}

export function registrations(doc: OAuthDocument) {
  const active = doc.accounts[ACCOUNT];
  return active ? [active, ...doc.saved] : doc.saved;
}

function assertSetup(doc: OAuthDocument, setupId: string) {
  if (doc.extAgentHostId && doc.setupId !== setupId) throw new Error('Restore the configuration before selecting an account.');
}

/** Bind at publication under the writer lock, not just when the login started. */
export function bindOAuthHost(doc: OAuthDocument, setupId?: string) {
  if (setupId) {
    assertSetup(doc, setupId);
    doc.setupId = setupId;
  }
  return doc.extAgentHostId ??= 'urn:uuid:' + randomUUID();
}

export function clearAccess(a: Account) {
  a.scopes = [];
  delete a.accessToken;
  delete a.expiresAt;
  delete a.earliestRefreshAt;
}

export function clearTokens(a: Account, status: 'reauth_required' | 'signed_out') {
  a.status = status;
  clearAccess(a);
  delete a.refreshToken;
  delete a.pendingRefresh;
  delete a.refreshUnknown;
  delete a.nonce;
  delete a.quotaUntil;
  delete a.backoffUntil;
  delete a.rateLimitUntil;
}

// The guard inode is permanent. SQLite's OS lock disappears on process exit,
// even if the process was stopped before its first application-level write.
function tryLock(path: string) {
  const guard = path + '.guard';
  try { closeSync(openSync(guard, 'wx', 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = lstatSync(guard);
  if (!stat.isFile() || stat.size || stat.nlink !== 1) throw new Error('Unrecognized OAuth recovery file.');
  const db = new DatabaseSync(guard);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    return {
      release: () => db.close(),
      assertOwner() {
        const current = lstatSync(guard);
        if (current.dev !== stat.dev || current.ino !== stat.ino || !current.isFile() || current.nlink !== 1) {
          throw new Error('Lost the OAuth file lock.');
        }
      },
    };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode !== 5) throw error;
  }
}

/** Serialize the revision check and rename across WebUI and daemon writers. */
export function withCredentialLock<T>(file: string, write: () => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = tryLock(oauthFile(file) + '.deepseek.lock');
  if (!lock) throw new Error('Credentials are being updated. Reload before saving.');
  try { lock.assertOwner(); return write(); } finally { lock.release(); }
}

export async function withFileLock<T>(path: string, fn: (assertOwner: () => void) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const lock = tryLock(path);
    if (!lock) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(50 + Math.random() * 100, remaining), undefined, { signal });
      continue;
    }
    try { return await fn(lock.assertOwner); }
    finally { lock.release(); }
  }
  throw new Error('Timed out waiting for the OAuth file lock.');
}

export function oauthFile(credentialsFile: string) {
  return join(dirname(credentialsFile), 'credentials.oauth.json');
}

const hostId = (s: unknown) => typeof s === 'string' && /^urn:uuid:[a-f0-9-]{36}$/i.test(s);
const validPath = (s: unknown) => s === '/auth/openai/callback' || s === '/auth/callback';

function parseDocument(doc: any): OAuthDocument {
  if (doc?.pi !== undefined) validatePiGrants(doc.pi);
  if (!doc?.accounts || typeof doc.accounts !== 'object' || Array.isArray(doc.accounts)
    || Object.keys(doc.accounts).some(k => k !== ACCOUNT)
    || (doc.extAgentHostId !== undefined && !hostId(doc.extAgentHostId))) throw new Error();
  const a = doc.accounts[ACCOUNT];
  if (doc.setupId !== undefined && (typeof doc.setupId !== 'string' || !/^[a-f0-9]{64}$/.test(doc.setupId))) throw new Error();
  if ((ACCOUNT in doc.accounts && !a) || doc.version !== 2 || !Array.isArray(doc.saved) || !hostId(doc.extAgentHostId)
    || (doc.generation !== undefined && !validToken(doc.generation))
    || (doc.retry !== undefined && (!issuedClient(doc.retry?.clientId) || !validPath(doc.retry.callbackPath)))) throw new Error();
  const ids = new Set(), clients = new Set();
  for (const account of registrations(doc)) {
    if (!account || account.provider !== 'openai' || account.billingMode !== 'subscription'
      || !issuedClient(account.clientId) || !validToken(account.accountId)
      || ids.has(account.accountId) || clients.has(account.clientId)
      || account.extAgentHostId !== doc.extAgentHostId || !validPath(account.callbackPath)
      || !['ok', 'plan_disabled', 'reauth_required', 'signed_out', 'revoking'].includes(account.status)
      || !Array.isArray(account.scopes) || !account.scopes.every(validToken)
      || [account.accessToken, account.refreshToken].some(v => v !== undefined && !validToken(v))
      || [account.expiresAt, account.earliestRefreshAt, account.quotaUntil, account.backoffUntil, account.rateLimitUntil]
        .some(v => v !== undefined && !Number.isFinite(v))
      || [account.accountLabel, account.plan, account.subject].some(v => v !== undefined && typeof v !== 'string')
      || (['ok', 'plan_disabled'].includes(account.status)
        && (!doc.generation || account.issuer !== ISSUER || !account.subject?.trim() || !validToken(account.nonce)))
      || (account.status === 'ok' && (!account.scopes.includes(DIRECT_SCOPE)
        || !account.accessToken || !account.refreshToken || !account.expiresAt))) throw new Error();
    const pending = account.pendingRefresh;
    if ((account.refreshUnknown !== undefined && account.refreshUnknown !== true)
      || ((pending !== undefined || account.refreshUnknown) && (account.accessToken !== undefined
        || !['reauth_required', 'revoking'].includes(account.status)))
      || (pending !== undefined && (account.refreshUnknown || !validToken(pending?.idToken) || !validToken(account.nonce)
        || !validToken(account.refreshToken) || account.issuer !== ISSUER || !account.subject || !Array.isArray(pending.scopes) || !pending.scopes.every(validToken)
        || !Number.isFinite(pending.updatedAt) || (pending.earliestRefreshAt !== undefined && !Number.isFinite(pending.earliestRefreshAt))
        || (pending.scopes.includes(DIRECT_SCOPE) && (!validToken(pending.accessToken) || !Number.isFinite(pending.expiresAt)))))) throw new Error();
    ids.add(account.accountId);
    clients.add(account.clientId);
  }
  if (clients.has(doc.retry?.clientId)) throw new Error();
  return doc;
}

export function validateOAuthText(text: string): OAuthDocument {
  try { return parseDocument(JSON.parse(text)); }
  catch { throw new Error('Invalid private ChatGPT OAuth document.'); }
}

function readPrivateOAuth(file: string, read?: () => OAuthDocument): OAuthDocument {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { version: 2, accounts: {}, saved: [] };
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error();
    return read ? read() : validateOAuthText(decodeSecret(file, 'oauth', readFileSync(file, 'utf8')));
  } catch {
    throw new Error('Cannot read the private ChatGPT OAuth file. Check the file and owner-only permissions.');
  }
}

export function readOAuth(file: string) {
  return readPrivateOAuth(file);
}

/** One response stream may check the same registration on every delivery. */
export function createOAuthReader(file: string) {
  const read = createSecretReader(file, 'oauth', validateOAuthText);
  return () => readPrivateOAuth(file, read);
}

/** Only remove a private staged publication whose embedded write ID matches
 * the exclusive writer's filename. Old, partial or unrelated files stay put. */
function cleanStaged(file: string, host: string | undefined) {
  const prefix = basename(file) + '.';
  for (const name of readdirSync(dirname(file))) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const id = name.slice(prefix.length, -4);
    const path = join(dirname(file), name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    let owned = false;
    if (stat.isFile() && stat.nlink === 1 && /^[a-f0-9-]{36}$/.test(id)
      && (process.platform === 'win32' || (stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600))) {
      try {
        const data = JSON.parse(decodeSecret(file, 'oauth', readFileSync(path, 'utf8')));
        owned = data?.version === 2 && data.writeId === id && parseDocument(data).extAgentHostId === host;
      } catch { /* Never print partially written credentials. */ }
    }
    if (!owned) {
      process.emitWarning('Unrecognized OAuth temporary file retained. Inspect the private credential directory.');
      continue;
    }
    const current = lstatSync(path);
    if (current.ino === stat.ino && current.dev === stat.dev && current.nlink === 1) unlinkSync(path);
  }
}

export function updateOAuth<T>(file: string, change: (doc: OAuthDocument, checkpoint: () => void) => T | Promise<T>, signal?: AbortSignal) {
  return withFileLock(file + '.lock', async assertOwner => {
    const doc = readOAuth(file);
    cleanStaged(file, doc.extAgentHostId);
    let original = JSON.stringify(doc);
    const checkpoint = () => {
      const next = JSON.stringify(doc);
      if (original === next) return;
      assertOwner();
      parseDocument(doc);
      writePrivate(file, writeId => encodeSecret(file, 'oauth', JSON.stringify({ ...doc, writeId }, null, 2) + '\n'));
      original = next;
    };
    const result = await change(doc, checkpoint);
    checkpoint();
    return result;
  }, signal);
}

export function subscriptionDelays(account?: Account) {
  const now = Date.now();
  const future = (v?: number) => v && v > now ? v : undefined;
  const enabled = account?.status === 'ok' ? account : undefined;
  const quotaUntil = future(enabled?.quotaUntil);
  const backoffUntil = future(enabled?.backoffUntil);
  const rateLimitUntil = future(enabled?.rateLimitUntil);
  const refreshWait = enabled && enabled.expiresAt! <= now ? future(enabled.earliestRefreshAt) : undefined;
  return {
    quotaExceeded: !!(quotaUntil || backoffUntil), quotaUntil, backoffUntil, rateLimitUntil,
    retryAt: Math.max(quotaUntil ?? 0, backoffUntil ?? 0, rateLimitUntil ?? 0, refreshWait ?? 0) || undefined,
  };
}

function recovery(a?: Account) {
  if (a?.status !== 'reauth_required') return;
  if (a.pendingRefresh) return 'verification_pending' as const;
  if (a.refreshUnknown) return 'refresh_unknown' as const;
}

export function oauthStatus(source: string | OAuthDocument, setupId?: string) {
  const doc = typeof source === 'string' ? readOAuth(source) : source;
  if (setupId) assertSetup(doc, setupId);
  const account = doc.accounts[ACCOUNT];
  return {
    billingMode: 'subscription' as const, status: account?.status ?? 'signed_out',
    recovery: recovery(account), accountId: account?.accountId, accountLabel: account?.accountLabel, plan: account?.plan,
    clientIdPrefix: account?.clientId.slice(0, 12), planEnabled: account?.status === 'ok',
    accounts: registrations(doc).map(a => ({
      accountId: a.accountId, accountLabel: a.accountLabel, plan: a.plan, active: a === account, status: a.status, recovery: recovery(a),
    })),
    registrationPending: !!doc.retry,
    expiresAt: account?.expiresAt, earliestRefreshAt: account?.earliestRefreshAt,
    ...subscriptionDelays(account),
  };
}

export async function logout(file: string, accountId?: string) {
  return updateOAuth(file, async (doc, checkpoint) => {
    const account = accountId === undefined ? doc.accounts[ACCOUNT] : registrations(doc).find(a => a.accountId === accountId);
    if (accountId !== undefined && !account) throw new Error('Unknown ChatGPT account.');
    bindOAuthHost(doc);
    doc.logoutRevision = randomUUID();
    if (account === doc.accounts[ACCOUNT]) doc.generation = randomUUID();
    let revocation: 'confirmed' | 'unconfirmed' | 'not_needed' = 'not_needed';
    if (account) {
      const refresh = account.refreshToken;
      // Publish the invalidation before waiting on discovery or revocation.
      // A process interrupted here can resume logout but cannot send any requests.
      account.status = 'revoking';
      checkpoint();
      // HTTP 200 cannot prove revocation of a replacement whose response was lost.
      const confirmed = refresh && await revokeSession(account.clientId, refresh);
      if (account.refreshUnknown) revocation = 'unconfirmed';
      else if (refresh) revocation = confirmed ? 'confirmed' : 'unconfirmed';
      clearTokens(account, 'signed_out');
    }
    return {
      ...oauthStatus(doc), revocation, loggedOutAccountId: accountId,
      ...(revocation === 'unconfirmed' ? { warning: 'Remote revocation was not confirmed. Disconnect the app in ChatGPT Settings.' } : {}),
    };
  });
}

export function credentialReady(name: string, credential: CredentialReader, modelId?: string) {
  const account = piAccount(name);
  if (account) {
    if (!credential.oauthFile) return false;
    try {
      const grant = readOAuth(credential.oauthFile).pi?.[account.provider]?.credential;
      return !!grant && (!modelId || account.provider !== 'github-copilot'
        || (Array.isArray(grant.availableModelIds) && grant.availableModelIds.includes(modelId)));
    } catch { return false; }
  }
  if (name === DEEPSEEK) {
    try { return deepSeekStore(credential).grant?.status === 'ok'; } catch { return false; }
  }
  return name === CHATGPT ? !!credential.oauthFile && readOAuth(credential.oauthFile).accounts[ACCOUNT]?.status === 'ok' : !!credential(name);
}

export function subscription(name?: string) {
  return name === CHATGPT || piAccount(name) ? { billingMode: 'subscription' as const } : {};
}

export function oauthSecrets(file?: string) {
  if (file) try {
    const doc = readOAuth(file);
    const values = registrations(doc).flatMap(a => [a.accessToken, a.refreshToken, a.pendingRefresh?.idToken, a.pendingRefresh?.accessToken].filter(validToken));
    for (const { credential } of Object.values(doc.pi ?? {})) {
      if (credential) values.push(credential.access, credential.refresh);
    }
    return values;
  } catch { /* A file being repaired must not disable existing filters. */ }
  return [];
}

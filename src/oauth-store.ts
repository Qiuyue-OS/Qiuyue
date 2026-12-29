import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writePrivate } from './platform-io.js';
import type { CredentialReader } from './credentials.js';

export const CHATGPT = 'OPENAI_CHATGPT_OAUTH';
export const RESOURCE = 'https://api.openai.com/v1';
export const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
export const ACCOUNT = 'openai-chatgpt';
export const REAUTH = 'Sign in again with ChatGPT using qiuyue auth openai login.';

export interface Account {
  provider: 'openai';
  billingMode: 'subscription';
  clientId: string;
  extAgentHostId: string;
  callbackPath?: '/auth/openai/callback' | '/auth/callback';
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  earliestRefreshAt?: number;
  scopes: string[];
  accountLabel?: string;
  plan?: string;
  updatedAt: number;
  status: 'ok' | 'reauth_required';
  quotaUntil?: number;
}

interface Document {
  version: 1;
  accounts: { [ACCOUNT]?: Account };
  extAgentHostId?: string;
  generation?: string;
}

function readLock(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function removeIfOwned(path: string, owner: string) {
  try { if (readLock(path) === owner) unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function stale(path: string, text: string) {
  let meta;
  try { meta = JSON.parse(text); } catch { /* A new lock can still be empty. */ }
  const started = Number.isFinite(meta?.startedAt) ? meta.startedAt : statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  if (started !== undefined && Date.now() - started > 30_000) return true;
  if (Number.isSafeInteger(meta?.pid) && meta.pid > 0) {
    try { process.kill(meta.pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  return false;
}

/** Serialize rotating grants across processes. Token requests have a shorter timeout than the lease. */
export async function withFileLock<T>(path: string, fn: (assertOwner: () => void) => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    let fd;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = readLock(path);
      if (owner !== undefined && stale(path, owner)) removeIfOwned(path, owner);
      else await delay(50 + Math.random() * 100);
      continue;
    }
    const owner = JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: randomUUID() });
    try {
      try { writeFileSync(fd, owner); } finally { closeSync(fd); }
      return await fn(() => {
        if (readLock(path) !== owner) throw new Error('Lost the OAuth file lock.');
      });
    } finally { removeIfOwned(path, owner); }
  }
  throw new Error('Timed out waiting for the OAuth file lock.');
}

export function oauthFile(credentialsFile: string) {
  return join(dirname(credentialsFile), 'credentials.oauth.json');
}

export function readOAuth(file: string): Document {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const a = doc?.accounts?.[ACCOUNT];
    if ((doc?.extAgentHostId !== undefined && !/^urn:uuid:[a-f0-9-]{36}$/i.test(doc.extAgentHostId))
      || doc?.version !== 1 || !doc.accounts || typeof doc.accounts !== 'object' || Array.isArray(doc.accounts)
      || (a !== undefined && (a?.provider !== 'openai' || a.billingMode !== 'subscription'
        || !['ok', 'reauth_required'].includes(a.status) || !Number.isFinite(a.expiresAt)
        || !Array.isArray(a.scopes) || !a.scopes.includes(DIRECT_SCOPE)
        || ![a.clientId, a.extAgentHostId, a.accessToken, a.refreshToken].every(v => typeof v === 'string' && v && !/[\s\0]/.test(v))
        || !/^oaiapp_[\w-]+$/.test(a.clientId) || !/^urn:uuid:[a-f0-9-]{36}$/i.test(a.extAgentHostId)
        || (a.callbackPath !== undefined && !['/auth/callback', '/auth/openai/callback'].includes(a.callbackPath))
        || (a.earliestRefreshAt !== undefined && !Number.isFinite(a.earliestRefreshAt))
        || (a.quotaUntil !== undefined && !Number.isFinite(a.quotaUntil))
        || [a.accountLabel, a.plan].some(v => v !== undefined && typeof v !== 'string')))) throw new Error();
    return doc;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, accounts: {} };
    throw new Error('Cannot read the private ChatGPT OAuth file.');
  }
}

export function updateOAuth<T>(file: string, change: (doc: Document) => T | Promise<T>) {
  return withFileLock(file + '.lock', async assertOwner => {
    const doc = readOAuth(file);
    const original = JSON.stringify(doc);
    const result = await change(doc);
    if (original !== JSON.stringify(doc)) {
      assertOwner();
      writePrivate(file, JSON.stringify(doc, null, 2) + '\n');
    }
    return result;
  });
}

export function oauthStatus(file: string) {
  const account = readOAuth(file).accounts[ACCOUNT];
  const quotaUntil = account?.quotaUntil && account.quotaUntil > Date.now() ? account.quotaUntil : undefined;
  return {
    billingMode: 'subscription', status: account?.status ?? 'signed_out',
    accountLabel: account?.accountLabel, plan: account?.plan, clientIdPrefix: account?.clientId.slice(0, 12),
    expiresAt: account?.expiresAt, earliestRefreshAt: account?.earliestRefreshAt,
    quotaExceeded: !!quotaUntil, quotaUntil,
  };
}

export async function logout(file: string) {
  await updateOAuth(file, doc => {
    doc.extAgentHostId ??= doc.accounts[ACCOUNT]?.extAgentHostId;
    delete doc.accounts[ACCOUNT];
    doc.generation = randomUUID();
  });
  return oauthStatus(file);
}

export function credentialReady(name: string, credential: CredentialReader) {
  return name === CHATGPT ? !!credential.oauthFile && oauthStatus(credential.oauthFile).status === 'ok' : !!credential(name);
}

export function subscription(name?: string) {
  return name === CHATGPT ? { billingMode: 'subscription' as const } : {};
}

export function oauthSecrets(file?: string) {
  if (file) try {
    const a = readOAuth(file).accounts[ACCOUNT];
    if (a) return [a.accessToken, a.refreshToken];
  } catch { /* A file being repaired must not disable existing filters. */ }
  return [];
}

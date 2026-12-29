import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) throw new Error('Invalid OAuth lock file.');
    return readFileSync(path, 'utf8');
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function removeIfOwned(path: string, owner: string) {
  try { if (readLock(path) === owner) unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function deadOwner(text: string) {
  if (!text) return false; // The exclusive creator may still be writing.
  let meta;
  try { meta = JSON.parse(text); } catch { /* report without quoting the file */ }
  if (!Number.isSafeInteger(meta?.pid) || meta.pid <= 0 || !Number.isFinite(meta.startedAt)
    || typeof meta.nonce !== 'string' || !/^[a-f0-9-]{36}$/i.test(meta.nonce) || Object.keys(meta).length !== 3) {
    throw new Error('Unrecognized OAuth lock file. Check the credential directory.');
  }
  try { process.kill(meta.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return false;
}

// Only competing reapers need arbitration. Keep an empty sidecar inode and use
// SQLite's OS lock (released even on a crash) across the read/unlink pair.
function recover(path: string, owner: string) {
  const guard = path + '.guard';
  try { closeSync(openSync(guard, 'wx', 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = lstatSync(guard);
  if (!stat.isFile() || stat.size || stat.nlink !== 1) throw new Error('Unrecognized OAuth recovery file.');
  const db = new DatabaseSync(guard);
  try {
    db.exec('PRAGMA busy_timeout=100; BEGIN EXCLUSIVE');
    removeIfOwned(path, owner);
  } catch (error) {
    if ((error as { errcode?: number }).errcode !== 5) throw error;
  } finally { db.close(); }
}

/** A slow or suspended owner may still be rotating tokens. Never take its lock by age. */
export async function withFileLock<T>(path: string, fn: (assertOwner: () => void) => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    let fd;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = readLock(path);
      if (owner !== undefined && deadOwner(owner)) recover(path, owner);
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
    const stat = lstatSync(file);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error();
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

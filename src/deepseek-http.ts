import type { CredentialReader } from './credentials.js';
import { API, PLATFORM, changed, DeepSeekError, deepSeekStore, signIn, unavailable, watchDeepSeek } from './deepseek-store.js';
import { readAppVersion } from './version.js';
import { randomUUID } from 'node:crypto';

export const messagesUrl = API + '/anthropic/v1/messages';
export const catalogUrl = API + '/models';
const currentPath = '/auth-api/v0/users/current';
const summaryPath = '/api/v0/users/get_user_summary';
const logoutPath = '/auth-api/v0/users/logout';
type PlatformPath = typeof currentPath | typeof summaryPath | typeof logoutPath
  | `/auth-api/v0/dsh/${'auth_init' | 'auth_exchange' | 'auth_cancel'}`;

const client = { 'x-client-platform': 'web', 'x-client-version': readAppVersion(), 'user-agent': 'QiuyueOS/' + readAppVersion() };
export type Locale = 'zh_CN' | 'en_US';

async function json(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw unavailable();
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 65536) throw unavailable();
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Keep all upstream diagnostics and even JSON parser excerpts out of the operator API. */
async function safe<T>(work: () => Promise<T>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof DeepSeekError) throw error;
    throw unavailable();
  }
}

export function platformRequest(path: PlatformPath, locale: Locale, options: {
  signal?: AbortSignal; body?: object; token?: string;
}) {
  return safe(async () => {
    const timeout = AbortSignal.timeout(15_000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const account = path === currentPath || path === summaryPath;
    const response = await fetch(PLATFORM + path, {
      method: account ? 'GET' : 'POST', signal, redirect: 'error',
      headers: {
        ...client, 'x-client-bundle-id': '', 'x-client-locale': locale,
        'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
        ...(options.body && { 'content-type': 'application/json' }),
        ...(options.token && { 'x-dsh-auth-token': options.token }),
      },
      ...(options.body && { body: JSON.stringify(options.body) }),
    });
    if (account && response.status === 401) {
      void response.body?.cancel().catch(() => {});
      throw signIn();
    }
    const envelope = await json(response);
    if (account && envelope?.code === 40003) throw signIn();
    if (envelope?.code !== 0 || envelope.data?.biz_code !== 0) throw unavailable();
    return envelope.data.biz_data;
  });
}

function active(credential: CredentialReader, generation: string) {
  const store = deepSeekStore(credential);
  if (store.grant?.generation !== generation || !store.grant.token) throw changed();
  return { store, grant: store.grant, token: store.grant.token };
}

function invalidate(credential: CredentialReader, generation: string) {
  const { store, grant } = active(credential, generation);
  store.save({ issuer: PLATFORM, generation: randomUUID(), deviceId: grant.deviceId, status: 'reauth_required' });
}

/** SDK authentication is a placeholder. Never forward SDK or configured headers to the account channel. */
export function deepSeekFetch(credential: CredentialReader, generation: string, request: typeof fetch = fetch, onDispatch?: () => void): typeof fetch {
  return (input, init) => safe(async () => {
    const original = input instanceof Request ? input : undefined;
    const url = original?.url ?? String(input);
    const method = (init?.method ?? original?.method ?? 'GET').toUpperCase();
    const catalog = method === 'GET' && url === catalogUrl;
    if (!catalog && !(method === 'POST' && (url === messagesUrl || url === messagesUrl + '?beta=true'))) {
      throw new DeepSeekError(400, 'Unsupported DeepSeek account endpoint.');
    }
    const body = catalog ? undefined : init?.body ?? await original?.text();
    const { token } = active(credential, generation);
    (init?.signal ?? original?.signal)?.throwIfAborted();
    if (!catalog) onDispatch?.();
    const response = await request(catalog ? catalogUrl : messagesUrl, {
      method, redirect: 'error', signal: init?.signal ?? original?.signal,
      headers: {
        ...client, 'x-dsh-auth-token': token, accept: catalog ? 'application/json' : 'text/event-stream',
        ...(!catalog && { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }),
      },
      body,
    });
    try {
      active(credential, generation);
      if (!catalog && response.status === 401) invalidate(credential, generation);
      if (!response.ok) throw unavailable();
      return response;
    } catch (error) {
      void response.body?.cancel().catch(() => {});
      throw error;
    }
  });
}

export function deepSeekCatalog(credential: CredentialReader, request: typeof fetch, signal: AbortSignal, fallback: string[]) {
  const grant = deepSeekStore(credential).grant;
  if (!grant?.token) throw signIn();
  const guard = watchDeepSeek(() => { active(credential, grant.generation); }, signal);
  return guard.run(async () => {
    try {
      const response = await deepSeekFetch(credential, grant.generation, request)(catalogUrl, { signal: guard.signal });
      const { data } = await json(response);
      const allowed = new Set(fallback);
      const models = data.map((item: { id: string }) => item.id).filter((id: string) => allowed.has(id)) as string[];
      if (models.length) return models;
    } catch { /* The model directory is advisory and never invalidates a login. */ }
    return fallback;
  });
}

async function accountDetail(credential: CredentialReader, generation: string, path: typeof currentPath | typeof summaryPath, locale: Locale, signal: AbortSignal) {
  const { token } = active(credential, generation);
  try { return await platformRequest(path, locale, { token, signal }); }
  catch (error) {
    if (error instanceof DeepSeekError && error.status === 422) invalidate(credential, generation);
    throw error;
  }
}

function amount(value: unknown) {
  if (typeof value !== 'string' || !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) throw unavailable();
  return value;
}
function currency(value: unknown) {
  if (value !== 'CNY' && value !== 'USD') throw unavailable();
  return value;
}
type Balance = { currency: string; topUp: string | null; bonus: string | null; total: string | null };

export function deepSeekBalance(credential: CredentialReader, source: string | null, locale: Locale,
  keyName = 'DEEPSEEK_API_KEY', expectedRevision?: string) {
  const { grant, key, revision } = deepSeekStore(credential, keyName);
  if (expectedRevision !== undefined && expectedRevision !== revision) throw changed();
  if (source !== 'apiKey' && source !== 'oauth') throw new DeepSeekError(400, 'Select a balance source.');
  if (source === 'apiKey' && !key) throw new DeepSeekError(422, 'Set the DeepSeek API key first.');
  if (source === 'oauth' && !grant?.token) throw signIn();
  const check = () => {
    const now = deepSeekStore(credential, keyName);
    if (expectedRevision !== undefined && now.revision !== expectedRevision) throw changed();
    if (source === 'apiKey' ? now.key !== key : now.grant?.generation !== grant?.generation) throw changed();
  };
  const guard = watchDeepSeek(check, AbortSignal.timeout(16_000));
  return safe(() => guard.run(async () => {
    if (source === 'apiKey') {
      const data = await json(await fetch(API + '/user/balance', {
        method: 'GET', headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: guard.signal,
      }));
      if (typeof data?.is_available !== 'boolean' || !Array.isArray(data.balance_infos)) throw unavailable();
      const balances: Balance[] = data.balance_infos.map((row: Record<string, unknown>) => ({
        currency: currency(row.currency), topUp: amount(row.topped_up_balance), bonus: amount(row.granted_balance), total: amount(row.total_balance),
      }));
      return { source, isAvailable: data.is_available, balances };
    }
    const data = await accountDetail(credential, grant!.generation, summaryPath, locale, guard.signal);
    const balances = new Map<string, Balance>();
    for (const [list, field] of [[data.normal_wallets, 'topUp'], [data.bonus_wallets, 'bonus']] as const) {
      if (!Array.isArray(list)) throw unavailable();
      for (const row of list) {
        const code = currency(row.currency);
        const item = balances.get(code) ?? { currency: code, topUp: null, bonus: null, total: null };
        if (item[field] !== null) throw unavailable();
        item[field] = amount(row.balance);
        balances.set(code, item);
      }
    }
    return { source, isAvailable: null, balances: [...balances.values()] };
  }));
}

export function deepSeekProfile(credential: CredentialReader, generation: string, locale: Locale) {
  const guard = watchDeepSeek(() => { active(credential, generation); });
  return guard.run(async () => {
    const account = await accountDetail(credential, generation, currentPath, locale, guard.signal);
    if (typeof account?.email !== 'string') throw unavailable();
    // No provider session fields, email or phone number leave the account channel.
  });
}

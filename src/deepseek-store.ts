import type { CredentialReader } from './credentials.js';
import { waitFor } from './async.js';

export const DEEPSEEK = 'DEEPSEEK_PLATFORM_OAUTH';
export const GRANT = 'QIUYUE_DSH_GRANT';
export const PLATFORM = 'https://platform.deepseek.com';
export const API = 'https://api.deepseek.com';
export const deepSeekReserved = (name: unknown) => name === DEEPSEEK || name === GRANT;

export interface DeepSeekGrant {
  issuer: typeof PLATFORM;
  deviceId: string;
  generation: string;
  status: 'ok' | 'signed_out' | 'reauth_required';
  token?: string;
}

export function validGrant(grant: DeepSeekGrant) {
  return grant?.issuer === PLATFORM && typeof grant.deviceId === 'string' && !!grant.deviceId
    && typeof grant.generation === 'string' && !!grant.generation
    && (grant.status === 'ok' ? typeof grant.token === 'string' && /^[\x21-\x7e]+$/.test(grant.token)
      : (grant.status === 'signed_out' || grant.status === 'reauth_required') && grant.token === undefined);
}

export class DeepSeekError extends Error {
  constructor(readonly status: 400 | 409 | 422 | 502, message: string) { super(message); }
}
/** A billed request was already sent, but none of its turns could be committed. */
export class DeepSeekTurnInterrupted extends Error {
  constructor(readonly runId: string) { super('DeepSeek session changed. Resume to retry pending input with the selected account.'); }
}
export const changed = () => new DeepSeekError(409, 'DeepSeek session changed. Check the current account.');
export const unavailable = () => new DeepSeekError(502, 'DeepSeek did not return a valid response.');
export const signIn = () => new DeepSeekError(422, 'Sign in with DeepSeek to continue.');

/** The normal reader stays a key-only snapshot. Account operations resolve the current private file. */
export interface DeepSeekProfile {
  configPath: string;
  configHash: string;
  database: string;
  socket: string;
  file: string;
}
interface PrivateStore {
  profile?: DeepSeekProfile;
  file: string;
  revision: string;
  grant?: DeepSeekGrant;
  key?: string;
  save(grant: DeepSeekGrant, beforeWrite?: () => void): void;
}
const readers = new WeakMap<CredentialReader, (keyName: string) => PrivateStore>();
export function registerDeepSeek(credential: CredentialReader, read: (keyName: string) => PrivateStore) {
  readers.set(credential, read);
}
export function deepSeekStore(credential: CredentialReader, keyName = 'DEEPSEEK_API_KEY') {
  const read = readers.get(credential);
  if (!read) throw signIn();
  return read(keyName);
}

/** A WebUI request may only bind the grant represented by the operator's revision.
 * Unlike the daemon's long-lived reader this can never select a replacement grant. */
export function confirmedDeepSeekReader(credential: CredentialReader, revision: string): CredentialReader {
  const selected: CredentialReader = () => undefined;
  registerDeepSeek(selected, key => {
    const store = deepSeekStore(credential, key);
    if (store.revision !== revision) throw changed();
    return store;
  });
  return selected;
}

export function bindDeepSeek(credential: CredentialReader, generation?: string) {
  const { grant } = deepSeekStore(credential);
  if (!grant?.token) throw generation ? changed() : signIn();
  const selected = generation ?? grant.generation;
  const check = () => {
    const current = deepSeekStore(credential).grant;
    if (current?.generation !== selected || !current?.token) throw changed();
  };
  check();
  let dispatched = false;
  return {
    generation: selected, check, ready: check,
    markDispatched: () => { dispatched = true; },
    get dispatched() { return dispatched; },
    wait: async (signal?: AbortSignal) => { signal?.throwIfAborted(); check(); },
  };
}

/** Check on delivery as well as during a stalled fetch. A different process can replace the file. */
export function watchDeepSeek(check: () => void, parent?: AbortSignal) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setInterval(() => {
    try { check(); } catch { controller.abort(changed()); }
  }, 150);
  timer.unref();
  return {
    signal,
    async run<T>(work: () => Promise<T>) {
      try {
        signal.throwIfAborted();
        check();
        const result = await waitFor(work(), signal);
        check();
        return result;
      } catch (error) {
        // An explicit invalidation already compared the generation before publishing its new one.
        controller.abort();
        if (!(error instanceof DeepSeekError && error.status === 422)) check();
        throw error;
      } finally { clearInterval(timer); }
    },
  };
}

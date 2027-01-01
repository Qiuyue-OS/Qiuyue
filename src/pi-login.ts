import { randomUUID } from 'node:crypto';
import { createModels, ModelsError, type CredentialStore, type Models } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { CredentialReader } from './credentials.js';
import { upstreamStatus } from './failure-policy.js';
import { readOAuth, updateOAuth } from './oauth-store.js';
import { SubscriptionChanged } from './oauth-openai.js';
import { piProvider, type PiAccount } from './pi-accounts.js';

export { piAccount, piProvider } from './pi-accounts.js';

let catalog: Models | undefined;
function providerFor(id: string) {
  const account = piProvider(id);
  if (!account) throw new Error('Unknown sign-in provider.');
  const provider = (catalog ??= builtinModels()).getProvider(account.provider);
  if (!provider?.auth.oauth) throw new Error(`${account.label} sign-in is not available.`);
  return { account, provider };
}

export function piStatus(file: string, id: string) {
  const { account, provider } = providerFor(id);
  const credential = readOAuth(file).pi?.[account.provider]?.credential;
  if (!credential) return { status: 'signed_out' as const, models: [] };
  const all = provider.getModels();
  const available = provider.filterModels?.(all, credential) ?? all;
  return {
    status: 'signed_in' as const,
    models: available.map(({ id, name, api, input, reasoning, contextWindow, maxTokens, thinkingLevelMap }) =>
      ({ id, name, api, input, reasoning, contextWindow, maxTokens, thinkingLevelMap })),
  };
}

export interface PiSession {
  provider: PiAccount['provider'];
  generation: string;
}

function active(file: string, account: PiAccount, session?: PiSession) {
  const entry = readOAuth(file).pi?.[account.provider];
  if (session && (session.provider !== account.provider || entry?.generation !== session.generation)) {
    throw new SubscriptionChanged(`${account.label} session changed. Start a new request.`);
  }
  if (!entry?.credential) throw new Error(`Sign in with ${account.label} first.`);
  return entry;
}

export function bindPi(reader: CredentialReader, account: PiAccount, parent?: PiSession) {
  const file = reader.oauthFile;
  if (!file) throw new Error(`Sign in with ${account.label} first.`);
  const { provider } = account;
  const { generation } = active(file, account, parent?.provider === provider ? parent : undefined);
  const piSession = { provider, generation };
  const check = () => { active(file, account, piSession); };
  return {
    piSession, session: undefined, deepSeekGeneration: undefined,
    check, ready: check, async wait(signal?: AbortSignal) { signal?.throwIfAborted(); check(); },
  };
}

/** Pi owns OAuth and rotating refreshes. Only the profile writer can publish their results.
 * A replaced login invalidates the old generation, but an ordinary token refresh does not. */
function accountModels(file: string, id: string, generation: string | undefined, login?: { setupId?: string }) {
  const { account, provider } = providerFor(id);
  const key = account.provider;
  if (key === 'kimi-coding' && (login || generation)) {
    const host = process.env.KIMI_CODE_OAUTH_HOST || process.env.KIMI_OAUTH_HOST;
    if (host && host.replace(/\/+$/, '') !== 'https://auth.kimi.com') throw new Error('Kimi Code login requires the official authorization host.');
  }
  const store: CredentialStore = {
    async read() {
      const entry = readOAuth(file).pi?.[key];
      return entry?.generation === generation ? entry?.credential : undefined;
    },
    async list() { return (await this.read(key)) ? [{ providerId: key, type: 'oauth' }] : []; },
    async modify(_, change, options) {
      return updateOAuth(file, async doc => {
        const entry = doc.pi?.[key];
        if (entry?.generation !== generation) throw new Error(`${account.label} session changed.`);
        if (login?.setupId) {
          if (doc.extAgentHostId && doc.setupId !== login.setupId) throw new Error('Setup profile changed.');
          doc.setupId = login.setupId;
        }
        // Pi includes the provider's raw response in ModelsError.message. Never
        // forward token exchange bodies to streams, diagnostics or the UI.
        const next = await change(entry?.credential).catch(error => {
          if (!(error instanceof ModelsError) || error.code !== 'oauth') throw error;
          const status = upstreamStatus(error.cause);
          if (status === 429 || (status && status >= 500)) throw new ModelsError('oauth', `HTTP ${status} refreshing ${account.label}.`);
          if (!status && !/invalid_grant|unauthorized/i.test(error.message)) throw new ModelsError('oauth', `Fetch failed refreshing ${account.label}.`);
          throw new ModelsError('oauth', `OAuth refresh failed for ${account.label}. Sign in again.`);
        });
        if (next === undefined) return entry?.credential;
        if (next.type !== 'oauth') throw new Error('Expected an OAuth grant.');
        if (login) options?.signal?.throwIfAborted();
        doc.extAgentHostId ??= 'urn:uuid:' + randomUUID();
        (doc.pi ??= {})[key] = { generation: login || !entry ? randomUUID() : entry.generation, credential: next };
        return next;
      }, options?.signal);
    },
    async delete() {
      await updateOAuth(file, doc => {
        if (doc.pi?.[key]?.credential) doc.pi[key] = { generation: randomUUID() };
      });
    },
  };
  const models = createModels({ credentials: store });
  // Never fall back to a provider's ambient API key after logout or a failed refresh.
  models.setProvider({ ...provider, auth: { oauth: provider.auth.oauth } });
  return models;
}

export function piRequest(reader: CredentialReader, account: PiAccount, modelId: string, session?: PiSession, request: typeof fetch = fetch) {
  const file = reader.oauthFile;
  if (!file) throw new Error(`Sign in with ${account.label} first.`);
  const { provider } = account;
  const entry = active(file, account, session);
  const bound = { provider, generation: entry.generation };
  const models = accountModels(file, provider, bound.generation);
  const target = models.getProvider(provider)!;
  const model = models.getModel(provider, modelId)!;
  const send: typeof fetch = async (input, init) => {
    // Check the refreshed account's catalog, not just the list shown during setup.
    const { credential } = active(file, account, bound);
    if (target.filterModels && !target.filterModels([model], credential).length) {
      throw new Error(`${modelId} is unavailable on this ${account.label} account.`);
    }
    const url = new URL(input instanceof Request ? input.url : input);
    const allowed = provider === 'github-copilot' ? /^https:\/\/api(?:\.[a-z0-9-]+)*\.githubcopilot\.com$/.test(url.origin)
      : url.origin === new URL(model.baseUrl).origin;
    if (!allowed) throw new Error(`Invalid ${account.label} subscription endpoint.`);
    const response = await request(input, { ...init, redirect: 'error' });
    try { active(file, account, bound); }
    catch (error) { await response.body?.cancel(); throw error; }
    return response;
  };
  return { models, send };
}

type Device = { verificationUri: string; userCode: string; expiresAt: number };

export async function loginPi(file: string, provider: string, notify: (device: Device) => void, signal: AbortSignal, setupId?: string) {
  const { account } = providerFor(provider);
  const generation = readOAuth(file).pi?.[account.provider]?.generation;
  const models = accountModels(file, provider, generation, { setupId });
  try {
    await models.login(provider, 'oauth', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
      async prompt(prompt) {
        // Pi asks for an optional Enterprise domain. This login targets github.com only.
        if (provider === 'github-copilot' && prompt.type === 'text') return '';
        throw new Error('Unexpected login prompt.');
      },
      notify(event) {
        if (event.type !== 'device_code') return;
        const url = new URL(event.verificationUri);
        if (url.protocol !== 'https:' || url.username || url.password || !event.userCode || /[\x00-\x1f\x7f]/.test(event.userCode)) {
          throw new Error('Invalid device verification response.');
        }
        notify({ verificationUri: url.href, userCode: event.userCode, expiresAt: Date.now() + 1000 * (event.expiresInSeconds ?? 900) });
      },
    });
  } catch {
    // Provider exceptions can contain the entire token response.
    throw new Error(signal.aborted ? 'Login cancelled.' : `${account.label} sign-in failed. Check your plan or start sign-in again.`);
  }
  return piStatus(file, provider);
}

export async function logoutPi(file: string, provider: string) {
  await accountModels(file, provider, undefined).logout(provider);
  return piStatus(file, provider);
}

type Attempt = {
  file: string;
  sessionId: string;
  controller: AbortController;
  status: 'pending' | 'failed' | 'cancelled' | 'expired' | 'signed_in';
  expiresAt: number;
};

/** At most one active device prompt for each provider in this management server. */
export class PiLogins {
  private attempts = new Map<string, Attempt>();

  start(file: string, provider: string, setupId?: string) {
    providerFor(provider);
    this.attempts.get(provider)?.controller.abort();
    const controller = new AbortController();
    const attempt: Attempt = { file, sessionId: randomUUID(), controller, status: 'pending', expiresAt: 0 };
    this.attempts.set(provider, attempt);
    return new Promise<Device & { sessionId: string }>((resolve, reject) => {
      void loginPi(file, provider, device => {
        attempt.expiresAt = device.expiresAt;
        resolve({ ...device, sessionId: attempt.sessionId });
      }, controller.signal, setupId).then(() => {
        attempt.status = 'signed_in';
      }, error => {
        attempt.status = controller.signal.aborted ? 'cancelled' : attempt.expiresAt && Date.now() >= attempt.expiresAt ? 'expired' : 'failed';
        reject(error);
      });
    });
  }

  status(file: string, provider: string, sessionId?: string) {
    if (sessionId !== undefined) {
      const attempt = this.attempts.get(provider);
      if (attempt?.file !== file || attempt.sessionId !== sessionId) return { status: 'expired' as const, models: [] };
      if (attempt.status !== 'signed_in') return { status: attempt.status, models: [] };
    }
    return piStatus(file, provider);
  }

  cancel(file: string, provider: string, sessionId: string) {
    const attempt = this.attempts.get(provider);
    if (attempt?.file === file && attempt.sessionId === sessionId && attempt.status === 'pending') {
      attempt.status = 'cancelled';
      attempt.controller.abort();
    }
    return this.status(file, provider, sessionId);
  }

  logout(file: string, provider: string) {
    const attempt = this.attempts.get(provider);
    if (attempt?.file === file) {
      attempt.controller.abort();
      this.attempts.delete(provider);
    }
    return logoutPi(file, provider);
  }

  close() {
    for (const attempt of this.attempts.values()) attempt.controller.abort();
    this.attempts.clear();
  }
}

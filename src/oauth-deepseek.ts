/** DeepSeek Harness account protocol (MIT, © 2026 DeepSeek). Independent Node client.
 * @deepseek-ai/dsh-deepseek-account-platform 0.1.7-alpha.1 and dsh-deepseek-account 0.4.0-rc.2. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { arch, platform, release } from 'node:os';
import type { CredentialReader } from './credentials.js';
import { deepSeekProfile, platformRequest, type Locale } from './deepseek-http.js';
import { PLATFORM, changed, deepSeekStore, DeepSeekError, type DeepSeekProfile, unavailable } from './deepseek-store.js';
import { isPublishedLoopbackPeer } from './local-peer.js';

const random = () => randomBytes(32).toString('base64url');
const callback = '/oauth/callback';
type Phase = 'initializing' | 'waiting' | 'exchanging' | 'succeeded' | 'cancelled' | 'expired' | 'failed';
interface Attempt {
  sessionId: string;
  phase: Phase;
  profile: DeepSeekProfile;
  revision: string;
  redirectUri: string;
  state: string;
  verifier: string;
  authorizeId?: string;
  generation?: string;
  locale: Locale;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  expiresAt: number;
}

function destination(value: unknown, path: string) {
  if (typeof value !== 'string') throw unavailable();
  const url = URL.parse(value);
  if (!url || url.origin !== PLATFORM || url.pathname !== path || url.username || url.password || url.hash) throw unavailable();
  return url;
}

const validOrigin = (origin: string) => /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/.test(origin) && URL.canParse(origin);

export function loopbackOrigin(host: string | undefined, peer: string | undefined) {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer ?? '') || isPublishedLoopbackPeer(peer);
  if (!validOrigin('http://' + host) || !local) {
    throw new DeepSeekError(400, 'Use a local loopback address with an explicit port or SSH forwarding.');
  }
  return 'http://' + host;
}

const pending = (a: Attempt) => ['initializing', 'waiting', 'exchanging'].includes(a.phase);

export class DeepSeekLogins {
  private attempt?: Attempt;

  status(credential: CredentialReader) {
    const { grant, file, key, revision, profile } = deepSeekStore(credential);
    const a = this.attempt?.profile.file === file ? this.attempt : undefined;
    if (a && pending(a) && (a.revision !== revision || !isDeepStrictEqual(a.profile, profile))) this.end(a, 'cancelled');
    const attempt = a && (a.phase !== 'succeeded' || a.generation === grant?.generation)
      ? { sessionId: a.sessionId, phase: a.phase, expiresAt: a.expiresAt } : null;
    return {
      billingMode: 'prepaid', status: grant?.status ?? 'signed_out', apiKeySet: !!key, attempt,
      sessionId: attempt?.sessionId ?? null, phase: attempt?.phase ?? 'idle', secretRevision: revision,
    };
  }

  async start(credential: CredentialReader, origin: string, locale: Locale, revision: string, configHash?: string) {
    if (!validOrigin(origin)) throw changed();
    const store = deepSeekStore(credential);
    if (!store.profile || revision !== store.revision || (configHash !== undefined && configHash !== store.profile.configHash)) throw changed();
    this.clear();
    const a: Attempt = {
      sessionId: random(), profile: store.profile, revision, redirectUri: origin + callback, locale,
      phase: 'initializing', verifier: random(), state: random(), controller: new AbortController(), expiresAt: Date.now() + 600_000,
    };
    this.attempt = a;
    try {
      const init = await platformRequest('/auth-api/v0/dsh/auth_init', locale, {
        signal: a.controller.signal,
        body: {
          code_challenge: createHash('sha256').update(a.verifier).digest('base64url'), code_challenge_method: 'S256',
          state: a.state, redirect_uri: a.redirectUri, locale, login_source: 'web',
        },
      });
      if (typeof init?.authorize_id !== 'string' || !init.authorize_id || !Number.isFinite(init.expires_in) || init.expires_in <= 0) throw unavailable();
      const authUrl = destination(init.authorize_url, '/dsh/authorize').href;
      a.authorizeId = init.authorize_id;
      a.expiresAt = Math.min(a.expiresAt, Date.now() + init.expires_in * 1000);
      this.check(a, credential);
      a.phase = 'waiting';
      a.timer = setTimeout(() => this.end(a, 'expired'), a.expiresAt - Date.now()).unref();
      return { sessionId: a.sessionId, authUrl, redirectUri: a.redirectUri, expiresAt: a.expiresAt };
    } catch (error) {
      this.end(a, 'failed');
      throw error;
    }
  }

  private check(a: Attempt, credential: CredentialReader) {
    if (this.attempt !== a || !pending(a)) throw changed();
    if (Date.now() >= a.expiresAt) { this.end(a, 'expired'); throw changed(); }
    const store = deepSeekStore(credential);
    if (!isDeepStrictEqual(store.profile, a.profile) || store.revision !== a.revision) throw changed();
    return store;
  }

  async complete(credential: CredentialReader, origin: string, url: URL) {
    const a = this.attempt;
    const code = url.searchParams.get('code');
    const state = Buffer.from(url.searchParams.get('state') ?? '');
    if (!a || a.phase !== 'waiting' || !code || url.searchParams.has('error') || url.username || url.password || url.hash
      || origin + callback !== a.redirectUri || url.origin + url.pathname !== a.redirectUri
      || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1
      || state.length !== a.state.length || !timingSafeEqual(state, Buffer.from(a.state))) throw changed();
    try {
      const previous = this.check(a, credential);
      a.phase = 'exchanging';
      const deviceId = previous.grant?.deviceId ?? randomUUID();
      const data = await platformRequest('/auth-api/v0/dsh/auth_exchange', a.locale, {
        signal: a.controller.signal, body: {
          code, code_verifier: a.verifier, redirect_uri: a.redirectUri, device_id: deviceId,
          device_model: platform() + '-' + arch(), os_version: platform() + ' ' + release(),
        },
      });
      const next = destination(data?.authorized_url, '/dsh/authorized');
      if (typeof data.token !== 'string' || !/^[\x21-\x7e]+$/.test(data.token) || next.href.includes(data.token) || [...next.searchParams.values()].some(value => value.includes(data.token))) throw unavailable();
      next.searchParams.set('login_source', 'web');
      const generation = randomUUID();
      // A different WebUI can switch profiles without touching the credential file.
      // Re-read both files inside the write lock, immediately before atomic publication.
      this.check(a, credential).save({ deviceId, issuer: PLATFORM, token: data.token, generation, status: 'ok' },
        () => this.check(a, credential));
      a.generation = generation;
      this.end(a, 'succeeded');
      if (typeof data.user?.email !== 'string') void deepSeekProfile(credential, generation, a.locale).catch(() => {});
      return next.href;
    } catch (error) {
      this.end(a, 'failed');
      throw error;
    }
  }

  private end(a: Attempt, phase: Phase) {
    if (!pending(a)) return;
    clearTimeout(a.timer);
    a.phase = phase;
    a.controller.abort();
    if ((phase === 'cancelled' || phase === 'expired') && a.authorizeId) {
      void platformRequest('/auth-api/v0/dsh/auth_cancel', a.locale, {
        body: { authorize_id: a.authorizeId, code_verifier: a.verifier },
      }).catch(() => {});
    }
    a.state = a.verifier = '';
    delete a.authorizeId;
  }

  clear() {
    if (this.attempt) this.end(this.attempt, 'cancelled');
    this.attempt = undefined;
  }

  cancel(credential: CredentialReader, sessionId: unknown) {
    const a = this.attempt;
    if (!a || a.sessionId !== sessionId || a.profile.file !== deepSeekStore(credential).file) throw changed();
    this.end(a, 'cancelled');
    return this.status(credential);
  }

  async logout(credential: CredentialReader, locale: Locale, revision: string) {
    const store = deepSeekStore(credential);
    if (store.revision !== revision) throw changed();
    this.clear();
    const grant = store.grant;
    const generation = randomUUID();
    store.save({ issuer: PLATFORM, deviceId: grant?.deviceId ?? randomUUID(), generation, status: 'signed_out' });
    let revocation = 'not_needed';
    if (grant?.token) {
      try {
        await platformRequest('/auth-api/v0/users/logout', locale, { token: grant.token });
        revocation = 'confirmed';
      } catch { revocation = 'unconfirmed'; }
    }
    if (deepSeekStore(credential).grant?.generation !== generation) throw changed();
    return { ...this.status(credential), revocation };
  }
}

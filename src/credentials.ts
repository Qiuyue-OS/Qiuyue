import { decodeSecret, encodeSecret } from './vault.js';
import { rejectOAuthPath } from './credential-guard.js';
import { GRANT, changed, deepSeekReserved, deepSeekStore, registerDeepSeek, validGrant, type DeepSeekProfile, type DeepSeekGrant } from './deepseek-store.js';
import { CHATGPT, oauthFile, oauthSecrets, readOAuth, withCredentialLock } from './oauth-store.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { writePrivate } from './platform-io.js';
import { CREDENTIAL_ENV_PATTERN } from './app-manifest.js';
import {
  AppRegistry,
  type AppCredentialReference,
  type InstanceCredentialHint,
} from './app-registry.js';
import { createStaticBuiltinRegistrations } from './apps/index.js';
import { defaultWebSearchTokenEnv, WEB_SEARCH_PROVIDER_TOKEN_ENVS } from './apps/web-search/index.js';

export type CredentialReader = ((name: string) => string | undefined) & { readonly oauthFile?: string };
export type RedactionSecrets = readonly string[] | (() => readonly string[]);
export const readRedactionSecrets = (source: RedactionSecrets) => typeof source === 'function' ? source() : source;
export function redactKnownValues(text: string, secrets: readonly string[]) {
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '<REDACTED>');
  return text;
}
export const environmentCredential: CredentialReader = name => deepSeekReserved(name) ? undefined : process.env[name];
export type CredentialPaths = { file: string; configPath?: string };
type Change = { name: string; at: number; action: 'set' | 'disable' | 'remove' | 'migrate'; removed?: true };
type SavedCredentials = { version: 1; credentials: Record<string, string | null>; changes: Change[] };
export class CredentialConflictError extends Error {}
const readText = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** Core non-app configuration credential fields (section, property). */
export const coreCredentialFields = [
  ['model', 'apiKeyEnv'],
  ['embedding', 'apiKeyEnv'],
  ['webui', 'tokenEnv'],
] as const;

export function checkCredentialName(name: string) {
  if (!CREDENTIAL_ENV_PATTERN.test(name)) {
    throw new Error('A credential name must use environment variable name syntax.');
  }
}

export function credentialPaths(configPath: string, file: unknown = 'credentials.json'): CredentialPaths {
  if (typeof file !== 'string' || !file.trim()) throw new Error('credentialsFile must be a non-empty file path.');
  const base = dirname(resolve(configPath));
  const paths = { file: resolve(base, file), configPath: resolve(configPath) };
  rejectOAuthPath(paths.file);
  rejectOAuthPath(resolve(configPath));
  if (resolve(configPath) === paths.file) throw new Error('credentialsFile must be separate from config.json.');
  return paths;
}

/** An unconfigured installation may create its own registration. A missing,
 * previously configured file must never silently select a sibling's login. */
export function oauthProfile(path: string, requireConfig = false): { file: string; setupId?: string } {
  rejectOAuthPath(path);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (requireConfig) throw new Error('Restore the configuration before managing ChatGPT sign-in.');
    const file = oauthFile(credentialPaths(path).file);
    const setupId = createHash('sha256').update(resolve(path)).digest('hex');
    if (lstatSync(file, { throwIfNoEntry: false }) && readOAuth(file).setupId !== setupId) {
      throw new Error('Restore the configuration before selecting a ChatGPT account.');
    }
    return { file, setupId };
  }
  // A dangling symlink or a failed read after lstat is never first setup.
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { /* no JSON excerpts */ }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Repair the configuration before managing ChatGPT sign-in.');
  return { file: oauthFile(credentialPaths(path, raw.credentialsFile).file) };
}

export function parseCredentials(text: string, file?: string) {
  try {
    const data = JSON.parse(text);
    if (
      data?.version !== 1
      || !data.credentials
      || typeof data.credentials !== 'object'
      || Array.isArray(data.credentials)
      || !Array.isArray(data.changes)
    ) {
      throw new Error();
    }
    if (data[GRANT] !== undefined) {
      const stat = file ? lstatSync(file) : undefined;
      if ((stat && (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)))
        || !validGrant(data[GRANT])) throw new Error();
    }
    for (const [name, value] of Object.entries(data.credentials)) {
      checkCredentialName(name);
      if (value !== null && (typeof value !== 'string' || /[\r\n\0]/.test(value))) throw new Error();
    }
    if (
      data.changes.some(
        (change: Change) =>
          !change
          || typeof change.name !== 'string'
          || !Number.isSafeInteger(change.at)
          || !['set', 'disable', 'remove', 'migrate'].includes(change.action),
      )
    ) {
      throw new Error();
    }
    const saved: SavedCredentials = {
      version: 1,
      credentials: data.credentials,
      changes: data.changes.map(({ name, at, action, removed }: Change) => ({
        name, at, action, ...(action === 'disable' && removed === true ? { removed } : {}),
      })),
    };
    return { saved, grant: data[GRANT] as DeepSeekGrant | undefined };
  } catch {
    throw new Error(
      `Invalid credential file: ${file ?? 'archive'}. Expected version 1, credentials and changes; values are not included in this error.`,
    );
  }
}

/** One immutable view of credentials. Only names, sources and masked values leave the management API. */
export class Credentials {
  #environment: NodeJS.ProcessEnv;
  #saved: SavedCredentials;
  // Outside the v1 credentials map so even pre-OAuth readers cannot export it as a key.
  #grant?: DeepSeekGrant;
  #fileText: string;
  readonly revision: string;
  constructor(readonly paths: CredentialPaths, environment: NodeJS.ProcessEnv = process.env) {
    rejectOAuthPath(paths.file);
    Object.defineProperty(this.get, 'oauthFile', { value: oauthFile(paths.file) });
    this.#environment = { ...environment };
    this.#fileText = readText(paths.file);
    this.#saved = { version: 1, credentials: {}, changes: [] };
    const text = decodeSecret(paths.file, 'credentials', this.#fileText);
    if (text) {
      const { saved, grant } = parseCredentials(text, paths.file);
      this.#saved = saved;
      this.#grant = grant;
    } else if (existsSync(paths.file)) {
      throw new Error(`The credential file is empty: ${paths.file}.`);
    }
    this.revision = createHash('sha256').update(this.#fileText).digest('hex');
    // Re-read persisted bytes at delivery boundaries without reconstructing the environment per SSE event.
    let latest: Credentials = this;
    let profileText: string | undefined;
    let profile: DeepSeekProfile | undefined;
    registerDeepSeek(this.get, keyName => {
      if (paths.configPath) {
        try {
          const text = readFileSync(paths.configPath, 'utf8');
          if (profileText !== text) {
            const raw = JSON.parse(text);
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)
              || credentialPaths(paths.configPath, raw.credentialsFile).file !== paths.file) throw changed();
            const configPath = resolve(paths.configPath);
            const database = resolve(dirname(configPath), raw.database ?? 'data/life.sqlite');
            const socket = resolve(dirname(configPath), raw.socket ?? 'data/control.sock');
            if (profile && (profile.database !== database || profile.socket !== socket)) throw changed();
            profile = { configPath, database, socket, file: resolve(paths.file), configHash: createHash('sha256').update(text).digest('hex') };
            profileText = text;
          }
        } catch { throw changed(); }
      }
      if (readText(paths.file) !== latest.#fileText) latest = new Credentials(paths, this.#environment);
      const current = latest;
      return {
        file: paths.file, profile, grant: current.#grant, revision: current.revision, key: current.get(keyName),
        save: (grant, beforeWrite) => {
          if (!validGrant(grant)) throw new Error('Invalid DeepSeek credential.');
          current.write(current.revision, current.#saved.credentials, current.#saved.changes, grant, beforeWrite);
        },
      };
    });
  }

  private source(name: string): 'environment' | 'file' | 'missing' {
    if (Object.hasOwn(this.#environment, name) && this.#environment[name] !== undefined) return 'environment';
    if (Object.hasOwn(this.#saved.credentials, name)) return 'file';
    return 'missing';
  }

  readonly get: CredentialReader = name => {
    if (deepSeekReserved(name)) return;
    switch (this.source(name)) {
      case 'environment':
        return this.#environment[name] || undefined;
      case 'file':
        return this.#saved.credentials[name] || undefined;
      default:
        return undefined;
    }
  };

  /** For in-process redaction only. Environment overrides (even empty ones)
   * do not remove saved values from older records or pasted text. */
  valuesForRedaction(names: Iterable<string>) {
    const values = new Set(Object.values(this.#saved.credentials).filter((value): value is string => Boolean(value)));
    for (const name of new Set([...names, ...Object.keys(this.#saved.credentials)])) {
      const value = this.get(name);
      if (value) values.add(value);
    }
    if (this.#grant?.token) values.add(this.#grant.token);
    for (const token of oauthSecrets(this.get.oauthFile)) values.add(token);
    return values;
  }

  /** Non-secret edit evidence for a restarted runtime. Prefer the selected
   * entry's edit history over the file time, which can reflect another key. */
  editTime(name: string) {
    if (this.source(name) !== 'file') return;
    if (this.#saved.changes.length) return this.#saved.changes.findLast(change => change.name === name)?.at.toString();
    return statSync(this.paths.file, { bigint: true, throwIfNoEntry: false })?.mtimeNs.toString();
  }

  list(names: string[] = []) {
    const all = new Set([...names, ...Object.keys(this.#saved.credentials)]);
    return [...all].filter(name => !deepSeekReserved(name)).sort().map(name => {
      const value = this.get(name);
      const source = this.source(name);
      return {
        name,
        source,
        writable: source !== 'environment',
        set: Boolean(value),
        value: value ? (value.length > 8 ? `••••${value.slice(-4)}` : '••••') : '',
      };
    });
  }

  private write(revision: string, credentials: SavedCredentials['credentials'], history: Change[], grant = this.#grant, beforeWrite?: () => void) {
    // Older v1 readers reject unknown actions, but accept extra metadata.
    const changes = history.map(change => change.action === 'remove'
      ? { name: change.name, at: change.at, action: 'disable', removed: true }
      : change);
    const text = JSON.stringify({ version: 1, credentials, changes, [GRANT]: grant }, null, 2) + '\n';
    const written = withCredentialLock(this.paths.file, () => {
      if (revision !== this.revision || readText(this.paths.file) !== this.#fileText) {
        throw new CredentialConflictError('Credentials changed since this page loaded. Reload before saving.');
      }
      beforeWrite?.();
      const encoded = encodeSecret(this.paths.file, 'credentials', text);
      writePrivate(this.paths.file, encoded);
      return encoded;
    });
    // A caller compensating a later config failure must compare against our own write.
    return createHash('sha256').update(written).digest('hex');
  }

  /** Convert early v1 deletion records without requiring an unrelated secret change. */
  prepareDowngrade(revision: string): boolean {
    if (!this.#saved.changes.some(change => change.action === 'remove')) return false;
    this.write(revision, this.#saved.credentials, this.#saved.changes);
    return true;
  }

  /** Null records an explicit operator decision to disable a file credential. */
  set(name: string, value: string | null, revision: string) {
    if (name === CHATGPT && value !== null) throw new Error('Use ChatGPT sign-in instead of saving this reserved credential.');
    checkCredentialName(name);
    if (deepSeekReserved(name)) throw new Error('Use DeepSeek account settings.');
    if (this.source(name) === 'environment') {
      throw new Error(`${name} is managed by the external environment; change it there and restart.`);
    }
    if (value !== null && (typeof value !== 'string' || !value || /[\r\n\0]/.test(value))) {
      throw new Error('A credential must be a non-empty single line.');
    }
    const credentials = { ...this.#saved.credentials, [name]: value };
    const change: Change = { name, at: Date.now(), action: value === null ? 'disable' : 'set' };
    return this.write(revision, credentials, [...this.#saved.changes, change].slice(-100));
  }

  /** Remove a stored entry (such as a disabled or unused key) from the credential file. */
  remove(name: string, revision: string) {
    checkCredentialName(name);
    if (deepSeekReserved(name)) throw new Error('Use DeepSeek account settings.');
    if (this.source(name) === 'environment') {
      throw new Error(`${name} is managed by the external environment; change it there and restart.`);
    }
    if (!Object.hasOwn(this.#saved.credentials, name)) {
      throw new Error(`${name} is not stored in the credential file.`);
    }
    const credentials = { ...this.#saved.credentials };
    delete credentials[name];
    const change: Change = { name, at: Date.now(), action: 'remove' };
    this.write(revision, credentials, [...this.#saved.changes, change].slice(-100));
  }
}

export interface CredentialConfigShape {
  model: { apiKeyEnv: string };
  review?: { model?: { apiKeyEnv: string } };
  compaction?: { model?: { apiKeyEnv: string } };
  embedding: { apiKeyEnv: string; rerank?: { apiKeyEnv?: string }; searchRerank?: { apiKeyEnv?: string } };
  webui: { tokenEnv: string };
  appsDirectory?: string;
  apps?: Record<string, boolean | InstanceCredentialHint>;
}

const SINGLETON_FALLBACK_TOKEN_ENVS: Readonly<Record<string, string>> = Object.freeze({
  drawing: 'MODEL_API_KEY',
  'web-search': 'DEEPSEEK_API_KEY',
});

function credentialRegistry(appsDirectory?: string) {
  return new AppRegistry({
    builtins: createStaticBuiltinRegistrations(),
    ...(appsDirectory ? { appsDirectory } : {}),
  });
}

/**
 * Statically discover all credential references across configured and discovered Apps
 * without executing any external app code (ADR-0020).
 */
export function appCredentialReferences(
  config: Pick<CredentialConfigShape, 'appsDirectory' | 'apps'>,
  registry?: AppRegistry,
  options: { enabledOnly?: boolean } = {},
): AppCredentialReference[] {
  const effectiveRegistry = registry ?? credentialRegistry(config.appsDirectory);
  const instances = config.apps ?? {};
  const refs = effectiveRegistry.credentialReferences(instances, options);
  const seen = new Set(refs.map(ref => `${ref.name}\0${ref.appId}\0${ref.instanceId ?? ''}\0${ref.source}\0${ref.field ?? ''}`));

  // Include built-in non-account singletons' default token env fallback (e.g. drawing -> MODEL_API_KEY, web-search -> provider default).
  for (const [appId, defaultFallbackEnv] of Object.entries(SINGLETON_FALLBACK_TOKEN_ENVS)) {
    const raw = instances[appId];
    const hint: InstanceCredentialHint | undefined =
      typeof raw === 'boolean' ? { enabled: raw } : (raw ?? undefined);
    const defaultEnabled = effectiveRegistry.get(appId)?.manifest.defaultEnabled === true;
    const enabled = hint === undefined ? defaultEnabled : hint.enabled !== false;
    const includeFallback = options.enabledOnly ? enabled : (hint === undefined || hint.enabled !== false);
    const fallbackEnv =
      appId === 'web-search'
        ? defaultWebSearchTokenEnv(hint?.settings?.provider)
        : defaultFallbackEnv;
    const hasExplicit = refs.some(ref => ref.appId === appId && (ref.instanceId === appId || ref.instanceId === undefined));
    if (!hasExplicit && includeFallback) {
      const entry: AppCredentialReference = {
        name: fallbackEnv,
        appId,
        ...(raw !== undefined ? { instanceId: appId } : {}),
        source: 'account-default',
      };
      const key = `${entry.name}\0${entry.appId}\0${entry.instanceId ?? ''}\0${entry.source}\0`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(entry);
      }
    }
  }
  return refs;
}

/** Every credential referenced by effective configuration, including model roles, embedding, webui, and all discovered/configured Apps. */
export function credentialNames(config: CredentialConfigShape, registry?: AppRegistry): string[] {
  const roles = [config.review?.model?.apiKeyEnv, config.compaction?.model?.apiKeyEnv, config.embedding?.rerank?.apiKeyEnv, config.embedding?.searchRerank?.apiKeyEnv].filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  const core = coreCredentialFields
    .map(([section, field]) => (config as Record<string, any>)[section]?.[field])
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  const appRefs = appCredentialReferences(config, registry).map(item => item.name);
  return [...new Set([...core, ...roles, ...appRefs])];
}

/** An unavailable App may no longer have a manifest, but its receipts can still be read. */
export function explicitAppCredentialNames(apps: unknown): string[] {
  const names = new Set<string>();
  function collect(value: unknown) {
    if (!value || typeof value !== 'object') return;
    for (const [field, item] of Object.entries(value)) {
      if (field.endsWith('Env') && typeof item === 'string' && CREDENTIAL_ENV_PATTERN.test(item.trim())) names.add(item.trim());
      else if (typeof item === 'object') collect(item);
    }
  }
  collect(apps);
  return [...names];
}

function redactionNames(config: CredentialConfigShape, registry?: AppRegistry) {
  return [
    ...credentialNames(config, registry),
    ...explicitAppCredentialNames(config.apps),
    ...Object.values(SINGLETON_FALLBACK_TOKEN_ENVS),
    ...Object.values(WEB_SEARCH_PROVIDER_TOKEN_ENVS),
  ];
}

/** In-process filters only. Authentication must keep using the effective credential reader. */
export function redactionSecrets(config: CredentialConfigShape | undefined, credentials: Credentials | CredentialReader, extra: readonly string[] = []) {
  const names = config ? redactionNames(config) : [];
  const values = typeof credentials === 'function'
    ? new Set(names.map(credentials).filter((value): value is string => Boolean(value)))
    : credentials.valuesForRedaction(names);
  if (typeof credentials === 'function') {
    for (const token of oauthSecrets(credentials.oauthFile)) values.add(token);
    try {
      const token = deepSeekStore(credentials).grant?.token;
      if (token) values.add(token);
    } catch { /* A plain key reader has no account store. */ }
  }
  for (const value of extra) if (value) values.add(value);
  return [...values].sort((a, b) => b.length - a.length);
}

/** Core clients keep their startup credentials while Apps can reload independently.
 * Retain every observed value in this process, including overridden file entries.
 * A reload can supply the exact snapshot it is about to use, even if another
 * replacement lands before the next display or model request. */
export function createRedactionSecretSource(readConfig: () => CredentialConfigShape, paths: CredentialPaths, initial: Credentials) {
  let config = readConfig();
  let registry = credentialRegistry(config.appsDirectory);
  const names = new Set(redactionNames(config, registry));
  const known = new Set<string>();
  let sorted: readonly string[] = Object.freeze([]);
  let stamp: string | undefined;
  const oauthPath = oauthFile(paths.file);
  const remember = (credentials: Credentials) => {
    for (const { name } of credentials.list()) names.add(name);
    for (const value of credentials.valuesForRedaction(names)) known.add(value);
  };
  remember(initial);
  return (loaded?: Credentials): readonly string[] => {
    // Reuse static App manifests between reloads, but follow the current
    // bindings even when a caller edits the configuration in place.
    const current = readConfig();
    if (current !== config || current.appsDirectory !== registry.appsDirectory) {
      registry = credentialRegistry(current.appsDirectory);
      config = current;
    }
    for (const name of redactionNames(current, registry)) names.add(name);
    if (loaded) remember(loaded);
    else {
      try {
        const info = statSync(paths.file, { bigint: true, throwIfNoEntry: false });
        const next = info && `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
        if (next && next !== stamp) remember(new Credentials(paths));
        stamp = next;
      } catch {
        // A missing or partially edited file must not disable the running
        // filters or break telemetry. Retry the next read.
        stamp = undefined;
      }
    }
    // Publishing a checkpoint and then a verified grant can reuse both the
    // original inode and its timestamps. Observe the current private contents.
    if (existsSync(oauthPath)) for (const token of oauthSecrets(oauthPath)) known.add(token);
    for (const name of names) {
      const value = environmentCredential(name);
      if (typeof value === 'string' && value) known.add(value);
    }
    if (known.size !== sorted.length) sorted = Object.freeze([...known].sort((a, b) => b.length - a.length));
    return sorted;
  };
}

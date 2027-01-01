import { createHash, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { credentialPaths, parseCredentials } from './credentials.js';
import { oauthFile, validateOAuthText, withCredentialLock, withFileLock } from './oauth-store.js';
import { publishNewFile, syncDirectory, writePrivate } from './platform-io.js';
import { createVaultKeyFile, managedKeyPath, vaultKeyFile } from './vault-key-file.js';
import { checkDatabaseDaemonLease, offlineReadPath } from './store.js';
import { unopenableVersion } from './store/schema.js';
import {
  authenticate, checkKeyDirectory, checkKeyFileLocation, createSession, decodeSecret, decryptPart, encryptPart,
  headerWithState, openArchive, openSession, readHeader, rememberSession, sealArchive, unlocked,
  vaultPath, type VaultProvider, type VaultSession,
} from './vault.js';

function profile(configPath: string, repair = false) {
  let raw: Record<string, unknown> = {};
  let repairing = false;
  if (lstatSync(configPath, { throwIfNoEntry: false })) {
    try {
      raw = JSON.parse(readFileSync(configPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    } catch {
      if (!repair) throw new Error('Repair the configuration before managing credentials.');
      // Match OperatorFiles.credentials() during standalone WebUI repair. Never
      // enable a new vault implicitly when the configured path is unknown.
      raw = {};
      repairing = true;
    }
  }
  const { file } = credentialPaths(configPath, raw.credentialsFile);
  const base = dirname(resolve(configPath));
  return { file, base, repairing, database: resolve(base, typeof raw.database === 'string' ? raw.database : 'data/life.sqlite') };
}

const upgrading = 'https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/upgrading';

export class UnopenableDatabaseError extends Error {
  readonly text: { en: string; zh: string };
  constructor(database: string, version: number) {
    const text = {
      en: `This release cannot open the database ${database} (user_version ${version}), so nothing was changed and the credentials were not encrypted. `
        + `Older releases cannot read encrypted credentials, and the encryption cannot be undone for them. `
        + `Read ${upgrading}.md#upgrading-from-040-or-earlier-to-050 first: stay on your version, or back up and set the old database aside.`,
      zh: `本版本打不开数据库 ${database}（user_version ${version}），因此未做任何改动，凭据没有加密。`
        + `旧版本读不了加密后的凭据，对旧版本来说加密无法撤销。请先看 ${upgrading}.zh.md ：继续用原版本，或者备份后移开旧数据库。`,
    };
    super(`${text.en} / ${text.zh}`);
    this.text = text;
  }
}

/** Refuse to encrypt credentials beside a database this release cannot open: the operator may
 * still need the older release, which could then no longer read them. Writes nothing. */
export function checkVaultDatabase(configPath: string) {
  const { file, database } = profile(configPath);
  if (readHeader(file) || !existsSync(database)) return;
  let version: number | undefined;
  try {
    const db = new DatabaseSync(offlineReadPath(database), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=2000'); version = unopenableVersion(db); }
    finally { db.close(); }
  } catch { return; } // The daemon check reports a database that cannot be read at all.
  if (version !== undefined) throw new UnopenableDatabaseError(database, version);
}

function readPart(file: string, oauth = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || (oauth && process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    throw new Error('Vault migration requires separate regular files and private OAuth permissions.');
  }
  return readFileSync(file, 'utf8');
}

const empty = JSON.stringify({ version: 1, credentials: {}, changes: [] });
type Contents = { credentials: string; oauth?: string };

function validate(contents: Contents, file?: string) {
  if (typeof contents?.credentials !== 'string' || (contents.oauth !== undefined && typeof contents.oauth !== 'string')) {
    throw new Error('Invalid credential archive.');
  }
  const { saved, grant } = parseCredentials(contents.credentials, file);
  if (contents.oauth !== undefined) validateOAuthText(contents.oauth);
  return !!(grant || Object.keys(saved.credentials).length || saved.changes.length || contents.oauth !== undefined);
}

function contents(file: string): Contents {
  const main = readPart(file);
  const oauth = readPart(oauthFile(file), true);
  const data = {
    credentials: main === undefined && !readHeader(file) ? empty : decodeSecret(file, 'credentials', main ?? ''),
    oauth: oauth === undefined ? undefined : decodeSecret(oauthFile(file), 'oauth', oauth),
  };
  validate(data, file);
  return data;
}

export function vaultState(configPath: string, repair = false) {
  const { file, repairing } = profile(configPath, repair);
  const h = readHeader(file);
  if (h && h.primary !== basename(file)) throw new Error('Use a separate directory for each credential vault.');
  // Status must not prompt a native keyring, nor read the contents of a locked vault.
  let legacy = false;
  if (!h) {
    // Existing v1 readers can use mounted or symlinked API-key files. Only
    // mutating a path in place requires an unlinked regular file.
    const primary = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    const oauth = existsSync(oauthFile(file)) ? readFileSync(oauthFile(file), 'utf8') : undefined;
    if ([primary, oauth].some(raw => raw && /^\s*\{\s*"qiuyueVault"/.test(raw))) {
      throw new Error('Restore the missing credentials.vault.json before accessing credentials.');
    }
    if (primary !== undefined) {
      try { legacy = validate({ credentials: primary }, file); }
      catch { legacy = true; } // The normal reader reports any malformed document.
    }
    legacy ||= oauth !== undefined;
  }
  return { provider: h?.provider ?? null, pending: h?.pending ?? false, unlocked: !!h && !!unlocked(file, h), legacy, ...(repairing && { repairing }) };
}

export function unlockVault(configPath: string, password?: string, repair = false, keyFile?: string) {
  const { file, base } = profile(configPath, repair);
  const h = readHeader(file);
  if (!h || h.pending) throw new Error('Complete vault enable before unlocking this profile.');
  if (keyFile !== undefined && h.provider !== 'file') throw new Error('Expected a file vault.');
  if (h.provider === 'file') checkKeyFileLocation(base, h.id, keyFile);
  openSession(file, h, password, keyFile);
  contents(file);
}

// Take the two normal writer locks in a fixed order. Never hold the synchronous
// lock across an await. Recheck the selected credential path after waiting.
async function withProfile<T>(configPath: string, action: (p: ReturnType<typeof profile>) => T) {
  const p = profile(configPath);
  return withFileLock(oauthFile(p.file) + '.lock', assertOwner => {
    return withCredentialLock(p.file, () => {
      const current = profile(configPath);
      if (current.file !== p.file || current.database !== p.database) throw new Error('Profile changed. Retry the vault operation.');
      assertOwner();
      return action(p);
    });
  });
}

function stopped(database: string) {
  try { checkDatabaseDaemonLease(database); }
  catch { throw new Error('Stop the daemon and check the database before changing the credential vault.'); }
}

const digest = (text: string | undefined) => text === undefined ? null : createHash('sha256').update(text).digest('hex');
interface Plan {
  previous: { credentials: string | null; oauth: string | null };
  next: Contents;
}

function publishHeader(file: string, session: VaultSession, plan?: Plan) {
  const header = headerWithState(session, plan && JSON.stringify(plan));
  const text = JSON.stringify(header) + '\n';
  authenticate({ ...session, header });
  writePrivate(vaultPath(file), text, { durable: true });
  if (readFileSync(vaultPath(file), 'utf8') !== text) throw new Error('Could not verify credential vault metadata.');
  session.header = header;
  rememberSession(file, session);
}

// A pending descriptor is an authenticated, encrypted recovery journal. Only
// replace the bytes observed at preparation, or accept our exact previous write.
function finish(file: string, session: VaultSession) {
  const plan: Plan = JSON.parse(authenticate(session));
  const paths = { credentials: file, oauth: oauthFile(file) };
  const parts = ['credentials', 'oauth'] as const;
  const before = { credentials: readPart(file), oauth: readPart(paths.oauth, true) };
  for (const part of parts) {
    if (before[part] !== plan.next[part] && digest(before[part]) !== plan.previous[part]) {
      throw new Error('Credential files changed during migration. Restore the matching files before resuming.');
    }
  }
  for (const part of parts) {
    const next = plan.next[part];
    if (next === undefined) continue;
    if (before[part] !== next) writePrivate(paths[part], next, { durable: true });
    if (readPart(paths[part], part === 'oauth') !== next) throw new Error('Could not verify encrypted credential data.');
    decryptPart(session, part, next);
  }
  publishHeader(file, session);
}

function install(file: string, session: VaultSession, data: Contents, previous: Plan['previous']) {
  const next: Contents = { credentials: encryptPart(session, 'credentials', data.credentials) };
  if (data.oauth !== undefined) next.oauth = encryptPart(session, 'oauth', data.oauth);
  for (const part of ['credentials', 'oauth'] as const) {
    const encrypted = next[part];
    if (encrypted !== undefined && decryptPart(session, part, encrypted) !== data[part]) {
      throw new Error('Cannot verify credential encryption.');
    }
  }
  publishHeader(file, session, { previous, next });
  finish(file, session);
}

export function planFileKey(configPath: string, installedKey?: string) {
  const { file } = profile(configPath);
  const source = readHeader(file);
  if (source?.pending) throw new Error('Resume migration with vault enable before changing the unlock method.');
  const existing = source?.provider === 'file';
  const id = existing ? source.id : randomUUID();
  const supplied = vaultKeyFile(existing ? id : undefined) ?? (existing ? installedKey : undefined);
  if (!existing && supplied === undefined && process.env.CREDENTIALS_DIRECTORY) {
    throw new Error('Provide a persistent qiuyue-vault.key or use the Docker migration command outside the runtime container.');
  }
  if (existing && !supplied) throw new Error('Restore the original vault key or set QIUYUE_VAULT_KEY_FILE. No replacement was created.');
  if (supplied !== undefined && !isAbsolute(supplied)) throw new Error('QIUYUE_VAULT_KEY_FILE must be an absolute path.');
  return { file, sourceId: source?.id, id, keyFile: supplied ?? managedKeyPath(id), generate: supplied === undefined };
}

type KeyPlan = ReturnType<typeof planFileKey>;

function provisionKey(plan: KeyPlan, base: string) {
  if (plan.generate) {
    // Create only in the fixed per-user location, after validating the source.
    if (plan.keyFile !== managedKeyPath(plan.id) || vaultKeyFile() !== undefined) throw new Error('Vault key selection changed.');
    const dir = dirname(plan.keyFile);
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkKeyDirectory(dir, base, dirname(plan.file));
    // The generated key directory must survive alongside the durable journal.
    if (created) {
      for (let path = dir; ; path = dirname(path)) {
        syncDirectory(dirname(path));
        if (path === created || path === dirname(path)) break;
      }
    }
    createVaultKeyFile(plan.keyFile);
  }
  if (vaultKeyFile(plan.id) !== plan.keyFile) throw new Error('Vault key selection changed.');
  checkKeyFileLocation(base, plan.id);
}

export async function enableVault(configPath: string, provider: VaultProvider, password?: string, createAt?: string) {
  await changeProtection(configPath, provider, password, createAt === undefined ? undefined : { createAt });
}

/** Changing the provider is explicit. A password source must be unlocked first.
 * The retiring key never needs to be copied into the recovery journal. */
export async function switchVault(configPath: string, provider: VaultProvider, password?: string, plan?: KeyPlan) {
  const source = readHeader(profile(configPath).file);
  if (!source && !plan) throw new Error('Enable a vault before switching the unlock method.');
  if (source?.pending) throw new Error('Resume migration with vault enable first.');
  if (source?.provider === provider && !plan) throw new Error('That unlock method is already active.');
  const fileKey = provider === 'file' ? plan ?? planFileKey(configPath) : undefined;
  await changeProtection(configPath, provider, password, { sourceId: source?.id, fileKey });
}

async function changeProtection(configPath: string, provider: VaultProvider, password?: string,
  change?: { sourceId?: string; fileKey?: KeyPlan; createAt?: string }) {
  if (!['system', 'file', 'password'].includes(provider)) throw new Error('Unknown credential vault provider.');
  // Before the locks, which leave files behind.
  checkVaultDatabase(configPath);
  await withProfile(configPath, ({ file, base, database }) => {
    const h = readHeader(file);
    const plan = change?.fileKey;
    if ((change && (change.sourceId !== h?.id || h?.pending)) || (plan && (plan.file !== file || plan.sourceId !== h?.id))) {
      throw new Error('Vault changed. Review the current unlock method and retry.');
    }
    if (!change && h && h.provider !== provider) throw new Error('Vault already configured. Use its original provider.');
    if (h && !h.pending && h.provider === provider) {
      return unlockVault(configPath, password, false, plan?.keyFile);
    }
    if (h?.provider === 'file') checkKeyFileLocation(base, h.id);
    stopped(database);
    if (h?.pending) return finish(file, openSession(file, h, password));
    const primary = readPart(file);
    const oauth = readPart(oauthFile(file), true);
    const data = h ? contents(file) : { credentials: primary ?? empty, oauth };
    validate(data, file);
    // Compose may provision its empty key volume only after checking both
    // writers, the daemon lease and all source documents under the locks.
    if (change?.createAt !== undefined) {
      const path = change.createAt;
      if (h || provider !== 'file' || !isAbsolute(path) || process.env.QIUYUE_VAULT_KEY_FILE !== path) {
        throw new Error('Vault key selection changed.');
      }
      checkKeyDirectory(dirname(path), base, dirname(file));
      createVaultKeyFile(path);
    }
    if (plan) provisionKey(plan, base);
    else if (provider === 'file') checkKeyFileLocation(base);
    const session = createSession(file, provider, password, plan?.id);
    install(file, session, data, { credentials: digest(primary), oauth: digest(oauth) });
  });
}

export async function exportVault(configPath: string, out: string, password: string) {
  if (!out.endsWith('.qvault')) throw new Error('Use a .qvault filename for the encrypted archive.');
  const data = await withProfile(configPath, ({ file }) => contents(file));
  const archive = sealArchive(JSON.stringify(data), password);
  const temp = out + '.' + randomUUID() + '.tmp';
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(temp, archive, { mode: 0o600, flag: 'wx' });
  try { publishNewFile(temp, out, false); }
  finally { rmSync(temp, { force: true }); }
}

export async function importVault(configPath: string, input: string, password: string) {
  const text = openArchive(readFileSync(input, 'utf8'), password);
  let data: Contents;
  try { data = JSON.parse(text); } catch { throw new Error('Invalid credential archive.'); }
  validate(data);
  await withProfile(configPath, ({ file, database }) => {
    const h = readHeader(file);
    if (!h || h.pending) throw new Error('Enable an empty vault before importing.');
    const session = openSession(file, h);
    stopped(database);
    const previous = { credentials: digest(readPart(file)), oauth: digest(readPart(oauthFile(file), true)) };
    if (validate(contents(file), file)) throw new Error('Import requires an empty credential vault.');
    install(file, session, data, previous);
  });
}

// Only the child we just spawned gets the data key, never the password. Request
// it once the CLI listener is installed so early IPC messages cannot be lost.
export function managedVault(configPath: string) {
  const { file } = profile(configPath);
  const header = readHeader(file);
  if (header?.provider !== 'password') return;
  const session = openSession(file, header);
  return (child: ChildProcess) => {
    child.once('message', message => {
      if (child.connected && message === 'vault-ready') {
        child.send({ id: header.id, key: session.key.toString('base64') }, () => { /* child exits on timeout */ });
      }
    });
  };
}

export async function receiveManagedVaultKey(configPath: string) {
  delete process.env.QIUYUE_MANAGED_VAULT;
  const { file } = profile(configPath);
  const header = readHeader(file);
  if (process.env.QIUYUE_MANAGED_IPC !== '1' || !process.connected || !process.send || !header || header.provider !== 'password' || header.pending) {
    throw new Error('Missing managed vault session.');
  }
  const message: unknown = await new Promise((accept, reject) => {
    const failed = () => { cleanup(); reject(new Error('Managed vault unlock interrupted.')); };
    const received = (value: unknown) => { cleanup(); accept(value); };
    const timeout = setTimeout(failed, 10000);
    const cleanup = () => {
      clearTimeout(timeout);
      process.off('message', received);
      process.off('disconnect', failed);
    };
    process.once('message', received);
    process.once('disconnect', failed);
    process.send!('vault-ready', error => { if (error) failed(); });
  });
  if (!message || typeof message !== 'object' || !('id' in message) || message.id !== header.id
    || !('key' in message) || typeof message.key !== 'string') throw new Error('Invalid managed vault session.');
  rememberSession(file, { header, key: Buffer.from(message.key, 'base64') });
}

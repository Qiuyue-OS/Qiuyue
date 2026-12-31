import { createHash, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { credentialPaths, parseCredentials } from './credentials.js';
import { oauthFile, validateOAuthText, withCredentialLock, withFileLock } from './oauth-store.js';
import { publishNewFile, writePrivate } from './platform-io.js';
import { checkDatabaseDaemonLease } from './store.js';
import {
  authenticate, checkKeyFileLocation, createSession, decodeSecret, decryptPart, encryptPart,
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

export function unlockVault(configPath: string, password?: string, repair = false) {
  const { file, base } = profile(configPath, repair);
  const h = readHeader(file);
  if (!h || h.pending) throw new Error('Complete vault enable before unlocking this profile.');
  if (h.provider === 'file') checkKeyFileLocation(base);
  openSession(file, h, password);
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
  try { checkDatabaseDaemonLease(database, { readOnly: true }); }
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

export async function enableVault(configPath: string, provider: VaultProvider, password?: string) {
  if (!['system', 'file', 'password'].includes(provider)) throw new Error('Unknown credential vault provider.');
  await withProfile(configPath, ({ file, base, database }) => {
    const h = readHeader(file);
    if (h && h.provider !== provider) throw new Error('Vault already configured. Use its original provider.');
    if (provider === 'file') checkKeyFileLocation(base);
    if (h && !h.pending) return unlockVault(configPath, password);
    stopped(database);
    if (h) return finish(file, openSession(file, h, password));
    const primary = readPart(file);
    const oauth = readPart(oauthFile(file), true);
    const data = { credentials: primary ?? empty, oauth };
    validate(data, file);
    const session = createSession(file, provider, password);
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

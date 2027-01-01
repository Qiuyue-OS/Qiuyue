import { vaultKeyFile } from './vault-key-file.js';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadSystemKey, storeSystemKey } from './vault-system.js';

export type VaultProvider = 'system' | 'password' | 'file';
export type VaultPart = 'credentials' | 'oauth';
export const vaultFilename = 'credentials.vault.json';
export const vaultPath = (file: string) => join(dirname(resolve(file)), vaultFilename);

// The descriptor and both documents share a directory, like the OAuth refresh
// lock. Bind the credential filename, vault identity and purpose to every seal.
interface Identity {
  version: 1;
  id: string;
  primary: string;
  provider: VaultProvider;
  salt: string;
  wrapped: string;
}
export interface VaultHeader extends Identity {
  pending: boolean;
  state: string;
}
export interface VaultSession {
  header: VaultHeader;
  key: Buffer;
}

const sessions = new Map<string, VaultSession>();
let encryptedWritesOnly = false;
export function requireVaultForWrites() { encryptedWritesOnly = true; }
const damaged = () => new Error('Cannot authenticate the credential vault. Check the key or password and the original vault files.');
const incomplete = () => new Error('Credential vault migration is incomplete. Resume with vault enable using the same provider.');
const missing = () => new Error('Missing credential vault. Restore credentials.vault.json before accessing credentials.');

function bytes(text: string, length?: number) {
  if (typeof text !== 'string') throw damaged();
  const b = Buffer.from(text, 'base64');
  if (b.toString('base64') !== text || (length !== undefined && b.length !== length)) throw damaged();
  return b;
}

// Fixed parameters for v1. Untrusted files cannot choose the work factor.
function passwordKey(password: string | undefined, salt: string) {
  if (typeof password !== 'string' || Array.from(password).length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error('Use a vault password of at least 12 characters and at most 1024 UTF-8 bytes.');
  }
  return scryptSync(password, bytes(salt, 16), 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 });
}

function seal(key: Buffer, purpose: string, data: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(purpose));
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function open(key: Buffer, purpose: string, data: string) {
  try {
    const packed = bytes(data);
    if (packed.length < 28) throw damaged();
    const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(packed.subarray(-16));
    return Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()]);
  } catch { throw damaged(); }
}

function purpose(h: Identity, part: string) {
  return JSON.stringify(['Qiuyue vault', h.version, h.id, h.primary, h.provider, h.salt, part]);
}

export function readHeader(file: string): VaultHeader | undefined {
  const path = vaultPath(file);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    if (sessions.has(path)) throw missing();
    return;
  }
  if (!stat.isFile() || stat.nlink !== 1) throw damaged();
  let h;
  try { h = JSON.parse(readFileSync(path, 'utf8')); } catch { throw damaged(); }
  if (h?.version !== 1 || typeof h.id !== 'string' || !/^[0-9a-f-]{36}$/.test(h.id)
    || typeof h.primary !== 'string' || !h.primary || /[\\/\0]/.test(h.primary)
    || !['system', 'password', 'file'].includes(h.provider)
    || typeof h.salt !== 'string' || typeof h.wrapped !== 'string'
    || typeof h.pending !== 'boolean' || typeof h.state !== 'string') throw damaged();
  return h as VaultHeader;
}

function outside(file: string, directory: string) {
  const path = relative(realpathSync(directory), file);
  return path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
}

export function checkKeyDirectory(dir: string, ...protectedDirs: string[]) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
    || !protectedDirs.every(parent => outside(realpathSync(dir), parent))) {
    throw new Error('Use a private key directory outside the profile and credential directories.');
  }
}

export function checkKeyFileLocation(directory: string, id?: string, path = vaultKeyFile(id)) {
  if (!path || !isAbsolute(path)) throw new Error('Set QIUYUE_VAULT_KEY_FILE to an absolute path or supply qiuyue-vault.key via LoadCredential. Restore a missing key from backup.');
  const real = realpathSync(path);
  const stat = statSync(real);
  if (!stat.isFile() || stat.nlink !== 1 || !outside(real, directory)) {
    throw new Error('Keep the vault key in a separate private file outside the profile and credential directories.');
  }
  return real;
}

function wrappingKey(h: Identity, file: string, password?: string, keyFile?: string) {
  if (h.provider === 'password') return passwordKey(password, h.salt);
  const path = checkKeyFileLocation(dirname(resolve(file)), h.id, keyFile);
  const value = readFileSync(path, 'utf8');
  if (!/^[a-fA-F0-9]{64}(?:\r?\n)?$/.test(value)) {
    throw new Error('The vault key file must contain 32 random bytes encoded as 64 hex digits.');
  }
  return Buffer.from(value.slice(0, 64), 'hex');
}

function statePurpose(h: VaultHeader) {
  return purpose(h, JSON.stringify(['state', h.pending, h.wrapped]));
}

export function headerWithState(session: VaultSession, plan?: string) {
  const h = { ...session.header, pending: plan !== undefined };
  h.state = seal(session.key, statePurpose(h), Buffer.from(plan ?? 'ready'));
  return h;
}

export function createSession(file: string, provider: VaultProvider, password?: string, id: string = randomUUID()): VaultSession {
  const header: VaultHeader = {
    version: 1, id, primary: basename(file), provider,
    salt: provider === 'password' ? randomBytes(16).toString('base64') : '', wrapped: '', pending: false, state: '',
  };
  const key = randomBytes(32);
  if (provider === 'system') header.wrapped = storeSystemKey(header.id, key);
  else {
    const kek = wrappingKey(header, file, password);
    try {
      header.wrapped = seal(kek, purpose(header, 'key'), key);
      if (!timingSafeEqual(key, open(kek, purpose(header, 'key'), header.wrapped))) throw damaged();
    } finally { kek.fill(0); }
  }
  return { header, key };
}

export function unlocked(file: string, header: VaultHeader) {
  const cached = sessions.get(vaultPath(file));
  return cached?.header.state === header.state && JSON.stringify(cached.header) === JSON.stringify(header) ? cached : undefined;
}

export function authenticate(session: VaultSession) {
  const { header, key } = session;
  const state = open(key, statePurpose(header), header.state).toString('utf8');
  if (!header.pending && state !== 'ready') throw damaged();
  return state;
}

export function rememberSession(file: string, session: VaultSession) {
  authenticate(session);
  sessions.set(vaultPath(file), session);
}

export function openSession(file: string, header: VaultHeader, password?: string, keyFile?: string): VaultSession {
  if (header.primary !== basename(file)) throw new Error('This vault belongs to another credentialsFile. Use a separate directory for each profile.');
  const cached = unlocked(file, header);
  if (cached && password === undefined && keyFile === undefined) return cached;
  let key: Buffer;
  if (header.provider === 'system') key = loadSystemKey(header.id, header.wrapped);
  else {
    if (header.provider === 'password' && password === undefined) throw new Error('The credential vault is locked. Unlock it with its password.');
    const kek = wrappingKey(header, file, password, keyFile);
    try { key = open(kek, purpose(header, 'key'), header.wrapped); }
    finally { kek.fill(0); }
  }
  if (key.length !== 32) throw damaged();
  const session = { header, key };
  rememberSession(file, session);
  return session;
}

// Verify the current file itself, even in an already unlocked process.
export function verifyVaultKeyFile(file: string, header: VaultHeader, keyFile?: string): void {
  if (header.provider !== 'file' || header.primary !== basename(file) || header.pending) throw damaged();
  const kek = wrappingKey(header, file, undefined, keyFile);
  try {
    const key = open(kek, purpose(header, 'key'), header.wrapped);
    try { authenticate({ header, key }); }
    finally { key.fill(0); }
  } finally { kek.fill(0); }
}

function forDocument(file: string, part: VaultPart, writing: boolean) {
  const header = readHeader(file);
  if (!header) {
    if (writing && (encryptedWritesOnly || vaultKeyFile() !== undefined || process.env.QIUYUE_SERVICE_UNIT)) throw missing();
    return;
  }
  if (header.pending) throw incomplete();
  const primary = part === 'oauth' ? join(dirname(file), header.primary) : file;
  return openSession(primary, header);
}

export function encryptPart(session: VaultSession, part: VaultPart, text: string) {
  const encrypted = seal(session.key, purpose(session.header, part), Buffer.from(text));
  return JSON.stringify({ qiuyueVault: 1, encrypted }) + '\n';
}

export function decryptPart(session: VaultSession, part: VaultPart, text: string) {
  let data;
  try { data = JSON.parse(text); } catch { throw damaged(); }
  if (data?.qiuyueVault !== 1 || typeof data.encrypted !== 'string' || Object.keys(data).length !== 2) throw damaged();
  return open(session.key, purpose(session.header, part), data.encrypted).toString('utf8');
}

function decodePart(session: VaultSession | undefined, part: VaultPart, raw: string) {
  if (session) {
    if (!raw && part === 'credentials') throw new Error('Missing encrypted credentials. Restore the original file.');
    return decryptPart(session, part, raw);
  }
  if (/^\s*\{\s*"qiuyueVault"/.test(raw)) throw missing();
  return raw;
}

export function decodeSecret(file: string, part: VaultPart, raw: string) {
  return decodePart(forDocument(file, part, false), part, raw);
}

/** Request-local only. The caller checks file permissions on every read and
 * treats the result as immutable. A vault change always requires a fresh open. */
export function createSecretReader<T>(file: string, part: VaultPart, parse: (text: string) => T) {
  let previous: { session?: VaultSession; bytes: Buffer; value: T } | undefined;
  return () => {
    const bytes = readFileSync(file);
    const session = forDocument(file, part, false);
    if (previous && previous.session === session && previous.bytes.equals(bytes)) return previous.value;
    const value = parse(decodePart(session, part, bytes.toString('utf8')));
    previous = { session, bytes, value };
    return value;
  };
}

export function encodeSecret(file: string, part: VaultPart, text: string) {
  const session = forDocument(file, part, true);
  return session ? encryptPart(session, part, text) : text;
}

const archivePurpose = 'Qiuyue password export v1';
export function sealArchive(text: string, password: string) {
  const salt = randomBytes(16).toString('base64');
  const key = passwordKey(password, salt);
  try {
    const encrypted = seal(key, archivePurpose, Buffer.from(text));
    if (open(key, archivePurpose, encrypted).toString('utf8') !== text) throw damaged();
    return JSON.stringify({ qiuyueArchive: 1, salt, encrypted }) + '\n';
  } finally { key.fill(0); }
}

export function openArchive(raw: string, password: string) {
  let archive;
  try { archive = JSON.parse(raw); } catch { throw damaged(); }
  if (archive?.qiuyueArchive !== 1) throw damaged();
  const key = passwordKey(password, archive.salt);
  try { return open(key, archivePurpose, archive.encrypted).toString('utf8'); }
  finally { key.fill(0); }
}

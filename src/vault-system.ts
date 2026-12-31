import { timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';

// Headless and password-backed vaults need no native modules or login session.
const require = createRequire(import.meta.url);
const service = 'Qiuyue OS Credential Vault';

function checkId(id: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Invalid vault key ID.');
}

function entry(id: string) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error();
  const { Entry } = require('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
  // The Linux default can fall back to a kernel keyring that vanishes on reboot.
  return new Entry(service, id, { linux: { store: 'secret-service' } });
}

function dpapi() {
  const { Dpapi } = require('@primno/dpapi') as typeof import('@primno/dpapi');
  return Dpapi;
}

// Native diagnostics can contain credential data. Never attach the original error.
function unavailable() {
  const help: Partial<Record<NodeJS.Platform, string>> = {
    win32: 'Use the original Windows user account and computer for DPAPI.',
    darwin: 'Unlock the original macOS login keychain and grant access.',
    linux: 'Check the Secret Service in your login session and unlock its keyring.',
  };
  return new Error(`Cannot access the system vault key. ${help[process.platform] ?? 'System storage is unavailable on this platform.'}`);
}

/** Windows stores only the user-protected blob on disk. Elsewhere the UUID identifies a keyring entry. */
export function loadSystemKey(id: string, wrapped: string): Buffer {
  checkId(id);
  let material: Uint8Array | number[] | null = null;
  try {
    if (process.platform === 'win32') {
      const blob = Buffer.from(wrapped, 'base64');
      if (!blob.length || blob.toString('base64') !== wrapped) throw new Error();
      material = dpapi().unprotectData(blob, Buffer.from(id), 'CurrentUser');
    } else {
      if (wrapped !== '') throw new Error();
      material = entry(id).getSecret();
    }
    if (material?.length !== 32) throw new Error();
    const key = Buffer.alloc(32);
    key.set(material);
    return key;
  } catch {
    throw unavailable();
  } finally { material?.fill(0); }
}

/** Only publish a vault after its new key can be retrieved through the normal read path. */
export function storeSystemKey(id: string, key: Buffer): string {
  checkId(id);
  if (key.length !== 32) throw new Error('Invalid vault key length.');
  let wrapped = '';
  try {
    if (process.platform === 'win32') {
      wrapped = Buffer.from(dpapi().protectData(key, Buffer.from(id), 'CurrentUser')).toString('base64');
    } else {
      const item = entry(id);
      if (item.getSecret() !== null) throw new Error();
      item.setSecret(key);
    }
  } catch {
    throw unavailable();
  }
  const saved = loadSystemKey(id, wrapped);
  try {
    if (!timingSafeEqual(saved, key)) throw unavailable();
    return wrapped;
  } finally { saved.fill(0); }
}

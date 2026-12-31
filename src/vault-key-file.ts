import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { syncDirectory } from './platform-io.js';

export const vaultKeyName = 'qiuyue-vault.key';

/** A generated key is scoped to the random vault ID, independent of a movable profile.
 * Use the same private location for the installer and ordinary local CLI commands. */
export function managedKeyPath(id: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Invalid vault ID.');
  const config = process.env.XDG_CONFIG_HOME;
  const root = config && isAbsolute(config) ? config : join(homedir(), '.config');
  return join(root, 'qiuyue-os', 'vault-keys', id, vaultKeyName);
}

export function suppliedCredential() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir) return;
  const path = join(dir, vaultKeyName);
  // Other services may use systemd credentials for unrelated settings.
  return lstatSync(path, { throwIfNoEntry: false }) ? path : undefined;
}

export function vaultKeyFile(id?: string): string | undefined {
  const supplied = process.env.QIUYUE_VAULT_KEY_FILE ?? suppliedCredential();
  if (supplied !== undefined || !id || process.env.QIUYUE_SERVICE_UNIT) return supplied;
  const path = managedKeyPath(id);
  return lstatSync(path, { throwIfNoEntry: false }) ? path : undefined;
}

/** Never follow, truncate or replace an existing key, even on a concurrent first run. */
export function createVaultKeyFile(path: string): void {
  const fd = openSync(path, 'wx', 0o600);
  const key = randomBytes(32);
  try {
    writeFileSync(fd, key.toString('hex') + '\n');
    fsyncSync(fd);
  } finally {
    key.fill(0);
    closeSync(fd);
  }
  syncDirectory(dirname(path));
}

import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMainModule, runCli } from './cli.js';
import { errorText } from './domain.js';
import { vaultKeyName } from './vault-key-file.js';
import { checkVaultDatabase, enableVault, unlockVault, vaultState } from './vault-management.js';

/** Only the unprivileged Compose init service has a writable key volume.
 * An existing profile is never evidence that it is safe to generate a key. */
export async function prepareDockerVault(config: string, directory: string, migrate: boolean, lang: 'en' | 'zh' = 'en') {
  const hasConfig = !!lstatSync(config, { throwIfNoEntry: false });
  const state = vaultState(config, !migrate);
  // A failed initial attempt may only have published the two empty lock guards.
  const fresh = !hasConfig && readdirSync(dirname(config)).every(name => /^credentials\.oauth\.json(?:\.deepseek)?\.lock\.guard$/.test(name));
  const external = process.env.QIUYUE_VAULT_KEY_FILE !== undefined;
  const key = join(directory, vaultKeyName);
  const existing = external ? undefined : lstatSync(key, { throwIfNoEntry: false });
  if (!state.provider && !fresh && !migrate) {
    if (!hasConfig) throw new Error('Restore config.json before starting this non-empty Docker profile.');
    // A broken configuration hides the credential path. Start without changing
    // anything so the management page can repair it.
    if (state.repairing) return;
    // Do not send anyone to migrate when it would refuse.
    checkVaultDatabase(config);
    // Encrypting existing credentials must always be requested explicitly.
    const installer = `curl -fsSL https://qiuyue-os.github.io/install.sh | sh -s -- ${lang} migrate`;
    throw new Error(lang === 'zh'
      ? `此 Docker 实例尚未加密。请停止服务后运行 docker compose run --rm --no-deps qiuyue-init migrate。一键安装的用户改为运行 ${installer} （指定过端口的，在 sh 前加上 QIUYUE_PORT=<端口>）。`
      : `This Docker profile is not encrypted. Stop the services and run docker compose run --rm --no-deps qiuyue-init migrate. With the one-command installer, run ${installer} instead (put QIUYUE_PORT=<port> before sh if you chose a port).`);
  }
  if (state.provider && state.provider !== 'file') {
    throw new Error('Docker needs unattended access. Switch this vault to a file key before starting the services.');
  }
  if (state.pending && !migrate) throw new Error('Stop the services and run qiuyue-init migrate with the original key to resume.');
  if (!external) {
    if (existing && (!existing.isFile() || existing.nlink !== 1
      || (process.platform !== 'win32' && ((existing.mode & 0o077) !== 0 || existing.uid !== process.getuid?.())))) {
      throw new Error('The qiuyue-vault volume needs a private regular key file owned by the node user.');
    }
    if (!existing && (state.provider || readdirSync(directory).length)) {
      throw new Error('Restore the original qiuyue-vault volume or supply the original Compose secret. No key was created.');
    }
    process.env.QIUYUE_VAULT_KEY_FILE = key;
  }
  try {
    if (state.provider && !state.pending) unlockVault(config, undefined, true);
    else await enableVault(config, 'file', undefined, external || existing ? undefined : key);
  } finally {
    if (!external) delete process.env.QIUYUE_VAULT_KEY_FILE;
  }
}

async function start() {
  const [lang, action, ...extra] = process.argv.slice(2);
  if ((lang !== 'en' && lang !== 'zh') || (action !== undefined && action !== 'migrate') || extra.length) {
    throw new Error('Use QIUYUE_LANG=en or zh and the optional qiuyue-init command migrate.');
  }
  const config = '/data/config.json';
  // Publish encrypted credentials before starter files. A repeat after an
  // interrupted first boot reuses the same key and finishes initialization.
  await prepareDockerVault(config, '/run/qiuyue-vault', action === 'migrate', lang);
  if (!lstatSync(config, { throwIfNoEntry: false })) await runCli(['init', '--lang', lang, '--config', config]);
}

if (isMainModule(import.meta.url)) {
  process.umask(0o077);
  start().catch(error => { console.error(errorText(error)); process.exitCode = 1; });
}

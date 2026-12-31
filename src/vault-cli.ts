import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { ui } from './ui-language.js';
import { suppliedCredential, vaultKeyFile } from './vault-key-file.js';
import { serviceUnits } from './service-systemd.js';
import { enableVault, exportVault, importVault, receiveManagedVaultKey, switchVault, unlockVault, vaultState } from './vault-management.js';

export function vaultUsage() {
  return ui(
    `Credential vault
  vault status            Show the storage provider and migration state
  vault enable --provider system|file|password
                          Encrypt credentials and OAuth in place
  vault switch --provider system|file|password
                          Change an offline vault's unlock method without re-entering API keys
  vault export --out <file.qvault>   Create a password-protected archive
  vault import <file.qvault>         Import an archive into an empty, enabled vault
  File mode accepts QIUYUE_VAULT_KEY_FILE or a named systemd credential.
  Switching to file can create a private key. Use --password-stdin to supply
  one line per password (vault first if needed, then archive).`,
    `凭据库
  vault status            查看存储方式和迁移状态
  vault enable --provider system|file|password
                          就地加密普通凭据和 OAuth 授权
  vault switch --provider system|file|password
                          停服后更换凭据库解锁方式，保留已有密钥和登录
  vault export --out <文件.qvault>  导出带密码保护的凭据包
  vault import <文件.qvault>        导入到已启用的空凭据库
  file 支持 QIUYUE_VAULT_KEY_FILE 或 systemd 凭据，切换时可自动创建密钥。
  非交互运行时用 --password-stdin
  从管道逐行读取密码（如需解锁，先输入凭据库密码，再输入凭据包密码）。`,
  );
}

/** No echo or readline history. Keep a single reader for piped unlock + archive passwords. */
async function passwords(fromPipe: boolean, use: (ask: (prompt: string, confirm?: boolean) => Promise<string>) => Promise<string>) {
  const terminal = !!process.stdin.isTTY;
  if (terminal === fromPipe) {
    throw new Error(terminal
      ? ui('Use --password-stdin with a pipe only.', '--password-stdin 仅用于管道输入。')
      : ui('A password is required. Use a terminal or pipe it with --password-stdin.', '需要密码。请使用终端，或通过管道配合 --password-stdin 输入。'));
  }
  const lines = createInterface({
    input: process.stdin, output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    terminal, historySize: 0, crlfDelay: Infinity,
  });
  lines.on('SIGINT', () => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  async function read(prompt: string) {
    if (terminal) process.stderr.write(prompt + ' ');
    const { value, done } = await iterator.next();
    if (terminal) process.stderr.write('\n');
    if (done) throw new Error(ui('Password entry cancelled.', '已取消密码输入。'));
    return value;
  }
  try {
    return await use(async (prompt, confirm) => {
      const password = await read(prompt);
      if (confirm && terminal && password !== await read(ui('Repeat password', '请再次输入密码'))) {
        throw new Error(ui('Passwords do not match.', '两次密码不一致。'));
      }
      return password;
    });
  } finally { lines.close(); }
}

const vaultPrompt = () => ui('Vault password', '凭据库密码');

export async function unlockForSwitch(configPath: string, fromPipe: boolean) {
  const state = vaultState(configPath);
  if (state.pending) throw new Error('Complete the pending migration with vault enable first.');
  if (fromPipe && state.provider !== 'password') throw new Error('Only a password vault requires --password-stdin for this operation.');
  if (state.provider) {
    const password = state.provider === 'password' ? await passwords(fromPipe, ask => ask(vaultPrompt())) : undefined;
    unlockVault(configPath, password);
  }
}

export async function vaultCommand(
  configPath: string, args: string[], options: { provider?: string; out?: string; 'password-stdin'?: boolean },
) {
  const [action, file] = args;
  const fromPipe = !!options['password-stdin'];
  if (args.length !== (action === 'import' ? 2 : 1)) throw new Error(vaultUsage());
  if (action === 'status' && !fromPipe) return vaultState(configPath);
  if (action === 'enable') {
    const provider = options.provider;
    if (provider === 'password') {
      const creating = !vaultState(configPath).provider;
      const prompt = creating ? ui('New vault password (12+ characters)', '新凭据库密码（至少 12 个字符）') : vaultPrompt();
      await enableVault(configPath, provider, await passwords(fromPipe, ask => ask(prompt, creating)));
    } else if (!fromPipe && (provider === 'system' || provider === 'file')) {
      await enableVault(configPath, provider);
    } else throw new Error(vaultUsage());
    return vaultState(configPath);
  }
  if (action === 'switch') {
    const provider = options.provider;
    if (provider !== 'file' && provider !== 'password' && provider !== 'system') throw new Error(vaultUsage());
    const state = vaultState(configPath);
    if (!state.provider || state.pending) throw new Error('Complete vault enable before switching providers.');
    if (provider === state.provider) throw new Error('That unlock method is already active.');
    const units = serviceUnits(configPath);
    if (process.platform === 'linux' && [units.daemon, units.webui].some(name => existsSync(join(units.directory, name)))) {
      throw new Error('Stop and uninstall the paired services before switching their credential vault.');
    }
    await unlockForSwitch(configPath, fromPipe && provider !== 'password');
    const password = provider === 'password' ? await passwords(fromPipe, ask => ask(
      ui('New vault password (12+ characters)', '新凭据库密码（至少 12 个字符）'), true)) : undefined;
    await switchVault(configPath, provider, password);
    return vaultState(configPath);
  }
  if ((action === 'export' && options.out?.trim()) || (action === 'import' && file?.trim())) {
    const state = vaultState(configPath);
    if (action === 'import' && !state.provider) {
      throw new Error(ui('Enable an empty vault before importing.', '导入前请先启用空凭据库。'));
    }
    const password = await passwords(fromPipe, async ask => {
      if (state.provider && !state.unlocked) unlockVault(configPath, state.provider === 'password' ? await ask(vaultPrompt()) : undefined);
      return action === 'export'
        ? ask(ui('New archive password (12+ characters)', '新凭据包密码（至少 12 个字符）'), true)
        : ask(ui('Archive password', '凭据包密码'));
    });
    if (action === 'export') {
      await exportVault(configPath, resolve(options.out!), password);
      return { exported: true };
    }
    await importVault(configPath, resolve(file!), password);
    return { imported: true };
  }
  throw new Error(vaultUsage());
}

export async function prepareCliVault(configPath: string, command: string, fromPipe = false) {
  if (command === 'run' && process.env.QIUYUE_MANAGED_VAULT === '1') await receiveManagedVaultKey(configPath);
  const external = vaultKeyFile() !== undefined;
  const repair = command === 'webui';
  const state = vaultState(configPath, repair);
  if (process.env.QIUYUE_SERVICE_UNIT && (command === 'run' || command === 'webui')
    && (!suppliedCredential() || state.provider !== 'file')) {
    throw new Error('The installed service needs its original file vault and qiuyue-vault.key. Check service status.');
  }
  if (fromPipe && state.provider !== 'password') {
    throw new Error(ui('No password vault is configured for --password-stdin.', '此配置未启用密码凭据库，不能使用 --password-stdin。'));
  }
  if (!state.provider && !state.repairing && external && ['init', 'run', 'webui', 'auth'].includes(command)) {
    if (state.legacy) {
      throw new Error(ui(
        'Existing credentials require explicit migration. Run vault enable --provider file.',
        '已有凭据需要明确迁移。请运行 vault enable --provider file。',
      ));
    }
    await enableVault(configPath, 'file');
    return true;
  }
  if (state.pending) throw new Error(ui('Resume migration with vault enable.', '请使用 vault enable 继续迁移。'));
  if (command === 'init') return !!state.provider;
  if (state.provider && !state.unlocked) {
    if (state.provider === 'password') {
      unlockVault(configPath, await passwords(fromPipe, ask => ask(vaultPrompt())), repair);
    } else unlockVault(configPath, undefined, repair);
  }
}

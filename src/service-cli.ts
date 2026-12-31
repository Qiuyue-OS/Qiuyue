import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appCredentials, loadConfig, type Config } from './config.js';
import { Credentials } from './credentials.js';
import { modelReadiness } from './model.js';
import { checkDatabaseDaemonLease } from './store.js';
import { ui } from './ui-language.js';
import { unlockForSwitch } from './vault-cli.js';
import { readHeader, verifyVaultKeyFile } from './vault.js';
import { suppliedCredential } from './vault-key-file.js';
import { planFileKey, switchVault, unlockVault, vaultState } from './vault-management.js';
import {
  installedServiceKey, installService, preflightService, serviceStatus, serviceUnits, uninstallService,
} from './service-systemd.js';

export function serviceUsage() {
  return ui(
    `Linux user services
  service install [--autostart] [--dry-run] [--password-stdin]
                          Prepare a file vault and install daemon and WebUI units
                          --autostart enables both at boot and user lingering
  service status          Check the installed units and their vault key
  service uninstall       Remove stopped units. Keep the vault, key and lingering
  Stop other launches of this profile first. Installation can migrate existing
  credentials. The services start at the next boot or with systemctl --user start.`,
    `Linux 用户服务
  service install [--autostart] [--dry-run] [--password-stdin]
                          自动准备文件密钥，安装常驻进程与管理页服务
                          --autostart 启用开机启动及用户驻留（linger）
  service status          检查已安装的服务与解锁密钥
  service uninstall       移除已停止的服务，保留凭据库、密钥和用户驻留设置
  请先退出此实例的其他启动方式。安装会按需迁移已有凭据。可在下次开机时启动，
  或按安装结果中的 systemctl --user start 命令立即启动。`,
  );
}

type Options = { autostart?: boolean; 'dry-run'?: boolean; 'password-stdin'?: boolean };

function readiness(config: Config, configPath: string) {
  const saved = new Credentials({ file: config.credentialsFile, configPath }, {});
  const modelReady = modelReadiness(config, saved.get).problems.length === 0;
  const apps = appCredentials(config, saved.get);
  const warnings = [...apps.problems, ...apps.warnings];
  const embedding = config.embedding;
  if (embedding.enabled && (!saved.get(embedding.apiKeyEnv)
    || [embedding.rerank, embedding.searchRerank].some(r => r?.enabled && !saved.get(r.apiKeyEnv)))) {
    warnings.push(ui('Check the saved embedding and reranking credentials.', '请检查已保存的向量与重排服务凭据。'));
  }
  return { modelReady, warnings };
}

function installedReadiness(configPath: string) {
  try {
    const key = installedServiceKey(configPath);
    if (key) {
      const config = loadConfig(configPath);
      // Reopen the actual service key and both documents without relying on a
      // previously unlocked WebUI or shell's environment overrides.
      unlockVault(configPath, undefined, false, key);
      return { keyReady: true, ...readiness(config, configPath) };
    }
  } catch { /* Return a non-secret status even if a document is damaged. */ }
  return { keyReady: false, modelReady: false };
}

export async function serviceCommand(configPath: string, args: string[], options: Options,
  cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url))) {
  const [action] = args;
  const autostart = !!options.autostart;
  const dryRun = !!options['dry-run'];
  const fromPipe = !!options['password-stdin'];
  if (args.length !== 1 || (action !== 'install' && (autostart || dryRun || fromPipe))
    || (dryRun && fromPipe)) throw new Error(serviceUsage());
  if (action === 'status') {
    const state = serviceStatus(configPath);
    const checks = installedReadiness(configPath);
    return { ...state, ...checks, bootConfigured: state.installed && state.autostart && state.linger && checks.keyReady && checks.modelReady };
  }
  if (action === 'uninstall') return uninstallService(configPath);
  if (action !== 'install') throw new Error(serviceUsage());

  if (!existsSync(cliPath) || !existsSync(join(dirname(cliPath), 'service-cli.js'))) {
    throw new Error(ui('Build the runtime with npm run build before installing services.', '请先运行 npm run build 构建运行时，再安装服务。'));
  }
  if (!existsSync(configPath)) throw new Error(ui('Initialize and configure this profile first.', '请先初始化并配置此实例。'));
  if (suppliedCredential() && process.env.QIUYUE_VAULT_KEY_FILE === undefined) {
    throw new Error('Run service install outside the service. Its runtime credentials directory is temporary.');
  }
  const config = loadConfig(configPath);
  const source = vaultState(configPath);
  const installedKey = installedServiceKey(configPath);
  const plan = planFileKey(configPath, installedKey);
  const spec = { configPath: resolve(configPath), nodePath: process.execPath, cliPath,
    keyFile: plan.keyFile, autostart, configuredUnit: config.webui.service };
  preflightService(spec);
  if (!installedKey) {
    try { checkDatabaseDaemonLease(config.database, { readOnly: true }); }
    catch { throw new Error('Stop the daemon for this profile before installing services.'); }
  }
  if (!plan.generate) {
    const stat = statSync(plan.keyFile, { throwIfNoEntry: false });
    if (!stat) throw new Error(ui(
      'Restore the original vault key before installing services. No replacement was created.',
      '请先恢复原凭据库密钥再安装服务。未生成替代密钥。',
    ));
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Use a private persistent vault key file with mode 0600.');
  }
  const units = serviceUnits(configPath);
  const start = `systemctl --user start ${units.daemon} ${units.webui}`;
  if (source.provider === 'file') {
    if (fromPipe) throw new Error('A file vault does not use --password-stdin.');
    unlockVault(configPath, undefined, false, plan.keyFile);
  } else if (!dryRun) await unlockForSwitch(configPath, fromPipe);

  if (dryRun) return {
    ...units, dryRun, start, autostart, source: source.provider ?? 'plaintext', target: 'file',
    createKey: plan.generate, requiresPassword: source.provider === 'password', enableLingerIfNeeded: autostart,
    ...(source.provider === 'system' || source.provider === 'password' ? { modelReady: null } : readiness(config, configPath)),
  };
  const checks = readiness(config, configPath);
  if (autostart && !checks.modelReady) throw new Error(ui(
    'Complete model setup in WebUI before enabling unattended startup. Service installation does not copy shell API keys.',
    '请在管理页完成模型配置后再启用无人值守启动。服务安装不会复制终端中的 API 密钥。',
  ));
  await switchVault(configPath, 'file', undefined, plan);
  const header = readHeader(config.credentialsFile);
  if (!header || header.id !== plan.id) throw new Error('Vault changed. Check the profile before installing services.');
  verifyVaultKeyFile(config.credentialsFile, header, plan.keyFile);
  try {
    const result = installService(spec);
    return { ...result, provider: 'file', keyFile: plan.keyFile, migrated: source.provider !== 'file', ...checks, start };
  } catch (error) {
    throw new Error(ui(
      `The file vault is ready. Check service status before retrying installation. ${(error as Error).message}`,
      `文件凭据库已就绪。请先检查 service status 再重试安装。${(error as Error).message}`,
    ));
  }
}

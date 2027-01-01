#!/usr/bin/env node
import './network-defaults.js';
import { resumeVerification } from './oauth-openai.js';
import { piProvider, piStatus, loginPi, logoutPi } from './pi-login.js';
import { credentialReady, logout, oauthStatus } from './oauth-store.js';
import { Credentials, createRedactionSecretSource, credentialPaths, oauthProfile } from './credentials.js';
import { ui, loadUiLanguage } from './ui-language.js';
import { serviceCommand, serviceUsage } from './service-cli.js';
import { prepareCliVault, vaultCommand, vaultUsage } from './vault-cli.js';
import { parseArgs } from 'node:util';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripWindowsVerbatimPrefix } from './platform-io.js';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import {
  type Config,
  appCredentials,
  createConfigAppRegistry,
  loadConfig,
  residentDisplayName,
  resolveDefaultGalleryDirectory,
} from './config.js';
import { Store } from './store.js';
import { createTools, forReview } from './tools.js';
import { PiBrain } from './brain.js';
import { LifeRuntime } from './runtime.js';
import type { ControlProfile } from './control-connection.js';
import { galleryResources } from './store/gallery-resources.js';
import { controlCommands, daemonStatus, handleControl, requestControl, serveControl } from './control.js';
import { errorText } from './domain.js';
import { LOCAL_NO_AUTH } from './model-config.js';
import { modelReadiness, modelUse } from './model.js';
import { probeModel } from './probe.js';
import { evalModel, formatEvalMarkdown } from './eval.js';
import { Monitor } from './monitor.js';
import { followDisplay } from './display-client.js';
import { ChatRerankClient, EmbeddingClient, SemanticRecall } from './recall.js';
import { createSearchReranker } from './search-rerank.js';
import { AppHost } from './app-host.js';
import { AppRegistry } from './app-registry.js';
import { AppManager, type AppReloadResult } from './app-manager.js';
import { createBuiltinAppRegistrations } from './apps/index.js';

export interface CliDeps {
  readonly runTui?: (socketPath: string, options?: { identityName?: string; profile?: ControlProfile }) => void;
  readonly log?: (text: string) => void;
}

const OFFLINE_APP_PKG_SUBCOMMANDS = new Set(['install', 'upgrade', 'remove', 'packages']);

function resolveOfflineAppsDir(configPath: string, explicitDir?: string): string {
  if (explicitDir !== undefined) return resolve(explicitDir);
  try {
    return loadConfig(configPath).appsDirectory;
  } catch {
    if (existsSync(configPath)) {
      try {
        const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { appsDirectory?: unknown };
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const rawDir = typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim()
            ? raw.appsDirectory.trim()
            : 'apps';
          return resolve(dirname(configPath), rawDir);
        }
      } catch {
        // Fall through to default ./apps when config.json cannot be parsed.
      }
    }
    return resolve('apps');
  }
}

export async function runCli(argv: readonly string[] = process.argv.slice(2), deps: CliDeps = {}) {
  process.umask(0o077);
  const print = deps.log ?? ((text: string) => console.log(text));
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'config.json' },
      lang: { type: 'string' },
      name: { type: 'string' },
      provider: { type: 'string' },
      'password-stdin': { type: 'boolean', default: false },
      model: { type: 'string' },
      'no-local-chat': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      cases: { type: 'string' },
      case: { type: 'string' },
      format: { type: 'string' },
      runs: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'string' },
      status: { type: 'string' },
      reason: { type: 'string' },
      evidence: { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
      dir: { type: 'string', short: 'd' },
      'allow-missing-catalog': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      follow: { type: 'boolean', default: false },
      online: { type: 'boolean', default: false },
      managed: { type: 'boolean', default: false },
      desktop: { type: 'boolean', default: false },
      portable: { type: 'boolean', default: false },
      'auto-start': { type: 'boolean', default: false },
      autostart: { type: 'boolean', default: false },
      host: { type: 'string' },
      port: { type: 'string' },
      'no-browser': { type: 'boolean' },
      account: { type: 'string' },
      'add-account': { type: 'boolean' },
      reconsent: { type: 'boolean' },
      'data-dir': { type: 'string' },
      'bundled-apps': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const explicitConfigFlag = argv.some(arg => arg === '--config' || arg.startsWith('--config='));
  const configPath = values['data-dir'] && !explicitConfigFlag
    ? join(resolve(values['data-dir']), 'config.json')
    : resolve(values.config!);
  loadUiLanguage(configPath);
  const command = values.help ? 'help' : positionals[0] ?? 'help';
  const subcommand = positionals[1];
  const isOfflineAppPkg = command === 'apps' && subcommand !== undefined && OFFLINE_APP_PKG_SUBCOMMANDS.has(subcommand);
  const isModelEval = positionals[0] === 'models' && subcommand === 'eval';
  if (values.help && positionals[0] === 'actions' && positionals[1] === 'resolve') {
    print(ui(
      `Usage: actions resolve <ID> --status <success|failed> [--reason <code>] [--evidence <reference>]\n\n  Record a verified outcome without resending. Leave uncertain actions open.\n  Optional reasons for success: confirmed_remote_effect, duplicate_already_applied\n  Optional reasons for failure: confirmed_no_remote_effect, rejected_by_remote_before_effect`,
      `用法：actions resolve <ID> --status <success|failed> [--reason <原因码>] [--evidence <备注>]\n\n  只记录已核实的结果，不会重发。尚未确认时可以保留原状。\n  成功可选原因码为 confirmed_remote_effect、duplicate_already_applied\n  失败可选原因码为 confirmed_no_remote_effect、rejected_by_remote_before_effect`,
    ));
    return;
  }
  if (!isModelEval && (values.format !== undefined || values.runs !== undefined)) {
    throw new Error(ui('--format and --runs are only available for models eval.', '--format 和 --runs 仅适用于 models eval。'));
  }
  if (values.format !== undefined && values.format !== 'json' && values.format !== 'markdown') {
    throw new Error(ui('--format must be json or markdown.', '--format 必须为 json 或 markdown。'));
  }
  if (values.runs !== undefined && !/^[1-5]$/.test(values.runs)) {
    throw new Error(ui('--runs must be an integer from 1 to 5.', '--runs 必须为 1 到 5 的整数。'));
  }

  if (command === 'help') {
    if (positionals[0] === 'service') return print(serviceUsage());
    if (positionals[0] === 'vault') return print(vaultUsage());
    print(ui(
      `Qiuyue OS (qiuyue-digital-life)\n\n  npm run dev -- <command> --config config.json\n\nCore\n  init [--lang en|zh] [--name <name>] [--provider <p>] [--model <m>] [--no-local-chat] [--force] [--json]\n                          Create starter config, persona, credentials, and install local-chat\n  run                     Start the daemon\n  webui                   Start the management web UI\n  tui                     Open the live terminal\n  status [--online]       Inspect runtime state (--online checks live socket)\n  logs [--follow]         Show recent logs or stream live NDJSON events\n  health                  Inspect runtime and memory health\n  pause | resume          Pause or resume thinking\n  life on | life off      Toggle autonomous life\n\nMemory & People\n  memory search <query>   Search memories and diary notes\n  memory show <ID>        Inspect a memory and its sources\n  memory correct <ID> <content>  Correct a memory while keeping history\n  memory weaken <ID> [ID...]      Reduce spontaneous recall while keeping the entry active\n  memory retire <ID> [ID...]      Take entries out of everyday use, keeping history\n  memory restore <ID> [ID...]     Restore retired entries\n  person link|unlink <A> <B>     Link or unlink cross-platform person IDs\n  person list [ref]       List cross-platform person links\n  replay <cases.json>     Replay past recall snapshots offline\n\nApps & Models\n  apps list|status|jobs   Inspect app instances, catalog status, and background jobs\n  apps reload [ID|all]    Hot-reload app instances\n  apps install <source...> [--dir <dir>] [--allow-missing-catalog]  Install App packages\n  apps upgrade [ID...|all] [--dir <dir>]  Upgrade installed App packages\n  apps remove <ID> [--dir <dir>] [--force]  Remove an App package\n  apps packages [--dir <dir>]  List installed and available App packages\n  auth openai login [--no-browser] [--port <port>] [--account <id> | --add-account] [--reconsent] | status | logout [--account <id>]\n  models [provider]       List built-in models and vision support\n  models probe [role]     Probe model/gateway capabilities (main|review|compaction)\n  models eval [main|review] [--cases <file>] [--case <id,...>] [--runs <1..5>] [--format json|markdown] [--out <path>]\n                          Run isolated behavioral benchmark\n\nMaintenance\n  validate                Check config, apps, model, and credentials offline\n  tasks [list]            Inspect active kernel tasks and queues\n  tasks cancel <thought|review|compaction>  Cancel an active kernel task\n  events quarantined      List quarantined events\n  events retry <ID>       Return a quarantined event to the queue\n  events dismiss <ID>     Skip a quarantined event\n  actions unknown [--limit N] [--offset N]  List unconfirmed actions\n  actions show <ID>       Inspect an action receipt and audit trail\n  actions resolve <ID>    Record a verified outcome (see: actions resolve --help)\n  backup [--out <dir>] [--keep <N>]  Create an online hot backup\n  backup inspect <dir>    Verify a backup snapshot offline\n  restore <dir> [--dry-run] [--yes]  Preview or restore a backup offline`,
      `秋月 OS (qiuyue-digital-life)\n\n  npm run dev -- <命令> --config config.json\n\n常用\n  init [--lang en|zh] [--name <名称>] [--provider <厂商>] [--model <模型>] [--no-local-chat] [--force] [--json]\n                          初始化配置、人设、凭据并安装 local-chat\n  run                     启动常驻服务\n  webui                   启动管理网页\n  tui                     连接实时终端\n  status [--online]       查看运行状态（--online 探测实时控制通道）\n  logs [--follow]         查看日志或订阅实时事件流\n  health                  查看运行与记忆健康诊断\n  pause | resume          暂停或恢复思考\n  life on | life off      开关自主生活\n\n记忆与人物\n  memory search <查询>    检索记忆与日记\n  memory show <ID>        查看记忆及依据来源\n  memory correct <ID> <内容>  修正记忆并保留历史版本\n  memory weaken <ID> [ID...]     淡化记忆，减少自然想起的机会\n  memory retire <ID> [ID...]     停用记忆，保留历史\n  memory restore <ID> [ID...]    恢复已停用的记忆\n  person link|unlink <A> <B>  关联或解除跨平台人物标识\n  person list [ref]       查看跨平台人物关联\n  replay <cases.json>     离线回放记忆召回\n\n应用与模型\n  apps list|status|jobs   查看应用实例、状态与后台作业\n  apps reload [ID|all]    热重载应用实例\n  apps install <来源...> [--dir <目录>] [--allow-missing-catalog]  安装应用包\n  apps upgrade [ID...|all] [--dir <目录>]  升级已安装应用包\n  apps remove <ID> [--dir <目录>] [--force]  卸载应用包\n  apps packages [--dir <目录>]  查看已安装与可用应用包\n  auth openai login [--no-browser] [--port <port>] [--account <id> | --add-account] [--reconsent] | status | logout [--account <id>]\n  models [provider]       列出内置模型及看图能力\n  models probe [角色]     探测模型与网关能力（main|review|compaction）\n  models eval [main|review] [--cases <文件>] [--case <ID,...>] [--runs <1..5>] [--format json|markdown] [--out <路径>]\n                          运行隔离行为评测\n\n维护与备份\n  validate                离线校验配置、应用、模型与凭据\n  tasks [list]            查看内核任务与队列\n  tasks cancel <thought|review|compaction>  取消正在运行的内核任务\n  events quarantined      查看已搁置的消息\n  events retry <ID>       重新处理这条消息\n  events dismiss <ID>     跳过这条消息\n  actions unknown [--limit N] [--offset N]  查看未确认外部行动\n  actions show <ID>       查看行动收据与审计记录\n  actions resolve <ID>    核实并结案行动（详见：actions resolve --help）\n  backup [--out <目录>] [--keep <N>]  创建在线热备份\n  backup inspect <目录>   离线校验备份快照\n  restore <目录> [--dry-run] [--yes]  离线预览或恢复备份`,
    ) + '\n\n' + ui('Device sign-in', '设备码登录')
      + '\n  auth <github-copilot|xai|kimi-coding> login | status | logout'
      + '\n\n' + vaultUsage() + '\n\n' + serviceUsage());
    return;
  }
  if (values.dir !== undefined && !isOfflineAppPkg) {
    throw new Error('--dir is only available for apps install, apps upgrade, apps remove, and apps packages.');
  }
  if (values['allow-missing-catalog'] && !(command === 'apps' && (subcommand === 'install' || subcommand === 'upgrade'))) {
    throw new Error('--allow-missing-catalog is only available for apps install and apps upgrade.');
  }
  if (values.force && command !== 'init' && !(command === 'apps' && subcommand === 'remove')) {
    throw new Error('--force is only available for init and apps remove.');
  }
  if (
    command !== 'init'
    && (values.lang !== undefined || values.name !== undefined || values.model !== undefined || values['no-local-chat'] || values.json)
  ) {
    throw new Error('--lang, --name, --model, --no-local-chat, and --json are only available for init.');
  }
  if (values.provider !== undefined && command !== 'init' && !(command === 'vault' && (subcommand === 'enable' || subcommand === 'switch'))) {
    throw new Error('--provider is only available for init, vault enable and vault switch.');
  }
  if (values.follow && command !== 'logs') {
    throw new Error('--follow is only available for logs.');
  }
  if (values.online && command !== 'status') {
    throw new Error(ui('--online is only available for status.', '--online 仅适用于 status。'));
  }
  if (values.online && (subcommand !== undefined || values.yes)) {
    throw new Error(ui('Usage: status --online', '用法：status --online'));
  }
  if ((values.limit !== undefined || values.offset !== undefined) && !(command === 'actions' && subcommand === 'unknown')) {
    throw new Error('--limit and --offset are only available for actions unknown.');
  }
  if ((values.status !== undefined || values.reason !== undefined || values.evidence !== undefined) && !(command === 'actions' && subcommand === 'resolve')) {
    throw new Error('--status, --reason and --evidence are only available for actions resolve.');
  }
  const isBackup = command === 'backup' && subcommand !== 'inspect';
  if (values.out !== undefined && !isBackup && !isModelEval && !(command === 'vault' && subcommand === 'export')) {
    throw new Error(ui('--out is only available for backup, models eval and vault export.', '--out 仅适用于 backup、models eval 和 vault export。'));
  }
  if (values.keep !== undefined && !isBackup) {
    throw new Error(ui('--keep is only available for backup.', '--keep 仅适用于 backup。'));
  }
  if (values.autostart && command !== 'service') throw new Error('--autostart is only available for service install.');
  if (values['dry-run'] && command !== 'service' && command !== 'restore') {
    throw new Error('--dry-run is only available for restore and service install.');
  }
  const openaiLogin = command === 'auth' && subcommand === 'openai' && positionals[2] === 'login';
  const openaiLogout = command === 'auth' && subcommand === 'openai' && positionals[2] === 'logout';
  if (!openaiLogin && (values['no-browser'] || (values.account !== undefined && !openaiLogout) || values['add-account'] || values.reconsent)) {
    throw new Error('--no-browser, --add-account and --reconsent require auth openai login. Use --account only for login or logout.');
  }
  if (
    command !== 'webui'
    && (values.managed || values.desktop || values.portable || values['auto-start'] || values.host !== undefined || (!openaiLogin && values.port !== undefined) || values['bundled-apps'] !== undefined)
  ) {
    throw new Error('--managed, --desktop, --portable, --auto-start, --host, --port, and --bundled-apps are only available for webui.');
  }
  if (command === 'service') {
    if (values.yes) throw new Error(serviceUsage());
    print(JSON.stringify(await serviceCommand(configPath, positionals.slice(1), values), null, 2));
    return;
  }
  if (command === 'vault') {
    print(JSON.stringify(await vaultCommand(configPath, positionals.slice(1), values), null, 2));
    return;
  }
  // Status and pause can already omit sensitive receipts while locked. Only
  // detailed offline inspections require an unlock before opening the store.
  const offlineSecrets = command === 'actions' || command === 'events';
  const localSecrets = ['auth', 'run', 'validate', 'replay'].includes(command)
    || (command === 'webui' && !values.desktop) || isModelEval || (command === 'models' && subcommand === 'probe');
  if (values['password-stdin'] && !offlineSecrets && !localSecrets) {
    throw new Error(ui('This command does not use --password-stdin.', '此命令不使用 --password-stdin。'));
  }
  const unlock = async () => { await prepareCliVault(configPath, command, values['password-stdin']); };
  if (command === 'auth') {
    const action = positionals[2];
    const pi = piProvider(subcommand);
    if ((!pi && subcommand !== 'openai') || positionals.length !== 3 || !['login', 'status', 'logout'].includes(action!)) {
      throw new Error('Usage: auth openai login [--port <port>] [--no-browser] [--account <id> | --add-account] [--reconsent] | status | logout [--account <id>]\n       auth <github-copilot|xai|kimi-coding> login | status | logout');
    }
    await unlock();
    const { file, setupId } = oauthProfile(configPath, openaiLogout && !values.account);
    if (pi) {
      const { provider, label } = pi;
      if (action !== 'login') {
        print(JSON.stringify(action === 'logout' ? await logoutPi(file, provider) : piStatus(file, provider), null, 2));
        return;
      }
      if (provider === 'github-copilot') {
        print(ui('Pi may enable additional Copilot models in your GitHub account.', 'Pi 可能会在你的 GitHub 账号中启用更多 Copilot 模型。'));
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      try {
        const status = await loginPi(file, provider, ({ verificationUri, userCode }) => {
          print(ui(
            `${label}: open ${verificationUri}\nDevice code: ${userCode}\nWaiting for approval. Press Ctrl+C to cancel.`,
            `${label}：请打开 ${verificationUri}\n设备码：${userCode}\n正在等待授权，按 Ctrl+C 取消。`,
          ));
        }, controller.signal, setupId);
        print(JSON.stringify(status, null, 2));
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
      }
      return;
    }
    if (openaiLogin) {
      const status = oauthStatus(file);
      const selected = status.accounts.find(a => values.account === undefined ? a.active : a.accountId === values.account);
      if (selected?.recovery === 'verification_pending' && !values['add-account'] && !values.reconsent) {
        print(JSON.stringify(await resumeVerification(file, selected.accountId), null, 2));
        return;
      }
      const { loginOpenAI } = await import('./oauth-cli.js');
      await loginOpenAI(file, Number(values.port ?? 1455), !values['no-browser'], print, {
        accountId: values.account, addAccount: values['add-account'], reconsent: values.reconsent,
      }, setupId);
    }
    print(JSON.stringify(action === 'logout' ? await logout(file, values.account) : oauthStatus(file), null, 2));
    return;
  }
  if (command === 'models' && subcommand !== 'probe' && subcommand !== 'eval') {
    print(JSON.stringify(builtinModels().getModels(subcommand).map(model => ({ provider: model.provider, id: model.id, input: model.input })), null, 2));
    return;
  }
  // Before loading the configuration, so initialization, the page, snapshots and package management work even without a loaded config.
  if (command === 'init') {
    if (values.lang !== undefined && values.lang !== 'en' && values.lang !== 'zh') {
      throw new Error(`Unsupported --lang "${values.lang}". Use "en" or "zh".`);
    }
    const { initializeInstallation } = await import('./init.js');
    const result = await initializeInstallation({
      configPath,
      ...(values.lang !== undefined ? { lang: values.lang } : {}),
      ...(values.name !== undefined ? { name: values.name } : {}),
      ...(values.provider !== undefined ? { provider: values.provider } : {}),
      ...(values.model !== undefined ? { model: values.model } : {}),
      installLocalChat: !values['no-local-chat'],
      force: values.force === true,
    });
    const encrypted = await prepareCliVault(configPath, 'init');
    if (values.json) {
      print(JSON.stringify(result, null, 2));
    } else {
      const zh = result.lang === 'zh';
      const createdCount = result.created.length + result.overwritten.length;
      const lines = [
        zh
          ? `秋月 OS 初始化完成，已写入 ${createdCount} 个文件。`
          : `Qiuyue OS initialized · ${createdCount} ${createdCount === 1 ? 'file' : 'files'} written`,
        encrypted ? (zh
          ? '1. 在管理页「模型与凭据」设置视觉模型和密钥。'
          : '1. Set the vision model and its API key in WebUI → Models & keys.') : zh
          ? `1. 在 ${result.configPath} 设置视觉模型，在 ${result.credentialsPath} 填写密钥。也可在管理页的「模型与凭据」中设置。`
          : `1. Set the vision model in ${result.configPath} and the API key in ${result.credentialsPath}, or use WebUI → Models & keys.`,
        zh
          ? `2. 启动常驻服务：npm run build && npm start -- run --config ${result.configPath}`
          : `2. Start the daemon: npm run build && npm start -- run --config ${result.configPath}`,
        zh
          ? `3. 另开终端启动管理页：npm start -- webui --config ${result.configPath}`
          : `3. Start WebUI in another terminal: npm start -- webui --config ${result.configPath}`,
      ];
      print(lines.join('\n'));
    }
    return;
  }
  if (command === 'webui') {
    let portOverride: number | undefined;
    if (values.port !== undefined) {
      const parsed = Number(values.port);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error('--port must be an integer between 0 and 65535.');
      }
      portOverride = parsed;
    }
    if (!values.desktop) await unlock();
    const { runWebUi } = await import('./webui/server.js');
    await runWebUi(configPath, {
      managed: values.managed === true || values.desktop === true,
      desktop: values.desktop === true,
      portable: values.portable === true,
      autoStart: values['auto-start'] === true,
      ...(values.host !== undefined ? { host: values.host } : {}),
      ...(portOverride !== undefined ? { port: portOverride } : {}),
      ...(values['bundled-apps'] !== undefined ? { bundledAppsDir: values['bundled-apps'] } : {}),
    });
    return;
  }
  if (command === 'backup' && subcommand === 'inspect') {
    const snapshotDir = positionals[2];
    if (!snapshotDir) {
      throw new Error(ui('backup inspect requires a snapshot directory path.', 'backup inspect 需要快照目录路径。'));
    }
    const { inspectBackup } = await import('./backup.js');
    print(JSON.stringify(inspectBackup(resolve(snapshotDir)), null, 2));
    return;
  }
  if (command === 'restore') {
    const snapshotDir = positionals[1];
    if (!snapshotDir) {
      throw new Error(ui('restore requires a snapshot directory path.', 'restore 需要快照目录路径。'));
    }
    const { restoreOffline } = await import('./backup.js');
    const resolvedSnapshot = resolve(snapshotDir);
    if (values['dry-run']) {
      const plan = await restoreOffline(resolvedSnapshot, configPath, true);
      print(JSON.stringify(plan, null, 2));
      return;
    }
    if (!values.yes) {
      const plan = await restoreOffline(resolvedSnapshot, configPath, true);
      print(JSON.stringify({
        ...plan,
        message: ui(
          'Preview only. Review the restore plan above, then re-run with --yes to restore this Life Snapshot.',
          '仅预览未执行。请核对上方恢复计划后，追加 --yes 执行生命快照恢复。',
        ),
      }, null, 2));
      return;
    }
    const result = await restoreOffline(resolvedSnapshot, configPath, false);
    print(JSON.stringify(result, null, 2));
    return;
  }
  if (isOfflineAppPkg) {
    const appsDir = resolveOfflineAppsDir(configPath, values.dir);
    if (subcommand === 'install') {
      const sources = positionals.slice(2);
      if (sources.length === 0) {
        throw new Error(ui(
          'apps install requires at least one package ID, local path, .tgz archive, or git URL.',
          'apps install 至少需要一个应用包 ID、本地目录、.tgz 压缩包或 Git 地址。',
        ));
      }
      const { installAppPackage } = await import('./app-pkg.js');
      const installed = [];
      for (const source of sources) {
        installed.push(await installAppPackage(source, {
          appsDir,
          allowMissingCatalog: values['allow-missing-catalog'] === true,
        }));
      }
      print(JSON.stringify({ appsDir, installed }, null, 2));
      return;
    }
    if (subcommand === 'upgrade') {
      const rawTargets = positionals.slice(2);
      const targets = rawTargets.length === 0 ? 'all' : rawTargets;
      const { upgradeAppPackages } = await import('./app-pkg.js');
      const report = await upgradeAppPackages(targets, {
        appsDir,
        allowMissingCatalog: values['allow-missing-catalog'] === true,
      });
      print(JSON.stringify({ appsDir, ...report }, null, 2));
      if (report.failed.length > 0) process.exitCode = 1;
      return;
    }
    if (subcommand === 'remove') {
      const appId = positionals[2];
      if (!appId || positionals.length > 3) {
        throw new Error(ui('apps remove requires exactly one app ID.', 'apps remove 需要且仅接受一个应用 ID。'));
      }
      const { removeAppPackage } = await import('./app-pkg.js');
      const result = removeAppPackage(appId, {
        appsDir,
        ...(existsSync(configPath) ? { configPath } : {}),
        force: values.force === true,
      });
      print(JSON.stringify(result, null, 2));
      return;
    }
    if (subcommand === 'packages') {
      const { listAvailableBuiltinPackages, listInstalledPackages } = await import('./app-pkg.js');
      print(JSON.stringify({
        appsDir,
        installed: listInstalledPackages(appsDir),
        available: listAvailableBuiltinPackages(),
      }, null, 2));
      return;
    }
  }
  const config = loadConfig(configPath);
  const profile = { configPath, database: config.database };
  if (values.online) {
    const status = await daemonStatus(config.socket, profile);
    if (status?.ready !== true) throw new Error(ui('The daemon is not ready.', '常驻进程尚未就绪。'));
    // Docker retains healthcheck output. Keep the life's activity and receipts private.
    print(JSON.stringify({ ready: true }));
    return;
  }
  if (command === 'models' && positionals[1] === 'probe') {
    const role = positionals[2] ?? 'main';
    if (!['main', 'review', 'compaction'].includes(role)) {
      throw new Error(ui('models probe accepts main, review, or compaction.', 'models probe 仅支持 main、review 或 compaction。'));
    }
    await unlock();
    const credentials = new Credentials(credentialPaths(configPath, config.credentialsFile));
    const selected = role === 'main' ? modelUse(config, 'main').thinking : role === 'review' ? modelUse(config, 'review').thinking : modelUse(config, 'main').compaction;
    const report = await probeModel(selected, { credential: credentials.get, requireVision: role !== 'compaction' });
    console.log(JSON.stringify({ role, ...report }, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (isModelEval) {
    const role = positionals[2] ?? 'main';
    if (role !== 'main' && role !== 'review') {
      throw new Error(ui('models eval accepts main or review.', 'models eval 仅支持 main 或 review。'));
    }
    if (values.out !== undefined && !values.out.trim()) {
      throw new Error(ui('--out requires a report file path.', '--out 需要报告文件路径。'));
    }
    const destination = values.out ? resolve(values.out) : undefined;
    if (destination && existsSync(destination)) {
      throw new Error(ui('--out file already exists. Choose a new path.', '--out 文件已存在，请选择新路径。'));
    }
    await unlock();
    const credentials = new Credentials(credentialPaths(configPath, config.credentialsFile));
    const customCases = values.cases ? JSON.parse(readFileSync(resolve(values.cases), 'utf8')) : undefined;
    if (customCases !== undefined && !Array.isArray(customCases)) {
      throw new Error(ui('--cases must point to a JSON array of eval cases.', '--cases 必须指向评测用例数组 JSON 文件。'));
    }
    const caseIds = values.case ? values.case.split(',').map(id => id.trim()).filter(Boolean) : undefined;
    const report = await evalModel({
      config,
      role,
      runs: Number(values.runs ?? 1),
      credential: credentials.get,
      redactionSecrets: createRedactionSecretSource(() => config, credentials.paths, credentials),
      ...(customCases ? { cases: customCases } : {}),
      ...(caseIds?.length ? { caseIds } : {}),
    });
    const output = values.format === 'markdown' ? formatEvalMarkdown(report) : JSON.stringify(report, null, 2) + '\n';
    if (destination) {
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      // Exclusive creation also refuses symlinks and files that appeared during the model calls.
      writeFileSync(destination, output, { flag: 'wx', mode: 0o600 });
      print(`${ui('Report saved', '报告已保存')} · ${role} · ${report.passed} / ${report.total} (${Math.round(report.score * 1000) / 10}%)`);
    } else {
      print(output.trimEnd());
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === 'tui') {
    const launchTui = deps.runTui ?? (await import('./tui.js')).runTui;
    launchTui(config.socket, { identityName: residentDisplayName(config), profile });
    return;
  }
  if (command === 'logs' && values.follow) {
    let lastConnection = '';
    const stop = followDisplay(config.socket, packet => {
      if (process.stdout.writableLength > 2_000_000) {
        process.stderr.write(ui('Log output is too slow; the display subscription was disconnected.\n', '日志输出过慢，已断开展示订阅。\n'));
        finish();
        process.exitCode = 1;
        return;
      }
      process.stdout.write(JSON.stringify(packet) + '\n');
    }, (connected, message) => {
      if (message !== lastConnection) {
        lastConnection = message;
        process.stderr.write(message + '\n');
      }
    }, 1000, profile);
    const finish = () => {
      stop();
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      process.stdout.off('error', onOutputError);
    };
    const onOutputError = (error: NodeJS.ErrnoException) => {
      finish();
      if (error.code !== 'EPIPE') {
        console.error(errorText(error));
        process.exitCode = 1;
      }
    };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    process.stdout.on('error', onOutputError);
    return;
  }
  if (command === 'replay') {
    // Offline and read-only: it neither reaches the daemon nor opens the store for writing.
    if (!positionals[1]) throw new Error(ui('replay needs the path of a cases file.', 'replay 需要样本文件的路径。'));
    const casesPath = resolve(positionals[1]);
    const { replay, cachedEmbedder } = await import('./replay.js');
    await unlock();
    const key = new Credentials(credentialPaths(configPath, config.credentialsFile)).get;
    const embedder = cachedEmbedder(new EmbeddingClient(config.embedding, fetch, key), `${casesPath}.vectors.json`);
    const reranker = config.embedding.rerank?.enabled ? new ChatRerankClient(config.embedding.rerank, fetch, key) : undefined;
    const cases = JSON.parse(readFileSync(casesPath, 'utf8'));
    const report = await replay(config.database, config, embedder, cases, reranker, createSearchReranker(config, key));
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (command !== 'run' && command !== 'validate') {
    // A mistyped command stops here, before it reaches the daemon or opens the store.
    if (!controlCommands.includes(command)) {
      throw new Error(ui('Unknown command. Use help to view management commands.', '未知命令。使用 help 查看管理命令。'));
    }
    const controlArgs = command === 'backup'
      ? [...positionals, ...(values.out ? ['--out', resolve(values.out)] : []), ...(values.keep ? ['--keep', values.keep] : [])]
      : [...positionals];
    if (command === 'actions') {
      for (const flag of ['limit', 'offset', 'status', 'reason', 'evidence'] as const) {
        if (values[flag] !== undefined) controlArgs.push('--' + flag, values[flag]);
      }
    }
    const result = await requestControl(config, {
      args: controlArgs,
    }, configPath, offlineSecrets ? unlock : undefined);
    // An unreadable database still fails the command even though it now has a structured diagnosis.
    if (command === 'health' && (result as { unavailable?: boolean }).unavailable) process.exitCode = 1;
    if (command === 'apps' && positionals[1] === 'reload') {
      const reload = result as AppReloadResult;
      if (reload.status === 'failed') process.exitCode = 1;
    }
    print(JSON.stringify(result, null, 2));
    return;
  }

  await unlock();
  const credentials = new Credentials(credentialPaths(configPath, config.credentialsFile));
  if (command === 'validate') {
    const registry = createConfigAppRegistry(config.appsDirectory);
    const { problems, uses, warnings: modelWarnings } = modelReadiness(config, credentials.get);
    const warnings = [...modelWarnings];
    if (config.embedding.enabled && !credentialReady(config.embedding.apiKeyEnv, credentials.get)) {
      problems.push(ui(`Missing ${config.embedding.apiKeyEnv} for embedding.`, `缺少 embedding 所需的 ${config.embedding.apiKeyEnv}。`));
    }
    if (config.embedding.enabled && config.embedding.rerank?.enabled && !credentials.get(config.embedding.rerank.apiKeyEnv)) {
      problems.push(ui(`Missing ${config.embedding.rerank.apiKeyEnv} for embedding.rerank.`, `缺少 embedding.rerank 所需的 ${config.embedding.rerank.apiKeyEnv}。`));
    }
    const search = config.embedding.searchRerank;
    if (config.embedding.enabled && search?.enabled && !credentials.get(search.apiKeyEnv)) {
      problems.push(ui(`Missing ${search.apiKeyEnv} for embedding.searchRerank.`, `缺少 embedding.searchRerank 所需的 ${search.apiKeyEnv}。`));
    }
    const appsCheck = appCredentials(config, credentials.get, registry);
    problems.push(...appsCheck.problems);
    warnings.push(...appsCheck.warnings);
    const hasEnabledChat = Object.values(config.apps).some(entry => entry.enabled && registry.get(entry.app)?.manifest.category === 'chat');
    if (!hasEnabledChat) {
      warnings.push(ui(
        'No chat platform app is enabled. Install one with "npm run app:install -- <local-chat|discord|telegram|qq-bot>" and add an instance in config.json (or via WebUI -> Apps -> + Add Instance).',
        '当前未启用任何聊天平台应用。请先执行 "npm run app:install -- <local-chat|discord|telegram|qq-bot>" 安装，并在 config.json（或 WebUI「应用与账号 → + 添加实例」）中添加并启用实例。',
      ));
    }
    if (!config.embedding.enabled) {
      warnings.push(ui('embedding is disabled; thoughts will not recall memories on their own, though recall still works when asked for.', 'embedding 未启用；思考时不会自动想起记忆，主动回忆仍可用。'));
    }
    console.log(JSON.stringify({
      valid: problems.length === 0,
      problems,
      warnings,
      models: uses,
      runtime: process.version,
      apps: Object.entries(config.apps).map(([instanceId, entry]) => ({
        instanceId,
        app: entry.app,
        enabled: entry.enabled,
        ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
      })),
    }, null, 2));
    if (problems.length) process.exitCode = 1;
    return;
  }

  const readiness = modelReadiness(config, credentials.get);
  if (readiness.problems.length) throw new Error(readiness.problems.join('\n'));
  return runDaemon(config, configPath, credentials);
}

async function runDaemon(config: Config, configPath: string, credentials: Credentials) {
  // Keep a single owner of startup and teardown. Signals only request a stop:
  // each synchronous database operation must finish its own lock cleanup.
  await using cleanup = new AsyncDisposableStack();
  const stop = new AbortController();
  const requestShutdown = () => stop.abort();
  const onMessage = (message: unknown) => { if (message === 'shutdown') requestShutdown(); };
  const shutdown = new Promise<void>(resolve => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
  process.on('SIGINT', requestShutdown);
  process.on('SIGTERM', requestShutdown);
  if (process.env.QIUYUE_MANAGED_IPC === '1') {
    delete process.env.QIUYUE_MANAGED_IPC;
    process.on('message', onMessage);
    process.on('disconnect', requestShutdown);
    // The supervisor can close its pipe while Node is still loading modules.
    if (!process.connected) requestShutdown();
  }
  cleanup.defer(() => {
    process.off('message', onMessage);
    process.off('disconnect', requestShutdown);
    process.off('SIGTERM', requestShutdown);
    process.off('SIGINT', requestShutdown);
  });
  // A signal or IPC message queued during synchronous work needs a turn
  // before we proceed to the next startup stage.
  const stopping = async () => {
    await nextTurn();
    return stop.signal.aborted;
  };
  if (await stopping()) return;
  const store = new Store(config.database, config.life.enabled, config.timeZone, config.memory.fading);
  cleanup.defer(() => store.close());
  if (await stopping()) return;
  cleanup.defer(store.acquireDaemon());
  if (await stopping()) return;
  const configDir = dirname(configPath);
  let activeConfig = config;
  const liveSecrets = createRedactionSecretSource(() => activeConfig, credentials.paths, credentials);
  let runtime: LifeRuntime | undefined;
  let brain: PiBrain | undefined;
  let reviewer: PiBrain | undefined;
  const host = new AppHost([]);
  const reranker = config.embedding.enabled && config.embedding.rerank?.enabled
    ? new ChatRerankClient(config.embedding.rerank, fetch, credentials.get)
    : undefined;
  const recall = config.embedding.enabled
    ? new SemanticRecall(
      config, store, new EmbeddingClient(config.embedding, fetch, credentials.get),
      () => host.knownEmojiNames(), reranker, undefined, createSearchReranker(config, credentials.get),
    )
    : undefined;
  cleanup.defer(() => recall?.stop());
  const registry = new AppRegistry({
    builtins: createBuiltinAppRegistrations({
      store: galleryResources(store),
      host,
      semantics: recall,
      embedding: config.embedding,
      baseDir: configDir,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(activeConfig, configDir),
    }),
    appsDirectory: config.appsDirectory,
  });
  const appManager = new AppManager({
    config,
    registry,
    host,
    store,
    readConfig: () => (activeConfig = loadConfig(configPath)),
    credential: credentials.get,
    readCredentials: () => {
      const current = new Credentials(credentials.paths);
      liveSecrets(current);
      return current.get;
    },
    ...(recall ? { semantics: recall } : {}),
    embedding: config.embedding,
    timeZone: config.timeZone,
    uiLanguage: config.uiLanguage,
    actionsPerHour: config.limits.actionsPerHour,
  });
  let server: Awaited<ReturnType<typeof serveControl>> | undefined;
  cleanup.defer(async () => {
    if (!server) return;
    server.closeClients();
    await server[Symbol.asyncDispose]();
  });
  const monitor = new Monitor(config, store, 2000, credentials.get, {
    appActivity: tool => host.appActivity(tool),
    projectors: () => host.displayProjectors(),
    operation: name => host.operationPresentation(name),
    previewUrl: value => host.mediaPreviewUrl(value),
  }, liveSecrets);
  host.activityChanged = () => monitor.activityChanged();
  cleanup.defer(() => { host.activityChanged = undefined; monitor.close(); });
  cleanup.defer(async () => {
    // Settle both before closing the monitor, control server, recall and store.
    const results = await Promise.allSettled([appManager.stop(), runtime?.stop()]);
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, errors.map(errorText).join('; '));
  });
  const mainTools = createTools(config, store, () => brain!.thought, recall, host, liveSecrets);
  const makeMain = (cfg: Config, keys: Credentials) =>
    new PiBrain(cfg, store, mainTools, undefined, monitor, recall, keys.get, 'main', undefined, liveSecrets);
  // Review runs beside the thoughts with tools of its own; the live view follows the thoughts, and review shows there through its trace (ADR-0012).
  const makeReviewer = (cfg: Config, keys: Credentials) =>
    new PiBrain(cfg, store, forReview(createTools(cfg, store, () => reviewer!.thought, recall, host, liveSecrets)), undefined, undefined, recall, keys.get, 'review', undefined, liveSecrets);
  brain = makeMain(config, credentials);
  reviewer = makeReviewer(config, credentials);
  runtime = new LifeRuntime(config, store, brain, reviewer, Math.random, {
    credentials,
    rebuild(next, current) {
      // An independent review account may be signed out while main attention recovers.
      const key = next.model.apiKeyEnv;
      if ((key !== LOCAL_NO_AUTH && !credentialReady(key, current.get)) || modelReadiness(next).problems.length) return;
      activeConfig = { ...activeConfig, model: next.model };
      liveSecrets(current);
      const main = makeMain(next, current);
      if (!next.review?.model) reviewer = makeReviewer(next, current);
      brain = main;
      return { brain, reviewer };
    },
  });
  appManager.connect(
    runtime,
    () => {
      const changed = brain!.refreshTools();
      reviewer!.refreshTools();
      return changed;
    },
    () => brain!.activityPrompts(),
    mainTools.deferred,
  );
  if (await stopping()) return;
  let daemonReady = false;
  server = await serveControl(
    config.socket,
    request => handleControl(store, request, runtime, appManager, {
      config: activeConfig,
      configPath,
      redactionSecrets: liveSecrets,
      appJobs: () => appManager.listJobs(),
      appHealth: () => appManager.appHealth(),
      requestShutdown,
      daemonReady: () => daemonReady && !stop.signal.aborted,
    }),
    monitor,
    { configPath, database: config.database },
  );
  if (await stopping()) return;
  // Recovery must precede live collection; perception keeps running even if paused.
  store.recover();
  if (await stopping()) return;
  await appManager.start(stop.signal);
  if (await stopping()) return;
  // Messages are embedded as they arrive, so recall starts listening before perception does.
  recall?.start();
  runtime.start();
  if (await stopping()) return;
  daemonReady = true;
  console.log(ui(`Digital life started; management socket: ${config.socket}`, `数字生命已启动；管理入口 ${config.socket}`));
  await shutdown;
}

function normalizeEntryPath(path: string, platform: NodeJS.Platform): string {
  const stripped = stripWindowsVerbatimPrefix(path, platform);
  return platform === 'win32' ? stripped.toLowerCase() : stripped;
}

export function isMainModule(
  moduleUrl: string = import.meta.url,
  argv1: string | undefined = process.argv[1],
  platform: NodeJS.Platform = process.platform,
  realpath: (path: string) => string = realpathSync,
): boolean {
  if (!argv1) return false;
  const resolvePath = platform === process.platform
    ? resolve
    : platform === 'win32'
      ? win32.resolve
      : posix.resolve;
  const toPath = (url: string) => fileURLToPath(url, { windows: platform === 'win32' });
  const toHref = (p: string) => pathToFileURL(p, { windows: platform === 'win32' }).href;
  const resolvedArgv = resolvePath(argv1);
  const strippedArgv = stripWindowsVerbatimPrefix(resolvedArgv, platform);
  try {
    const modulePath = realpath(toPath(moduleUrl));
    let entryPath: string;
    try {
      entryPath = realpath(resolvedArgv);
    } catch (error) {
      if (strippedArgv !== resolvedArgv) {
        entryPath = realpath(strippedArgv);
      } else {
        throw error;
      }
    }
    return normalizeEntryPath(modulePath, platform) === normalizeEntryPath(entryPath, platform);
  } catch {
    try {
      if (normalizeEntryPath(toPath(moduleUrl), platform) === normalizeEntryPath(strippedArgv, platform)) {
        return true;
      }
    } catch {
      // Fall through to URL href comparison if moduleUrl cannot be converted to a path.
    }
    return moduleUrl === toHref(strippedArgv);
  }
}

if (isMainModule()) {
  runCli().catch(error => { console.error(errorText(error)); process.exitCode = 1; });
}

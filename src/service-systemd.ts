import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { configPathKey, publishNewFile, sameConfigPath } from './platform-io.js';
import { vaultKeyName } from './vault-key-file.js';

export interface ServiceOptions {
  configPath: string;
  keyFile: string;
  nodePath: string;
  cliPath: string;
  autostart: boolean;
  configuredUnit?: string | null;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function serviceUnits(configPath: string) {
  const id = hash(configPathKey(configPath)).slice(0, 16);
  const xdg = process.env.XDG_CONFIG_HOME;
  const directory = join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'systemd', 'user');
  return { daemon: `qiuyue-${id}.service`, webui: `qiuyue-${id}-webui.service`, directory };
}

function invoke(program: 'systemctl' | 'loginctl', ...args: string[]) {
  if (process.platform !== 'linux') throw new Error('Service management requires Linux with systemd user services.');
  const command = program === 'systemctl' ? ['--user', ...args] : args;
  const result = spawnSync(program, command, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, shell: false,
  });
  // Some versions of systemctl return EXIT_NOTINSTALLED for a missing unit.
  if (result.status === 0 || (program === 'systemctl' && args[0] === 'show'
    && result.status === 4 && /^LoadState=not-found$/m.test(result.stdout))) return result.stdout.trim();
  // Manager diagnostics can contain the command line of a manually installed unit.
  if (program === 'loginctl') {
    throw new Error(`Could not confirm user lingering. Check loginctl show-user ${process.getuid!()} -p Linger and permission to enable linger.`);
  }
  throw new Error(`Could not confirm systemctl --user ${args[0]}. Check the systemd user manager and service status.`);
}

function linger() {
  const value = invoke('loginctl', 'show-user', String(process.getuid!()), '--property=Linger', '--value');
  if (value !== 'yes' && value !== 'no') throw new Error('Could not determine whether user lingering is enabled.');
  return value === 'yes';
}

// WorkingDirectory and LoadCredential take literal paths, including internal
// spaces. ExecStart additionally parses quoted words. Its ':' prefix keeps
// dollar signs literal. All three settings expand unit specifiers.
function literal(path: string) {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f]|[\\\s]$/.test(path)) throw new Error('Unsupported path in systemd service settings.');
  return path.replaceAll('%', '%%');
}

function marker(name: string, body: string) {
  return `# Qiuyue OS managed unit ${name} ${hash(body)}\n`;
}

function render(options: ServiceOptions, name: string, daemon: string) {
  const config = resolve(options.configPath);
  const command = name === daemon ? 'run' : 'webui';
  const arg = (value: string) => JSON.stringify(literal(value));
  const body = `[Unit]
Description=Qiuyue OS ${command}

[Service]
Type=exec
WorkingDirectory=${literal(dirname(config))}
UMask=0077
LoadCredential=${vaultKeyName}:${literal(options.keyFile)}
UnsetEnvironment=QIUYUE_VAULT_KEY_FILE
Environment=QIUYUE_SERVICE_UNIT=${daemon}
ExecStart=:${arg(options.nodePath)} ${arg(options.cliPath)} ${command} --config ${arg(config)}
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
`;
  return marker(name, body) + body;
}

function owned(path: string, name: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.nlink === 1) {
    const text = readFileSync(path, 'utf8');
    const body = text.slice(text.indexOf('\n') + 1);
    if (text === marker(name, body) + body) return text;
  }
  throw new Error(`Refusing to replace a manual or modified systemd unit: ${name}.`);
}

/** Resolve the persisted key path without a live user manager. A partial or
 * disagreeing pair must never select a different profile's credentials. */
export function installedServiceKey(configPath: string) {
  const { directory, daemon, webui } = serviceUnits(configPath);
  function key(name: string) {
    const text = owned(join(directory, name), name);
    const prefix = 'LoadCredential=' + vaultKeyName + ':';
    const entry = text?.split('\n').find(line => line.startsWith(prefix + '/'));
    return entry?.slice(prefix.length).replaceAll('%%', '%');
  }
  const daemonKey = key(daemon);
  return daemonKey && daemonKey === key(webui) ? daemonKey : undefined;
}

type Units = ReturnType<typeof serviceUnits>;

function inspect({ directory }: Units, name: string) {
  const path = join(directory, name);
  const text = owned(path, name);
  const reply = invoke('systemctl', 'show', name, '--property=LoadState,ActiveState,UnitFileState,FragmentPath,DropInPaths');
  const state = Object.fromEntries(reply.split('\n').map(line => [line.split('=', 1)[0], line.slice(line.indexOf('=') + 1)]));
  const loaded = state.LoadState === 'loaded';
  if ((!loaded && state.LoadState !== 'not-found') || !state.ActiveState) throw new Error(`Cannot determine systemd state for ${name}.`);
  if ((loaded && (!text || !state.FragmentPath || !sameConfigPath(path, state.FragmentPath)))
    || state.DropInPaths?.includes('/' + name + '.d/') || existsSync(path + '.d')) {
    throw new Error(`Conflicting systemd unit or drop-in for ${name}. Resolve it before managing this profile.`);
  }
  const link = join(directory, 'default.target.wants', name);
  if (lstatSync(link, { throwIfNoEntry: false }) && (!text || !sameConfigPath(link, path))) {
    throw new Error(`Conflicting systemd autostart link for ${name}.`);
  }
  const active = !['inactive', 'failed'].includes(state.ActiveState);
  return { name, path, text, active, loaded, enabled: state.UnitFileState === 'enabled' };
}

function pair(units: Units) {
  return [inspect(units, units.daemon), inspect(units, units.webui)] as const;
}

// Older installations often launch "dist/cli.js run --config config.json"
// under a custom name. Detect the direct user units without running their code.
function checkOtherServices(units: Units, configPath: string) {
  if (!existsSync(units.directory)) return;
  for (const entry of readdirSync(units.directory, { withFileTypes: true })) {
    const name = entry.name;
    if (!entry.isFile() || !name.endsWith('.service') || name === units.daemon || name === units.webui) continue;
    const text = readFileSync(join(units.directory, name), 'utf8').replace(/\\\n/g, ' ');
    const working = text.match(/^WorkingDirectory\s*=\s*(.+)$/m)?.[1] ?? homedir();
    for (const [line] of text.matchAll(/^ExecStart\s*=.*(?:cli\.[jt]s|qiuyue)["']?\s+(?:run|webui)\b.*$/gm)) {
      const option = (name: string) => {
        const match = line.match(new RegExp(String.raw`\s--${name}(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))`));
        return match?.[1] ?? match?.[2] ?? match?.[3];
      };
      const file = option('config') ?? join(option('data-dir') || '.', 'config.json');
      const expand = (path: string) => path.replace(/%[%h]/g, s => s === '%h' ? homedir() : '%');
      if (sameConfigPath(resolve(expand(working), expand(file)), configPath)) {
        throw new Error(`Another user service already targets this profile: ${name}. Retire it before installing the new services.`);
      }
    }
  }
}

function installation(options: ServiceOptions) {
  const units = serviceUnits(options.configPath);
  const configured = options.configuredUnit;
  if (configured && configured !== units.daemon && configured + '.service' !== units.daemon) {
    throw new Error(`webui.service selects a different unit. Set it to null or ${units.daemon} before installing.`);
  }
  const version = invoke('systemctl', 'show', '--property=Version', '--value');
  if (!(parseInt(version, 10) >= 247)) throw new Error('LoadCredential requires systemd 247 or later.');
  accessSync(options.nodePath, constants.X_OK);
  accessSync(options.cliPath, constants.R_OK);
  checkOtherServices(units, options.configPath);
  const files = pair(units).map(unit => {
    const next = render(options, unit.name, units.daemon);
    if (unit.active && unit.text !== next) throw new Error(`Stop ${unit.name} before changing its settings.`);
    return { ...unit, next };
  });
  return { units, files, needLinger: options.autostart && !linger() };
}

/** Check the manager and collision policy before creating a key or changing the vault. */
export function preflightService(options: ServiceOptions): void {
  installation(options);
}

export function installService(options: ServiceOptions) {
  const { units, files, needLinger } = installation(options);
  accessSync(options.keyFile, constants.R_OK);
  mkdirSync(units.directory, { recursive: true, mode: 0o700 });
  const changed = files.filter(f => f.next !== f.text);
  for (const { name, path, text, next } of changed) {
    const temp = path + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
    try {
      if (owned(path, name) !== text) throw new Error(`Systemd unit changed during installation: ${name}.`);
      publishNewFile(temp, path, text !== undefined);
    } finally { rmSync(temp, { force: true }); }
  }
  // Reload also recovers a previous interrupted installation. Never start
  // either process during setup or disable existing autostart on reinstall.
  if (changed.length || files.some(f => !f.loaded)) invoke('systemctl', 'daemon-reload');
  const enable = options.autostart ? files.filter(f => !f.enabled) : [];
  if (enable.length) invoke('systemctl', 'enable', ...enable.map(f => f.name));
  if (needLinger) {
    invoke('loginctl', 'enable-linger', String(process.getuid!()));
    if (!linger()) throw new Error('User lingering is still disabled. Check loginctl before relying on unattended startup.');
  }
  const loaded = pair(units);
  if (loaded.some(f => !f.loaded || (options.autostart && !f.enabled))) throw new Error('Check systemd user unit installation and enablement.');
  return { ...units, autostart: loaded.every(f => f.enabled), lingerEnabled: needLinger, changed: !!(changed.length || enable.length || needLinger) };
}

export function serviceStatus(configPath: string) {
  const units = serviceUnits(configPath);
  const [daemon, webui] = pair(units);
  return { ...units, installed: daemon.loaded && webui.loaded, autostart: daemon.enabled && webui.enabled,
    linger: linger(), daemonActive: daemon.active, webuiActive: webui.active };
}

export function uninstallService(configPath: string) {
  const units = serviceUnits(configPath);
  const files = pair(units).filter(unit => unit.text);
  if (files.some(f => f.active)) throw new Error('Stop both Qiuyue services before uninstalling.');
  const enabled = files.filter(f => f.enabled);
  if (enabled.length) invoke('systemctl', 'disable', ...enabled.map(f => f.name));
  for (const { name, path, text } of files) {
    if (owned(path, name) !== text) throw new Error(`Systemd unit changed during removal: ${name}.`);
    unlinkSync(path);
  }
  if (files.length) invoke('systemctl', 'daemon-reload');
  return { ...units, changed: files.length > 0 };
}

import { existsSync, readFileSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText } from '../domain.js';
import { isFfmpegAvailable, resolveBundledAppsDir } from '../platform-io.js';
import { writeAtomic } from './files.js';

export type ProxyMode = 'system' | 'manual' | 'direct';

export interface DesktopSettings {
  proxyMode: ProxyMode;
  manualProxyUrl: string;
  autoStartDaemon: boolean;
  openLife: boolean;
  closeToTrayNoticeDismissed: boolean;
}

export interface SanitizedDesktopSettings {
  readonly proxyMode: ProxyMode;
  readonly manualProxyDisplay: string;
  readonly manualProxyHasCredentials: boolean;
  readonly autoStartDaemon: boolean;
  readonly openLife: boolean;
  readonly closeToTrayNoticeDismissed: boolean;
}

export interface DesktopRuntimeMeta {
  readonly desktop: boolean;
  readonly managed: boolean;
  readonly portable: boolean;
  readonly dataDir: string;
  readonly configPath: string;
  readonly version: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly bundledAppsDir: string | null;
  readonly systemProxyUrl: string | null;
}

export interface UpdateCheckResult {
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
  readonly releaseUrl: string;
  readonly releaseName: string | null;
  readonly publishedAt: string | null;
  readonly notes: string;
  readonly checkedAt: number;
  readonly error?: string;
}

const DEFAULT_SETTINGS: DesktopSettings = {
  proxyMode: 'system',
  manualProxyUrl: '',
  autoStartDaemon: true,
  openLife: true,
  closeToTrayNoticeDismissed: false,
};

/** Exact proxy protocols accepted by Node 24 `--use-env-proxy` without startup crash. */
export const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:']);
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];
const DEFAULT_RELEASE_API_URL = 'https://api.github.com/repos/Qiuyue-OS/Qiuyue/releases/latest';
const DEFAULT_RELEASES_PAGE_URL = 'https://github.com/Qiuyue-OS/Qiuyue/releases';

/** Environment keys that must never leak from the management shell into child daemons or tools (ADR-0020). */
export const SENSITIVE_SHELL_ENV_KEYS = [
  'QIUYUE_DESKTOP_SESSION_TOKEN',
  'QIUYUE_WEBUI_READY_JSON',
  'WEBUI_TOKEN',
] as const;

let cachedPackageVersion: string | undefined;
let cachedFfmpeg: boolean | undefined;

export function readAppVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      cachedPackageVersion = parsed.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Fall back when package.json cannot be read.
  }
  cachedPackageVersion = '0.0.0';
  return cachedPackageVersion;
}

export function detectFfmpegCached(): boolean {
  if (cachedFfmpeg === undefined) {
    cachedFfmpeg = isFfmpegAvailable();
  }
  return cachedFfmpeg;
}

export function validateProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\0\r\n\s]/.test(trimmed)) {
    throw new Error('Proxy URL cannot contain whitespace or control characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Proxy URL must be a valid URL such as http://127.0.0.1:7890.');
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported proxy protocol "${parsed.protocol}". Use http://, https://, or socks5://.`);
  }
  if (!parsed.hostname) {
    throw new Error('Proxy URL must include a hostname.');
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Proxy URL must not include query parameters or fragments.');
  }
  if (parsed.pathname && parsed.pathname !== '/') throw new Error('Proxy URL must not include a path.');
  try {
    decodeURIComponent(parsed.username);
    decodeURIComponent(parsed.password);
  } catch {
    throw new Error('Invalid percent encoding in proxy credentials.');
  }
  return parsed.href.replace(/\/$/, '');
}

/**
 * Strip embedded userinfo and query parameters before exposing a proxy URL over management APIs (ADR-0020).
 */
export function sanitizeProxyUrlForDisplay(raw: string | null | undefined): { display: string | null; hasCredentials: boolean } {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { display: null, hasCredentials: false };
  try {
    const parsed = new URL(trimmed);
    const hasCredentials = Boolean(parsed.username || parsed.password);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return { display: parsed.href.replace(/\/$/, ''), hasCredentials };
  } catch {
    return { display: null, hasCredentials: false };
  }
}

export function sanitizeDesktopSettings(settings: DesktopSettings): SanitizedDesktopSettings {
  const manual = sanitizeProxyUrlForDisplay(settings.manualProxyUrl);
  return {
    proxyMode: settings.proxyMode,
    manualProxyDisplay: manual.display ?? '',
    manualProxyHasCredentials: manual.hasCredentials,
    autoStartDaemon: settings.autoStartDaemon,
    openLife: settings.openLife,
    closeToTrayNoticeDismissed: settings.closeToTrayNoticeDismissed,
  };
}

export function resolveEffectiveProxyUrl(
  settings: Pick<DesktopSettings, 'proxyMode' | 'manualProxyUrl'>,
  systemProxyUrl: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (settings.proxyMode === 'direct') return null;
  if (settings.proxyMode === 'manual') {
    const trimmed = settings.manualProxyUrl.trim();
    if (!trimmed) return null;
    try { return validateProxyUrl(trimmed) || null; } catch { return null; }
  }
  const sys = systemProxyUrl?.trim();
  if (sys) {
    try { return validateProxyUrl(sys) || null; } catch { /* ignore unsupported system proxy protocol */ }
  }
  const fromEnv = env.HTTPS_PROXY?.trim()
    || env.https_proxy?.trim()
    || env.HTTP_PROXY?.trim()
    || env.http_proxy?.trim();
  if (!fromEnv) return null;
  try { return validateProxyUrl(fromEnv) || null; } catch { return null; }
}

export function buildChildProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  effectiveProxyUrl: string | null,
  extraStripKeys: readonly string[] = [],
): { env: NodeJS.ProcessEnv; useEnvProxy: boolean } {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of SENSITIVE_SHELL_ENV_KEYS) {
    delete env[key];
  }
  for (const key of extraStripKeys) {
    if (key) delete env[key];
  }

  const existingNoProxy = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  const mergedNoProxy = [...new Set([...existingNoProxy, ...LOOPBACK_NO_PROXY])].join(',');
  env.NO_PROXY = mergedNoProxy;
  env.no_proxy = mergedNoProxy;
  delete env.ALL_PROXY;
  delete env.all_proxy;

  if (effectiveProxyUrl) {
    env.HTTP_PROXY = effectiveProxyUrl;
    env.HTTPS_PROXY = effectiveProxyUrl;
    env.http_proxy = effectiveProxyUrl;
    env.https_proxy = effectiveProxyUrl;
    return { env, useEnvProxy: true };
  }

  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  return { env, useEnvProxy: false };
}

/** Installed only in the desktop WebUI process. Restoring before each switch
 * keeps direct mode independent of every previously selected proxy. */
export function desktopProxyController() {
  let restore: (() => void) | undefined;
  return (proxy: string | null) => {
    const { env } = buildChildProxyEnv(process.env, proxy);
    restore?.();
    restore = proxy ? setGlobalProxyFromEnv(env) : undefined;
    // Keep subprocesses such as bundled npm on the same route as WebUI requests.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  };
}

export class DesktopSettingsStore {
  readonly path: string;
  constructor(dataDir: string) {
    this.path = join(resolve(dataDir), 'desktop-settings.json');
  }

  read(): DesktopSettings {
    if (!existsSync(this.path)) return { ...DEFAULT_SETTINGS };
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, unknown>;
      const proxyMode: ProxyMode =
        parsed.proxyMode === 'manual' || parsed.proxyMode === 'direct' || parsed.proxyMode === 'system'
          ? parsed.proxyMode
          : DEFAULT_SETTINGS.proxyMode;
      const manualProxyUrl = typeof parsed.manualProxyUrl === 'string'
        ? (() => { try { return validateProxyUrl(parsed.manualProxyUrl); } catch { return ''; } })()
        : '';
      const autoStartDaemon = typeof parsed.autoStartDaemon === 'boolean'
        ? parsed.autoStartDaemon
        : DEFAULT_SETTINGS.autoStartDaemon;
      const closeToTrayNoticeDismissed = typeof parsed.closeToTrayNoticeDismissed === 'boolean'
        ? parsed.closeToTrayNoticeDismissed
        : DEFAULT_SETTINGS.closeToTrayNoticeDismissed;
      return { proxyMode, manualProxyUrl, autoStartDaemon, openLife: parsed.openLife !== false, closeToTrayNoticeDismissed };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  update(patch: Partial<DesktopSettings> & { preserveCredentials?: boolean }): DesktopSettings {
    const current = this.read();
    const next: DesktopSettings = { ...current };
    if (patch.proxyMode !== undefined) {
      if (patch.proxyMode !== 'system' && patch.proxyMode !== 'manual' && patch.proxyMode !== 'direct') {
        throw new Error('proxyMode must be "system", "manual", or "direct".');
      }
      next.proxyMode = patch.proxyMode;
    }
    if (patch.manualProxyUrl !== undefined) {
      if (typeof patch.manualProxyUrl !== 'string') {
        throw new Error('manualProxyUrl must be a string.');
      }
      const validated = validateProxyUrl(patch.manualProxyUrl);
      if (validated && patch.preserveCredentials && current.manualProxyUrl) {
        // When the UI submits the sanitized host unchanged, retain stored credentials without echoing them.
        const prevSanitized = sanitizeProxyUrlForDisplay(current.manualProxyUrl);
        const nextSanitized = sanitizeProxyUrlForDisplay(validated);
        if (!nextSanitized.hasCredentials && prevSanitized.hasCredentials && prevSanitized.display === nextSanitized.display) {
          next.manualProxyUrl = current.manualProxyUrl;
        } else {
          next.manualProxyUrl = validated;
        }
      } else {
        next.manualProxyUrl = validated;
      }
    }
    if (next.proxyMode === 'manual' && !next.manualProxyUrl) {
      throw new Error('Manual proxy mode requires a proxy URL (for example http://127.0.0.1:7890).');
    }
    if (patch.openLife !== undefined) {
      if (typeof patch.openLife !== 'boolean') throw new Error('openLife must be a boolean.');
      next.openLife = patch.openLife;
    }
    if (patch.autoStartDaemon !== undefined) {
      if (typeof patch.autoStartDaemon !== 'boolean') {
        throw new Error('autoStartDaemon must be a boolean.');
      }
      next.autoStartDaemon = patch.autoStartDaemon;
    }
    if (patch.closeToTrayNoticeDismissed !== undefined) {
      if (typeof patch.closeToTrayNoticeDismissed !== 'boolean') {
        throw new Error('closeToTrayNoticeDismissed must be a boolean.');
      }
      next.closeToTrayNoticeDismissed = patch.closeToTrayNoticeDismissed;
    }
    writeAtomic(this.path, JSON.stringify(next, null, 2) + '\n');
    return next;
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(input: string): ParsedSemver | null {
  const cleaned = input.trim().replace(/^v/i, '');
  const [coreAndPre] = cleaned.split('+');
  if (!coreAndPre) return null;
  const dash = coreAndPre.indexOf('-');
  const core = dash >= 0 ? coreAndPre.slice(0, dash) : coreAndPre;
  const pre = dash >= 0 ? coreAndPre.slice(dash + 1) : '';
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const nums = parts.map(part => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some(n => !Number.isSafeInteger(n))) return null;
  return {
    major: nums[0]!,
    minor: nums[1]!,
    patch: nums[2]!,
    prerelease: pre ? pre.split('.').filter(Boolean) : [],
  };
}

export function isSemver(value: string): boolean {
  return parseSemver(value) !== null;
}

/** Standard SemVer comparison: returns >0 when `a > b`, <0 when `a < b`, 0 when equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export class ReleaseUpdateChecker {
  private cached?: UpdateCheckResult;
  constructor(
    private readonly currentVersion: string = readAppVersion(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly apiUrl: string = process.env.QIUYUE_UPDATE_API_URL?.trim() || DEFAULT_RELEASE_API_URL,
    private readonly cacheTtlMs: number = 60 * 60_000,
  ) {}

  async check(force = false): Promise<UpdateCheckResult> {
    const now = Date.now();
    if (!force && this.cached && now - this.cached.checkedAt < this.cacheTtlMs) {
      return this.cached;
    }
    try {
      const response = await this.fetchImpl(this.apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Qiuyue-OS/${this.currentVersion}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const result: UpdateCheckResult = {
          currentVersion: this.currentVersion,
          latestVersion: null,
          updateAvailable: false,
          releaseUrl: DEFAULT_RELEASES_PAGE_URL,
          releaseName: null,
          publishedAt: null,
          notes: '',
          checkedAt: now,
          error: response.status === 404
            ? 'No published release was found yet.'
            : `GitHub API returned HTTP ${response.status}.`,
        };
        this.cached = result;
        return result;
      }
      const data = await response.json() as {
        tag_name?: unknown;
        name?: unknown;
        html_url?: unknown;
        published_at?: unknown;
        body?: unknown;
      };
      const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
      const latestVersion = tag ? tag.replace(/^v/i, '') : null;
      const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, this.currentVersion) > 0);
      const releaseUrl = typeof data.html_url === 'string' && /^https:\/\//i.test(data.html_url)
        ? data.html_url
        : DEFAULT_RELEASES_PAGE_URL;
      const result: UpdateCheckResult = {
        currentVersion: this.currentVersion,
        latestVersion,
        updateAvailable,
        releaseUrl,
        releaseName: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : tag || null,
        publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
        notes: typeof data.body === 'string' ? data.body.slice(0, 4000) : '',
        checkedAt: now,
      };
      this.cached = result;
      return result;
    } catch (error) {
      return {
        currentVersion: this.currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: DEFAULT_RELEASES_PAGE_URL,
        releaseName: null,
        publishedAt: null,
        notes: '',
        checkedAt: now,
        error: errorText(error),
      };
    }
  }
}

export function createDesktopRuntimeMeta(options: {
  configPath: string;
  desktop?: boolean;
  managed?: boolean;
  portable?: boolean;
  bundledAppsDir?: string;
  systemProxyUrl?: string | null;
}): DesktopRuntimeMeta {
  const resolvedConfig = resolve(options.configPath);
  const dataDir = dirname(resolvedConfig);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const bundledAppsDir = options.bundledAppsDir
    ? resolve(options.bundledAppsDir)
    : resolveBundledAppsDir(repoRoot) ?? null;
  const sysProxyRaw = options.systemProxyUrl ?? process.env.QIUYUE_SYSTEM_PROXY ?? null;
  // Capture the original system route before a manual selection updates process.env.
  const systemProxyUrl = resolveEffectiveProxyUrl(DEFAULT_SETTINGS, sysProxyRaw);
  return {
    desktop: Boolean(options.desktop),
    managed: Boolean(options.managed || options.desktop),
    portable: Boolean(options.portable),
    dataDir,
    configPath: resolvedConfig,
    version: readAppVersion(),
    platform: process.platform,
    arch: process.arch,
    bundledAppsDir,
    systemProxyUrl,
  };
}

import type { ManagedDaemon } from '../daemon.js';
import type { DesktopVault } from '../vault.js';
import { ui } from '../../ui-language.js';
import {
  type DesktopSettingsStore,
  type ReleaseUpdateChecker,
  detectFfmpegCached,
  sanitizeDesktopSettings,
  sanitizeProxyUrlForDisplay,
  type DesktopRuntimeMeta,
  type DesktopSettings,
} from '../desktop.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject } from './http.js';
import type { Services } from './context.js';

type DesktopContext = Pick<Services, 'jobs'> & {
  desktopMeta: DesktopRuntimeMeta;
  desktopSettings: DesktopSettingsStore;
  managedDaemon?: ManagedDaemon;
  vault?: Pick<DesktopVault, 'startup'>;
  proxyFor(settings: DesktopSettings): string | null;
  applyProxy?: (url: string | null) => void;
  updateChecker: ReleaseUpdateChecker;
  onShutdown?: () => void;
  clearOnboarding(): void;
};

export function registerDesktop(routes: Routes, ctx: DesktopContext) {
  function desktopInfoPayload(verifyFile = false) {
    const { systemProxyUrl: _hiddenSystemProxy, ...publicMeta } = ctx.desktopMeta;
    const settings = ctx.desktopSettings.read();
    const sanitizedSettings = sanitizeDesktopSettings(settings);
    const managedOrDesktop = ctx.desktopMeta.desktop || ctx.desktopMeta.managed;
    let proxy: {
      mode: 'system' | 'manual' | 'direct';
      manualProxyDisplay: string;
      manualProxyHasCredentials: boolean;
      systemProxyDisplay: string | null;
      systemProxyHasCredentials: boolean;
      effectiveProxyDisplay: string | null;
      effectiveProxyHasCredentials: boolean;
    } | null = null;
    if (managedOrDesktop) {
      const effectiveRaw = ctx.proxyFor(settings);
      const sysSan = sanitizeProxyUrlForDisplay(ctx.desktopMeta.systemProxyUrl);
      const effSan = sanitizeProxyUrlForDisplay(effectiveRaw);
      proxy = {
        mode: sanitizedSettings.proxyMode,
        manualProxyDisplay: sanitizedSettings.manualProxyDisplay,
        manualProxyHasCredentials: sanitizedSettings.manualProxyHasCredentials,
        systemProxyDisplay: sysSan.display,
        systemProxyHasCredentials: sysSan.hasCredentials,
        effectiveProxyDisplay: effSan.display,
        effectiveProxyHasCredentials: effSan.hasCredentials,
      };
    }
    return {
      ...publicMeta,
      vaultStartup: ctx.vault?.startup(verifyFile),
      ffmpegAvailable: detectFfmpegCached(),
      settings: sanitizedSettings,
      proxy,
    };
  }

  routes.on('GET', '/api/desktop/info', () => desktopInfoPayload(true));
  routes.on('PUT', '/api/desktop/settings', ({ body }) => {
    if (!isPlainObject(body)) throw new HttpError(400, 'Desktop settings payload must be a JSON object.');
    const before = ctx.desktopSettings.read();
    if (body.autoStartDaemon === true && !before.autoStartDaemon) {
      const startup = ctx.vault?.startup(true);
      if (startup === 'file-unavailable') throw new HttpError(409, ui(
        'Restore the original key file before enabling automatic startup.',
        '请先恢复原密钥文件，再开启自动启动服务。',
      ));
      if (startup === 'unavailable') throw new HttpError(409, ui(
        'Check the vault and configuration before enabling automatic startup.',
        '请先检查凭据库和运行配置，再开启自动启动服务。',
      ));
    }
    const beforeProxy = ctx.proxyFor(before);
    const next = ctx.desktopSettings.update({
      ...(body.proxyMode !== undefined ? { proxyMode: body.proxyMode as 'system' | 'manual' | 'direct' } : {}),
      ...(body.manualProxyUrl !== undefined ? { manualProxyUrl: body.manualProxyUrl as string } : {}),
      ...(body.autoStartDaemon !== undefined ? { autoStartDaemon: body.autoStartDaemon as boolean } : {}),
      ...(body.openLife !== undefined ? { openLife: body.openLife as boolean } : {}),
      ...(body.closeToTrayNoticeDismissed !== undefined ? { closeToTrayNoticeDismissed: body.closeToTrayNoticeDismissed as boolean } : {}),
      preserveCredentials: body.preserveCredentials !== false,
    });
    const afterProxy = ctx.proxyFor(next);
    const proxyChanged = before.proxyMode !== next.proxyMode || beforeProxy !== afterProxy;
    let proxyRestartScheduled = false;
    if (ctx.desktopMeta.desktop && beforeProxy !== afterProxy) {
      ctx.applyProxy?.(afterProxy);
      proxyRestartScheduled = ctx.managedDaemon?.restartForProxy(ctx.jobs()) ?? false;
    }
    return {
      ...desktopInfoPayload(),
      proxyChanged,
      proxyRestartScheduled,
    };
  });
  routes.on('GET', '/api/desktop/updates', ({ url }) => {
    return ctx.updateChecker.check(url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true');
  });
  routes.on('POST', '/api/desktop/shutdown', async () => {
    ctx.clearOnboarding();
    ctx.jobs().close();
    if (ctx.managedDaemon) {
      await ctx.managedDaemon.close();
    }
    if (ctx.onShutdown) {
      setImmediate(() => ctx.onShutdown!());
    }
    return { stopping: true };
  });

  return desktopInfoPayload;
}
export type DesktopInfo = ReturnType<typeof registerDesktop>;

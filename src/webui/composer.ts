import { appComposerBinding } from '../app-manager.js';
import type { AppManifest } from '../app-sdk.js';
import { composerSettings } from '../chat-composer.js';
import type { Config } from '../config.js';

/** The browser sees only the public defaults and social capabilities. It
 * echoes the binding on every write, including staging an image. */
export function composerDescriptor(config: Config | undefined, instanceId: string, manifest?: AppManifest) {
  const app = config?.apps[instanceId];
  const composer = manifest?.contributes?.composer;
  const platform = manifest?.traits?.account?.platform;
  if (!config || !manifest || !composer || !app?.enabled || app.app !== manifest.id || !platform || !app.accountId) return;
  return {
    instanceId, appId: app.app, accountId: app.accountId, platform,
    binding: appComposerBinding(config, instanceId, manifest),
    groups: composer.groups, imageUploads: composer.imageUploads, xray: composer.xray, view: composer.view,
    ...composerSettings(composer, manifest, app.settings),
  };
}

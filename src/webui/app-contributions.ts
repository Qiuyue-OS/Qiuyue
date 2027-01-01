import { resolve } from 'node:path';
import { createConfigAppRegistry } from '../config.js';
import { validInstanceId } from '../app-manifest.js';
import { GALLERY_MANIFEST } from '../apps/gallery/index.js';
import type { AppCollectionContribution, AppManifest, AppModelContribution } from '../app-sdk.js';

interface AppContributionSource {
  instanceId: string;
  appId: string;
  manifest: AppManifest;
  origin: 'builtin' | 'external';
}

export interface AppCollectionLink extends AppCollectionContribution {
  appId: string;
  instanceId: string;
  /** The historical file-backed library is selected by the host, never by an installed package. */
  gallery: boolean;
}

export interface AppModelEntry extends AppContributionSource {
  role: string;
  model: AppModelContribution;
}

/** Static discovery only. Include stopped instances and singleton setup even before the first save. */
export function appContributions(raw: Record<string, any>, baseDir: string,
  registry = createConfigAppRegistry(resolve(baseDir, typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps')),
) {
  const appCollections: AppCollectionLink[] = [];
  const appModels: AppModelEntry[] = [];
  const appSettings: AppContributionSource[] = [];
  const configured = raw.apps ?? {};
  const ids = new Set(registry.list().filter(entry => !entry.traits.multiInstance).map(entry => entry.id));
  for (const id of Object.keys(configured)) ids.add(id);
  for (const instanceId of ids) {
    const instance = Object.hasOwn(configured, instanceId) ? configured[instanceId] : undefined;
    const appId = instance?.app ?? instanceId;
    const entry = registry.get(appId);
    if (!entry || entry.catalogError || !validInstanceId(instanceId, appId, entry.traits.multiInstance)) continue;
    if (entry.traits.multiInstance && !instance?.app) continue;
    const { manifest, origin } = entry;
    const source = { appId: entry.id, instanceId, manifest, origin };
    const contributions = manifest.contributes;
    if (contributions?.settings?.length) appSettings.push(source);
    for (const collection of contributions?.collections ?? []) {
      appCollections.push({ ...collection, appId: entry.id, instanceId,
        gallery: origin === 'builtin' && entry.id === GALLERY_MANIFEST.id });
    }
    for (const model of contributions?.models ?? []) {
      // Preserve built-in singleton deep links. External roles never shadow a system tab.
      const role = origin === 'builtin' && !entry.traits.multiInstance && model.id === appId
        ? appId : `app:${instanceId}:${model.id}`;
      appModels.push({ ...source, role, model });
    }
  }
  return { appModels, appSettings, appCollections };
}

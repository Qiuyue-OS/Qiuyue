export const DEFAULT_GALLERY_DIR = 'data/drawings';

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
}
function dir(settings: unknown) {
  const value = field(settings, 'dir');
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** ADR-0018's file-backed collection. Read raw or normalized settings identically in
 * the daemon, offline WebUI and snapshot tools. */
export function galleryPath(config: { apps?: unknown }, options: { inheritedOnly?: boolean } = {}) {
  const settings = (id: string) => field(field(config.apps, id), 'settings');
  return (!options.inheritedOnly ? dir(settings('gallery')) : undefined)
    ?? dir(settings('drawing'))
    ?? DEFAULT_GALLERY_DIR;
}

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
 * the daemon, offline WebUI and snapshot tools. Only snapshot migration accepts non-App paths. */
export function galleryPath(config: { apps?: unknown; drawing?: unknown },
  options: { inheritedOnly?: boolean; legacy?: boolean } = {}) {
  const settings = (id: string) => field(field(config.apps, id), 'settings');
  return (!options.inheritedOnly ? dir(settings('gallery')) : undefined)
    ?? dir(settings('drawing'))
    ?? (options.legacy ? dir(config.drawing) : undefined)
    ?? DEFAULT_GALLERY_DIR;
}

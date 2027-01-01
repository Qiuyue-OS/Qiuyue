import { isAppLabel, type AppLabel } from './management.js';
import type { AppManifest } from './types.js';

/** An offline, operator-visible collection of completed works from this instance.
 * The manifest never selects an owner, directory, SQL table or preview URL. */
export interface AppCollectionContribution {
  id: string;
  title: AppLabel;
  /** The job kind supplied to call.resources.begin(). */
  kind: string;
}

export function validateCollections(value: unknown, manifest: AppManifest): AppCollectionContribution[] {
  const label = `App "${manifest.id}".contributes.collections`;
  const name = /^[a-z][a-z0-9_-]{0,63}$/;
  if (!Array.isArray(value) || value.length > 32) throw new Error(`${label} must be an array with up to 32 entries.`);
  const ids = new Set<string>();
  const kinds = new Set<string>();
  return value.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(key => !['id', 'title', 'kind'].includes(key))
      || typeof entry.id !== 'string' || !name.test(entry.id) || ids.has(entry.id)
      || typeof entry.kind !== 'string' || !name.test(entry.kind) || kinds.has(entry.kind)
      || !isAppLabel(entry.title, 120)) {
      throw new Error(`${label}[${i}] requires unique id and kind identifiers and a bilingual title.`);
    }
    ids.add(entry.id);
    kinds.add(entry.kind);
    return { id: entry.id, title: entry.title, kind: entry.kind };
  });
}

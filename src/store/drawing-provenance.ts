import type { DatabaseSync } from 'node:sqlite';
import { drawingIdPattern, drawingKeys } from './drawing-files.js';

export function drawingReceipt(kind: string, key: string, payload: Record<string, any>): string | undefined {
  if (!['drawing', 'app:drawing:drawing', 'app:gallery:drawing'].includes(kind)) return;
  const work = payload.data?.drawingId ?? payload.drawingId;
  const producer = kind.split(':')[1];
  if (typeof work !== 'string' || !drawingIdPattern.test(work)
    || (payload.origin !== undefined && payload.origin !== 'self')
    || (producer && ((payload.app !== undefined && payload.app !== producer)
      || (payload.instance !== undefined && payload.instance !== producer)))
    || (payload.drawingId !== undefined && payload.drawingId !== work)
    || (/^(?:app:(?:drawing|gallery):event:)?drawing:/.test(key) && !drawingKeys(work).includes(key))) return;
  return work;
}

/** Freeze the parent work while its receipt is still present. No chat text or new retention pin. */
export function drawingParents(db: DatabaseSync, events: string[]) {
  const parents = new Set<string>();
  const lookup = db.prepare('SELECT kind,source_key,payload FROM events WHERE id=? AND source IS NULL');
  for (const event of events) {
    if (typeof event !== 'string' || !event.startsWith('e:')) continue;
    const row = lookup.get(event);
    if (!row) continue;
    const payload = JSON.parse(String(row.payload));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    const parent = drawingReceipt(String(row.kind), String(row.source_key), payload);
    if (parent) parents.add(parent);
  }
  return [...parents];
}

/** Older ledgers and Apps did not declare their media paths. Restrict their fallback to known slots. */
const mediaFields = new Set(['media', 'mediaRef', 'images', 'file', 'files', 'media_ref', 'file_image',
  'file_data', 'photo', 'document', 'sticker', 'animation', 'thumbnail']);
export function drawingMedia(value: unknown) {
  const ids = new Set<string>();
  function visit(node: unknown, media: boolean) {
    if (typeof node === 'string') {
      if (media && drawingIdPattern.test(node)) ids.add(node);
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item, media);
    } else if (node && typeof node === 'object') {
      for (const [key, item] of Object.entries(node)) {
        if (key !== 'originalResult') visit(item, mediaFields.has(key) || (media && key === 'ref'));
      }
    }
  }
  visit(value, false);
  return [...ids];
}

/** A declared path is anchored at the action root. An array wildcard never matches an object key. */
export function declaredMedia(args: Record<string, unknown>, fields: ReadonlySet<string>) {
  const refs = new Set<string>();
  for (const field of fields) {
    let values: unknown[] = [args];
    for (const key of field.split('.')) {
      values = values.flatMap(value => {
        if (key === '*') return Array.isArray(value) ? value : [];
        if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)) {
          return [(value as Record<string, unknown>)[key]];
        }
        return [];
      });
    }
    for (const id of values) {
      if (typeof id === 'string' && (drawingIdPattern.test(id) || /^resource:[0-9a-f-]{36}$/.test(id))) refs.add(id);
    }
  }
  return refs;
}

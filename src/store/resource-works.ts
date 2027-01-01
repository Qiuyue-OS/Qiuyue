import type { DatabaseSync } from 'node:sqlite';
import type { AppResourceQuery, AppResourceWork } from '../app-sdk.js';
import { detectVerifiedAudioMime, localImageType } from '../media-signatures.js';

export interface ResourceScope { appId: string; instanceId: string; kind: string }
export const resourceId = /^resource:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const resourceMediaLimit = 20 * 1024 * 1024;

export function checkResourceQuery({ query = '', limit = 24, offset = 0 }: AppResourceQuery) {
  if (typeof query !== 'string' || query.length > 200 || query.includes('\0')
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 96 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
    throw new Error('Invalid collection query.');
  }
  return { query: query.trim(), limit, offset };
}

function canonicalMime(value: string) {
  const mimeType = value.toLowerCase();
  switch (mimeType) {
    case 'image/jpg': return 'image/jpeg';
    case 'audio/mp3': return 'audio/mpeg';
    case 'audio/x-wav': return 'audio/wav';
    case 'audio/x-flac': return 'audio/flac';
    default: return mimeType;
  }
}

export function resourcePreviewType(data: Buffer, declared: string): AppResourceWork['preview'] {
  const mimeType = canonicalMime(declared);
  if (mimeType.startsWith('image/') && localImageType(data) === mimeType) return 'image';
  const ext = mimeType === 'audio/mpeg' ? 'mp3' : mimeType.slice('audio/'.length);
  if (mimeType.startsWith('audio/') && detectVerifiedAudioMime(data, ext) === mimeType) return 'audio';
}

function hasTable(db: DatabaseSync, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

/** Collection reads require an exact owner and a catalogued work. A social caller without a
 * collection must separately verify the actual send, conversation and retained media reference. */
export function readResourcePreview(db: DatabaseSync, id: string, scope?: ResourceScope) {
  if (!resourceId.test(id) || !hasTable(db, scope ? 'app_resource_works' : 'app_resources')) return;
  const row = db.prepare(`SELECT r.media, r.mime FROM app_resources r
    ${scope ? 'JOIN app_resource_works w ON w.id=r.id' : ''}
    WHERE r.id=? AND r.event_id IS NOT NULL AND length(r.media) BETWEEN 1 AND ?
    ${scope ? 'AND r.app=? AND r.instance=? AND r.kind=?' : ''}`)
    .get(id, resourceMediaLimit, ...(scope ? [scope.appId, scope.instanceId, scope.kind] : []));
  if (!(row?.media instanceof Uint8Array)) return;
  const data = Buffer.from(row.media);
  const mimeType = canonicalMime(String(row.mime));
  if (resourcePreviewType(data, mimeType)) return { data, mimeType };
}

/** The resource table owns the bytes and origins. The index holds only the App's explicit
 * display fields. It survives event retention and travels inside the existing SQLite snapshot. */
export function listResourceWorks(db: DatabaseSync, scope: ResourceScope, input: AppResourceQuery = {}) {
  const { query, limit, offset } = checkResourceQuery(input);
  if (!hasTable(db, 'app_resource_works')) return { items: [], total: 0, nextOffset: null };
  const where = `FROM app_resources r JOIN app_resource_works w ON r.id=w.id
    WHERE r.app=? AND r.instance=? AND r.kind=? AND r.event_id IS NOT NULL
      AND instr(lower(w.title || char(10) || coalesce(w.description,'')),lower(?))>0`;
  const args = [scope.appId, scope.instanceId, scope.kind, query];
  const total = Number(db.prepare('SELECT count(*) n ' + where).get(...args)!.n);
  const items: AppResourceWork[] = db.prepare(`SELECT r.id, w.title, w.description, w.created_at, w.preview
    ${where} ORDER BY w.created_at DESC, w.rowid DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset).map(row => {
      const preview = row.preview === 'image' || row.preview === 'audio' ? row.preview : undefined;
      return { id: String(row.id), kind: scope.kind, title: String(row.title), createdAt: Number(row.created_at),
        ...(row.description ? { description: String(row.description) } : {}), ...(preview ? { preview } : {}) };
    });
  return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
}

export function resourceUses(db: DatabaseSync, id: string, limit = -1) {
  return db.prepare(`SELECT a.id,a.status,a.created_at FROM sources s JOIN actions a ON a.id=s.owner_id
    WHERE s.source_id=? ORDER BY a.created_at DESC LIMIT ?`).all(id, limit).map(row => ({
      actionId: String(row.id), status: String(row.status), at: Number(row.created_at),
    }));
}

/** Operator-only attribution. Do not expose trigger IDs to the App or read source content. */
export function resourceCollection(db: DatabaseSync, scope: ResourceScope, query: AppResourceQuery) {
  const result = listResourceWorks(db, scope, query);
  const items = result.items.map(item => {
    const row = db.prepare('SELECT origins FROM app_resources WHERE id=?').get(item.id)!;
    const origins = JSON.parse(String(row.origins)) as string[];
    return { ...item, origins: origins.slice(0, 20), originCount: origins.length, uses: resourceUses(db, item.id, 20) };
  });
  return { ...result, items };
}

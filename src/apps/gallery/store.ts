import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import type { AppResourceQuery, ResolvedMedia } from '../../app-sdk.js';
import { closestLine, unit } from '../../embedding.js';
import { parsePersonRef, requireConversationRef, type EventSource } from '../../identity.js';
import { drawingMedia, drawingParents } from '../../store/drawing-provenance.js';
import { drawingIdPattern, drawingForgotten, initializeDrawingOwners, matchesDrawingDirectory, ownDrawing, prepareThumbnail, recordDrawingFile, verifiedDrawingOriginal } from '../../store/drawing-files.js';

export { drawingIdPattern };
export const REFERENCE_ANCHOR_TAGS = ['reference', 'character-sheet'] as const;
const referenceTagNames = new Set(['reference', 'character-sheet', 'character_sheet', '参考图', '人设图', '设定图', '角色设定', '三视图']);
const formats: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

export interface DrawingSource {
  id: string;
  at?: number;
  conversation?: string;
  person?: string;
  name?: string;
  text?: string;
}

export interface DrawingReference {
  drawingId?: string;
  eventId?: string;
  index?: number;
  url?: string;
}

export interface GalleryDrawing {
  id: string;
  title: string;
  description: string;
  prompt: string;
  model?: string;
  tags: string[];
  note: string;
  createdAt: number;
  timeSource: 'generation' | 'file';
  sources: DrawingSource[];
  /** Complete creation provenance, separate from the bounded preview. */
  sourceIds?: string[];
  references?: DrawingReference[];
  transparentBackground?: boolean;
  size?: string;
  aspectRatio?: string;
  favorite: boolean;
  archived: boolean;
  /** Whether this saved work is a reusable reference anchor (e.g. character sheet or style reference). */
  reference?: boolean;
  extension: string;
  bytes: number;
  width?: number;
  height?: number;
  previewError?: string;
  revision: number;
  seenAt?: number;
  deletedAt?: number;
}

export type DrawingPatch = Partial<Pick<GalleryDrawing, 'title' | 'description' | 'tags' | 'note' | 'favorite' | 'archived' | 'reference'>>;

export interface DrawingQuery {
  query?: string;
  from?: string;
  to?: string;
  person?: string;
  conversation?: string;
  tags?: string[];
  favorite?: boolean;
  reference?: boolean;
  archived?: boolean;
  includeArchived?: boolean;
  includeDeleted?: boolean;
  needsDescription?: boolean;
  limit?: number;
  offset?: number;
}

export interface DrawingEventInfo {
  readonly drawingId: string;
  readonly prompt?: string;
  readonly error?: string;
  readonly model?: string;
  readonly startedAt?: number;
  readonly sources?: string[];
  readonly references?: DrawingReference[];
  readonly transparentBackground?: boolean;
  readonly size?: string;
  readonly aspectRatio?: string;
}

export class GalleryConflict extends Error {}

const parse = <T>(value: unknown): T => JSON.parse(String(value));
const normalized = (text: string) => text.normalize('NFKC').toLocaleLowerCase();

/** Whether a gallery work is marked as a reusable reference anchor via its flag or canonical reference/character-sheet tags. */
export function isReferenceAnchor(item: Pick<GalleryDrawing, 'reference' | 'tags'>): boolean {
  if (item.reference === true) return true;
  if (item.reference === false) return false;
  return item.tags.some(tag => referenceTagNames.has(normalized(tag.trim())));
}

/** Chinese bigrams also find a subject embedded in a conversational query. */
function tokens(text: string): string[] {
  return [...new Set((normalized(text).match(/[\p{Script=Han}]+|[\p{L}\p{N}_]+/gu) ?? []).flatMap(word =>
    /\p{Script=Han}/u.test(word) && word.length > 1
      ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
      : [word]))];
}

export const drawingText = (item: GalleryDrawing) =>
  [item.title, item.description, item.tags.join(' '), isReferenceAnchor(item) ? 'reference' : '', item.prompt, item.note].filter(Boolean).join('\n');

export function validateDrawingQuery(value: DrawingQuery) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid gallery query.');
  for (const key of ['query', 'person', 'conversation', 'from', 'to'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key]!.length > 500)) throw new Error(`Invalid ${key}.`);
  }
  for (const key of ['from', 'to'] as const) {
    if (value[key] && (!/(Z|[+-]\d{2}:\d{2})$/.test(value[key]!) || !Number.isFinite(Date.parse(value[key]!)))) {
      throw new Error(`${key} must be an ISO time with timezone.`);
    }
  }
  if (value.person && !parsePersonRef(value.person)) throw new Error('Use a canonical person reference.');
  if (value.conversation) requireConversationRef(value.conversation);
  if (value.from && value.to && Date.parse(value.from) > Date.parse(value.to)) throw new Error('from must be before to.');
  for (const key of ['favorite', 'reference', 'archived', 'includeArchived', 'includeDeleted', 'needsDescription'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error(`Invalid ${key}.`);
  }
  if (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.length > 20 || value.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 60))) {
    throw new Error('Invalid tags.');
  }
  for (const [key, max] of [['limit', 100], ['offset', 1_000_000]] as const) {
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key]! < (key === 'limit' ? 1 : 0) || value[key]! > max)) {
      throw new Error(`Invalid ${key}.`);
    }
  }
}

export function validateDrawingPatch(value: DrawingPatch) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid drawing changes.');
  if (Object.keys(value).some(key => !['title', 'description', 'tags', 'note', 'favorite', 'archived', 'reference'].includes(key))) {
    throw new Error('Only editable drawing fields may be changed.');
  }
  for (const [key, max] of [['title', 160], ['description', 2000], ['note', 2000]] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key]!.length > max || (key === 'title' && !value[key]!.trim()))) {
      throw new Error(`Invalid ${key}.`);
    }
  }
  validateDrawingQuery({ tags: value.tags, favorite: value.favorite, reference: value.reference, archived: value.archived });
}

/** Parse either a legacy `drawing` event or an App SDK v3 `app:drawing:drawing` / `app:gallery:drawing` event. */
export function parseDrawingEvent(event: { kind: string; payload: Record<string, unknown> }): DrawingEventInfo | undefined {
  if (event.kind !== 'drawing' && event.kind !== 'app:drawing:drawing' && event.kind !== 'app:gallery:drawing') {
    return undefined;
  }
  const raw =
    (event.kind === 'app:drawing:drawing' || event.kind === 'app:gallery:drawing')
    && event.payload.data
    && typeof event.payload.data === 'object'
      ? (event.payload.data as Record<string, unknown>)
      : event.payload;
  if (typeof raw.drawingId !== 'string' || !drawingIdPattern.test(raw.drawingId)) return undefined;
  return {
    drawingId: raw.drawingId,
    ...(typeof raw.prompt === 'string' ? { prompt: raw.prompt } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
    ...(Array.isArray(raw.sources) ? { sources: raw.sources.filter((item): item is string => typeof item === 'string') } : {}),
    ...(Array.isArray(raw.references) ? { references: raw.references as DrawingReference[] } : {}),
    ...(raw.transparentBackground === true ? { transparentBackground: true } : {}),
    ...(typeof raw.size === 'string' ? { size: raw.size } : {}),
    ...(typeof raw.aspectRatio === 'string' ? { aspectRatio: raw.aspectRatio } : {}),
  };
}

/** App-owned persistence for generated images. Construction and all read methods also work with a read-only connection. */
export class DrawingLibrary {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync, readonly dir: string) { this.#db = db; }

  initialize() {
    initializeDrawingOwners(this.#db);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS gallery_drawings(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gallery_vectors(drawing_id TEXT PRIMARY KEY, model TEXT NOT NULL, content TEXT NOT NULL, vector BLOB NOT NULL);`);
    this.#db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('galleryDirectory', JSON.stringify(this.dir));
  }

  exists() {
    return Boolean(this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_drawings'").get());
  }

  get(id: string): GalleryDrawing | undefined {
    if (!drawingIdPattern.test(id) || !this.exists()) return;
    const row = this.#db.prepare('SELECT data FROM gallery_drawings WHERE id=?').get(id);
    return row ? parse<GalleryDrawing>(row.data) : undefined;
  }

  all(): GalleryDrawing[] {
    return this.exists() ? this.#db.prepare('SELECT data FROM gallery_drawings').all().map(row => parse<GalleryDrawing>(row.data)) : [];
  }

  private put(item: GalleryDrawing) {
    this.#db.prepare('INSERT INTO gallery_drawings VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(item.id, JSON.stringify(item));
  }

  private file(id: string, extension: string) {
    const uuid = drawingIdPattern.exec(id)?.[1];
    if (!uuid || !formats[extension]) throw new Error('Invalid drawing reference.');
    return join(this.dir, `${uuid}.${extension}`);
  }

  private thumb(id: string) {
    const uuid = drawingIdPattern.exec(id)?.[1];
    if (!uuid) throw new Error('Invalid drawing reference.');
    return join(this.dir, 'thumbnails', `${uuid}.webp`);
  }

  available(item: GalleryDrawing, thumbnail = false) {
    if (item.deletedAt) return false;
    try {
      const stat = lstatSync(thumbnail ? this.thumb(item.id) : this.file(item.id, item.extension));
      return stat.isFile() && (!thumbnail || stat.size >= 12);
    } catch { return false; }
  }

  private original(id: string, extension: string): { data: Buffer; mimeType: string } | undefined {
    try {
      const path = this.file(id, extension);
      if (lstatSync(path).isFile()) return { data: readFileSync(path), mimeType: formats[extension]! };
    } catch {
      /* An unavailable original is represented by the catalog entry. */
    }
  }

  image(id: string, thumbnail = false): { data: Buffer; mimeType: string } | undefined {
    const item = this.get(id);
    if (!item || item.deletedAt) return;
    if (thumbnail) {
      try {
        if (lstatSync(this.thumb(id)).isFile()) return { data: readFileSync(this.thumb(id)), mimeType: 'image/webp' };
      } catch {
        /* A missing thumbnail can use the original. */
      }
    }
    return this.original(id, item.extension);
  }

  /** Full media descriptor (bytes, MIME type, on-disk path and filename) for cross-platform app encoding. */
  media(id: string): ResolvedMedia | undefined {
    const item = this.get(id);
    if (!item || item.deletedAt) return;
    const picture = this.original(id, item.extension);
    if (!picture) return;
    return { ...picture, path: this.file(id, item.extension), filename: `${id.slice('drawing:'.length)}.${item.extension}` };
  }

  /** Recover only a tracked generation interrupted between committing its file and catalog entry. */
  async recoverGeneration(id: string, info: Parameters<DrawingLibrary['save']>[3]) {
    if (drawingForgotten(this.#db, id)) return false;
    const existing = this.get(id);
    if (existing?.deletedAt) return false;
    const image = verifiedDrawingOriginal(this.#db, id, this.dir, Object.keys(formats));
    if (!image) return false;
    if (existing) return existing.id === id && existing.extension === image.extension;
    await this.catalog(id, image.bytes, image.extension, info);
    return true;
  }

  sources(ids: string[]): DrawingSource[] {
    return [...new Set(ids)].map((id, index) => {
      // ID-only beyond the display budget. save() splits complete lineage from the preview.
      if (index >= 20) return { id };
      const row = this.#db.prepare('SELECT * FROM events WHERE id=?').get(id);
      if (!row) return { id };
      const source = row.source ? parse<EventSource>(row.source) : undefined;
      return {
        id,
        at: Number(row.at),
        ...(source?.actor ? { person: source.actor } : {}),
        ...(source?.conversation ? { conversation: source.conversation } : {}),
        name: source?.actorName || undefined,
        text: String(row.text).slice(0, 400),
      };
    });
  }

  async save(
    id: string,
    data: Buffer,
    extension: string,
    info: {
      prompt: string;
      model: string;
      createdAt: number;
      sources: DrawingSource[];
      sourceIds?: string[];
      references?: DrawingReference[];
      transparentBackground?: boolean;
      size?: string;
      aspectRatio?: string;
    },
  ) {
    if (drawingForgotten(this.#db, id)) return;
    this.initialize();
    if (this.get(id)) return;
    ownDrawing(this.#db, id, this.dir);
    const path = this.file(id, extension);
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, data, { flag: 'wx' });
      recordDrawingFile(this.#db, id, temporary, data, id.slice(8) + '.' + extension);
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    await this.catalog(id, data, extension, info);
  }

  /** Both callers already have a verified original. Only write the catalog and preview. */
  private async catalog(id: string, data: Buffer, extension: string, info: Parameters<DrawingLibrary['save']>[3]) {
    const { references, transparentBackground, size, aspectRatio, ...base } = info;
    const directIds = base.sourceIds ?? base.sources.map(source => source.id);
    const parents = drawingParents(this.#db, [...directIds, ...(references ?? []).flatMap(ref => ref.eventId ?? [])]);
    const item: GalleryDrawing = {
      id,
      title: '',
      description: '',
      note: '',
      tags: [],
      favorite: false,
      archived: false,
      extension,
      bytes: data.length,
      timeSource: 'generation',
      revision: 1,
      ...base,
      sources: base.sources.slice(0, 20),
      sourceIds: [...new Set([...directIds, ...parents])],
      ...(references?.length ? { references } : {}),
      ...(transparentBackground ? { transparentBackground: true } : {}),
      ...(size ? { size } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
    };
    this.put(item);
    await this.preview(item, data);
  }

  private async preview(item: GalleryDrawing, data: Buffer) {
    try {
      const input = sharp(data, { limitInputPixels: 80_000_000 });
      const metadata = await input.metadata();
      const thumbnail = await input
        .rotate()
        .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer();
      // A management deletion may have happened while sharp was working.
      const latest = this.get(item.id);
      if (!latest || latest.deletedAt || drawingForgotten(this.#db, item.id)) return;
      prepareThumbnail(this.#db, item.id, this.dir);
      writeFileSync(this.thumb(item.id), thumbnail, { flag: 'wx' });
      recordDrawingFile(this.#db, item.id, this.thumb(item.id), thumbnail);
      this.put({ ...latest, width: metadata.width, height: metadata.height, previewError: undefined });
    } catch {
      const latest = this.get(item.id);
      if (latest && !latest.deletedAt && !drawingForgotten(this.#db, item.id)) this.put({ ...latest, previewError: 'Preview unavailable' });
    }
  }

  /** Finish an interrupted deletion without scanning or importing unregistered files. */
  recoverDeletions() {
    for (const item of this.all()) if (item.deletedAt) this.removeFiles(item);
  }

  markSeen(id: string) {
    const item = this.get(id);
    if (item && !item.deletedAt && !item.seenAt) this.put({ ...item, seenAt: Date.now() });
  }

  update(id: string, changes: DrawingPatch, revision?: number, fromModel = false) {
    validateDrawingPatch(changes);
    const item = this.get(id);
    if (!item || item.deletedAt) throw new Error('Drawing does not exist or has been deleted.');
    if (revision !== undefined && revision !== item.revision) throw new GalleryConflict('The drawing changed. Reload it before saving.');
    if (fromModel && changes.description?.trim() && !item.seenAt) throw new Error('View the drawing before describing its actual appearance.');
    const updated = {
      ...item,
      ...changes,
      ...(changes.tags ? { tags: [...new Set(changes.tags.map(tag => tag.trim()))] } : {}),
      revision: item.revision + 1,
    };
    this.put(updated);
    if (drawingText(item) !== drawingText(updated)) this.#db.prepare('DELETE FROM gallery_vectors WHERE drawing_id=?').run(id);
    return updated;
  }

  private removeFiles(item: GalleryDrawing) {
    if (!matchesDrawingDirectory(this.#db, item.id, this.dir)) return;
    for (const extension of Object.keys(formats)) rmSync(this.file(item.id, extension), { force: true });
    rmSync(this.thumb(item.id), { force: true });
  }

  delete(id: string, revision: number) {
    const item = this.get(id);
    if (!item) throw new Error('Drawing does not exist.');
    if (!item.deletedAt && revision !== item.revision) throw new GalleryConflict('The drawing changed. Reload it before deleting.');
    this.put({ ...item, deletedAt: item.deletedAt ?? Date.now(), revision: item.deletedAt ? item.revision : item.revision + 1 });
    this.#db.prepare('DELETE FROM gallery_vectors WHERE drawing_id=?').run(id);
    this.removeFiles(item);
    return { id, deleted: true };
  }

  /** Where each of these pictures was sent, found in one pass over the actions rather than one pass per picture. */
  private usages(ids: string[]) {
    const found = new Map<string, { id: string; kind: string; status: string; at: number; target: string }[]>(ids.map(id => [id, []]));
    if (ids.length) {
      const typed = this.#db.prepare("PRAGMA table_info('actions')").all().some(col => col.name === 'media_refs');
      const refs = typed ? 'media_refs' : 'NULL';
      for (const row of this.#db.prepare(`SELECT id,kind,args,status,created_at,conversation,${refs} AS refs
          FROM actions WHERE instr(coalesce(${refs},args),'drawing:')>0 ORDER BY created_at DESC`).iterate()) {
        // Pre-SDK rows can only be identified by their known legacy media slots.
        for (const id of row.refs ? parse<string[]>(row.refs) : drawingMedia(parse(row.args))) {
          found.get(id)?.push({
            id: String(row.id),
            kind: String(row.kind),
            status: String(row.status),
            at: Number(row.created_at),
            target: row.conversation ? String(row.conversation) : String(row.kind),
          });
        }
      }
    }
    return found;
  }

  usage(id: string) {
    return this.usages([id]).get(id)!;
  }

  detail(id: string) {
    const item = this.get(id);
    return item ? { ...item, reference: isReferenceAnchor(item), available: this.available(item), uses: this.usage(id) } : undefined;
  }

  private rankedPage(options: DrawingQuery, semantic = new Map<string, number>()) {
    validateDrawingQuery(options);
    const query = normalized(options.query?.trim() ?? '');
    const words = tokens(query);
    const candidates = this.all().filter(item =>
      (!item.deletedAt || options.includeDeleted)
      && (options.archived !== undefined ? item.archived === options.archived : options.includeArchived || !item.archived)
      && (options.favorite === undefined || item.favorite === options.favorite)
      && (options.reference === undefined || isReferenceAnchor(item) === options.reference)
      && (!options.needsDescription || !item.description.trim())
      && (!options.from || item.createdAt >= Date.parse(options.from))
      && (!options.to || item.createdAt <= Date.parse(options.to))
      && (!options.person || item.sources.some(source => source.person === options.person))
      && (!options.conversation || item.sources.some(source => source.conversation === options.conversation))
      && (!options.tags?.length || options.tags.every(tag => item.tags.some(saved => normalized(saved) === normalized(tag)))));
    const scored = candidates.map(item => {
      const fields = {
        title: item.title,
        description: item.description,
        tags: item.tags.join(' '),
        prompt: item.prompt,
        note: item.note,
        source: item.sources.map(source => `${source.name ?? ''} ${source.text ?? ''}`).join(' '),
      };
      const matches = Object.entries(fields).flatMap(([field, text]) => {
        const value = normalized(text);
        const hits = words.filter(word => value.includes(word)).length;
        return query && (value.includes(query) || hits)
          ? [{ field, score: (value.includes(query) ? 3 : hits / Math.max(1, words.length)) * (field === 'title' || field === 'tags' ? 2 : 1) }]
          : [];
      });
      return {
        item,
        matches: matches.map(match => match.field),
        lexical: matches.reduce((sum, match) => sum + match.score, 0),
        semantic: semantic.get(item.id) ?? 0,
        score: 0,
      };
    });
    const lexical = scored.filter(row => row.lexical > 0).sort((a, b) => b.lexical - a.lexical);
    const meanings = scored.filter(row => row.semantic > 0).sort((a, b) => b.semantic - a.semantic);
    for (const list of [lexical, meanings]) list.forEach((row, rank) => { row.score += 1 / (60 + rank); });
    const ranked = scored
      .filter(row => !query || row.score > 0)
      .sort((a, b) => b.score - a.score || b.item.createdAt - a.item.createdAt || a.item.id.localeCompare(b.item.id));
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 5;
    const page = ranked.slice(offset, offset + limit);
    const used = this.usages(page.map(({ item }) => item.id));
    return { page, used, total: ranked.length, nextOffset: offset + limit < ranked.length ? offset + limit : null };
  }

  search(options: DrawingQuery = {}, semantic = new Map<string, number>()) {
    const { page, used, total, nextOffset } = this.rankedPage(options, semantic);
    const items = page.map(({ item, matches, semantic: semanticScore }) => {
      const shared = used.get(item.id)!.filter(use => use.status === 'success');
      return {
        id: item.id,
        title: item.title,
        description: item.description.slice(0, 300),
        prompt: item.prompt.slice(0, 200),
        tags: item.tags,
        createdAt: item.createdAt,
        timeSource: item.timeSource,
        favorite: item.favorite,
        reference: isReferenceAnchor(item),
        archived: item.archived,
        deletedAt: item.deletedAt,
        available: this.available(item),
        needsDescription: !item.description.trim(),
        revision: item.revision,
        ...(item.size ? { size: item.size } : {}),
        ...(item.aspectRatio ? { aspectRatio: item.aspectRatio } : {}),
        width: item.width,
        height: item.height,
        bytes: item.bytes,
        matches: [...matches, ...(semanticScore ? ['meaning'] : [])],
        sources: item.sources.map(({ text: _text, ...source }) => source),
        lastUsed: shared[0],
        useCount: shared.length,
      };
    });
    return { items, total, nextOffset };
  }

  /** Read-only operator projection; keep the original catalog and all tombstones in place. */
  collection(query: AppResourceQuery) {
    const { page, used, total, nextOffset } = this.rankedPage({ ...query, includeArchived: true });
    const items = page.map(({ item }) => {
      const origins = item.sourceIds ?? item.sources.map(source => source.id);
      return {
        id: item.id, kind: 'drawing', title: item.title, description: item.description, createdAt: item.createdAt,
        ...(this.available(item) ? { preview: 'image' as const } : {}),
        origins: origins.slice(0, 20), originCount: origins.length,
        uses: used.get(item.id)!.slice(0, 20).map(use => ({ actionId: use.id, status: use.status, at: use.at })),
      };
    });
    return { items, total, nextOffset };
  }

  stats(): { total: number; bytes: number; archived: number; missing: number; needsDescription: number; references?: number } {
    const items = this.all().filter(item => !item.deletedAt);
    return {
      total: items.length,
      bytes: items.filter(item => this.available(item)).reduce((sum, item) => sum + item.bytes, 0),
      archived: items.filter(item => item.archived).length,
      references: items.filter(isReferenceAnchor).length,
      missing: items.filter(item => !this.available(item)).length,
      needsDescription: items.filter(item => !item.description.trim()).length,
    };
  }

  unindexed(model: string) {
    if (!this.exists()) return [];
    const indexed = new Map(
      this.#db.prepare('SELECT drawing_id, content FROM gallery_vectors WHERE model=?').all(model).map(row => [String(row.drawing_id), String(row.content)]),
    );
    return this.all().filter(item => !item.deletedAt && drawingText(item).trim() && indexed.get(item.id) !== drawingText(item));
  }

  saveVector(item: GalleryDrawing, model: string, vector: Float32Array) {
    const latest = this.get(item.id);
    if (!latest || latest.deletedAt || drawingForgotten(this.#db, item.id) || drawingText(latest) !== drawingText(item)) return;
    const normalizedVector = unit(vector);
    this.#db.prepare('INSERT INTO gallery_vectors VALUES (?,?,?,?) ON CONFLICT(drawing_id) DO UPDATE SET model=excluded.model,content=excluded.content,vector=excluded.vector')
      .run(item.id, model, drawingText(item), new Uint8Array(normalizedVector.buffer));
  }

  similar(model: string, query: Float32Array, threshold: number) {
    const scores = new Map<string, number>();
    if (!this.exists()) return scores;
    for (const row of this.#db.prepare('SELECT * FROM gallery_vectors WHERE model=?').all(model)) {
      const vector = new Float32Array(Uint8Array.from(row.vector as Uint8Array).buffer);
      const score = closestLine([unit(query)], [{ line: '', vector }]).similarity;
      if (score >= threshold) scores.set(String(row.drawing_id), score);
    }
    return scores;
  }
}

export { DrawingLibrary as GalleryStore };

/** Shared resolver for `drawing:<uuid>` references across `drawing` and `gallery` apps. */
export function resolveDrawingMedia(library: Pick<DrawingLibrary, 'media'>, value: string): ResolvedMedia | undefined {
  if (!drawingIdPattern.test(value)) return;
  const asset = library.media(value);
  if (!asset) throw new Error(`Image ${value} does not exist or has been removed.`);
  return asset;
}

/** Browser-safe relative preview URL for a saved `drawing:<uuid>` reference. */
export function galleryMediaPreviewUrl(value: string): string | undefined {
  return drawingIdPattern.test(value) ? `/api/gallery/${encodeURIComponent(value)}/image` : undefined;
}

/** Map a folded image label referencing a saved drawing back to `view_drawing`. */
export function galleryImageViewer(label: string): string | undefined {
  const match = /drawing:[0-9a-f-]{36}/.exec(label);
  return match ? `view_drawing with id ${match[0]}` : undefined;
}

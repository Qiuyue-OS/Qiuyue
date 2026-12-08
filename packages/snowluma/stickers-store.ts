import { DatabaseSync } from 'node:sqlite';
import { formatAppToolName, type Action, type AppHistory } from '../../src/app-sdk.js';

export interface StickerAccountRef {
  readonly instanceId: string;
  readonly accountId: string;
}

export interface StickerSearchItem {
  emoji_id: string;
  desc: string;
  similarity?: number;
}

export interface StickerSearchResult {
  items: StickerSearchItem[];
  total: number;
  retrieval: 'hybrid' | 'keywords' | 'recent';
  semanticUnavailable?: boolean;
}

/** Structural backing contract supporting either isolated `stickers.sqlite` + `ctx.history` or a test `Store`. */
export interface StickerStoreBackend {
  readonly db: DatabaseSync;
  readonly ownedDb?: boolean;
  actions(operations: readonly string[], options?: { order?: 'asc' | 'desc'; since?: number; until?: number; limit?: number }): Action[];
  subscribeActions(listener: (action: Action) => void): () => void;
  logError(stage: string, emojiId: string, message: string): void;
  transaction<T>(work: () => T): T;
}

interface LegacyStoreLike {
  readonly db: DatabaseSync;
  transaction<T>(work: () => T): T;
  queryActions(filter: { kinds?: readonly string[]; status?: Action['status']; since?: number; until?: number; limit?: number; order?: 'asc' | 'desc' }): Action[];
  subscribe(listener: (notice: { kind: string; action?: Action }) => void): () => void;
  log(kind: string, data: unknown): void;
}

function isLegacyStoreLike(value: StickerStoreBackend | LegacyStoreLike): value is LegacyStoreLike {
  return typeof (value as LegacyStoreLike).queryActions === 'function' && typeof (value as LegacyStoreLike).subscribe === 'function';
}

function runSqliteTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  }
}

/** Build an isolated per-instance vector cache backend backed by `stickers.sqlite` and read-only `ctx.history`. */
export function createIsolatedStickerBackend(
  dbPath: string,
  history: Pick<AppHistory, 'actions' | 'subscribeActions'>,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
): StickerStoreBackend {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  return {
    db,
    ownedDb: true,
    actions: (operations, options) =>
      history.actions({
        operations,
        status: 'success',
        ...(options?.order ? { order: options.order } : {}),
        ...(options?.since !== undefined ? { since: options.since } : {}),
        ...(options?.until !== undefined ? { until: options.until } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      }),
    subscribeActions: listener => history.subscribeActions(listener),
    logError: (stage, emojiId, message) => log('warn', `recall_error (${stage}, ${emojiId}): ${message}`),
    transaction: work => runSqliteTransaction(db, work),
  };
}

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function tokenizeSearchTerms(query: string): { term: string; weight: number }[] {
  const normalized = query.normalize('NFKC').toLowerCase().trim();
  if (!normalized) return [];
  const weights = new Map<string, number>();
  const add = (term: string, weight: number) => {
    if (!term) return;
    const prev = weights.get(term) ?? 0;
    if (weight > prev) weights.set(term, weight);
  };
  for (const part of wordSegmenter.segment(normalized)) {
    const seg = part.segment.trim();
    if (!seg || !part.isWordLike) continue;
    add(seg, seg.length >= 2 ? 2 : 1);
    if (/^[\p{Script=Han}]{3,}$/u.test(seg)) {
      const chars = [...seg];
      for (let i = 0; i < chars.length - 1; i++) {
        add(chars[i]! + chars[i + 1]!, 1);
      }
    }
  }
  if (!weights.size) add(normalized, 1);
  return [...weights.entries()].map(([term, weight]) => ({ term, weight }));
}

/** The collection is derived from actual QQ action receipts; derived vectors live in an isolated SQLite cache. */
export class StickerStore {
  private readonly backend: StickerStoreBackend;
  private closed = false;

  constructor(source: StickerStoreBackend | LegacyStoreLike, private readonly account: StickerAccountRef) {
    this.backend = isLegacyStoreLike(source)
      ? {
          db: source.db,
          ownedDb: false,
          actions: (operations, options) =>
            source.queryActions({
              kinds: operations.map(op => formatAppToolName(account.instanceId, op, true)),
              status: 'success',
              ...(options?.order ? { order: options.order } : {}),
              ...(options?.since !== undefined ? { since: options.since } : {}),
              ...(options?.until !== undefined ? { until: options.until } : {}),
              ...(options?.limit !== undefined ? { limit: options.limit } : {}),
            }),
          subscribeActions: listener =>
            source.subscribe(notice => {
              if (notice.kind === 'action' && notice.action) listener(notice.action);
            }),
          logError: (stage, emojiId, message) => source.log('recall_error', { stage, emojiId, message }),
          transaction: work => source.transaction(work),
        }
      : source;
    this.backend.db.exec(
      'CREATE TABLE IF NOT EXISTS sticker_vectors(account TEXT NOT NULL, emoji_id TEXT NOT NULL, chunk INTEGER NOT NULL, model TEXT NOT NULL, desc TEXT NOT NULL, line TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(account,emoji_id,chunk));',
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.backend.ownedDb) {
      try { this.backend.db.close(); } catch { /* ignore */ }
    }
  }

  subscribeActions(listener: (action: Action) => void): () => void {
    return this.backend.subscribeActions(listener);
  }

  logError(stage: string, emojiId: string, message: string): void {
    this.backend.logError(stage, emojiId, message);
  }

  private get accountKey() {
    return `qq:${this.account.accountId}`;
  }

  private kind(operation: string) {
    return formatAppToolName(this.account.instanceId, operation, true);
  }

  changed(action: Action): boolean {
    return action.status === 'success'
      && ['add_custom_face', 'modify_custom_face', 'delete_custom_face'].some(operation => action.kind === this.kind(operation));
  }

  private get db() {
    return this.backend.db;
  }

  dropOtherVectors(model: string): void {
    if (this.closed) return;
    this.db.prepare('DELETE FROM sticker_vectors WHERE account=? AND model!=?').run(this.accountKey, model);
  }

  /** Vectors of saved stickers' descriptions for one embedding model, each with the description it was made from. */
  stickerVectors(model: string): { emojiId: string; desc: string; line: string; vector: Float32Array }[] {
    if (this.closed) return [];
    return this.db
      .prepare('SELECT * FROM sticker_vectors WHERE account=? AND model=? ORDER BY emoji_id,chunk')
      .all(this.accountKey, model)
      .map(row => ({
        emojiId: String(row.emoji_id),
        desc: String(row.desc),
        line: String(row.line),
        vector: new Float32Array(Uint8Array.from(row.vector as Uint8Array).buffer),
      }));
  }

  /** Replace a sticker's vectors, unless it was deleted or described anew while they were made. */
  saveStickerVectors(emojiId: string, model: string, desc: string, lines: { line: string; vector: Float32Array }[]): boolean {
    if (this.closed) return false;
    return this.backend.transaction(() => {
      if (!this.stickerSaved(emojiId) || this.stickerNote(emojiId) !== desc) return false;
      this.db.prepare('DELETE FROM sticker_vectors WHERE account=? AND emoji_id=?').run(this.accountKey, emojiId);
      const insert = this.db.prepare('INSERT INTO sticker_vectors VALUES (?,?,?,?,?,?,?)');
      lines.forEach(({ line, vector }, chunk) =>
        insert.run(
          this.accountKey,
          emojiId,
          chunk,
          model,
          desc,
          line,
          new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
        ),
      );
      return true;
    });
  }

  /** Drop the vectors of stickers deleted since, or described anew. */
  keepStickerVectors(saved: Map<string, string>): void {
    if (this.closed) return;
    for (const row of this.db.prepare('SELECT DISTINCT emoji_id, desc FROM sticker_vectors WHERE account=?').all(this.accountKey)) {
      if (saved.get(String(row.emoji_id)) !== String(row.desc)) {
        this.db.prepare('DELETE FROM sticker_vectors WHERE account=? AND emoji_id=?').run(this.accountKey, String(row.emoji_id));
      }
    }
  }

  /** The description last given to a saved sticker. */
  stickerNote(emojiId: string): string | undefined {
    const actions = this.backend.actions(['modify_custom_face'], { order: 'desc' });
    for (const action of actions) {
      if (action.args?.emoji_id === emojiId) {
        const note = action.args.desc;
        return typeof note === 'string' && note ? note : undefined;
      }
    }
    return undefined;
  }

  /** Stickers saved through her own actions and not deleted since, each with the description last given to it. */
  savedStickers(): { emojiId: string; desc: string }[] {
    const addKind = this.kind('add_custom_face');
    const delKind = this.kind('delete_custom_face');
    const saved = new Map<string, string>();
    for (const action of this.backend.actions(['add_custom_face', 'modify_custom_face', 'delete_custom_face'], { order: 'asc' })) {
      const args = action.args ?? {};
      if (action.kind === addKind) {
        const emojiId = (action.result as { emoji_id?: unknown } | null)?.emoji_id;
        if (typeof emojiId === 'string' && emojiId) saved.set(emojiId, saved.get(emojiId) ?? '');
      } else if (typeof args.emoji_id === 'string' && saved.has(args.emoji_id)) {
        if (action.kind === delKind) saved.delete(args.emoji_id);
        else saved.set(args.emoji_id, typeof args.desc === 'string' ? args.desc : '');
      }
    }
    return [...saved].map(([emojiId, desc]) => ({ emojiId, desc }));
  }

  /** Whether a sticker was saved, apart from one save of it, and not deleted since. */
  stickerSaved(emojiId: string, except?: string): boolean {
    const addKind = this.kind('add_custom_face');
    const delKind = this.kind('delete_custom_face');
    let active = false;
    for (const action of this.backend.actions(['add_custom_face', 'delete_custom_face'], { order: 'asc' })) {
      if (action.kind === addKind) {
        if (action.id === except) continue;
        const resultId = (action.result as { emoji_id?: unknown } | null)?.emoji_id;
        if (resultId === emojiId) active = true;
      } else if (action.kind === delKind && action.args?.emoji_id === emojiId) {
        active = false;
      }
    }
    return active;
  }

  /** The saved sticker a received image already is (matched by MD5 filename or market emoji_id). */
  savedSticker(image: Record<string, unknown>): { emojiId: string; desc?: string } | undefined {
    const md5 = /^([0-9a-f]{32})\.\w+$/i.exec(String(image.file ?? ''))?.[1];
    const market = /^[0-9a-f]{32}$/i.test(String(image.emoji_id ?? '')) ? String(image.emoji_id) : undefined;
    if (!md5 && !market) return;
    const needle = md5 ? `_${md5.toUpperCase()}_` : market!;
    for (const action of this.backend.actions(['add_custom_face'], { order: 'desc' })) {
      const emojiId = (action.result as { emoji_id?: unknown } | null)?.emoji_id;
      if (typeof emojiId !== 'string' || !emojiId) continue;
      const matched = md5
        ? emojiId.toUpperCase().includes(needle)
        : typeof action.args?.file === 'string' && action.args.file.includes(needle);
      if (matched) {
        return this.stickerSaved(emojiId) ? { emojiId, desc: this.stickerNote(emojiId) } : undefined;
      }
    }
    return undefined;
  }

  /** Recent successful send_custom_face usage counts and latest timestamps within windowMs, for anti-repeat cooldown. */
  recentStickerUses(windowMs = 3_600_000, now = Date.now()): Map<string, { count: number; lastAt: number }> {
    const uses = new Map<string, { count: number; lastAt: number }>();
    const since = now - windowMs;
    for (const action of this.backend.actions(['send_custom_face'], { order: 'desc', since, until: now, limit: 200 })) {
      const rawId = action.args?.emoji_id;
      if (rawId == null) continue;
      const emojiId = String(rawId);
      if (!emojiId) continue;
      const at = action.createdAt;
      const prev = uses.get(emojiId);
      if (prev) {
        prev.count++;
        prev.lastAt = Math.max(prev.lastAt, at);
      } else {
        uses.set(emojiId, { count: 1, lastAt: at });
      }
    }
    return uses;
  }

  /** Search saved stickers by description keywords fused via RRF with optional semantic similarity scores. */
  searchStickers(query?: string, limit = 8, semantic: ReadonlyMap<string, number> = new Map()): { items: StickerSearchItem[]; total: number } {
    const saved = this.savedStickers();
    const normalizedQuery = (query ?? '').normalize('NFKC').toLowerCase().trim();
    if (!normalizedQuery) {
      const recent = [...saved].reverse();
      return {
        items: recent.slice(0, limit).map(({ emojiId, desc }) => ({ emoji_id: emojiId, desc })),
        total: recent.length,
      };
    }
    const tokens = tokenizeSearchTerms(normalizedQuery);
    const scored = saved.map(({ emojiId, desc }) => {
      const descNorm = desc.normalize('NFKC').toLowerCase();
      const idNorm = emojiId.toLowerCase();
      let lexical = 0;
      for (const { term, weight } of tokens) {
        if (descNorm.includes(term) || idNorm.includes(term)) lexical += weight;
      }
      if (lexical > 0 && normalizedQuery.length >= 2 && descNorm.includes(normalizedQuery)) lexical += 3;
      return { emojiId, desc, lexical, semantic: semantic.get(emojiId) ?? 0, rrf: 0 };
    });
    const lexicalRanked = scored.filter(item => item.lexical > 0).sort((a, b) => b.lexical - a.lexical);
    const semanticRanked = scored.filter(item => item.semantic > 0).sort((a, b) => b.semantic - a.semantic);
    for (const list of [semanticRanked, lexicalRanked]) {
      list.forEach((item, rank) => { item.rrf += 1 / (60 + rank); });
    }
    const ranked = scored
      .filter(item => item.rrf > 0)
      .sort((a, b) => b.rrf - a.rrf || b.semantic - a.semantic || b.lexical - a.lexical);
    return {
      items: ranked.slice(0, limit).map(({ emojiId, desc, semantic: sim }) => ({
        emoji_id: emojiId,
        desc,
        ...(sim > 0 ? { similarity: Math.round(sim * 1000) / 1000 } : {}),
      })),
      total: ranked.length,
    };
  }
}

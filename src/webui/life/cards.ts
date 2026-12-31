import type { DatabaseSync } from 'node:sqlite';
import { DrawingLibrary, galleryMediaPreviewUrl, parseDrawingEvent } from '../../apps/gallery/store.js';
import { dayStartMs, recordDay, recordParts } from '../../record-format.js';
import { readSetting } from '../../store/queries.js';
import { downtimeNote, weekMs } from '../../store/runtime-presence.js';
import { lastInteraction, type Target } from './history.js';
import { cardText, excerpt } from './share-text.js';
import { readingTitle } from '../app-activity.js';

interface Display { directory: string; identityName: string; timeZone: string }

export function welcomeState(now: number, timeZone: string, name: string, persona: string, privateValues: string[]) {
  const hour = Number(recordParts(now, timeZone).hour);
  const timeOfDay = hour < 5 || hour >= 22 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const first = cardText(persona, privateValues).split('\n').find(line => line && !line.startsWith('#') && line !== name && line !== '…');
  return { name: cardText(name, privateValues), now, timeZone, timeOfDay, tagline: first ? excerpt(first) : null };
}

// One cache per read transaction. Never carry a verdict across a forget.
function independentSources(db: DatabaseSync, library: DrawingLibrary) {
  const links = db.prepare(`SELECT source_id AS id FROM sources WHERE owner_id=?
    UNION ALL SELECT origin_id FROM event_derivations WHERE derived_id=?`);
  const memory = db.prepare(`SELECT 1 FROM memories WHERE id=? AND fictional=0 AND kind!='fiction'
    AND conversations_json='[]' AND (scope IS NULL OR scope='global')`);
  const pursuit = db.prepare('SELECT 1 FROM pursuits WHERE id=? AND fictional=0');
  const plan = db.prepare(`SELECT 1 FROM wakes WHERE id=? AND kind='life'
    AND coalesce(json_array_length(watch,'$.people'),0)=0 AND coalesce(json_array_length(watch,'$.conversations'),0)=0`);
  const eventFields = 'SELECT id,kind,source_key,conversation_ref,actor_ref,payload FROM events';
  const event = db.prepare(eventFields + ' WHERE id=?');
  const completions = db.prepare(eventFields + ' WHERE source_key IN (?,?,?)');

  function addLinks(id: string, parents: Set<string>) {
    for (const row of links.iterate(id, id)) parents.add(String(row.id));
  }

  // A gallery source carries an ID plus optional chat context. App events can
  // also store an array of IDs or typed references directly in their payload.
  function addSources(value: unknown, parents: Set<string>) {
    for (const source of Array.isArray(value) ? value : [value]) {
      if (typeof source === 'string') { parents.add(source); continue; }
      if (!source || typeof source !== 'object' || source.conversation || source.person || source.actor || source.fictional) return false;
      const ids = [source.id, source.eventId, source.memoryId, source.wakeId, source.drawingId, source.sourceId].filter(id => id !== undefined);
      if (!ids.length) return false;
      for (const id of ids) {
        if (typeof id !== 'string') return false;
        parents.add(id);
      }
    }
    return true;
  }

  function addEvent(row: Record<string, unknown>, parents: Set<string>, workId?: string) {
    if (row.conversation_ref || row.actor_ref || row.kind === 'message') return false;
    const kind = String(row.kind), payload = JSON.parse(String(row.payload));
    if ((payload.activity !== undefined || kind.endsWith(':reading')) && payload.lifeOnly !== true) return false;
    if (kind === 'wake') {
      if (payload.wakeKind !== 'life') return false;
      if (String(row.source_key).startsWith('w:')) parents.add(String(row.source_key));
    }
    const drawing = parseDrawingEvent({ kind, payload });
    if (workId && drawing?.drawingId !== workId) return false;
    if (drawing?.error !== undefined || drawing?.references?.length) return false;
    for (const data of [payload, payload.data]) {
      if (!data || typeof data !== 'object') continue;
      if (data.conversation || data.person || data.actor || data.messageRefs?.length || data.fictional) return false;
      for (const refs of [data.sources, data.triggerSources]) {
        if (refs !== undefined && !addSources(refs, parents)) return false;
      }
      for (const id of [data.wakeId, data.eventId, data.memoryId, data.sourceId]) {
        if (id !== undefined && !addSources(id, parents)) return false;
      }
      if (data.drawingId !== undefined && data.drawingId !== workId && !addSources(data.drawingId, parents)) return false;
    }
    addLinks(String(row.id), parents);
    return parents.size > 0 || kind === 'wake' || payload.lifeOnly === true;
  }

  function upstream(id: string) {
    const parents = new Set<string>();
    if (id.startsWith('e:')) {
      const row = event.get(id);
      return row && addEvent(row, parents) ? parents : undefined;
    }
    if (id.startsWith('drawing:')) {
      const work = library.get(id);
      if (!work || work.deletedAt || work.references?.length || !addSources(work.sources, parents)) return;
      if (work.sourceIds !== undefined && (!Array.isArray(work.sourceIds) || !addSources(work.sourceIds, parents))) return;
      // Legacy catalogs store only the first 20 triggers. Merge the full receipt
      // by its unique source key, without following the work back to itself.
      for (const row of completions.iterate(id, 'app:drawing:event:' + id, 'app:gallery:event:' + id)) {
        if (!addEvent(row, parents, id)) return;
      }
    } else if (id.startsWith('w:')) {
      if (!plan.get(id)) return;
    } else if (id.startsWith('m:')) {
      if (!memory.get(id)) return;
    } else if (id.startsWith('p:')) {
      if (!pursuit.get(id)) return;
    } else return;
    addLinks(id, parents);
    // The runtime creates the initial life plan without any earlier sources.
    return parents.size > 0 || id.startsWith('w:') ? parents : undefined;
  }

  const verified = new Map<string, boolean>();
  return (root: string) => {
    // Mark an open path ineligible until every branch has passed. A cycle
    // encounters its own false verdict. Long wake chains use no JS recursion.
    const stack = [{ id: root, finish: false }];
    while (stack.length) {
      const { id, finish } = stack.pop()!;
      if (finish) { verified.set(id, true); continue; }
      const known = verified.get(id);
      if (known === false) return false;
      if (known) continue;
      verified.set(id, false);
      const parents = upstream(id);
      if (!parents) return false;
      stack.push({ id, finish: true });
      for (const parent of parents) stack.push({ id: parent, finish: false });
    }
    return true;
  };
}

const currentMemory = "active=1 AND fictional=0 AND conversations_json='[]'";

type Highlight =
  | { kind: 'diary' | 'reflection'; id: string; at: number; title: string; excerpt: string }
  | { kind: 'reading'; id: string; at: number; title: string }
  | { kind: 'drawing'; id: string; at: number; title: string; url: string }
  | { kind: 'pursuit'; id: string; at: number; title: string; excerpt: string; status: 'active' | 'done' };

export type CardRequest =
  | { kind: 'away'; since?: number; target?: Target }
  | { kind: 'diary'; id: string }
  | { kind: 'week' };

export function savedAccountIds(db: DatabaseSync) {
  const accounts = readSetting<Record<string, { accountId: string }>>(db, 'platformAccounts', {});
  return Object.values(accounts).map(account => account.accountId).filter(Boolean);
}

export function readLifeCard(db: DatabaseSync | undefined, display: Display, request: CardRequest, privateValues: string[], now: number) {
  const { directory, identityName, timeZone } = display;
  const hidden = [...new Set([...privateValues, ...(db ? savedAccountIds(db) : [])])].sort((a, b) => b.length - a.length);
  const clean = (value: string) => cardText(value, hidden);
  const name = clean(identityName);
  const library = db && new DrawingLibrary(db, readSetting(db, 'galleryDirectory', directory));
  const independent = db && library && independentSources(db, library);
  const drawing = (id: string) => {
    const work = library?.get(id);
    const url = galleryMediaPreviewUrl(id);
    if (!work || !url || work.archived || !independent?.(id)
      || !library?.available(work) || !library.available(work, true)) return;
    return { kind: 'drawing' as const, id, title: excerpt(clean(work.title)), at: work.createdAt, url: url + '?thumbnail=only' };
  };
  if (request.kind === 'diary') {
    const note = db?.prepare(`SELECT title,content,created_at FROM memories
      WHERE id=? AND kind='note' AND created_at<=? AND ${currentMemory}`).get(request.id, now);
    if (!db || !note || !independent?.(request.id)) return;
    let drawingUrl: string | null = null;
    // Only a direct citation can illustrate this entry. Never guess by date.
    for (const row of db.prepare(`SELECT e.kind,e.payload FROM sources s JOIN events e ON e.id=s.source_id
      WHERE s.owner_id=? AND e.at<=? AND e.kind IN ('drawing','app:drawing:drawing','app:gallery:drawing')`).iterate(request.id, now)) {
      const info = parseDrawingEvent({ kind: String(row.kind), payload: JSON.parse(String(row.payload)) });
      if (!info || info.error !== undefined) continue;
      const image = drawing(info.drawingId);
      if (image && image.at <= now) { drawingUrl = image.url; break; }
    }
    return { kind: request.kind, name, date: recordDay(Number(note.created_at), timeZone),
      title: clean(String(note.title)), body: clean(String(note.content)), drawingUrl };
  }

  let since: number;
  if (request.kind === 'week') {
    let start = dayStartMs(now, timeZone);
    for (let i = 0; i < 6; i++) start = dayStartMs(start - 1, timeZone);
    since = start - 1;
  } else {
    const anchor = request.since ?? (db && request.target && lastInteraction(db, request.target, now)) ?? now;
    since = Math.max(now - weekMs, Math.min(anchor, now));
  }
  const items: Highlight[] = [];
  const themes = new Set<string>();
  const featuredDiaries: { date: string; title: string; excerpt: string }[] = [];
  const drawingUrls: string[] = [];
  let diaryCount = 0, drawingCount = 0;
  if (db && independent && now > since) {
    const week = request.kind === 'week';
    const kinds = week ? "kind='note'" : "(kind='note' OR (kind='understanding' AND importance>=7))";
    const notes = db.prepare(`SELECT id,created_at,kind,title,content FROM memories
      WHERE created_at>? AND created_at<=? AND ${kinds} AND ${currentMemory}
      ORDER BY created_at DESC,rowid DESC`).iterate(since, now);
    for (const row of notes) {
      if (!independent(String(row.id))) continue;
      if (week) {
        diaryCount++;
        if (featuredDiaries.length === 3) continue;
      }
      const at = Number(row.created_at);
      const fields = { title: excerpt(clean(String(row.title))), excerpt: excerpt(clean(String(row.content))) };
      if (week) featuredDiaries.push({ date: recordDay(at, timeZone), ...fields });
      else items.push({ kind: row.kind === 'note' ? 'diary' : 'reflection', id: String(row.id), at, ...fields });
      if (!week && items.length === 6) break;
    }
    const pursuits = db.prepare(`SELECT id,title,progress,status,updated_at FROM pursuits
      WHERE updated_at>? AND updated_at<=? AND fictional=0 AND status IN ('active','done')
      ORDER BY updated_at DESC,rowid DESC`).iterate(since, now);
    const beforePursuits = items.length;
    for (const row of pursuits) {
      if (!independent(String(row.id))) continue;
      const title = excerpt(clean(String(row.title)));
      if (week) {
        if (title && title !== '…') themes.add(title);
      } else items.push({ kind: 'pursuit', id: String(row.id), at: Number(row.updated_at), title,
        excerpt: excerpt(clean(String(row.progress))), status: row.status === 'done' ? 'done' : 'active' });
      if (themes.size === 5 || items.length - beforePursuits === 6) break;
    }
    if (!week) {
      // Keep only confirmed autonomous first pages, independently of App and tool names.
      const pages = db.prepare(`SELECT id,at,kind,payload FROM events
        WHERE status='processed' AND at>? AND at<=? AND kind GLOB 'app:*:*'
          AND source_key GLOB 'tool:*' AND source IS NULL AND conversation_ref IS NULL AND actor_ref IS NULL
          AND json_extract(payload,'$.lifeOnly')=1
          AND (json_extract(payload,'$.activity.kind')='reading' OR kind GLOB 'app:*:reading' OR kind GLOB 'app:*:read')
        ORDER BY at DESC,rowid DESC`).iterate(since, now);
      const beforePages = items.length;
      for (const row of pages) {
        const candidate = readingTitle(String(row.kind), JSON.parse(String(row.payload)));
        if (!candidate || !independent(String(row.id))) continue;
        const title = excerpt(clean(candidate));
        if (title && title !== '…') items.push({ kind: 'reading', id: String(row.id), at: Number(row.at), title });
        if (items.length - beforePages === 6) break;
      }
    }
    if (library?.exists()) {
      const drawings = db.prepare(`SELECT id FROM gallery_drawings WHERE json_extract(data,'$.createdAt')>?
        AND json_extract(data,'$.createdAt')<=? AND json_extract(data,'$.deletedAt') IS NULL
        ORDER BY json_extract(data,'$.createdAt') DESC,rowid DESC`).iterate(since, now);
      for (const row of drawings) {
        const image = drawing(String(row.id));
        if (!image) continue;
        drawingCount++;
        if (week) {
          if (drawingUrls.length < 3) drawingUrls.push(image.url);
        } else {
          items.push(image);
          if (drawingCount === 6) break;
        }
      }
    }
  }
  if (request.kind === 'week') return {
    kind: request.kind, name, startDate: recordDay(since + 1, timeZone), endDate: recordDay(now, timeZone),
    diaryCount, drawingCount, themes: [...themes], featuredDiaries, drawingUrls,
  };
  const highlights = items.sort((a, b) => b.at - a.at).slice(0, 6);
  return { since, now, awayMs: now - since, hasHighlights: highlights.length > 0, highlights,
    downtimeNote: downtimeNote(db, since, now, highlights[0]?.at) };
}

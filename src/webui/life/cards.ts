import type { DatabaseSync } from 'node:sqlite';
import { DrawingLibrary, galleryMediaPreviewUrl, parseDrawingEvent } from '../../apps/gallery/store.js';
import { dayStartMs, recordDay, recordParts } from '../../record-format.js';
import { readSetting } from '../../store/queries.js';
import { downtimeNote, weekMs } from '../../store/runtime-presence.js';
import { lastInteraction, type Target } from './history.js';
import { cardText, excerpt } from './share-text.js';

interface Display { directory: string; identityName: string; timeZone: string }

export function welcomeState(now: number, timeZone: string, name: string, persona: string, privateValues: string[]) {
  const hour = Number(recordParts(now, timeZone).hour);
  const timeOfDay = hour < 5 || hour >= 22 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const first = cardText(persona, privateValues).split('\n').find(line => line && !line.startsWith('#') && line !== name && line !== '…');
  return { name: cardText(name, privateValues), now, timeZone, timeOfDay, tagline: first ? excerpt(first) : null };
}

// An entry may cite a memory or a derived event instead of a message directly.
// Keep chat-derived work and its text out of both projections.
const independent = `NOT EXISTS (
  WITH RECURSIVE evidence(id) AS (
    SELECT source_id FROM sources WHERE owner_id=item.id
    UNION SELECT s.source_id FROM sources s JOIN evidence ON s.owner_id=evidence.id
    UNION SELECT d.origin_id FROM event_derivations d JOIN evidence ON d.derived_id=evidence.id
  )
  SELECT 1 FROM evidence
    LEFT JOIN events e ON e.id=evidence.id LEFT JOIN memories m ON m.id=evidence.id
    WHERE e.conversation_ref IS NOT NULL OR e.kind='message' OR json_array_length(e.payload,'$.messageRefs')>0
      OR m.conversations_json!='[]' OR m.fictional=1
      OR (e.id IS NULL AND m.id IS NULL)
)`;
const currentMemory = `active=1 AND fictional=0 AND conversations_json='[]' AND ${independent}`;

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
  const drawing = (id: string) => {
    const work = library?.get(id);
    const url = galleryMediaPreviewUrl(id);
    if (!work || !url || work.deletedAt || work.archived || work.references?.length
      || work.sources.some(source => source.conversation || source.person)
      || !library?.available(work) || !library.available(work, true)) return;
    return { kind: 'drawing' as const, id, title: excerpt(clean(work.title)), at: work.createdAt, url: url + '?thumbnail=only' };
  };
  if (request.kind === 'diary') {
    const note = db?.prepare(`SELECT title,content,created_at FROM memories item
      WHERE id=? AND kind='note' AND created_at<=? AND ${currentMemory}`).get(request.id, now);
    if (!db || !note) return;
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
  if (db && now > since) {
    const week = request.kind === 'week';
    const kinds = week ? "kind='note'" : "(kind='note' OR (kind='understanding' AND importance>=7))";
    const notes = db.prepare(`SELECT id,created_at,kind,title,content${week ? ',count(*) OVER() AS total' : ''} FROM memories item
      WHERE created_at>? AND created_at<=? AND ${kinds} AND ${currentMemory}
      ORDER BY created_at DESC,rowid DESC LIMIT ?`).iterate(since, now, week ? 3 : 6);
    for (const row of notes) {
      if (week) diaryCount = Number(row.total);
      const at = Number(row.created_at);
      const fields = { title: excerpt(clean(String(row.title))), excerpt: excerpt(clean(String(row.content))) };
      if (week) featuredDiaries.push({ date: recordDay(at, timeZone), ...fields });
      else items.push({ kind: row.kind === 'note' ? 'diary' : 'reflection', id: String(row.id), at, ...fields });
    }
    const pursuits = db.prepare(`SELECT id,title,progress,status,updated_at FROM pursuits item
      WHERE updated_at>? AND updated_at<=? AND fictional=0 AND status IN ('active','done') AND ${independent}
      ORDER BY updated_at DESC,rowid DESC LIMIT 6`).iterate(since, now);
    for (const row of pursuits) {
      const title = excerpt(clean(String(row.title)));
      if (week) {
        if (title && title !== '…' && themes.size < 5) themes.add(title);
      } else items.push({ kind: 'pursuit', id: String(row.id), at: Number(row.updated_at), title,
        excerpt: excerpt(clean(String(row.progress))), status: row.status === 'done' ? 'done' : 'active' });
    }
    if (!week) {
      // Only the first successful page of an autonomous Web Reader call.
      // Neither the URL, the article body nor the search query is a highlight.
      const pages = db.prepare(`SELECT id,at,json_extract(payload,'$.result.title') AS title FROM events item
        WHERE status='processed' AND at>? AND at<=? AND kind='app:web-reader:reading'
          AND source_key GLOB 'tool:*' AND conversation_ref IS NULL AND json_extract(payload,'$.lifeOnly')=1
          AND json_extract(payload,'$.result.offset')=0 AND json_extract(payload,'$.result.totalChars')>0
          AND json_type(payload,'$.result.title')='text' AND ${independent}
        ORDER BY at DESC,rowid DESC LIMIT 6`).iterate(since, now);
      for (const row of pages) {
        const title = excerpt(clean(String(row.title)));
        if (title && title !== '…') items.push({ kind: 'reading', id: String(row.id), at: Number(row.at), title });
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

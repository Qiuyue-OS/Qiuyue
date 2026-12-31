import type { DatabaseSync } from 'node:sqlite';
import { developmentKinds, type Action, type EnvironmentEvent, type Memory, type RestWatch } from '../domain.js';
import { parseConversationRef, parsePersonRef, requireConversationRef } from '../identity.js';
import { modelRequestTraceSql, nonEphemeralEventSql, parse, unaddressedGroupSql } from './schema.js';

type Row = Record<string, any>;

/** Trace rows written while a model call is about to start or under way, before the live view shows the thought as busy. */
const inFlightTrace = (kind: string) => kind === 'context_budget' || kind === 'model_request_started' || kind.startsWith('observation_');

export interface UsageGroup {
  billingMode?: 'subscription';
  owner: string; purpose: string; provider: string; model: string; api: string;
  calls: number; success: number; errors: number; aborted: number; unfinished: number; unknownUsage: number;
  measuredCalls: number; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number | null;
}

export function readSetting<T>(db: DatabaseSync, key: string): T | undefined;
export function readSetting<T>(db: DatabaseSync, key: string, fallback: T): T;
export function readSetting<T>(db: DatabaseSync, key: string, fallback?: T): T | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  if (!row) return fallback;
  return parse<T>(row.value);
}

export function readRestUntil(db: DatabaseSync, now: number): number | null {
  if (!readSetting(db, 'lifeEnabled', false)) return null;
  const wake = db.prepare("SELECT due_at FROM wakes WHERE rest=1 AND status='pending' AND due_at>? ORDER BY due_at LIMIT 1").get(now);
  return wake ? Number(wake.due_at) : null;
}

export function watchMatchedIds(db: DatabaseSync, now: number): Set<string> {
  const watchRows = db.prepare("SELECT watch FROM wakes WHERE rest=1 AND status='pending' AND due_at>? AND watch IS NOT NULL").all(now);
  if (!watchRows.length) return new Set();
  const people = new Set<string>();
  const conversations = new Set<string>();
  const keywords: string[] = [];
  for (const row of watchRows) {
    let watch: RestWatch;
    try { watch = parse<RestWatch>(row.watch); } catch { continue; }
    for (const person of watch.people ?? []) people.add(person);
    for (const chat of watch.conversations ?? []) conversations.add(chat);
    for (const keyword of watch.keywords ?? []) {
      const lower = keyword.toLowerCase();
      if (lower && !keywords.includes(lower)) keywords.push(lower);
    }
  }
  if (!people.size && !conversations.size && !keywords.length) return new Set();
  const candidates = db.prepare(`SELECT id, text, actor_ref, conversation_ref, ambient_flag, coalesce(json_extract(source,'$.own'),0) AS own FROM events WHERE status='pending' AND ${unaddressedGroupSql}`).all();
  const matched = new Set<string>();
  for (const row of candidates) {
    if (Number(row.own) === 1 || Number(row.ambient_flag) === 1) continue;
    const actor = row.actor_ref ? String(row.actor_ref) : '';
    const chat = row.conversation_ref ? String(row.conversation_ref) : '';
    const text = String(row.text ?? '').toLowerCase();
    if ((actor && people.has(actor)) || (chat && conversations.has(chat)) || (keywords.length && keywords.some(kw => text.includes(kw)))) {
      matched.add(String(row.id));
    }
  }
  return matched;
}

export function readEventRow(row: Row): EnvironmentEvent {
  return {
    id: row.id, key: row.source_key, kind: row.kind, at: row.at, text: row.text, payload: parse(row.payload),
    status: row.status, receivedAt: row.received_at ?? undefined, ...(row.source ? { source: parse(row.source) } : {}),
  };
}

export function readEvent(db: DatabaseSync, eventId: string): EnvironmentEvent | undefined {
  const row = db.prepare('SELECT * FROM events WHERE id=?').get(eventId);
  return row ? readEventRow(row) : undefined;
}

// Before ADR-0005's flag-only representation, a fictional episode had its own kind.
export function memoryClassification(row: Row): Pick<Memory, 'kind' | 'fictional'> {
  return row.kind === 'fiction'
    ? { kind: 'experience', fictional: true }
    : { kind: row.kind, fictional: Boolean(row.fictional) };
}

export function readStrength(row: Row) {
  return {
    ...(row.formed_at != null && { formedAt: Number(row.formed_at) }),
    ...(row.stability_days != null && { stabilityDays: Number(row.stability_days) }),
    ...(row.last_reinforced_at != null && { lastReinforcedAt: Number(row.last_reinforced_at) }),
    ...(row.strength_scale != null && { strengthScale: Number(row.strength_scale) }),
    ...(row.standing != null && { standing: Boolean(row.standing) }),
  };
}

export function readMemoryRow(db: DatabaseSync, row: Row): Memory {
  return {
    id: row.id, ...memoryClassification(row), title: row.title,
    ...(row.description ? { description: String(row.description) } : {}),
    content: row.content, importance: row.importance,
    subjects: parse(row.subjects), conversations: parse(row.conversations_json),
    sources: db.prepare('SELECT source_id FROM sources WHERE owner_id=?').all(row.id).map(item => String(item.source_id)),
    supersedes: row.supersedes ?? undefined, ...(row.scope ? { scope: row.scope } : {}),
    active: Boolean(row.active), createdAt: row.created_at,
    ...readStrength(row), ...(row.retired ? { retired: true } : {}),
  };
}

export function readMemory(db: DatabaseSync, memoryId: string): Memory | undefined {
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId);
  return row ? readMemoryRow(db, row) : undefined;
}

export function readActionRow(row: Row): Action {
  return {
    id: row.id, key: row.action_key, fingerprint: row.fingerprint, kind: row.kind, args: parse(row.args),
    sources: parse(row.source_ids), status: row.status, result: row.result ? parse(row.result) : null,
    createdAt: row.created_at, ...(row.conversation ? { conversation: row.conversation } : {}),
    ...(row.chat_action == null ? {} : { chatAction: row.chat_action === 1 }),
  };
}

export function readActions(db: DatabaseSync, limit = 20): Action[] {
  return db.prepare('SELECT * FROM actions ORDER BY created_at DESC LIMIT ?').all(limit).map(readActionRow);
}

export function readActionById(db: DatabaseSync, actionId: string): Action | undefined {
  const row = db.prepare('SELECT * FROM actions WHERE id=?').get(actionId);
  return row ? readActionRow(row) : undefined;
}

export function recordFilter(conversation: string): { target: string; events: string; actions: string } {
  requireConversationRef(conversation);
  return {
    target: conversation,
    events: `conversation_ref=? AND status NOT IN ('quarantined','dismissed') AND ${nonEphemeralEventSql} AND (kind='message' OR kind LIKE 'notice:%' OR kind LIKE 'request:%') AND coalesce(json_extract(source,'$.attention'),'')!='transport'`,
    actions: "status='success' AND conversation=?",
  };
}

export function readLatestSender(db: DatabaseSync, person: string): { card?: string; nickname?: string } | undefined {
  const row = db.prepare("SELECT json_extract(source,'$.actorName') AS name, json_extract(payload,'$.sender') AS sender FROM events WHERE actor_ref=? AND (json_extract(source,'$.actorName') IS NOT NULL OR json_extract(payload,'$.sender') IS NOT NULL) ORDER BY at DESC LIMIT 1").get(person);
  return row ? row.name ? { nickname: String(row.name) } : parse(row.sender) : undefined;
}

export function readLatestActorName(db: DatabaseSync, person: string): string | undefined {
  const sender = readLatestSender(db, person);
  return sender?.card || sender?.nickname || undefined;
}

/** Known human-readable name for a conversation, preferring normalized source.conversationName over legacy payload.group_name. */
export function readConversationName(db: DatabaseSync, conversation: string): string | undefined {
  const row = db.prepare("SELECT coalesce(json_extract(source,'$.conversationName'), json_extract(payload,'$.group_name')) AS name FROM events WHERE conversation_ref=? AND (json_extract(source,'$.conversationName') IS NOT NULL OR json_extract(payload,'$.group_name') IS NOT NULL) ORDER BY at DESC LIMIT 1").get(conversation);
  return row?.name ? String(row.name) : undefined;
}

export function readScopeName(db: DatabaseSync, scope: string): string | undefined {
  if (scope.startsWith('conversation:')) {
    const chat = scope.slice('conversation:'.length);
    if (!parseConversationRef(chat)) return;
    return readConversationName(db, chat);
  }
  if (scope.startsWith('person:')) {
    const person = scope.slice('person:'.length);
    if (!parsePersonRef(person)) return;
    return readLatestActorName(db, person);
  }
}

/** Active development memories with resolved human-readable scope names (ADR-0012). */
export function readDevelopmentMemories(db: DatabaseSync, kinds = developmentKinds): (Memory & { scopeName?: string })[] {
  return db.prepare(`SELECT * FROM memories WHERE active=1 AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY kind, scope, created_at DESC`).all(...kinds).map(row => {
    const memory = readMemoryRow(db, row);
    return { ...memory, ...(memory.scope ? { scopeName: readScopeName(db, memory.scope) } : {}) };
  });
}

/** A memory with the versions it replaced and the records it rests on. */
export function readMemoryDetail(db: DatabaseSync, memoryId: string) {
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId);
  if (!row) return undefined;
  const memory = readMemoryRow(db, row);
  const versions: Memory[] = [];
  for (let previous = memory.supersedes; previous && versions.length < 50;) {
    const older = db.prepare('SELECT * FROM memories WHERE id=?').get(previous);
    if (!older) break;
    const version = readMemoryRow(db, older);
    versions.push(version);
    previous = version.supersedes;
  }
  const sources = memory.sources.map(id => {
    const event = db.prepare('SELECT id, kind, at, text FROM events WHERE id=?').get(id);
    if (event) return { id, kind: String(event.kind), at: Number(event.at), text: String(event.text).slice(0, 600) };
    const source = db.prepare('SELECT id, kind, fictional, title, created_at FROM memories WHERE id=?').get(id);
    return source ? { id, ...memoryClassification(source), at: Number(source.created_at), text: String(source.title) } : { id, kind: 'missing', at: 0, text: '' };
  });
  return { memory, versions, sources, ...(memory.scope ? { scopeName: readScopeName(db, memory.scope) } : {}) };
}

export function readMemoryCounts(db: DatabaseSync): Record<string, number> {
  return Object.fromEntries(db.prepare("SELECT CASE kind WHEN 'fiction' THEN 'experience' ELSE kind END AS kind, count(*) AS n FROM memories WHERE active=1 GROUP BY 1").all().map(row => [String(row.kind), Number(row.n)]));
}

/** The working context the next start would continue, if its identity and the current management generation still match. */
export function readWorkingContextMeta(db: DatabaseSync): { identity: string; generation: number; current: boolean; updatedAt: number } | undefined {
  const row = db.prepare('SELECT identity, generation, updated_at FROM working_context WHERE id=1').get();
  if (!row) return undefined;
  return { identity: String(row.identity), generation: Number(row.generation), current: Number(row.generation) === readSetting(db, 'generation'), updatedAt: Number(row.updated_at) };
}

/** What a restart now would cut short: a review under way, or a model call the live view may not show yet. */
export function readDaemonActivity(db: DatabaseSync, now: number, isAlive: (pid: number) => boolean) {
  const review = db.prepare("SELECT kind, at FROM trace WHERE kind IN ('review_started','review_finished','review_stopped') ORDER BY id DESC LIMIT 1").get();
  const last = db.prepare('SELECT kind, at FROM trace ORDER BY id DESC LIMIT 1').get();
  // A daemon that died in the middle of a review left it open in the trace; with no daemon alive, no review is under way.
  const daemon = readSetting<{ pid: number }>(db, 'daemon');
  return {
    reviewing: review?.kind === 'review_started' && daemon && isAlive(daemon.pid) ? Number(review.at) : undefined,
    lastTrace: last ? { kind: String(last.kind), at: Number(last.at) } : undefined,
    callStarting: Boolean(last && inFlightTrace(String(last.kind)) && now - Number(last.at) < 20_000),
  };
}

/** ORDER BY id makes SQLite scan the entire trace. Read the time range first, then restore
 * insertion order so a clock adjustment cannot change which request update wins. */
export function readModelRequestTraces(db: DatabaseSync, since: number) {
  return db.prepare(`SELECT id, at, kind, data FROM trace WHERE at>=? AND ${modelRequestTraceSql}`).all(since)
    .sort((a, b) => Number(a.id) - Number(b.id));
}

export function readTraceRows(db: DatabaseSync, limit: number) {
  return db.prepare('SELECT id, at, kind, data FROM trace ORDER BY id DESC LIMIT ?').all(limit).map(row => ({
    id: Number(row.id), at: Number(row.at), kind: String(row.kind), data: String(row.data).slice(0, 2000),
  }));
}

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { digest, eventRef } from '@qiuyue-os/app-sdk';
import { developmentKinds, type Action, type EnvironmentEvent, type Memory, type MemoryKind, type RestWatch } from '../domain.js';
import { parseConversationRef, parsePersonRef } from '../identity.js';

export { digest, eventRef };

export const REVIEW_LOOKBACK_MS = 7 * 86_400_000;
export const REVIEW_BACKLOG_CAP = 500;
export const REST_IDLE_MS = 5 * 60_000;
const MAX_WATCH_ITEMS = 10;
const MAX_WATCH_KEYWORD_CHARS = 60;

export const json = (value: unknown) => JSON.stringify(value);
export const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
/** Match JSON Schema's character counts, including for supplementary Unicode characters. */
export const characters = (value: string): number => [...value].length;
export const makeId = (prefix: string) => `${prefix}:${randomUUID()}`;

/** A memory and the memories resting on it, through memories alone: what merely had it in view when a plan was set does not rest on it. */
export const restingOnSql = "dependent(id) AS (SELECT ? UNION SELECT owner_id FROM sources JOIN dependent ON source_id=dependent.id WHERE owner_id LIKE 'm:%')";
/** A follow-up qualifies by local arrival, even if group debounce crosses the idle deadline.
 * Compare insertion order to the waking event so older chat, including same-millisecond
 * arrivals, cannot become a fresh observation. Recovered history still waits as a record. */
export const restFollowUpSql = `EXISTS (
  SELECT 1 FROM rest_attention a JOIN events opener ON opener.id=a.event_id
  WHERE a.conversation=events.conversation_ref AND events.rowid>opener.rowid
    AND events.received_at<a.expires_at AND coalesce(json_extract(events.source,'$.recovered'),0)=0
)`;
export const unaddressedGroupSql = `(kind='message' OR kind LIKE 'notice:%')
  AND coalesce(json_extract(source,'$.conversationType'),'') IN ('group','channel','thread') AND addressed=0`;
export const restHoldsSql = `${unaddressedGroupSql} AND NOT ${restFollowUpSql}`;
/** Backward-compatible transport check: prefer canonical source.attention='transport', while still matching historical heartbeat rows. */
export const transportEventSql = "(coalesce(json_extract(source,'$.attention'),'')='transport' OR kind='meta_event:heartbeat' OR kind LIKE 'meta_event:heartbeat:%')";
/** Backward-compatible ephemeral check: prefer canonical source.ephemeral=true, while still matching historical typing rows. */
export const nonEphemeralEventSql = "coalesce(json_extract(source,'$.ephemeral'),0)=0 AND kind!='notice:notify:input_status'";
/** Keep the usage query and its partial index on exactly the same trace kinds. */
export const modelRequestTraceSql = "kind IN ('model_request_started','model_request_finished')";
export const personLinkTraceSql = "kind IN ('person_linked','person_unlinked')";
/** Use the same rest exceptions for timing and claiming. */
export const claimableSql = `status='pending' AND (?=1 OR coalesce(json_extract(payload,'$.wakeKind'),'')!='life')
  AND (?=0 OR NOT (${restHoldsSql}) OR id IN (SELECT value FROM json_each(?)))`;
/** Memories Stage-1 two-stage retrieval may consider: active non-habit/practice entries, including impressions not currently supplied whole. */
export const rerankCandidateSql = "active=1 AND kind NOT IN ('habit','practice')";
/** Memories spontaneous recall may bring up: current ones, apart from development, which is supplied by scope (ADR-0012). */
export const recallableSql = `active=1 AND kind NOT IN (${developmentKinds.map(kind => `'${kind}'`).join(',')})`;
/** Internal scheduling events cannot supply external evidence. */
export const programEvents = new Set(['wake', 'memory_maintenance', 'memory_revision', 'perception_gap', 'rest_backlog', 'recovery_backlog']);

/** The items of content written as one numbered or bulleted list under at most one heading line; undefined when it is anything else. */
export function listItems(content: string): string[] | undefined {
  const lines = content.split(/\r?\n|\\n/).map(line => line.trim()).filter(Boolean);
  const marker = /^(?:\d+\s*[.、)）:：]|[-*•·])\s*/;
  const body = marker.test(lines[0] ?? '') ? lines : lines.slice(1);
  if (body.length < 2 || !body.every(line => marker.test(line))) return;
  const items = body.map(line => line.replace(marker, '').trim());
  return items.every(Boolean) ? items : undefined;
}

/** A handle for what was written without a title, such as an entry split from a list: its opening clause, or its start where that is too short to look for it by. */
export function entryTitle(item: string): string {
  const opening = (item.split(/[，。；：,;:!?！？（(「]/, 1)[0] ?? '').trim();
  const title = [...([...opening].length >= 4 ? opening : item.trim())];
  return title.length > 30 ? `${title.slice(0, 30).join('')}…` : title.join('');
}

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]))
      : value;
export const actionFingerprint = (kind: string, args: Record<string, unknown>) => digest({ kind, args: canonical(args) });

/** Validate and normalize optional conditional wake watch rules for a rest wake (ADR-0016). */
export function normalizeRestWatch(watch: RestWatch | undefined): RestWatch | undefined {
  if (watch === undefined) return undefined;
  if (!watch || typeof watch !== 'object' || Array.isArray(watch)) throw new Error('watch must be an object with optional people, conversations, or keywords arrays.');
  for (const key of Object.keys(watch)) {
    if (!['people', 'conversations', 'keywords'].includes(key)) throw new Error(`Unknown watch field: ${key}.`);
  }
  const normalized: RestWatch = {};
  if (watch.people !== undefined) {
    if (!Array.isArray(watch.people) || watch.people.length > MAX_WATCH_ITEMS) throw new Error(`watch.people must be an array of at most ${MAX_WATCH_ITEMS} canonical person references.`);
    const people: string[] = [];
    for (const raw of watch.people) {
      if (typeof raw !== 'string' || raw.length > 256 || !parsePersonRef(raw.trim())) throw new Error(`Invalid watch.people entry "${String(raw)}": use a canonical person reference such as qq:user:12345.`);
      const trimmed = raw.trim();
      if (!people.includes(trimmed)) people.push(trimmed);
    }
    if (people.length) normalized.people = people;
  }
  if (watch.conversations !== undefined) {
    if (!Array.isArray(watch.conversations) || watch.conversations.length > MAX_WATCH_ITEMS) throw new Error(`watch.conversations must be an array of at most ${MAX_WATCH_ITEMS} canonical conversation references.`);
    const conversations: string[] = [];
    for (const raw of watch.conversations) {
      if (typeof raw !== 'string' || raw.length > 512 || !parseConversationRef(raw.trim())) throw new Error(`Invalid watch.conversations entry "${String(raw)}": use a canonical conversation reference such as qq:900:group:100.`);
      const trimmed = raw.trim();
      if (!conversations.includes(trimmed)) conversations.push(trimmed);
    }
    if (conversations.length) normalized.conversations = conversations;
  }
  if (watch.keywords !== undefined) {
    if (!Array.isArray(watch.keywords) || watch.keywords.length > MAX_WATCH_ITEMS) throw new Error(`watch.keywords must be an array of at most ${MAX_WATCH_ITEMS} non-empty keywords.`);
    const keywords: string[] = [];
    const seen = new Set<string>();
    for (const raw of watch.keywords) {
      if (typeof raw !== 'string' || !raw.trim() || characters(raw.trim()) > MAX_WATCH_KEYWORD_CHARS) throw new Error(`Each watch.keywords entry must be a non-empty string of at most ${MAX_WATCH_KEYWORD_CHARS} characters.`);
      const trimmed = raw.trim();
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) { seen.add(lower); keywords.push(trimmed); }
    }
    if (keywords.length) normalized.keywords = keywords;
  }
  if (!normalized.people?.length && !normalized.conversations?.length && !normalized.keywords?.length) {
    throw new Error('watch must specify at least one person, conversation, or keyword.');
  }
  return normalized;
}

/** What a revision reaches; see Store.revisionReach. */
export interface RevisionReach { activityEvidence?: { version: string; sourceIds: string[] }; withdrawn: { id: string; kind: string; title: string }[]; cites: { id: string; kind: string; title: string }[] }
/** What bounds the digital life's own writes: one entry of development, the entries of one kind in a scope, or about a person, together, and one experience. */
export interface DevelopmentLimits { entryChars: number; scopeChars: number; experienceChars?: number }
/** A memory to go back over, with the stretch of each chat its events come from. */
export interface Revisit { memory: Memory; spans: { conversation: string; from: number; to: number; events: number }[] }
// Older calls can still say 'fiction'. Only the canonical kind and flag are written.
export interface MemoryInput { kind: MemoryKind | 'fiction'; title: string; description?: string; content: string; importance: number; subjects?: string[]; sources: string[]; supersedes?: string; scope?: string; fictional?: boolean; standing?: boolean }
/** Local receive times of claimable events: earliest waking, latest of any kind, earliest ambient, and optional earliest urgent (non-unaddressed-group) waking event. */
export interface PendingTiming { first?: number; last?: number; ambient?: number; urgentFirst?: number }
export type StoreNotice =
  | { kind: 'environment'; event: EnvironmentEvent }
  | { kind: 'action'; action: Action }
  | { kind: 'trace'; at: number; id: number; name: string; data: unknown }
  | { kind: 'state' };

export function initStoreSchema(db: DatabaseSync, lifeEnabled: boolean) {
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    if (version !== 2 && (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name='events'").get())) {
      throw new Error('Database identity format needs migration. Stop the daemon and run identities migrate --config <path>.');
    }
    // Publish the schema, settings and identity version together. A reader
    // must never see a newly created events table with a legacy version.
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    createSchema(db, lifeEnabled);
    db.exec('PRAGMA user_version=2; COMMIT');
  } catch (error) {
    // Closing the failed Store connection also rolls back any unfinished DDL.
    db.close();
    throw error;
  }
}

function createSchema(db: DatabaseSync, lifeEnabled: boolean) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, source_key TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', batch_id TEXT, received_at INTEGER, addressed INTEGER NOT NULL DEFAULT 0, source TEXT, conversation_ref TEXT, actor_ref TEXT, ambient_flag INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS events_pending ON events(status, at);
    CREATE TABLE IF NOT EXISTS rest_attention(
      conversation TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
    );
    -- Released steering and failed observations have not been perceived. A retry can open the chat again.
    CREATE TRIGGER IF NOT EXISTS release_rest_attention AFTER UPDATE OF status ON events
      WHEN old.status='processing' AND new.status IN ('pending','quarantined')
      BEGIN DELETE FROM rest_attention WHERE event_id=old.id; END;
    CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, importance INTEGER NOT NULL, subjects TEXT NOT NULL, conversations_json TEXT NOT NULL, fictional INTEGER NOT NULL, supersedes TEXT, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, scope TEXT, description TEXT);
    CREATE TABLE IF NOT EXISTS sources(owner_id TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY(owner_id,source_id));
    CREATE INDEX IF NOT EXISTS source_dependents ON sources(source_id);
    CREATE TABLE IF NOT EXISTS app_resources(
      id TEXT PRIMARY KEY, app TEXT NOT NULL, instance TEXT NOT NULL, kind TEXT NOT NULL, started_at INTEGER NOT NULL,
      origins TEXT NOT NULL, state TEXT, event_id TEXT UNIQUE, media BLOB, mime TEXT, filename TEXT
    );
    CREATE INDEX IF NOT EXISTS app_resource_jobs ON app_resources(instance,app) WHERE event_id IS NULL;
    CREATE INDEX IF NOT EXISTS app_resource_kind ON app_resources(instance,app,kind) WHERE event_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS app_resource_works(
      id TEXT PRIMARY KEY REFERENCES app_resources(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, title TEXT NOT NULL, description TEXT, preview TEXT CHECK (preview IN ('audio','image'))
    );
    CREATE TABLE IF NOT EXISTS event_derivations(derived_id TEXT NOT NULL, origin_id TEXT NOT NULL, PRIMARY KEY(derived_id,origin_id));
    CREATE INDEX IF NOT EXISTS event_derivations_origin ON event_derivations(origin_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, title, content, tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(id,title,content) VALUES(new.id,new.title,new.content); END;
    CREATE TRIGGER IF NOT EXISTS memory_delete AFTER DELETE ON memories BEGIN DELETE FROM memories_fts WHERE id=old.id; END;
    CREATE TABLE IF NOT EXISTS memory_vectors(memory_id TEXT NOT NULL, chunk INTEGER NOT NULL, model TEXT NOT NULL, line TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(memory_id,chunk));
    CREATE TRIGGER IF NOT EXISTS memory_vectors_delete AFTER DELETE ON memories BEGIN DELETE FROM memory_vectors WHERE memory_id=old.id; END;
    CREATE TABLE IF NOT EXISTS memory_recalls(memory_id TEXT PRIMARY KEY, spontaneous INTEGER NOT NULL DEFAULT 0, deliberate INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_changes(
      id INTEGER PRIMARY KEY, memory_id TEXT NOT NULL, at INTEGER NOT NULL, operation TEXT NOT NULL,
      stability_days REAL, last_reinforced_at INTEGER, strength_scale REAL, active INTEGER NOT NULL, retired INTEGER
    );
    CREATE INDEX IF NOT EXISTS memory_changes_by_memory ON memory_changes(memory_id,at);
    CREATE TABLE IF NOT EXISTS memory_confirmations(memory_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(memory_id,event_id));
    CREATE TRIGGER IF NOT EXISTS memory_recalls_delete AFTER DELETE ON memories BEGIN DELETE FROM memory_recalls WHERE memory_id=old.id; END;
    CREATE TABLE IF NOT EXISTS memory_revisits(memory_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS memory_revisits_delete AFTER DELETE ON memories BEGIN DELETE FROM memory_revisits WHERE memory_id=old.id; END;
    CREATE TABLE IF NOT EXISTS person_links(person_a TEXT NOT NULL, person_b TEXT NOT NULL, created_at INTEGER NOT NULL, provenance TEXT, PRIMARY KEY(person_a,person_b), CHECK(person_a < person_b));
    CREATE INDEX IF NOT EXISTS person_links_b ON person_links(person_b);
    CREATE TABLE IF NOT EXISTS tombstones(source_key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS wakes(id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, due_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', rest INTEGER NOT NULL DEFAULT 0, watch TEXT);
    CREATE TABLE IF NOT EXISTS pursuits(id TEXT PRIMARY KEY, title TEXT NOT NULL, progress TEXT NOT NULL, fictional INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active', started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, action_key TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, args TEXT NOT NULL, source_ids TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, conversation TEXT, chat_action INTEGER, media_refs TEXT);
    CREATE INDEX IF NOT EXISTS action_fingerprint ON actions(fingerprint,status);
    CREATE TABLE IF NOT EXISTS action_presentations(action_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS remove_action_presentation AFTER DELETE ON actions BEGIN
      DELETE FROM action_presentations WHERE action_id=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS invalidate_action_presentation AFTER UPDATE OF args,result ON actions
    WHEN old.args IS NOT new.args OR json_extract(new.result,'$.redacted')=1
      OR (old.result IS NOT NULL AND old.result IS NOT new.result AND old.status=new.status)
    BEGIN DELETE FROM action_presentations WHERE action_id=old.id; END;
    CREATE TABLE IF NOT EXISTS action_messages(action_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sent_message_ids(action_id TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(action_id,message_id));
    CREATE INDEX IF NOT EXISTS sent_by_id ON sent_message_ids(message_id,action_id);
    CREATE TRIGGER IF NOT EXISTS remove_action_messages AFTER DELETE ON actions BEGIN
      DELETE FROM action_messages WHERE action_id=old.id;
      DELETE FROM sent_message_ids WHERE action_id=old.id;
    END;
    CREATE TABLE IF NOT EXISTS action_triggers(action_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(action_id,event_id));
    CREATE TABLE IF NOT EXISTS action_resolutions(
      id TEXT PRIMARY KEY, action_id TEXT NOT NULL, before_status TEXT NOT NULL, after_status TEXT NOT NULL,
      reason_code TEXT NOT NULL, evidence TEXT NOT NULL, operator TEXT NOT NULL, resolved_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS action_resolutions_action ON action_resolutions(action_id,resolved_at);
    CREATE INDEX IF NOT EXISTS action_resolved_message ON actions(json_extract(result,'$.originalResult.message_id'))
      WHERE status='success' AND json_extract(result,'$.originalResult.message_id') IS NOT NULL;
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, at INTEGER NOT NULL, run_id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS calls_time ON calls(at);
    CREATE INDEX IF NOT EXISTS actions_time ON actions(created_at);
    CREATE TABLE IF NOT EXISTS trace(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_records(id TEXT PRIMARY KEY, at INTEGER NOT NULL, message TEXT NOT NULL, source_ids TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS working_context(id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, generation INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
    -- Both the daemon and the read-only WebUI inspect these subsets during a health check.
    CREATE INDEX IF NOT EXISTS actions_unknown ON actions(created_at) WHERE status='unknown';
    CREATE INDEX IF NOT EXISTS memories_active ON memories(active);
    CREATE INDEX IF NOT EXISTS memory_vectors_model ON memory_vectors(model,memory_id,chunk);
    CREATE INDEX IF NOT EXISTS trace_recall_errors ON trace(id,at,data) WHERE kind='recall_error';
    -- Keep the small model usage records together, apart from unrelated trace payloads.
    CREATE INDEX IF NOT EXISTS trace_model_requests ON trace(at,kind,data) WHERE ${modelRequestTraceSql};
    CREATE INDEX IF NOT EXISTS trace_person_links ON trace(id) WHERE ${personLinkTraceSql};
  `);
  // Additive columns on existing v2 databases. A null chat_action retains legacy receipt-based classification.
  const eventCols = db.prepare("PRAGMA table_info('events')").all();
  if (!eventCols.some(col => col.name === 'failure_attempts')) db.exec('ALTER TABLE events ADD COLUMN failure_attempts INTEGER NOT NULL DEFAULT 0');
  if (!eventCols.some(col => col.name === 'failure_category')) db.exec('ALTER TABLE events ADD COLUMN failure_category TEXT');
  if (!eventCols.some(col => col.name === 'quarantined_at')) db.exec('ALTER TABLE events ADD COLUMN quarantined_at INTEGER');
  const actionCols = db.prepare("PRAGMA table_info('actions')").all();
  if (!actionCols.some(col => col.name === 'media_refs')) db.exec('ALTER TABLE actions ADD COLUMN media_refs TEXT');
  if (!actionCols.some(col => col.name === 'chat_action')) db.exec('ALTER TABLE actions ADD COLUMN chat_action INTEGER');
  // Keep private display targets out of event sources, model history and the action ledger payload.
  if (!eventCols.some(col => col.name === 'chat_content')) db.exec('ALTER TABLE events ADD COLUMN chat_content TEXT');
  if (!actionCols.some(col => col.name === 'chat_content')) db.exec('ALTER TABLE actions ADD COLUMN chat_content TEXT');
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS invalidate_event_content AFTER UPDATE OF payload,text ON events
    WHEN new.chat_content IS NOT NULL AND (old.payload IS NOT new.payload OR old.text IS NOT new.text)
    BEGIN UPDATE events SET chat_content=NULL WHERE id=new.id; END;
    CREATE TRIGGER IF NOT EXISTS invalidate_action_content AFTER UPDATE OF args,result ON actions
    WHEN new.chat_content IS NOT NULL AND (old.args IS NOT new.args OR json_extract(new.result,'$.redacted')=1)
    BEGIN UPDATE actions SET chat_content=NULL WHERE id=new.id; END;
  `);
  const wakeCols = db.prepare("PRAGMA table_info('wakes')").all() as { name: string }[];
  if (!wakeCols.some(col => col.name === 'watch')) db.exec('ALTER TABLE wakes ADD COLUMN watch TEXT');
  const memoryCols = db.prepare("PRAGMA table_info('memories')").all() as { name: string }[];
  if (!memoryCols.some(col => col.name === 'description')) db.exec('ALTER TABLE memories ADD COLUMN description TEXT');
  // NULL uses the original creation time and importance, even in databases with many old recall hits.
  for (const [name, type] of Object.entries({
    formed_at: 'INTEGER', stability_days: 'REAL', last_reinforced_at: 'INTEGER', strength_scale: 'REAL', standing: 'INTEGER', retired: 'INTEGER',
  })) {
    if (memoryCols.some(col => col.name === name)) continue;
    db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${type}`);
    if (name === 'retired') {
      // Only a recorded retirement can distinguish pre-upgrade retirements from withdrawn judgments.
      // A later correction to supporting evidence could also have invalidated an already retired entry.
      db.exec(`WITH RECURSIVE
        retirements(id, at) AS (
          SELECT json_extract(data,'$.id'), max(at) FROM trace WHERE kind='memory_retired' AND json_valid(data) GROUP BY 1
        ), evidence(root, source) AS (
          SELECT id,id FROM retirements UNION
          SELECT root,source_id FROM evidence JOIN sources ON owner_id=source WHERE source_id GLOB 'm:*'
        ), invalidated(id) AS (
          SELECT root FROM evidence JOIN retirements r ON root=r.id JOIN memories m ON m.supersedes=source
          WHERE root=source OR m.created_at>=r.at
        )
        INSERT INTO memory_changes(memory_id,at,operation,active,retired)
          SELECT m.id,r.at,'retire',0,1 FROM retirements r JOIN memories m ON m.id=r.id
          WHERE m.active=0 AND m.id NOT IN (SELECT id FROM invalidated);
        UPDATE memories SET retired=1 WHERE id IN (SELECT memory_id FROM memory_changes WHERE operation='retire');`);
    }
  }
  const linkCols = db.prepare("PRAGMA table_info('person_links')").all();
  if (!linkCols.some(col => col.name === 'provenance')) db.exec('ALTER TABLE person_links ADD COLUMN provenance TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS event_conversation ON events(conversation_ref,at); CREATE INDEX IF NOT EXISTS event_actor ON events(actor_ref,at); CREATE INDEX IF NOT EXISTS action_conversation ON actions(conversation,created_at)');
  // sentMessage runs for every quoted message and lifeWakesSince once a minute while idle; without these each scanned its whole table.
  db.exec("CREATE INDEX IF NOT EXISTS action_message ON actions(json_extract(result,'$.message_id')) WHERE status='success'; CREATE INDEX IF NOT EXISTS event_wakes ON events(at) WHERE kind='wake'; CREATE INDEX IF NOT EXISTS trace_time ON trace(at)");
  for (const [key, value] of Object.entries({ paused: false, lifeEnabled, generation: 0, activity: '', reflectionWatermark: 0, processedTotal: 0, reviewMarks: {}, restingSince: null })) {
    db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?)').run(key, json(value));
  }
}

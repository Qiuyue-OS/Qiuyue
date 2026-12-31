import type { MessageDispatch } from './store/messages.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HEALTHY, type AttentionHealth, type FailureCategory } from './attention-health.js';
import { ui } from './ui-language.js';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { validateSource, type PlatformIdentity } from './identity.js';
import { conversationPolicyMode, isHeartbeat, isIgnoredActor, type Action, type EnvironmentEvent, type LifeSettings, type Memory, type MemoryKind, type PoliciesConfig, type Pursuit, type RestWatch, type Wake } from './domain.js';
import { DEFAULT_TIME_ZONE, recordTime } from './record-format.js';
import { RUNTIME_FRAMES } from './prompts/runtime-frames.js';
import { setPrivateMode } from './platform-io.js';
import { contextRecordId, extractPendingImages, isNativeSummary, persistableMessage, rehydrateContext, type ContextCheckpoint, type StoredContext } from './context.js';
import { DEFAULT_MAX_REQUEST_IMAGE_BYTES } from './image.js';
import {
  actionFingerprint,
  claimableSql,
  digest,
  entryTitle,
  eventRef,
  initStoreSchema,
  json,
  makeId,
  normalizeRestWatch,
  parse,
  restFollowUpSql,
  restHoldsSql,
  unaddressedGroupSql,
  REST_IDLE_MS,
  REVIEW_BACKLOG_CAP,
  REVIEW_LOOKBACK_MS,
  transportEventSql,
  type DevelopmentLimits,
  type MemoryInput,
  type PendingTiming,
  type RevisionReach,
  type Revisit,
  type StoreNotice,
} from './store/schema.js';
import { readActionRow, readEvent, readEventRow } from './store/queries.js';
import { databaseGuard, lockDatabase } from './store/database-lock.js';
import type { ForgetConfirmation } from './store/forget-graph.js';
import { databaseIdentity } from './store/drawing-files.js';
import { admitted, isMessageForgotten } from './store/quotes.js';
import { MemoryStore, type RecallMeta } from './store/memory.js';
import { ConversationStore, readQuarantinedEvents, type ActionResolutionInput, type UnknownActionQuery } from './store/conversations.js';
import { PersonLinkStore, type PersonLink, type PersonLinkEdge, type PersonLinkProvenance } from './store/person-links.js';

export {
  actionFingerprint,
  digest,
  entryTitle,
  eventRef,
  type DevelopmentLimits,
  type MemoryInput,
  type PendingTiming,
  type PersonLink,
  type RecallMeta,
  type RevisionReach,
  type Revisit,
  type StoreNotice,
};

const daemonBusy = 'This digital life already has a daemon. A second instance cannot start.';
const leaseVersion = 2;
export const DATABASE_LEASE_SUFFIX = '.lease.sqlite';
const leaseBusy = (error: unknown) => (error as { errcode?: number }).errcode === 5; // SQLITE_BUSY

function leasePath(file: string): string {
  // A fresh restore has to lock the future database path before the file exists.
  const target = statSync(file, { throwIfNoEntry: false }) ? realpathSync(file) : resolve(file);
  return target + DATABASE_LEASE_SUFFIX;
}

const beginLegacyProbe = 'PRAGMA busy_timeout=150; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;';

// Only v2 and later make the separate lease lock authoritative. ESRCH can
// mean a different PID namespace, so a legacy PID still needs a WAL probe.
function legacyLeaseToVerify(db: DatabaseSync, busy: (pid: number) => string, immutable = false): number | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key='daemon'").get();
  if (!row) return;
  let lease: { pid?: unknown; leaseVersion?: unknown } | null;
  try { lease = parse(row.value); }
  catch { throw new Error('Invalid daemon lease in database.'); }
  const pid = lease?.pid;
  const version = lease?.leaseVersion;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0
    || (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version)))) {
    throw new Error('Invalid daemon lease in database.');
  }
  if (typeof version === 'number' && version >= leaseVersion) return;
  let invisible = false;
  try { process.kill(pid, 0); }
  catch (error) { invisible = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  if (!invisible) throw new Error(busy(pid));
  if (db.location() === null) return; // An in-memory database cannot be shared across processes.

  // Only in WAL mode does an idle legacy daemon keep a shared lock for the
  // lifetime of its connection, making exclusive access proof that it exited.
  if (!immutable && db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
    throw new Error(`${busy(pid)} Cannot verify an idle legacy daemon outside WAL mode.`);
  }
  return pid;
}

function beginLegacyUpgrade(db: DatabaseSync): (committed: boolean) => void {
  if (db.isTransaction) throw new Error(daemonBusy);
  try { db.exec(beginLegacyProbe); }
  catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.exec('PRAGMA locking_mode=NORMAL; PRAGMA busy_timeout=5000;');
    throw new Error(daemonBusy, { cause: error });
  }
  return committed => {
    // NORMAL alone leaves the exclusive WAL lock held until the next
    // transaction. On rollback, release it without touching the old lease.
    try {
      db.exec('PRAGMA locking_mode=NORMAL; BEGIN IMMEDIATE;');
      if (committed) db.exec("UPDATE settings SET value=value WHERE key='daemon'");
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.exec('PRAGMA busy_timeout=5000;');
    }
  };
}

// Keep the OS lock on a separate database so readers of the life database can
// continue. Never unlink the lock file: all contenders must open the same inode.
export function acquireDatabaseLeaseLock(file: string): () => void {
  const path = leasePath(file);
  const lock = new DatabaseSync(path);
  try {
    lock.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
    setPrivateMode(path, 0o600);
    return () => lock.close();
  } catch (error) {
    lock.close();
    if (leaseBusy(error)) throw new Error(daemonBusy);
    throw error;
  }
}

// A read-only probe must not create a lock file during a restore preview.
function probeLeaseLock(file: string): boolean {
  const path = leasePath(file);
  if (!statSync(path, { throwIfNoEntry: false })) return false;
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(path, { readOnly: true });
    probe.exec('PRAGMA busy_timeout=0; SELECT 1 FROM sqlite_schema LIMIT 1;');
    return false;
  } catch (error) {
    if (leaseBusy(error)) return true;
    throw new Error(`Cannot verify the daemon lease lock at "${path}".`, { cause: error });
  } finally { probe?.close(); }
}

/** Best-effort startup hint for the WebUI. Restore must use the strict check below. */
export function daemonLeaseHeld(file: string): boolean {
  try { return probeLeaseLock(file); } catch { return false; }
}

export function assertLeaseLockFree(file: string) {
  if (probeLeaseLock(file)) throw new Error('Stop the daemon before restoring a snapshot.');
}

// SQLite can create -wal and -shm on a read-only open of a clean WAL database.
// Only use immutable for a closed snapshot without sidecars. Never ignore WAL
// frames, and never use this connection as evidence of legacy lease ownership.
export function offlineReadPath(file: string) {
  return ['-wal', '-shm', '-journal'].some(suffix => statSync(file + suffix, { throwIfNoEntry: false }))
    ? file : pathToFileURL(file).href + '?immutable=1';
}

/** Check both protocols before offline replacement, even if the life database is missing or corrupt. */
export function checkDatabaseDaemonLease(file: string, options: { readOnly?: boolean } = {}): void {
  assertLeaseLockFree(file);
  if (!statSync(file, { throwIfNoEntry: false })) return;
  const busy = (pid: number) => `Stop the daemon (PID ${pid}) before restoring a snapshot.`;
  let pid: number | undefined;
  const source = offlineReadPath(file);
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='settings'").get()) return;
    pid = legacyLeaseToVerify(db, busy, source !== file);
  } finally { db.close(); }
  if (pid === undefined) return;

  // The management page must never take a write lock to disambiguate a legacy PID.
  if (options.readOnly) throw new Error(busy(pid));

  // Close our own reader first. A failed probe must never be mistaken for
  // recoverable database corruption or create the v2 lock during a preview.
  let probe: DatabaseSync | undefined;
  let reader: DatabaseSync | undefined;
  let wal: boolean;
  try {
    const preserveWal = statSync(file + '-wal', { throwIfNoEntry: false });
    probe = new DatabaseSync(file);
    // Enter normal WAL mode first so EXCLUSIVE can be downgraded. Starting
    // in exclusive mode would give the probe a private WAL index instead.
    if (preserveWal) probe.exec('PRAGMA schema_version');
    probe.exec(beginLegacyProbe);
    // immutable connections report DELETE regardless of the real journal mode.
    wal = probe.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal';
    probe.exec('ROLLBACK');
    if (wal && preserveWal) {
      // Even a rolled-back probe can checkpoint and delete a crashed
      // writer's WAL on close. Keep a read-only connection until it exits.
      probe.exec('PRAGMA locking_mode=NORMAL; PRAGMA schema_version');
      reader = new DatabaseSync(file, { readOnly: true });
      reader.exec('PRAGMA schema_version');
    }
  } catch (error) {
    if (leaseBusy(error)) throw new Error(busy(pid), { cause: error });
    throw new Error(`Cannot verify the legacy daemon lease (PID ${pid}) at "${file}".`, { cause: error });
  } finally {
    try { probe?.close(); } finally { reader?.close(); }
  }
  if (!wal) throw new Error(`${busy(pid)} Cannot verify an idle legacy daemon outside WAL mode.`);
}

/** Only IDs and scheduling metadata survive a restart. No credential value or digest. */
export interface FailureStreak {
  ids: string[];
  contextTrial?: 'tried' | 'filtered';
  modelSettings: string;
  credentialEdit?: string;
  retry?: { category: FailureCategory; until: number; failures: number };
  restore?: string[];
}
export const isolationThreshold = 2;

export class Store {
  readonly db: DatabaseSync;
  private readonly file: string;
  private readonly opened?: { dev: bigint; ino: bigint };
  private releaseDaemon?: () => void;
  private listeners = new Set<(notice: StoreNotice) => void>();
  private notices: StoreNotice[] = [];
  private forgetEpoch = 0;
  private readonly memories: MemoryStore;
  private readonly conversations: ConversationStore;
  private readonly personLinks: PersonLinkStore;

  constructor(path: string, lifeEnabled = false, private timeZone = DEFAULT_TIME_ZONE) {
    this.file = path === ':memory:' ? path : resolve(path);
    if (this.file !== ':memory:') mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    using guard = databaseGuard(this.file);
    const unlock = lockDatabase(this.file, 'open');
    try {
      this.db = new DatabaseSync(this.file);
      if (this.file !== ':memory:') this.opened = statSync(this.file, { bigint: true });
      initStoreSchema(this.db, lifeEnabled);
      databaseIdentity(this.db);
    } finally { unlock(); }
    this.memories = new MemoryStore(this);
    this.personLinks = new PersonLinkStore(this);
    this.conversations = new ConversationStore({
      db: this.db,
      transaction: work => this.transaction(work),
      notify: notice => this.notify(notice),
      log: (kind, data) => this.log(kind, data),
    });
  }
  close() { try { this.releaseDaemon?.(); } finally { this.db.close(); } }
  isMessageForgotten(chat: string, id: string, instance?: string) { return isMessageForgotten(this.db, chat, id, instance); }
  bindPlatformAccount(instance: string, identity: PlatformIdentity) {
    this.transaction(() => {
      const accounts = this.setting<Record<string, PlatformIdentity>>('platformAccounts', {});
      const previous = accounts[instance];
      if (previous && (previous.platform !== identity.platform || previous.accountId !== identity.accountId)) throw new Error(`Adapter ${instance} belongs to another platform account; use a new instance ID.`);
      this.setSetting('platformAccounts', { ...accounts, [instance]: identity });
    });
  }
  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    return this.commitTransaction(work);
  }
  private commitTransaction<T>(work: () => T, unlock?: (committed: boolean) => void): T {
    const start = this.notices.length;
    let value: T;
    let committed: StoreNotice[] | undefined;
    try {
      value = work();
      this.db.exec('COMMIT');
      committed = this.notices.splice(start);
    } catch (error) {
      this.notices.length = start;
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally { unlock?.(committed !== undefined); }
    const epoch = this.forgetEpoch;
    for (const notice of committed) this.notify(notice, epoch);
    return value;
  }
  subscribe(listener: (notice: StoreNotice) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notify(notice: StoreNotice, epoch = this.forgetEpoch) {
    if (this.db.isTransaction) { this.notices.push(notice); return; }
    if (notice.kind === 'trace' && notice.name === 'memory_forgotten') this.forgetEpoch++;
    // Observability must never turn a committed operation into a failed action.
    for (const listener of this.listeners) {
      try {
        // Another listener may have forgotten a source since this notice was
        // queued or since the previous listener ran. Only send the surviving record.
        if (epoch !== this.forgetEpoch) {
          if (notice.kind === 'action') {
            const action = this.actionById(notice.action.id);
            if (!action) return;
            notice = { kind: 'action', action };
          } else if (notice.kind === 'environment') {
            const event = this.event(notice.event.id);
            if (!event) return;
            notice = { kind: 'environment', event };
          } else if (notice.kind === 'trace') {
            const row = this.db.prepare('SELECT id, at, kind, data FROM trace WHERE id=?').get(notice.id);
            if (!row) return;
            notice = { kind: 'trace', id: Number(row.id), at: Number(row.at), name: String(row.kind), data: parse(row.data) };
          }
          epoch = this.forgetEpoch;
        }
        listener(notice);
      } catch {}
    }
  }
  setting<T>(key: string): T;
  setting<T>(key: string, fallback: T): T;
  setting<T>(key: string, fallback?: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    if (!row && arguments.length > 1) return fallback!;
    return parse<T>(row!.value);
  }
  setSetting(key: string, value: unknown) {
    if (key === 'lifeEnabled' && !value) this.db.exec('DELETE FROM rest_attention');
    this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, json(value));
    this.notify({ kind: 'state' });
  }
  acquireDaemon(): () => void {
    using guard = databaseGuard(this.file);
    const unlock = lockDatabase(this.file, 'acquire lease');
    try {
      if (this.opened) {
        const current = statSync(this.file, { bigint: true });
        if (current.dev !== this.opened.dev || current.ino !== this.opened.ino) {
          throw new Error('Database was replaced during startup. Reopen it before acquiring the daemon lease.');
        }
      }
      return this.claimLease();
    } finally { unlock(); }
  }
  private claimLease(): () => void {
    if (this.releaseDaemon) throw new Error(daemonBusy);
    const owner = crypto.randomUUID();
    const unlockLease = this.file === ':memory:' ? undefined : acquireDatabaseLeaseLock(this.file);
    const release = () => {
      if (this.releaseDaemon !== release) return;
      this.releaseDaemon = undefined;
      try {
        this.db.prepare("DELETE FROM settings WHERE key='daemon' AND json_valid(value) AND json_extract(value,'$.owner')=?").run(owner);
      } finally { unlockLease?.(); }
    };
    // Set the in-process guard before the transaction notifies subscribers.
    this.releaseDaemon = release;
    try {
      const check = () => legacyLeaseToVerify(this.db, () => daemonBusy);
      const legacyPid = check();
      const claim = () => {
        // Recheck under the write lock. Never upgrade a newly appeared v1
        // lease in an ordinary transaction without proving exclusive access.
        if (check() !== legacyPid) throw new Error(daemonBusy);
        this.setSetting('daemon', { leaseVersion, pid: process.pid, owner, startedAt: Date.now() });
      };
      if (legacyPid === undefined) this.transaction(claim);
      else {
        const unlock = beginLegacyUpgrade(this.db);
        this.commitTransaction(claim, unlock);
      }
      return release;
    } catch (error) {
      this.releaseDaemon = undefined;
      unlockLease?.();
      throw error;
    }
  }
  setActivity(activity: string, sources: string[]) {
    this.transaction(() => {
      this.setSetting('activity', activity);
      this.setSetting('activityVersion', makeId('activity'));
      this.db.prepare("DELETE FROM sources WHERE owner_id='state:activity'").run();
      for (const source of sources) this.db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run('state:activity', source);
    });
  }
  settings(): LifeSettings { return { paused: this.setting('paused'), lifeEnabled: this.setting('lifeEnabled'), generation: this.setting('generation'), activity: this.setting('activity') }; }
  /** A new management generation ends whatever is in flight. The saved working context ends with the old one too, unless the change leaves what it holds untouched, as pausing, resuming, and the life switch do (ADR-0004). */
  bumpGeneration(carryContext = false) {
    const next = this.setting<number>('generation') + 1;
    if (carryContext) this.db.prepare('UPDATE working_context SET generation=? WHERE id=1 AND generation=?').run(next, next - 1);
    this.setSetting('generation', next);
  }
  log(kind: string, data: unknown) { const at = Date.now(); const row = this.db.prepare('INSERT INTO trace(at,kind,data) VALUES (?,?,?)').run(at, kind, json(data)); this.notify({ kind: 'trace', at, id: Number(row.lastInsertRowid), name: kind, data }); }
  logs(limit = 30) { return this.db.prepare('SELECT * FROM trace ORDER BY id DESC LIMIT ?').all(limit).map(row => ({ id: Number(row.id), at: Number(row.at), kind: String(row.kind), data: parse(row.data) })); }
  visibleHistory() {
    return {
      events: this.db.prepare('SELECT * FROM events ORDER BY at DESC LIMIT 30').all().reverse().map(readEventRow),
      messages: this.db.prepare("SELECT id,at,message FROM context_records WHERE json_extract(message,'$.role') IN ('assistant','toolResult') ORDER BY at DESC,rowid DESC LIMIT 40").all().reverse().map(row => ({ id: String(row.id), at: Number(row.at), message: parse<AgentMessage>(row.message) })),
      actions: this.actions().reverse(),
      logs: this.logs(20).reverse(),
    };
  }
  archiveContext(messages: AgentMessage[], sources: string[]): string[] {
    const write = () => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO context_records VALUES (?,?,?,?)');
      const cited = json(sources);
      return messages.map(message => {
        const saved = persistableMessage(message); const recordId = contextRecordId(saved);
        insert.run(recordId, Date.now(), json(saved), cited);
        return recordId;
      });
    };
    return this.db.isTransaction ? write() : this.transaction(write);
  }
  contextRecord(recordId: string): { id: string; message: AgentMessage; sources: string[] } | undefined {
    const row = this.db.prepare('SELECT * FROM context_records WHERE id=?').get(recordId);
    return row ? { id: recordId, message: parse(row.message), sources: parse(row.source_ids) } : undefined;
  }
  /** A lookup is archived when the tool finishes, before the next decision has accepted it.
   * Attribute the existing record to exactly that page once presented. Never recreate a deleted record. */
  acceptRecallPages(pages: { recordId: string; ids: string[] }[], counted: Set<string>, reviewing = false) {
    this.transaction(() => {
      const update = this.db.prepare('UPDATE context_records SET source_ids=? WHERE id=?');
      for (const page of pages) update.run(json(page.ids), page.recordId);
      this.noteRecalled('deliberate', [...counted].map(id => ({ id })), reviewing ? { reviewing: true } : {});
    });
  }
  /** Latest archived assistant messages by insertion order (rowid B-tree), for reusing valid thought signatures when seeding a fresh context. */
  recentAssistantMessages(limit = 200): AgentMessage[] {
    return this.db.prepare('SELECT message FROM context_records ORDER BY rowid DESC LIMIT ?').all(limit)
      .map(row => parse<AgentMessage>(row.message))
      .filter(message => message.role === 'assistant');
  }
  loadContext(identity: string): ContextCheckpoint | undefined {
    const row = this.db.prepare('SELECT * FROM working_context WHERE id=1 AND identity=? AND generation=?').get(identity, this.settings().generation);
    if (!row) return;
    const data = parse<StoredContext>(row.data);
    const records = data.messageIds.map(recordId => this.contextRecord(recordId));
    if (records.some(record => !record)) return;
    const { pendingImages, native, messageIds, ...rest } = data;
    return { ...rest, messages: rehydrateContext(records.map(record => record!.message), data) };
  }
  saveContext(checkpoint: ContextCheckpoint, batches: string[] = [], compactions: Record<string, unknown>[] = []) {
    this.transaction(() => {
      if (checkpoint.generation !== this.settings().generation || this.settings().paused) throw new Error('Management state changed; the old working context cannot be saved.');
      const messageIds = this.archiveContext(checkpoint.messages, checkpoint.sources);
      const pendingImages = extractPendingImages(checkpoint.messages, DEFAULT_MAX_REQUEST_IMAGE_BYTES);
      const { messages, ...data } = checkpoint;
      const marker = messages.find(isNativeSummary);
      const stored = { ...data, messageIds, ...(pendingImages.length ? { pendingImages } : {}),
        ...(marker ? { native: { ...marker.native, index: messages.indexOf(marker) } } : {}) };
      this.db.prepare('INSERT INTO working_context VALUES (1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET identity=excluded.identity,generation=excluded.generation,data=excluded.data,updated_at=excluded.updated_at').run(checkpoint.identity, checkpoint.generation, json(stored), Date.now());
      for (const batch of batches) this.markObserved(batch);
      for (const compacted of compactions) this.log('context_compacted', compacted);
    });
  }
  receive(input: Omit<EnvironmentEvent, 'id' | 'status' | 'receivedAt'>, processed = false): EnvironmentEvent | undefined {
    if ('groupId' in input || 'actorId' in input) throw new Error('Use canonical event.source identifiers.');
    if (input.source) validateSource(input.source);
    if ((input.kind === 'message' || input.kind.startsWith('notice:') || input.kind.startsWith('request:')) && !input.source) throw new Error('Platform events require a canonical source.');
    processed ||= isHeartbeat(input.kind) || input.source?.attention === 'transport';
    if (this.db.prepare('SELECT 1 FROM tombstones WHERE source_key=?').get(input.key)) return;
    // A forgotten message is not taken back, nor kept as the copy a reply carries (ADR-0003).
    const kept = admitted(this.db, input);
    if (!kept) return;
    input = kept;
    const eventId = makeId('e'); const receivedAt = Date.now();
    const result = this.db.prepare('INSERT OR IGNORE INTO events(id,source_key,kind,at,text,payload,status,received_at,addressed,source,conversation_ref,actor_ref,ambient_flag) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(eventId, input.key, input.kind, input.at, input.text, json(input.payload), processed ? 'processed' : 'pending', receivedAt, Number(input.source?.addressed ?? false), input.source ? json(input.source) : null, input.source?.conversation ?? null, input.source?.actor ?? null, Number(input.source?.attention === 'ambient'));
    if (!result.changes) return;
    const event: EnvironmentEvent = { ...input, id: eventId, status: processed ? 'processed' : 'pending', receivedAt };
    this.notify({ kind: 'environment', event }); return event;
  }
  /** Resolve a unique short reference (#xxxxxxxx, xxxxxxxx or e:xxxxxxxx) or a lengthened one (ADR-0019). Other IDs pass through. */
  resolve(reference: string): string {
    const lengthened = /^e:([0-9a-f]{8})-/.exec(reference);
    if (lengthened && !this.event(reference)) {
      const matches = this.eventsStarting(lengthened[1]!);
      return matches.length === 1 ? matches[0]! : reference;
    }
    const digits = /^(?:#|e:)?([0-9a-fA-F]{8})$/.exec(reference)?.[1]?.toLowerCase();
    if (!digits) return reference;
    const matches = this.eventsStarting(digits);
    if (matches.length !== 1) throw new Error(matches.length ? `Reference #${digits} is ambiguous; use the full event ID.` : `Reference ${reference} does not exist or has been deleted.`);
    return matches[0]!;
  }
  private eventsStarting(digits: string): string[] { return this.db.prepare('SELECT id FROM events WHERE id>=? AND id<? LIMIT 2').all(`e:${digits}`, `e:${digits}~`).map(row => String(row.id)); }
  event(eventId: string): EnvironmentEvent | undefined { return readEvent(this.db, eventId); }
  /** Direct lookups from tools follow the same visibility rule as chat records. */
  eventForModel(reference: string) {
    const event = this.event(this.resolve(reference));
    return event?.status === 'quarantined' || event?.status === 'dismissed' ? undefined : event;
  }
  /** The event as the store holds it now, or none once forgotten: a claim can predate a forget that rewrote or removed it. */
  current(event: EnvironmentEvent): EnvironmentEvent | undefined {
    return readEvent(this.db, event.id) ?? (this.db.prepare('SELECT 1 FROM tombstones WHERE source_key=?').get(event.key) ? undefined : event);
  }
  /** A review's prompt is perceived by the review alone, which has it as its observation (ADR-0012). */
  recent(limit: number): EnvironmentEvent[] { return this.db.prepare(`SELECT * FROM events WHERE status='processed' AND NOT ${transportEventSql} AND kind!='memory_maintenance' ORDER BY at DESC LIMIT ?`).all(limit).reverse().map(readEventRow); }
  private watchMatchedIds(now = Date.now()): Set<string> {
    const watchRows = this.db.prepare("SELECT watch FROM wakes WHERE rest=1 AND status='pending' AND due_at>? AND watch IS NOT NULL").all(now);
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
    const candidates = this.db.prepare(`SELECT id, text, actor_ref, conversation_ref, ambient_flag, coalesce(json_extract(source,'$.own'),0) AS own FROM events WHERE status='pending' AND ${unaddressedGroupSql}`).all();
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
  /** Persist-only suppression for operator policies (ignoredActors, observe-only, and unaddressed addressed-only chats; ADR-0011/0030). */
  applyPolicies(policies?: PoliciesConfig): number {
    if (!policies) return 0;
    const hasConversations = Object.keys(policies.conversations ?? {}).length > 0;
    const hasIgnored = (policies.ignoredActors?.length ?? 0) > 0;
    if (!hasConversations && !hasIgnored) return 0;
    const rows = this.db.prepare("SELECT id, kind, addressed, conversation_ref, actor_ref, coalesce(json_extract(source,'$.own'),0) AS own FROM events WHERE status='pending' AND source IS NOT NULL").all();
    const suppressed: string[] = [];
    for (const row of rows) {
      const own = Number(row.own) === 1;
      const actor = row.actor_ref ? String(row.actor_ref) : undefined;
      const chat = row.conversation_ref ? String(row.conversation_ref) : undefined;
      const kind = String(row.kind);
      const addressed = Number(row.addressed) === 1;
      if (!own && isIgnoredActor(policies, actor)) { suppressed.push(String(row.id)); continue; }
      if (!chat) continue;
      const mode = conversationPolicyMode(policies, chat);
      if (mode === 'observe-only' && (kind === 'message' || kind.startsWith('notice:') || kind.startsWith('request:'))) {
        suppressed.push(String(row.id));
      } else if (mode === 'addressed-only' && (kind === 'message' || kind.startsWith('notice:')) && !addressed) {
        suppressed.push(String(row.id));
      }
    }
    if (suppressed.length) this.setAside(suppressed);
    return suppressed.length;
  }
  /** After policy filtering, bundle only newly admitted, unaddressed history. During rest
   * the ordinary hold/watch rules take precedence. Store references, never copies of text. */
  private bundleRecovered(now: number) {
    const rows = this.db.prepare(`SELECT id,at,conversation_ref FROM events
      WHERE status='pending' AND kind='message' AND addressed=0 AND failure_attempts=0
        AND json_extract(source,'$.recovered')=1 ORDER BY at,rowid`).all();
    if (!rows.length) return;
    const chats = new Map<string, { conversation: string; from: number; messages: number; notices: number; eventIds: string[] }>();
    for (const row of rows) {
      const conversation = String(row.conversation_ref);
      const chat = chats.get(conversation) ?? { conversation, from: Number(row.at), messages: 0, notices: 0, eventIds: [] };
      chat.eventIds.push(String(row.id));
      chat.messages++;
      chats.set(conversation, chat);
    }
    this.setAside(rows.map(row => String(row.id)));
    this.receive({ key: `recovered:${rows[0]!.id}`, kind: 'recovery_backlog', at: now,
      text: RUNTIME_FRAMES.recoveryBacklog(rows.length, chats.size),
      payload: { since: rows[0]!.at, until: now, chats: [...chats.values()] } });
  }
  recoveredMessages(conversation: string, ids: string[]): EnvironmentEvent[] {
    // Start with the selected IDs. A conversation-first plan scans the entire chat for each catch-up.
    return this.db.prepare(`SELECT e.* FROM json_each(?) ids CROSS JOIN events e ON e.id=ids.value
      WHERE e.conversation_ref=? AND e.status='processed' AND e.kind='message' AND json_extract(e.source,'$.recovered')=1
      ORDER BY e.at,e.rowid`).all(json(ids), conversation).map(readEventRow);
  }
  claim(limit: number, allowLife = true, resting = false, now = Date.now(), steering = false): { batchId: string; events: EnvironmentEvent[]; isolated?: boolean } | undefined {
    return this.transaction(() => {
      if (!resting) this.bundleRecovered(now);
      const matched = resting ? this.watchMatchedIds(now) : new Set<string>();
      const claimed = this.db.prepare(`SELECT *, ${resting ? restFollowUpSql : '0'} AS follow_up
        FROM events WHERE ${claimableSql} AND kind NOT IN ('rest_backlog','recovery_backlog') ORDER BY at,rowid LIMIT ?`)
        .all(allowLife ? 1 : 0, resting ? 1 : 0, json([...matched]), limit);
      const life = (row: Record<string, any>) => row.kind === 'wake' && parse<Record<string, unknown>>(row.payload).wakeKind === 'life';
      const cut = claimed.findIndex(row => life(row) !== life(claimed[0]!));
      const batch = cut < 0 ? claimed : claimed.slice(0, cut);
      // Only a fresh wake carries the backlog. Even urgent recalls and replies
      // in an ongoing exchange leave unrelated chats waiting (ADR-0016).
      if (resting && batch.some(row => !row.ambient_flag && !row.follow_up)) {
        const since = this.setting<number | null>('restingSince');
        if (since !== null) this.setAsideRest(since, now, matched);
      }
      const backlogs = this.db.prepare("SELECT * FROM events WHERE status='pending' AND kind IN ('rest_backlog','recovery_backlog') ORDER BY at,rowid").all();
      const candidates = batch.concat(backlogs);
      if (!candidates.length) return;
      // An uncommitted failed observation gets one isolated pass per event.
      // Never add another backlog, or steer a suspect into a different thought.
      const retry = candidates.find(row => Number(row.failure_attempts) > 0);
      if (retry && steering) return;
      const rows = retry ? [retry] : candidates;
      const batchId = makeId('b');
      for (const row of rows) this.db.prepare("UPDATE events SET status='processing',batch_id=? WHERE id=?").run(batchId, String(row.id));
      this.notifyEvents(rows.map(row => String(row.id)));
      const events = rows.map(readEventRow);
      if (resting) this.openRestChats(events.filter((_, i) => !rows[i]!.follow_up), matched, now);
      return { batchId, events, ...(retry && { isolated: true }) };
    });
  }
  /** Completed turns have already acknowledged their batches (ADR-0024).
   * Exclude queued steering that never entered the failed thought. */
  failObservations(batches: ReadonlySet<string>, category: 'rejected' | 'unknown' | 'timeout', now: number) {
    const write = () => {
      const rows = this.db.prepare("SELECT id,failure_attempts FROM events WHERE status='processing' AND batch_id IN (SELECT value FROM json_each(?))").all(json([...batches]));
      const update = this.db.prepare(`UPDATE events SET failure_attempts=failure_attempts+1, failure_category=?,
        status=?, quarantined_at=?, batch_id=NULL WHERE id=? AND status='processing'`);
      const quarantine = rows.length === 1 && Number(rows[0]!.failure_attempts) > 0;
      for (const row of rows) {
        update.run(category, quarantine ? 'quarantined' : 'pending', quarantine ? now : null, row.id!);
      }
      this.notifyEvents(rows.map(row => String(row.id)));
      return quarantine ? String(rows[0]!.id) : undefined;
    };
    return this.db.isTransaction ? write() : this.transaction(write);
  }
  failureStreak() { return this.setting<FailureStreak | null>('failureStreak', null); }
  /** An operator repair needs one successful thought for confirmation. If the
   * queue has drained, try only the oldest surviving member as that thought. */
  requestFailureRecovery(source?: Pick<FailureStreak, 'modelSettings' | 'credentialEdit'>) {
    const streak = this.failureStreak();
    if (!streak || streak.ids.length < isolationThreshold) return;
    const write = () => {
      if (!this.pending()) this.requeueQuarantined(streak.ids, 1);
      if (source) Object.assign(streak, source);
      streak.restore = [...streak.ids];
      delete streak.retry;
      this.setSetting('failureStreak', streak);
    };
    return this.db.isTransaction ? write() : this.transaction(write);
  }
  completeFailureStreak(streak: FailureStreak) {
    this.transaction(() => {
      if (streak.restore?.length) this.requeueQuarantined(streak.restore, -1);
      this.setSetting('failureStreak', null);
    });
  }
  private requeueQuarantined(ids: readonly string[], limit: number) {
    // A prior dismiss, forget, or explicit retry must win over automatic recovery.
    const changed = this.db.prepare(`UPDATE events SET status='pending',failure_attempts=0,failure_category=NULL,quarantined_at=NULL
      WHERE id IN (SELECT id FROM events WHERE status='quarantined' AND id IN (SELECT value FROM json_each(?))
        ORDER BY at,rowid LIMIT ?) RETURNING id`).all(json(ids), limit);
    this.notifyEvents(changed.map(row => String(row.id)));
  }
  quarantinedEvents(secrets: readonly string[]) { return readQuarantinedEvents(this.db, secrets); }
  resolveQuarantined(id: string, decision: 'retry' | 'dismiss') {
    this.transaction(() => {
      const result = this.db.prepare(`UPDATE events SET status=?, failure_attempts=0, failure_category=NULL,
        quarantined_at=NULL WHERE id=? AND status='quarantined'`).run(decision === 'retry' ? 'pending' : 'dismissed', id);
      if (!result.changes) throw new Error(ui('This event is no longer quarantined.', '这条消息已不在搁置列表中。'));
      this.notifyEvents([id]);
      this.log('control', { command: 'events.' + decision, eventId: id });
    });
  }
  acknowledge(batchId: string) { this.transaction(() => this.markObserved(batchId)); }
  private batch(batchId: string): string[] { return this.db.prepare("SELECT id FROM events WHERE status='processing' AND batch_id=?").all(batchId).map(row => String(row.id)); }
  private markObserved(batchId: string) {
    const ids = this.batch(batchId);
    const substantive = Number(this.db.prepare(`SELECT count(*) AS n FROM events WHERE status='processing' AND batch_id=? AND ambient_flag=0 AND NOT ${transportEventSql}`).get(batchId)!.n);
    const count = Number(this.db.prepare("UPDATE events SET status='processed',batch_id=NULL,failure_attempts=0,failure_category=NULL WHERE status='processing' AND batch_id=?").run(batchId).changes);
    const previousSubstantive = this.substantiveProcessedCount();
    this.setSetting('processedTotal', this.processedCount() + count);
    this.setSetting('substantiveProcessedTotal', previousSubstantive + substantive);
    this.notifyEvents(ids);
  }
  private notifyEvents(ids: string[]) { for (const id of ids) { const event = this.event(id); if (event) this.notify({ kind: 'environment', event }); } }
  releaseBatch(batchId: string) { const ids = this.batch(batchId); this.db.prepare("UPDATE events SET status='pending',batch_id=NULL WHERE status='processing' AND batch_id=?").run(batchId); this.notifyEvents(ids); }
  releaseClaims() { const ids = this.db.prepare("SELECT id FROM events WHERE status='processing'").all().map(row => String(row.id)); this.db.prepare("UPDATE events SET status='pending',batch_id=NULL WHERE status='processing'").run(); this.notifyEvents(ids); }
  recover() {
    this.transaction(() => {
      // Transport events queued by older versions must not wake the model or advance reflection counters.
      this.db.prepare(`UPDATE events SET status='processed',batch_id=NULL WHERE status IN ('pending','processing') AND ${transportEventSql}`).run();
      this.releaseClaims();
      const pending = this.db.prepare("SELECT id FROM actions WHERE status='pending'").all();
      this.db.prepare("UPDATE actions SET status='unknown',result=CASE WHEN json_extract(result,'$.redacted')=1 THEN result ELSE ? END WHERE status='pending'").run(json({ reason: 'Process interrupted; the remote outcome is unconfirmed' }));
      for (const row of pending) this.notify({ kind: 'action', action: this.actionById(String(row.id))! });
      if (this.db.prepare("SELECT kind FROM trace WHERE kind IN ('review_started','review_finished','review_stopped') ORDER BY id DESC LIMIT 1").get()?.kind === 'review_started') this.log('review_stopped', { message: 'Process interrupted' });
      this.notify({ kind: 'state' });
    });
  }
  pendingTiming(allowLife = true, resting = false, now = Date.now()): PendingTiming {
    const matched = resting ? json([...this.watchMatchedIds(now)]) : '[]';
    const unaddressedGroup = `${unaddressedGroupSql} AND NOT coalesce(json_extract(source,'$.message.type')='retract',kind LIKE '%recall%')`;
    const row = this.db.prepare(`SELECT min(CASE WHEN ambient_flag THEN NULL ELSE coalesce(received_at,0) END) AS first,
      max(coalesce(received_at,0)) AS last, min(CASE WHEN ambient_flag THEN coalesce(received_at,0) END) AS ambient,
      min(CASE WHEN ambient_flag THEN NULL WHEN NOT (${unaddressedGroup}) OR id IN (SELECT value FROM json_each(?)) THEN coalesce(received_at,0) END) AS urgentFirst
      FROM events WHERE ${claimableSql}`).get(matched, allowLife ? 1 : 0, resting ? 1 : 0, matched)!;
    const time = (value: unknown) => value == null ? undefined : Number(value);
    const urgentFirst = time(row.urgentFirst);
    return { first: time(row.first), last: time(row.last), ambient: time(row.ambient), ...(urgentFirst === undefined ? {} : { urgentFirst }) };
  }
  pending() { return Number(this.db.prepare("SELECT count(*) AS n FROM events WHERE status='pending'").get()!.n); }
  processedCount() { return this.setting<number>('processedTotal'); }
  substantiveProcessedCount() { return this.setting<number>('substantiveProcessedTotal', this.processedCount()); }

  retain(days: number, now = Date.now()): number {
    const before = now - days * 86_400_000;
    return this.transaction(() => {
      this.db.prepare('DELETE FROM working_context WHERE updated_at<?').run(before);
      // Keep the fallback prefix until a portable summary has committed. Expiring or
      // forgetting the working context itself also releases these references.
      this.db.prepare(`DELETE FROM context_records WHERE at<? AND id NOT IN (
        SELECT j.value FROM working_context,json_each(data,'$.messageIds') j
        UNION ALL SELECT j.value FROM working_context,json_each(data,'$.native.recordIds') j
      )`).run(before);
      this.db.prepare('DELETE FROM trace WHERE at<?').run(before);
      this.db.prepare('DELETE FROM calls WHERE at<?').run(before);
      const ended = "SELECT id FROM wakes WHERE status IN ('done','cancelled') AND due_at<?1 UNION ALL SELECT id FROM pursuits WHERE status!='active' AND updated_at<?1";
      this.db.prepare(`DELETE FROM sources WHERE owner_id IN (${ended}) OR source_id IN (${ended})`).run(before);
      this.db.prepare("DELETE FROM wakes WHERE status IN ('done','cancelled') AND due_at<?").run(before);
      this.db.prepare("DELETE FROM pursuits WHERE status!='active' AND updated_at<?").run(before);

      // A memory may cite the first page of a longer record. Keep continuations
      // of the same kind, including legacy links, without pinning later shares.
      const expire = this.db.prepare(`WITH RECURSIVE remembered(id,kind) AS (
          SELECT e.id,e.kind FROM sources s JOIN events e ON e.id=s.source_id WHERE s.owner_id GLOB 'm:*'
          UNION SELECT e.id,e.kind FROM remembered r JOIN event_derivations d ON d.origin_id=r.id
            JOIN events e ON e.id=d.derived_id AND e.kind=r.kind
          UNION SELECT e.id,e.kind FROM remembered r JOIN sources s ON s.source_id=r.id
            JOIN events e ON e.id=s.owner_id AND e.kind=r.kind
        ), unresolved AS (
          SELECT id,source_ids FROM actions WHERE status IN ('pending','unknown')
        )
        DELETE FROM events WHERE status IN ('processed','dismissed') AND at<?
          AND NOT EXISTS (SELECT 1 FROM sources WHERE source_id=events.id AND owner_id NOT GLOB 'a:*')
          AND NOT EXISTS (SELECT 1 FROM event_derivations WHERE origin_id=events.id)
          AND id NOT IN (SELECT id FROM remembered)
          AND id NOT IN (SELECT j.value FROM unresolved u,json_each(u.source_ids) j WHERE j.type='text'
            UNION ALL SELECT event_id FROM unresolved u JOIN action_triggers t ON t.action_id=u.id)`);
      let removed = 0;
      for (;;) {
        // Repair orphaned links from older releases, then release each expired
        // layer's origins before testing their eligibility in the next pass.
        this.db.exec(`DELETE FROM sources WHERE owner_id GLOB 'e:*' AND NOT EXISTS (SELECT 1 FROM events WHERE id=owner_id);
          DELETE FROM sources WHERE owner_id GLOB 'a:*' AND (
            NOT EXISTS (SELECT 1 FROM actions WHERE id=owner_id) OR (source_id NOT GLOB 'drawing:*' AND source_id NOT GLOB 'resource:*' AND NOT EXISTS (SELECT 1 FROM events WHERE id=source_id)));
          DELETE FROM event_derivations WHERE NOT EXISTS (SELECT 1 FROM events WHERE id=derived_id)
            OR NOT EXISTS (SELECT 1 FROM events WHERE id=origin_id);`);
        const count = Number(expire.run(before).changes);
        if (!count) return removed;
        removed += count;
      }
    });
  }

  schedule(title: string, kind: Wake['kind'], dueAt: number, sources: string[] = [], rest = false, watch?: RestWatch): Wake {
    if (!Number.isFinite(dueAt)) throw new Error('Invalid wake time.');
    if (watch !== undefined && !rest) throw new Error('watch may only be set when rest is true.');
    const normalizedWatch = normalizeRestWatch(watch);
    if (this.wakes().length >= 100) throw new Error('The 100 unfinished activity limit has been reached; organize existing commitments and plans first.');
    const wakeId = makeId('w');
    this.transaction(() => {
      if (rest && !this.resting()) this.db.exec('DELETE FROM rest_attention');
      this.db.prepare('INSERT INTO wakes(id,title,kind,due_at,rest,watch) VALUES (?,?,?,?,?,?)').run(wakeId, title, kind, dueAt, rest ? 1 : 0, normalizedWatch ? json(normalizedWatch) : null);
      for (const source of sources) this.db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run(wakeId, source);
    });
    return { id: wakeId, title, kind, dueAt, status: 'pending', ...(rest ? { rest } : {}), ...(normalizedWatch ? { watch: normalizedWatch } : {}) };
  }
  wakes(): Wake[] { return this.db.prepare("SELECT * FROM wakes WHERE status IN ('pending','queued') ORDER BY due_at").all().map(row => ({ id: String(row.id), title: String(row.title), kind: row.kind as Wake['kind'], dueAt: Number(row.due_at), status: row.status as Wake['status'], ...(row.rest ? { rest: true } : {}), ...(row.watch ? { watch: parse<RestWatch>(row.watch) } : {}) })); }
  finishWake(wakeId: string, status: 'done' | 'cancelled') { if (!this.db.prepare('UPDATE wakes SET status=? WHERE id=?').run(status, wakeId).changes) throw new Error('Activity does not exist.'); }
  /** Finished and cancelled life plans due from `since` on, at most the latest `limit`, in time order. */
  pastLifePlans(since: number, limit: number): Wake[] { return this.db.prepare("SELECT * FROM wakes WHERE kind='life' AND status IN ('done','cancelled') AND due_at>=? ORDER BY due_at DESC, rowid DESC LIMIT ?").all(since, limit).reverse().map(row => ({ id: String(row.id), title: String(row.title), kind: 'life', dueAt: Number(row.due_at), status: row.status as Wake['status'] })); }
  private pursuitRow(row: Record<string, any>): Pursuit { return { id: row.id, title: row.title, progress: row.progress, fictional: Boolean(row.fictional), status: row.status, startedAt: row.started_at, updatedAt: row.updated_at }; }
  pursuits(): Pursuit[] { return this.db.prepare("SELECT * FROM pursuits WHERE status='active' ORDER BY updated_at DESC,rowid DESC").all().map(row => this.pursuitRow(row)); }
  updatePursuit(input: { id?: string; title: string; progress: string; fictional: boolean }, sources: string[], allowFiction: boolean): Pursuit {
    if (!input.title.trim() || input.title.length > 200 || !input.progress.trim() || input.progress.length > 1000) throw new Error('A pursuit needs a title of at most 200 characters and progress of at most 1000.');
    return this.transaction(() => {
      const previous = input.id ? this.db.prepare("SELECT * FROM pursuits WHERE id=? AND status='active'").get(input.id) : undefined;
      if (input.id && !previous) throw new Error('No active pursuit has this ID.');
      const fictional = input.fictional || Boolean(previous?.fictional);
      if (fictional && !allowFiction) throw new Error('Fictional daily life is disabled; fictional pursuits cannot be kept.');
      const now = Date.now();
      let pursuitId = input.id;
      if (pursuitId) this.db.prepare('UPDATE pursuits SET title=?,progress=?,fictional=?,updated_at=? WHERE id=?').run(input.title, input.progress, fictional ? 1 : 0, now, pursuitId);
      else {
        if (this.pursuits().length >= 8) throw new Error('Eight pursuits are already under way; finish or drop one first.');
        pursuitId = makeId('p');
        this.db.prepare('INSERT INTO pursuits VALUES (?,?,?,?,?,?,?)').run(pursuitId, input.title, input.progress, fictional ? 1 : 0, 'active', now, now);
      }
      for (const source of sources) this.db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run(pursuitId, source);
      this.notify({ kind: 'state' });
      return this.pursuitRow(this.db.prepare('SELECT * FROM pursuits WHERE id=?').get(pursuitId)!);
    });
  }
  finishPursuit(pursuitId: string, status: 'done' | 'dropped') {
    if (!this.db.prepare("UPDATE pursuits SET status=?,updated_at=? WHERE id=? AND status='active'").run(status, Date.now(), pursuitId).changes) throw new Error('No active pursuit has this ID.');
    this.notify({ kind: 'state' });
  }
  enqueueDue(now = Date.now()) {
    const settings = this.settings(); if (settings.paused) return;
    this.transaction(() => {
      for (const wake of this.wakes()) if (wake.status === 'pending' && wake.dueAt <= now && (wake.kind !== 'life' || settings.lifeEnabled)) {
        const event = this.receive({ key: wake.id, kind: 'wake', at: now, text: RUNTIME_FRAMES.dueActivityWake(wake.title), payload: { wakeId: wake.id, wakeKind: wake.kind, dueAt: wake.dueAt } });
        if (event) this.db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run(event.id, wake.id);
        this.db.prepare("UPDATE wakes SET status='queued' WHERE id=?").run(wake.id);
      }
    });
  }
  resting(now = Date.now()): boolean { return this.setting<boolean>('lifeEnabled') && this.db.prepare("SELECT 1 FROM wakes WHERE rest=1 AND status='pending' AND due_at>? LIMIT 1").get(now) !== undefined; }
  /** Track the rest across restarts. Its end releases any chat still held (ADR-0016). */
  syncRest(now: number) {
    const resting = this.resting(now);
    const since = this.setting<number | null>('restingSince');
    if (resting && since === null) this.setSetting('restingSince', now);
    if (!resting && since !== null) this.transaction(() => {
      this.setAsideRest(since, now);
      this.db.exec('DELETE FROM rest_attention');
      this.setSetting('restingSince', null);
    });
    return resting;
  }
  private setAsideRest(since: number, now: number, matched?: Set<string>) {
    const held = this.restHeld(now, matched);
    if (!held.length) return;
    const groups = new Map<string, EnvironmentEvent[]>();
    for (const event of held) {
      const conversation = event.source!.conversation!;
      if (!groups.has(conversation)) groups.set(conversation, []);
      groups.get(conversation)!.push(event);
    }
    const chats = [...groups].map(([conversation, events]) => {
      const messages = events.filter(event => event.kind === 'message').length;
      return { conversation, from: events[0]!.at, messages, notices: events.length - messages };
    });
    // One observation by events would be several times the size of the same chat as a record, and would come in batches.
    this.setAside(held.map(event => event.id));
    const tz = this.timeZone;
    const lines = chats.map(chat => `${chat.conversation}: ${chat.messages} messages${chat.notices ? ` and ${chat.notices} notices such as reactions` : ''} from ${recordTime(chat.from, tz)}`);
    this.receive({ key: `rest:${held[0]!.id}`, kind: 'rest_backlog', at: now, text: RUNTIME_FRAMES.restBacklogWake(recordTime(since, tz), recordTime(now, tz), lines.join('; ')), payload: { since, until: now, chats } });
  }
  /** A real group interruption opens only its own chat. A backlog, private message,
   * self echo or ordinary follow-up cannot open another chat or keep this one awake. */
  private openRestChats(events: EnvironmentEvent[], matched: ReadonlySet<string>, now: number) {
    for (const { id, source, kind } of events) {
      if (!source?.conversation || source.conversationType === 'private' || source.own || source.attention !== 'normal'
        || source.recovered || (kind !== 'message' && !kind.startsWith('notice:')) || (!source.addressed && !matched.has(id))) continue;
      this.db.prepare(`INSERT INTO rest_attention(conversation,event_id,expires_at) VALUES (?,?,?)
        ON CONFLICT(conversation) DO UPDATE SET event_id=excluded.event_id, expires_at=excluded.expires_at
        WHERE rest_attention.expires_at<=?`).run(source.conversation, id, now + REST_IDLE_MS, now);
    }
  }
  temporaryRestChats(now = Date.now()) {
    if (!this.resting(now)) return [];
    return this.db.prepare('SELECT conversation,expires_at FROM rest_attention WHERE expires_at>? ORDER BY conversation')
      .all(now).map(row => ({ conversation: String(row.conversation), until: Number(row.expires_at) }));
  }
  temporarilyAwakeIn(now = Date.now()) { return this.temporaryRestChats(now).map(chat => chat.conversation); }
  resumeRest(seen?: ReadonlySet<string>) {
    if (!this.resting()) throw new Error('There is no pending rest to resume.');
    // Another conversation may already be queued for steering while the model
    // is still deciding. Its interruption belongs to the next decision.
    if (seen) {
      this.db.prepare(`DELETE FROM rest_attention WHERE event_id IN (SELECT value FROM json_each(?))
        OR EXISTS (SELECT 1 FROM events WHERE id=rest_attention.event_id AND status='processed')`).run(json([...seen]));
    } else this.db.exec('DELETE FROM rest_attention');
    this.notify({ kind: 'state' });
  }
  restHeld(now = Date.now(), matched = this.watchMatchedIds(now)): EnvironmentEvent[] {
    const held = this.db.prepare(`SELECT * FROM events WHERE status='pending' AND ${restHoldsSql} ORDER BY at,rowid`).all().map(readEventRow);
    return matched.size ? held.filter(event => !matched.has(event.id)) : held;
  }
  setAside(eventIds: string[]) {
    const write = () => {
      for (const eventId of eventIds) this.db.prepare("UPDATE events SET status='processed',batch_id=NULL WHERE id=? AND status='pending'").run(eventId);
      this.notifyEvents(eventIds);
    };
    if (this.db.isTransaction) write(); else this.transaction(write);
  }
  lastHeard(): number | undefined {
    const row = this.db.prepare("SELECT coalesce(received_at,at) AS at FROM events WHERE (kind='message' OR kind LIKE 'notice:%' OR kind LIKE 'request:%') AND json_extract(source,'$.own')=0 AND NOT ambient_flag ORDER BY rowid DESC LIMIT 1").get();
    return row ? Number(row.at) : undefined;
  }
  lastProcessedLifeWake(): number | undefined {
    const row = this.db.prepare("SELECT at FROM events WHERE kind='wake' AND status='processed' AND json_extract(payload,'$.wakeKind')='life' ORDER BY at DESC LIMIT 1").get();
    return row ? Number(row.at) : undefined;
  }
  lifeWakesSince(since: number): { at: number; freeTime: boolean }[] {
    return this.db.prepare("SELECT at, json_extract(payload,'$.freeTime') AS free FROM events WHERE kind='wake' AND json_extract(payload,'$.wakeKind')='life' AND at>=? ORDER BY at").all(since).map(row => ({ at: Number(row.at), freeTime: Boolean(row.free) }));
  }
  reviewMark(conversation: string, now = Date.now()): number { return Math.max(this.setting<Record<string, number>>('reviewMarks')[conversation] ?? 0, now - REVIEW_LOOKBACK_MS); }
  markReviewed(conversation: string, through: number) {
    const marks = this.setting<Record<string, number>>('reviewMarks');
    if (through > (marks[conversation] ?? 0)) this.setSetting('reviewMarks', { ...marks, [conversation]: through });
  }

  // Memory domain delegates
  memory(memoryId: string): Memory | undefined { return this.memories.memory(memoryId); }
  inspectMemoryWrite(input: Partial<MemoryInput>, limits?: DevelopmentLimits) { return this.memories.inspectMemoryWrite(input, limits); }
  writeMemory(input: MemoryInput, allowFiction: boolean, limits?: DevelopmentLimits, keepDependents = false): Memory { return this.memories.writeMemory(input, allowFiction, limits, keepDependents); }
  activeMemories(memoryIds: string[]): Set<string> { return this.memories.activeMemories(memoryIds); }
  revisionReach(memoryId: string): RevisionReach { return this.memories.revisionReach(memoryId); }
  noticeRevisions(revisions: { memory: Memory; reach: RevisionReach }[]) { return this.memories.noticeRevisions(revisions); }
  development(scopes: string[]): Memory[] { return this.memories.development(scopes); }
  retireMemory(memoryId: string): Memory { return this.memories.retireMemory(memoryId); }
  splitDevelopment(entryChars: number): number { return this.memories.splitDevelopment(entryChars); }
  search(query: string, limit = 8, subjects: string[] = [], historical = false): Memory[] { return this.memories.search(query, limit, subjects, historical); }
  noteRecalled(how: 'spontaneous' | 'deliberate', memories: { id: string; similarity?: number }[], detail: { runId?: string; reviewing?: boolean } = {}) { return this.memories.noteRecalled(how, memories, detail); }
  recalls(memoryId: string) { return this.memories.recalls(memoryId); }
  recallableIds() { return this.memories.recallableIds(); }
  recallableMeta(includeImpressions = false) { return this.memories.recallableMeta(includeImpressions); }
  pendingDescriptionIds(limit: number) { return this.memories.pendingDescriptionIds(limit); }
  memoriesWithoutDescription(limit: number, ids?: string[]) { return this.memories.memoriesWithoutDescription(limit, ids); }
  saveMemoryDescription(memoryId: string, description: string) { return this.memories.saveMemoryDescription(memoryId, description); }
  searchableIds(historical: boolean) { return this.memories.searchableIds(historical); }
  dropOtherVectors(model: string) { return this.memories.dropOtherVectors(model); }
  memoryVectors(model: string, options?: Parameters<MemoryStore['memoryVectors']>[1]) { return this.memories.memoryVectors(model, options); }
  unindexedMemories(model: string, limit: number, activeOnly = true) { return this.memories.unindexedMemories(model, limit, activeOnly); }
  missingHistoricalMemories(model: string, limit: number) { return this.memories.missingHistoricalMemories(model, limit); }
  missingHistoricalMemoryIds(model: string) { return this.memories.missingHistoricalMemoryIds(model); }
  historicalVectors(model: string) { return this.memories.historicalVectors(model); }
  saveMemoryVectors(memoryId: string, model: string, lines: { line: string; vector: Float32Array }[]) { return this.memories.saveMemoryVectors(memoryId, model, lines); }
  forgetPlan(root: string) { return this.forgetPreview(root).affectedIds; }
  forgetPreview(root: string) { return this.memories.forgetPreview(root); }
  forget(root: string, confirmation?: ForgetConfirmation) { return this.memories.forget(root, confirmation); }
  revisitDue(limit: number, experienceChars: number, now = Date.now()) { return this.memories.revisitDue(limit, experienceChars, now); }
  notedSince(at: number) { return this.memories.notedSince(at); }
  revisitPending(experienceChars: number) { return this.memories.revisitPending(experienceChars); }
  markRevisited(memoryIds: string[], now = Date.now()) { return this.memories.markRevisited(memoryIds, now); }
  lastMemoryAt(kind: MemoryKind) { return this.memories.lastMemoryAt(kind); }

  // Cross-platform person linking delegates (ADR-0001)
  linkPersons(refA: string, refB: string, provenance?: PersonLinkProvenance) { return this.personLinks.link(refA, refB, provenance); }
  unlinkPersons(refA: string, refB: string, provenance?: PersonLinkProvenance) { return this.personLinks.unlink(refA, refB, provenance); }
  linkedPersons(personRef: string, direct?: PersonLinkEdge[]) { return this.personLinks.linkedPersons(personRef, direct); }
  listPersonLinks() { return this.personLinks.list(); }

  // Conversation, action ledger, and budget delegates
  lastReceivedAt(account: PlatformIdentity, instance: string): number | undefined {
    // Use the covering source_key index even on a first connection with no previous rows.
    const key = `adapter:${account.platform}:${account.accountId}`;
    const row = this.db.prepare(`SELECT received_at FROM events WHERE rowid=(
      SELECT max(+rowid) FROM events WHERE source_key>=? AND source_key<?
    ) AND json_extract(source,'$.instance')=? AND json_extract(source,'$.accountId')=?`)
      .get(key + ':', key + ';', instance, account.accountId);
    return row?.received_at == null ? undefined : Number(row.received_at);
  }
  latestGroupMessage(conversation: string) { return this.conversations.latestGroupMessage(conversation); }
  reviewBacklog(now = Date.now(), ignoredActors?: readonly string[]) { return this.conversations.reviewBacklog(now, REVIEW_LOOKBACK_MS, REVIEW_BACKLOG_CAP, ignoredActors); }
  impressionsIn(chats: { conversation: string; since: number; until?: number }[], limit: number) { return this.conversations.impressionsIn(chats, limit); }
  conversationRecord(conversation: string, from: number, limit: number, until = Number.MAX_SAFE_INTEGER) { return this.conversations.conversationRecord(conversation, from, limit, until); }
  conversationMatches(conversation: string, limit: number, match: { query?: string; person?: string }) { return this.conversations.conversationMatches(conversation, limit, match); }
  messageById(conversation: string, messageId: string | number) { return this.conversations.messageById(conversation, messageId); }
  sentMessage(messageId: string | number, account: PlatformIdentity, conversation?: string) { return this.conversations.sentMessage(messageId, account, conversation); }
  sentMessageSources(messageId: string | number, account: PlatformIdentity, conversation?: string) { return this.conversations.sentMessageSources(messageId, account, conversation); }
  latestSender(person: string) { return this.conversations.latestSender(person); }
  latestActorName(person: string) { return this.conversations.latestActorName(person); }
  conversationName(conversation: string) { return this.conversations.conversationName(conversation); }
  groupName(conversation: string) { return this.conversations.conversationName(conversation); }
  action(row: Record<string, any>): Action { return readActionRow(row); }
  actions(limit = 20): Action[] { return this.conversations.actions(limit); }
  actionById(actionId: string): Action | undefined { return this.conversations.actionById(actionId); }
  listUnknownActions(query?: UnknownActionQuery, secrets?: readonly string[]) { return this.conversations.listUnknownActions(query, secrets); }
  inspectActionRedacted(actionId: string, secrets?: readonly string[]) { return this.conversations.inspectActionRedacted(actionId, secrets); }
  resolveUnknownAction(input: ActionResolutionInput, secrets?: readonly string[]) { return this.conversations.resolveUnknownAction(input, secrets); }
  actionResolutionSummaries(ids: string[]) { return this.conversations.actionResolutionSummaries(ids); }
  actionTriggers(actionId: string) { return this.conversations.actionTriggers(actionId); }
  recentConversationEvents(conversation: string, beforeAt: number, limit: number) { return this.conversations.recentConversationEvents(conversation, beforeAt, limit); }
  recentMessages(conversation: string, beforeAt: number, sinceAt: number, limit: number) { return this.conversations.recentMessages(conversation, beforeAt, sinceAt, limit); }
  lastSuccessfulAction(kind: string) { return this.conversations.lastSuccessfulAction(kind); }
  queryActions(filter: Parameters<ConversationStore['queryActions']>[0]) { return this.conversations.queryActions(filter); }
  lastExperienced(kinds: string[]) { return this.conversations.lastExperienced(kinds); }
  beginAction(key: string, kind: string, args: Record<string, unknown>, sources: string[], triggers: string[] = [], hourlyLimit?: number | null, conversation?: string, chatAction?: boolean, message?: MessageDispatch, mediaFields?: ReadonlySet<string>) { return this.conversations.beginAction(key, kind, args, sources, triggers, hourlyLimit, conversation, chatAction, message, mediaFields); }
  markChatDispatch(...args: Parameters<ConversationStore['markChatDispatch']>) { this.conversations.markChatDispatch(...args); }
  finishAction(actionId: string, status: Action['status'], result: unknown, conversation?: string, message?: MessageDispatch) { return this.conversations.finishAction(actionId, status, result, conversation, message); }
  hourlyActions(now = Date.now()) { return this.conversations.hourlyActions(now); }
  dailyCalls(now = Date.now(), timeZone = this.timeZone) { return this.conversations.dailyCalls(now, timeZone); }
  chargeCall(runId: string, limit: number | null, timeZone = this.timeZone) { return this.conversations.chargeCall(runId, limit, timeZone); }

  private attention: Omit<AttentionHealth, 'quarantined'> = HEALTHY;
  attentionHealth(): AttentionHealth {
    const count = this.db.prepare("SELECT count(*) AS n FROM events WHERE status='quarantined'").get()!;
    return { ...this.attention, quarantined: Number(count.n) };
  }
  publishHealth(now: number, state: AttentionHealth['state'], category: FailureCategory | null = null, resumesAt: number | null = null) {
    const prior = this.attention;
    if (prior.state === state && prior.resumesAt === resumesAt && prior.category === category) return;
    this.attention = { state, category, resumesAt, since: state === 'ok' ? null : prior.state === state ? prior.since : now };
    if (prior.state !== state) this.log('attention_health', this.attentionHealth());
    else this.notify({ kind: 'state' });
  }
  status(timeZone = this.timeZone) { return { ...this.settings(), health: this.attentionHealth(), pendingEvents: this.pending(), modelCallsToday: this.dailyCalls(Date.now(), timeZone), actionsThisHour: this.hourlyActions(), memories: this.db.prepare('SELECT count(*) AS n FROM memories').get()!.n, wakes: this.wakes(), pursuits: this.pursuits(), actions: this.actions() }; }

  linkEventSources(ownerId: string, sourceIds: readonly string[]) {
    return this.db.prepare(`INSERT OR IGNORE INTO sources(owner_id, source_id)
      SELECT ?, value FROM json_each(?) WHERE
        (value GLOB 'e:*' AND EXISTS (SELECT 1 FROM events WHERE id=value)) OR
        (value GLOB 'm:*' AND EXISTS (SELECT 1 FROM memories WHERE id=value))
      RETURNING source_id`).all(ownerId, json(sourceIds)).map(row => String(row.source_id));
  }

  /** Cache reuse propagates forgetting from an origin to its copies only. */
  linkEventDerivations(derivedId: string, originIds: readonly string[]) {
    return this.db.prepare(`INSERT OR IGNORE INTO event_derivations(derived_id, origin_id)
      SELECT derived.id, origin.id FROM events derived, json_each(?) ids JOIN events origin ON origin.id=ids.value
      WHERE derived.id=? AND derived.id!=origin.id
      RETURNING origin_id`).all(json(originIds), derivedId).map(row => String(row.origin_id));
  }
}

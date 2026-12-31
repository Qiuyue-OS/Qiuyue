import { encodeChatContent } from '../chat-content.js';
import { bindMessage, projectReceipt, readActionMessage, wrappedQuotes, writeActionMessage, type MessageDispatch } from './messages.js';
import { receiptReader } from './receipts.js';
import { stripForgotten } from './quotes.js';
import type { FailureCategory } from '../attention-health.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Action, EnvironmentEvent } from '../domain.js';
import { parsePersonRef, personRef, requireConversationRef, type PlatformIdentity } from '../identity.js';
import {
  readActionById,
  readActionRow,
  readActions,
  readConversationName,
  readEventRow,
  readLatestActorName,
  readLatestSender,
  recordFilter,
} from './queries.js';
import { declaredMedia, drawingMedia } from './drawing-provenance.js';
import { sentMessageIds, withoutForgottenQuotes } from './quotes.js';
import { actionFingerprint, characters, json, makeId, parse, REST_IDLE_MS, restFollowUpSql, REVIEW_BACKLOG_CAP, REVIEW_LOOKBACK_MS, type StoreNotice } from './schema.js';
import { dayStartMs, DEFAULT_TIME_ZONE } from '../record-format.js';

// A quick follow-up such as “did that send?” can still be about the same attempt.
const CHAT_RETRY_WINDOW_MS = 5 * 60_000;

// Older ledgers have no behavior bit. A conversation alone could be moderation.
// A successful delivery receipt also needs to identify a message in that conversation.
export function legacyChatDelivery(kind: string, conversation: unknown, status: unknown, result: unknown): boolean {
  // Preserve the legacy unqualified "send" even on rows without a conversation or receipt ID.
  return kind === 'send' || Boolean(conversation && status === 'success' && sentMessageIds(result).length);
}

export interface StoreConversationHost {
  readonly db: DatabaseSync;
  transaction<T>(work: () => T): T;
  notify(notice: StoreNotice): void;
  log(kind: string, data: unknown): void;
}

export interface UnknownActionQuery { limit?: number; offset?: number; kind?: string; conversation?: string }
export interface ActionResolutionInput {
  actionId: string;
  status: string;
  reasonCode?: string;
  evidence?: string;
  operator?: string;
}
export const actionResolutionConflict = 'Action does not exist or is no longer unknown. Only unknown actions can be resolved.';
const resolutionReasons = {
  success: ['confirmed_remote_effect', 'duplicate_already_applied'],
  failed: ['confirmed_no_remote_effect', 'rejected_by_remote_before_effect'],
};

export function validateActionResolution(input: ActionResolutionInput) {
  const { actionId, status, evidence = '', operator = 'cli' } = input;
  if (typeof actionId !== 'string' || !actionId.trim()) throw new Error('An action ID is required.');
  if (status !== 'success' && status !== 'failed') throw new Error('Resolution status must be success or failed.');
  const { reasonCode = resolutionReasons[status][0]! } = input;
  if (!resolutionReasons[status].includes(reasonCode)) throw new Error('Invalid reason code for this outcome. Choose ' + resolutionReasons[status].join(' or ') + '.');
  if (typeof evidence !== 'string' || characters(evidence) > 1000) throw new Error('Verification evidence must be a string of up to 1000 characters.');
  if (typeof operator !== 'string' || !operator.trim() || characters(operator) > 64) throw new Error('Operator must be 1–64 characters.');
  return { actionId, status, reasonCode, evidence: evidence.trim(), operator: operator.trim() } as const;
}

// Receipts can predate an App's credential filters. Redact structured fields,
// serialized payloads, authorization headers and configured values on inspection.
const sensitiveField = /token|api[_-]?key|authorization|passw(?:or)?d|secret|cookie|credential|private[_-]?key|session[_-]?key|^(?:key|ticket|skey|pskey|bkn|(?:proxy|www)-authenticate)$/i;
const sensitiveHeaderName = /^(?:(?:set-)?cookie|(?:proxy-)?authorization|(?:x-)?api-key|x-(?:auth|access|session)-token|(?:proxy|www)-authenticate)$/i;
const secretKey = /(?:cookie|authorization|api[_-]?key|passw(?:or)?d|secret|credential|private[_-]?key|session[_-]?key|token|(?:proxy|www)-authenticate)$/i;

const headerCollection = /(?:^|[_-])headers$|^(?:raw|request|response)headers$/i;
const escapes: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const maxDiagnosticDepth = 6;

// Decode one layer only. A diagnostic may use single quotes or end midway
// through a value (even after a backslash), so JSON.parse alone is insufficient.
function quotedField(text: string, start: number) {
  const quote = text[start]!;
  let end = start + 1;
  while (end < text.length && text[end] !== quote && !/[\r\n]/.test(text[end]!)) {
    if (text[end] === '\\' && end + 1 < text.length && !/[\r\n]/.test(text[end + 1]!)) end++;
    end++;
  }
  const closed = text[end] === quote;
  const raw = text.slice(start + 1, end);
  const decoded = raw.replace(/\\(u[\da-fA-F]{4}|["'\\/bfnrt])/g, (_, code: string) =>
    code.length === 5 ? String.fromCharCode(parseInt(code.slice(1), 16)) : escapes[code] ?? code);
  return { start, end: closed ? end + 1 : end, quote, closed, decoded };
}

function nestedDiagnostic(field: ReturnType<typeof quotedField>, secrets: readonly string[] | undefined, depth: number) {
  const { quote, decoded, closed } = field;
  if (!/["'{\[]/.test(decoded)) return;
  // Bound repeated stringification separately from the object nesting limit.
  if (depth >= maxDiagnosticDepth) return quote + '[redacted]' + (closed ? quote : '');
  if (!secrets) return sensitiveHeaderValues(decoded, undefined, depth + 1).length ? '[redacted]' : undefined;
  const clean = redactActionText(decoded, secrets, depth + 1);
  if (clean === decoded) return;
  const escaped = JSON.stringify(clean).slice(1, -1);
  const content = quote === '"' ? escaped : escaped.replace(/\\"/g, '"').replace(/'/g, "\\'");
  return quote + content + (closed ? quote : '');
}

// Track HAR values until their own object closes. Only an unfinished entry in
// a header collection can still have a missing, potentially sensitive name.
function sensitiveHeaderValues(text: string, secrets?: readonly string[], depth = 0) {
  type Frame = { array?: boolean; headers?: boolean; closed?: boolean; named?: boolean; sensitive?: boolean };
  const values: { start: number; end: number; har?: Frame; replacement?: string }[] = [];
  if (!/["']/.test(text)) return values;
  const fields = /[{}\[\]"]|(?<!\w)'/g;
  const separator = /\s*([:,])\s*/y;
  const bare = /[^"'\s,{}\[\]][^,}\]\r\n]*/y;
  const parents: Frame[] = [];
  let frame: Frame = {}, headersAt = -1;
  let match;
  while ((match = fields.exec(text))) {
    const token = match[0];
    if (token === '{' || token === '[') {
      parents.push(frame);
      frame = { array: token === '[', headers: match.index === headersAt || (frame.array && frame.headers) };
      continue;
    }
    if (token === '}' || token === ']') {
      frame.closed = token === '}';
      frame = parents.pop() ?? {};
      continue;
    }
    const key = quotedField(text, match.index);
    fields.lastIndex = key.end;
    const nested = nestedDiagnostic(key, secrets, depth);
    if (nested) values.push({ start: key.start, end: key.end, replacement: nested });
    if (!key.closed) continue;
    separator.lastIndex = key.end;
    const delimiter = separator.exec(text)?.[1];
    if (!delimiter) continue;
    const pair = delimiter === ',';
    const field = key.decoded.trim();
    if (pair && !sensitiveHeaderName.test(field)) continue;
    const start = separator.lastIndex;
    if (!pair && headerCollection.test(field)) headersAt = start;
    const literal = /["']/.test(text[start] ?? '') ? quotedField(text, start) : undefined;
    bare.lastIndex = start;
    const value = literal?.decoded ?? bare.exec(text)?.[0];
    if (value === undefined) continue;
    fields.lastIndex = literal?.end ?? bare.lastIndex;
    if (pair || secretKey.test(field)) {
      // A bare Cookie or Digest header can have multiple comma-separated parts.
      if (!pair && sensitiveHeaderName.test(field) && !literal) {
        while (fields.lastIndex < text.length && !/[\]}\r\n]/.test(text[fields.lastIndex]!)) fields.lastIndex++;
      }
      values.push({ start, end: fields.lastIndex, replacement: '"[redacted]"' });
    } else {
      if (/^(name|key)$/i.test(field)) {
        if (sensitiveHeaderName.test(value.trim())) frame.sensitive = true;
        if (literal?.closed && value.trim()) frame.named = true;
      }
      const har = /^(value|val)$/i.test(field) ? frame : undefined;
      const replacement = literal && nestedDiagnostic(literal, secrets, depth);
      if (har || replacement) values.push({ start, end: fields.lastIndex, har, replacement });
    }
  }
  return values.flatMap(({ start, end, har, replacement }) => {
    if (har && (har.sensitive || (har.headers && !har.closed && !har.named))) replacement = '"[redacted]"';
    return replacement === undefined ? [] : [{ start, end, replacement }];
  });
}

export function containsSensitiveHeaderPattern(text: string) {
  return sensitiveHeaderValues(text).length > 0;
}

export function redactHeaderFragments(text: string, secrets: readonly string[] = [], depth = 0) {
  let clean = '', from = 0;
  for (const { start, end, replacement } of sensitiveHeaderValues(text, secrets, depth)) {
    clean += text.slice(from, start) + replacement;
    from = end;
  }
  return clean + text.slice(from);
}

// In valid JSON every colon outside a string introduces one object member.
// JSON.parse drops earlier duplicate members, which may contain credentials.
function jsonMemberCount(text: string) {
  let count = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') count++;
  }
  return count;
}

export function redactActionText(text: string, secrets: readonly string[], depth = 0): string {
  if (/^\s*[\[{]/.test(text)) {
    // The entire serialized value may itself be a configured credential.
    if (secrets.includes(text.trim())) return '[redacted]';
    try {
      const parsed = JSON.parse(text);
      if (depth >= maxDiagnosticDepth) return '[redacted]';
      const clean = json(redactActionPayload(parsed, secrets, depth + 1));
      if (clean === text || clean !== json(parsed)) return clean;
      // Preserve whitespace and escapes only if parsing kept every member.
      return jsonMemberCount(text) === jsonMemberCount(clean) ? text : clean;
    } catch (error) {
      // Plain text can start with a bracket. Never fall back to the original
      // payload if a valid but deeply nested receipt failed to serialize.
      if (!(error instanceof SyntaxError)) return '[redacted]';
    }
  }
  text = redactHeaderFragments(text, secrets, depth);
  // Header values can contain several credentials separated by spaces, commas or semicolons.
  text = text.replace(/(\b(?:(?:set-)?cookie|(?:proxy-)?authorization|(?:proxy|www)-authenticate)(?!["'][ \t]*:[ \t]*["'])["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi, '$1[redacted]');
  for (const value of secrets) if (value) text = text.replaceAll(value, '[redacted]');
  return text
    .replace(/\b(?:Bearer|Basic|Digest)\s+[^\r\n]+/gi, '[redacted]')
    .replace(/(\b(?:[\w-]*token|api[_-]?key|password|secret)(?!["']\s*:\s*["'])["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1[redacted]')
    .replace(/(:\/\/)[^/\s@]+@/g, '$1[redacted]@');
}
export function redactActionPayload(value: unknown, secrets: readonly string[], encodedDepth = 0): unknown {
  function visit(item: unknown, depth: number, inHeaders = false): unknown {
    if (depth > 32) return '[redacted]';
    if (typeof item === 'string') return redactActionText(item, secrets, encodedDepth);
    if (Array.isArray(item)) {
      // Fetch tuples can have structured values. Node rawHeaders alternate names
      // and strings. In other lists only trust an explicit HTTP header name.
      const pairs = item.length === 2 || (item.length % 2 === 0 && item.every(part => typeof part === 'string'));
      return item.map((part, i) => {
        const name = item[i - 1];
        if (typeof name === 'string' && (sensitiveHeaderName.test(name.trim()) || (pairs && i % 2 === 1 && sensitiveField.test(name)))) return '[redacted]';
        return visit(part, depth + 1, inHeaders);
      });
    }
    if (!item || typeof item !== 'object') return item;
    const entries = Object.entries(item);
    const sensitive = entries.some(([key, name]) => /^(name|key)$/i.test(key) && typeof name === 'string' && sensitiveField.test(name.trim()));
    const headerEntry = inHeaders && entries.some(([key]) => /^(value|val)$/i.test(key));
    return Object.fromEntries(entries.map(([key, part]) => {
      // In a header entry "key" is the label. Elsewhere it may be a credential.
      const label = headerEntry && /^key$/i.test(key) && typeof part === 'string';
      const hide = (!label && sensitiveField.test(key)) || (sensitive && /^(value|val)$/i.test(key));
      return [redactActionText(key, secrets, encodedDepth), hide ? '[redacted]' : visit(part, depth + 1, headerCollection.test(key))];
    }));
  }
  return visit(value, 0);
}

/** Keep IDs and outcome metadata intact even when a short credential occurs
 * in a field name or an ID. Only the receipt, conversation and dedup key are free text. */
export function redactActionRecord<T extends { args: unknown; result: unknown; key?: string; conversation?: string }>(action: T, secrets: readonly string[]) {
  return {
    ...action,
    ...(action.key ? { key: redactActionText(action.key, secrets) } : {}),
    args: redactActionPayload(action.args, secrets),
    result: redactActionPayload(action.result, secrets),
    ...(action.conversation ? { conversation: redactActionText(action.conversation, secrets) } : {}),
  };
}

export function redactStatusActions<T extends { actions: Action[] }>(status: T, readSecrets: () => readonly string[]) {
  if (!status.actions?.length) return status;
  let secrets: readonly string[];
  try { secrets = readSecrets(); }
  catch {
    // A damaged credential file must not prevent a pause or disclose a receipt.
    return { ...status, actions: status.actions.map(({ id, kind, status, createdAt }) => ({ id, kind, status, createdAt })) };
  }
  return { ...status, actions: status.actions.map(action => redactActionRecord(action, secrets)) };
}

export function readQuarantinedEvents(db: DatabaseSync, secrets: readonly string[]) {
  const clean = (value: string) => redactActionText(value, secrets);
  const rows = db.prepare(`SELECT id,at,quarantined_at,failure_attempts,failure_category,conversation_ref,kind,text
    FROM events WHERE status='quarantined' ORDER BY quarantined_at DESC,rowid DESC`).all();
  return { items: rows.map(row => {
    const conversation = row.conversation_ref ? String(row.conversation_ref) : null;
    const name = conversation && readConversationName(db, conversation);
    return {
      id: String(row.id), at: Number(row.at), quarantinedAt: Number(row.quarantined_at),
      attempts: Number(row.failure_attempts), category: row.failure_category as FailureCategory,
      conversation: conversation && clean(conversation), conversationName: name ? clean(name) : null,
      kind: clean(String(row.kind)), preview: [...clean(String(row.text))].slice(0, 200).join(''),
    };
  }) };
}

export function actionPageBounds(limit = 20, offset = 0) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Action limit must be an integer from 1 to 100.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Action offset must be a nonnegative integer.');
  return { limit, offset };
}

/** Shared by the control plane and the read-only WebUI. Never return full arguments on a list page. */
export function readUnknownActions(db: DatabaseSync, query: UnknownActionQuery = {}, secrets: readonly string[] = []) {
  const { kind, conversation } = query;
  const { limit, offset } = actionPageBounds(query.limit, query.offset);
  const filters = ["status='unknown'"];
  const params: string[] = [];
  if (kind !== undefined) { filters.push('kind=?'); params.push(kind); }
  if (conversation !== undefined) { filters.push('conversation=?'); params.push(conversation); }
  const where = filters.join(' AND ');
  const total = Number(db.prepare('SELECT count(*) AS n FROM actions WHERE ' + where).get(...params)!.n);
  const items = db.prepare('SELECT id,kind,conversation,created_at,result FROM actions WHERE ' + where + ' ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?')
    .all(...params, limit, offset).map(row => {
      const result = row.result ? parse<{ message?: unknown; reason?: unknown; error?: unknown } | null>(row.result) : null;
      const message = result?.message ?? result?.reason ?? result?.error;
      const resultSummary = typeof message === 'string' ? redactActionText(message, secrets).slice(0, 240) : 'Outcome unconfirmed';
      const chat = row.conversation ? String(row.conversation) : undefined;
      const name = chat && readConversationName(db, chat);
      return {
        id: String(row.id), kind: String(row.kind), status: 'unknown' as const, createdAt: Number(row.created_at), resultSummary,
        ...(chat ? { conversation: redactActionText(chat, secrets) } : {}),
        ...(name ? { conversationName: redactActionText(name, secrets) } : {}),
      };
    });
  return { items, total, limit, offset };
}

export function readActionDetail(db: DatabaseSync, actionId: string, secrets: readonly string[] = []) {
  const action = readActionById(db, actionId);
  if (!action) return;
  const triggerEventIds = db.prepare('SELECT event_id FROM action_triggers WHERE action_id=? ORDER BY rowid').all(actionId).map(row => String(row.event_id));
  // A read-only viewer may open an older v2 database before the daemon adds the table.
  const hasAudit = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_resolutions'").get();
  const resolutions = hasAudit ? db.prepare('SELECT * FROM action_resolutions WHERE action_id=? ORDER BY resolved_at,rowid').all(actionId).map(row => ({
    id: String(row.id), actionId, beforeStatus: String(row.before_status), afterStatus: String(row.after_status),
    reasonCode: String(row.reason_code), resolvedAt: Number(row.resolved_at), operator: redactActionText(String(row.operator), secrets),
    evidence: redactActionText(String(row.evidence), secrets),
  })) : [];
  const { key: _key, ...visible } = action;
  return {
    action: redactActionRecord(visible, secrets),
    triggerEventIds, resolutions,
  };
}

/** Conversation records, activity queries, action ledger (ADR-0008), and rate/call budgets. */
export class ConversationStore {
  constructor(private readonly host: StoreConversationHost) {}
  private get db() { return this.host.db; }

  latestGroupMessage(conversation: string): string | undefined {
    const row = this.db.prepare(`SELECT coalesce(json_extract(source,'$.messageId'), json_extract(payload,'$.message_id')) AS message_id FROM events WHERE conversation_ref=? AND kind='message' ORDER BY at DESC,rowid DESC LIMIT 1`).get(conversation);
    return row?.message_id == null ? undefined : String(row.message_id);
  }

  /** Conversations with messages from others that review has not read yet, bounded by lookback window and per-conversation cap. */
  reviewBacklog(now = Date.now(), lookbackMs = REVIEW_LOOKBACK_MS, perConversationCap = REVIEW_BACKLOG_CAP, ignoredActors: readonly string[] = []): { conversation: string; messages: number; since: number }[] {
    const ignoreClause = ignoredActors.length ? ` AND (actor_ref IS NULL OR actor_ref NOT IN (${ignoredActors.map(() => '?').join(',')}))` : '';
    return this.db.prepare(`WITH marks AS (SELECT key AS conversation, value AS at FROM json_each((SELECT value FROM settings WHERE key='reviewMarks'))),
      unread AS (
        SELECT e.conversation_ref AS conversation, e.at AS at,
          ROW_NUMBER() OVER (PARTITION BY e.conversation_ref ORDER BY e.at DESC, e.rowid DESC) AS rn
        FROM events e
        LEFT JOIN marks m ON m.conversation = e.conversation_ref
        WHERE e.kind='message' AND e.status NOT IN ('quarantined','dismissed') AND e.conversation_ref IS NOT NULL AND json_extract(e.source,'$.own')=0 AND coalesce(json_extract(e.source,'$.attention'),'')!='transport'${ignoreClause}
          AND e.at >= max(coalesce(m.at, 0), ?)
      )
      SELECT conversation, count(*) AS messages, min(at) AS since
      FROM unread WHERE rn <= ?
      GROUP BY conversation ORDER BY messages DESC`).all(...ignoredActors, now - lookbackMs, perConversationCap)
      .map(row => ({ conversation: String(row.conversation), messages: Number(row.messages), since: Number(row.since) }));
  }

  /** People with an impression who spoke in these conversations since the given times, and no later than until where one is given, latest first. */
  impressionsIn(chats: { conversation: string; since: number; until?: number }[], limit: number): string[] {
    const last = new Map<string, number>();
    for (const chat of chats) {
      const filter = recordFilter(chat.conversation);
      for (const row of this.db.prepare(`SELECT actor_ref AS person, max(at) AS at FROM events WHERE ${filter.events} AND kind='message' AND at>=? AND at<=? AND json_extract(source,'$.own')=0 AND EXISTS (SELECT 1 FROM memories WHERE active=1 AND kind='impression' AND scope='person:'||events.actor_ref) GROUP BY person`).all(filter.target, chat.since, chat.until ?? Number.MAX_SAFE_INTEGER)) {
        const person = String(row.person);
        last.set(person, Math.max(last.get(person) ?? 0, Number(row.at)));
      }
    }
    return [...last].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([person]) => person);
  }

  /** A page of one conversation from a time on: messages and notices, with this account's completed actions there. Events sharing the last time stay together. */
  conversationRecord(conversation: string, from: number, limit: number, until = Number.MAX_SAFE_INTEGER): { events: EnvironmentEvent[]; actions: Action[]; complete: boolean } {
    const filter = recordFilter(conversation);
    const edge = this.db.prepare(`SELECT at FROM events WHERE ${filter.events} AND at>=? AND at<=? ORDER BY at,rowid LIMIT 1 OFFSET ?`).get(filter.target, from, until, limit - 1);
    const end = edge ? Number(edge.at) : until;
    return {
      events: this.db.prepare(`SELECT * FROM events WHERE ${filter.events} AND at>=? AND at<=? ORDER BY at,rowid`).all(filter.target, from, end).map(readEventRow),
      actions: this.db.prepare(`SELECT * FROM actions WHERE ${filter.actions} AND created_at>=? AND created_at<=? ORDER BY created_at`).all(filter.target, from, end).map(readActionRow),
      complete: !edge,
    };
  }

  /** The latest items of one conversation containing a phrase or written by one person. */
  conversationMatches(conversation: string, limit: number, match: { query?: string; person?: string }): { events: EnvironmentEvent[]; actions: Action[] } {
    const filter = recordFilter(conversation);
    const query = match.query?.toLowerCase();
    if (match.person && match.person !== 'self' && !parsePersonRef(match.person)) throw new Error('Use self or a canonical person reference.');
    const identity = requireConversationRef(conversation);
    const mine = match.person === 'self' || identity && match.person === personRef(identity.platform, identity.accountId);
    const events = mine ? [] : this.db.prepare(`SELECT * FROM events WHERE ${filter.events}${query ? ' AND instr(lower(text),?)>0' : ''}${match.person ? ' AND actor_ref=?' : ''} ORDER BY at DESC,rowid DESC LIMIT ?`).all(filter.target, ...(query ? [query] : []), ...(match.person ? [match.person] : []), limit).map(readEventRow);
    const actions = match.person && !mine ? [] : this.db.prepare(`SELECT * FROM actions WHERE ${filter.actions}${query ? ' AND instr(lower(args),?)>0' : ''} ORDER BY created_at DESC LIMIT ?`).all(filter.target, ...(query ? [query] : []), limit).map(readActionRow);
    return { events: events.reverse(), actions: actions.reverse() };
  }

  /** The message a reply or reaction points at, when it is still retained. */
  messageById(conversation: string, messageId: string | number): EnvironmentEvent | undefined {
    const filter = recordFilter(conversation);
    const textId = String(messageId);
    const numericId = Number(messageId);
    const row = Number.isSafeInteger(numericId) && String(numericId) === textId
      ? this.db.prepare(`SELECT * FROM events WHERE ${filter.events} AND kind='message' AND (json_extract(source,'$.messageId')=? OR (json_extract(source,'$.messageId') IS NULL AND json_extract(payload,'$.message_id')=?)) ORDER BY at DESC LIMIT 1`).get(filter.target, textId, numericId)
      : this.db.prepare(`SELECT * FROM events WHERE ${filter.events} AND kind='message' AND json_extract(source,'$.messageId')=? ORDER BY at DESC LIMIT 1`).get(filter.target, textId);
    return row ? readEventRow(row) : undefined;
  }

  private sentReceipts(messageId: string | number, account: PlatformIdentity, conversation?: string) {
    const prefix = `${account.platform}:${encodeURIComponent(account.accountId)}:`;
    if (conversation !== undefined && !conversation.startsWith(prefix)) return [];
    return receiptReader(this.db).find(String(messageId), 'success', { conversation, prefix });
  }

  sentMessage(messageId: string | number, account: PlatformIdentity, conversation?: string): boolean {
    return this.sentReceipts(messageId, account, conversation).length > 0;
  }

  /** Return canonical `source_ids` recorded on successful send actions matching a sent message ID within `account` (and optional `conversation`). */
  sentMessageSources(messageId: string | number, account: PlatformIdentity, conversation?: string): string[] {
    const sources = new Set<string>();
    for (const row of this.sentReceipts(messageId, account, conversation)) {
      if (typeof row.source_ids !== 'string') continue;
      for (const id of parse<string[]>(row.source_ids)) {
        if (typeof id === 'string' && id) sources.add(id);
      }
    }
    return [...sources];
  }

  latestSender(person: string) { return readLatestSender(this.db, person); }
  latestActorName(person: string) { return readLatestActorName(this.db, person); }
  conversationName(conversation: string) { return readConversationName(this.db, conversation); }

  actions(limit = 20): Action[] { return readActions(this.db, limit); }
  actionById(actionId: string): Action | undefined { return readActionById(this.db, actionId); }
  listUnknownActions(query?: UnknownActionQuery, secrets?: readonly string[]) { return readUnknownActions(this.db, query, secrets); }
  inspectActionRedacted(actionId: string, secrets?: readonly string[]) { return readActionDetail(this.db, actionId, secrets); }

  /** Only the audit table can attest to an operator decision. Never trust a tool's own result for this. */
  actionResolutionSummaries(ids: string[]) {
    if (!ids.length) return [];
    return this.db.prepare(`SELECT a.id,a.kind,a.created_at,a.status,r.reason_code FROM actions a
      JOIN action_resolutions r ON r.action_id=a.id AND r.after_status=a.status WHERE a.id IN (SELECT value FROM json_each(?))`)
      .all(json(ids)).map(row => ({
        id: String(row.id), kind: String(row.kind), createdAt: Number(row.created_at),
        status: row.status as 'success' | 'failed', resolvedByOperator: true, reasonCode: String(row.reason_code),
      }));
  }

  resolveUnknownAction(input: ActionResolutionInput, secrets: readonly string[] = []) {
    const { actionId, status, reasonCode, evidence, operator } = validateActionResolution(input);
    return this.host.transaction(() => {
      const row = this.db.prepare("SELECT result FROM actions WHERE id=? AND status='unknown'").get(actionId);
      const receipt = row?.result ? parse<unknown>(row.result) : null;
      const redacted = receipt && typeof receipt === 'object' && 'redacted' in receipt && receipt.redacted === true;
      const resolution = { id: makeId('resolution'), afterStatus: status, reasonCode, resolvedAt: Date.now(), operator: redactActionText(operator, secrets) };
      const result = redacted ? { redacted: true } : { originalResult: redactActionPayload(receipt, secrets), resolution };
      const updated = this.db.prepare("UPDATE actions SET status=?,result=? WHERE id=? AND status='unknown'").run(status, json(result), actionId);
      if (updated.changes !== 1) throw new Error(actionResolutionConflict);
      this.db.prepare("INSERT INTO action_resolutions(id,action_id,before_status,after_status,reason_code,evidence,operator,resolved_at) VALUES (?,?,'unknown',?,?,?,?,?)")
        .run(resolution.id, actionId, status, reasonCode, redacted ? '[redacted]' : redactActionText(evidence, secrets), resolution.operator, resolution.resolvedAt);
      this.host.log('action_resolved', { actionId, beforeStatus: 'unknown', afterStatus: status, reasonCode, operator: resolution.operator });
      const action = this.actionById(actionId)!;
      this.host.notify({ kind: 'action', action });
      return { actionId, status, resolution };
    });
  }

  /** Processed non-own events that triggered a completed action, in chronological order. */
  actionTriggers(actionId: string): EnvironmentEvent[] {
    return this.db.prepare("SELECT e.* FROM action_triggers t JOIN events e ON e.id=t.event_id WHERE t.action_id=? AND e.status='processed' AND coalesce(json_extract(e.source,'$.own'),0)=0 ORDER BY e.at,e.rowid").all(actionId).map(readEventRow);
  }

  /** Latest processed non-own chat events in one conversation up to a timestamp, for seeding historical turns after a context reset. */
  recentConversationEvents(conversation: string, beforeAt: number, limit: number): EnvironmentEvent[] {
    const filter = recordFilter(conversation);
    return this.db.prepare(`SELECT * FROM events WHERE ${filter.events} AND status='processed' AND at<=? AND coalesce(json_extract(source,'$.own'),0)=0 ORDER BY at DESC,rowid DESC LIMIT ?`).all(filter.target, beforeAt, limit).reverse().map(readEventRow);
  }

  /** Recent messages in one conversation strictly before a timestamp within a lookback window, for two-stage recall context. */
  recentMessages(conversation: string, beforeAt: number, sinceAt: number, limit: number): EnvironmentEvent[] {
    const filter = recordFilter(conversation);
    return this.db.prepare(`SELECT * FROM events WHERE ${filter.events} AND kind='message' AND at<? AND at>=? ORDER BY at DESC,rowid DESC LIMIT ?`).all(filter.target, beforeAt, sinceAt, limit).reverse().map(readEventRow);
  }

  lastSuccessfulAction(kind: string): Action | undefined {
    const row = this.db.prepare("SELECT * FROM actions WHERE kind=? AND status='success' ORDER BY created_at DESC LIMIT 1").get(kind);
    return row ? readActionRow(row) : undefined;
  }

  /** Filtered read-only query over recorded actions, scoped by explicit `kinds` or `kindPrefix`. */
  queryActions(filter: {
    kinds?: readonly string[];
    kindPrefix?: string;
    status?: Action['status'];
    since?: number;
    until?: number;
    limit?: number;
    order?: 'asc' | 'desc';
  }): Action[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.kinds !== undefined) {
      if (filter.kinds.length === 0) return [];
      clauses.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
      params.push(...filter.kinds);
    } else if (filter.kindPrefix !== undefined) {
      clauses.push('substr(kind, 1, ?) = ?');
      params.push(filter.kindPrefix.length, filter.kindPrefix);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.since !== undefined) {
      clauses.push('created_at >= ?');
      params.push(filter.since);
    }
    if (filter.until !== undefined) {
      clauses.push('created_at <= ?');
      params.push(filter.until);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const dir = filter.order === 'asc' ? 'ASC' : 'DESC';
    const limitSql = filter.limit !== undefined ? ' LIMIT ?' : '';
    if (filter.limit !== undefined) params.push(Math.max(0, Math.floor(filter.limit)));
    return this.db
      .prepare(`SELECT * FROM actions ${where} ORDER BY created_at ${dir}, rowid ${dir}${limitSql}`)
      .all(...params)
      .map(readActionRow);
  }

  /** Latest time each kind was experienced: a read-only tool call leaves an event but no action, and an external action a successful entry in the ledger but no event. */
  lastExperienced(kinds: string[]): Record<string, number> {
    if (!kinds.length) return {};
    const marks = kinds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT kind, max(at) AS at FROM (SELECT kind, at FROM events WHERE status NOT IN ('quarantined','dismissed') AND kind IN (${marks}) UNION ALL SELECT kind, created_at AS at FROM actions WHERE status='success' AND kind IN (${marks})) GROUP BY kind`).all(...kinds, ...kinds);
    return Object.fromEntries(rows.map(row => [String(row.kind), Number(row.at)]));
  }

  beginAction(key: string, kind: string, args: Record<string, unknown>, sources: string[], triggers: string[] = [], hourlyLimit?: number | null, conversation?: string, chatAction?: boolean, message?: MessageDispatch, mediaFields?: ReadonlySet<string>): { action: Action; fresh: boolean } {
    if (conversation) requireConversationRef(conversation);
    return this.host.transaction(() => {
      const fingerprint = actionFingerprint(kind, args);
      const existing = this.db.prepare('SELECT * FROM actions WHERE action_key=?').get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('The same action key cannot be used for different actions.');
        return { action: readActionRow(existing), fresh: false };
      }
      // An independent message in the target conversation can prompt the same reply again.
      // Keep replays, in-flight dispatches and unconfirmed non-chat writes tied to their receipt.
      const target = (message ? message.effect === 'send' : chatAction) ? conversation : undefined;
      const prior = this.db.prepare(`WITH triggers(id) AS (SELECT value FROM json_each(:triggers))
        SELECT a.* FROM actions a WHERE a.fingerprint=:fingerprint AND a.status IN ('pending','unknown','success')
          AND (a.status='pending'
            OR (a.status='unknown' AND (a.chat_action IS NOT 1 OR a.conversation IS NOT :target OR NOT EXISTS (
              SELECT 1 FROM events WHERE id IN triggers AND conversation_ref=:target AND kind='message'
                AND json_extract(source,'$.own')=0 AND received_at >= a.created_at + :retryWindow)))
            OR EXISTS (SELECT 1 FROM action_triggers WHERE action_id=a.id AND event_id IN triggers))
        LIMIT 1`).get({ fingerprint, triggers: json(triggers), target: target ?? null, retryWindow: CHAT_RETRY_WINDOW_MS });
      if (prior) return { action: readActionRow(prior), fresh: false };
      if (hourlyLimit != null && this.hourlyActions() >= hourlyLimit) throw new Error('The external action rate limit has been reached.');
      const actionId = makeId('a');
      // The fingerprint keeps the call as made; the ledger keeps it without the words of a forgotten message it quotes.
      const meta = bindMessage(message, conversation);
      const stripped = meta && stripForgotten(this.db, conversation, meta.instance, args, meta.quotes);
      const kept = meta ? stripped?.kept ?? args : withoutForgottenQuotes(this.db, conversation, args) ?? args;
      if (meta) {
        chatAction = meta.effect !== 'other';
        if (stripped) meta.quotes = stripped.remaining;
        writeActionMessage(this.db, actionId, meta);
      }
      const media = mediaFields ? [...declaredMedia(kept, mediaFields)] : drawingMedia(kept);
      this.db.prepare(`INSERT INTO actions(id,action_key,fingerprint,kind,args,source_ids,status,result,
        created_at,conversation,chat_action,media_refs,chat_content) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(actionId, key, fingerprint, kind, json(kept), json(sources), 'pending', null, Date.now(), conversation ?? null,
          chatAction === undefined ? null : Number(chatAction), mediaFields ? json(media) : null,
          meta?.effect === 'send' && !stripped ? encodeChatContent(message?.content, 'outgoing') : null);
      for (const work of media) this.db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run(actionId, work);
      for (const trigger of triggers) this.db.prepare('INSERT OR IGNORE INTO action_triggers VALUES (?,?)').run(actionId, trigger);
      const action = readActionRow(this.db.prepare('SELECT * FROM actions WHERE id=?').get(actionId)!);
      this.host.notify({ kind: 'action', action }); return { action, fresh: true };
    });
  }

  /** A wrapper can discover its actual delivery operation only immediately before dispatch. */
  markChatDispatch(actionId: string, binding?: MessageDispatch, chat?: string, params?: Record<string, unknown>) {
    if (!binding) {
      this.db.prepare("UPDATE actions SET chat_action=1 WHERE id=? AND status='pending'").run(actionId);
      return;
    }
    this.host.transaction(() => {
      const row = this.db.prepare("SELECT args,conversation FROM actions WHERE id=? AND status='pending' AND coalesce(json_extract(result,'$.redacted'),0)=0").get(actionId);
      if (!row) throw new Error('Message dispatch is no longer pending.');
      const conversation = chat ?? (row.conversation == null ? undefined : String(row.conversation));
      const metadata = bindMessage(binding, conversation)!;
      const args = parse<Record<string, unknown>>(row.args);
      metadata.quotes = wrappedQuotes(metadata.quotes, params, args);
      const stripped = stripForgotten(this.db, conversation, metadata.instance, args, metadata.quotes);
      if (stripped) metadata.quotes = stripped.remaining;
      writeActionMessage(this.db, actionId, metadata);
      this.db.prepare('UPDATE actions SET chat_action=?,conversation=?,args=?,chat_content=? WHERE id=?')
        .run(Number(metadata.effect !== 'other'), conversation ?? null, stripped ? json(stripped.kept) : row.args!,
          metadata.effect === 'send' && !stripped ? encodeChatContent(binding.content, 'outgoing') : null, actionId);
    });
  }

  finishAction(actionId: string, status: Action['status'], result: unknown, conversation?: string, binding?: MessageDispatch) {
    // Never execute an App callback with a database write transaction open.
    let receipt: ReturnType<typeof projectReceipt> | undefined;
    try { if (binding && status !== 'failed') receipt = projectReceipt(binding, result); }
    catch {
      // Do not store a potentially unredactable copy if its projection failed.
      result = { redacted: true };
      this.host.log('app_error', { instance: binding?.instance, message: 'Invalid message receipt projection.' });
    }
    const commit = () => this.commitOutcome(actionId, status, result, conversation, binding, receipt);
    return this.db.isTransaction ? commit() : this.host.transaction(commit);
  }

  private commitOutcome(actionId: string, status: Action['status'], result: unknown, conversation?: string,
    binding?: MessageDispatch, receipt?: ReturnType<typeof projectReceipt>) {
    const existing = this.db.prepare('SELECT args,result,conversation FROM actions WHERE id=?').get(actionId);
    const redacted = existing?.result && parse<{ redacted?: boolean }>(existing.result)?.redacted;
    const chat = conversation ?? (existing?.conversation == null ? undefined : String(existing.conversation));
    const saved = readActionMessage(this.db, actionId);
    const meta = binding ? bindMessage(binding, chat) : saved;
    let kept: unknown = redacted ? { redacted: true } : result;
    if (meta && !redacted) {
      meta.quotes = saved?.quotes ?? [];
      if (receipt) {
        const stripped = stripForgotten(this.db, chat, meta.instance, result, receipt.quotes);
        if (stripped) kept = stripped.kept;
        meta.resultQuotes = stripped?.remaining ?? receipt.quotes;
        meta.ids = [...(receipt.ids ?? [])];
      }
    } else if (!redacted) {
      kept = withoutForgottenQuotes(this.db, chat, result, existing ? parse<unknown>(existing.args) : undefined) ?? result;
    }
    // A late callback must not overwrite an audited resolution.
    const updated = this.db.prepare(`UPDATE actions SET status=?,result=?,conversation=coalesce(?,conversation)
      WHERE id=? AND NOT EXISTS (SELECT 1 FROM action_resolutions WHERE action_id=actions.id)`)
      .run(status, json(kept), conversation ?? null, actionId);
    if (!updated.changes) return;
    if (meta && !redacted) {
      writeActionMessage(this.db, actionId, meta);
      this.db.prepare('UPDATE actions SET chat_action=? WHERE id=?').run(Number(meta.effect !== 'other'), actionId);
    }
    const action = this.actionById(actionId);
    // Only renew an existing interruption. Saying goodnight cannot undo resume_rest,
    // whichever tool ran first. Unknown outcomes and administrative actions do not count.
    if (!redacted && status === 'success' && action?.conversation
      && (action.chatAction ?? legacyChatDelivery(action.kind, action.conversation, status, kept))) {
      // Debounce or inference can outlast the deadline even for an on-time follow-up.
      this.db.prepare(`UPDATE rest_attention SET expires_at=? WHERE conversation=?
        AND (expires_at>? OR EXISTS (
          SELECT 1 FROM action_triggers t JOIN events ON events.id=t.event_id
          WHERE t.action_id=? AND events.conversation_ref=rest_attention.conversation
            AND (events.id=rest_attention.event_id OR ${restFollowUpSql})
        ))`).run(Date.now() + REST_IDLE_MS, action.conversation, action.createdAt, action.id);
    }
    this.host.log('action_result', { id: actionId, status });
    if (action) this.host.notify({ kind: 'action', action });
  }

  hourlyActions(now = Date.now()) { return Number(this.db.prepare('SELECT count(*) AS n FROM actions WHERE created_at>?').get(now - 3_600_000)!.n); }
  dailyCalls(now = Date.now(), timeZone = DEFAULT_TIME_ZONE) { return Number(this.db.prepare('SELECT count(*) AS n FROM calls WHERE at>=?').get(dayStartMs(now, timeZone))!.n); }
  chargeCall(runId: string, limit: number | null, timeZone = DEFAULT_TIME_ZONE) {
    return this.host.transaction(() => {
      if (limit !== null && this.dailyCalls(Date.now(), timeZone) >= limit) throw new Error('The daily model call budget has been exhausted.');
      const callId = makeId('call');
      this.db.prepare('INSERT INTO calls VALUES (?,?,?)').run(callId, Date.now(), runId);
      return callId;
    });
  }
}

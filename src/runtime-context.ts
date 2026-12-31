import { impressionPriority } from './memory-visibility.js';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { textTokens } from './context.js';
import { isDevelopment, type Action, type Memory } from './domain.js';
import type { DevelopmentLimits, Store } from './store.js';
import { characters } from './store/schema.js';
import { linkedPersonScopes, type PersonLinkEdge } from './store/person-links.js';
import { redactActionPayload } from './store/conversations.js';

/** Provenance and deduplication metadata stay in SQLite, available through inspect_actions(id). */
export function actionSummary(action: Action, previewLength = 2000, secrets: readonly string[] = []) {
  const preview = (raw: unknown) => {
    const value = redactActionPayload(raw, secrets);
    const text = JSON.stringify(value);
    return text && text.length > previewLength ? { preview: text.slice(0, previewLength), truncated: true } : value;
  };
  return { id: action.id, kind: action.kind, args: preview(action.args), status: action.status, result: preview(action.result), createdAt: action.createdAt };
}

export type RuntimeSnapshot = Record<string, unknown>;

/** Count full entries before title-only presentation or redaction, with a separate limit per kind and scope. */
export function developmentBudgets(entries: Memory[], { scopeChars: limit, entryChars }: DevelopmentLimits) {
  const totals = new Map<string, { kind: string; scope: string; used: number }>();
  for (const { kind, scope, content } of entries) {
    if (!scope || !isDevelopment(kind)) continue;
    const key = `${kind}:${scope}`;
    const total = totals.get(key) ?? { kind, scope, used: 0 };
    total.used += characters(content);
    totals.set(key, total);
  }
  return [...totals.values()].flatMap(total => {
    const remaining = Math.max(0, limit - total.used);
    return remaining < entryChars ? [{ ...total, remaining, limit }] : [];
  });
}

/** At most ten older unresolved attempts accompany the recent window. Already
 * shown unknowns still receive a correction when they fall outside both windows.
 * Optional `perKindCap` bounds repetitive non-unknown completed actions of a single
 * kind so housekeeping tools cannot crowd out recent chat actions or flood runtime_data. */
export function runtimeActions(
  store: Store,
  shown?: RuntimeSnapshot,
  secrets: readonly string[] = [],
  perKindCap?: (action: Action) => number | undefined,
) {
  let recent: Action[];
  if (perKindCap) {
    const candidates = store.actions(30);
    const counts = new Map<string, number>();
    recent = [];
    for (const action of candidates) {
      if (action.status !== 'unknown' && action.status !== 'pending') {
        const cap = perKindCap(action);
        if (cap !== undefined) {
          const used = counts.get(action.kind) ?? 0;
          if (used >= cap) continue;
          counts.set(action.kind, used + 1);
        }
      }
      recent.push(action);
      if (recent.length >= 10) break;
    }
  } else {
    recent = store.actions(10);
  }
  const ids = new Set(recent.map(action => action.id));
  const unresolved = store.queryActions({ status: 'unknown', limit: 20 })
    .filter(action => !ids.has(action.id)).slice(0, 10);
  const previous = (shown?.actualActions ?? []) as Pick<Action, 'id' | 'status'>[];
  for (const action of previous) if (action.status === 'unknown') ids.add(action.id);
  // Use only the public status and reason. A resolution is not a remote receipt.
  const resolutions = store.actionResolutionSummaries([...ids]);
  const resolved = new Set(resolutions.map(action => action.id));
  return [
    ...recent.filter(action => !resolved.has(action.id)).map(action => actionSummary(action, 2000, secrets)),
    ...unresolved.map(action => actionSummary(action, 240, secrets)),
    ...resolutions,
  ];
}

type Entry = { id: string };
type ArrayUpdate = { upsert: Entry[]; removedIds: string[] };
const collections = new Set(['recentEvents', 'recalled', 'actualActions', 'activeCommitmentsAndPlans', 'pursuits', 'myHabits', 'practices', 'impressions', 'impressionIndex']);
/** Memories runtime_data has brought stay in the working context until compaction, so a delta removes one only when it no longer holds. */
const lasting = ['recalled', 'myHabits', 'practices', 'impressions', 'impressionIndex'];

/** Only displayed entries carry evidence. A delta's removedIds reveal no record. */
export function* runtimeEvidence(data: RuntimeSnapshot, scope: 'selection' | 'presentation' | 'archive'): Generator<Entry> {
  const fields = [...lasting];
  if (scope !== 'selection') fields.push('recentEvents');
  // An explicit archive lookup reads prior receipts. Automatic status reminders
  // must not propagate the entire ledger's sources through successive thoughts.
  if (scope === 'archive') fields.push('actualActions');
  for (const key of fields) {
    const items = data[key] as Entry[] | ArrayUpdate | undefined;
    const entries = Array.isArray(items) ? items : items?.upsert;
    if (Array.isArray(entries)) for (const item of entries) if (typeof item?.id === 'string') yield item;
  }
}

/** Recent events come with the observations that bring them; only a snapshot, which stands in for compacted exchanges, lists them. */
const snapshotOnly = new Set(['recentEvents']);

/** A refused prefix can also be present as short quotes in a retained snapshot. */
export function withoutEventPreviews(data: RuntimeSnapshot, omitted: ReadonlySet<string>): RuntimeSnapshot {
  const recent = data.recentEvents;
  if (!omitted.size || !Array.isArray(recent)) return data;
  const keep = recent.filter(event => !omitted.has(event.id));
  return keep.length === recent.length ? data : { ...data, recentEvents: keep };
}
function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${stableValue((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
const equal = (a: unknown, b: unknown) => stableValue(a) === stableValue(b);

/** Keep the warm message prefix intact; only changed fields and records are appended. */
export function runtimeUpdate(current: RuntimeSnapshot, previous?: RuntimeSnapshot): RuntimeSnapshot | undefined {
  if (!previous) return { format: 'snapshot', ...current };
  const changes: RuntimeSnapshot = {};
  // Omitted fields persist in a delta. Clear the last warning once, keeping ordinary snapshots byte-identical.
  if (!current.developmentBudgets && (previous.developmentBudgets as unknown[] | undefined)?.length) changes.developmentBudgets = [];
  for (const [key, value] of Object.entries(current)) {
    if (key === 'now' || snapshotOnly.has(key) || equal(value, previous[key])) continue;
    if (collections.has(key)) {
      const before = new Map(((previous[key] ?? []) as Entry[]).map(item => [item.id, item]));
      const after = value as Entry[];
      const ids = new Set(after.map(item => item.id));
      const update: ArrayUpdate = { upsert: after.filter(item => !equal(item, before.get(item.id))), removedIds: [...before.keys()].filter(id => !ids.has(id)) };
      if (update.upsert.length || update.removedIds.length) changes[key] = update;
    } else changes[key] = value;
  }
  return Object.keys(changes).length ? { format: 'delta', now: current.now, ...changes } : undefined;
}

/**
 * What a delta brings the working context to, from what it already shows. A memory already shown stays as shown while it holds,
 * even when what is said no longer calls it to mind, since its earlier upsert is still in the context; an action keeps its latest outcome.
 */
export function carry(current: RuntimeSnapshot, shown: RuntimeSnapshot, holding: (memoryIds: string[]) => Set<string>): RuntimeSnapshot {
  const view: RuntimeSnapshot = { ...current, recentEvents: shown.recentEvents };
  const held = holding(lasting.flatMap(key => ((shown[key] ?? []) as Entry[]).map(item => item.id)));
  for (const key of lasting) {
    const before = (shown[key] ?? []) as Entry[];
    const ids = new Set(before.map(item => item.id));
    view[key] = [...before.filter(item => held.has(item.id)), ...((current[key] ?? []) as Entry[]).filter(item => !ids.has(item.id))];
  }
  // An entry the context already shows whole needs no line in the index of those listed by title.
  const whole = new Set([...((view.impressions ?? []) as Entry[]), ...((view.recalled ?? []) as Entry[])].map(item => item.id));
  view.impressionIndex = ((view.impressionIndex ?? []) as Entry[]).filter(item => !whole.has(item.id));
  const actions = new Map(((shown.actualActions ?? []) as Entry[]).map(action => [action.id, action]));
  for (const action of (current.actualActions ?? []) as Entry[]) actions.set(action.id, action);
  view.actualActions = [...actions.values()];
  return view;
}

/** Rebuild the exact baseline after restart or rollback, without forcing another full snapshot. */
export function applyRuntimeUpdate(previous: RuntimeSnapshot | undefined, update: RuntimeSnapshot): RuntimeSnapshot {
  const { format, ...fields } = update;
  if (format !== 'delta') return fields;
  const current = { ...previous };
  for (const [key, value] of Object.entries(fields)) {
    if (!collections.has(key)) { current[key] = value; continue; }
    const { upsert, removedIds } = value as ArrayUpdate;
    const items = new Map(((current[key] ?? []) as Entry[]).map(item => [item.id, item]));
    for (const id of removedIds) items.delete(id);
    for (const item of upsert) items.set(item.id, item);
    current[key] = [...items.values()];
  }
  return current;
}

const RUNTIME_OPEN = '<runtime_data>';
const RUNTIME_CLOSE = '</runtime_data>';

export function isRuntimeMessage(message: AgentMessage): boolean {
  return message.role === 'user'
    && typeof message.content === 'string'
    && message.content.startsWith(RUNTIME_OPEN)
    && message.content.endsWith(RUNTIME_CLOSE);
}

export function parseRuntimeMessage(message: AgentMessage): RuntimeSnapshot | undefined {
  if (!isRuntimeMessage(message)) return undefined;
  const raw = message.content as string;
  try {
    const parsed = JSON.parse(raw.slice(RUNTIME_OPEN.length, -RUNTIME_CLOSE.length));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as RuntimeSnapshot : undefined;
  } catch {
    return undefined;
  }
}

export function isRuntimeSnapshotMessage(message: AgentMessage): boolean {
  const parsed = parseRuntimeMessage(message);
  return parsed !== undefined && parsed.format !== 'delta';
}

/** Exact token cost of a serialized <runtime_data> message (matching messageTokens). */
export function serializedRuntimeTokens(payload: RuntimeSnapshot): number {
  return 12 + textTokens(`${RUNTIME_OPEN}\n${JSON.stringify(payload)}\n${RUNTIME_CLOSE}`);
}

/** Total serialized tokens currently occupied by all <runtime_data> messages in a working context. */
export function runtimeContextTokens(messages: readonly AgentMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (isRuntimeMessage(message)) total += 12 + textTokens(message.content as string);
  }
  return total;
}

// Keep ranking metadata off the wire. Ranking determines what leaves, never the order of the surviving entries.
const impressionOrder = new WeakMap<RuntimeSnapshot, { primary: Set<string>; rank: Map<string, number> }>();
export function rankRuntimeImpressions(runtime: RuntimeSnapshot, development: Memory[], listed: Memory[]) {
  const now = Date.now();
  const ranked = (entries: Memory[]) => entries.filter(entry => entry.kind === 'impression')
    .sort((a, b) => impressionPriority(b, now) - impressionPriority(a, now) || b.createdAt - a.createdAt);
  const whole = ranked(development);
  const scopes = new Set<string>();
  const primary = new Set<string>();
  for (const item of whole) {
    if (item.scope && !scopes.has(item.scope)) {
      scopes.add(item.scope);
      primary.add(item.id);
    }
  }
  const rank = new Map([...whole, ...ranked(listed)].map((item, index) => [item.id, index]));
  impressionOrder.set(runtime, { primary, rank });
}

interface TrimmedRuntime {
  visible: RuntimeSnapshot;
  droppedRecalledIds: string[];
  droppedIndexIds: string[];
  droppedImpressionIds: string[];
}

/** Both full snapshots and incremental requests shed the same optional entries in the same order.
 * A delta cannot evict an entry already shown, nor may either path discard someone's primary impression. */
export function trimRuntime(
  current: RuntimeSnapshot,
  fits: (candidate: RuntimeSnapshot) => boolean,
  shown?: RuntimeSnapshot,
  primaryImpressionIds?: ReadonlySet<string>,
): TrimmedRuntime {
  const result: TrimmedRuntime = { visible: current, droppedRecalledIds: [], droppedIndexIds: [], droppedImpressionIds: [] };
  if (fits(current)) return result;
  const order = impressionOrder.get(current);
  const primary = new Set(primaryImpressionIds ?? order?.primary);
  if (!primary.size) {
    // Unranked historical inputs keep the first full entry in each scope.
    const scopes = new Set<string>();
    for (const item of (current.impressions ?? []) as (Entry & { scope?: string })[]) {
      if (item.scope && !scopes.has(item.scope)) {
        scopes.add(item.scope);
        primary.add(item.id);
      }
    }
  }
  const visible: RuntimeSnapshot = { ...current };
  result.visible = visible;
  const groups = [
    ['recalled', result.droppedRecalledIds],
    ['impressionIndex', result.droppedIndexIds],
    ['impressions', result.droppedImpressionIds],
  ] as const;
  for (const [key, dropped] of groups) {
    const entries = [...((current[key] ?? []) as Entry[])];
    const existing = new Set(((shown?.[key] ?? []) as Entry[]).map(item => item.id));
    const optional = entries.filter(item => !existing.has(item.id) && !(key === 'impressions' && primary.has(item.id)));
    if (order && key !== 'recalled') optional.sort((a, b) => (order.rank.get(a.id) ?? Infinity) - (order.rank.get(b.id) ?? Infinity));
    visible[key] = entries;
    for (const item of optional.reverse()) {
      entries.splice(entries.indexOf(item), 1);
      dropped.push(item.id);
      if (fits(visible)) return result;
    }
  }
  return result;
}

export interface BoundedDeltaResult extends TrimmedRuntime {
  view: RuntimeSnapshot;
  update: RuntimeSnapshot | undefined;
}

/** Charge only the serialized delta, never the accumulated baseline or snapshot-only recent events. */
export function boundRuntimeDelta(params: {
  current: RuntimeSnapshot;
  shown: RuntimeSnapshot;
  holding: (memoryIds: string[]) => Set<string>;
  remainingBudget: number;
  primaryImpressionIds?: ReadonlySet<string>;
  personGroupSplit?: boolean;
}): BoundedDeltaResult {
  const { current, shown, holding, remainingBudget, primaryImpressionIds } = params;
  let held: Set<string> | undefined;
  let view = current;
  let update: RuntimeSnapshot | undefined;
  const stillHeld = (ids: string[]) => {
    if (held) return held;
    held = holding(ids);
    if (params.personGroupSplit) {
      // Withdraw only detached scopes from the live view. Earlier messages keep their original contents.
      const detached = linkedPersonScopes((shown.personLinks ?? []) as PersonLinkEdge[]);
      const impressions = (state: RuntimeSnapshot) => ['impressions', 'impressionIndex'].flatMap(key => (state[key] ?? []) as (Entry & { scope: string })[]);
      for (const item of impressions(current)) detached.delete(item.scope);
      for (const item of impressions(shown)) if (detached.has(item.scope)) held.delete(item.id);
    }
    return held;
  };
  const trimmed = trimRuntime(current, candidate => {
    view = carry(candidate, shown, stillHeld);
    update = runtimeUpdate(view, shown);
    return !update || serializedRuntimeTokens(update) <= remainingBudget;
  }, shown, primaryImpressionIds);
  return { ...trimmed, view, update };
}

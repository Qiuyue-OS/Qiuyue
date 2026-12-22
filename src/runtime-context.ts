import type { Action } from './domain.js';
import type { Store } from './store.js';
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

/** At most ten older unresolved attempts accompany the recent window. Already
 * shown unknowns still receive a correction when they fall outside both windows.
 * Optional `perKindCap` bounds repetitive non-unknown completed actions of a single
 * kind so housekeeping tools cannot crowd out recent chat actions or flood runtime_data. */
export function runtimeActions(
  store: Store,
  shown?: RuntimeSnapshot,
  secrets: readonly string[] = [],
  perKindCap?: (kind: string) => number | undefined,
) {
  let recent: Action[];
  if (perKindCap) {
    const candidates = store.actions(30);
    const counts = new Map<string, number>();
    recent = [];
    for (const action of candidates) {
      if (action.status !== 'unknown' && action.status !== 'pending') {
        const cap = perKindCap(action.kind);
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
/** Recent events come with the observations that bring them; only a snapshot, which stands in for compacted exchanges, lists them. */
const snapshotOnly = new Set(['recentEvents']);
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
  const view: RuntimeSnapshot = { ...current };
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

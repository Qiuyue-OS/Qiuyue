import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store.js';
import { readSetting } from './queries.js';

export const weekMs = 7 * 86_400_000;
const interval = 5 * 60_000;
type Span = [start: number, end: number];

// Keep one interval per uninterrupted stretch, with no chat activity, prompts
// or identifiers. Rest still counts as online. A suspended clock opens a gap.
export class RuntimePresence {
  private last?: number;
  observe(store: Store, now: number, active: boolean) {
    if (active && this.last !== undefined && now - this.last < interval) return;
    if (!active && this.last === undefined) return;
    const spans = store.setting<Span[]>('runtimePresence', []).filter(([, end]) => end > now - weekMs);
    const current = spans.at(-1);
    if (current && this.last === current[1] && now - this.last <= interval + 60_000) current[1] = now;
    else if (active) spans.push([now, now]);
    store.setSetting('runtimePresence', spans);
    this.last = active ? now : undefined;
  }
}

export function downtimeNote(db: DatabaseSync | undefined, since: number, now: number, latestHighlight?: number) {
  const away = now - since;
  if (!db || away < interval) return null;
  const spans = readSetting<Span[]>(db, 'runtimePresence', []);
  const lease = readSetting<{ startedAt: number }>(db, 'daemon');
  const running = lease && !readSetting(db, 'paused', false);
  let offlineApproxMs = away;
  for (const span of spans) {
    const [start, end] = span;
    const current = span === spans.at(-1) && running && lease.startedAt <= start && now - end < interval + 60_000;
    offlineApproxMs -= Math.max(0, (current ? now : Math.min(end, now)) - Math.max(start, since));
  }
  // Before the first sample (including upgrades), count only the gap after
  // the last recorded work. A live unsampled daemon can also just be quiet.
  const first = spans[0]?.[0] ?? now;
  if (first > since) {
    if (!spans.length && running) return null;
    const trace = db.prepare('SELECT max(at) AS at FROM trace WHERE at>? AND at<?').get(since, first);
    const last = Math.max(since, Number(trace?.at ?? 0), latestHighlight && latestHighlight < first ? latestHighlight : 0);
    offlineApproxMs -= last - since;
  }
  return offlineApproxMs > away / 2 ? { pausedOrOffline: true, offlineApproxMs } : null;
}

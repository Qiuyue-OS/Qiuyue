import type { MemoryKind } from './domain.js';

const day = 86_400_000;

/** Strength belongs to the current entry. Access counts play no part in it (ADR-0041). */
export interface MemoryStrength {
  /** The original formation time when a revision only changed how an entry was worded. */
  formedAt?: number;
  stabilityDays?: number;
  lastReinforcedAt?: number;
  strengthScale?: number;
  standing?: boolean;
}

type Entry = MemoryStrength & { kind?: MemoryKind; importance: number; createdAt: number };

export function initialStability(importance: number, kind?: MemoryKind) {
  const days = importance <= 3 ? 2 : importance <= 6 ? 14 : importance <= 8 ? 90 : 365;
  return kind === 'impression' || kind === 'understanding' ? days * 2 : days;
}

function elapsed(entry: Entry, now: number) {
  const since = entry.lastReinforcedAt ?? entry.formedAt ?? entry.createdAt;
  return Math.max(0, now - since) / day;
}

export function retrievability(entry: Entry, now = Date.now()): number {
  const scale = entry.strengthScale ?? 1;
  // Older impressions lack an explicit distinction between an ordinary fact and a standing request.
  if (entry.kind === 'habit' || (entry.kind === 'impression' && (entry.standing ?? entry.importance >= 9))) return scale;
  return scale * 2 ** (-elapsed(entry, now) / (entry.stabilityDays ?? initialStability(entry.importance, entry.kind)));
}

export function recallDetail(r: number) {
  return r >= 0.65 ? 'full' : r >= 0.30 ? 'summary' : r >= 0.08 ? 'cue' : 'dormant';
}

export function reinforcedStability(entry: Entry, operation: 'use' | 'confirm', now: number) {
  const h = entry.stabilityDays ?? initialStability(entry.importance, entry.kind);
  const weight = operation === 'confirm' ? 0.5 : 0.2;
  return Math.min(3650, h * (1 + weight * Math.min(1, elapsed(entry, now) / h)));
}

import type { MemoryKind } from './domain.js';

const day = 86_400_000;

/** One set of defaults for old profiles, partial overrides, offline reads and replay. */
export const defaultFading = Object.freeze({
  lowHalfLifeDays: 2,
  normalHalfLifeDays: 14,
  highHalfLifeDays: 90,
  veryHighHalfLifeDays: 365,
  understandingMultiplier: 2,
  maxHalfLifeDays: 3650,
  useWeight: 0.2,
  confirmationWeight: 0.5,
  reinforcementGapHours: 1,
  fullThreshold: 0.65,
  summaryThreshold: 0.30,
  cueThreshold: 0.08,
  weakenFactor: 0.2,
  recallWeightFloor: 0.2,
  deliberateWeight: 0.05,
});
export type FadingConfig = Record<keyof typeof defaultFading, number>;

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

export function initialStability(importance: number, kind?: MemoryKind, curve: FadingConfig = defaultFading) {
  const days = importance <= 3 ? curve.lowHalfLifeDays : importance <= 6 ? curve.normalHalfLifeDays
    : importance <= 8 ? curve.highHalfLifeDays : curve.veryHighHalfLifeDays;
  return kind === 'impression' || kind === 'understanding' ? days * curve.understandingMultiplier : days;
}

/** Preserve earned stability across configuration changes. Apply a lower cap without rewriting history. */
export function effectiveStability(entry: Entry, curve: FadingConfig = defaultFading) {
  return Math.min(curve.maxHalfLifeDays, entry.stabilityDays ?? initialStability(entry.importance, entry.kind, curve));
}

function elapsed(entry: Entry, now: number) {
  const since = entry.lastReinforcedAt ?? entry.formedAt ?? entry.createdAt;
  return Math.max(0, now - since) / day;
}

export function fadesWithTime(entry: Entry) {
  // Older impressions lack an explicit distinction between an ordinary fact and a standing request.
  return entry.kind !== 'habit' && !(entry.kind === 'impression' && (entry.standing ?? entry.importance >= 9));
}

export function retrievability(entry: Entry, now = Date.now(), curve: FadingConfig = defaultFading): number {
  const scale = entry.strengthScale ?? 1;
  if (!fadesWithTime(entry)) return scale;
  return scale * 2 ** (-elapsed(entry, now) / effectiveStability(entry, curve));
}

export function recallDetail(r: number, curve: FadingConfig = defaultFading) {
  return r >= curve.fullThreshold ? 'full' : r >= curve.summaryThreshold ? 'summary' : r >= curve.cueThreshold ? 'cue' : 'dormant';
}

export function reinforcedStability(entry: Entry, operation: 'use' | 'confirm', now: number, curve: FadingConfig = defaultFading) {
  const h = effectiveStability(entry, curve);
  const weight = operation === 'confirm' ? curve.confirmationWeight : curve.useWeight;
  return Math.min(curve.maxHalfLifeDays, h * (1 + weight * Math.min(1, elapsed(entry, now) / h)));
}

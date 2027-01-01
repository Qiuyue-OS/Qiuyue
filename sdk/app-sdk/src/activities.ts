import type { AppManifest } from './types.js';

// Limited chat may expose a phase, never an App's labels, tool arguments or job metadata.
const activityKinds = ['reading', 'searching', 'drawing', 'speaking', 'writing', 'listening', 'watching'] as const;
export type AppActivityKind = typeof activityKinds[number];
export const isAppActivityKind = (value: unknown): value is AppActivityKind =>
  typeof value === 'string' && (activityKinds as readonly string[]).includes(value);

/** A coarse presence signal while an App's tool or named background job is running. */
export interface AppActivityContribution {
  id: string;
  kind: AppActivityKind;
  /** Bare operation name, resolved inside this instance by the host. */
  operation?: string;
  /** Exact label passed to ctx.background(work, label). */
  job?: string;
}

export function validateActivities(value: unknown, manifest: AppManifest): AppActivityContribution[] {
  const label = `App "${manifest.id}".contributes.activities`;
  if (!Array.isArray(value) || value.length > 32) throw new Error(`${label} must list up to 32 activities.`);
  const used = new Set<string>();
  return value.map((entry, i) => {
    const path = `${label}[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(key => !['id', 'kind', 'operation', 'job'].includes(key))) {
      throw new Error(`${path} must be an activity descriptor with no extra fields.`);
    }
    if (!isAppActivityKind(entry.kind)) throw new Error(`${path}.kind must be a supported presence signal.`);
    if (entry.operation === undefined && entry.job === undefined) {
      throw new Error(`${path} requires an operation or job.`);
    }
    for (const field of ['id', 'operation', 'job'] as const) {
      const item = entry[field];
      if (field !== 'id' && item === undefined) continue;
      const pattern = field === 'id' ? /^[a-z][a-z0-9_-]{0,63}$/ : /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
      if (typeof item !== 'string' || !pattern.test(item) || used.has(field + ':' + item)) {
        throw new Error(`${path}.${field} must be a unique identifier.`);
      }
      used.add(field + ':' + item);
    }
    return { id: entry.id, kind: entry.kind, ...(entry.operation && { operation: entry.operation }), ...(entry.job && { job: entry.job }) };
  });
}

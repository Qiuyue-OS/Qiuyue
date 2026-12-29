import type { DatabaseSync } from 'node:sqlite';
import { parsePersonRef } from '../identity.js';
import { json, nonEphemeralEventSql, transportEventSql } from './schema.js';

export interface StorePersonLinkHost {
  readonly db: DatabaseSync;
  transaction<T>(work: () => T): T;
  log(kind: string, data: unknown): void;
}

export interface PersonLinkEdge {
  personA: string;
  personB: string;
}

export interface PersonLink extends PersonLinkEdge {
  createdAt: number;
}

export interface PersonLinkProvenance {
  via: 'agent';
  sourceIds: string[];
}

/** Persist a fixed projection even if the caller passes extra tool arguments. */
function linkEvidence(evidence?: PersonLinkProvenance) {
  return evidence ? { via: evidence.via, sourceIds: evidence.sourceIds } : { via: 'operator' };
}

export function linkedPersonScopes(links: PersonLinkEdge[]): Set<string> {
  return new Set(links.flatMap(({ personA, personB }) => [`person:${personA}`, `person:${personB}`]));
}

/** Validate and canonicalize a person ref, accepting either `<platform>:user:<id>` or `person:<platform>:user:<id>`. */
export function normalizePersonRef(input: string): string {
  if (typeof input !== 'string' || !input) throw new Error('Invalid person reference; use <platform>:user:<id> or person:<platform>:user:<id>.');
  const raw = input.startsWith('person:') ? input.slice('person:'.length) : input;
  if (!parsePersonRef(raw)) throw new Error(`Invalid person reference "${input}"; use <platform>:user:<id> or person:<platform>:user:<id>.`);
  return raw;
}

/** Canonical ordered pair so undirected equivalence links are deduplicated and never self-referential. */
export function canonicalLinkPair(refA: string, refB: string): [string, string] {
  const a = normalizePersonRef(refA);
  const b = normalizePersonRef(refB);
  if (a === b) throw new Error('Cannot link a person reference to itself.');
  return a < b ? [a, b] : [b, a];
}

/**
 * Cross-platform person identity links (ADR-0001, ADR-0034).
 * Stores undirected equivalence edges between canonical `<platform>:user:<id>` refs and resolves
 * transitive connected components with cycle-safe BFS.
 */
export class PersonLinkStore {
  constructor(private readonly host: StorePersonLinkHost) {}
  private get db() { return this.host.db; }

  link(refA: string, refB: string, evidence?: PersonLinkProvenance) {
    const [personA, personB] = canonicalLinkPair(refA, refB);
    const provenance = linkEvidence(evidence);
    const write = () => {
      if (evidence) {
        // Only an actual actor establishes an account. Message text can mention arbitrary IDs.
        const observed = this.db.prepare(`SELECT 1 FROM events WHERE actor_ref=? AND json_extract(source,'$.own')=0
          AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} LIMIT 1`);
        for (const ref of [personA, personB]) if (!observed.get(ref)) throw new Error(`No observed actor for ${ref}.`);
      }
      const result = this.db.prepare('INSERT OR IGNORE INTO person_links(person_a,person_b,created_at,provenance) VALUES (?,?,?,?)')
        .run(personA, personB, Date.now(), evidence ? json(provenance) : null);
      const created = Number(result.changes) > 0;
      if (created) this.host.log('person_linked', { personA, personB, ...provenance });
      return { personA, personB, created, group: this.linkedPersons(personA) };
    };
    return this.db.isTransaction ? write() : this.host.transaction(write);
  }

  unlink(refA: string, refB: string, evidence?: PersonLinkProvenance) {
    const [personA, personB] = canonicalLinkPair(refA, refB);
    const write = () => {
      const result = this.db.prepare('DELETE FROM person_links WHERE person_a=? AND person_b=?').run(personA, personB);
      const removed = Number(result.changes) > 0;
      if (removed) this.host.log('person_unlinked', { personA, personB, ...linkEvidence(evidence) });
      return { personA, personB, removed, stillLinked: this.linkedPersons(personA).includes(personB) };
    };
    return this.db.isTransaction ? write() : this.host.transaction(write);
  }

  /** Cycle-safe connected-component lookup returning the canonical ref first followed by linked refs sorted lexicographically. */
  linkedPersons(personRef: string, direct?: PersonLinkEdge[]): string[] {
    const start = normalizePersonRef(personRef);
    const visited = new Set<string>([start]);
    const queue: string[] = [start];
    const neighbors = this.db.prepare('SELECT person_b AS other FROM person_links WHERE person_a=? UNION ALL SELECT person_a AS other FROM person_links WHERE person_b=?');
    while (queue.length) {
      const current = queue.shift()!;
      for (const row of neighbors.all(current, current)) {
        const other = String(row.other);
        // Both endpoints are visited. Emit each actual edge once, never transitive pairs or evidence.
        if (direct && current < other) direct.push({ personA: current, personB: other });
        if (!visited.has(other)) { visited.add(other); queue.push(other); }
      }
    }
    const others = [...visited].filter(ref => ref !== start).sort();
    return [start, ...others];
  }

  /** All direct links and their derived equivalence groups, deterministically sorted. */
  list(): { links: PersonLink[]; groups: string[][] } {
    const links: PersonLink[] = this.db.prepare('SELECT person_a, person_b, created_at FROM person_links ORDER BY person_a, person_b')
      .all()
      .map(row => ({ personA: String(row.person_a), personB: String(row.person_b), createdAt: Number(row.created_at) }));
    const adj = new Map<string, Set<string>>();
    for (const { personA, personB } of links) {
      if (!adj.has(personA)) adj.set(personA, new Set());
      if (!adj.has(personB)) adj.set(personB, new Set());
      adj.get(personA)!.add(personB);
      adj.get(personB)!.add(personA);
    }
    const visited = new Set<string>();
    const groups: string[][] = [];
    for (const start of [...adj.keys()].sort()) {
      if (visited.has(start)) continue;
      const component: string[] = [];
      const queue = [start];
      visited.add(start);
      while (queue.length) {
        const current = queue.shift()!;
        component.push(current);
        for (const next of adj.get(current) ?? []) {
          if (!visited.has(next)) { visited.add(next); queue.push(next); }
        }
      }
      groups.push(component.sort());
    }
    return { links, groups };
  }
}

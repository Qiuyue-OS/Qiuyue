import type { EnvironmentEvent } from './types.js';

/** Turns texts into vectors, one per text and in order. */
export interface Embedder {
  readonly model: string;
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

/** Normalized text and message vectors; apps reuse the work already done for incoming messages. */
export interface SemanticSource extends Embedder {
  queries(events: EnvironmentEvent[]): Float32Array[];
}

export type Line = { line: string; vector: Float32Array };

export const unit = (vector: Float32Array): Float32Array => {
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (!norm) throw new Error('The embedding model returned a zero vector.');
  norm = Math.sqrt(norm);
  return vector.map(value => value / norm);
};

const dot = (a: Float32Array, b: Float32Array): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
};

/** The line most alike to any of the queries. */
export function closestLine(queries: Float32Array[], lines: Line[]): { line: string; similarity: number } {
  let best = { line: '', similarity: -1 };
  for (const query of queries) {
    for (const { line, vector } of lines) {
      if (vector.length !== query.length) continue;
      const similarity = dot(query, vector);
      if (similarity > best.similarity) best = { line, similarity };
    }
  }
  return best;
}

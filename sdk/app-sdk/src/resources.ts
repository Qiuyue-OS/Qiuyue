import type { AppEvent, ResolvedMedia } from './types.js';

/** A reference to an image from a retained event. Resolving it does not fetch bytes or mark it seen. */
export interface AppImageReference {
  readonly event: AppEvent;
  readonly url?: string;
  readonly unavailable: string;
  load(signal?: AbortSignal): Promise<{ data: Buffer; mimeType: string }>;
}

export interface AppResourceCall {
  image(input: { id: string; index?: number; url?: string }): AppImageReference;
  /** Cite explicit event IDs together, only after validating every reference. */
  sources(eventIds?: readonly string[]): string[];
  /** Reserve a durable, host-owned resource. Pending state must be JSON and contain no credentials. */
  begin(kind: string, options?: { state?: unknown; eventIds?: readonly string[]; parents?: readonly string[] }): string;
}

export interface AppResourceJob {
  readonly id: string;
  readonly kind: string;
  readonly startedAt: number;
  readonly state: unknown;
}

export interface AppResourceQuery {
  readonly query?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface AppResourceWork {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly description?: string;
  readonly createdAt: number;
  readonly preview?: 'image' | 'audio';
}

export interface AppResources {
  /** Register during setup. Admit only the specified producer's app-scoped event kind to media hooks. */
  watch(producer: { appId: string; instanceId: string; kind: string }, listener?: (event: AppEvent) => void): void;
  /** Candidate media slots in this App's native or custom operation arguments. Use * for array elements. */
  fields(paths: readonly string[]): void;
  /** Scoped to the running App and instance. A restart never retries a pending request by itself. */
  pending(): AppResourceJob[];
  /** Atomically commit optional bytes and a self-origin completion event. False if no longer pending. */
  finish(id: string, result: {
    text: string;
    data?: unknown;
    media?: { data: Uint8Array; mimeType: string; filename?: string };
    /** Opt a completed resource into the collection declared for its kind. Operator-visible, never include credentials. */
    work?: { title: string; description?: string };
  }): boolean;
  /** Only explicitly catalogued works of the current App instance. No job state, event payloads or private sources. */
  list(kind: string, query?: AppResourceQuery): { items: AppResourceWork[]; total: number; nextOffset: number | null };
  read(id: string): ResolvedMedia | undefined;
  /** Return action IDs and recorded outcomes only, with no peer arguments or chat contents. */
  uses(id: string): { actionId: string; status: string; at: number }[];
}

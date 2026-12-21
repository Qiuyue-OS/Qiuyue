import { createHash } from 'node:crypto';

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const isHeartbeat = (kind: string): boolean =>
  kind === 'meta_event:heartbeat' || kind.startsWith('meta_event:heartbeat:');

export const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Chat records cite events by the first eight characters of their ID. */
export const eventRef = (eventId: string): string => `#${eventId.slice(2, 10)}`;

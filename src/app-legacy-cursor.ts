import type { JsonSchema } from './app-sdk.js';

/** Read results returned by older stateful Apps that predate AppCall.continuation. */
export function legacyAppCursor(parameters: JsonSchema, args: unknown, parsed: unknown): string | undefined {
  const props = parameters.properties;
  if (!props || !Object.prototype.hasOwnProperty.call(props, 'restart')) return undefined;
  if (args && typeof args === 'object') {
    const a = args as Record<string, unknown>;
    if (a.restart === true || a.offset !== undefined || a.page !== undefined || a.cursor !== undefined) return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const outer = parsed as Record<string, unknown>;
  const payload = outer.result && typeof outer.result === 'object' ? (outer.result as Record<string, unknown>) : outer;
  if (Object.prototype.hasOwnProperty.call(payload, 'nextCursor')) {
    if (payload.nextCursor === null || payload.nextCursor === undefined) return undefined;
    if (payload.partReadingComplete === true && payload.reachedLastPart === true) return undefined;
    if (Object.prototype.hasOwnProperty.call(payload, 'subtitles') && payload.subtitles && typeof payload.subtitles === 'object') {
      const subs = payload.subtitles as { status?: unknown; lines?: unknown };
      if (subs.status !== 'available') return undefined;
      if (Array.isArray(subs.lines) && subs.lines.length === 0) return undefined;
    }
    return `cursor:${JSON.stringify(payload.nextCursor)}`;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'nextOffset')) {
    if (payload.nextOffset === null || payload.nextOffset === undefined || payload.complete === true) return undefined;
    if (typeof payload.offset === 'number' && typeof payload.nextOffset === 'number' && payload.nextOffset <= payload.offset) return undefined;
    return `offset:${String(payload.nextOffset)}`;
  }
  if (payload.captions && typeof payload.captions === 'object') {
    const captions = payload.captions as { status?: unknown; complete?: unknown; offset?: unknown; nextOffset?: unknown };
    if (captions.status !== 'available' || captions.complete === true || typeof captions.nextOffset !== 'number') return undefined;
    if (typeof captions.offset === 'number' && captions.nextOffset <= captions.offset) return undefined;
    return `captions:${captions.nextOffset}`;
  }
  return undefined;
}

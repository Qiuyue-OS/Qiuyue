import type { EnvironmentEvent } from './domain.js';

/** Old events did not separate machine formatting from the sender's words. */
export function queryText(text: string, faces: Record<string, string>, selfNames: readonly string[]): string {
  let value = text.replace(/\[face (\d+)\]/g, (_match, id: string) => ` ${faces[id] ?? ''} `).replace(/\[(?:@\d+|Quoted message -?\d+|[a-z_]+)\]/g, ' ');
  for (const name of [...selfNames].sort((a, b) => b.length - a.length)) value = value.replaceAll(name, ' ');
  return value.replace(/\s+/g, ' ').trim();
}

export function legacyReplyId(event: EnvironmentEvent) {
  const fromText = /\[Quoted message (-?\d+)\]/.exec(event.text)?.[1];
  const segment = Array.isArray(event.payload.message)
    ? event.payload.message.find(part => part?.type === 'reply' && part.data?.id != null) : undefined;
  return fromText ?? (segment ? String(segment.data.id) : undefined);
}

export function legacyUnquotedText(text: string) {
  return text.replace(/\[Quoted message -?\d+\]/g, '').trim();
}

export const legacyFace = (event: EnvironmentEvent) => !event.source?.message && event.text.includes('[face ');

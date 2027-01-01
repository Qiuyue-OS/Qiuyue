import type { AppManifest } from './types.js';

/** Declarative, instance-bound media routing. The host checks ownership and constructs every path. */
export type AppMediaReferenceContribution =
  | { kind: 'upload'; prefix: string }
  | { kind: 'artwork'; prefix: string }
  | { kind: 'audio'; prefix: string; view: string; offlineIndex?: string };

const localName = /^[a-z][a-z0-9_-]{0,63}$/;

export function validateMediaReferences(value: unknown, manifest: AppManifest): AppMediaReferenceContribution[] {
  const path = 'App "' + manifest.id + '".contributes.media';
  if (!Array.isArray(value) || value.length > 32) throw new Error(path + ' must be an array of at most 32 references.');
  const seen = new Set<string>();
  return value.map((rule, i) => {
    const label = path + '[' + i + ']';
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error(label + ' must be an object.');
    const { kind, prefix, view, offlineIndex } = rule;
    const keys = kind === 'audio' ? ['kind', 'prefix', 'view', 'offlineIndex'] : ['kind', 'prefix'];
    if (Object.keys(rule).some(key => !keys.includes(key))) throw new Error(label + ' contains an unknown field.');
    if (typeof prefix !== 'string' || !localName.test(prefix) || prefix === 'resource' || seen.has(prefix)) {
      throw new Error(label + ' requires a unique, non-reserved reference prefix.');
    }
    seen.add(prefix);
    if (kind === 'upload') {
      if (manifest.category !== 'chat' || !manifest.traits?.account) throw new Error(label + ' requires a chat account.');
      return { kind, prefix };
    }
    if (kind === 'artwork') return { kind, prefix };
    if (kind !== 'audio') throw new Error(label + ' has an invalid media kind.');
    if (!manifest.views?.some(item => item.id === view && item.layout === 'audio' && item.mediaCommand)) {
      throw new Error(label + ' requires a declared audio view with a read-only media command.');
    }
    if (offlineIndex !== undefined && (typeof offlineIndex !== 'string' || !localName.test(offlineIndex))) {
      throw new Error(label + '.offlineIndex must be a local storage key.');
    }
    return { kind, prefix, view, ...(offlineIndex === undefined ? {} : { offlineIndex }) };
  });
}

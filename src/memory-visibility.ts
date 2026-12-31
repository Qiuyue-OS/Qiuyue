import type { Memory } from './domain.js';
import { defaultFading, recallDetail, retrievability, type FadingConfig } from './memory-strength.js';

/** Only these copies can be offered for spontaneous recall. Deliberate reads use the original entry. */
export type PresentedMemory = Memory & { detail?: 'summary' | 'cue' | 'dormant' };

export function recallWeight(strength: number, curve: FadingConfig): number {
  return curve.recallWeightFloor + (1 - curve.recallWeightFloor) * strength;
}

export function impressionPriority(entry: Memory, now: number, curve: FadingConfig = defaultFading): number {
  // Among eligible full impressions preserve an explicit standing request before a competing fact.
  return (entry.standing ? 10 : 0) + entry.importance * recallWeight(retrievability(entry, now, curve), curve);
}

/** One character budget for all linked accounts. A dormant entry consumes neither a slot nor a title. */
export function chooseImpressions(entries: readonly Memory[], personChars: number, now = Date.now(), curve: FadingConfig = defaultFading) {
  const whole = new Set<string>(), listed = new Set<string>();
  const ranked = entries.filter(entry => entry.active && entry.kind === 'impression')
    .sort((a, b) => impressionPriority(b, now, curve) - impressionPriority(a, now, curve) || b.createdAt - a.createdAt);
  let used = 0;
  for (const entry of ranked) {
    const detail = recallDetail(retrievability(entry, now, curve), curve);
    if (detail === 'dormant') continue;
    const length = [...entry.content].length;
    if (detail === 'full' && (!whole.size || used + length <= personChars)) {
      whole.add(entry.id);
      used += length;
    } else listed.add(entry.id);
  }
  return { whole, listed };
}

// Avoid splitting a word or opaque identifier at an excerpt boundary.
function brief(text: string, limit: number) {
  const points = [...text];
  if (points.length <= limit) return text;
  const prefix = points.slice(0, limit).join('');
  const whole = /[!-~]/u.test(points[limit]!) ? prefix.replace(/[!-~]+$/u, '') : prefix;
  return whole.trimEnd() + '…';
}

/** Keep the retrieval description or a short supported excerpt. Never pass the longer matched line alongside a cue. */
export function presentMemory(memory: Memory, now: number, curve: FadingConfig): PresentedMemory {
  const detail = recallDetail(retrievability(memory, now, curve), curve);
  if (detail === 'full') return memory;
  const { description, ...rest } = memory;
  const title = brief(memory.title.trim() || description?.trim() || memory.content, detail === 'summary' ? 60 : 32);
  if (detail === 'summary') {
    const first = memory.content.split(/[。！？\n]|[.!?]\s/u, 1)[0]!.trim();
    const account = description?.trim() || (first.length < memory.content.trim().length ? first : title);
    return { ...rest, title, content: brief(account, 120), detail };
  }
  return { ...rest, title, content: title, subjects: [], detail };
}

const date = /\b(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})(?:日|号)?/u;
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(date, (_, y, m, d) => ` ${y} ${Number(m)} ${Number(d)} `)
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Match concrete words in a single incoming message. A high vector score, author or conversation never suffices. */
export function specificCue(queries: readonly string[]) {
  const normalized = queries.map(query => normalize(query)).filter(Boolean);
  const quotes = queries.flatMap(query => Array.from(query.matchAll(/["“「『《]([^"”」』》\n]{4,200})["”」』》]/gu), m => normalize(m[1]!)));
  const distinctive = (text: string) => {
    const words = text.replaceAll(' ', '');
    return /\p{L}/u.test(words) && ([...words].length >= 8 || (words.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0) >= 4);
  };
  // A common keyword in the body can yield a lexical match. Only a quotation or a substantial
  // phrase can independently open a dormant memory.
  const exact = [...quotes.filter(distinctive), ...normalized.filter(query =>
    (query.split(' ').length >= 3 && query.length >= 16) || (query.match(/\p{Script=Han}/gu)?.length ?? 0) >= 8)];
  // A precise date plus two independent details can identify an episode even when word order changes.
  const dated = queries.flatMap(query => {
    const match = date.exec(query);
    if (!match) return [];
    const terms = new Set<string>();
    for (const { segment, isWordLike } of words.segment(normalize(query))) {
      if (isWordLike && /\p{L}/u.test(segment) && (segment.length >= 4 || /\p{Script=Han}{2}/u.test(segment))) terms.add(segment);
    }
    return terms.size >= 2 ? [{ stamp: normalize(match[0]), terms: [...terms] }] : [];
  });
  return (name: string, excerpt: string) => {
    const title = normalize(name);
    if (distinctive(title) && normalized.some(query => query.includes(title))) return true;
    if (!exact.length && !dated.length) return false;
    const body = normalize(excerpt);
    return exact.some(quote => body.includes(quote))
      || dated.some(({ stamp, terms }) => body.includes(stamp) && terms.filter(term => body.includes(term)).length >= 2);
  };
}

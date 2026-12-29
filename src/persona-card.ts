import { readPersonaCard } from './persona-card-container.js';

type Language = 'en' | 'zh';
type Fields = Record<string, unknown>;
const packFormat = 'qiuyue-persona-pack';
const isObject = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown) => typeof v === 'string' ? v : '';
const detect = (text: string): Language => /\p{Script=Han}/u.test(text) ? 'zh' : 'en';

interface ImportOptions {
  lang?: Language;
  adaptForPeerChat?: boolean;
  includeLorebook?: boolean;
  /** The editor can switch between sanitized drafts without keeping or resending the upload. */
  previewVariants?: boolean;
}

interface PackFields {
  name: string;
  persona: string;
  language?: Language;
  tags?: string[];
  creatorNotes?: string;
}

export interface PersonaPack extends PackFields {
  format: typeof packFormat;
  version: 1;
  id?: string;
  tagline?: string;
  exportedAt?: string;
}

function checkName(name: string) {
  if (!name.trim() || name.length > 160 || [...name].length > 80 || /[\r\n]/.test(name)) {
    throw new Error('Expected a single-line name of 1–80 characters.');
  }
}

function checkDraft(text: string) {
  // Bound both text and line count for the editor and its line diff.
  if (!text.trim() || text.length > 128_000 || text.split(/\r\n?|\n/, 4001).length > 4000) {
    throw new Error('Persona must be nonempty and fit within 128,000 characters and 4,000 lines.');
  }
}

function checkTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || tags.length > 64 || tags.some(tag => typeof tag !== 'string' || tag.length > 80)) {
    throw new Error('Expected up to 64 text tags of at most 80 characters.');
  }
  return tags;
}

function checkPack(data: Fields) {
  if (data.format !== packFormat || data.version !== 1) throw new Error('Unsupported persona pack format or version.');
  checkName(string(data.name));
  if ((data.language !== undefined && data.language !== 'en' && data.language !== 'zh')
    || (data.id !== undefined && !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,79}$/.test(string(data.id)))
    || (data.tagline !== undefined && (typeof data.tagline !== 'string' || data.tagline.length > 240))
    || (data.creatorNotes !== undefined && (typeof data.creatorNotes !== 'string' || data.creatorNotes.length > 32_000))
    || (data.exportedAt !== undefined && !Number.isFinite(Date.parse(string(data.exportedAt))))) {
    throw new Error('Invalid persona pack metadata.');
  }
  checkTags(data.tags);
  checkDraft(string(data.persona));
}

export function hasPrivateReferences(text: string) {
  return /\b[a-z][\w-]*:(?:[\w.!~*'()%-]+:(?:private|group|channel|thread)|user):/i.test(text)
    || /\b(?:credentialsFile|credentials\.json|life\.sqlite|accountId|local-upload|\d{5,})\b|file:\/\/|(?:discord|qq(?:bot)?|telegram):\d+/i.test(text)
    || /(?:\b[a-z]:[\\/]|~\/|\/(?:home|Users|root|private|var|tmp|mnt|media)\/|\\\\[^\\\s]+\\)/i.test(text)
    || /\b(?:api[_-]?key|password|(?:access|refresh|auth|session)?[_-]?token|secret|authorization|cookie|(?:user|account|chat)[_-]?id)["']?\s*[:=：]|\bBearer\s+\S+|\bsk-[\w-]{12,}/i.test(text);
}

// Only operator-authored fields cross this boundary. Reject recognizable private
// references even in free text. The WebUI also checks its actual saved secrets.
export function exportPersonaPack(input: PackFields) {
  const pack = {
    format: packFormat, version: 1, exportedAt: new Date().toISOString(), name: input.name,
    language: input.language ?? detect(string(input.persona)), tags: checkTags(input.tags).slice(),
    creatorNotes: input.creatorNotes ?? '', persona: input.persona,
  } satisfies PersonaPack;
  checkPack(pack);
  const text = [pack.name, pack.persona, pack.creatorNotes, ...pack.tags].join('\n');
  if (hasPrivateReferences(text)) {
    throw new Error('Remove private references or credentials before exporting this persona.');
  }
  return pack;
}

// Scan forwards only. A quoted attribute may itself contain angle brackets.
// Discard raw script/style bodies, including unterminated ones, as a unit.
function stripMarkup(text: string, stripped: Set<string>) {
  const tags = /<!--|<%|<(script|style)\b|<[a-z!?/]/gi;
  let result = '', cursor = 0, match;
  while ((match = tags.exec(text))) {
    const tag = match[1]?.toLowerCase();
    stripped.add(tag ?? (match[0] === '<%' ? 'macros' : match[0] === '<!--' ? 'comments' : 'html'));
    result += text.slice(cursor, match.index) + ' ';
    if (match[0] === '<!--' || match[0] === '<%') {
      const close = match[0] === '<!--' ? '-->' : '%>';
      const end = text.indexOf(close, tags.lastIndex);
      if (end < 0) return result;
      cursor = end + close.length;
    } else {
      cursor = tags.lastIndex;
      while (cursor < text.length && text[cursor] !== '<') {
        const ch = text[cursor++]!;
        if (ch === '>') break;
        if (ch === '"' || ch === "'") {
          const end = text.indexOf(ch, cursor);
          if (end < 0) return result;
          cursor = end + 1;
        }
      }
      if (tag) {
        const close = tag === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
        close.lastIndex = cursor;
        if (!close.exec(text)) return result;
        cursor = close.lastIndex;
      }
    }
    tags.lastIndex = cursor;
  }
  return result + text.slice(cursor);
}

function sanitize(value: unknown, stripped: Set<string>, allowNames = false) {
  const text = stripMarkup(string(value).replace(/\r\n?/g, '\n')
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, () => {
      stripped.add('control_characters'); return '';
    }), stripped);
  // Balanced scan so a nested placeholder cannot leak the rest of a command.
  let result = '', depth = 0, start = 0, cursor = 0;
  for (const match of text.matchAll(/\{\{|\}\}/g)) {
    if (match[0] === '{{') {
      if (depth++ === 0) start = match.index;
    } else if (depth && --depth === 0) {
      const end = match.index + 2;
      const token = text.slice(start, end);
      if (!allowNames || !/^\{\{\s*(?:char|user)\s*\}\}$/i.test(token)) {
        stripped.add('macros');
        result += text.slice(cursor, start) + ' ';
        cursor = end;
      }
    }
  }
  if (depth) { stripped.add('macros'); return result + text.slice(cursor, start); }
  return result + text.slice(cursor);
}

const action = /(?<!\*)\*[^*\n]+\*(?!\*)/g;
const user = /\{\{\s*user\s*\}\}/gi;

export function importPersonaCard(input: Buffer | string, options: ImportOptions = {}) {
  const { card, avatarDataUrl } = readPersonaCard(typeof input === 'string' ? Buffer.from(input) : input);
  let sourceFormat: 'chara_card_v1' | 'chara_card_v2' | 'chara_card_v3' | typeof packFormat;
  let data = card;
  if (card.format !== undefined) {
    checkPack(card);
    sourceFormat = packFormat;
  } else if (card.spec === 'chara_card_v3' || card.spec === 'chara_card_v2') {
    if (!isObject(card.data)) throw new Error('Character card data is missing.');
    sourceFormat = card.spec;
    data = card.data;
  } else if (card.spec === undefined && ['description', 'personality', 'scenario', 'mes_example'].some(key => typeof card[key] === 'string')) {
    sourceFormat = 'chara_card_v1';
  } else throw new Error('Unsupported character card format.');

  const pack = sourceFormat === packFormat;
  const stripped = new Set<string>(), warnings = new Set<string>();
  const inspect = (obj: Fields) => {
    for (const key of ['system_prompt', 'post_history_instructions', 'extensions', 'regex_scripts', 'scripts']) {
      if (Object.hasOwn(obj, key)) stripped.add(key);
    }
  };
  inspect(card);
  inspect(data);
  const metadata = (value: unknown) => sanitize(value, stripped).trim();
  const name = metadata(data.name);
  checkName(name);
  const tags = checkTags(data.tags).map(metadata).filter(Boolean);
  const creator = metadata(data.creator);
  const characterVersion = metadata(data.character_version);
  const creatorNotes = sanitize(pack ? data.creatorNotes : data.creator_notes ?? data.creatorcomment, stripped);
  const tagline = pack ? metadata(data.tagline) : '';
  const language = options.lang ?? (pack && (data.language === 'en' || data.language === 'zh')
    ? data.language : detect(string(pack ? data.persona : data.description) || name));
  const t = (en: string, zh: string) => language === 'zh' ? zh : en;
  const field = (value: unknown) => {
    const text = sanitize(value, stripped, true).trim();
    if (text.search(user) !== -1) warnings.add('{{user}}');
    if (text.search(action) !== -1) warnings.add('roleplay_narration');
    return text;
  };
  for (const key of ['first_mes', 'alternate_greetings', 'group_only_greetings']) {
    const values = data[key];
    if (Array.isArray(values)) {
      if (values.length) warnings.add(key);
      for (const item of values) if (typeof item === 'string') field(item);
    } else if (string(values)) { warnings.add(key); field(values); }
  }
  const description = pack ? '' : field(data.description);
  const personality = pack ? '' : field(data.personality);
  const scenario = pack ? '' : field(data.scenario);
  const examples = pack ? '' : field(string(data.mes_example).replace(/<START>/gi, '\n'));
  const native = pack ? sanitize(data.persona, stripped) : '';
  const book = !pack && isObject(data.character_book) ? data.character_book : undefined;
  const entries = book && Array.isArray(book.entries) ? book.entries : [];
  const lorebookSummary = book ? { name: metadata(book.name) || undefined, entryCount: entries.length, enabledCount: 0 } : undefined;
  let notes = '';
  if (book && lorebookSummary) {
    inspect(book);
    warnings.add('character_book');
    for (const entry of entries) {
      if (!isObject(entry)) continue;
      inspect(entry);
      if (entry.enabled !== undefined && entry.enabled !== true) continue;
      lorebookSummary.enabledCount++;
      const content = field(entry.content);
      if (!content) continue;
      if (notes.length + content.length + 3 > 8000) { warnings.add('lorebook_limit'); continue; }
      notes += '- ' + content + '\n';
    }
  }
  const adaptText = (text: string) => {
    if (!text.includes('{{')) return text;
    let length = text.length;
    const replaced = text.replace(/\{\{\s*(char|user)\s*\}\}/gi, (match, role: string) => {
      const value = role.toLowerCase() === 'char' ? name : t('the other person', '对方');
      length += value.length - match.length;
      if (length > 128_000) throw new Error('Adapted text exceeds the size limit.');
      return value;
    });
    // Pieces that were harmless separately can form new markup or macros.
    return sanitize(replaced, stripped);
  };
  const adaptedNotes = adaptText(notes);
  if (adaptedNotes.length > 8000) warnings.add('lorebook_limit');
  const render = (adapt: boolean, include: boolean) => {
    if (pack) return native;
    const convert = adapt ? adaptText : (text: string) => text;
    const parts = [
      [t('Identity and World', '身份与世界观'), [name, convert(description)].filter(Boolean).join('\n\n')],
      [t('Personality and What Matters to You', '性格与在意的事'), convert(personality)],
      [t('Background', '背景设定'), convert(scenario)],
      [t('Initial Expression Preferences', '初始表达偏好'), adapt ? adaptText(examples.replace(action, ' ').replace(/[ \t]+/g, ' ').trim()) : examples],
      [t('World Notes', '世界观补充'), include ? (adapt ? adaptedNotes : notes).slice(0, 8000).trim() : ''],
    ];
    return parts.filter(([, body]) => body).map(([heading, body]) => '# ' + heading + '\n\n' + body).join('\n\n') + '\n';
  };
  const persona = render(options.adaptForPeerChat !== false, options.includeLorebook === true);
  checkDraft(persona);
  const variants = [];
  if (options.previewVariants && !pack) {
    for (const adaptForPeerChat of [true, false]) {
      for (const includeLorebook of notes ? [false, true] : [false]) {
        const draft = render(adaptForPeerChat, includeLorebook);
        checkDraft(draft);
        variants.push({ adaptForPeerChat, includeLorebook, persona: draft });
      }
    }
  }
  if (stripped.size) warnings.add('stripped');
  return {
    sourceFormat, name, language, tags, creator, characterVersion, version: pack ? 1 : characterVersion, creatorNotes, persona,
    id: pack ? string(data.id) : '', tagline, warnings: [...warnings], strippedFields: [...stripped], lorebookSummary, avatarDataUrl,
    variants: variants.length ? variants : undefined,
  };
}

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importPersonaCard } from './persona-card.js';

const suffix = '.qiuyue-persona.json';
const bundled = fileURLToPath(new URL('./starter-personas/', import.meta.url));

/** Only packaged data, independent of the operator's configuration and persona. */
export function loadStarterPersonas(directory = bundled) {
  const starters = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  if (existsSync(directory)) {
    const files = readdirSync(directory, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith(suffix));
    for (const { name: filename } of files.sort((a, b) => a.name.localeCompare(b.name))) {
      try {
        const path = join(directory, filename);
        if (statSync(path).size > 2 * 1024 * 1024) throw new Error();
        const pack = importPersonaCard(readFileSync(path));
        // Exports of the stock examples can contain their operator comments.
        if (pack.sourceFormat !== 'qiuyue-persona-pack' || pack.strippedFields.some(field => field !== 'comments')) throw new Error();
        const id = pack.id || filename.slice(0, -suffix.length);
        const key = pack.language + '/' + id;
        if (!id || seen.has(key)) throw new Error();
        seen.add(key);
        const { name, language, tags, tagline, creatorNotes, persona } = pack;
        starters.push({ id, name, language, tags, tagline, creatorNotes, persona });
      } catch {
        skipped.push(filename);
      }
    }
  }
  for (const language of ['en', 'zh'] as const) {
    if (seen.has(language + '/default')) continue;
    const zh = language === 'zh';
    const path = new URL(zh ? '../persona.example.zh.md' : '../persona.example.md', import.meta.url);
    if (existsSync(path)) starters.push({
      id: 'default', language, name: zh ? '林澄' : 'Lin Cheng', tags: [], tagline: '', creatorNotes: '',
      persona: readFileSync(path, 'utf8'),
    });
  }
  return { starters, skipped };
}

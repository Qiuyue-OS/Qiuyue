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
      id: 'default', language, name: zh ? '秋月' : 'Qiuyue',
      tags: zh ? ['默认', '女性角色', '活泼', '虚拟歌手'] : ['default', 'female', 'lively', 'virtual-singer'],
      tagline: zh
        ? '明快真诚、略带小倔强的虚拟独立女歌手，爱哼歌写词也爱接熟人梗'
        : 'Bright, sincere virtual indie singer who writes song drafts and riffs naturally with friends',
      creatorNotes: zh
        ? '默认女性示例人设（对应仓库 persona.example.zh.md）。风格明快均衡，适合群聊接梗与日常私聊，可按需自由改名或删改设定。'
        : 'Default female starter persona (from persona.example.md). Balanced and bright for both group banter and casual private chats; edit or rename freely.',
      persona: readFileSync(path, 'utf8'),
    });
  }
  return { starters, skipped };
}

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_APPEARANCE, PALETTES, themeTokens } from '../src/webui/public/theme.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = 'src/webui/public';
// A Windows checkout has CRLF line endings, which is not a difference in tokens.
const read = file => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
const write = process.argv.includes('--write');

function sync(file, label, content) {
  const css = read(file);
  const start = '/* ' + label + ': start */';
  const end = '/* ' + label + ': end */';
  const from = css.indexOf(start);
  const to = css.indexOf(end);
  if (from < 0 || to <= from) throw new Error(file + ': missing ' + label + ' markers');
  const updated = css.slice(0, from + start.length) + '\n' + content + '\n' + css.slice(to);
  if (updated !== css) {
    if (!write) throw new Error(file + ': ' + label + ' out of sync. Run node scripts/check-design-tokens.mjs --write');
    writeFileSync(join(root, file), updated);
  }
  return updated;
}

function rule(selector, values) {
  return selector + ' {\n' + Object.entries(values).map(([name, value]) => '  --' + name + ': ' + value + ';').join('\n') + '\n}';
}

// Use the same definitions as the appearance picker and custom accent calculator.
const palettes = [];
for (const id of Object.keys(PALETTES)) {
  const selector = id === DEFAULT_APPEARANCE.palette ? ':root' : ':root[data-palette="' + id + '"]';
  for (const dark of [false, true]) {
    palettes.push(rule(selector + (dark ? '[data-theme="dark"]' : ''), themeTokens(null, dark, id)));
  }
}
const tokens = sync(web + '/tokens.css', 'Named palettes', palettes.join('\n'));

// Copy only referenced defaults and their dependencies. The splash follows
// the OS color scheme because it starts before any browser preference loads.
const light = {}, dark = {};
for (const [, selector, body] of tokens.matchAll(/^(:root(?:\[data-theme="dark"\])?) \{([^}]+)\}/gm)) {
  for (const [, key, value] of body.matchAll(/--([\w-]+): ([^;]+);/g)) {
    (selector === ':root' ? light : dark)[key] = value;
  }
}

const copies = ['desktop/ui/boot.css', 'website/styles.css', 'website/stories.css'];
for (const file of copies) {
  const source = read(file).replace(/\/\* Shared tokens: start \*\/[\s\S]*?\/\* Shared tokens: end \*\//, '');
  const local = new Set(Array.from(source.matchAll(/--([\w-]+):/g), match => match[1]));
  if (file === 'website/styles.css') local.add('mix'); // Illustration slider in app.js
  const used = {};
  const night = {};
  function include(css) {
    for (const [, key] of css.matchAll(/var\(--([\w-]+)/g)) {
      if (local.has(key) || Object.hasOwn(used, key)) continue;
      if (!Object.hasOwn(light, key)) throw new Error(file + ': unknown token --' + key);
      used[key] = light[key];
      include(light[key]);
      if (file === 'desktop/ui/boot.css' && Object.hasOwn(dark, key)) {
        night[key] = dark[key];
        include(dark[key]);
      }
    }
  }
  include(source);
  let block = rule(':root', used);
  if (Object.keys(night).length) {
    block += '\n@media (prefers-color-scheme: dark) {\n' + rule(':root', night).replace(/^/gm, '  ') + '\n}';
  }
  sync(file, 'Shared tokens', block);
}

const stops = {};
for (const [, axis, values] of tokens.matchAll(/(Width|Height)s \(px\): ([\d, ]+)/g)) {
  stops[axis.toLowerCase()] = values.split(', ').map(Number);
}
const files = readdirSync(join(root, web), { recursive: true }).filter(name => name.endsWith('.css'));
for (const file of [...files.map(name => join(web, name)), ...copies]) {
  for (const [condition] of read(file).matchAll(/@media[^{]+/g)) {
    for (const [, edge, axis, value] of condition.matchAll(/(min|max)-(width|height):\s*([^\s)]+)/g)) {
      const stop = Number(value.replace(/px$/, '')) - (edge === 'min' ? 1 : 0);
      if (!value.endsWith('px') || !stops[axis].includes(stop)) {
        throw new Error(file + ': undocumented breakpoint in ' + condition.trim());
      }
    }
  }
}

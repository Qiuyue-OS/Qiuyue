import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { APPEARANCE_KEY, DEFAULT_APPEARANCE, PALETTES, normalizeColor, normalizeAppearance, themeTokens, contrastRatio, readAppearance, saveAppearance } from '../src/webui/public/theme.js';

test('the top bar does not trap the fixed appearance dialog with a backdrop filter', () => {
  const css = readFileSync(new URL('../src/webui/public/style.css', import.meta.url), 'utf8');
  const { document } = parseHTML(`<style>${css}</style>`);
  const rules = document.querySelector('style')!.sheet!.cssRules;
  const topbarRules = Array.from(rules).filter((rule): rule is CSSStyleRule =>
    'selectorText' in rule && rule.selectorText === '.topbar');
  assert.ok(topbarRules.length);
  for (const { style } of topbarRules) assert.equal(style.getPropertyValue('backdrop-filter') || 'none', 'none');
});

test('appearance accepts HEX colors and rejects CSS or malformed stored values', () => {
  assert.equal(normalizeColor(' abc '), '#AABBCC');
  assert.equal(normalizeColor('#53afB5'), '#53AFB5');
  for (const value of ['', '#1234', '#12345G', 'red', 'url(https://example.com)', null, 123]) assert.equal(normalizeColor(value), null);
  assert.deepEqual(normalizeAppearance({ accent: 'invalid', mode: 'auto' }), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance({ accent: '#ABC', mode: 'dark' }), { accent: '#AABBCC', mode: 'dark' });
});

test('custom colors keep primary buttons and accent text readable in light and dark modes', () => {
  const colors = ['#536FB5', '#8064B2', '#BA6F8D', '#315F4B', '#B88637', '#646874', '#FFFFFF', '#000000', '#FFFF00', '#00FF00', '#FF0000'];
  for (let i = 0; i < 64; i++) colors.push(`#${((i * 2654435761) >>> 8).toString(16).padStart(6, '0')}`);
  for (const color of colors) for (const dark of [false, true]) {
    const tokens = themeTokens(color, dark);
    assert.ok(contrastRatio(tokens['accent-fill'], tokens['on-accent']) >= 4.5, `${color} primary button`);
    for (const surface of ['bg', 'panel', 'accent-soft'] as const) assert.ok(contrastRatio(tokens.accent, tokens[surface]) >= 4.5, `${color} / ${dark} / ${surface}`);
    assert.ok(contrastRatio(tokens['nav-text'], tokens['nav-active']) >= 4.5, `${color} navigation`);
  }
});

test('named themes stay readable in light and dark and set the same variables as accent themes', () => {
  const names = Object.keys(themeTokens(DEFAULT_APPEARANCE.accent)).sort();
  const pairs = [['on-accent', 'accent-fill'], ['text', 'bg'], ['text', 'panel'], ['muted', 'bg'], ['muted', 'panel'],
    ['accent', 'bg'], ['accent', 'panel'], ['accent', 'accent-soft'], ['nav-text', 'nav-active'],
    ['side-text', 'side-bg'], ['side-muted', 'side-bg'], ['side-strong', 'side-bg']] as const;
  for (const [id, palette] of Object.entries(PALETTES)) for (const dark of [false, true]) {
    const tokens = themeTokens(palette.light.accent, dark, id);
    assert.deepEqual(Object.keys(tokens).sort(), names, `${id}: switching themes must not leave a variable behind`);
    for (const [text, surface] of pairs) assert.ok(contrastRatio(tokens[text], tokens[surface]) >= 4.5, `${id} / ${dark ? 'dark' : 'light'} / ${text} on ${surface}`);
  }
});

test('a browser without a stored color gets the persimmon theme and a stored color is kept', () => {
  assert.equal(normalizeAppearance(null).palette, 'persimmon');
  assert.equal(PALETTES.persimmon.light.accent, DEFAULT_APPEARANCE.accent);
  assert.deepEqual(normalizeAppearance({ mode: 'dark' }), { ...DEFAULT_APPEARANCE, mode: 'dark' });
  assert.deepEqual(normalizeAppearance({ accent: '#315F4B', mode: 'light' }), { accent: '#315F4B', mode: 'light' });
});

test('a named theme is stored with the preference and an unknown name falls back to the accent', () => {
  assert.deepEqual(normalizeAppearance({ palette: 'moonlit', accent: '#000000', mode: 'dark' }), { accent: '#2E4E7E', mode: 'dark', palette: 'moonlit' });
  for (const palette of ['missing', 'constructor', '__proto__', 5]) assert.deepEqual(normalizeAppearance({ palette, accent: '#abc', mode: 'light' }), { accent: '#AABBCC', mode: 'light' });
  assert.equal(themeTokens('#2E4E7E', false, 'moonlit')['side-bg'], '#142334');
  assert.notEqual(themeTokens('#2E4E7E', false)['side-bg'], '#142334');
});

test('appearance round-trips only its own browser preference and tolerates denied storage', () => {
  const map = new Map<string, string>();
  const storage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => map.set(key, value) };
  assert.deepEqual(readAppearance(storage), DEFAULT_APPEARANCE);
  assert.equal(saveAppearance(storage, { accent: '#abc', mode: 'dark' }), true);
  assert.equal(map.size, 1);
  assert.deepEqual(readAppearance(storage), { accent: '#AABBCC', mode: 'dark' });
  map.set(APPEARANCE_KEY, '{broken');
  assert.deepEqual(readAppearance(storage), DEFAULT_APPEARANCE);
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.deepEqual(readAppearance(blocked), DEFAULT_APPEARANCE);
  assert.equal(saveAppearance(blocked, DEFAULT_APPEARANCE), false);
});

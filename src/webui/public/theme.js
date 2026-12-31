/** Appearance preferences are browser-local and never part of the daemon configuration. */
export const DEFAULT_APPEARANCE = { accent: '#B44D19', mode: 'system', palette: 'persimmon' };
export const APPEARANCE_KEY = 'qiuyue.webui.appearance.v1';

/**
 * Named themes set every surface by hand. Accent presets and custom colors instead derive the neutrals
 * from that one color (see themeTokens).
 */
export const PALETTES = {
  persimmon: {
    name: ['Persimmon', '暖柿'], moon: ['#FFE7A6', '#F7B23F'], moonInk: '#F7B23F',
    light: { accent: '#B44D19', onAccent: '#FFFFFF', bg: '#F8F8F6', panel: '#FFFFFF', panel2: '#F6F5F2', panel3: '#EFEDE8',
      line: '#E6E5E0', lineStrong: '#D6D4CD', text: '#2A2926', muted: '#66645F', art: '#DE854A',
      side: '#FFFEFC', sideHover: '#F6F5F2', sideLine: '#E9E7E1', sideText: '#464540', sideMuted: '#746F66',
      sideStrong: '#302B26', sideOk: '#2E7D4F', navActive: '#FCEDE2', navText: '#A44216' },
    dark: { accent: '#F4A265', onAccent: '#2A1407', bg: '#1C1411', panel: '#261B16', panel2: '#31231C', panel3: '#3D2C23',
      line: '#3F2E25', lineStrong: '#564033', text: '#F9EEE6', muted: '#C0A89A', art: '#B0673F',
      side: '#150F0C', sideText: '#EFDFD4', sideMuted: '#A89083', navActive: '#3D281D', navText: '#FFC896' },
  },
  moonlit: {
    name: ['Moonlit', '月夜'], moon: ['#FBE6B0', '#F0C239'], moonInk: '#F0C239',
    light: { accent: '#2E4E7E', onAccent: '#FFFFFF', bg: '#F8F4ED', panel: '#FFFFFF', panel2: '#F3EFE6', panel3: '#ECE6DB',
      line: '#E5DFD3', lineStrong: '#D2CBBC', text: '#1C2436', muted: '#5A6377', art: '#93B5CF',
      side: '#142334', sideText: '#DCE2EE', sideMuted: '#93A1BA', navActive: '#FBF5E4', navText: '#1F3A66' },
    dark: { accent: '#9DBBEA', onAccent: '#0D1422', bg: '#0D1422', panel: '#141D2F', panel2: '#1B2539', panel3: '#232E46',
      line: '#263149', lineStrong: '#36425E', text: '#ECEFF6', muted: '#9AA5BD', art: '#6E8FC0',
      side: '#09101D', sideText: '#D5DCEA', sideMuted: '#8391AB', navActive: '#24314E', navText: '#F7DA94' },
  },
  dusk: {
    name: ['Dusk', '暮紫'], moon: ['#FFF1C9', '#F7DA94'], moonInk: '#EBC15C',
    light: { accent: '#5B5399', onAccent: '#FFFFFF', bg: '#F6F4FA', panel: '#FFFFFF', panel2: '#F1EEF7', panel3: '#E9E5F2',
      line: '#E2DEEC', lineStrong: '#CEC8DD', text: '#221F35', muted: '#635E7A', art: '#B0A4E3',
      side: '#2B2650', sideText: '#E5E2F4', sideMuted: '#A8A1CC', navActive: '#F1EDFC', navText: '#453C85' },
    dark: { accent: '#B9AEEB', onAccent: '#171330', bg: '#121020', panel: '#1A172D', panel2: '#221F39', panel3: '#2B2747',
      line: '#2F2B4A', lineStrong: '#413C62', text: '#EFEDF8', muted: '#A39DBF', art: '#8076A3',
      side: '#0D0B19', sideText: '#DDD9EE', sideMuted: '#8F88B0', navActive: '#2D2853', navText: '#D5CCF7' },
  },
  breeze: {
    name: ['Sky', '晴岚'], moon: ['#F8DF72', '#F2BE45'], moonInk: '#F2BE45',
    light: { accent: '#1772B4', onAccent: '#FFFFFF', bg: '#F5F9FC', panel: '#FFFFFF', panel2: '#EDF4F9', panel3: '#E3EDF5',
      line: '#DCE7F0', lineStrong: '#BACCD9', text: '#17293B', muted: '#566B80', art: '#93B5CF',
      side: '#E6F0F8', sideHover: '#DAE9F5', sideLine: '#CCDDEC', sideText: '#2C4763', sideMuted: '#4F6983',
      sideStrong: '#143250', sideOk: '#1F6E4A', navActive: '#FFFFFF', navText: '#125F98' },
    dark: { accent: '#6FB8EA', onAccent: '#08192D', bg: '#0C141D', panel: '#121D29', panel2: '#192634', panel3: '#213040',
      line: '#23344A', lineStrong: '#33485F', text: '#EAF2F8', muted: '#94A9BD', art: '#4E7CA1',
      side: '#0F1A26', sideText: '#D3E2EF', sideMuted: '#8199B0', navActive: '#1D3247', navText: '#A9D7F5' },
  },
  maple: {
    name: ['Maple', '秋枫'], moon: ['#FCE3A6', '#F2BE45'], moonInk: '#F2BE45',
    light: { accent: '#8E354A', onAccent: '#FFFFFF', bg: '#FBF7F0', panel: '#FFFFFF', panel2: '#F5EFE6', panel3: '#EEE5D9',
      line: '#E9DFD2', lineStrong: '#D8CABA', text: '#2B1F23', muted: '#705F63', art: '#D9A08F',
      side: '#361C25', sideText: '#F0E1E0', sideMuted: '#BC9AA0', navActive: '#FBF0DC', navText: '#7A2A3D' },
    dark: { accent: '#E59AAB', onAccent: '#2A0E15', bg: '#171013', panel: '#20161A', panel2: '#2A1D22', panel3: '#35252B',
      line: '#38272E', lineStrong: '#4C363E', text: '#F5ECEC', muted: '#B39EA2', art: '#8E5A62',
      side: '#10090C', sideText: '#E9D9DA', sideMuted: '#9D848A', navActive: '#3E232D', navText: '#F2BE45' },
  },
};

export function normalizeColor(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^#/, '');
  if (/^[\da-f]{6}$/i.test(raw)) return `#${raw.toUpperCase()}`;
  if (/^[\da-f]{3}$/i.test(raw)) return `#${[...raw].map(c => c + c).join('').toUpperCase()}`;
  return null;
}

export function normalizeAppearance(value) {
  const mode = ['light', 'dark', 'system'].includes(value?.mode) ? value.mode : DEFAULT_APPEARANCE.mode;
  if (Object.hasOwn(PALETTES, value?.palette)) return { accent: PALETTES[value.palette].light.accent, mode, palette: value.palette };
  // A stored color is a choice already made; only a preference without one takes the default theme.
  const accent = normalizeColor(value?.accent);
  return accent ? { accent, mode } : { ...DEFAULT_APPEARANCE, mode };
}

const rgb = color => [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
const hex = channels => `#${channels.map(c => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const mix = (a, b, ratio) => hex(rgb(a).map((c, i) => c * (1 - ratio) + rgb(b)[i] * ratio));
const luminance = color => rgb(color).map(c => { c /= 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; })
  .reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);

export function contrastRatio(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

function readable(color, surfaces, dark) {
  const target = dark ? '#FFFFFF' : '#000000';
  for (let step = 0; step <= 100; step++) {
    const candidate = mix(color, target, step / 100);
    if (surfaces.every(surface => contrastRatio(candidate, surface) >= 4.7)) return candidate;
  }
  return target;
}

function paletteTokens({ moon, moonInk, light, dark: night }, dark) {
  const theme = dark ? night : light;
  return {
    bg: theme.bg,
    panel: theme.panel,
    'panel-2': theme.panel2,
    'panel-3': theme.panel3,
    text: theme.text,
    muted: theme.muted,
    line: theme.line,
    'line-strong': theme.lineStrong,
    accent: theme.accent,
    'accent-fill': theme.accent,
    'on-accent': theme.onAccent,
    'accent-hover': mix(theme.accent, theme.onAccent === '#FFFFFF' ? '#000000' : '#FFFFFF', .11),
    'accent-soft': mix(theme.panel, theme.accent, dark ? .17 : .08),
    'accent-line': mix(theme.panel, theme.accent, dark ? .4 : .22),
    'accent-art': theme.art,
    'side-bg': theme.side,
    'side-hover': theme.sideHover ?? mix(theme.side, '#FFFFFF', .065),
    'side-text': theme.sideText,
    'side-muted': theme.sideMuted,
    'side-line': theme.sideLine ?? mix(theme.side, '#FFFFFF', .13),
    'side-strong': theme.sideStrong ?? '#F6F3E8',
    'side-ok': theme.sideOk ?? '#7FD4A1',
    'nav-active': theme.navActive,
    'nav-text': theme.navText,
    'moon-from': moon[0],
    'moon-to': moon[1],
    'moon-ink': moonInk,
  };
}

export function themeTokens(color, dark = false, palette) {
  if (Object.hasOwn(PALETTES, palette)) return paletteTokens(PALETTES[palette], dark);
  const accent = normalizeColor(color) ?? DEFAULT_APPEARANCE.accent;
  const panel = dark ? mix('#161A20', accent, .055) : '#FFFFFF';
  const bg = dark ? mix('#0E1116', accent, .045) : mix('#F6F4EE', accent, .028);
  const panel2 = dark ? mix('#1E232B', accent, .075) : mix('#F2F0EA', accent, .035);
  const soft = mix(panel, accent, dark ? .19 : .085);
  const side = dark ? mix('#0B0E12', accent, .16) : mix('#172221', accent, .26);
  const navActive = dark ? mix('#1D242D', accent, .24) : mix('#FAF9F4', accent, .13);
  const onAccent = contrastRatio(accent, '#FFFFFF') >= contrastRatio(accent, '#000000') ? '#FFFFFF' : '#000000';
  const readableAccent = readable(accent, [bg, panel, soft], dark);
  return {
    bg,
    panel,
    'panel-2': panel2,
    'panel-3': dark ? mix('#252B35', accent, .08) : mix('#EBE8DF', accent, .04),
    text: dark ? '#ECEFF3' : '#1E242B',
    muted: dark ? '#9AA3B1' : '#5D6671',
    line: dark ? mix(panel, '#FFFFFF', .11) : mix('#E2DFD6', accent, .06),
    'line-strong': dark ? mix(panel, '#FFFFFF', .19) : mix('#CFCBC0', accent, .09),
    accent: readableAccent,
    'accent-fill': accent,
    'on-accent': onAccent,
    'accent-hover': mix(accent, onAccent === '#FFFFFF' ? '#000000' : '#FFFFFF', .11),
    'accent-soft': soft,
    'accent-line': mix(panel, accent, dark ? .42 : .24),
    'accent-art': mix(panel, accent, dark ? .52 : .56),
    'side-bg': side,
    'side-hover': mix(side, '#FFFFFF', .065),
    'side-text': mix(side, '#F5F3EC', .84),
    'side-muted': mix(side, '#E5E2D8', .62),
    'side-line': mix(side, '#FFFFFF', .13),
    'side-strong': '#F6F3E8',
    'side-ok': '#7FD4A1',
    'nav-active': navActive,
    'nav-text': readable(accent, [navActive], dark),
    'moon-from': '#F3E8C4',
    'moon-to': '#D8C897',
    'moon-ink': '#E6BD6B',
  };
}

export function readAppearance(storage) {
  try { return normalizeAppearance(JSON.parse(storage.getItem(APPEARANCE_KEY))); }
  catch { return { ...DEFAULT_APPEARANCE }; }
}

export function saveAppearance(storage, value) {
  try { storage.setItem(APPEARANCE_KEY, JSON.stringify(normalizeAppearance(value))); return true; }
  catch { return false; }
}

export function applyAppearance(value, root = document.documentElement, systemDark = matchMedia('(prefers-color-scheme: dark)').matches) {
  const preference = normalizeAppearance(value);
  const dark = preference.mode === 'dark' || (preference.mode === 'system' && systemDark);
  root.dataset.theme = dark ? 'dark' : 'light';
  // Named palettes live in tokens.css. Only a custom accent needs inline overrides.
  if (preference.palette) root.dataset.palette = preference.palette;
  else delete root.dataset.palette;
  for (const [name, color] of Object.entries(themeTokens(preference.accent, dark, preference.palette))) {
    if (preference.palette) root.style.removeProperty(`--${name}`);
    else root.style.setProperty(`--${name}`, color);
  }
}

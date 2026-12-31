import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { workbenchCss } from '../src/webui/routes/assets.js';
import { html, Modal, setLang } from '../src/webui/public/lib.js';
import { Overview } from '../src/webui/public/pages/overview.js';
import { APPEARANCE_KEY, DEFAULT_APPEARANCE, PALETTES, applyAppearance, normalizeColor, normalizeAppearance, themeTokens, contrastRatio, readAppearance, saveAppearance } from '../src/webui/public/theme.js';

function readStyleSheet() {
  const css = readFileSync(new URL('../src/webui/public/style.css', import.meta.url), 'utf8') + workbenchCss();
  const { document } = parseHTML(`<style>${css}</style>`);
  return { css, rules: Array.from(document.querySelector('style')!.sheet!.cssRules) };
}

test('switching from a custom accent to a named palette returns every surface to CSS', () => {
  const { document } = parseHTML('<html><body></body></html>');
  const root = document.documentElement;
  applyAppearance({ accent: '#123456', mode: 'light' }, root, false);
  assert.equal(root.style.getPropertyValue('--accent-fill'), '#123456');
  for (const palette of Object.keys(PALETTES)) {
    applyAppearance({ palette, mode: 'dark' }, root, false);
    assert.equal(root.dataset.theme, 'dark');
    assert.equal(root.dataset.palette, palette);
    for (const name of Object.keys(themeTokens('#123456'))) assert.ok(!root.style.getPropertyValue('--' + name), name);
    applyAppearance({ accent: '#123456', mode: 'light' }, root, false);
    assert.equal(root.dataset.palette, undefined);
    assert.equal(root.style.getPropertyValue('--accent-fill'), '#123456');
  }
});

test('workbench styles share the eight type roles and keep page overrides after shared components', () => {
  const { css } = readStyleSheet();
  // The illustrated first meeting has its own responsive display typography.
  const onboarding = readFileSync(new URL('../src/webui/public/onboarding.css', import.meta.url), 'utf8');
  assert.ok(css.includes(onboarding));
  const styles = css.replace(onboarding, '');
  const sizes = new Set<string>();
  for (const [, value] of styles.matchAll(/\bfont(?:-size)?:\s*([^;}]+)/g)) {
    if (value!.trim() === 'inherit') continue;
    const size = /var\(--type-([\w-]+)\)/.exec(value!);
    assert.ok(size, value);
    sizes.add(size[1]!);
  }
  assert.deepEqual(sizes, new Set(['micro', 'caption', 'label', 'body', 'lead', 'heading', 'title', 'display']));
  const shared = styles.indexOf('.card {');
  assert.ok(shared >= 0 && styles.indexOf('.app-card {') > shared);
  assert.ok(styles.indexOf('.app-view-heading {') > shared);
  assert.ok(styles.lastIndexOf('.local-chat-composer-fields textarea {') > styles.indexOf('.local-chat-composer-fields textarea {'));
});

test('development filters keep wide tab lists scrollable within their own row', () => {
  const { css } = readStyleSheet();
  assert.match(css, /\.filters > \.tabs\s*\{[^}]*max-width:\s*100%/);
  assert.match(css, /\.tabs\s*\{[^}]*overflow-x:\s*auto/);
});

test('chat reserves reading space and provides a scroll fallback for oversized controls', () => {
  const { css } = readStyleSheet();
  assert.match(css, /\.local-chat-stage\s*\{[^}]*min-height:\s*[1-9]/);
  assert.match(css, /\.local-chat-room\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.local-chat-stream\s*\{[^}]*overflow-y:\s*auto/);
});

function mountDom(t: TestContext) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="app"></div></body></html>');
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const globals = {
    window,
    document,
    location: { hash: '#/overview' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener(type: string, fn: (...args: any[]) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (...args: any[]) => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const app = document.getElementById('app')!;
  t.after(() => {
    render(null, app);
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const dispatchGlobal = (type: string, event: any) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };
  return { document, window, app, dispatchGlobal };
}

test('the top bar does not trap the fixed appearance dialog with a backdrop filter', () => {
  const { rules } = readStyleSheet();
  const topbarRules = rules.filter((rule): rule is CSSStyleRule =>
    'selectorText' in rule && rule.selectorText === '.topbar');
  assert.ok(topbarRules.length);
  for (const { style } of topbarRules) assert.equal(style.getPropertyValue('backdrop-filter') || 'none', 'none');
});

test('modal backdrop stacking order sits above every page chrome layer and compensates scrollbar width', () => {
  const { css, rules } = readStyleSheet();
  const collectStyleRules = (list: Iterable<CSSRule>): CSSStyleRule[] => {
    const out: CSSStyleRule[] = [];
    for (const rule of list) {
      if ('selectorText' in rule) out.push(rule as CSSStyleRule);
      else if ('cssRules' in rule && rule.cssRules) out.push(...collectStyleRules(Array.from(rule.cssRules as ArrayLike<CSSRule>)));
    }
    return out;
  };
  const styleRules = collectStyleRules(rules);
  const bySelector = (selector: string) => styleRules.filter(rule => rule.selectorText === selector);
  const zIndexOf = (selector: string) => {
    const values = bySelector(selector).map(rule => Number(rule.style.getPropertyValue('z-index'))).filter(Number.isFinite);
    assert.ok(values.length, `expected numeric z-index on ${selector}`);
    return Math.max(...values);
  };

  const modalZ = zIndexOf('.modal-back');
  const toastsZ = zIndexOf('.toasts');
  const confirmZ = zIndexOf('.confirm-choice.modal-back');
  const topbarZ = zIndexOf('.topbar');
  const savebarZ = zIndexOf('.savebar');

  assert.ok(modalZ > topbarZ, `modal backdrop (${modalZ}) must sit above sticky topbar (${topbarZ})`);
  assert.ok(modalZ > savebarZ, `modal backdrop (${modalZ}) must sit above sticky savebar (${savebarZ})`);
  assert.ok(toastsZ > modalZ, `passive toasts (${toastsZ}) must remain visible above regular modals (${modalZ})`);
  assert.ok(confirmZ > toastsZ, `confirmation dialogs (${confirmZ}) must sit above toasts (${toastsZ})`);

  for (const rule of styleRules) {
    const z = Number(rule.style.getPropertyValue('z-index'));
    if (!Number.isFinite(z) || z <= 0) continue;
    if (['.modal-back', '.toasts', '.confirm-choice.modal-back'].includes(rule.selectorText)) continue;
    assert.ok(z < modalZ, `${rule.selectorText} z-index (${z}) must stay below .modal-back (${modalZ})`);
  }

  const modalRule = bySelector('.modal-back')[0]!;
  assert.equal(modalRule.style.getPropertyValue('position'), 'fixed');
  assert.match(modalRule.style.getPropertyValue('backdrop-filter'), /blur\(/);
  assert.equal(modalRule.style.getPropertyValue('overscroll-behavior'), 'contain');

  const topbarRule = bySelector('.topbar')[0]!;
  assert.match(topbarRule.style.getPropertyValue('padding'), /--modal-scrollbar-width/);
  assert.match(topbarRule.style.getPropertyValue('margin-right'), /--modal-scrollbar-width/);
  assert.match(topbarRule.style.getPropertyValue('--topbar-pad-x'), /px/);

  const toastsRule = bySelector('.toasts')[0]!;
  assert.match(toastsRule.style.getPropertyValue('left'), /--modal-scrollbar-width/);

  // Do not force a permanent scrollbar gutter on the root document (which leaves a blank right strip on short pages).
  for (const selector of ['html', 'body', 'html, body']) {
    for (const rule of bySelector(selector)) {
      assert.equal(rule.style.getPropertyValue('scrollbar-gutter'), '');
    }
  }
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*(?:1180|680)px\)[^}]*\.topbar\s*\{[^}]*\bpadding(?:-inline)?\s*:/);
});

test('shared WebUI alignment invariants prevent badge stacking, asymmetric zero padding, and modal/table drift', () => {
  const { css, rules } = readStyleSheet();
  const collectStyleRules = (list: Iterable<CSSRule>): CSSStyleRule[] => {
    const out: CSSStyleRule[] = [];
    for (const rule of list) {
      if ('selectorText' in rule) out.push(rule as CSSStyleRule);
      else if ('cssRules' in rule && rule.cssRules) out.push(...collectStyleRules(Array.from(rule.cssRules as ArrayLike<CSSRule>)));
    }
    return out;
  };
  const styleRules = collectStyleRules(rules);
  const bySelector = (selector: string) => styleRules.filter(rule => rule.selectorText === selector);

  // 1. Badges and table headers stay horizontal single-line so CJK labels (写操作 / 只读 / 记忆复盘) never stack vertically.
  const badgeRule = bySelector('.badge')[0];
  assert.ok(badgeRule, 'expected .badge rule');
  assert.equal(badgeRule.style.getPropertyValue('white-space'), 'nowrap');
  assert.equal(badgeRule.style.getPropertyValue('overflow-wrap'), '');

  const tableThRule = bySelector('.table th')[0];
  assert.ok(tableThRule, 'expected .table th rule');
  assert.equal(tableThRule.style.getPropertyValue('white-space'), 'nowrap');

  // 2. Modal footers, card heads, and 2-column form labels enforce clean alignment.
  const modalFootRule = bySelector('.modal-foot')[0];
  assert.ok(modalFootRule, 'expected .modal-foot rule');
  assert.equal(modalFootRule.style.getPropertyValue('align-items'), 'center');

  const cardHeadRule = bySelector('.card-head')[0];
  assert.ok(cardHeadRule, 'expected .card-head rule');
  assert.equal(cardHeadRule.style.getPropertyValue('align-items'), 'center');

  const fieldLabelRule = bySelector('.field-label')[0];
  assert.ok(fieldLabelRule, 'expected .field-label rule');
  assert.equal(fieldLabelRule.style.getPropertyValue('min-height'), '26px');

  // 3. Direct-child search cap never shrinks .search-field inputs inside PermissionsModal.
  assert.equal(styleRules.some(rule => /^\.filters\s+input\[type=["']?search["']?\]$/.test(rule.selectorText)), false, '.filters must not cap nested .search-field inputs');
  assert.ok(styleRules.some(rule => /^\.filters\s*>\s*input\[type=["']?search["']?\]$/.test(rule.selectorText)), '.filters > input[type=search] caps only direct search inputs');

  // 4. Desktop settings tools keep symmetric button padding (no zero-start padding collision on hover)
  //    and Config secondary sidebar removes redundant .toc-links while aligning group labels and buttons.
  assert.doesNotMatch(css, /\.desktop-settings\s+\.desktop-tools\s+button:first-child\s*\{[^}]*padding-inline-start:\s*0/);
  assert.equal(bySelector('.toc-links').length, 0, '.toc-links rules must be removed with redundant sidebar links');
  const tocGroupRule = bySelector('.toc-group-label')[0];
  const tocBtnRule = bySelector('.toc button')[0];
  assert.ok(tocGroupRule && tocBtnRule);
  const tokens = readFileSync(new URL('../src/webui/public/tokens.css', import.meta.url), 'utf8');
  assert.match(tokens, /--space-field:\s*12px;/);
  assert.match(tocGroupRule.style.getPropertyValue('padding'), /var\(--space-field\)/);
  assert.match(tocBtnRule.style.getPropertyValue('padding'), /var\(--space-field\)/);

  // 5. Segmented controls inside modals do not leave an empty trailing track gap.
  const modalSeg = bySelector('.modal-body > .segmented')[0];
  assert.ok(modalSeg);
  assert.equal(modalSeg.style.getPropertyValue('align-self'), 'flex-start');
  const themeSegBtn = bySelector('.theme-dialog .segmented button')[0];
  assert.ok(themeSegBtn);
  assert.match(themeSegBtn.style.getPropertyValue('flex'), /^1(\s|$)/);

  // 6. Unified form-control min-height uses zero-specificity :where(...) so mobile overrides win.
  assert.match(css, /:where\(input:not\(\[type=checkbox\][^)]*\),\s*select\)\s*\{[^}]*min-height:\s*38px/);
});

test('modals portal directly onto document.body so topbar, KPI metrics, and switches never pierce the backdrop', async t => {
  const { document, app } = mountDom(t);
  const { Appearance } = await import('../src/webui/public/appearance.js');
  setLang('en');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));

  const overview = {
    identityName: 'Qiuyue',
    config: { valid: true, hash: 'h1' },
    daemon: { running: true, startedAt: Date.now() - 60_000, changed: [] },
    service: { mode: 'managed', unit: 'managed', state: 'active' },
    activity: {},
    status: {
      ready: true, paused: false, lifeEnabled: true,
      modelCallsToday: 0, actionsThisHour: 0, pendingEvents: 0,
      contextTokens: 17340, inputBudget: 93184, wakes: [], pursuits: [], actions: [],
    },
    counts: { experience: 3 },
    context: { continues: null, unknown: true, apps: [] },
    busy: [],
    job: null,
    onboarding: {
      configExists: true, configValid: true, personaExists: true,
      modelReady: true, hasEnabledChat: true, hasEvents: true, ready: true,
    },
  };
  const live = { connected: true, status: overview.status, items: [] };

  await act(async () => {
    render(html`
      <div class="shell">
        <div class="workspace">
          <header class="topbar"><${Appearance} /></header>
          <main class="content">
            <${Overview} overview=${overview} live=${live} subtab="now" />
          </main>
        </div>
      </div>
    `, app);
    await setImmediate();
  });

  // Confirm the page renders the exact stacking-context triggers from the bug report:
  // .topbar (sticky z-index:12), .activity-hero (isolation:isolate), .overview-metrics, and .switch.
  const hero = app.querySelector('.activity-hero')!;
  const topbar = app.querySelector('.topbar')!;
  assert.ok(hero, 'expected .activity-hero');
  assert.ok(app.querySelector('.overview-metrics'), 'expected KPI metrics row');
  assert.ok(app.querySelector('.switch .slider'), 'expected autonomous life toggle switch');

  // 1. Open "Restart…" inside .activity-hero (isolation: isolate).
  const restartBtn = [...hero.querySelectorAll('button')].find(btn => btn.textContent?.includes('Restart'))!;
  assert.ok(restartBtn, 'expected Restart button inside .activity-hero');
  await act(() => { restartBtn.click(); });

  const restartBackdrop = document.querySelector('.modal-back')!;
  assert.ok(restartBackdrop, 'expected restart modal backdrop');
  assert.equal(hero.querySelector('.modal-back'), null, 'restart modal must NOT be trapped inside .activity-hero');
  assert.equal(app.querySelector('.modal-back'), null, 'restart modal must portal outside #app / .shell');
  assert.equal(restartBackdrop.parentElement?.parentElement, document.body, 'modal portal must mount directly under document.body');

  // Close restart modal and verify portal cleanup.
  await act(() => { restartBackdrop.querySelector<HTMLButtonElement>('.modal > .card-head button')!.click(); });
  assert.equal(document.querySelector('.modal-portal'), null, 'closing modal must remove its portal node');

  // 2. Open "Appearance" inside .topbar (position: sticky; z-index: 12).
  const appearanceBtn = topbar.querySelector<HTMLButtonElement>('.theme-trigger')!;
  assert.ok(appearanceBtn, 'expected Appearance trigger inside .topbar');
  await act(() => { appearanceBtn.click(); });

  const themeBackdrop = document.querySelector('.theme-dialog.modal-back')!;
  assert.ok(themeBackdrop, 'expected appearance modal backdrop');
  assert.equal(topbar.querySelector('.modal-back'), null, 'appearance modal must NOT be trapped inside .topbar');
  assert.equal(themeBackdrop.parentElement?.parentElement, document.body, 'appearance modal portal must mount directly under document.body');

  await act(() => { themeBackdrop.querySelector<HTMLButtonElement>('.modal-foot .primary')!.click(); });
  assert.equal(document.querySelector('.modal-portal'), null, 'closing appearance modal must remove its portal node');
});

test('modal scroll lock compensates classic and fractional-DPI scrollbars without shifting overlay scrollbars or nested dialogs', async t => {
  const { document, window, app, dispatchGlobal } = mountDom(t);
  const root = document.documentElement;
  const body = document.body;

  // 1. Classic scrollbar (Windows/Linux 17px via innerWidth - clientWidth fallback when layout rects are 0).
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  Object.defineProperty(root, 'clientWidth', { configurable: true, value: 1423 });

  const focusCalls: { el: string; options: unknown }[] = [];
  const trigger = document.createElement('button');
  trigger.textContent = 'Open';
  trigger.focus = ((options?: unknown) => { focusCalls.push({ el: 'trigger', options }); }) as any;
  app.appendChild(trigger);
  Object.defineProperty(document, 'activeElement', { configurable: true, value: trigger });

  let closed = false;
  await act(() => {
    render(html`<${Modal} title="Classic" onClose=${() => { closed = true; }}><p>Body</p><//>`, app);
  });
  assert.equal(body.style.overflow, 'hidden');
  assert.equal(body.style.paddingRight, '17px');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '17px');

  await act(() => { render(null, app); });
  assert.equal(body.style.overflow, '');
  assert.equal(body.style.paddingRight, '');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '');
  assert.deepEqual(focusCalls.at(-1), { el: 'trigger', options: { preventScroll: true } });
  assert.equal(closed, false);

  // 2. Fractional Windows DPI (150%): getBoundingClientRect().width expands by 15.3333px when overflow:hidden removes scrollbar,
  //    while integer innerWidth - clientWidth rounds to 16px. Exact subpixel delta must win.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1707 });
  Object.defineProperty(root, 'clientWidth', { configurable: true, value: 1691 });
  root.getBoundingClientRect = (() => ({
    width: body.style.overflow === 'hidden' ? 1706.6667 : 1691.3333,
    height: 1000, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0,
  })) as any;
  body.style.paddingRight = '8px';

  await act(() => {
    render(html`<${Modal} title="HiDPI"><p>Body</p><//>`, app);
  });
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '15.333px');
  assert.equal(body.style.paddingRight, 'calc(8px + 15.333px)');

  await act(() => { render(null, app); });
  assert.equal(body.style.paddingRight, '8px');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '');
  body.style.paddingRight = '';

  // 3. Overlay scrollbar / short page (macOS 0px): beforeWidth === afterWidth even if integer rounding differs by 1px.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1707 });
  Object.defineProperty(root, 'clientWidth', { configurable: true, value: 1706 });
  root.getBoundingClientRect = (() => ({
    width: 1706.6667, height: 1000, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0,
  })) as any;

  await act(() => {
    render(html`<${Modal} title="Overlay"><p>Body</p><//>`, app);
  });
  assert.equal(body.style.overflow, 'hidden');
  assert.equal(body.style.paddingRight, '');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '');
  await act(() => { render(null, app); });

  // 4. Nested modals: second modal preserves first modal's scrollbar compensation, mounts after first in DOM,
  //    and Escape closes only the topmost modal before unlocking on the last close.
  root.getBoundingClientRect = (() => ({
    width: body.style.overflow === 'hidden' ? 1440 : 1425,
    height: 1000, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0,
  })) as any;
  const closedOrder: string[] = [];
  const renderPair = (showChild: boolean) => act(() => {
    render(html`
      <${Modal} title="Parent" onClose=${() => closedOrder.push('parent')}>
        <p>Parent</p>
        ${showChild ? html`<${Modal} title="Child" onClose=${() => closedOrder.push('child')}><p>Child</p><//>` : null}
      <//>
    `, app);
  });

  await renderPair(true);
  const portals = [...document.body.querySelectorAll('.modal-portal')];
  assert.equal(portals.length, 2, 'nested modals should each mount their own top-level portal');
  assert.equal(portals[0]!.querySelector('[role="dialog"]')?.getAttribute('aria-label'), 'Parent');
  assert.equal(portals[1]!.querySelector('[role="dialog"]')?.getAttribute('aria-label'), 'Child');
  assert.equal(body.style.paddingRight, '15px');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '15px');

  dispatchGlobal('keydown', { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
  assert.deepEqual(closedOrder, ['child'], 'Escape must close only the topmost nested modal');

  await renderPair(false);
  assert.equal(body.style.overflow, 'hidden', 'scroll lock stays active while parent modal remains open');
  assert.equal(body.style.paddingRight, '15px', 'scrollbar compensation stays intact while parent modal remains open');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '15px');

  await act(() => { render(null, app); });
  assert.equal(body.style.overflow, '');
  assert.equal(body.style.paddingRight, '');
  assert.equal(root.style.getPropertyValue('--modal-scrollbar-width'), '');
  assert.equal(document.querySelectorAll('.modal-portal').length, 0);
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

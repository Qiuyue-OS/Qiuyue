import { useLayoutEffect } from 'preact/hooks';
import { Icon } from './icons.js';
import { confirmAction, html, t, useState } from './lib.js';

export function DetailLink({ href, children }) {
  return html`<a class="detail-link" href=${href}>${children}<${Icon} name="next" /></a>`;
}

// These links change pages. Keep them separate from arrow-key tablists that switch views in place.
export function PageSections({ route }) {
  const { page: current, sections } = route;
  if (sections.length < 2) return null;
  return html`<nav class="page-sections" aria-label=${sections[0].label()}>
    ${sections.map(page => html`<a key=${page.id} href=${'#/' + page.id} aria-current=${page === current ? 'page' : undefined}>
      <${Icon} name=${page.icon} />${page.label()}
    </a>`)}
  </nav>`;
}

/** The first section is also the fallback for old or mistyped deep links. */
export function useSection(page, requested, choices, initial = choices[0]) {
  // A routed view has a single source of truth. When Back overtakes a
  // queued hashchange, the route may never leave its previous value.
  const [local, select] = useState(initial);
  const current = requested ?? local;
  const change = next => {
    if (!choices.includes(next)) return;
    if (requested == null) select(next);
    else if (globalThis.location) location.hash = '#/' + page + (next === choices[0] ? '' : '/' + next);
  };
  return [choices.includes(current) ? current : choices[0], change];
}

// Count active editors, including hidden tabs. Draft text and secrets never go to browser storage.
const editors = new Set();
function warnOnUnload(event) {
  event.preventDefault();
  event.returnValue = '';
}
export function useUnsavedChanges(dirty, warning = '', survivesNavigation = false) {
  useLayoutEffect(() => {
    if (!dirty) return;
    const editor = { warning, survivesNavigation };
    editors.add(editor);
    if (editors.size === 1) globalThis.addEventListener?.('beforeunload', warnOnUnload);
    return () => {
      editors.delete(editor);
      if (!editors.size) globalThis.removeEventListener?.('beforeunload', warnOnUnload);
    };
  }, [dirty, warning, survivesNavigation]);
}

export async function canLeavePage() {
  const leaving = [...editors].filter(editor => !editor.survivesNavigation);
  if (!leaving.length) return true;
  const warnings = new Set(leaving.map(editor => editor.warning || t(
    'Discard unsaved changes and leave this page?', '放弃未保存的修改并离开此页？',
  )));
  return confirmAction([...warnings].join(' '), t('Discard and leave', '放弃并离开'), true);
}

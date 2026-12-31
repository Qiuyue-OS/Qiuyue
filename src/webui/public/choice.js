import { toChildArray } from 'preact';
import { chooseOption, html, Segments, t, useLayoutEffect, useRef, useState } from './lib.js';
import { Icon } from './icons.js';

// Use the top layer so a scrolling card, wizard or modal never clips the list.
// Only the open picker needs to follow scroll, resize and the mobile keyboard.
function follow(box, field) {
  const viewport = window.visualViewport;
  const position = () => {
    const rect = field.getBoundingClientRect();
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? innerWidth, height = viewport?.height ?? innerHeight;
    const below = top + height - rect.bottom, above = rect.top - top;
    const flip = below < 300 && above > below;
    const panelWidth = Math.min(width - 24, Math.max(280, rect.width));
    box.style.width = panelWidth + 'px';
    box.style.left = Math.max(left + 12, Math.min(rect.left, left + width - panelWidth - 12)) + 'px';
    box.style.setProperty('--choice-height', Math.min(height - 24, Math.max(150, (flip ? above : below) - 18)) + 'px');
    box.style.top = flip ? 'auto' : Math.max(top + 12, Math.min(rect.bottom + 6, top + height - 162)) + 'px';
    box.style.bottom = flip ? innerHeight - Math.min(top + height - 12, Math.max(rect.top - 6, top + 162)) + 'px' : 'auto';
  };
  position();
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, true);
  viewport?.addEventListener('resize', position);
  viewport?.addEventListener('scroll', position);
  return () => {
    window.removeEventListener('resize', position);
    window.removeEventListener('scroll', position, true);
    viewport?.removeEventListener('resize', position);
    viewport?.removeEventListener('scroll', position);
  };
}

function Results({ select, close, searchable }) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = Array.from(select.options).filter(option =>
    !needle || option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle));
  const choose = option => {
    close();
    chooseOption(select, option);
  };
  const move = event => {
    if (event.isComposing) return;
    if (event.key === 'Tab') {
      close();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter' && event.target.tagName === 'INPUT') {
      event.preventDefault();
      const first = matches.find(option => !option.disabled);
      if (needle && first) choose(first);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll('input, button:enabled')];
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(items.indexOf(event.target) + step + items.length) % items.length]?.focus();
    }
  };
  return html`<div class="choice-results" onKeyDown=${move}>
    ${searchable && html`<div class="search-field">
      <${Icon} name="search" />
      <input type="search" autofocus autocomplete="off" aria-label=${t('Search options', '搜索选项')}
        placeholder=${t('Search options…', '搜索选项…')} value=${query} onInput=${e => setQuery(e.currentTarget.value)} />
    </div>`}
    <div class="choice-list">
      ${matches.map(option => html`<button type="button" key=${option.index} tabindex="-1" disabled=${option.disabled}
        aria-pressed=${option.selected} onClick=${() => choose(option)}>
        <span>${option.label}</span>
        ${option.selected && html`<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4 10-10" /></svg>`}
      </button>`)}
      ${!matches.length && html`<p class="small muted" role="status">${t('No matches', '没有匹配的选项')}</p>`}
    </div>
  </div>`;
}

// The select owns the form value, labels, disabled state, native keyboard
// navigation and change handler. The popup is an additional way to select it.
function Picker({ children, searchable, compact, icon, class: extra = '', ...props }) {
  const field = useRef(null), trigger = useRef(null), panel = useRef(null);
  const [open, setOpen] = useState(false);
  const enhanced = typeof HTMLButtonElement !== 'undefined' && 'popoverTargetElement' in HTMLButtonElement.prototype;
  const [caption, setCaption] = useState('');
  const close = () => {
    panel.current.hidePopover();
    trigger.current.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!enhanced) return;
    const box = panel.current;
    // Modals render in independent Preact roots. Link the elements directly
    // so a picker inside a dialog cannot target one on the page behind it.
    trigger.current.popoverTargetElement = box;
    const sync = event => setOpen(event.newState === 'open');
    const focus = () => {
      if (!box.matches(':popover-open') || box.contains(document.activeElement)) return;
      const target = box.querySelector('input, button[aria-pressed=true]:enabled') ?? box.querySelector('button:enabled');
      target?.focus({ preventScroll: true });
      if (target?.tagName === 'BUTTON') target.scrollIntoView({ block: 'nearest' });
    };
    box.addEventListener('beforetoggle', sync);
    box.addEventListener('toggle', focus);
    return () => {
      box.removeEventListener('beforetoggle', sync);
      box.removeEventListener('toggle', focus);
    };
  }, [enhanced]);
  useLayoutEffect(() => {
    if (!open) return;
    return follow(panel.current, trigger.current);
  }, [open]);
  useLayoutEffect(() => {
    if (enhanced && !props['aria-label']) {
      const text = field.current.labels?.[0]?.textContent?.trim() ?? '';
      if (caption !== text) setCaption(text);
    }
    if (open && (field.current.matches(':disabled') || !field.current.getClientRects().length)) panel.current.hidePopover();
  });
  const label = props['aria-label'] || caption || t('Options', '选项');
  return html`<span class=${['choice', extra, compact && 'compact'].filter(Boolean).join(' ')}>
    <select ref=${field} ...${props}>${children}</select>
    ${!enhanced ? html`<span class="choice-fallback" aria-hidden="true"><${Icon} name="sliders" /></span>` : html`
      <button type="button" class="choice-open" ref=${trigger} disabled=${props.disabled}
        aria-haspopup="dialog" aria-expanded=${open}
        aria-label=${t(`Change ${label}`, `更换${label}`)}>
        ${icon && html`<${Icon} name=${icon} />`}
        <span>${compact ? html`<${Icon} name="search" />` : t('Change', '更换')}</span>
      </button>
      <div class="choice-popup" ref=${panel} popover="auto" role=${open ? 'dialog' : undefined} aria-label=${open ? label : undefined}
        onFocusOut=${event => {
          if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.hidePopover();
        }}>
        ${open && html`<${Results} select=${field.current} searchable=${searchable} close=${close} />`}
      </div>`}
  </span>`;
}

export function Choice({ mode, children, ...props }) {
  const options = toChildArray(children).filter(child => child.type === 'option');
  const short = !mode && options.length >= 2 && options.length <= 4 &&
    options.every(option => String(option.props.children).length <= 16);
  if (mode === 'segments' || short) return html`<${Segments} ...${props}>${options}<//>`;
  return html`<${Picker} ...${props} searchable=${mode === 'search' || options.length > 5}>${options}<//>`;
}

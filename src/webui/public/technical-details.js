import { html, t, useLayoutEffect, useRef, useState } from './lib.js';

/** Only pass machine identifiers here. Never copy the surrounding record. */
export function TechnicalField({ label, value }) {
  const [feedback, setFeedback] = useState('');
  const request = useRef(0);
  const code = useRef(null);
  useLayoutEffect(() => {
    setFeedback('');
    return () => { request.current++; };
  }, [value]);
  const copy = async () => {
    const current = ++request.current;
    setFeedback('');
    try {
      await navigator.clipboard.writeText(value);
      if (current === request.current) setFeedback(t('Copied', '已复制'));
    } catch {
      if (current !== request.current) return;
      const selection = window.getSelection?.();
      if (selection && code.current) selection.selectAllChildren(code.current);
      setFeedback(t('Select the value and copy manually.', '请选中原值手动复制。'));
    }
  };
  return html`<div class="tech-field">
    <span class="muted small">${label}</span>
    <code ref=${code} dir="ltr">${value}</code>
    <button type="button" class="ghost tiny" aria-label=${t(`Copy ${label}`, `复制${label}`)} onClick=${copy}>${t('Copy', '复制')}</button>
    <span role="status" class="small">${feedback}</span>
  </div>`;
}

export function numberedFields(label, values = []) {
  return values.map((value, i) => [`${label} ${i + 1}`, value]);
}

export function TechnicalDetails({ fields, children, summary, class: extra = '' }) {
  const [open, setOpen] = useState(false);
  const rows = fields.filter(([, value]) => typeof value === 'string' && value);
  if (!rows.length && !children) return null;
  return html`<details class=${`tech-details ${extra}`} onToggle=${event => setOpen(event.currentTarget.open)}>
    <summary>${summary ?? t('Technical details', '技术详情')}</summary>
    ${open ? html`<div class="tech-fields">
      ${rows.map(([label, value]) => html`<${TechnicalField} key=${label} label=${label} value=${value} />`)}
      ${children}
    </div>` : null}
  </details>`;
}

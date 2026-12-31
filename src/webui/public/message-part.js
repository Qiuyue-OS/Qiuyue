import { html, t } from './lib.js';
import { Icon } from './icons.js';

// Text, IDs and symbols are inert. Only the containing view handles media and links.
export function MessagePart({ part }) {
  if (part.kind === 'text') return part.text;
  if (part.kind === 'mention') {
    const name = part.text.replace(/^@+/, '');
    const id = part.id || (/^\d{6,}$/.test(name) ? name : '');
    const label = !part.id && name === 'all' ? t('everyone', '全体成员')
      : id && name === id && id.length > 5 ? '…' + id.slice(-4) : name;
    return html`<bdi class="message-mention" title=${id ? '@' + id : undefined}>@${label}</bdi>`;
  }
  if (part.kind === 'face') {
    const id = part.id || (/^\d+$/.test(part.text) ? part.text : '');
    const symbol = part.symbol || (/^\p{Extended_Pictographic}/u.test(part.text) && part.text.length <= 16 ? part.text : '');
    const name = part.name || (part.text !== id && !symbol ? part.text : t('Emoji', '表情'));
    const title = name + (id ? ' · ' + id : '');
    if (symbol) return html`<span class="message-emoji" title=${title}>${symbol}</span>`;
    return html`<span class="message-inline-label" title=${title}><${Icon} name="smile" />${name}</span>`;
  }
  const icon = { record: 'pulse', video: 'play', forward: 'chat' }[part.kind] || 'attachment';
  return html`<span class="message-inline-label"><${Icon} name=${icon} />${part.text}</span>`;
}

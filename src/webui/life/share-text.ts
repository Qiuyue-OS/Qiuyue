import { hasPrivateReferences } from '../../persona-card.js';
import { maskInlineData } from '../../prompt-itemization.js';
import { redactActionText, redactHeaderFragments } from '../../store/conversations.js';

// Match the monitor's sensitive keys in free text as well as structured headers. Omit the rest of
// a credential-bearing line, since cookies and authorization values can contain spaces and separators.
const chronicleSecret = /(?:api[\s_-]?key|(?:access|refresh|auth|session|client|private)?[\s_-]?(?:key|token)|ticket|p?skey|bkn|authorization|password|secret|cookie|credential|pt4token|signature)["'\s]*[:=：]|(?:api[\s_-]?key|authorization|bearer|password|secret)\s+\S|\bsk-[\w-]{4,}/i;

export function withoutSecrets(value: string) {
  return redactHeaderFragments(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ''))
    .replace(/(?:https?:)?\/\/[^\s<>"'，。；、）]+/gi, '…')
    .replace(/\?[^\s<>"'，。；、）]*=[^\s<>"'，。；、）]*/g, '…')
    .split(/\r\n?|\n/).map(line => {
      const cut = line.search(chronicleSecret);
      return cut < 0 ? line : line.slice(0, cut) + '…';
    }).join('\n')
    .replace(/(?:\b[\w-]+:)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|#[a-f0-9]{8}\b/gi, '…')
    .replace(/["']?source_?ids?["']?\s*[:=：]\s*[^,\n]*/gi, '…');
}

// Redact before taking an excerpt so a clipped credential cannot escape.
export function cardText(text: string, privateValues: readonly string[]) {
  // Check references before masking individual account IDs inside them.
  const plain = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split(/\r\n?|\n/).map(line => hasPrivateReferences(line) || /<[^>]*>|^\s*[\[{]/.test(line) ? '…' : line.trim())
    .join('\n').trim();
  const clean = withoutSecrets(maskInlineData(redactActionText(plain, privateValues))).replace(/\[redacted\]/gi, '…');
  return privateValues.some(value => value && clean.includes(value)) ? '…' : clean;
}

export function excerpt(value: string, length = 120) {
  const line = value.replace(/\s+/g, ' ').trim();
  const chars = [...line.slice(0, length * 2 + 1)];
  return chars.length > length ? chars.slice(0, length - 1).join('') + '…' : line;
}

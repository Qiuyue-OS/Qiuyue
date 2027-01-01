import type { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import type { AppLabel, DisplayMessage, DisplayMessagePart } from '../app-sdk.js';
import { normalizeChatContent } from '../chat-content.js';
import { projectActivity, type ActionDisplayProjection } from '../display-message.js';
import { redactActionText } from './conversations.js';
import type { DisplayItem } from '../monitor.js';
import { retainedPreview } from '../webui/public/preview-path.js';

/** Only operator-visible presentation data. Ledger state, time and identity come from actions. */
export interface ActionPresentation extends ActionDisplayProjection {
  appId?: string;
  operationTitle?: AppLabel;
  toolCallId?: string;
}

const partKinds = new Set(['text', 'mention', 'reply', 'image', 'face', 'record', 'video', 'file', 'forward', 'card', 'attachment']);

/** Validate again on read, including after importing a snapshot or rotating credentials. */
function cleanPresentation(value: ActionPresentation, secrets: readonly string[]): ActionPresentation {
  const text = (input: string, limit: number) =>
    redactActionText(stripVTControlCharacters(input), secrets).replace(/(?:data:[^\s,]+;base64,|base64:\/\/)[^\s]+/gi, '[media]').slice(0, limit);
  const label = (pair: AppLabel) => ({ en: text(pair.en, 320), zh: text(pair.zh, 320) });
  const data: ActionPresentation = {};
  if (typeof value.appId === 'string') data.appId = text(value.appId, 64);
  if (typeof value.toolCallId === 'string' && value.toolCallId.length <= 512) data.toolCallId = text(value.toolCallId, 512);
  if (typeof value.source === 'string') data.source = text(value.source, 1024);
  if (typeof value.operationTitle?.en === 'string' && typeof value.operationTitle.zh === 'string') {
    data.operationTitle = label(value.operationTitle);
  }
  let budget = 12000;
  const parts = (items: DisplayMessagePart[]) => {
    const kept: DisplayMessagePart[] = [];
    for (const part of items.slice(0, 80)) {
      if (!part || !partKinds.has(part.kind) || budget < 1) continue;
      const caption = typeof part.text === 'string' ? text(part.text, budget) : '';
      budget -= caption.length;
      const url = retainedPreview(part.url, part.kind);
      kept.push({ kind: part.kind, text: caption, ...(url && { url }) });
    }
    return kept;
  };
  if (value.message?.direction === 'outgoing' && Array.isArray(value.message.parts)) {
    const message: DisplayMessage = { direction: 'outgoing', parts: parts(value.message.parts) };
    if (message.parts.length) data.message = message;
  }
  const activity = projectActivity(value.activity, retainedPreview);
  if (activity) {
    if (activity.title) activity.title = label(activity.title);
    if (activity.target) activity.target = text(activity.target, 256);
    if (activity.summary) activity.summary = text(activity.summary, 1000);
    if (activity.media) activity.media = parts(activity.media);
    data.activity = activity;
  }
  return data;
}

function decode(raw: unknown, secrets: readonly string[]) {
  if (typeof raw !== 'string' || raw.length > 100000) return;
  try { return cleanPresentation(JSON.parse(raw), secrets); } catch { return; }
}

export function saveActionPresentation(db: DatabaseSync, id: string, value: ActionPresentation, secrets: readonly string[]) {
  const data = cleanPresentation(value, secrets);
  // A projection is optional. Never create an orphan or recreate redacted content.
  db.prepare(`INSERT OR REPLACE INTO action_presentations(action_id,data)
    SELECT id,? FROM actions WHERE id=? AND coalesce(json_extract(result,'$.redacted'),0)<>1`)
    .run(JSON.stringify(data), id);
}

/** Some Apps only implement ctx.messages, or delegate delivery to another instance.
 * Reuse the committed chat body without parsing the wrapper's native arguments. */
export function readOutgoingPresentation(db: DatabaseSync, id: string): DisplayMessage | undefined {
  const encoded = db.prepare('SELECT chat_content FROM actions WHERE id=?').get(id)?.chat_content;
  if (typeof encoded !== 'string') return;
  try {
    const content = normalizeChatContent(JSON.parse(encoded), 'outgoing');
    if (!content) return;
    const parts: DisplayMessagePart[] = content.body.map(part => typeof part === 'string'
      ? { kind: 'text', text: part } : { kind: part.kind, text: part.name ?? part.symbol ?? '' });
    for (const card of content.cards ?? []) parts.push({ kind: 'card', text: card.title });
    if (parts.length) return { direction: 'outgoing', parts: parts.slice(0, 80) };
  } catch { /* A damaged optional display body cannot change delivery. */ }
}

export function readActionPresentation(db: DatabaseSync, id: string, secrets: readonly string[]) {
  return decode(db.prepare('SELECT data FROM action_presentations WHERE action_id=?').get(id)?.data, secrets);
}

/** The operator can read a stopped daemon's records. No App code or native payloads are needed. */
export function recentActionPresentations(db: DatabaseSync, limit: number, secrets: readonly string[]): DisplayItem[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_presentations'").get()) return [];
  const rows = db.prepare(`SELECT a.id,a.created_at,a.kind,a.status,p.data
    FROM (SELECT id,created_at,kind,status FROM actions ORDER BY created_at DESC,rowid DESC LIMIT ?) a
    JOIN action_presentations p ON p.action_id=a.id ORDER BY a.created_at DESC`).all(limit);
  return rows.flatMap(row => {
    const body = decode(row.data, secrets);
    if (!body) return [];
    const kind = redactActionText(String(row.kind), secrets);
    return [{ ...body, id: String(row.id), type: 'action' as const, at: Number(row.created_at),
      state: String(row.status), title: kind, actionKind: kind, text: '' }];
  });
}

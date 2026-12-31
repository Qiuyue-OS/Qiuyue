import { readActionMessage, stripQuotes, writeActionMessage, type ActionMessage } from '../../src/store/messages.js';
import { receiptReader } from '../../src/store/receipts.js';
import type { DatabaseSync } from 'node:sqlite';
import type { forgetGraph } from './forget-graph.js';
import { readSetting } from '../../src/store/queries.js';
import { legacyUpdateReceipts } from './legacy-messages.js';
import { sentMarker, sentMessageIds, type ConfirmedSends, type messageCopies } from './quotes.js';
import { stripLegacyQuotes } from '../../src/store/legacy-quotes.js';
import { eventRef, json, parse, personLinkTraceSql } from '../../src/store/schema.js';
import { drawingMedia } from '../../src/store/drawing-provenance.js';
import { parseConversationRef } from '../../src/identity.js';

export function actionEdits(db: DatabaseSync, chosen: Set<string>, copies: ReturnType<typeof messageCopies>) {
  const ids = json([...chosen]);
  const redacted = new Set(legacyUpdateReceipts(db, copies.byChat));
  for (const row of db.prepare(`SELECT action_id FROM action_triggers WHERE event_id IN (SELECT value FROM json_each(?1))
    UNION SELECT owner_id FROM sources WHERE owner_id GLOB 'a:*' AND source_id IN (SELECT value FROM json_each(?1))`).iterate(ids)) {
    redacted.add(String(row.action_id));
  }
  const projected: [string, ActionMessage][] = [];
  const quotes: [string, string | null, string][] = [];
  const hasWork = [...chosen].some(id => id.startsWith('drawing:'));
  for (const row of db.prepare(`SELECT id,conversation,args,result,source_ids,media_refs,
      (SELECT data FROM action_messages WHERE action_id=actions.id) AS message,
      EXISTS(SELECT 1 FROM action_resolutions WHERE action_id=actions.id) AS resolved FROM actions`).iterate()) {
    const id = String(row.id);
    if (parse<string[]>(row.source_ids).some(x => chosen.has(x))
      || (row.media_refs && parse<string[]>(row.media_refs).some(ref => chosen.has(ref)))) redacted.add(id);
    if (redacted.has(id)) continue;
    const chat = String(row.conversation), native = copies.byChat.get(chat);
    if (!native && !row.message && !(hasWork && (String(row.args).includes('drawing:') || String(row.result).includes('drawing:')))) continue;
    const message = row.message ? parse<ActionMessage>(row.message) : undefined;
    const args = parse<Record<string, unknown>>(row.args), result = row.result == null ? null : parse<unknown>(row.result);
    const wrapper = row.resolved && result && typeof result === 'object' && 'originalResult' in result ? result : undefined;
    const receipt = wrapper ? wrapper.originalResult : result;
    const legacyMedia = !row.media_refs && (drawingMedia(args).some(work => chosen.has(work))
      || drawingMedia(receipt).some(work => chosen.has(work)));
    const touched = message ? [...message.ids ?? [], ...message.targetId ? [message.targetId] : []] : sentMessageIds(receipt);
    if (legacyMedia || touched.some(sent => native?.has(sent) || (message?.effect === 'edit' && copies.sent(message.instance, chat, sent)))) {
      redacted.add(id);
      continue;
    }
    const remove = (q: { messageId: string; own?: boolean }) => !!native?.has(q.messageId)
      || (!!message && q.own !== false && copies.sent(message.instance, chat, q.messageId));
    const request = stripQuotes(args, message?.quotes, remove);
    const response = stripQuotes(receipt, message?.resultQuotes, remove);
    if (message && (request || response)) projected.push([id, { ...message, quotes: request?.remaining ?? message.quotes,
      resultQuotes: response?.remaining ?? message.resultQuotes }]);
    const keptArgs = message ? request?.kept : native && stripLegacyQuotes(chat, args, undefined, id => native.has(id));
    const keptResult = message ? response?.kept : native && stripLegacyQuotes(chat, receipt, args, id => native.has(id));
    if (keptArgs || keptResult) quotes.push([keptArgs ? json(keptArgs) : String(row.args),
      keptResult ? json(wrapper ? { ...wrapper, originalResult: keptResult } : keptResult) : row.result == null ? null : String(row.result), id]);
  }

  return { redacted, quotes, projected };
}

// A native ID has meaning only inside its app account and canonical conversation.
// Only a confirmed send can identify a local echo. A lookup or upload may also return an id.
export function collectConfirmedSends(db: DatabaseSync, redacted: Set<string>, sends: ConfirmedSends) {
  if (!redacted.size) return;
  const reader = receiptReader(db);
  for (const row of db.prepare(`SELECT id,kind,chat_action,conversation,result FROM actions
    WHERE id IN (SELECT value FROM json_each(?)) AND status='success'
      AND conversation IS NOT NULL AND result IS NOT NULL`).iterate(json([...redacted]))) {
    if (!reader.isSend(row)) continue;
    const instance = readActionMessage(db, String(row.id))?.instance ?? /^(?:([^:]+)__|cap:([^:]+):)/.exec(String(row.kind))?.slice(1).find(Boolean);
    const chat = String(row.conversation), account = parseConversationRef(chat);
    if (!instance || !account) continue;
    for (const id of reader.ids(row)) sends.set(sentMarker(account, instance, chat, id), { chat, id });
  }
}

/** Plan before removing evidence. Only the returned writer mutates anything, after version verification. */
export function redactions(db: DatabaseSync, graph: ReturnType<typeof forgetGraph>) {
  const { selected, copies, works, tasks } = graph;
  const chosen = new Set([...selected, ...copies.replies.keys()]);
  const ids = json([...chosen]);
  const linked = db.prepare(`SELECT person_a,person_b FROM person_links WHERE provenance IS NOT NULL AND EXISTS (
    SELECT 1 FROM json_each(provenance,'$.sourceIds') WHERE value IN (SELECT value FROM json_each(?)))`).all(ids);
  const linkTrace = db.prepare(`SELECT id FROM trace WHERE ${personLinkTraceSql} AND EXISTS (
    SELECT 1 FROM json_each(trace.data,'$.sourceIds') WHERE value IN (SELECT value FROM json_each(?)))`).all(ids);
  const { redacted, quotes } = graph.actions;
  // Independent operator evidence may quote an entry without citing its ID.
  const texts = new Set<string>();
  const add = (value: unknown) => { if (typeof value === 'string' && value.trim()) texts.add(value.trim()); };
  for (const row of db.prepare(`WITH chosen AS (SELECT value FROM json_each(?))
    SELECT text FROM events WHERE id IN chosen
    UNION ALL SELECT content FROM memories WHERE id IN chosen
    UNION ALL SELECT title FROM memories WHERE id IN chosen
    UNION ALL SELECT description FROM memories WHERE id IN chosen
    UNION ALL SELECT title FROM wakes WHERE id IN chosen
    UNION ALL SELECT title FROM pursuits WHERE id IN chosen
    UNION ALL SELECT progress FROM pursuits WHERE id IN chosen`).iterate(ids)) add(row.text);
  if (selected.has('state:activity')) add(readSetting(db, 'activity'));
  // A failed or expired work may have no catalog row. Its prompt/error can still be quoted independently.
  for (const row of db.prepare(`SELECT payload FROM events WHERE id IN (SELECT value FROM json_each(?))
      AND kind IN ('drawing','app:drawing:drawing','app:gallery:drawing')`).iterate(ids)) {
    const payload = parse<Record<string, any>>(row.payload);
    for (const block of [payload, payload?.data]) { add(block?.prompt); add(block?.error); }
  }
  for (const id of selected) {
    const work = works.get(id);
    if (work) for (const text of [work.prompt, work.description, work.title, work.note]) add(text);
    for (const map of tasks.values()) add(map[id]?.prompt);
  }
  const references = [...chosen].flatMap(id => id.startsWith('e:') ? [id, eventRef(id)] : [id]);
  const phrases = [...texts];
  const matches = (text: string, diagnostic = false) => references.some(ref => text.includes(ref))
    || phrases.some(part => text === part || (part.length >= (diagnostic ? 5 : 8)
      ? text.includes(part) : [`"${part}"`, `'${part}'`, `“${part}”`, `「${part}」`].some(q => text.includes(q))));
  const audits: string[] = [];
  const targets = new Set([...redacted, ...quotes.map(q => q[2])]);
  for (const row of db.prepare("SELECT id,action_id,evidence FROM action_resolutions WHERE evidence!='[redacted]'").iterate()) {
    if (targets.has(String(row.action_id)) || matches(String(row.evidence))) audits.push(String(row.id));
  }
  const diagnostics: number[] = [];
  for (const row of db.prepare("SELECT id,data FROM trace WHERE json_type(data,'$.message')='text'").iterate()) {
    const data = parse<Record<string, any>>(row.data);
    if ([data.id, data.eventId, data.memoryId, data.drawingId, data.sourceId, data.actionId].some(id => chosen.has(id) || targets.has(id))
      || matches(data.message, true)) diagnostics.push(Number(row.id));
  }

  function apply() {
    const clearLink = db.prepare('UPDATE person_links SET provenance=NULL WHERE person_a=? AND person_b=?');
    for (const row of linked) clearLink.run(row.person_a!, row.person_b!);
    const cleanTrace = db.prepare("UPDATE trace SET data=json_remove(data,'$.reason','$.sourceIds') WHERE id=?");
    for (const row of linkTrace) cleanTrace.run(row.id!);
    db.prepare("UPDATE trace SET data=json_set(data,'$.message','[redacted]') WHERE id IN (SELECT value FROM json_each(?))").run(json(diagnostics));
    db.exec("DELETE FROM trace WHERE kind='thought_xray'");
    for (const [id, message] of graph.actions.projected) writeActionMessage(db, id, message);
    for (const table of ['action_messages', 'sent_message_ids']) {
      db.prepare(`DELETE FROM ${table} WHERE action_id IN (SELECT value FROM json_each(?))`).run(json([...redacted]));
    }
    const rewrite = db.prepare('UPDATE actions SET args=?,result=? WHERE id=?');
    for (const args of quotes) rewrite.run(...args);
    const redact = db.prepare("UPDATE actions SET args='{}',result=?,source_ids='[]',media_refs=NULL WHERE id=?");
    const unlink = db.prepare('DELETE FROM sources WHERE owner_id=?');
    for (const id of redacted) { redact.run(json({ redacted: true }), id); unlink.run(id); }
    db.prepare("UPDATE action_resolutions SET evidence='[redacted]' WHERE id IN (SELECT value FROM json_each(?))").run(json(audits));
  }
  return { apply, changes: { linked, linkTrace, audits, diagnostics, quotes, actions: [...redacted].sort() } };
}

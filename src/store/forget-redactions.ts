import type { DatabaseSync } from 'node:sqlite';
import type { forgetGraph } from './forget-graph.js';
import { readEventRow, readSetting } from './queries.js';
import { legacyUpdateReceipts } from './legacy-messages.js';
import { nativeMessage, sentMessageIds, withoutForgottenQuotes, type messageCopies } from './quotes.js';
import { eventRef, json, parse, personLinkTraceSql } from './schema.js';
import { drawingMedia } from './drawing-provenance.js';
import { parseConversationRef } from '../identity.js';

export function actionEdits(db: DatabaseSync, chosen: Set<string>, copies: ReturnType<typeof messageCopies>) {
  const ids = json([...chosen]);
  const redacted = new Set(legacyUpdateReceipts(db, copies.byChat));
  for (const row of db.prepare(`SELECT action_id FROM action_triggers WHERE event_id IN (SELECT value FROM json_each(?1))
    UNION SELECT owner_id FROM sources WHERE owner_id GLOB 'a:*' AND source_id IN (SELECT value FROM json_each(?1))`).iterate(ids)) {
    redacted.add(String(row.action_id));
  }
  const quotes: [string, string | null, string][] = [];
  const hasWork = [...chosen].some(id => id.startsWith('drawing:'));
  for (const row of db.prepare(`SELECT id,conversation,args,result,source_ids,
      EXISTS(SELECT 1 FROM action_resolutions WHERE action_id=actions.id) AS resolved FROM actions`).iterate()) {
    const id = String(row.id);
    if (parse<string[]>(row.source_ids).some(x => chosen.has(x))) redacted.add(id);
    if (redacted.has(id)) continue;
    const chat = String(row.conversation), native = copies.byChat.get(chat);
    if (!native && !(hasWork && (String(row.args).includes('drawing:') || String(row.result).includes('drawing:')))) continue;
    const args = parse<Record<string, unknown>>(row.args), result = row.result == null ? null : parse<unknown>(row.result);
    const wrapper = row.resolved && result && typeof result === 'object' && 'originalResult' in result ? result : undefined;
    const receipt = wrapper ? wrapper.originalResult : result;
    if (drawingMedia(args).some(work => chosen.has(work)) || drawingMedia(receipt).some(work => chosen.has(work)) || sentMessageIds(receipt).some(sent => native?.has(sent))) {
      redacted.add(id);
      continue;
    }
    if (!native) continue;
    const keptArgs = withoutForgottenQuotes(db, chat, args, undefined, native);
    const keptResult = withoutForgottenQuotes(db, chat, receipt, args, native);
    if (keptArgs || keptResult) quotes.push([keptArgs ? json(keptArgs) : String(row.args),
      keptResult ? json(wrapper ? { ...wrapper, originalResult: keptResult } : keptResult) : row.result == null ? null : String(row.result), id]);
  }

  return { redacted, quotes };
}

// A native ID has meaning only inside its app account and canonical conversation.
// Only a confirmed send can identify a local echo. A lookup or upload may also return an id.
export function sentEchoes(db: DatabaseSync, redacted: Set<string>) {
  const echoes = new Set<string>();
  if (!redacted.size) return echoes;
  const events = db.prepare(`SELECT * FROM events WHERE conversation_ref=? AND kind IN ('message','notice:message_update')
    AND json_extract(source,'$.own')=1 AND (json_extract(source,'$.messageId') IS NULL OR json_extract(source,'$.messageId') IN (SELECT value FROM json_each(?)))`);
  for (const row of db.prepare(`SELECT a.kind,a.chat_action,a.conversation,a.result,EXISTS(
    SELECT 1 FROM action_resolutions r WHERE r.action_id=a.id AND r.after_status='success'
      AND r.id=json_extract(a.result,'$.resolution.id')) AS resolved
    FROM actions a WHERE a.id IN (SELECT value FROM json_each(?)) AND a.status='success'
      AND a.conversation IS NOT NULL AND a.chat_action IS NOT 0 AND a.result IS NOT NULL`).iterate(json([...redacted]))) {
    const kind = String(row.kind);
    const match = /^(?:(.+)__|cap:([^:]+):messaging\.)?(createMessage|send(?:Message|_message|GroupMessage|C2CMessage|ChannelMessage|DirectMessage|Text|Media|Link|Photo|MediaGroup|Document|Video|Audio|Voice|Animation|Sticker|_group_msg|_private_msg)?)$/.exec(kind);
    if (!match) continue;
    const instance = match[1] ?? match[2];
    if (!instance && row.chat_action !== 1) continue;
    const chat = String(row.conversation), account = parseConversationRef(chat);
    if (!account) continue;
    const result = parse<any>(row.result);
    const receipt = row.resolved ? result?.originalResult : result;
    const ids = new Set(sentMessageIds(receipt));
    if (!ids.size) continue;
    for (const candidate of events.iterate(chat, json([...ids]))) {
      const event = readEventRow(candidate), source = event.source;
      if (!source?.own || source.platform !== account.platform || source.accountId !== account.accountId
        || (instance && source.instance !== instance) || source.conversation !== chat) continue;
      const message = nativeMessage(event);
      if (message && ids.has(message.id)) echoes.add(event.id);
    }
  }
  return echoes;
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
    const rewrite = db.prepare('UPDATE actions SET args=?,result=? WHERE id=?');
    for (const args of quotes) rewrite.run(...args);
    const redact = db.prepare("UPDATE actions SET args='{}',result=?,source_ids='[]' WHERE id=?");
    const unlink = db.prepare('DELETE FROM sources WHERE owner_id=?');
    for (const id of redacted) { redact.run(json({ redacted: true }), id); unlink.run(id); }
    db.prepare("UPDATE action_resolutions SET evidence='[redacted]' WHERE id IN (SELECT value FROM json_each(?))").run(json(audits));
  }
  return { apply, changes: { linked, linkTrace, audits, diagnostics, quotes, actions: [...redacted].sort() } };
}

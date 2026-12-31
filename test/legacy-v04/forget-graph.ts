import type { DatabaseSync } from 'node:sqlite';
import { enqueueDrawingCleanup, hasDrawingFiles, ownershipVersion } from './drawing-files.js';
import { drawingIdPattern, drawingKeys } from '../../src/store/drawing-files.js';
import { drawingReceipt } from '../../src/store/drawing-provenance.js';
import { actionEdits, collectConfirmedSends } from './forget-redactions.js';
import { readSetting } from '../../src/store/queries.js';
import { messageCopies, type ConfirmedSends } from './quotes.js';
import { digest, json, parse } from '../../src/store/schema.js';

type Data = Record<string, any>;
const carriesEvidence = (id: string) => id.startsWith('m:') || id.startsWith('e:');
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
const drawingKinds = ['drawing', 'app:drawing:drawing', 'app:gallery:drawing'];
const resource = /^resource:[0-9a-f-]{36}$/;
const tasksKeys = ['app:drawing:drawingsUnderWay', 'drawingsUnderWay'];
const hasTable = (db: DatabaseSync, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

export interface ForgetPreview {
  affectedIds: string[];
  drawings: { active: string[]; archived: string[]; deleted: string[]; total: number };
  pendingDrawingTasks: string[];
  hasDrawings: boolean;
  planVersion: string;
}

export interface ForgetConfirmation { planVersion?: string; deleteDrawings?: boolean }
export class ForgetConflict extends Error {
  constructor() { super('Obsolete or missing fixture preview'); }
}

/** Only the program's own structured records carry these edges. Do not interpret arbitrary App payloads. */
function contentEdges(db: DatabaseSync) {
  const downstream = new Map<string, Set<string>>();
  const plans = new Map<string, string>();
  const hasPlan = db.prepare('SELECT 1 FROM wakes WHERE id=?');
  const activityVersion = readSetting<string>(db, 'activityVersion');
  const background = new Map<string, Set<string>>();
  const works = new Map<string, Data>();
  const tasks = new Map<string, Data>();
  function link(parent: unknown, child: string, verifiedActivity = false) {
    if (typeof parent !== 'string' || parent === child) return;
    if (!/^[emwp]:/.test(parent) && !drawingIdPattern.test(parent) && !resource.test(parent) && !(verifiedActivity && parent === 'state:activity')) return;
    if (!downstream.has(parent)) downstream.set(parent, new Set());
    downstream.get(parent)!.add(child);
  }
  // An immutable resource captures the triggers and explicit references of its own job.
  // This is a descending relationship. Deleting a completion must not forget its independent parents.
  if (hasTable(db, 'app_resources')) {
    for (const row of db.prepare('SELECT id,origins,event_id FROM app_resources').iterate()) {
      const id = String(row.id);
      if (!resource.test(id)) continue;
      for (const parent of parse<string[]>(row.origins)) link(parent, id);
      if (typeof row.event_id === 'string') {
        link(id, row.event_id);
        link(row.event_id, id);
      }
    }
  }
  function drawingEdges(id: string, data: Data) {
    for (const field of [data.sources, data.sourceIds, data.parentDrawingIds, data.context, data.triggerSources]) {
      for (const item of list(field)) {
        if (typeof item === 'string') link(item, id);
        else if (object(item)) {
          const ids = new Set([item.id, item.eventId, item.memoryId, item.sourceId, item.drawingId, item.wakeId].filter(v => v !== undefined));
          if (ids.size === 1) link([...ids][0], id);
        }
      }
    }
    for (const ref of list(data.references)) if (object(ref)) {
      if (ref.eventId === undefined && typeof ref.drawingId === 'string' && drawingIdPattern.test(ref.drawingId)) link(ref.drawingId, id);
      if (ref.drawingId === undefined && typeof ref.eventId === 'string' && ref.eventId.startsWith('e:')) link(ref.eventId, id);
    }
  }
  if (hasTable(db, 'gallery_drawings')) {
    for (const row of db.prepare('SELECT id,data FROM gallery_drawings WHERE json_valid(data)').iterate()) {
      const id = String(row.id), work = parse<Data>(row.data);
      if (!drawingIdPattern.test(id) || !object(work) || work.id !== id) continue;
      works.set(id, work);
      drawingEdges(id, work);
    }
  }
  const remnants = readSetting<Record<string, string[]>>(db, 'drawingRecoveryRemnants', {});
  for (const [id, sources] of Object.entries(remnants)) {
    if (drawingIdPattern.test(id) && Array.isArray(sources)) for (const source of sources) link(source, id);
  }
  for (const key of tasksKeys) {
    const map = readSetting<Data>(db, key);
    if (!object(map)) continue;
    tasks.set(key, map);
    for (const [id, work] of Object.entries(map)) {
      if (drawingIdPattern.test(id) && object(work)) drawingEdges(id, work);
    }
  }
  for (const row of db.prepare(`SELECT id,kind,source_key,payload,text FROM events
    WHERE kind IN ('drawing','app:drawing:drawing','app:gallery:drawing','wake','operator_correction','memory_revision','memory_maintenance')
    AND source IS NULL AND json_valid(payload)`).iterate()) {
    const id = String(row.id), key = String(row.source_key), payload = parse<Data>(row.payload);
    if (!object(payload)) continue;
    if (drawingKinds.includes(String(row.kind))) {
      const data = object(payload.data) ? payload.data : {};
      const work = drawingReceipt(String(row.kind), key, payload);
      if (!work) continue;
      link(id, work);
      link(work, id);
      for (const block of [payload, data]) {
        drawingEdges(work, block);
        if (typeof block.wakeId === 'string' && block.wakeId.startsWith('w:')) link(block.wakeId, work);
        if (typeof block.eventId === 'string' && block.eventId.startsWith('e:')) link(block.eventId, work);
        if (typeof block.memoryId === 'string' && block.memoryId.startsWith('m:')) link(block.memoryId, work);
        link(block.sourceId, work);
      }
    } else if (row.kind === 'wake') {
      const plan = payload.wakeId ?? key;
      if (typeof plan !== 'string' || !plan.startsWith('w:') || (key.startsWith('w:') && plan !== key) || !hasPlan.get(plan)) continue;
      plans.set(id, plan);
      link(plan, id);
    } else if (row.kind === 'operator_correction') {
      link(payload.supersedes, id);
    } else if (row.kind === 'memory_revision') {
      for (const item of list(payload.revisions)) if (object(item)) {
        link(item.memoryId, id);
        link(item.supersedes, id);
      }
      for (const item of [...list(payload.withdrawn), ...list(payload.cites)]) {
        if (!object(item)) continue;
        if (item.id !== 'state:activity') { link(item.id, id); continue; }
        const evidence = payload.activityEvidence;
        if (!object(evidence) || typeof evidence.version !== 'string' || !evidence.version) continue;
        if (evidence.version === activityVersion) link(item.id, id, true);
        // A previous activity instance lives only in its revision copies. Reaching it
        // through its original in-view sources still consumes the one background step.
        for (const source of list(evidence.sourceIds)) if (typeof source === 'string') {
          if (!background.has(source)) background.set(source, new Set());
          background.get(source)!.add(id);
        }
      }
    } else {
      for (const source of [...list(payload.revisit), ...list(payload.notedIds)]) link(source, id);
      // Older reviews formatted these IDs into the program's list of newly noted memories.
      if (payload.notedIds === undefined && key.startsWith('maintenance:')) {
        for (const match of String(row.text).matchAll(/\b(m:[0-9a-f-]{36}) \([a-z]+: /g)) link(match[1], id);
      }
    }
  }
  return { downstream, background, plans, works, tasks, remnants };
}

/** Ascend once from the operator's root. Descending from any reached node never selects its other parents. */
export function forgetGraph(db: DatabaseSync, root: string) {
  const { downstream, background, plans, works, tasks, remnants } = contentEdges(db);
  const parents = db.prepare('SELECT source_id FROM sources WHERE owner_id=?');
  const owners = db.prepare(`SELECT owner_id FROM sources WHERE source_id=?1 AND owner_id NOT GLOB 'a:*'
    UNION ALL SELECT derived_id FROM event_derivations WHERE origin_id=?1`);
  const selected = new Set([root]);
  for (const id of selected) {
    if (!carriesEvidence(id)) continue;
    for (const row of parents.iterate(id)) selected.add(String(row.source_id));
    const plan = plans.get(id);
    if (plan) selected.add(plan);
  }
  // Close each layer over content, verified echoes and quoted copies before
  // spending any more background budget. Replies contribute evidence but survive.
  const sends: ConfirmedSends = new Map();
  const first = new Set(selected);
  const second = new Set<string>();
  function expand(frontier: Set<string>) {
    const strong = frontier === first;
    const visited = new Set<string>();
    const take = (id: string) => {
      selected.add(id);
      if (strong || !first.has(id)) frontier.add(id);
    };
    for (;;) {
      for (const id of frontier) {
        if (visited.has(id) || (!strong && first.has(id))) continue;
        visited.add(id);
        for (const child of downstream.get(id) ?? []) take(child);
        if (strong) for (const child of background.get(id) ?? []) second.add(child);
        for (const row of owners.iterate(id)) {
          const child = String(row.owner_id);
          if (carriesEvidence(child) || drawingIdPattern.test(child)) take(child);
          else if (strong) second.add(child);
        }
      }
      const priorSize = selected.size;
      const priorSends = sends.size;
      const copies = messageCopies(db, selected, sends);
      for (const id of copies.deliveries) take(id);
      for (const id of copies.replies.keys()) if (strong || !first.has(id)) frontier.add(id);
      const actions = actionEdits(db, new Set([...selected, ...copies.replies.keys()]), copies);
      collectConfirmedSends(db, actions.redacted, sends);
      if (sends.size === priorSends && selected.size === priorSize && visited.size === frontier.size) return { copies, actions };
    }
  }
  const initial = expand(first);
  for (const id of second) {
    if (first.has(id)) second.delete(id);
    else selected.add(id);
  }
  const { copies, actions } = second.size ? expand(second) : initial;
  const drawings: ForgetPreview['drawings'] = { active: [], archived: [], deleted: [], total: 0 };
  const pending = new Set<string>();
  const files: string[] = [];
  const revisions: unknown[] = [];
  if (selected.has('state:activity')) revisions.push(['state:activity', readSetting(db, 'activityVersion')]);
  for (const id of selected) if (drawingIdPattern.test(id)) {
    const work = works.get(id);
    if (work) {
      drawings[work.deletedAt != null ? 'deleted' : work.archived ? 'archived' : 'active'].push(id);
      drawings.total++;
      revisions.push([id, work.revision, digest(work)]);
    }
    for (const [key, map] of tasks) if (object(map[id])) {
      pending.add(id);
      revisions.push([key, id, digest(map[id])]);
    }
    // An interrupted task can outlive both the pending map and its receipt. Legacy
    // jobs require explicit review too, but only a file proof can authorize unlink.
    const residual = !work && !pending.has(id) && (Object.hasOwn(remnants, id) || hasDrawingFiles(db, id));
    if (residual) {
      drawings.deleted.push(id);
      drawings.total++;
    }
    if (Object.hasOwn(remnants, id)) revisions.push(['remnant', id, remnants[id]]);
    if (work || pending.has(id) || residual) {
      files.push(id);
      revisions.push([id, ownershipVersion(db, id)]);
    }
  }
  const pendingDrawingTasks = [...pending];
  const summary = { affectedIds: [...selected], drawings, pendingDrawingTasks, hasDrawings: files.length > 0 };
  const resources = [...selected].filter(id => resource.test(id));
  if (resources.length) {
    revisions.push(...db.prepare('SELECT id,event_id FROM app_resources WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id')
      .all(json(resources)));
  }
  const applyResources = () => {
    if (resources.length) db.prepare('DELETE FROM app_resources WHERE id IN (SELECT value FROM json_each(?))').run(json(resources));
    const remove = hasTable(db, 'gallery_drawings') && db.prepare('DELETE FROM gallery_drawings WHERE id=?');
    const unindex = hasTable(db, 'gallery_vectors') && db.prepare('DELETE FROM gallery_vectors WHERE drawing_id=?');
    const mark = db.prepare('INSERT OR IGNORE INTO tombstones VALUES (?)');
    for (const id of selected) if (drawingIdPattern.test(id)) {
      for (const key of drawingKeys(id)) mark.run(key);
      if (remove && works.has(id)) remove.run(id);
      if (unindex) unindex.run(id);
    }
    for (const [key, map] of tasks) {
      let changed = false;
      for (const id of pending) if (object(map[id])) { delete map[id]; changed = true; }
      if (changed) db.prepare('UPDATE settings SET value=? WHERE key=?').run(json(map), key);
    }
    if (files.some(id => Object.hasOwn(remnants, id))) {
      for (const id of files) delete remnants[id];
      if (Object.keys(remnants).length) db.prepare("UPDATE settings SET value=? WHERE key='drawingRecoveryRemnants'").run(json(remnants));
      else db.exec("DELETE FROM settings WHERE key='drawingRecoveryRemnants'");
    }
    enqueueDrawingCleanup(db, files);
  };
  return { summary, selected, copies, actions, sends, revisions, applyResources, works, tasks };
}

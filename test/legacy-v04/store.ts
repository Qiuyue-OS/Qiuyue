/**
 * Compatibility fixtures for databases written before ADR-0042 (0.4, efd6f64).
 *
 * Many integration tests allocate event IDs, action receipts and file identities
 * at run time. A canned database cannot exercise those exact bindings, partial
 * failures or races with live Apps. Build the old transaction in the test tree
 * so it produces the matching tombstones, redactions and cleanup queue. The
 * shipping runtime only consumes those records. Fixtures that schedule real
 * drawing cleanup must opt in explicitly.
 */
import type { Store } from '../../src/store.js';
import { retryDrawingCleanup } from '../../src/store/drawing-files.js';
import { readEvent } from '../../src/store/queries.js';
import { json } from '../../src/store/schema.js';
import { forgetGraph, type ForgetPreview } from './forget-graph.js';
import { applyRedactions } from './forget-redactions.js';
import { forgottenMarker } from './quotes.js';

export function legacyV04(store: Store) { return new LegacyWriter(store); }

class LegacyWriter {
  constructor(private readonly host: Store) {}
  private get db() { return this.host.db; }
  forgetPlan(root: string) { return this.forgetPreview(root).affectedIds; }

  private graph(root: string) {
    if (!this.host.memory(root) && !readEvent(this.db, root)) throw new Error('Record does not exist.');
    return forgetGraph(this.db, root);
  }

  forgetPreview(root: string): ForgetPreview {
    if (this.db.isTransaction) return this.graph(root).summary;
    this.db.exec('BEGIN');
    try { return this.graph(root).summary; }
    finally { this.db.exec('ROLLBACK'); }
  }

  forget(root: string, options: { deleteDrawings?: boolean } = {}): string[] {
    const result = this.host.transaction(() => {
      const graph = this.graph(root);
      if (graph.summary.hasDrawings && options.deleteDrawings !== true) {
        throw new Error('Legacy drawing cleanup requires deleteDrawings: true.');
      }
      const selected = graph.summary.affectedIds;
      const { replies } = graph.copies;
      applyRedactions(this.db, graph);
      graph.applyResources();
      const tombstone = this.db.prepare('INSERT OR IGNORE INTO tombstones VALUES (?)');
      for (const marker of graph.sends.keys()) tombstone.run(marker);
      for (const [id, { payload, source }] of replies) this.db.prepare('UPDATE events SET payload=?,source=? WHERE id=?').run(json(payload), json(source), id);
      for (const selectedId of selected) {
        const event = readEvent(this.db, selectedId);
        if (event) {
          tombstone.run(event.key);
          const marker = forgottenMarker(event);
          if (marker && !graph.copies.echoes.has(selectedId)) tombstone.run(marker);
        }
        this.db.prepare('DELETE FROM sources WHERE owner_id=? OR source_id=?').run(selectedId, selectedId);
        this.db.prepare('DELETE FROM event_derivations WHERE derived_id=? OR origin_id=?').run(selectedId, selectedId);
        this.db.prepare('DELETE FROM memories WHERE id=?').run(selectedId);
        this.db.prepare('DELETE FROM events WHERE id=?').run(selectedId);
        this.db.prepare('DELETE FROM wakes WHERE id=?').run(selectedId);
        this.db.prepare('DELETE FROM pursuits WHERE id=?').run(selectedId);
        if (selectedId === 'state:activity') {
          this.host.setSetting('activity', '');
          this.host.setSetting('activityVersion', '');
        }
      }
      this.db.exec('DELETE FROM working_context; DELETE FROM context_records;');
      this.host.bumpGeneration();
      // Survive trace pruning. Only the App Manager can acknowledge cleanup after commit.
      this.db.exec(`INSERT INTO settings(key,value) VALUES ('forgetSeq','1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
      this.host.log('memory_forgotten', { ids: selected, ...(replies.size ? { redactedReplies: [...replies.keys()] } : {}) });
      return selected;
    });
    retryDrawingCleanup(this.db);
    return result;
  }
}

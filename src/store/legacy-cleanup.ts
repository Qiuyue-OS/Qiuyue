import type { DatabaseSync } from 'node:sqlite';

// Compatibility only (ADR-0042). No current memory operation creates work.
// An old database can still carry a committed deletion with outstanding App files.
export function pendingLegacyAppCleanup(db: DatabaseSync): number | undefined {
  const row = db.prepare(`SELECT
    (SELECT value FROM settings WHERE key='forgetSeq') AS forgotten,
    (SELECT value FROM settings WHERE key='appsForgetCleanupSeq') AS cleaned`).get()!;
  const forgotten = Number(row.forgotten ?? 0);
  const cleaned = Number(row.cleaned ?? 0);
  if (![forgotten, cleaned].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Cannot verify memory forget cleanup sequence numbers.');
  }
  return forgotten > cleaned ? forgotten : undefined;
}

/**
 * Remove both counters together after the owning Apps complete the old work.
 * Compare under the writer lock so cleanup of one batch cannot acknowledge
 * another batch committed while the Apps were running.
 */
export function releaseLegacyAppCleanup(db: DatabaseSync, completed?: number) {
  if (completed === undefined && !db.prepare(
    "SELECT 1 FROM settings WHERE key IN ('forgetSeq','appsForgetCleanupSeq')",
  ).get()) return false;

  db.exec('BEGIN IMMEDIATE');
  try {
    const matches = pendingLegacyAppCleanup(db) === completed;
    if (matches) db.exec("DELETE FROM settings WHERE key IN ('forgetSeq','appsForgetCleanupSeq')");
    db.exec('COMMIT');
    return matches;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

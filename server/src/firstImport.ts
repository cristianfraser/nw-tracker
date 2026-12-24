import { serverConfig } from "./config.js";
import { db } from "./db.js";

/**
 * An installation's first import: the first full sources poll, which the scheduler asks for by
 * itself on a database that has none (`decideIngestRun` finds the last daily slot unanswered).
 * It is pending until one such run reported, clean or failed; a run written off as lost reported
 * nothing.
 */
export function firstImportPending(): boolean {
  return db.prepare(`SELECT 1 FROM ingest_runs WHERE kind = 'nightly' AND status IN ('done', 'failed') LIMIT 1`).get() === undefined;
}

/**
 * Why no ingest run may be queued yet, or null. A new database's first market sync loads the whole
 * dollar history, and an import that converts a dollar amount before it is in fails for lack of a
 * rate: until then the first import waits. Only where this server syncs the market itself, or
 * nothing would ever end the wait.
 */
export function firstImportWaitsForRates(): string | null {
  if (!serverConfig().globalSync.enabled || !firstImportPending()) return null;
  if (db.prepare(`SELECT 1 FROM fx_daily LIMIT 1`).get() !== undefined) return null;
  return "the first import waits for the first market sync to load the dollar history";
}

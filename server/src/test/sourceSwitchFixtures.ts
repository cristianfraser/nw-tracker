import { db } from "../db.js";
import { storeReportedSourceSwitches } from "../sourceSwitches.js";

/** The test installation's switches: ingest stated that it has no setup file, so every source is on. */
export function ensureVitestSourceSwitches(): void {
  if (db.prepare(`SELECT 1 FROM source_switches LIMIT 1`).get() === undefined) storeReportedSourceSwitches(undefined, new Date());
}

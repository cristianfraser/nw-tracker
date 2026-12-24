/**
 * The installation's source switches, as the server knows them: ingest owns them
 * (`cfraser/setup.json`, written by `npm run setup`) and states them in every run report, and the
 * report's are stored whole in `source_switches` (migration 474). The scheduler and the condition
 * checks read the table, never the file.
 *
 * No rows (no report yet, or an installation with no setup file) means every source is on. A change
 * made in the wizard reaches the server with the next run's report, so until then a switched-off
 * source may still be asked for: ingest leaves its steps out either way.
 */
import { SOURCE_IDS, type SourceId, type SourceSwitches } from "nw-tracker-contracts";
import { resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { dropSyncSourceFailureStreak } from "./syncSourceFailures.js";

/** Keep a run report's switches in place of the stored ones; `undefined` (no setup file there) clears them. */
export function storeReportedSourceSwitches(switches: SourceSwitches | undefined, now: Date): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM source_switches`).run();
    if (switches === undefined) return;
    const insert = db.prepare(`INSERT INTO source_switches (source, enabled, reported_at) VALUES (?, ?, ?)`);
    for (const source of SOURCE_IDS) insert.run(source, switches[source] === true ? 1 : 0, now.toISOString());
    // The sync's Fintual read is the server's own: nothing of a run report ends its failure streak.
    if (switches.fintual !== true) {
      dropSyncSourceFailureStreak("fintual");
      resolveAppMessages("sync:fintual");
    }
  })();
}

/** Whether the installation reported `source` as off (switched off, or not set up yet). False when it reported no switches. */
export function sourceSwitchedOff(source: SourceId): boolean {
  const row = db.prepare(`SELECT enabled FROM source_switches WHERE source = ?`).get(source) as { enabled: number } | undefined;
  return row !== undefined && row.enabled === 0;
}

/** Why a read of `source` is not asked for, or null when it is on. */
export function sourceOffSkip(source: SourceId): string | null {
  return sourceSwitchedOff(source) ? `${source} is switched off in the setup` : null;
}

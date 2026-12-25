/**
 * The installation's source switches, as the server knows them: ingest owns them
 * (`cfraser/setup.json`, written by `npm run setup`) and states them when its service starts and in
 * every run report, and each statement is stored whole in `source_switches` (migration 474). The
 * scheduler and the condition checks read the table, never the file.
 *
 * An installation with no setup file states none and has every source on: that is stored as such, so
 * **no rows means only that ingest has stated nothing yet**. What the server reads itself then waits
 * (`sourceStatedOn`): a new installation's first market sync can run before the statement arrives.
 * What it asks ingest for does not wait, since ingest leaves a switched-off source's steps out. For
 * the same reason a change made in the wizard may reach the server only with the next statement.
 */
import { SOURCE_IDS, type SourceId, type SourceSwitches } from "nw-tracker-contracts";
import { resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { FINTUAL_LOGIN_CONDITION_KEY } from "./fintualSignInCondition.js";
import { dropSyncSourceFailureStreak } from "./syncSourceFailures.js";

/** Keep the switches ingest stated in place of the stored ones; `undefined` (no setup file there) is every source on. */
export function storeReportedSourceSwitches(switches: SourceSwitches | undefined, now: Date): void {
  const stated = (source: SourceId): boolean => switches === undefined || switches[source] === true;
  db.transaction(() => {
    db.prepare(`DELETE FROM source_switches`).run();
    const insert = db.prepare(`INSERT INTO source_switches (source, enabled, reported_at) VALUES (?, ?, ?)`);
    for (const source of SOURCE_IDS) insert.run(source, stated(source) ? 1 : 0, now.toISOString());
    // The sync's Fintual read is the server's own: nothing of a run report ends its failure streak or its missing sign-in.
    if (!stated("fintual")) {
      dropSyncSourceFailureStreak("fintual");
      resolveAppMessages("sync:fintual");
      resolveAppMessages(FINTUAL_LOGIN_CONDITION_KEY);
    }
  })();
}

/** Whether the installation reported `source` as off (switched off, or not set up yet). False when it has reported nothing. */
export function sourceSwitchedOff(source: SourceId): boolean {
  const row = db.prepare(`SELECT enabled FROM source_switches WHERE source = ?`).get(source) as { enabled: number } | undefined;
  return row !== undefined && row.enabled === 0;
}

/**
 * Whether ingest stated `source` as on: what a read that signs in from the server itself asks. False
 * until something was stated, unlike `!sourceSwitchedOff`.
 */
export function sourceStatedOn(source: SourceId): boolean {
  return db.prepare(`SELECT 1 FROM source_switches WHERE source = ? AND enabled = 1`).get(source) !== undefined;
}

/** Why a read of `source` is not asked for, or null when it is on. */
export function sourceOffSkip(source: SourceId): string | null {
  return sourceSwitchedOff(source) ? `${source} is switched off in the setup` : null;
}

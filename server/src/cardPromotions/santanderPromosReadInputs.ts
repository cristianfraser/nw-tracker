import { SANTANDER_PROMOS_STEP_LABEL } from "nw-tracker-contracts";
import { db } from "../db.js";
import type { SantanderPromosReadInputs } from "../ingestRunPolicy.js";

/** Reads older than this are not looked at: a page unread this long is read at once anyway. */
const LOOKBACK_DAYS = 30;

/**
 * What `decideSantanderPromosRead` decides from: the newest clean and failed reads of the bank's
 * promotions page — the promotions step of the recorded, non-dry runs (hourly polls and unit
 * runs), timed by the run's start — and the latest last day of a stored Santander promotion.
 * No table of its own: the runs' steps are the attempts, `card_promotions` what they found.
 */
export function santanderPromosReadInputs(now: Date): Omit<SantanderPromosReadInputs, "now" | "manual"> {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const reads = db
    .prepare(
      `SELECT json_extract(s.value, '$.ok') AS ok, MAX(r.started_at) AS at
         FROM ingest_runs r, json_each(r.steps_json) s
        WHERE r.steps_json IS NOT NULL AND r.started_at IS NOT NULL AND r.started_at >= ?
          AND (r.dry_run IS NULL OR r.dry_run = 0)
          AND json_extract(s.value, '$.label') = ?
        GROUP BY ok`
    )
    .all(since, SANTANDER_PROMOS_STEP_LABEL) as { ok: number; at: string }[];
  const at = (ok: number) => {
    const row = reads.find((r) => r.ok === ok);
    return row ? new Date(row.at) : null;
  };
  const promo = db.prepare(`SELECT MAX(valid_until) AS d FROM card_promotions WHERE issuer = 'santander'`).get() as { d: string | null };
  return { lastCleanReadAt: at(1), lastFailedReadAt: at(0), latestValidUntil: promo.d };
}

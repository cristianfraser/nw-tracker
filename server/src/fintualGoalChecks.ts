/**
 * S6: Fintual's own figures per goal, held to the app's, from the evening goals poll
 * (`resolveFintualGoalNavs`). Two verdicts per goal and Chile day, kept in `fintual_goal_reads`:
 *
 * - `shares`: the ledger's cuotas − Fintual's shares, `ok` within `SHARES_MISMATCH_UNITS`. While
 *   cash is in transit (a payout sold, a deposit not yet converted) the two differ by design, so
 *   the day is not judged (no row: the streak stands where it was).
 * - `nav`: the goals-API nav − (shares valuation + cash in transit), `ok` within `MISMATCH_CLP` —
 *   Fintual's own identity; a break means one of its two answers is wrong.
 *
 * A goal whose closure day lags the publish day, or with no accrued balance (before 18:00), is not
 * judged. The poll runs many times an evening, so a streak counts Chile days (plan Q7): a later poll
 * of the day replaces that day's row, and the streak continues the latest row of an earlier day. A
 * difference that stood two days unchanged notifies under `fintual-goal-shares:<account>` /
 * `fintual-goal-nav:<account>`; a day that agrees resolves it.
 */
import { db } from "./db.js";
import { nextMismatchStreak, settleDifference } from "./differenceStreak.js";
import {
  MISMATCH_CLP,
  SHARES_MISMATCH_UNITS,
  certAccountIdForGoal,
  expectedGoalsApiNavClpOf,
  goalCashInTransit,
  type FintualGoalNavResolution,
} from "./fintualRealAssetNav.js";

export type FintualGoalCheckKind = "shares" | "nav";

export type FintualGoalVerdict = {
  account_id: number;
  goal_id: string;
  goal_name: string;
  check: FintualGoalCheckKind;
  stated: number;
  app: number;
  diff: number;
  status: "ok" | "mismatch";
  streak: number;
  notified: boolean;
  resolved: number;
};

export function fintualGoalConditionKey(check: FintualGoalCheckKind, accountId: number): string {
  return `fintual-goal-${check}:${accountId}`;
}

type Judged = { check: FintualGoalCheckKind; stated: number; app: number; diff: number; tolerance: number };

/** What a resolution lets us judge today; empty when nothing is judged. */
export function judgeableFintualGoalFigures(r: FintualGoalNavResolution): Judged[] {
  if (r.closureLagsPublish || r.pending == null || r.sharesValuationClp == null) return [];
  const out: Judged[] = [];
  if (r.fintualShares != null && !goalCashInTransit(r)) {
    // The resolver reports an empty ledger as null: no cuotas on file.
    const app = r.units ?? 0;
    out.push({ check: "shares", stated: r.fintualShares, app, diff: app - r.fintualShares, tolerance: SHARES_MISMATCH_UNITS });
  }
  // Read from the web, the nav is the same balance stated once more: it proves nothing.
  if (r.row.navFromWeb === true) return out;
  const expected = expectedGoalsApiNavClpOf(r.sharesValuationClp, r.pending);
  out.push({ check: "nav", stated: r.goalsApiNavClp, app: expected, diff: r.goalsApiNavClp - expected, tolerance: MISMATCH_CLP });
  return out;
}

/** Judge and record every resolution of one poll on `readYmd` (the poll's Chile day). */
export function recordFintualGoalChecks(resolutions: FintualGoalNavResolution[], readYmd: string): FintualGoalVerdict[] {
  return db.transaction(() => {
    const out: FintualGoalVerdict[] = [];
    for (const r of resolutions) {
      const figures = judgeableFintualGoalFigures(r);
      if (figures.length === 0) continue;
      const accountId = certAccountIdForGoal(r.row);
      for (const f of figures) out.push(recordOne(accountId, r, f, readYmd));
    }
    return out;
  })();
}

function recordOne(accountId: number, r: FintualGoalNavResolution, f: Judged, readYmd: string): FintualGoalVerdict {
  const status = Math.abs(f.diff) <= f.tolerance ? "ok" : "mismatch";
  const diff = status === "ok" ? 0 : f.diff;
  const previous = db
    .prepare(
      `SELECT status, diff, streak FROM fintual_goal_reads
        WHERE account_id = ? AND check_kind = ? AND read_ymd < ? ORDER BY read_ymd DESC LIMIT 1`
    )
    .get(accountId, f.check, readYmd) as { status: string; diff: number; streak: number } | undefined;
  const today = db
    .prepare(`SELECT status, streak FROM fintual_goal_reads WHERE account_id = ? AND check_kind = ? AND read_ymd = ?`)
    .get(accountId, f.check, readYmd) as { status: string; streak: number } | undefined;
  const streak = nextMismatchStreak(diff, previous ?? null, (a, b) => Math.abs(a - b) <= f.tolerance);
  db.prepare(
    `INSERT INTO fintual_goal_reads (account_id, goal_id, check_kind, read_ymd, stated, app, diff, status, streak)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, check_kind, read_ymd) DO UPDATE SET
       goal_id = excluded.goal_id, stated = excluded.stated, app = excluded.app, diff = excluded.diff,
       status = excluded.status, streak = excluded.streak, created_at = datetime('now')`
  ).run(accountId, r.row.id, f.check, readYmd, f.stated, f.app, diff, status, streak);
  const verdict: FintualGoalVerdict = {
    account_id: accountId,
    goal_id: r.row.id,
    goal_name: r.row.name,
    check: f.check,
    stated: f.stated,
    app: f.app,
    diff,
    status,
    streak,
    notified: false,
    resolved: 0,
  };
  // A later poll of the same day with the same verdict changes nothing: it must not notify twice.
  if (today != null && today.status === status && today.streak === streak) return verdict;
  Object.assign(
    verdict,
    settleDifference(fintualGoalConditionKey(f.check, accountId), verdict, () =>
      f.check === "shares"
        ? {
            title: "Fintual goal shares differ from the app",
            body:
              `«${r.row.name}»: Fintual holds ${f.stated} cuotas, the ledger ${f.app} (ledger − Fintual = ${diff}), ` +
              `with no cash in transit, on ${streak} days in a row (a movement the mails never booked, or one booked twice).`,
          }
        : {
            title: "Fintual goal value does not add up",
            body:
              `«${r.row.name}»: Fintual's goals API states $${Math.round(f.stated)}, its shares plus cash in transit $${Math.round(f.app)} ` +
              `(difference $${Math.round(diff)}), on ${streak} days in a row.`,
          }
    )
  );
  return verdict;
}

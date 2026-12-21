/**
 * The fix reviews the triage worker would have built for the demo's open fixes (docs/demo-triage-plan.md
 * §3, phase 2). The worker builds a rules fix's review at once when it has one proved option and
 * nothing to answer (§4.7 of docs/condition-triage-plan.md): the option's proof as the judge, and the
 * payloads it moves, measured before and after it is applied. Here the same measurement runs on the
 * generated database, the «after» side inside a transaction rolled back, and the review is stored
 * through `storeReview`, so the fix review page opens on the demo with what the worker would show.
 *
 * Async (the payload builders are), so the callers run it after `generateDemoDb`, before the pristine
 * copy is saved.
 */
import { clearAggregationCache } from "../cacheRegistry.js";
import { findingById } from "../conditionTriage/findings.js";
import { buildMeasuredPayloads, payloadDifferences } from "../conditionTriage/measure.js";
import { storeReview } from "../conditionTriage/reviews.js";
import { db } from "../db.js";

/** Stores a review for each open, unapplied data fix with one proved option and no question; returns how many. */
export async function writeDemoFixReviews(): Promise<number> {
  const rows = db
    .prepare(
      `SELECT f.id, f.created_at FROM condition_findings f JOIN app_messages m ON m.id = f.episode_message_id
       WHERE f.verdict = 'data_fix' AND f.applied_at IS NULL AND f.dismissed_at IS NULL AND m.resolved_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM condition_fix_reviews r WHERE r.finding_id = f.id)
       ORDER BY f.id`
    )
    .all() as { id: number; created_at: string }[];
  let stored = 0;
  for (const row of rows) {
    const f = findingById(row.id);
    const [option, ...others] = f.options;
    if (option?.proof == null || others.length > 0 || f.questions.length > 0 || option.actions.length === 0) continue;
    const before = await buildMeasuredPayloads(option, false);
    let after: Awaited<ReturnType<typeof buildMeasuredPayloads>>;
    db.exec("BEGIN");
    try {
      after = await buildMeasuredPayloads(option, true);
    } finally {
      db.exec("ROLLBACK");
      clearAggregationCache();
    }
    const { before_diff, after_diff, within_tolerance } = option.proof;
    storeReview(f.id, {
      option_id: option.id,
      kind: "data",
      status: "ready",
      branch: null,
      explanation: null,
      predicted: [],
      measured: payloadDifferences(before, after),
      judge: { before_diff, after_diff, within_tolerance },
      captures: [],
      diff_text: null,
      error: null,
    });
    // Built by the job that stored the finding, a few minutes after it.
    db.prepare(`UPDATE condition_fix_reviews SET created_at = datetime(?, '+3 minutes') WHERE finding_id = ? AND option_id = ?`).run(
      row.created_at,
      f.id,
      option.id
    );
    stored++;
  }
  return stored;
}

/**
 * When the demo's rows reached the app. The generator writes ten years in one go, module by
 * module, so every flow is stamped (`flow_first_seen`) at the minute it ran, in the order the
 * modules happen to write: «Últimos movimientos», newest first seen on top (`latestMovementOrder.ts`),
 * read years of pension deposits above last week's purchases, and a card credit, dated by the day
 * it was first seen (`expenseLineDay.ts`), read as today's. This gives every stamp the flow's own
 * day, as in an app that had been running all along.
 */
import { db } from "../db.js";

/**
 * Re-stamps every stamped flow as first seen on its own day, inside a day in the order it was
 * written. A flow with no stamp (a statement's cuota line: no arrival) keeps none. Run after the
 * last step that writes movements. No stamp is later than now, so a row that arrives on the
 * running demo goes above them all. Returns how many flows it stamped.
 */
export function stampDemoArrivalsOnTheirDays(now: Date = new Date()): number {
  const flows = db
    .prepare(
      `SELECT s.flow_id, f.occurred_on FROM flow_first_seen s JOIN flows f ON f.id = s.flow_id
       ORDER BY f.occurred_on, s.first_seen_seq, s.flow_id`
    )
    .all() as { flow_id: number; occurred_on: string }[];
  if (flows.length === 0) throw new Error("demo arrivals: no flow has a write stamp");
  const stamp = db.prepare(`UPDATE flow_first_seen SET first_seen_on = ?, first_seen_at = ?, first_seen_seq = ? WHERE flow_id = ?`);
  db.transaction(() => {
    for (const [i, f] of flows.entries()) {
      // 12:00 UTC is that Chile day in either offset.
      const at = new Date(Math.min(Date.parse(`${f.occurred_on}T12:00:00Z`), now.getTime()));
      stamp.run(f.occurred_on, at.toISOString(), i + 1, f.flow_id);
    }
  })();
  return flows.length;
}

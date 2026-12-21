/**
 * The demo's «Últimos movimientos» top. The list orders by each flow's write stamp
 * (`flow_first_seen`, `latestMovementOrder.ts`), and the generator writes the story module by
 * module, so the last module written owns the top (the pension credits, the broker's interest) and
 * the trades and dividends, written earlier, sit thousands of stamps down, out of the 100-row
 * window. This re-stamps the newest few of each kind as arriving last, the way a real feed shows
 * a trade or a dividend the day it lands, so the first screen shows each kind of ledger movement.
 */
import { db } from "../db.js";
import type { Ymd } from "./person.js";

/** How many of the newest movements of each kind arrive last. */
const ARRIVALS_PER_KIND = 3;
/** The flow kinds re-stamped; a pension credit is picked by its account instead (`pensionAccountIds`). */
const ARRIVING_FLOW_KINDS = ["stock_buy", "stock_sell", "dividend_payout"] as const;

/**
 * Re-stamps the newest movements of each of {@link ARRIVING_FLOW_KINDS}, and of each pension
 * account, as the newest arrivals (oldest of them first, so the newest day is on top).
 * Returns how many flows it moved.
 */
export function stampDemoRecentArrivals(pensionAccountIds: readonly number[], today: Ymd): number {
  const picked: { flow_id: number; occurred_on: string; id: number }[] = [];
  const newest = db.prepare(
    `SELECT flow_id, occurred_on, id FROM movements
     WHERE flow_kind = ? AND flow_id IS NOT NULL AND occurred_on <= ? ORDER BY occurred_on DESC, id DESC LIMIT ?`
  );
  for (const kind of ARRIVING_FLOW_KINDS) picked.push(...(newest.all(kind, today, ARRIVALS_PER_KIND) as typeof picked));
  const newestOfAccount = db.prepare(
    `SELECT flow_id, occurred_on, id FROM movements
     WHERE account_id = ? AND flow_id IS NOT NULL AND occurred_on <= ? ORDER BY occurred_on DESC, id DESC LIMIT ?`
  );
  for (const accountId of pensionAccountIds) picked.push(...(newestOfAccount.all(accountId, today, ARRIVALS_PER_KIND) as typeof picked));
  picked.sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.id - b.id);

  const head = db.prepare(`SELECT MAX(first_seen_seq) AS seq, MAX(first_seen_at) AS at FROM flow_first_seen`).get() as { seq: number | null; at: string | null };
  if (head.seq == null || head.at == null) throw new Error("demo recent arrivals: no flow has a write stamp");
  const startMs = Date.parse(head.at);
  const stamp = db.prepare(`UPDATE flow_first_seen SET first_seen_seq = ?, first_seen_at = ? WHERE flow_id = ?`);
  const seen = new Set<number>();
  let n = 0;
  for (const m of picked) {
    if (seen.has(m.flow_id)) continue;
    seen.add(m.flow_id);
    n += 1;
    if (stamp.run(head.seq + n, new Date(startMs + n * 1000).toISOString(), m.flow_id).changes !== 1) {
      throw new Error(`demo recent arrivals: movement ${m.id} has no write stamp`);
    }
  }
  return n;
}

/**
 * The listing line plan against the ledger (`listingLinePlan.ts` plans; the listing merge,
 * `importCcStatementsMerge` with `listingPlan`, writes): the check that what was written is what was
 * planned, the report of the plan, and the plan a written row's line stands for.
 */
import { db } from "../db.js";
import type { PlantedSamePurchase } from "../ccPlantedCharges.js";
import { claimedLineIds, type ListingLinePlan, type ListingLinePlanInput, type ListingRestateRule, type ListingSkipReason } from "./listingLinePlan.js";

/** What a planned listing did, row by row (the import result and the batch log). */
export type ListingLinePlanReport = {
  /** Rows on file again under the same key (written as they are, a line of an earlier bucket moved to the row's). */
  exact_key: number;
  /** Rows whose line on file was restated under the bank's current wording, day, amount or type. */
  restated: {
    row_key: string;
    line_id: number;
    rule: Exclude<ListingRestateRule, "exact_key">;
    merchant: string;
    date: string;
    amount: number;
    currency: string;
  }[];
  /** Lines moved to the row's bucket (another facturación's: the feed close's move forward). */
  moved_line_ids: number[];
  inserted: number;
  /** Rows that wrote nothing, and why. */
  skipped: { row_key: string; reason: ListingSkipReason; line_id: number | null; plan_id: number | null }[];
  /** What could not be paired one to one: the rows were inserted, the lines left for the mirror. */
  ambiguous: ListingLinePlan["ambiguous"];
  /** In-window lines no row took (the mirror's to judge in a proved currency). */
  unpaired_line_ids: number[];
  /** Standing annulments a row re-lists: the row's line (or plan) takes the annulment's flow. */
  relisted_annulments: { row_key: string; annulment_id: number }[];
  /**
   * Restated rows whose line's flow holds several cuota plans (legacy data a repair must split): the
   * first-cuota nudge cannot tell which plan the row is, so it skips the row.
   */
  nudges_skipped: { row_key: string; line_id: number; plan_ids: number[] }[];
  /** Second copies of a row's line folded into it (an automatic charge's pending listing). */
  folds: ListingLinePlan["folds"];
  /** In an unproved currency: inserted rows beside unpaired lines of their amount under another name (reported only). */
  unproved_same_amount: ListingLinePlan["unproved_same_amount"];
};

export function listingLinePlanReport(
  input: ListingLinePlanInput,
  plan: ListingLinePlan,
  movedLineIds: readonly number[],
  nudgesSkipped: ListingLinePlanReport["nudges_skipped"] = []
): ListingLinePlanReport {
  const rowByKey = new Map(input.rows.map((r) => [r.key, r]));
  const report: ListingLinePlanReport = {
    exact_key: 0,
    restated: [],
    moved_line_ids: [...movedLineIds],
    inserted: 0,
    skipped: [],
    ambiguous: plan.ambiguous,
    unpaired_line_ids: plan.unpaired_line_ids,
    relisted_annulments: [],
    nudges_skipped: [...nudgesSkipped],
    folds: plan.folds,
    unproved_same_amount: plan.unproved_same_amount,
  };
  for (const o of plan.rows) {
    if ((o.kind === "insert" || o.kind === "skip") && o.annulment_id != null) {
      report.relisted_annulments.push({ row_key: o.row_key, annulment_id: o.annulment_id });
    }
    if (o.kind === "insert") report.inserted += 1;
    else if (o.kind === "skip") report.skipped.push({ row_key: o.row_key, reason: o.reason, line_id: o.line_id, plan_id: o.plan_id });
    else if (o.rule === "exact_key") report.exact_key += 1;
    else {
      const r = rowByKey.get(o.row_key)!;
      report.restated.push({ row_key: o.row_key, line_id: o.line_id, rule: o.rule, merchant: r.merchant, date: r.date, amount: r.amount, currency: r.currency });
    }
  }
  return report;
}

const selLine = db.prepare(
  `SELECT l.id, l.dedupe_key, l.amount, l.currency FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE l.id = ? AND s.account_id = ?`
);
const selHolders = db.prepare(
  `SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.dedupe_key = ?`
);

/**
 * The plan held to what the apply wrote, inside the card-line write (throws, rolling it back):
 *  - row side: a restated row's key is on its planned line, an inserted row's on one new line, a
 *    skipped row's on no line it wrote; each with the row's amount and currency;
 *  - nothing claimed twice: no line stands for two rows, and no line but the row's took its key;
 *  - line side: every line of the window the plan read in a proved currency is still on file and is a
 *    row's line, under a plan, folded into a row's line, or one the plan named unpaired.
 */
export function assertListingLinePlanApplied(
  accountId: number,
  input: ListingLinePlanInput,
  plan: ListingLinePlan,
  rowLineIds: ReadonlyMap<string, number>
): void {
  const fail = (why: string): never => {
    throw new Error(`listing line plan (account ${accountId}) not what was written: ${why} — a planner bug, nothing written`);
  };
  const rowByKey = new Map(input.rows.map((r) => [r.key, r]));
  const heldBefore = new Map(input.lines.map((l) => [l.id, l.dedupe_key]));
  const planned = new Set(claimedLineIds(plan));
  const used = new Set<number>();
  for (const o of plan.rows) {
    const written = rowLineIds.get(o.row_key);
    if (o.kind === "skip") {
      if (written != null) fail(`skipped row «${o.row_key}» wrote line ${written}`);
      continue;
    }
    if (written == null) fail(`row «${o.row_key}» has no line`);
    if (o.kind === "restate" && written !== o.line_id) fail(`row «${o.row_key}» ended on line ${written}, not its line ${o.line_id}`);
    if (o.kind === "insert" && planned.has(written!)) fail(`inserted row «${o.row_key}» landed on line ${written}, a line on file another row holds`);
    if (used.has(written!)) fail(`line ${written} stands for two rows`);
    used.add(written!);
    const line = selLine.get(written, accountId) as { id: number; dedupe_key: string | null; amount: number; currency: string } | undefined;
    if (!line) fail(`line ${written} of row «${o.row_key}» is not on the card`);
    const row = rowByKey.get(o.row_key)!;
    if (line!.dedupe_key !== o.row_key) fail(`line ${written} holds «${line!.dedupe_key}», not the row's key «${o.row_key}»`);
    if (line!.currency !== row.currency || line!.amount !== row.amount) fail(`line ${written} states ${line!.currency} ${line!.amount}, its row ${row.currency} ${row.amount}`);
    // No other line took the row's key: only lines that held it before the import may (a copy on
    // file under one key is the data's, never this write's).
    const others = (selHolders.all(accountId, o.row_key) as { id: number }[]).filter((h) => h.id !== written && heldBefore.get(h.id) !== o.row_key);
    if (others.length > 0) fail(`row key «${o.row_key}» is also on line(s) ${others.map((h) => h.id).join(", ")}`);
  }
  const unpaired = new Set(plan.unpaired_line_ids);
  // A line the plan folds into a row's line is still on file here (the fold is applied after this
  // check) and stands for no row of its own.
  const foldedFrom = new Set(plan.folds.map((f) => f.from_line_id));
  for (const l of input.lines) {
    if (!input.proved_currencies.has(l.currency) || l.source !== "listing" || !l.in_window || l.installment || !(l.amount > 0)) continue;
    if (!selLine.get(l.id, accountId)) fail(`in-window line ${l.id} is gone`);
    if (!used.has(l.id) && !planned.has(l.id) && !unpaired.has(l.id) && !foldedFrom.has(l.id) && !l.under_plan) {
      fail(`in-window line ${l.id} is no row's, under no plan, folded into no row's line, and not named unpaired`);
    }
  }
}

const selPlanOnLineFlow = db.prepare(
  `SELECT p.id FROM cc_statement_lines l JOIN cc_installment_purchases p ON p.flow_id = l.flow_id WHERE l.id = ? ORDER BY p.id`
);

/**
 * The cuota plans a line stands for, through its flow (a converted or feed plan's line): one, or none.
 * Several is legacy data (two plans folded onto one flow) the caller reports, never a throw on the
 * hourly feed.
 */
export function plansOnLineFlow(lineId: number): number[] {
  return (selPlanOnLineFlow.all(lineId) as { id: number }[]).map((r) => r.id);
}

/** The rows a planned listing skipped as a planted charge's later listing, as the import reports them. */
export function plantedSamePurchasesOfPlan(input: ListingLinePlanInput, plan: ListingLinePlan): PlantedSamePurchase[] {
  const rowByKey = new Map(input.rows.map((r) => [r.key, r]));
  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  return plan.rows.flatMap((o) => {
    if (o.kind !== "skip" || o.reason !== "planted_charge" || o.line_id == null) return [];
    const r = rowByKey.get(o.row_key)!;
    const l = lineById.get(o.line_id)!;
    return [{ planted_line_id: l.id, merchant: r.merchant, listing_date: r.date, planted_date: l.date ?? "", currency: r.currency, amount: r.amount }];
  });
}

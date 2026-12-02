import { describe, expect, it } from "vitest";
import type { CardUnbilledMovementsApplyDetails } from "nw-tracker-contracts";
import { listingPlanLines } from "./listingPlanPrint.js";

type Card = CardUnbilledMovementsApplyDetails["cards"][number];

const card = (over: Partial<Card>): Card => ({
  account: "0000",
  account_id: 1,
  lines: 0,
  inserted: 0,
  skipped_duplicate: 0,
  skipped_cuota_billing: 0,
  batch_id: null,
  close: null,
  plans_created: [],
  first_due_nudges: [],
  cuota_lines_tagged: 0,
  planted_payments: { replaced: [], confirmed_in_place: [], ambiguous: [] },
  removed_by_mirror: null,
  ...over,
});

describe("listingPlanLines", () => {
  it("counts each outcome and lists only what needs a look", () => {
    const lines = listingPlanLines(
      card({
        listing_plan: {
          exact_key: 3,
          inserted: 1,
          restated: [
            { line_id: 10, rule: "reworded", merchant: "A", date: "2030-01-02", amount: 100, currency: "clp" },
            { line_id: 11, rule: "reworded", merchant: "B", date: "2030-01-02", amount: 200, currency: "clp" },
          ],
          skipped: [{ row_key: "k", reason: "planted_charge", line_id: 12, plan_id: null }],
          ambiguous: [{ pass: "restatement", row_keys: ["r1", "r2"], line_ids: [13] }],
          nudges_skipped: [],
          unpaired_line_ids: [14],
          folds: [{ from_line_id: 15, into_line_id: 16, entry: "insurance" }],
        },
        refused_plan_merges: [{ kind: "fold", from_line_id: 17, to_line_id: 18, to_plan_id: null, plan_ids: [1, 2] }],
        cupo_identity: [
          { currency: "clp", bank_used: 5, facturado: 1, cuotas_por_facturar: 1, listed: 3, holds: true, app_owed_after: 6, diff_after: 1, fault: true },
        ],
      })
    );
    expect(lines).toEqual([
      "listing plan: 3 on file by key, 2 restated (2 reworded), 1 inserted, 1 skipped (1 planted_charge), 1 line(s) unpaired, 1 folded",
      "AMBIGUOUS (restatement): row(s) r1, r2 vs line(s) 13 — nothing paired, rows written",
      "line 15 (pending «insurance») folded into line 16",
      "MERGE REFUSED: line 17 into line 18 would unite cuota plans 1, 2 — both stay",
      "CLP: PLANNER FAULT — proved listing (facturado 1 + cuotas 1 + listed 3 vs bank 5) left the app at 6 (1)",
    ]);
  });

  it("prints nothing for a card without a plan or checks", () => {
    expect(listingPlanLines(card({ listing_plan: null }))).toEqual([]);
  });
});

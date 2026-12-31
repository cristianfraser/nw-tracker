import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { monthsWithEveryCartola, unexplainedFlowsByMonth } from "./flowsUnexplained.js";
import { checkUnexplainedFlows } from "./ledgerIntegrity.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** The synthetic person's closed months whose cartolas are all on file, oldest first. */
function judgedMonths(): string[] {
  const current = chileCalendarTodayYmd().slice(0, 7);
  const months = unexplainedFlowsByMonth()
    .map((m) => m.month)
    .filter((m) => m < current);
  const onFile = monthsWithEveryCartola(months);
  return months.filter((m) => onFile.has(m));
}

describe("«sin explicar» stays explained (I7)", () => {
  it("judges nothing until a start month is chosen", () => {
    expect(checkUnexplainedFlows(null)).toEqual({ section: "unexplained", checked: 0, findings: [] });
  });

  it("finds every judged month of the synthetic person explained", () => {
    const v = checkUnexplainedFlows("2000-01");
    expect(v.checked).toBe(judgedMonths().length);
    expect(v.checked).toBeGreaterThan(0);
    expect(v.findings).toEqual([]);
  });

  it("reports a month whose checking moved money no leg counts", () => {
    const month = judgedMonths().at(-1);
    const checking = cartolaCashAccountIdOptional("cuenta_corriente");
    if (month == null || checking == null) throw new Error("the synthetic person has no judged month or no checking account");
    // The month's own rounding, up to some pesos.
    const before = unexplainedFlowsByMonth().find((m) => m.month === month)!.residual;
    // A hand row on checking: no bank document states it, so no gastos or income line reads it.
    const id = insertMovement({ accountId: checking, amount: -50_000, currency: "clp", occurredOn: `${month}-15`, note: "vitest i7 unexplained", evidence: APP_EVIDENCE });
    clearAggregationCache();
    try {
      const v = checkUnexplainedFlows("2000-01");
      expect(v.findings.map((f) => f.key)).toEqual([`unexplained-flows:${month}`]);
      expect(v.findings[0]?.body).toContain(`moved ${Math.round(before - 50_000)} pesos`);
      // Judged from the start month only.
      expect(checkUnexplainedFlows(`${Number(month.slice(0, 4)) + 1}-01`).findings).toEqual([]);
    } finally {
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
      clearAggregationCache();
    }
  });
});

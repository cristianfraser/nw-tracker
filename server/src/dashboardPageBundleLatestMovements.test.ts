import { afterAll, describe, expect, it } from "vitest";
import { ensureCacheFresh } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { db } from "./db.js";
import { createManualExpense, deleteManualExpense } from "./flowsManualExpenses.js";
import { createRecurringPayment, deleteRecurringPayment } from "./upcomingPayments.js";

const EXPENSE = "vitest bundle expense";
const PAYMENT = "vitest bundle payment";

let expenseId: number | null = null;
let paymentId: number | null = null;

afterAll(() => {
  if (expenseId != null) deleteManualExpense(expenseId);
  if (paymentId != null) deleteRecurringPayment(paymentId);
});

describe("the home page bundle", () => {
  it("carries «Upcoming» and «Últimos movimientos» from one build: one write reaches both in the same bundle", async () => {
    const listsBoth = async () => {
      const bundle = await buildDashboardPageBundle("usd");
      expect(bundle.upcoming_payments.unit).toBe("usd");
      return {
        upcoming: JSON.stringify(bundle.upcoming_payments).includes(`"recurring|${paymentId}|`),
        latest: bundle.latest_movements.rows.some((r) => r.kind === "expense" && JSON.stringify(r.line).includes(EXPENSE)),
      };
    };
    // Built (and cached) before the write.
    expect(await listsBoth()).toEqual({ upcoming: false, latest: false });

    db.transaction(() => {
      expenseId = createManualExpense({
        spent_on: chileCalendarTodayYmd(),
        amount: 4321,
        currency: "clp",
        category_slug: "unclassified",
        description: EXPENSE,
      }).id;
      paymentId = createRecurringPayment({ name: PAYMENT, frequency: "monthly", due_day: 28, amount: 9876, patterns: [PAYMENT] }).id;
    })();
    ensureCacheFresh();

    expect(await listsBoth()).toEqual({ upcoming: true, latest: true });
  }, 60_000);
});

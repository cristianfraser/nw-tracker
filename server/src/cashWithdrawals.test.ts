/** Withdrawals a person says were taken in cash. Synthetic accounts and amounts, each case rolled back. */
import { describe, expect, it } from "vitest";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { confirmCapitalReturn, confirmCashWithdrawal, undoCapitalReturn } from "./capitalReturnAnswers.js";
import { db } from "./db.js";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { upsertCheckingIncomeMovementOverride } from "./flowsCheckingIncomeOverrides.js";
import { buildFlowsExpensesPayload, expenseLineDraftForPieces } from "./flowsExpenses.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { unexplainedFlowsByMonth } from "./flowsUnexplained.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { insertSavingsRow, setSavingsRowKind } from "./savingsRows.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";

const OUT = 90_000;
let seq = 0;
type World = { bank: number; savings: number };
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      const account = (slug: string) => {
        const key = `import:panel|vitest-cash-withdrawal-${++seq}`;
        const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(slug);
        return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-cash-withdrawal-${seq}`, key, key).lastInsertRowid);
      };
      fn({ bank: account("cash_eqs__cuenta_corriente"), savings: account("cash_eqs__cuenta_ahorro_vivienda") });
    });
  } finally {
    clearAggregationCache();
  }
};
const withdrawal = (w: World, day = "2024-05-31") => insertSavingsRow({ accountId: w.savings, amount: -OUT, currency: "clp", occurredOn: day, note: "vitest cash withdrawal" }, "withdrawal");
function deposit(w: World, amount: number, day = "2024-05-15", text = "Depósito en Efectivo"): number {
  const id = insertMovement({ accountId: w.bank, amount, currency: "clp", occurredOn: day, note: `import:cartola|${day.slice(0, 7)}|Agustinas|${text}|on:${day}|amt:${amount}|idx:${++seq}` });
  stateListingFactsOfFixtures();
  return id;
}
const row = (id: number) => classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === id)!;
const income = (id: number) => buildFlowsCheckingIncomePayload().lines.filter((l) => l.movement_id === id).map((l) => l.amount_clp);
const filtered = (id: number) => buildFlowsCheckingIncomePayload().filtered_lines.filter((l) => l.movement_id === id).map((l) => l.amount_clp);
const expense = (id: number) => buildFlowsExpensesPayload("clp").lines.filter((l) => l.source === "checking" && l.statement_line_id === id);
const spent = (id: number) => expense(id).map((l) => [l.purchase_on, l.amount.value, l.category_slug]);
const refusal = (fn: () => unknown) => expect(fn).toThrow(expect.objectContaining({ status: 409 }));
const stored = (w: World) => db.prepare(`SELECT * FROM movements WHERE account_id IN (?, ?) ORDER BY id`).all(w.bank, w.savings);
const mayUnexplained = () => {
  clearAggregationCache();
  return unexplainedFlowsByMonth().find((m) => m.month === "2024-05")?.cash_unexplained ?? 0;
};

describe("a savings withdrawal taken in cash", () => {
  it("lists the cash deposits of other amounts apart, never as an offer, and is no expense by itself", world((w) => {
    const out = withdrawal(w);
    const smaller = deposit(w, 60_000);
    const wire = deposit(w, 61_000, "2024-05-16", "0777777777 Transf.");
    const late = deposit(w, 62_000, "2024-07-05");
    expect(row(out)).toMatchObject({ offers: [], cash_spent: null, confirmed: [] });
    expect(row(out).cash_credits?.map((c) => c.movement_id)).toEqual([smaller]);
    expect(spent(out)).toEqual([]);
    for (const id of [wire, late]) refusal(() => confirmCashWithdrawal(out, id));
    refusal(() => confirmCapitalReturn(out, [smaller]));
  }));

  it("with a smaller deposit: the deposit is no income, and the rest is an expense a person classifies", world((w) => {
    const before = mayUnexplained();
    const out = withdrawal(w);
    const inn = deposit(w, 60_000);
    const rows = stored(w);
    // Unanswered, the figures do not add up: the savings lost more than checking received as income says.
    expect(mayUnexplained()).not.toBe(before);
    expect(confirmCashWithdrawal(out, inn)).toEqual({ shared_clp: 60_000 });
    expect([income(inn), filtered(inn)]).toEqual([[], [60_000]]);
    expect(spent(out)).toEqual([["2024-05-31", 30_000, "unclassified"]]);
    expect(row(out)).toMatchObject({ status: "taken_in_cash", cash_credits: null, cash_spent: { amount_clp: 30_000 } });
    expect(row(out).confirmed.map((c) => c.movement_id)).toEqual([inn]);
    expect(mayUnexplained()).toBe(before);

    const slug = String(db.prepare(`SELECT slug FROM cc_expense_categories WHERE slug NOT IN ('unclassified', 'deposits', 'checking_internal_transfer') ORDER BY id LIMIT 1`).pluck().get());
    assignFlowExpenseLineCategory({ source: "checking", lineId: out, categorySlug: slug, unique: false });
    clearAggregationCache();
    expect(spent(out)).toEqual([["2024-05-31", 30_000, slug]]);

    settleAutomaticMirrorPairs();
    expect(stored(w)).toEqual(rows);
    undoCapitalReturn(out);
    clearAggregationCache();
    expect(stored(w)).toEqual(rows);
    expect([income(inn), filtered(inn), spent(out)]).toEqual([[60_000], [], []]);
    expect(row(out).cash_credits?.map((c) => c.movement_id)).toEqual([inn]);
    expect(db.prepare(`SELECT COUNT(*) FROM flow_categories WHERE flow_id = ?`).pluck().get(movementFlowId(out))).toBe(0);
  }));

  it("with a larger deposit: only what was added is income, whatever kind a person gives it", world((w) => {
    const before = mayUnexplained();
    const out = withdrawal(w);
    const inn = deposit(w, 100_000);
    expect(confirmCashWithdrawal(out, inn)).toEqual({ shared_clp: OUT });
    const parts = () => {
      clearAggregationCache();
      return [income(inn), filtered(inn)];
    };
    expect(parts()).toEqual([[10_000], [OUT]]);
    expect(spent(out)).toEqual([]);
    expect(row(out).status).toBe("linked");
    expect(mayUnexplained()).toBe(before);
    upsertCheckingIncomeMovementOverride(inn, { income_kind: "other" });
    expect(parts()).toEqual([[10_000], [OUT]]);
    upsertCheckingIncomeMovementOverride(inn, { income_kind: null });
    db.prepare(`INSERT INTO flow_refunds (flow_id, category_id) SELECT ?, id FROM cc_expense_categories WHERE slug = 'unclassified'`).run(movementFlowId(inn));
    expect(parts()).toEqual([[], [OUT]]);
    clearAggregationCache();
    expect(expense(inn).map((l) => l.amount.value)).toEqual([-10_000]);
  }));

  it("never deposited: all of it is an expense, and it is listed as unpaired no more", world((w) => {
    const before = mayUnexplained();
    const out = withdrawal(w);
    expect(confirmCashWithdrawal(out, null)).toEqual({ shared_clp: 0 });
    expect(spent(out)).toEqual([["2024-05-31", OUT, "unclassified"]]);
    expect(row(out).status).toBe("taken_in_cash");
    expect(mayUnexplained()).toBe(before);
    // Explained: a deposit of its amount is not its money any more.
    const same = deposit(w, OUT);
    clearAggregationCache();
    expect(income(same)).toEqual([OUT]);
    settleAutomaticMirrorPairs();
    expect(db.prepare(`SELECT account_id FROM movements WHERE id = ?`).pluck().get(out)).toBe(w.savings);
    refusal(() => confirmCashWithdrawal(out, null));
    refusal(() => setSavingsRowKind(w.savings, out, "cash_fee"));
  }));

  it("may be a deposit a person keeps out of income: linking it leaves it out, and the rest of the withdrawal is spent", world((w) => {
    const out = withdrawal(w);
    const kept = deposit(w, 100_000);
    const smaller = deposit(w, 60_000);
    for (const id of [kept, smaller]) upsertCheckingIncomeMovementOverride(id, { excluded: true });
    clearAggregationCache();
    expect(row(out).cash_credits?.map((c) => c.movement_id)).toEqual([kept, smaller]);
    confirmCashWithdrawal(out, kept);
    clearAggregationCache();
    expect([income(kept), filtered(kept), spent(out)]).toEqual([[], [], []]);
    undoCapitalReturn(out);
    confirmCashWithdrawal(out, smaller);
    clearAggregationCache();
    expect([income(smaller), filtered(smaller), spent(out)]).toEqual([[], [], [["2024-05-31", 30_000, "unclassified"]]]);
  }));

  it("divided in parts, is undone only once the parts are removed", world((w) => {
    const out = withdrawal(w);
    confirmCashWithdrawal(out, null);
    clearAggregationCache();
    expect(expenseLineDraftForPieces("checking", out).amount_clp).toBe(OUT);
    db.prepare(`INSERT INTO flow_parts (flow_id, seq, category_id, amount_minor) SELECT ?, 1, MIN(id), 50000 FROM cc_expense_categories`).run(movementFlowId(out));
    clearAggregationCache();
    expect(expense(out).map((l) => l.amount.value).sort()).toEqual([40_000, 50_000]);
    refusal(() => undoCapitalReturn(out));
    expect(db.prepare(`SELECT COUNT(*) FROM flow_cash_withdrawals WHERE flow_id = ?`).pluck().get(movementFlowId(out))).toBe(1);
  }));
});

describe("a wire to a fund the bank may have sent back", () => {
  it("leaves its pesos unexplained in the month until a person confirms the credit", world((w) => {
    const before = mayUnexplained();
    const wire = deposit(w, -OUT, "2024-05-10", "0111111111 Transf a FINTUAL ADMINISTRADORA G");
    const back = deposit(w, OUT, "2024-05-12", "ABONO TRANSFERENCIA ELECTRONICA");
    expect(mayUnexplained()).toBe(before - OUT);
    confirmCapitalReturn(wire, [back]);
    expect(mayUnexplained()).toBe(before);
  }));

  it("explains both months when it came back in the next one", world((w) => {
    const residuals = () => {
      clearAggregationCache();
      const by = new Map(unexplainedFlowsByMonth().map((m) => [m.month, Math.round(m.residual)]));
      return ["2024-05", "2024-06"].flatMap((m) => by.get(m) ?? []);
    };
    // The overview states no figure for the first month of a ledger that goes on.
    for (const day of ["2024-03-10", "2024-06-10"]) deposit(w, 1_000, day);
    const [may, june] = residuals() as [number, number];
    const wire = deposit(w, -OUT, "2024-05-30", "0111111111 Transf a FINTUAL ADMINISTRADORA G");
    const back = deposit(w, OUT, "2024-06-03", "ABONO TRANSFERENCIA ELECTRONICA");
    expect(residuals()).toEqual([may - OUT, june]);
    confirmCapitalReturn(wire, [back]);
    expect(residuals()).toEqual([may, june]);
  }));
});

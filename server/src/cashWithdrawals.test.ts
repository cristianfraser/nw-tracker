/** Withdrawals a person says were taken in cash. Synthetic accounts and amounts, each case rolled back. */
import { describe, expect, it } from "vitest";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { confirmCapitalReturn, confirmCashWithdrawal, removeCashDeposit, undoCapitalReturn } from "./capitalReturnAnswers.js";
import { db } from "./db.js";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";
import { markCheckingExpenseRefund } from "./checkingExpenseRefunds.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { loadRentCreditsForYear, upsertCheckingIncomeMovementOverride } from "./flowsCheckingIncomeOverrides.js";
import { accountFlowRows } from "./flowsApi.js";
import { buildFlowsExpensesPayload, expenseLineDraftForPieces } from "./flowsExpenses.js";
import { cashDepositSearch, classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { unexplainedFlowsByMonth } from "./flowsUnexplained.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { convertFlow } from "./rates.js";
import { insertSavingsRow, setSavingsRowKind } from "./savingsRows.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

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
  const id = insertMovement({ accountId: w.bank, amount, currency: "clp", occurredOn: day, note: `import:cartola|${day.slice(0, 7)}|Principal|${text}|on:${day}|amt:${amount}|idx:${++seq}`, evidence: APP_EVIDENCE });
  stateListingFactsOfFixtures();
  return id;
}
const row = (id: number) => classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === id)!;
/** What searching further lists of the account of the case: the test person has deposits too. */
const searched = (w: World, id: number) => cashDepositSearch(id, "clp")!.credits.filter((c) => c.account_id === w.bank).map((c) => c.movement_id);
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
    // Of its very pesos: an offer inside its days, a choice only further away.
    const [same, sameLate] = [deposit(w, OUT, "2024-06-28"), deposit(w, OUT, "2024-07-06")];
    expect(row(out)).toMatchObject({ offers: [[{ movement_id: same }]], cash_spent: null, confirmed: [] });
    expect(row(out).cash_credits?.map((c) => c.movement_id)).toEqual([smaller]);
    expect(spent(out)).toEqual([]);
    expect(searched(w, out)).toEqual([smaller, late, sameLate]);
    for (const id of [wire, same]) refusal(() => confirmCashWithdrawal(out, id));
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
    expect(row(out)).toMatchObject({ status: "taken_in_cash", cash_credits: [], cash_spent: { amount_clp: 30_000 } });
    expect(row(out).confirmed.map((c) => c.movement_id)).toEqual([inn]);
    expect(mayUnexplained()).toBe(before);

    const slug = String(db.prepare(`SELECT slug FROM cc_expense_categories WHERE slug NOT IN ('unclassified', 'deposits', 'checking_internal_transfer') ORDER BY id LIMIT 1`).pluck().get());
    assignFlowExpenseLineCategory({ source: "checking", lineId: out, categorySlug: slug, unique: false });
    clearAggregationCache();
    expect(spent(out)).toEqual([["2024-05-31", 30_000, slug]]);
    expect(db.prepare(`SELECT set_by FROM flow_categories WHERE flow_id = ?`).pluck().all(movementFlowId(out))).toEqual(["person"]);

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

  it("may be a larger deposit a person keeps out of income: what was added is income again, for the person to classify", world((w) => {
    const before = mayUnexplained();
    const out = withdrawal(w);
    const kept = deposit(w, 100_000);
    upsertCheckingIncomeMovementOverride(kept, { excluded: true });
    clearAggregationCache();
    const excluded = () => buildFlowsCheckingIncomePayload().excluded_lines.filter((l) => l.movement_id === kept).map((l) => l.amount_clp);
    expect([row(out).cash_credits?.map((c) => c.movement_id), searched(w, out)]).toEqual([[kept], [kept]]);
    expect([income(kept), excluded()]).toEqual([[], [100_000]]);
    const override = db.prepare(`SELECT * FROM flow_income_overrides WHERE flow_id = ?`);
    const stored = override.get(movementFlowId(kept));
    confirmCashWithdrawal(out, kept);
    clearAggregationCache();
    expect([income(kept), filtered(kept), excluded(), spent(out)]).toEqual([[10_000], [OUT], [], []]);
    expect(mayUnexplained()).toBe(before);
    refusal(() => upsertCheckingIncomeMovementOverride(kept, { excluded: true }));
    refusal(() => upsertCheckingIncomeMovementOverride(kept, { force_include: true }));
    undoCapitalReturn(out);
    clearAggregationCache();
    expect(override.get(movementFlowId(kept))).toEqual(stored);
    expect([income(kept), filtered(kept), excluded()]).toEqual([[], [], [100_000]]);
    confirmCashWithdrawal(out, kept);
    upsertCheckingIncomeMovementOverride(kept, { income_kind: "other" });
    clearAggregationCache();
    expect([income(kept), buildFlowsCheckingIncomePayload().income_kind_by_movement_id[kept]]).toEqual([[10_000], "other"]);
  }));

  it("may be a smaller deposit a person keeps out of income: the rest of the withdrawal is spent", world((w) => {
    const out = withdrawal(w);
    const smaller = deposit(w, 60_000);
    upsertCheckingIncomeMovementOverride(smaller, { excluded: true });
    clearAggregationCache();
    confirmCashWithdrawal(out, smaller);
    clearAggregationCache();
    expect([income(smaller), spent(out)]).toEqual([[], [["2024-05-31", 30_000, "unclassified"]]]);
  }));

  it("counts a deposit's pesos once when what was said of its extra outlives the extra", world((w) => {
    const before = mayUnexplained();
    const out = withdrawal(w);
    const [a, b] = [deposit(w, 50_000), deposit(w, 60_000)];
    for (const say of [() => upsertCheckingIncomeMovementOverride(b, { income_kind: "other" }), () => markCheckingExpenseRefund(b)]) {
      clearAggregationCache();
      confirmCashWithdrawal(out, a);
      clearAggregationCache();
      confirmCashWithdrawal(out, b);
      say();
      expect(mayUnexplained()).toBe(before);
      // Now all of `b` is the withdrawal's: it has no extra left to be income or a refund.
      removeCashDeposit(out, a);
      clearAggregationCache();
      expect([income(b), filtered(b), expense(b), spent(out)]).toEqual([[], [60_000], [], [["2024-05-31", 30_000, "unclassified"]]]);
      expect(mayUnexplained()).toBe(before);
      refusal(() => upsertCheckingIncomeMovementOverride(b, { income_kind: "other" }));
      refusal(() => markCheckingExpenseRefund(b));
      undoCapitalReturn(out);
      db.prepare(`DELETE FROM flow_income_overrides WHERE flow_id = ?`).run(movementFlowId(b));
    }
  }));

  it("is rent only for what a withdrawal does not explain of it", world((w) => {
    db.prepare(`INSERT INTO expense_groups (slug, label) VALUES ('real_estate', 'Vitest') ON CONFLICT DO NOTHING`).run();
    const group = db.prepare(`SELECT id FROM expense_groups WHERE slug = 'real_estate'`).pluck().get();
    db.prepare(`INSERT INTO expense_accounts (group_id, slug, label) VALUES (?, 'vitest-cash-place', 'Vitest cash place')`).run(group);
    const out = withdrawal(w);
    const [kept, excluded] = [deposit(w, 100_000), deposit(w, 50_000)];
    const rent = (id: number) => loadRentCreditsForYear(2024).filter((c) => c.movementId === id).map((c) => c.amountClp);
    clearAggregationCache();
    confirmCashWithdrawal(out, kept);
    for (const id of [kept, excluded]) upsertCheckingIncomeMovementOverride(id, { income_kind: "rent", rent_place_slug: "vitest-cash-place" });
    upsertCheckingIncomeMovementOverride(excluded, { excluded: true });
    expect([rent(kept), rent(excluded)]).toEqual([[10_000], []]);
    undoCapitalReturn(out);
    expect(rent(kept)).toEqual([100_000]);
  }));

  it("shares the same pesos whatever the order its deposits were added in, also between equal ones", world((w) => {
    const out = withdrawal(w);
    const ids = [deposit(w, 20_000), deposit(w, 40_000, "2024-05-16"), deposit(w, 40_000, "2024-05-17")] as [number, number, number];
    const links = () => db.prepare(`SELECT counterpart_flow_id, account_id, payment_clp FROM flow_links WHERE flow_id = ? ORDER BY counterpart_flow_id`).all(movementFlowId(out));
    const answers = [[0, 1, 2], [2, 0, 1], [1, 2, 0]].map((order) => {
      for (const i of order) {
        clearAggregationCache();
        confirmCashWithdrawal(out, ids[i]!);
      }
      clearAggregationCache();
      const answer = [links(), row(out).confirmed.map((c) => c.movement_id), ids.map(income)];
      undoCapitalReturn(out);
      return answer;
    });
    expect(answers[0]).toEqual([expect.arrayContaining([expect.objectContaining({ payment_clp: 30_000 })]), ids, [[], [], [10_000]]]);
    expect([answers[1], answers[2]]).toEqual([answers[0], answers[0]]);
  }));

  it("searches no deposit that is explained already", world((w) => {
    const out = withdrawal(w);
    const free = deposit(w, 40_000, "2024-08-10");
    const [forced, refused, paid, paired] = [deposit(w, 41_000), deposit(w, 42_000), deposit(w, 43_000), deposit(w, OUT + 1_000, "2024-08-12")] as [number, number, number, number];
    upsertCheckingIncomeMovementOverride(forced, { force_include: true });
    db.prepare(`INSERT INTO movement_mirror_pair_rejections (out_movement_id, in_movement_id) VALUES (?, ?)`).run(out, refused);
    db.prepare(
      `INSERT INTO payroll_work_earnings (period_month, employer_name, earning_type, liquido_minor, source_pdf, movement_id, link_source)
       VALUES ('2024-05', 'VITEST EFECTIVO SPA', 'salary', 43000, 'vitest-cash-withdrawal.pdf', ?, 'manual')`
    ).run(paid);
    // Another withdrawal's by its very pesos, which nobody had to say.
    insertSavingsRow({ accountId: w.savings, amount: -(OUT + 1_000), currency: "clp", occurredOn: "2024-08-31", note: "vitest cash withdrawal" }, "withdrawal");
    // One side of a transfer is a row of two accounts, no deposit.
    const transfer = insertMovement({ fromAccountId: w.savings, toAccountId: w.bank, amount: 44_000, currency: "clp", occurredOn: "2024-05-20", evidence: APP_EVIDENCE });
    clearAggregationCache();
    expect(searched(w, out)).toEqual([free]);
    for (const id of [forced, refused, paid, paired, transfer]) refusal(() => confirmCashWithdrawal(out, id));
  }));

  it("lists the search in the unit asked for, each deposit at its own day's rate", world((w) => {
    const out = withdrawal(w, "2025-05-31");
    const ids = [deposit(w, 40_000, "2025-05-15"), deposit(w, 40_000, "2025-11-15")];
    clearAggregationCache();
    const found = cashDepositSearch(out, "usd")!;
    expect(found.unit).toBe("usd");
    const amounts = ids.map((id) => found.credits.find((c) => c.movement_id === id)!.amount);
    for (const [i, day] of ["2025-05-15", "2025-11-15"].entries()) expect(amounts[i]).toBeCloseTo(convertFlow(40_000, "clp", "usd", day), 4);
    expect(amounts[0]).not.toBe(amounts[1]);
  }));

  it("may be a deposit found by searching further: the month before to twelve after, none explained already", world((w) => {
    const out = withdrawal(w);
    const [tooEarly, first, last, tooLate] = ["2024-03-31", "2024-04-01", "2025-05-31", "2025-06-01"].map((d) => deposit(w, 40_000, d)) as [number, number, number, number];
    const [refund, wages, own] = [deposit(w, 41_000), deposit(w, 42_000), deposit(w, 43_000)];
    db.prepare(`INSERT INTO flow_refunds (flow_id, category_id) SELECT ?, id FROM cc_expense_categories WHERE slug = 'unclassified'`).run(movementFlowId(refund));
    upsertCheckingIncomeMovementOverride(wages, { income_kind: "other" });
    const elsewhere = withdrawal(w);
    clearAggregationCache();
    confirmCashWithdrawal(elsewhere, own);
    clearAggregationCache();
    expect(row(out).cash_credits).toEqual([]);
    expect(cashDepositSearch(out, "clp")).toMatchObject({ unit: "clp", from: "2024-04-01", to: "2025-05-31" });
    expect(searched(w, out)).toEqual([first, last]);
    for (const id of [tooEarly, tooLate, refund, wages, own]) refusal(() => confirmCashWithdrawal(out, id));
    expect(confirmCashWithdrawal(out, last)).toEqual({ shared_clp: 40_000 });
    expect(cashDepositSearch(first, "clp")).toBeNull();
  }));

  it("adds a deposit to an answer, and takes one of several off: the category stays, and what is left is spent", world((w) => {
    const before = mayUnexplained();
    const out = withdrawal(w);
    const [a, b, c] = [deposit(w, 20_000), deposit(w, 50_000), deposit(w, 60_000)];
    clearAggregationCache();
    confirmCashWithdrawal(out, a);
    const slug = String(db.prepare(`SELECT slug FROM cc_expense_categories WHERE slug NOT IN ('unclassified', 'deposits', 'checking_internal_transfer') ORDER BY id LIMIT 1`).pluck().get());
    assignFlowExpenseLineCategory({ source: "checking", lineId: out, categorySlug: slug, unique: false });
    clearAggregationCache();
    expect(row(out)).toMatchObject({ taken_in_cash: true, cash_credits: [{ movement_id: b }, { movement_id: c }] });
    refusal(() => removeCashDeposit(out, a));
    refusal(() => confirmCashWithdrawal(out, null));
    expect(confirmCashWithdrawal(out, b)).toEqual({ shared_clp: 70_000 });
    clearAggregationCache();
    expect(spent(out)).toEqual([["2024-05-31", 20_000, slug]]);
    expect(confirmCashWithdrawal(out, c)).toEqual({ shared_clp: OUT });
    clearAggregationCache();
    // 40.000 more than the withdrawal: the largest deposit has it.
    expect([a, b, c].map((id) => [income(id), filtered(id)])).toEqual([[[], [20_000]], [[], [50_000]], [[40_000], [20_000]]]);
    expect([spent(out), row(out).cash_credits]).toEqual([[], null]);
    expect(mayUnexplained()).toBe(before);
    refusal(() => confirmCashWithdrawal(out, deposit(w, 1_000)));
    expect(removeCashDeposit(out, c)).toEqual({ shared_clp: 70_000 });
    expect(removeCashDeposit(out, b)).toEqual({ shared_clp: 20_000 });
    clearAggregationCache();
    expect(spent(out)).toEqual([["2024-05-31", 70_000, slug]]);
    expect([income(b), income(c)]).toEqual([[50_000], [60_000]]);
  }));

  it("takes no deposit that leaves less than the parts its expense is divided in", world((w) => {
    const out = withdrawal(w);
    const [a, b] = [deposit(w, 20_000), deposit(w, 50_000)];
    confirmCashWithdrawal(out, a);
    db.prepare(`INSERT INTO flow_parts (flow_id, seq, category_id, amount_minor) SELECT ?, 1, MIN(id), 30000 FROM cc_expense_categories`).run(movementFlowId(out));
    clearAggregationCache();
    refusal(() => confirmCashWithdrawal(out, b));
    clearAggregationCache();
    expect(row(out).confirmed.map((c) => c.movement_id)).toEqual([a]);
    expect(expense(out).map((l) => l.amount.value).sort()).toEqual([30_000, 40_000]);
  }));

  it("names the other account beside both rows", world((w) => {
    const out = withdrawal(w);
    const inn = deposit(w, 60_000);
    const other = (account: number, id: number) => accountFlowRows(account)!.find((r) => r.id === id)!.linked_account_name;
    expect([other(w.savings, out), other(w.bank, inn)]).toEqual([null, null]);
    confirmCashWithdrawal(out, inn);
    const nameOf = db.prepare(`SELECT name FROM accounts WHERE id = ?`).pluck();
    expect([other(w.savings, out), other(w.bank, inn)]).toEqual([nameOf.get(w.bank), nameOf.get(w.savings)]);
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

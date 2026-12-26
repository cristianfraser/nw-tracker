/** Why the deposits reconciliation lists a row as it does. Synthetic accounts in 1811, each case in a rolled-back transaction. */
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { loadNetWorthCapitalReturnLedgerOutflows } from "./checkingCartolaLoaders.js";
import { finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingMovement } from "./checkingCartolaParse.js";
import { db } from "./db.js";
import "./expenseAssignmentWrites.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { rolledBack } from "./ingestReceiver.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { convertMirrorPairs } from "./movementMirrorConvert.js";
import { insertMovement } from "./movementWrites.js";
import { promoteBankCreditToTransfer } from "./fintualWithdrawalPairing.js";

const AMOUNT = 87_654;
let seq = 0;
function account(groupSlug: string): number {
  const key = `import:panel|vitest-reconciliation-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(groupSlug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-reconciliation-${seq}`, key, key).lastInsertRowid);
}
type World = { corriente: number; vista: number; fund: number; otherFund: number };
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      fn({
        corriente: account("cash_eqs__cuenta_corriente"),
        vista: account("cash_eqs__cuenta_vista"),
        fund: account("brokerage_mutual_funds__fintual_risky_norris"),
        otherFund: account("cash_eqs__fondo_reserva"),
      });
    });
  } finally {
    clearAggregationCache();
  }
};
const line = (day: string, amount: number, description = "Transf. Internet a otro Bancos"): ParsedCheckingMovement => ({
  occurred_on: day, amount_clp: amount, branch: "Agustinas", description, document_no: "",
});
/** Consecutive monthly cartolas of the account, their balances running on; a month left out is a gap of `lost` pesos. */
function cartolas(accountId: number, months: Record<string, ParsedCheckingMovement[]>, lost = 0): void {
  const logs: Parameters<typeof finishCartolaImportRun>[2] = [];
  let balance = 900_000;
  let previous: string | null = null;
  const documents: Parameters<typeof importCartolaList>[1] = [];
  for (const [month, movements] of Object.entries(months)) {
    const [y, m] = month.split("-").map(Number) as [number, number];
    if (previous != null && previous !== new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7)) balance -= lost;
    previous = month;
    const closes = balance + movements.reduce((s, x) => s + x.amount_clp, 0);
    const cartola = {
      source_file: `${month} cartola ${accountId}.xlsx`, period_month: month, period_from: `${month}-01`, period_to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10),
      saldo_inicial_clp: balance, saldo_final_clp: closes, movements, skipped: [], notes: [],
    };
    balance = closes;
    documents.push({ cartola, label: cartola.source_file });
  }
  importCartolaList(accountId, documents, {}, logs);
  finishCartolaImportRun(accountId, {}, logs);
  expect(logs.flatMap((l) => l.problems ?? [])).toEqual([]);
}
const single = (accountId: number, day: string, amount: number, o: { units?: number; kind?: string } = {}) =>
  insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: "vitest reconciliation", unitsDelta: o.units ?? null, flowKind: o.kind ?? null });
const transfer = (from: number, to: number, day: string, o: { currency?: string; amount?: number; kind?: string; units?: number } = {}) =>
  insertMovement({ fromAccountId: from, toAccountId: to, amount: o.amount ?? AMOUNT, currency: o.currency ?? "clp", occurredOn: day, note: "vitest reconciliation", flowKind: o.kind ?? null, unitsDelta: o.units ?? null });
const deposits = (accountId: number) => classifyDepositsReconciliation().rows.filter((r) => r.account_id === accountId).map((r) => r.status);
const redemptions = (accountId: number) => classifyDepositsReconciliation().redemptions.filter((r) => r.account_id === accountId).map((r) => r.status);
const lineOf = (accountId: number) => db.prepare(`SELECT id FROM movements WHERE account_id = ? AND ABS(amount_minor) = ?`).pluck().get(accountId, AMOUNT) as number;

describe("a peso wallet filed under Checking accounts", () => {
  /** A checking account by its place in the tree: its kind (`clp`) is a broker's peso cash too. */
  const wallet = (): number => {
    const leaf = "cash_eqs__checking_accounts__vitest_reconciliation__clp";
    const parent = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__checking_accounts'`).pluck().get();
    db.prepare(`INSERT INTO asset_groups (parent_id, slug, label, sort_order) VALUES (?, ?, 'Vitest wallet', 99)`).run(parent, leaf);
    const id = account(leaf);
    expect(listMovementBalanceCashAccountIds()).toContain(id);
    return id;
  };
  const listed = (id: number, day: string, amount: number, description: string) =>
    insertMovement({ accountId: id, amount, currency: "clp", occurredOn: day, note: `import:mach-mail|${day} 10:00|${description}` });

  it("lists none of its spending as a redemption, while a fund's stays", world((w) => {
    const id = wallet();
    listed(id, "1811-02-12", -AMOUNT, "Compra en COMERCIO INVENTADO");
    single(id, "1811-02-13", -AMOUNT);
    transfer(id, w.vista, "1811-02-14");
    single(w.fund, "1811-02-12", -AMOUNT, { units: -3.5 });
    expect(redemptions(id)).toEqual([]);
    expect(redemptions(w.fund)).toHaveLength(1);
  }));

  it("does not explain a fund's deposit as an internal transfer", world((w) => {
    const id = wallet();
    single(id, "1811-02-12", -AMOUNT);
    single(w.fund, "1811-02-12", AMOUNT, { kind: "deposit", units: 3.5 });
    expect(deposits(w.fund)).not.toContain("resolved_internal_transfer");
  }));

  it("stays in what the income filter reads, which the page's list does not touch", world((w) => {
    const id = wallet();
    cartolas(w.corriente, { "1811-02": [line("1811-02-13", AMOUNT, "0111111111 Transf.")] });
    const credit = lineOf(w.corriente);
    const reasonOf = () => buildFlowsCheckingIncomePayload().filtered_lines.find((l) => l.movement_id === credit)?.filter_reason ?? null;
    expect(reasonOf()).toBeNull();
    const spent = listed(id, "1811-02-12", -AMOUNT, "Compra en COMERCIO INVENTADO");
    expect(loadNetWorthCapitalReturnLedgerOutflows().filter((o) => o.account_id === id).map((o) => o.movement_id)).toEqual([spent]);
    // What the filter does with a wallet's spending is the filter's to change: this holds the page to changing nothing in it.
    expect(reasonOf()).toBe("net_worth_capital_return");
    expect(redemptions(id)).toEqual([]);
  }));
});

describe("a transfer out of an investment", () => {
  it("is linked once it is the bank's own credit, however the credit became the transfer", () => {
    world((w) => {
      cartolas(w.corriente, { "1811-02": [line("1811-02-12", AMOUNT, "Transf. FONDO")] });
      promoteBankCreditToTransfer(lineOf(w.corriente), w.fund, w.corriente, "vitest reconciliation", "3.5", "1811-02-10");
      expect(redemptions(w.fund)).toEqual(["linked"]);
    })();
    world((w) => {
      cartolas(w.corriente, { "1811-02": [line("1811-02-12", AMOUNT, "Transf. FONDO")] });
      const out = single(w.fund, "1811-02-11", -AMOUNT, { units: -3.5 });
      convertMirrorPairs([{ out_movement_id: out, in_movement_id: lineOf(w.corriente) }]);
      expect(redemptions(w.fund)).toEqual(["linked"]);
    })();
  });

  it("into checking is not linked when the bank's cartola does not hold it, and says a statement is missing when there is none", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-03", -500)] });
    const typed = transfer(w.fund, w.corriente, "1811-02-12");
    expect(redemptions(w.fund)).toEqual(["unlinked_checking_present"]);
    db.prepare(`UPDATE movements SET occurred_on = '1811-05-12' WHERE id = ?`).run(typed);
    expect(redemptions(w.fund)).toEqual(["unlinked_no_checking_source"]);
  }));

  it("is not linked when the credit it took the place of was typed by hand", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-03", -500)] });
    const credit = single(w.corriente, "1811-02-12", AMOUNT);
    convertMirrorPairs([{ out_movement_id: single(w.fund, "1811-02-11", -AMOUNT, { units: -3.5 }), in_movement_id: credit }]);
    expect(redemptions(w.fund)).toEqual(["unlinked_checking_present"]);
  }));

  it("is not linked by a cartola that adds up only because another typed row cancels it", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-03", -500)] });
    transfer(w.fund, w.corriente, "1811-02-12");
    transfer(w.corriente, w.otherFund, "1811-02-20");
    expect(redemptions(w.fund)).toEqual(["unlinked_checking_present"]);
  }));

  it("stays linked beside a payment of the same pesos that the cartola lists", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-12", AMOUNT, "Transf. FONDO"), line("1811-02-20", -AMOUNT)] });
    promoteBankCreditToTransfer(lineOf(w.corriente), w.fund, w.corriente, "vitest reconciliation", "3.5", "1811-02-10");
    expect(redemptions(w.fund)).toEqual(["linked"]);
  }));

  it("to another investment is internal, and so are a broker's dollars spent on a stock and paid back by it", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-03", -500)] });
    transfer(w.fund, w.otherFund, "1811-02-12");
    expect(redemptions(w.fund)).toEqual(["resolved_internal_transfer"]);
    const wallet = account("cash_eqs__cash_savings__broker_usd__usd");
    db.prepare(`UPDATE accounts SET cash_currency = 'usd' WHERE id = ?`).run(wallet);
    const stock = account("brokerage_acciones__vea");
    db.prepare(`UPDATE accounts SET equity_ticker = 'OILK' WHERE id = ?`).run(stock);
    const usd = { currency: "usd", units: 2 };
    transfer(w.fund, wallet, "2097-02-10");
    transfer(wallet, stock, "2097-02-12", { ...usd, amount: 50, kind: "stock_buy" });
    transfer(stock, wallet, "2097-02-14", { ...usd, amount: 20, kind: "stock_sell", units: 1 });
    expect([...redemptions(wallet), ...redemptions(stock)].length).toBeGreaterThan(0);
    expect(new Set([...redemptions(wallet), ...redemptions(stock)])).toEqual(new Set(["resolved_internal_transfer"]));
  }));
});

describe("a deposit with no bank line", () => {
  it("is for a person while a line fits it, and says the statements hold none when nothing does", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-10", -AMOUNT), line("1811-02-11", -AMOUNT)] });
    single(w.fund, "1811-02-12", AMOUNT, { units: 3.5 });
    single(w.otherFund, "1811-02-12", AMOUNT + 1, { units: 3.5 });
    expect(deposits(w.fund)).toEqual(["unlinked_for_person"]);
    expect(deposits(w.otherFund)).toEqual(["unlinked_checking_present"]);
  }));

  it("says a statement is missing when the cuenta vista has a gap on its days, though the cuenta corriente has the month", world((w) => {
    cartolas(w.corriente, { "1811-02": [line("1811-02-03", -500)], "1811-03": [line("1811-03-03", -500)], "1811-04": [line("1811-04-03", -500)] });
    cartolas(w.vista, { "1811-02": [line("1811-02-03", -500)], "1811-04": [line("1811-04-20", -500)] }, 1_000);
    for (const day of ["1811-02-20", "1811-03-12", "1811-04-15"]) single(w.fund, day, AMOUNT, { units: 3.5 });
    const byDay = classifyDepositsReconciliation().rows.filter((r) => r.account_id === w.fund).map((r) => [r.occurred_on, r.status]);
    expect(byDay).toEqual([
      ["1811-04-15", "unlinked_checking_present"],
      ["1811-03-12", "unlinked_no_checking_source"],
      ["1811-02-20", "unlinked_checking_present"],
    ]);
  }));

  it("is not one when it is what the account held before its first document", world((w) => {
    single(w.otherFund, "1811-02-12", AMOUNT, { kind: "opening_balance" });
    expect(deposits(w.otherFund)).toEqual([]);
  }));
});

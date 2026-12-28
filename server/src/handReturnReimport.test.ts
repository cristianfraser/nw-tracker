/**
 * What a later bank document does to a person's answer that a credit is a withdrawal's money: the answer follows the money
 * to the row that stands for it, or is taken back whole and asked again. Synthetic accounts and amounts, each case rolled back.
 */
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { openAppMessageKeys, resolveAppMessagesByHand } from "./appMessages.js";
import { confirmCapitalReturn, confirmCashWithdrawal, undoCapitalReturn } from "./capitalReturnAnswers.js";
import { deleteCheckingCartolaMonthImport, importCheckingCartola } from "./checkingCartolaImport.js";
import type { ParsedCheckingCartola } from "./checkingCartolaParse.js";
import { foldListedRowIntoConfirmed } from "./checkingCartolaRestate.js";
import "./checkingRestatementCarry.js";
import { checkingMovementKey, checkingSpendingMovementKeys } from "./checkingSpendingMovements.js";
import { supersedeImportedCheckingRowsForTransfer } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync } from "./expenseLinkSync.js";
import { matchRetiroCredits } from "./fintualWithdrawalPairing.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { buildFlowsExpensesPayload } from "./flowsExpenses.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { rolledBack } from "./ingestReceiver.js";
import { runIngestTask } from "./ingestTasks.js";
import { dailyListingFacts } from "./movementListingFacts.js";
import { deleteMovements, insertBankPesoMovement, insertMovement, movementWrite } from "./movementWrites.js";
import { partialMovementNote } from "./partialBankMovement.js";
import { insertSavingsRow } from "./savingsRows.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const OUT = 90_000;
const DEPOSIT = 60_000;
const DAY = "2024-05-15";
const TEXT = "Deposito En Efectivo";
let seq = 0;
type World = { bank: number; savings: number };
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      const account = (slug: string) => {
        const key = `import:panel|vitest-return-reimport-${++seq}`;
        const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(slug);
        return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-return-reimport-${seq}`, key, key).lastInsertRowid);
      };
      fn({ bank: account("cash_eqs__cuenta_corriente"), savings: account("cash_eqs__cuenta_ahorro_vivienda") });
    });
  } finally {
    clearAggregationCache();
  }
};
const withdrawal = (w: World, day = "2024-05-31") => insertSavingsRow({ accountId: w.savings, amount: -OUT, currency: "clp", occurredOn: day, note: "vitest return reimport" }, "withdrawal");
function daily(w: World, amount: number, day = DAY, description = TEXT): number {
  const listed = { occurred_on: day, amount_clp: amount, description, document_no: "" };
  return insertBankPesoMovement({ accountId: w.bank, amount, occurredOn: day, note: partialMovementNote(listed), flowKind: null, listed: dailyListingFacts(listed) });
}
const cartola = (lines: [day: string, amount: number, description: string][], file = "vitest-return-reimport.xlsx"): ParsedCheckingCartola => ({
  source_file: file,
  period_month: "2024-05",
  period_from: "2024-05-01",
  period_to: "2024-05-31",
  saldo_inicial_clp: 1_000_000,
  saldo_final_clp: 1_000_000 + lines.reduce((s, l) => s + l[1], 0),
  movements: lines.map(([occurred_on, amount_clp, description]) => ({ occurred_on, amount_clp, description, branch: "Principal", document_no: "" })),
  skipped: [],
  notes: [],
});
/** What the figures say of the withdrawal and of the credits of the bank account. */
function figures(w: World, out: number) {
  clearAggregationCache();
  return {
    spent: buildFlowsExpensesPayload("clp").lines.filter((l) => l.source === "checking" && l.statement_line_id === out).reduce((s, l) => s + l.amount.value, 0),
    income: buildFlowsCheckingIncomePayload().lines.filter((l) => l.account_id === w.bank).reduce((s, l) => s + l.amount_clp, 0),
    status: classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === out)?.status,
  };
}
const ANSWERED = { spent: OUT - DEPOSIT, income: 0, status: "taken_in_cash" };
const asked = (income: number) => ({ spent: 0, income, status: expect.stringMatching(/^unlinked_(checking_present|no_checking_source)$/) });
const linked = (out: number) => handReturnLinks().filter((l) => l.withdrawal_movement_id === out).map((l) => l.credit_movement_id);
const cashAnswers = (out: number) => db.prepare(`SELECT COUNT(*) FROM flow_cash_withdrawals WHERE flow_id = ?`).pluck().get(movementFlowId(out));

describe("a cash deposit a person linked, and the documents that list it later", () => {
  it("keeps the answer when the cartola takes the daily row, and when the month is imported again", world((w) => {
    const out = withdrawal(w);
    confirmCashWithdrawal(out, daily(w, DEPOSIT));
    expect(figures(w, out)).toEqual(ANSWERED);
    importCheckingCartola(w.bank, cartola([[DAY, DEPOSIT, TEXT]]));
    expect(figures(w, out)).toEqual(ANSWERED);
    importCheckingCartola(w.bank, cartola([[DAY, DEPOSIT, "Deposito Efectivo Caja"]], "vitest-return-reimport-2.xlsx"), db, { replaceMonth: true });
    expect(linked(out)).toHaveLength(1);
    expect(figures(w, out)).toEqual(ANSWERED);
  }));

  it("refuses a cartola that no longer lists the deposit, as for anything a person filed", world((w) => {
    const out = withdrawal(w);
    importCheckingCartola(w.bank, cartola([[DAY, DEPOSIT, TEXT]]));
    const inn = Number(db.prepare(`SELECT id FROM movements WHERE account_id = ?`).pluck().get(w.bank));
    clearAggregationCache();
    confirmCashWithdrawal(out, inn);
    expect(() => importCheckingCartola(w.bank, cartola([["2024-05-20", 1_000, TEXT]], "vitest-return-reimport-2.xlsx"), db, { replaceMonth: true })).toThrow(/filed/);
    expect(linked(out)).toEqual([inn]);
  }));

  it("is asked again, whole, once its row is deleted: nothing stays spent that is income too", world((w) => {
    const out = withdrawal(w);
    importCheckingCartola(w.bank, cartola([[DAY, DEPOSIT, TEXT]]));
    const inn = Number(db.prepare(`SELECT id FROM movements WHERE account_id = ?`).pluck().get(w.bank));
    clearAggregationCache();
    confirmCashWithdrawal(out, inn);
    db.prepare(`INSERT INTO flow_parts (flow_id, seq, category_id, amount_minor) SELECT ?, 1, MIN(id), 10000 FROM cc_expense_categories`).run(movementFlowId(out));
    deleteCheckingCartolaMonthImport(w.bank, "2024-05");
    expect(figures(w, out)).toEqual(asked(0));
    importCheckingCartola(w.bank, cartola([[DAY, DEPOSIT, TEXT]]));
    expect(figures(w, out)).toEqual(asked(DEPOSIT));
    expect([cashAnswers(out), db.prepare(`SELECT COUNT(*) FROM flow_parts WHERE flow_id = ?`).pluck().get(movementFlowId(out))]).toEqual([0, 0]);
  }));

  it("follows a daily row into the row kept for its money, also when their flows cannot be one", world((w) => {
    for (const refused of [false, true]) {
      const out = withdrawal(w);
      const inn = daily(w, DEPOSIT);
      confirmCashWithdrawal(out, inn);
      const kept = insertMovement({ accountId: w.bank, amount: DEPOSIT, currency: "clp", occurredOn: DAY, note: "vitest mail row", evidence: APP_EVIDENCE });
      if (refused) for (const id of [inn, kept]) db.prepare(`INSERT INTO flow_refunds (flow_id, category_id) SELECT ?, MIN(id) FROM cc_expense_categories`).run(movementFlowId(id));
      expect(foldListedRowIntoConfirmed(inn, kept, w.bank).status).toBe(refused ? "refused" : "folded");
      deleteMovements([inn]);
      expect(linked(out)).toEqual([kept]);
      expect(cashAnswers(out)).toBe(1);
      deleteMovements([kept, out]);
      clearAggregationCache();
    }
  }));

  it("is asked again once a transfer from elsewhere is the deposit's money", world((w) => {
    const out = withdrawal(w);
    const inn = daily(w, DEPOSIT);
    confirmCashWithdrawal(out, inn);
    const transfer = insertMovement({ fromAccountId: w.savings, toAccountId: w.bank, amount: DEPOSIT, currency: "clp", occurredOn: DAY, evidence: APP_EVIDENCE });
    expect(supersedeImportedCheckingRowsForTransfer(transfer, w.savings, w.bank, DEPOSIT, DAY).removed_ids).toEqual([inn]);
    expect([linked(out), cashAnswers(out)]).toEqual([[], 0]);
    expect(figures(w, out)).toEqual(asked(0));
  }));
});

describe("an answer the app takes back", () => {
  const open = (out: number) => openAppMessageKeys("withdrawal-answer:").includes(`withdrawal-answer:${out}`);
  /** A write and the sync it ends with, which the test setup leaves out. */
  const written = (write: () => unknown) => {
    movementWrite(write);
    syncExpenseLinksNow();
  };
  const gone = (ids: number[]) => written(() => deleteMovements(ids));
  const nightly = (dry_run: boolean) => runIngestTask("ledger_integrity_check", { dry_run, recheck: false });
  const answered = (w: World) => {
    const out = withdrawal(w);
    const [a, b] = [daily(w, DEPOSIT), daily(w, 10_000)];
    confirmCashWithdrawal(out, a);
    clearAggregationCache();
    confirmCashWithdrawal(out, b);
    return { out, a, b };
  };

  it("goes with all its deposits, and says so once until the person answers again", world((w) => {
    const { out, a, b } = answered(w);
    expect(open(out)).toBe(false);
    gone([b]);
    expect([linked(out), cashAnswers(out), open(out)]).toEqual([[], 0, true]);
    clearAggregationCache();
    confirmCashWithdrawal(out, a);
    expect(open(out)).toBe(false);
    undoCapitalReturn(out);
    expect(open(out)).toBe(false);
  }));

  it("is told by the bank document's own import, which says it once; one that keeps the rows keeps the answer", world((w) => {
    const NUMBER = "0079990088";
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(w.bank, NUMBER);
    const statement = (text: string) => ({
      document: "vitest-return-reimport.xlsx",
      period_month: "2024-05",
      period_from: "2024-05-01",
      period_to: "2024-05-31",
      opening_balance: 1_000_000,
      closing_balance: 1_000_000 + DEPOSIT + 10_000,
      month_closing_balances: null,
      movements: [DEPOSIT, 10_000].map((amount) => ({ date: DAY, branch: "Principal", description: text, document_no: "", amount })),
      skipped_rows: [],
      notes: [],
    });
    const send = (text: string, force_reimport: boolean) => {
      const { files } = applyBankAccountStatements({ account: { issuer: "santander", product: "checking", number: NUMBER }, force_reimport, statements: [statement(text)], unreadable: [] });
      expect(files.map((f) => f.status)).toEqual(["imported"]);
      clearAggregationCache();
    };
    registerExpenseLinkSync(syncExpenseLinksNow);
    try {
      const { out, a, b } = answered(w);
      const shares = () => handReturnLinks().filter((l) => l.withdrawal_movement_id === out).map((l) => l.shared_clp).sort((x, y) => x - y);
      db.exec(`SAVEPOINT vitest_kept`);
      send(TEXT, false);
      send("Deposito Efectivo Caja", true);
      expect([shares(), open(out)]).toEqual([[10_000, DEPOSIT], false]);
      db.exec(`ROLLBACK TO vitest_kept`);
      db.exec(`RELEASE vitest_kept`);
      clearAggregationCache();
      // The document lists as one line what a transfer on file and the daily row both are.
      insertMovement({ fromAccountId: w.savings, toAccountId: w.bank, amount: 10_000, currency: "clp", occurredOn: DAY, evidence: APP_EVIDENCE });
      send(TEXT, false);
      expect(db.prepare(`SELECT id FROM movements WHERE id IN (?, ?)`).pluck().all(a, b)).toEqual([a]);
      expect([linked(out), cashAnswers(out), open(out)]).toEqual([[], 0, true]);
      const said = db.prepare(`SELECT COUNT(*) FROM app_messages WHERE condition_key = ?`).pluck();
      send(TEXT, true);
      expect(said.get(`withdrawal-answer:${out}`)).toBe(1);
      confirmCashWithdrawal(out, a);
      expect(open(out)).toBe(false);
    } finally {
      registerExpenseLinkSync(() => undefined);
    }
  }));

  it("stays closed once the person closes it, until another answer is lost", world((w) => {
    const { out, a, b } = answered(w);
    gone([b]);
    resolveAppMessagesByHand(`withdrawal-answer:${out}`);
    gone([daily(w, 5_000)]);
    nightly(false);
    expect(open(out)).toBe(false);
    clearAggregationCache();
    confirmCashWithdrawal(out, a);
    gone([a]);
    expect(open(out)).toBe(true);
    gone([out]);
    expect(open(out)).toBe(false);
  }));

  it("is told too of a credit that is no cash", world((w) => {
    const out = withdrawal(w);
    const inn = daily(w, OUT, DAY, "0777777777 Transf.");
    confirmCapitalReturn(out, [inn]);
    gone([inn]);
    expect([linked(out), open(out)]).toEqual([[], true]);
  }));

  it("is told by the nightly check when the write did not say it", world((w) => {
    const { out, b } = answered(w);
    // Something filed on the deposit keeps its flow, not its link.
    db.prepare(`INSERT INTO flow_refunds (flow_id, category_id) SELECT ?, MIN(id) FROM cc_expense_categories`).run(movementFlowId(b));
    deleteMovements([b]);
    expect([linked(out), cashAnswers(out), open(out)]).toEqual([[], 0, false]);
    nightly(true);
    expect(open(out)).toBe(false);
    nightly(false);
    expect(open(out)).toBe(true);
  }));

  it("waits on the row kept for the withdrawal's money", world((w) => {
    const TRANSFER = "0111111111 Transf a FINTUAL ADMINISTRADORA G";
    const wire = daily(w, -OUT, DAY, TRANSFER);
    const back = daily(w, OUT, "2024-05-17", "ABONO TRANSFERENCIA ELECTRONICA");
    clearAggregationCache();
    confirmCapitalReturn(wire, [back]);
    gone([back]);
    expect(open(wire)).toBe(true);
    const kept = insertMovement({ accountId: w.bank, amount: -OUT, currency: "clp", occurredOn: DAY, note: "vitest mail row", evidence: APP_EVIDENCE });
    written(() => {
      foldListedRowIntoConfirmed(wire, kept, w.bank);
      deleteMovements([wire]);
    });
    expect([open(wire), open(kept)]).toEqual([false, true]);
  }));
});

describe("a linked credit and the other readers", () => {
  it("is no retiro's of a later mail", world((w) => {
    const out = withdrawal(w);
    const inn = daily(w, DEPOSIT);
    const query = [{ account_id: w.bank, amount: DEPOSIT, paid_on: DAY, from: "vitest", message_id: "<vitest>" }];
    expect(matchRetiroCredits(query)).toMatchObject([{ id: inn, occurred_on: DAY }]);
    confirmCashWithdrawal(out, inn);
    expect(matchRetiroCredits(query)).toEqual([null]);
  }));

  it("takes a set of credits once each", world((w) => {
    const out = insertSavingsRow({ accountId: w.savings, amount: -2 * OUT, currency: "clp", occurredOn: "2024-05-31", note: "vitest return reimport" }, "withdrawal");
    const [a] = [daily(w, OUT, DAY, "0777777777 Transf."), daily(w, OUT, DAY, "0777777777 Transf. Dos")] as const;
    expect(() => confirmCapitalReturn(out, [a, a])).toThrow(expect.objectContaining({ status: 409 }));
  }));

  it("leaves a withdrawal partly deposited among the moves of wealth, and one all spent out of them", world((w) => {
    const isSpending = (id: number) => {
      clearAggregationCache();
      return checkingSpendingMovementKeys().has(checkingMovementKey(id, w.savings));
    };
    const [part, all] = [withdrawal(w), withdrawal(w)];
    confirmCashWithdrawal(part, daily(w, DEPOSIT));
    clearAggregationCache();
    confirmCashWithdrawal(all, null);
    expect([isSpending(part), isSpending(all)]).toEqual([false, true]);
  }));
});

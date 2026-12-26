import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CARD_PARSED_STATEMENT_COLUMNS, bankAccountMovementsKind, ddMmYyyyFromIso, mortgagePaymentReceiptKind, type MortgagePaymentReceiptPayload } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { receiveIngest } from "./ingestHandlers.js";
import { bankLines } from "./loanCuotaLinksPayload.js";
import { setLoanCuotaLink } from "./loanCuotaLinks.js";
import { detachLenderCredit } from "./loanLedgerRework.js";
import { recordLoanLenderCredit } from "./loanLenderCredits.js";
import { mortgageLenderWaitingConditionKey } from "./mortgageLenderConditions.js";
import { mortgageReceiptToConfirmConditionKey, mortgageReceiptWaitingConditionKey } from "./mortgageReceiptCharges.js";
import { createPropertyByHand } from "./realEstateSetup.js";
import { parsedStatements } from "./test/parsedStatementRecords.js";
import { createTempCardMaster } from "./test/tempCardMaster.js";

/** Synthetic cards, account, receipts and amounts; each test runs in a transaction that is rolled back. */
const TODAY = chileCalendarTodayYmd();
const PAID_ON = addDaysIso(TODAY, -20);
const CREDIT = "VITEST-RC-1";
const AMOUNT = 432_101;
const LENDER_TEXT = "TOKU *METLIFE HIPOTECAR (T)";

// Every step runs the whole link sync, which is slow on a loaded machine.
describe("the bank line a lender's receipt was paid with", { timeout: 60_000 }, () => {
  let sent = 0;

  beforeEach((ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    createTempCardMaster({ issuer: "bci", last4: "4747", key: "vitest-receipt-a" });
    createTempCardMaster({ issuer: "bci", last4: "4848", key: "vitest-receipt-b" });
  });
  afterEach(() => {
    if (db.inTransaction) db.exec("ROLLBACK");
    clearAggregationCache();
  });

  const receipt = (n: number, over: Partial<MortgagePaymentReceiptPayload> = {}) => {
    const payload: MortgagePaymentReceiptPayload = {
      lender: "metlife", transaction_id: `VITEST-RC-TX-${n}`, paid_on: PAID_ON, amount_clp: AMOUNT,
      credit_number: CREDIT, dividend_number: String(n), due_on: PAID_ON, ...over,
    };
    return receiveIngest(mortgagePaymentReceiptKind.kind, payload, { source: { channel: "email", ref: `<vitest-rc-${(sent += 1)}@example.test>` } });
  };
  /** A card's statement printing the given charges. */
  const statement = (last4: string, charges: [date: string, merchant: string, amount: number][]) => {
    const close = addDaysIso(TODAY, -5);
    const pdf = `vitest-receipt-${last4}-${close}.pdf`;
    const records = charges.map(([date, merchant, amount], i) => {
      const clp = amount.toLocaleString("es-CL");
      const key = `${pdf}|${i}`;
      return {
        ...Object.fromEntries(CARD_PARSED_STATEMENT_COLUMNS.map((c) => [c, ""])),
        card_group: "A", source_pdf: pdf, statement_date: ddMmYyyyFromIso(close), period_from: ddMmYyyyFromIso(addDaysIso(close, -30)),
        period_to: ddMmYyyyFromIso(close), pay_by: ddMmYyyyFromIso(addDaysIso(close, 15)), card_last4: last4, currency: "clp",
        parser_layout: "compact_de_simple", statement_monto_facturado: charges.reduce((a, c) => a + c[2], 0).toLocaleString("es-CL"),
        transaction_date: ddMmYyyyFromIso(date), merchant, description_merged: merchant, raw_line: `${ddMmYyyyFromIso(date)} ${merchant} $${clp}`,
        installment_flag: "false", amount_clp: clp, row_id: key, dedupe_key: key, canonical_row_id: key,
      };
    });
    expect(applyCanonicalCardStatements(parsedStatements(records), { dryRun: false }).problems).toEqual([]);
  };
  const debit = (date: string, amount: number, description: string) =>
    expect(
      receiveIngest(
        bankAccountMovementsKind.kind,
        {
          account: { issuer: "santander", product: "checking", currency: "clp" },
          movements: [{ date, description, currency: "clp", amount: -amount, document_no: null, wire_reference: null }],
          rejected_rows: [],
        },
        { source: { channel: "file", ref: `vitest-rc-${(sent += 1)}.xlsx`, fetched_at: `${TODAY}T15:00:00-03:00` } }
      ).status
    ).toBe("applied");
  const sync = () => {
    clearAggregationCache();
    syncExpenseLinksNow();
    clearAggregationCache();
  };
  const idOf = (n: number) => (db.prepare(`SELECT id FROM mortgage_payment_receipts WHERE transaction_id = ?`).get(`VITEST-RC-TX-${n}`) as { id: number }).id;
  /** Each receipt's payment number and what its line says, whichever side holds it. */
  const attached = () => {
    sync();
    return db
      .prepare(
        `SELECT r.dividend_number AS n, l.merchant, c.card_last4 AS card, m.occurred_on AS debited
         FROM mortgage_payment_receipts r
         LEFT JOIN cc_statement_lines l ON l.flow_id = r.flow_id
         LEFT JOIN cc_statements s ON s.id = l.statement_id
         LEFT JOIN credit_card_account_config c ON c.account_id = s.account_id
         LEFT JOIN movements m ON m.flow_id = r.flow_id
         WHERE r.credit_number = ? ORDER BY r.dividend_number`
      )
      .all(CREDIT) as { n: string; merchant: string | null; card: string | null; debited: string | null }[];
  };
  const charges = () =>
    db.prepare(`SELECT s.source_pdf, l.merchant, l.transaction_date, l.amount_minor FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
                JOIN credit_card_account_config c ON c.account_id = s.account_id WHERE c.card_last4 IN ('4747', '4848') ORDER BY l.merchant, l.transaction_date`).all();
  const conditions = () => {
    sync();
    return openAppMessageKeys("mortgage-receipt-").sort();
  };

  it("gives the same ledger whichever comes first, on whatever card, and adds no charge", () => {
    const other: [string, string, number] = [PAID_ON, "VITEST SHOP", AMOUNT];
    const steps = { receipt: () => receipt(1), statement: () => statement("4848", [[addDaysIso(PAID_ON, -1), LENDER_TEXT, AMOUNT], other]) };
    const states = [[steps.receipt, steps.statement], [steps.statement, steps.receipt]].map((order) => {
      db.exec("SAVEPOINT vitest_order");
      for (const step of order) {
        step();
        sync();
      }
      const state = { attached: attached(), charges: charges(), conditions: conditions() };
      db.exec("ROLLBACK TO vitest_order");
      db.exec("RELEASE vitest_order");
      clearAggregationCache();
      return state;
    });
    expect(states[0]).toEqual(states[1]);
    expect(states[0]?.charges).toHaveLength(2);
    expect(states[0]?.attached).toEqual([{ n: "1", merchant: LENDER_TEXT, card: "4848", debited: null }]);
    expect(states[0]?.conditions).toEqual([]);
  });

  it("waits with a condition that ends when the line arrives", () => {
    receipt(1);
    expect(charges()).toEqual([]);
    expect(conditions()).toEqual([mortgageReceiptWaitingConditionKey(idOf(1))]);
    statement("4747", [[PAID_ON, LENDER_TEXT, AMOUNT]]);
    expect(attached()).toMatchObject([{ card: "4747" }]);
    expect(conditions()).toEqual([]);
  });

  it("says nothing of a receipt too old for the documents on file, nor of one the bank still has days for", () => {
    receipt(1, { paid_on: addDaysIso(TODAY, -300) });
    receipt(2, { paid_on: TODAY });
    expect(conditions()).toEqual([]);
  });

  it("finds a payment made from a bank account the same way", () => {
    receipt(1);
    debit(PAID_ON, AMOUNT, "PAGO EN LINEA METLIFE VITEST");
    expect(attached()).toEqual([{ n: "1", merchant: null, card: null, debited: PAID_ON }]);
    expect(conditions()).toEqual([]);
  });

  it("leaves two lines that fit one receipt to a person, and pairs them once there are two receipts", () => {
    statement("4747", [[PAID_ON, LENDER_TEXT, AMOUNT]]);
    statement("4848", [[addDaysIso(PAID_ON, 1), LENDER_TEXT, AMOUNT]]);
    receipt(1);
    expect(attached()).toMatchObject([{ card: null }]);
    expect(conditions()).toEqual([mortgageReceiptToConfirmConditionKey(idOf(1))]);
    receipt(2, { paid_on: addDaysIso(PAID_ON, 1) });
    expect(attached()).toMatchObject([{ n: "1", card: "4747" }, { n: "2", card: "4848" }]);
    expect(conditions()).toEqual([]);
  });

  it("leaves a line that receipts of two credits fit to a person", () => {
    statement("4747", [[PAID_ON, LENDER_TEXT, AMOUNT]]);
    receipt(1);
    receipt(2, { credit_number: `${CREDIT}-OTHER` });
    expect(attached()).toMatchObject([{ card: null }]);
    expect(conditions()).toEqual([1, 2].map((n) => mortgageReceiptToConfirmConditionKey(idOf(n))).sort());
  });

  it("asks about a line of the same pesos that does not name the lender, and takes a person's tie", () => {
    const { loan_account_id } = property();
    receipt(1);
    debit(PAID_ON, AMOUNT, "TRANSFERENCIA VITEST");
    expect(attached()).toMatchObject([{ debited: null }]);
    expect(conditions()).toEqual([mortgageReceiptToConfirmConditionKey(idOf(1))]);
    const line = bankLines().find((l) => l.amount_clp === AMOUNT);
    setLoanCuotaLink(loan_account_id ?? 0, line?.purchase_key ?? "", "linked");
    expect(attached()).toMatchObject([{ debited: PAID_ON }]);
    expect(conditions()).toEqual([]);
    setLoanCuotaLink(loan_account_id ?? 0, line?.purchase_key ?? "", "refused");
    expect(attached()).toMatchObject([{ debited: null }]);
  });

  it("ties the line to the loan known by the receipt's credit, and asks for the loan while there is none", () => {
    receipt(1);
    statement("4747", [[PAID_ON, LENDER_TEXT, AMOUNT]]);
    sync();
    const asked = mortgageLenderWaitingConditionKey("metlife", CREDIT);
    expect(openAppMessageKeys("mortgage-lender-waiting:")).toEqual([asked]);
    const { loan_account_id } = property();
    recordLoanLenderCredit(loan_account_id ?? 0, "metlife", CREDIT);
    sync();
    expect(openAppMessageKeys("mortgage-lender-waiting:")).toEqual([]);
    expect(
      db.prepare(`SELECT k.loan_account_id, k.link_source FROM loan_cuota_links k JOIN mortgage_payment_receipts r ON r.flow_id = k.flow_id`).all()
    ).toEqual([{ loan_account_id, link_source: "auto" }]);
  });

  it("unties the line when a person says the credit is not the loan's, and does not tie it again", () => {
    receipt(1);
    statement("4747", [[PAID_ON, LENDER_TEXT, AMOUNT]]);
    const loan = property().loan_account_id ?? 0;
    recordLoanLenderCredit(loan, "metlife", CREDIT);
    sync();
    const ties = () => db.prepare(`SELECT COUNT(*) AS n FROM loan_cuota_links WHERE loan_account_id = ?`).get(loan);
    expect(ties()).toEqual({ n: 1 });
    detachLenderCredit(loan, { lender: "metlife", credit_number: CREDIT });
    sync();
    expect(ties()).toEqual({ n: 0 });
    expect(openAppMessageKeys("mortgage-lender-waiting:")).toEqual([mortgageLenderWaitingConditionKey("metlife", CREDIT)]);
  });

  it("is stored once, and a resend that states other figures is a conflict", () => {
    expect(receipt(1).status).toBe("applied");
    expect(receipt(1).status).toBe("applied");
    expect(receipt(1, { amount_clp: AMOUNT + 1 }).status).toBe("conflict");
    expect(attached()).toHaveLength(1);
  });

  function property() {
    const day = "1994-01-10";
    db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, 30000) ON CONFLICT DO NOTHING`).run(day);
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 400)`).run(day);
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES (?, 440)`).run(day);
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'vitest')`).run(day);
    return createPropertyByHand({
      name: "Vitest Receipt", opened_on: day, appraisal_currency: "uf", appraisal: 3000,
      loan: { name: "Vitest Receipt Banco", currency: "uf", payment_currency: "clp", balance_loan: 2000, equity_paid_pay: 20_000_000, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
  }
});

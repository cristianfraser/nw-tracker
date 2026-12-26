import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bankAccountMovementsKind,
  mortgageLenderStatementKind,
  mortgageLoanFactsKind,
  mortgagePrepaymentSimulationKind,
  type MortgageFacts,
  type MortgageField,
  type MortgageLenderStatementApplyDetails,
  type MortgageLenderStatementPayload,
} from "nw-tracker-contracts";
import { propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { receiveIngest } from "./ingestHandlers.js";
import { addLoanPrepayment, answerCapitalProposal, answerLenderCredit, answerLoanCapitalSuggestion, changeRecordedPrepayment, changeWaitingPrepayment, loanCapitalPayments, settleLoanPrepayment, unlinkLoanCapitalDebit } from "./loanCapitalPaymentsPayload.js";
import { bankLines } from "./loanCuotaLinksPayload.js";
import { buildMortgageCompleteness, setLoanFields } from "./mortgageCompleteness.js";
import { mortgageFillStoppedConditionKey } from "./mortgageLenderConditions.js";
import { applyWaitingLenderReadings, mortgageHistoryOnFile } from "./mortgageLenderReadings.js";
import { commitMortgagePayment } from "./mortgagePaymentCreate.js";
import { createPropertyByHand } from "./realEstateSetup.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";

/** A loan of 2000 UF granted 1995-01-05 and its lender's cuotas, 10 UF of capital a month: synthetic, every test rolled back. */
const UF = 40_000;
const LENT = 2000;
const CREDIT = "VITEST-FF-1";
const month = (n: number) => `1995-${String(n).padStart(2, "0")}`;
const paidOn = (n: number) => `${month(n)}-11`;

type History = MortgageLenderStatementPayload["history"][number];
const cuota = (n: number, over: Partial<History> = {}): History => ({
  cuota: n, due_on: `${month(n)}-10`, status: "paid", paid_on: paidOn(n),
  amortization_pesos: 10 * UF, extra_amortization_pesos: 0, interest_pesos: 300_000, default_interest_pesos: 0, collection_fee_pesos: 0,
  total_pesos: 10 * UF + 344_000,
  insurance: { fire_uf: 1, life_uf: 0.1, other_uf: null, fire_pesos: 40_000, life_pesos: 4_000, other_pesos: 0 },
  ...over,
});
const grace = (n: number): History =>
  cuota(n, { amortization_pesos: 0, interest_pesos: 0, total_pesos: 0, insurance: { fire_uf: null, life_uf: null, other_uf: null, fire_pesos: 0, life_pesos: 0, other_pesos: 0 } });
/** The portal after cuota `last`, every cuota from the first listed and one balance stated. */
const portal = (last: number, balance: number, history = Array.from({ length: last }, (_, i) => cuota(i + 1))): MortgageLenderStatementPayload => ({
  lender: "metlife", credit_number: CREDIT, read_at: `${month(last)}-20T10:00:00-03:00`,
  credit: { balance_uf: balance, original_debt_uf: LENT, granted_on: "1995-01-05", total_cuotas: null, last_paid_cuota: null, last_paid_on: null, last_paid_pesos: null },
  pending: [], history,
});

describe("filling a loan's ledger from what its lender lent", { timeout: 60_000 }, () => {
  let sent = 0;
  beforeEach((ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    for (const table of ["mortgage_lender_readings", "mortgage_payment_receipts", "mortgage_prepayment_simulations"]) db.prepare(`DELETE FROM ${table}`).run();
    for (let n = 1; n <= 9; n += 1) {
      for (const day of ["05", "11", "15", "20"]) {
        db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?) ON CONFLICT DO UPDATE SET clp_per_uf = excluded.clp_per_uf`).run(`${month(n)}-${day}`, UF);
      }
    }
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('1995-01-01', 400)`).run();
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES ('1995-01-01', 440)`).run();
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', '1995-01-01', 1.1, 'vitest')`).run();
  });
  afterEach(() => {
    if (db.inTransaction) db.exec("ROLLBACK");
    clearAggregationCache();
  });

  const send = (p: MortgageLenderStatementPayload) => {
    const r = receiveIngest(mortgageLenderStatementKind.kind, p, { source: { channel: "web_session", ref: p.read_at } });
    expect(r.status).toBe("applied");
    return r.details as unknown as MortgageLenderStatementApplyDetails;
  };
  const property = (over: { opened_on?: string; balance?: number; credit?: { lender: string; credit_number: string }; currency?: string } = {}) => {
    const loan = createPropertyByHand({
      name: "Vitest Fill", opened_on: over.opened_on ?? "1995-01-05", appraisal_currency: over.currency ?? "uf", appraisal: 300_000,
      loan: {
        name: "Vitest Fill Banco", currency: over.currency ?? "uf", payment_currency: over.currency ?? "clp", balance_loan: over.balance ?? LENT, equity_paid_pay: 40_000, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0,
        credit: over.credit ?? null,
      },
    }).loan_account_id ?? 0;
    return loan;
  };
  /** A bank debit of `day` a person confirms as a prepayment, as the loan's page and its route do. `capital`: its simulation says it to the letter. */
  const confirm = (loan: number, day: string, paid: number, capital: number | null = null) => {
    sent += 1;
    const source = { source: { channel: "file" as const, ref: `vitest-ff-${sent}.xlsx`, fetched_at: "1995-10-01T15:00:00-03:00" } };
    const debit = { date: day, description: `VALE VISTA VITESTFF ${sent}`, currency: "clp", amount: -paid, document_no: null, wire_reference: null };
    expect(receiveIngest(bankAccountMovementsKind.kind, { account: { issuer: "santander", product: "checking", currency: "clp" }, movements: [debit], rejected_rows: [] }, source).status).toBe("applied");
    const split = { capital_loan: capital ?? paid / UF, capital: capital == null ? paid : capital * UF, commission: 0, interest: capital == null ? 0 : paid - capital * UF };
    receiveIngest(
      mortgagePrepaymentSimulationKind.kind,
      {
        lender: "metlife", credit_number: CREDIT, quoted_on: day, kind: "partial", loan_currency: "uf", payment_currency: "clp", original_loan: LENT,
        ...split, other: 0, unpaid: capital == null ? 1 : 0, total: paid,
      },
      { source: { channel: "email", ref: `<vitest-ff-${sent}@x>` } }
    );
    clearAggregationCache();
    syncExpenseLinksNow();
    clearAggregationCache();
    const [s] = loanCapitalPayments(loan, bankLines()).suggestions.filter((x) => x.options.some((o) => o.debits.some((d) => d.date === day)));
    answerLoanCapitalSuggestion(loan, s?.options[0]?.id ?? "", "confirm", bankLines());
    applyWaitingLenderReadings();
    clearAggregationCache();
  };
  const proposal = () => stop()?.proposal ?? null;
  /** A person's answer to the figure proposed: a yes, or `own`. */
  const figure = (loan: number, own: number | null = null) => {
    const p = proposal();
    if (!p) throw new Error("nothing is proposed");
    answerCapitalProposal(loan, { id: p.id, proposed_loan: p.capital.value, capital_loan: own ?? p.capital.value });
    clearAggregationCache();
  };
  const ledger = (loan: number) => deptoLedgerForLoan(loan).map((r) => [r.cuota, r.credito_restante_uf]);
  const stop = () => buildMortgageCompleteness().entries[0]?.stop ?? null;
  const stopped = (loan: number) => {
    syncExpenseLinksNow();
    return openAppMessageKeys("mortgage-fill-stopped:").includes(mortgageFillStoppedConditionKey(loan));
  };
  const waiting = () => (db.prepare(`SELECT COUNT(*) AS n FROM mortgage_lender_readings WHERE applied_at IS NULL`).get() as { n: number }).n;

  /** Six cuotas and a prepayment of 100 UF of capital between the third and the fourth. */
  const ONE = LENT - 60 - 100;
  const FILLED = [["pie", 2000], ["1", 1990], ["2", 1980], ["3", 1970], ["prepago 1", 1870], ["4", 1860], ["5", 1850], ["6", 1840]];

  it("writes nothing while a fall of the debt is unexplained, says where and how much, and proposes the capital of the prepayment that can be it", () => {
    send(portal(6, ONE));
    const loan = property();
    // The amount lent names the loan, and no cuota can be placed.
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(stop()).toMatchObject({ kind: "unexplained", from_on: "1995-01-05", to_on: paidOn(6), amount: 100, loan_currency: "uf" });
    expect(stopped(loan)).toBe(true);
    // The cuotas are on file, so the reader does not take the whole history again.
    expect(mortgageHistoryOnFile({ lender: "metlife" })).toEqual({ paid_through: paidOn(6) });
    confirm(loan, "1995-03-15", 101 * UF);
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    const uf = (value: number) => ({ value, currency: "uf" });
    expect(stop()).toMatchObject({
      kind: "capital", from_on: "1995-01-05", to_on: paidOn(6), payment_on: "1995-03-15",
      proposal: { paid_on: "1995-03-15", amount: { value: 101 * UF, currency: "clp" }, capital: uf(100), confirmed_before: null, writes: { payments: 7, until_on: paidOn(6), balance: uf(1840) } },
    });
    expect(stopped(loan)).toBe(true);
    expect(() => answerCapitalProposal(loan, { id: proposal()?.id ?? "", proposed_loan: 99, capital_loan: 99 })).toThrow("no longer the one proposed");
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED);
    expect(stop()).toBeNull();
    expect(stopped(loan)).toBe(false);
    expect(waiting()).toBe(0);
    // A balance the walk worked out is marked; the lender's one is not.
    const derived = db.prepare(`SELECT cuota FROM loan_payments WHERE loan_account_id = ? AND leg = 'loan' AND balance_derived = 0`).all(loan);
    expect(derived).toEqual([{ cuota: "6" }]);
    // Who said the capital stays on the row.
    expect(db.prepare(`SELECT cuota, capital_source, extra_principal_minor FROM loan_payments WHERE loan_account_id = ? AND leg = 'loan' AND capital_source IS NOT NULL`).all(loan)).toEqual([
      { cuota: "prepago 1", capital_source: "confirmed", extra_principal_minor: null },
    ]);
  });

  it("writes nothing silently when a smaller prepayment is forgotten beside the one confirmed", () => {
    const loan = property();
    // 93 of capital, and 7 more nobody listed.
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 101 * UF);
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    db.exec("SAVEPOINT vitest_own");
    figure(loan, 93);
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(stop()).toMatchObject({ kind: "unexplained", amount: 7 });
    expect(() => addLoanPrepayment(loan, { paid_on: "1995-05-15", amount_pay: 7 * UF, split: { capital_pay: 7 * UF, interest_pay: 0, charge_pay: 0 } })).not.toThrow();
    expect(ledger(loan).map((r) => r[1])).toEqual([2000, 1990, 1980, 1970, 1877, 1867, 1857, 1850, 1840]);
    db.exec("ROLLBACK TO vitest_own");
    db.exec("RELEASE vitest_own");
    forgetRolledBackSavepoint();
    clearAggregationCache();

    expect(() => figure(loan, 80)).toThrow("does not take");
    // Added before the yes: the figure proposed is then the right one.
    addLoanPrepayment(loan, { paid_on: "1995-05-15", amount_pay: 7 * UF, split: { capital_pay: 7 * UF, interest_pay: 0, charge_pay: 0 } });
    expect(proposal()?.capital.value).toBe(93);
  });

  /** A prepayment as typed: `capital` of the UF paid went to the debt. */
  const typed = (day: string, paid: number, capital: number | null = null, balance: number | null = null) => ({
    paid_on: day, amount_pay: paid * UF, balance_after_loan: balance,
    split: capital == null ? null : { capital_pay: capital * UF, interest_pay: (paid - capital) * UF, charge_pay: 0 },
  });
  const recorded = () => buildMortgageCompleteness().entries[0]?.recorded_prepayments ?? [];
  const recordedId = (day: string) => recorded().find((p) => p.paid_on === day)?.movement_id ?? 0;
  const whose = (loan: number) =>
    (db.prepare(`SELECT p.cuota, p.balance_derived AS d, p.balance_stated_by AS by FROM loan_payments p JOIN movements m ON m.id = p.movement_id WHERE p.loan_account_id = ? AND p.leg = 'loan' ORDER BY m.occurred_on, m.id`).all(loan) as
      { cuota: string; d: number; by: string | null }[]).map((r) => [r.cuota, r.d === 1 ? "derived" : r.by]);

  it("opens the figure again when the forgotten prepayment is added after the yes", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 101 * UF);
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED);
    db.prepare(`UPDATE loan_payments SET min_payment_minor = 70000 WHERE loan_account_id = ? AND cuota = '2'`).run(loan);
    addLoanPrepayment(loan, typed("1995-05-15", 7, 7));
    clearAggregationCache();
    // The confirmed 100 no longer fits: nothing after the cuotas before it stays, and the stop says so.
    expect(ledger(loan)).toEqual(FILLED.slice(0, 4));
    expect(stop()).toMatchObject({ kind: "capital", proposal: { capital: { value: 93 }, confirmed_before: { value: 100 } } });
    expect(stopped(loan)).toBe(true);
    figure(loan);
    expect(ledger(loan).map((r) => r[1])).toEqual([2000, 1990, 1980, 1970, 1877, 1867, 1857, 1850, 1840]);
    expect(waiting()).toBe(0);
    expect(stopped(loan)).toBe(false);
    // Taken back and filled again, it is the ledger of the right order.
    changeRecordedPrepayment(loan, recordedId("1995-05-15"), null);
    clearAggregationCache();
    expect(proposal()).toMatchObject({ capital: { value: 100 }, confirmed_before: { value: 93 } });
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED);
  });

  it("asks for a balance when the forgotten one is a second bank debit", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 101 * UF);
    figure(loan);
    confirm(loan, "1995-05-15", 7 * UF);
    expect(ledger(loan)).toEqual(FILLED.slice(0, 4));
    expect(stop()).toMatchObject({ kind: "prepayment", payment_on: "1995-03-15" });
  });

  it("corrects a typed prepayment, whatever came first, and what it left behind follows", () => {
    const orders = [
      (loan: number) => { send({ ...portal(3, LENT - 30), read_at: "1995-03-12T10:00:00-03:00" }); addLoanPrepayment(loan, typed("1995-03-15", 101, 96)); send(portal(6, ONE)); },
      (loan: number) => { send(portal(6, ONE)); addLoanPrepayment(loan, typed("1995-03-15", 101, 96)); },
    ];
    for (const run of orders) {
      db.exec("SAVEPOINT vitest_order");
      const loan = property();
      run(loan);
      expect(stop()).toMatchObject({ kind: "unexplained", amount: 4 });
      const [w] = buildMortgageCompleteness().entries[0]?.typed_prepayments ?? [];
      // One that waits, or one the ledger took: the same words from the person.
      if (w) changeWaitingPrepayment(loan, w.id, typed("1995-03-15", 101, 100));
      else changeRecordedPrepayment(loan, recordedId("1995-03-15"), typed("1995-03-15", 101, 100));
      clearAggregationCache();
      expect(ledger(loan)).toEqual(FILLED);
      expect(stop()).toBeNull();

      // Written: the split corrected moves no balance; a capital the lender's balance refuses is said, and corrected again.
      changeRecordedPrepayment(loan, recordedId("1995-03-15"), typed("1995-03-15", 102, 100));
      expect(ledger(loan)).toEqual(FILLED);
      expect(waiting()).toBe(0);
      changeRecordedPrepayment(loan, recordedId("1995-03-15"), typed("1995-03-15", 101, 95));
      clearAggregationCache();
      expect(ledger(loan)).toEqual(FILLED.slice(0, 4));
      expect(stop()).toMatchObject({ kind: "unexplained", amount: 5 });
      const [again] = buildMortgageCompleteness().entries[0]?.typed_prepayments ?? [];
      changeWaitingPrepayment(loan, again?.id ?? 0, typed("1995-03-15", 101, 100));
      expect(ledger(loan)).toEqual(FILLED);
      // Another day: it moves between the cuotas.
      changeRecordedPrepayment(loan, recordedId("1995-03-15"), typed("1995-04-15", 101, 100));
      clearAggregationCache();
      expect(ledger(loan)).toEqual([["pie", 2000], ["1", 1990], ["2", 1980], ["3", 1970], ["4", 1960], ["prepago 1", 1860], ["5", 1850], ["6", 1840]]);
      db.exec("ROLLBACK TO vitest_order");
      db.exec("RELEASE vitest_order");
      forgetRolledBackSavepoint();
      clearAggregationCache();
    }
  });

  it("removes a typed prepayment: the cuotas after it wait again, and none is lost", () => {
    const loan = property();
    addLoanPrepayment(loan, typed("1995-01-15", 101, 100));
    changeRecordedPrepayment(loan, recordedId("1995-01-15"), null);
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    send(portal(6, ONE));
    addLoanPrepayment(loan, typed("1995-03-15", 101, 100));
    expect(ledger(loan)).toEqual(FILLED);
    expect(() => addLoanPrepayment(loan, typed("1995-03-15", 101, 100))).toThrow("on file for 1995-03-15 already");
    changeRecordedPrepayment(loan, recordedId("1995-03-15"), null);
    clearAggregationCache();
    expect(ledger(loan)).toEqual(FILLED.slice(0, 4));
    expect(waiting()).toBe(1);
    expect(stop()).toMatchObject({ kind: "unexplained", amount: 100 });
    expect(stopped(loan)).toBe(true);
  });

  it("moves the balances worked out after it when the cuotas were logged by hand, and stops at a stated one", () => {
    const loan = property();
    const log = (n: number, balance: number | null = null) =>
      commitMortgagePayment(loan, {
        occurred_on: paidOn(n), pago_clp: 10 * UF + 344_000, interes_clp: 300_000, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota: String(n),
        min_uf: 18.6, max_uf: null, amortizacion_ext_clp: null, credito_restante_uf: balance,
      });
    log(1);
    addLoanPrepayment(loan, typed("1995-01-15", 101, 100));
    log(2);
    log(3);
    changeRecordedPrepayment(loan, recordedId("1995-01-15"), typed("1995-02-15", 101, 98));
    expect(ledger(loan)).toEqual([["pie", 2000], ["1", 1990], ["2", 1980], ["prepago 1", 1882], ["3", 1872]]);
    // One forgotten between them; then all of it is held by a balance the person states.
    addLoanPrepayment(loan, typed("1995-01-15", 20, 20));
    expect(ledger(loan).map((r) => r[1])).toEqual([2000, 1990, 1970, 1960, 1862, 1852]);
    expect(() => addLoanPrepayment(loan, typed("1995-02-05", 20))).toThrow("nothing says what the prepayment of 1995-02-05 took off");
    forgetRolledBackSavepoint();
    log(4, 1842);
    expect(whose(loan).at(-1)).toEqual(["4", "person"]);
    expect(() => changeRecordedPrepayment(loan, recordedId("1995-01-15"), null)).toThrow("was stated, not worked out");
    forgetRolledBackSavepoint();
    clearAggregationCache();
    expect(ledger(loan).at(-1)).toEqual(["4", 1842]);
  });

  it("gives the documents back when a person says their credit is not the loan's, and takes them again on a yes", () => {
    send(portal(6, LENT - 60));
    const loan = property();
    const full = ledger(loan);
    expect(full).toHaveLength(7);
    const credit = { lender: "metlife", credit_number: CREDIT };
    expect(buildMortgageCompleteness().entries[0]).toMatchObject({ credit, refused_credits: [] });
    const own = () => {
      syncExpenseLinksNow();
      return openAppMessageKeys("mortgage-lender-waiting:").length;
    };
    answerLenderCredit(loan, { ...credit, is_the_loans: false });
    clearAggregationCache();
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect([waiting(), own()]).toEqual([1, 1]);
    for (const table of ["loan_field_statements", "mortgage_lender_quotes", "mortgage_lender_balance_reads", "loan_lender_credits"]) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE loan_account_id = ?${table === "loan_field_statements" ? " AND source <> 'person'" : ""}`).get(loan)).toEqual({ n: 0 });
    }
    // Its figures still fit, and never name the loan again by themselves.
    send({ ...portal(6, LENT - 60), read_at: "1995-06-21T10:00:00-03:00" });
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(buildMortgageCompleteness().entries[0]).toMatchObject({ credit: null, refused_credits: [credit] });
    answerLenderCredit(loan, { ...credit, is_the_loans: true });
    clearAggregationCache();
    expect(ledger(loan)).toEqual(full);
    expect([waiting(), own()]).toEqual([0, 0]);
    expect(() => answerLenderCredit(loan, { ...credit, is_the_loans: true })).toThrow("matched since");
    forgetRolledBackSavepoint();
  });

  const refuse = (loan: number) => {
    answerLenderCredit(loan, { lender: "metlife", credit_number: CREDIT, is_the_loans: false });
    clearAggregationCache();
  };
  const logByHand = (loan: number, n: number) =>
    commitMortgagePayment(loan, {
      occurred_on: paidOn(n), pago_clp: 10 * UF + 344_000, interes_clp: 300_000, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota: String(n),
      min_uf: 18.6, max_uf: null, amortizacion_ext_clp: null, credito_restante_uf: null,
    });

  it("asks again for a capital confirmed on the figures of a credit refused, and keeps the one a person typed", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 101 * UF);
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED);
    refuse(loan);
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM loan_stated_prepayments WHERE loan_account_id = ?`).get(loan)).toEqual({ n: 0 });
    // Another credit of the same figures: its debt says what the debit took off, and a person says yes to it anew.
    send({ ...portal(6, ONE), credit_number: "VITEST-FF-2" });
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(proposal()).toMatchObject({ capital: { value: 100 }, confirmed_before: null });
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED);
  });

  it("does not take the capital from a refused credit's simulation", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 101 * UF, 100);
    expect(ledger(loan)).toEqual(FILLED);
    refuse(loan);
    send({ ...portal(6, ONE), credit_number: "VITEST-FF-2" });
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(proposal()).toMatchObject({ capital: { value: 100 } });
  });

  it("keeps a typed prepayment, and the cuotas logged by hand before the lender's, when the credit is refused", () => {
    const loan = property();
    logByHand(loan, 1);
    logByHand(loan, 2);
    send(portal(6, ONE));
    addLoanPrepayment(loan, typed("1995-03-15", 101, 100));
    expect(ledger(loan)).toEqual(FILLED);
    refuse(loan);
    // With no lender to wait for, the ledger is the person's own: what they logged and typed, one after the other.
    expect(ledger(loan)).toEqual([...FILLED.slice(0, 3), ["prepago 1", 1880]]);
    expect(whose(loan).filter((r) => r[1] === "lender")).toEqual([]);
    answerLenderCredit(loan, { lender: "metlife", credit_number: CREDIT, is_the_loans: true });
    clearAggregationCache();
    expect(ledger(loan)).toEqual(FILLED);
  });

  it("puts a prepayment typed before the lender's cuotas came in its place among them", () => {
    const loan = property();
    logByHand(loan, 1);
    logByHand(loan, 2);
    addLoanPrepayment(loan, typed("1995-03-15", 101, 100));
    expect(ledger(loan)).toEqual([...FILLED.slice(0, 3), ["prepago 1", 1880]]);
    send(portal(6, ONE));
    expect(ledger(loan)).toEqual(FILLED);
    expect([stop(), waiting()]).toEqual([null, 0]);
  });

  it("leaves that prepayment where it is when the lender's figures do not close over it", () => {
    const loan = property();
    logByHand(loan, 1);
    logByHand(loan, 2);
    addLoanPrepayment(loan, typed("1995-03-15", 101, 95));
    const before = ledger(loan);
    send(portal(6, ONE));
    expect(ledger(loan)).toEqual(before);
    expect(stop()).toMatchObject({ kind: "differs" });
    // Corrected, it closes.
    changeRecordedPrepayment(loan, recordedId("1995-03-15"), typed("1995-03-15", 101, 100));
    clearAggregationCache();
    expect(ledger(loan)).toEqual(FILLED);
  });

  it("refuses to take the credit from the loan when a cuota logged by hand after the lender's would be lost", () => {
    const loan = property();
    send(portal(3, LENT - 30));
    logByHand(loan, 4);
    const before = ledger(loan);
    expect(before).toHaveLength(5);
    expect(() => refuse(loan)).toThrow("cuota 4");
    forgetRolledBackSavepoint();
    clearAggregationCache();
    expect(ledger(loan)).toEqual(before);
    expect(buildMortgageCompleteness().entries[0]).toMatchObject({ credit: { credit_number: CREDIT }, refused_credits: [] });
  });

  it("keeps what a person put on a cuota written again, and refuses to lose it", () => {
    const loan = property();
    send(portal(6, ONE));
    addLoanPrepayment(loan, typed("1995-03-15", 101, 100));
    db.prepare(`UPDATE loan_payments SET min_payment_minor = 70000 WHERE loan_account_id = ? AND cuota = '5'`).run(loan);
    const before = ledger(loan);
    expect(() => {
      db.transaction(() => changeRecordedPrepayment(loan, recordedId("1995-03-15"), null))();
    }).toThrow("what you entered on cuota 5");
    forgetRolledBackSavepoint();
    clearAggregationCache();
    expect(ledger(loan)).toEqual(before);
    expect(waiting()).toBe(0);
  });

  it("refuses to change a prepayment a person linked to a bank movement, and says to unlink it", () => {
    const loan = property();
    send(portal(6, ONE));
    addLoanPrepayment(loan, typed("1995-03-15", 101, 100));
    const deposit = db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(recordedId("1995-03-15")) as { flow_id: number };
    const account = db.prepare(`SELECT id FROM accounts LIMIT 1`).get() as { id: number };
    const flow = db.prepare(`SELECT flow_id FROM movements WHERE flow_id IS NOT NULL AND flow_id <> ? LIMIT 1`).get(deposit.flow_id) as { flow_id: number };
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, depto_cuota, depto_occurred_on, link_source)
       VALUES (?, 'deposit', -1, 'funded_deposit', ?, ?, ?, ?, 'prepago 1', '1995-03-15', 'manual')`
    ).run(flow.flow_id, deposit.flow_id, account.id, 101 * UF, 101 * UF);
    expect(recorded()).toMatchObject([{ bank_linked: true }]);
    expect(() => changeRecordedPrepayment(loan, recordedId("1995-03-15"), null)).toThrow("remove that link first");
  });

  it("takes a confirmed debit back from the middle of the ledger", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 101 * UF);
    figure(loan);
    const [link] = loanCapitalPayments(loan, bankLines()).linked;
    unlinkLoanCapitalDebit(loan, link?.debits[0]?.purchase_key ?? "");
    clearAggregationCache();
    expect(ledger(loan)).toEqual(FILLED.slice(0, 4));
    expect(stop()).toMatchObject({ kind: "unexplained", amount: 100 });
  });

  it("marks a typed balance as a person's until the lender states the same, and says when it states another", () => {
    const loan = property();
    send(portal(3, LENT - 30));
    addLoanPrepayment(loan, typed("1995-03-15", 101, null, 1870));
    expect(whose(loan).slice(-2)).toEqual([["3", "lender"], ["prepago 1", "person"]]);
    send({ ...portal(3, 1870), read_at: "1995-03-20T20:00:00-03:00" });
    expect(whose(loan).at(-1)).toEqual(["prepago 1", "lender"]);
    // Another figure is the person's again, and the lender's last reading is on file as differing from it.
    changeRecordedPrepayment(loan, recordedId("1995-03-15"), typed("1995-03-15", 101, null, 1872));
    clearAggregationCache();
    expect([ledger(loan).at(-1), whose(loan).at(-1)]).toEqual([["prepago 1", 1872], ["prepago 1", "person"]]);
    expect(db.prepare(`SELECT status, diff, streak FROM mortgage_lender_balance_reads WHERE loan_account_id = ? ORDER BY id DESC LIMIT 1`).get(loan)).toEqual({ status: "mismatch", diff: 2, streak: 1 });
  });

  it("writes a prepayment by itself when the lender states what was owed at the end of its day", () => {
    const loan = property();
    send({ ...portal(3, LENT - 30 - 100), read_at: "1995-03-15T20:00:00-03:00" });
    confirm(loan, "1995-03-15", 101 * UF);
    expect(ledger(loan)).toEqual(FILLED.slice(0, 5));
    expect(waiting()).toBe(0);
  });

  it("lets a prepayment wait that the lender has not counted yet, and proposes once it has", () => {
    const loan = property();
    confirm(loan, "1995-03-15", 101 * UF);
    send(portal(3, LENT - 30));
    expect(ledger(loan)).toHaveLength(4);
    expect(stop()).toBeNull();
    expect(stopped(loan)).toBe(false);
    send(portal(4, LENT - 40 - 100, [cuota(4)]));
    expect(ledger(loan)).toHaveLength(4);
    // A month with a stated balance on each side can still hide a second one.
    expect(stop()).toMatchObject({ kind: "capital", from_on: paidOn(3), to_on: paidOn(4) });
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED.slice(0, 6));
  });

  it("gives the same ledger whatever came first", () => {
    const orders: (() => number)[] = [
      () => {
        const loan = property();
        confirm(loan, "1995-03-15", 101 * UF);
        send(portal(6, ONE));
        figure(loan);
        return loan;
      },
      () => {
        const loan = property();
        send(portal(6, ONE));
        confirm(loan, "1995-03-15", 101 * UF);
        figure(loan);
        return loan;
      },
      () => {
        send(portal(2, LENT - 20));
        send(portal(6, ONE));
        const loan = property({ credit: { lender: "metlife", credit_number: CREDIT } });
        confirm(loan, "1995-03-15", 101 * UF);
        figure(loan);
        return loan;
      },
    ];
    for (const run of orders) {
      db.exec("SAVEPOINT vitest_order");
      const loan = run();
      expect(ledger(loan)).toEqual(FILLED);
      expect(waiting()).toBe(0);
      db.exec("ROLLBACK TO vitest_order");
      db.exec("RELEASE vitest_order");
      forgetRolledBackSavepoint();
      clearAggregationCache();
    }
  });

  it("does not take a payment the fall of the debt does not fit", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, "1995-03-15", 130 * UF);
    expect(ledger(loan)).toEqual([["pie", 2000]]);
    expect(stop()).toMatchObject({ kind: "unexplained", amount: 100 });
  });

  it("with two prepayments of unknown capital writes up to the first, and the rest once its balance is given", () => {
    const loan = property();
    send(portal(6, LENT - 60 - 150));
    confirm(loan, "1995-02-15", 101 * UF);
    confirm(loan, "1995-04-15", 51 * UF);
    expect(ledger(loan)).toEqual([["pie", 2000], ["1", 1990], ["2", 1980]]);
    expect(stop()).toMatchObject({ kind: "prepayment", payment_on: "1995-02-15" });
    const key = loanCapitalPayments(loan, bankLines()).waiting.find((w) => w.debit.date === "1995-02-15")?.debit.purchase_key ?? "";
    settleLoanPrepayment(loan, key, 1880);
    applyWaitingLenderReadings();
    expect(proposal()).toMatchObject({ paid_on: "1995-04-15", capital: { value: 50 } });
    figure(loan);
    expect(ledger(loan)).toEqual([
      ["pie", 2000], ["1", 1990], ["2", 1980], ["prepago 1", 1880], ["3", 1870], ["4", 1860], ["prepago 2", 1810], ["5", 1800], ["6", 1790],
    ]);
  });

  it("needs nothing more for a second prepayment whose simulation was paid to the letter", () => {
    const loan = property();
    send(portal(6, LENT - 60 - 150));
    confirm(loan, "1995-02-15", 101 * UF, 100);
    confirm(loan, "1995-04-15", 51 * UF);
    figure(loan);
    expect(ledger(loan).map((r) => r[1])).toEqual([2000, 1990, 1980, 1880, 1870, 1860, 1810, 1800, 1790]);
  });

  it("takes a prepayment paid on a cuota's day, after the cuota", () => {
    const loan = property();
    send(portal(6, ONE));
    confirm(loan, paidOn(3), 101 * UF);
    figure(loan);
    expect(ledger(loan)).toEqual(FILLED);
  });

  it("asks how a prepayment split when its balance fits before and after the cuota of its day", () => {
    const loan = property();
    send(portal(6, LENT - 60 - 200));
    confirm(loan, paidOn(2), 100 * UF);
    confirm(loan, "1995-04-15", 110 * UF);
    // The cuota of the prepayment's day waits with it.
    expect(ledger(loan)).toEqual([["pie", 2000], ["1", 1990]]);
    const settle = (capital: number | null) => {
      const key = loanCapitalPayments(loan, bankLines()).waiting.find((w) => w.debit.date === paidOn(2))?.debit.purchase_key ?? "";
      settleLoanPrepayment(loan, key, 1890, capital == null ? null : { capital, interest: 0, charge: 0 });
      applyWaitingLenderReadings();
    };
    // The lender's paper counts the prepayment first. The other order would close too, the second prepayment taking the cuota's 10 UF.
    settle(null);
    expect(ledger(loan)).toEqual([["pie", 2000], ["1", 1990]]);
    expect(stop()).toMatchObject({ kind: "order", payment_on: paidOn(2) });
    settle(100 * UF);
    figure(loan);
    expect(ledger(loan)).toEqual([
      ["pie", 2000], ["1", 1990], ["prepago 1", 1890], ["2", 1880], ["3", 1870], ["4", 1860], ["prepago 2", 1760], ["5", 1750], ["6", 1740],
    ]);
  });

  it("takes a prepayment typed with no bank debit, and lets go of one taken back", () => {
    const loan = property();
    send(portal(6, ONE));
    addLoanPrepayment(loan, { paid_on: "1995-03-15", amount_pay: 60 * UF });
    expect(ledger(loan)).toHaveLength(1);
    const [typed] = buildMortgageCompleteness().entries[0]?.typed_prepayments ?? [];
    expect(typed?.amount).toEqual({ value: 60 * UF, currency: "clp" });
    changeWaitingPrepayment(loan, typed?.id ?? 0, null);
    addLoanPrepayment(loan, { paid_on: "1995-03-15", amount_pay: 101 * UF, balance_after_loan: 1870 });
    expect(ledger(loan)).toEqual(FILLED);
    expect(buildMortgageCompleteness().entries[0]?.typed_prepayments).toEqual([]);
    // With nothing of the lender's waiting, one that cannot follow the ledger is refused.
    expect(() => addLoanPrepayment(loan, { paid_on: "1995-06-15", amount_pay: 50 * UF })).toThrow("cannot take that prepayment");
    addLoanPrepayment(loan, { paid_on: "1995-06-15", amount_pay: 50 * UF, balance_after_loan: 1791 });
    expect(ledger(loan).at(-1)).toEqual(["prepago 2", 1791]);
  });

  it("asks what was owed after months of grace that added interest, and does not when the debt did not grow", () => {
    const history = [grace(1), grace(2), ...[3, 4, 5].map((n) => cuota(n))];
    const loan = property();
    db.exec("SAVEPOINT vitest_grace");
    send(portal(5, LENT - 30, history));
    expect(ledger(loan).map((r) => r[1])).toEqual([2000, 1990, 1980, 1970]);
    db.exec("ROLLBACK TO vitest_grace");
    db.exec("RELEASE vitest_grace");
    forgetRolledBackSavepoint();
    clearAggregationCache();

    send(portal(5, LENT + 17 - 30, history));
    expect(ledger(loan)).toHaveLength(1);
    expect(stop()).toMatchObject({ kind: "grace", amount: 2017 });
    expect(buildMortgageCompleteness().entries[0]?.missing_required).toEqual(["loan.balance_after_grace"]);
    setLoanFields(loan, { balance_after_grace_loan: 2017 });
    applyWaitingLenderReadings();
    expect(ledger(loan)).toEqual([["pie", 2000], ["3", 2007], ["4", 1997], ["5", 1987]]);
  });

  it("starts from a later day with the balance of that day", () => {
    send(portal(6, ONE));
    const loan = property({ opened_on: "1995-04-05", balance: 1870, credit: { lender: "metlife", credit_number: CREDIT } });
    expect(ledger(loan)).toEqual([["pie", 1870], ["4", 1860], ["5", 1850], ["6", 1840]]);
  });

  it("does not hide a missing cuota in a prepayment", () => {
    const loan = property();
    send(portal(6, LENT - 60 - 100, [1, 2, 3, 5, 6].map((n) => cuota(n))));
    confirm(loan, "1995-03-15", 111 * UF);
    expect(ledger(loan)).toHaveLength(1);
    expect(stop()?.kind).toBe("missing_cuotas");
  });

  it("names no loan when two opened with the amount lent", () => {
    property();
    property();
    expect(send(portal(6, ONE)).waiting_for_loan).toBeDefined();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM loan_lender_credits`).get()).toEqual({ n: 0 });
  });

  describe("another lender, by the field set alone", () => {
    const always = [
      "loan.currency", "loan.payment_currency", "loan.current_balance", "loan.balance_on", "loan.original_principal", "loan.starts_on", "loan.annual_rate", "loan.term_cuotas",
      "property.value", "property.value_currency", "property.valued_on", "down_payment.amount", "down_payment.paid_on",
      "cuota.number", "cuota.paid_on", "cuota.total", "cuota.principal", "cuota.interest", "cuota.insurance_fire", "cuota.insurance_life", "cuota.balance_after",
      "prepayment.paid_on", "prepayment.amount", "prepayment.balance_after",
    ] as MortgageField[];
    const paid = (n: number, balance_after: number) => ({ number: n, paid_on: paidOn(n), total: 900, principal: 500.5, interest: 389.5, insurance_fire: 6, insurance_life: 4, balance_after });
    const facts: MortgageFacts = {
      loan: { currency: "usd", payment_currency: "usd", current_balance: 88_498.5, balance_on: "1995-03-20", original_principal: 100_000, starts_on: "1995-01-05", annual_rate: 0.05, term_cuotas: 240 },
      property: { value: 300_000, value_currency: "usd", valued_on: "1995-01-05" },
      down_payment: { amount: 40_000, paid_on: "1995-01-05" },
      cuotas: [paid(1, 99_499.5), paid(2, 98_999), paid(3, 88_498.5)],
      prepayments: [{ paid_on: "1995-02-15", amount: 10_050, balance_after: 88_999 }],
    };
    const read = (sentFacts: MortgageFacts = facts) =>
      receiveIngest(
        mortgageLoanFactsKind.kind,
        { lender: "vitest_bank", credit_number: "VB-1", read_at: "1995-03-20T10:00:00-03:00", supplies: { always, when_stated: [] }, facts: sentFacts },
        { source: { channel: "file", ref: "vitest-facts" } }
      );

    it("asks a person only for the two names, how the cuota is set and the grace data, and fills the loan with its own prepayment and balances", () => {
      expect(read().status).toBe("applied");
      const [entry] = buildMortgageCompleteness().entries;
      expect(entry?.missing_required).toEqual(["property.name", "loan.name", "loan.payment_type", "loan.grace_cuotas", "loan.charged_outside_balance"]);
      expect(entry?.stated).toMatchObject({ property: { value: 300_000 }, down_payment: { amount: 40_000 }, loan: { original_principal: 100_000 } });
      const loan = property({ currency: "usd", balance: 100_000, credit: { lender: "vitest_bank", credit_number: "VB-1" } });
      expect(ledger(loan)).toEqual([["pie", 100_000], ["1", 99_499.5], ["2", 98_999], ["prepago 1", 88_999], ["3", 88_498.5]]);
      const [filled] = buildMortgageCompleteness().entries;
      expect(filled?.missing_required).toEqual([]);
      expect(filled?.fields.find((f) => f.field === "loan.annual_rate")?.sources).toEqual(["vitest_bank"]);
      // Read again: everything is there, and nothing is written twice.
      const again = ledger(loan);
      expect(receiveIngest(
        mortgageLoanFactsKind.kind,
        { lender: "vitest_bank", credit_number: "VB-1", read_at: "1995-03-21T10:00:00-03:00", supplies: { always, when_stated: [] }, facts: { ...facts, loan: { ...facts.loan, balance_on: "1995-03-21" } } },
        { source: { channel: "file", ref: "vitest-facts-2" } }
      ).status).toBe("applied");
      expect(ledger(loan)).toEqual(again);
      expect(waiting()).toBe(0);
    });

    it("stops at the first balance that does not follow, with what came before it written", () => {
      read({ ...facts, prepayments: [] });
      const loan = property({ currency: "usd", balance: 100_000, credit: { lender: "vitest_bank", credit_number: "VB-1" } });
      expect(ledger(loan).map((r) => r[0])).toEqual(["pie", "1", "2"]);
      expect(stop()).toMatchObject({ kind: "unexplained", from_on: paidOn(2), to_on: paidOn(3), amount: 10_000 });
    });
  });
});

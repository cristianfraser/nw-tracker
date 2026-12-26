import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bankAccountMovementsKind, mortgagePrepaymentSimulationKind, type MortgageLenderStatementPayload, type MortgagePrepaymentSimulationPayload } from "nw-tracker-contracts";
import { buildAccountDetailBundle } from "./accountDetailBundle.js";
import { deptoPropertyIdOfAccount, propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { receiveIngest } from "./ingestHandlers.js";
import { loanCapitalConditionKey } from "./loanCapitalConditions.js";
import { answerCapitalProposal, answerLoanCapitalSuggestion, loanCapitalPayments, settleLoanPrepayment, unlinkLoanCapitalDebit } from "./loanCapitalPaymentsPayload.js";
import { prepaymentMissingBefore } from "./loanCapitalPayments.js";
import { bankLines } from "./loanCuotaLinksPayload.js";
import { listMortgageExtraPayments } from "./mortgagePrepaymentComparison.js";
import { deleteMovements } from "./movementWrites.js";
import { loanFillStop } from "./mortgageLenderReadings.js";
import { createPropertyByHand } from "./realEstateSetup.js";

/**
 * A down payment and prepayments paid by vales vista: the bank's text names no lender and its fee is
 * inside the debit. Far in the past, synthetic; each test runs in a transaction that is rolled back.
 */
const UF = 30_000;
const DAYS = ["1994-01-10", "1994-01-11", "1994-01-20", "1994-01-24", "1994-02-10", "1994-02-15", "1994-03-10"];
/** 0,4 UF. */
const FEE = 12_000;
const TEXT = "VALE VISTA VITESTCAP";

// Every step runs the whole link sync, which is slow on a loaded machine.
describe("a loan's down payment and prepayments at the bank", { timeout: 60_000 }, () => {
  let loan = 0;
  let sent = 0;

  beforeEach((ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    for (const d of DAYS) {
      db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?) ON CONFLICT DO UPDATE SET clp_per_uf = excluded.clp_per_uf`).run(d, UF);
    }
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('1994-01-10', 400)`).run();
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES ('1994-01-10', 440)`).run();
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', '1994-01-10', 1.1, 'vitest')`).run();
  });
  afterEach(() => {
    if (db.inTransaction) db.exec("ROLLBACK");
    clearAggregationCache();
  });

  const debits = (rows: [date: string, amount: number, text?: string][]) => {
    sent += 1;
    const r = receiveIngest(
      bankAccountMovementsKind.kind,
      {
        account: { issuer: "santander", product: "checking", currency: "clp" },
        movements: rows.map(([date, amount, text]) => ({ date, description: text ?? TEXT, currency: "clp", amount: -amount, document_no: null, wire_reference: null })),
        rejected_rows: [],
      },
      { source: { channel: "file", ref: `vitest-cap-${sent}.xlsx`, fetched_at: "1994-04-01T15:00:00-03:00" } }
    );
    expect(r.status).toBe("applied");
  };
  const property = (paid: number) => {
    const made = createPropertyByHand({
      name: "Vitest Capital",
      opened_on: "1994-01-10",
      appraisal_currency: "uf",
      appraisal: 3000,
      loan: { name: "Vitest Capital Banco", currency: "uf", payment_currency: "clp", balance_loan: 2000, equity_paid_pay: paid, payment_terms: { payment_type: "variable", cuota_day: 11 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
    loan = made.loan_account_id ?? 0;
  };
  const sync = () => {
    clearAggregationCache();
    syncExpenseLinksNow();
    clearAggregationCache();
    return loanCapitalPayments(loan, bankLines());
  };
  const answer = (id: string | undefined, what: "confirm" | "refuse") => {
    answerLoanCapitalSuggestion(loan, id ?? "", what, bankLines());
    return sync();
  };
  const condition = () => openAppMessageKeys("loan-capital-to-confirm:").includes(loanCapitalConditionKey(loan));
  const links = () => db.prepare(`SELECT link_source, depto_cuota, payment_clp FROM flow_links WHERE depto_cuota IS NOT NULL ORDER BY payment_clp`).all();
  const feeOf = (d: { fee: { value: number } | null }) => d.fee?.value ?? null;

  /** 100 UF of capital, simulated for 1994-01-20. */
  const SIMULATION: MortgagePrepaymentSimulationPayload = {
    lender: "metlife", credit_number: "CR-VITEST", quoted_on: "1994-01-20", kind: "partial", loan_currency: "uf", payment_currency: "clp",
    original_loan: 2000, capital_loan: 100, capital: 3_000_000, commission: 15_000, interest: 5_000, other: 0, unpaid: 0, total: 3_020_000,
  };
  const simulate = (over: Partial<MortgagePrepaymentSimulationPayload> = {}) =>
    receiveIngest(mortgagePrepaymentSimulationKind.kind, { ...SIMULATION, ...over }, { source: { channel: "email", ref: `<vitest-${(sent += 1)}@x>` } });

  it("links by itself the debits that add up to the down payment", () => {
    debits([["1994-01-10", 20_000_000], ["1994-01-11", 500_000]]);
    property(20_500_000);
    expect(sync().suggestions).toEqual([]);
    expect(links()).toEqual([
      { link_source: "auto", depto_cuota: "pie", payment_clp: 500_000 },
      { link_source: "auto", depto_cuota: "pie", payment_clp: 20_000_000 },
    ]);
    expect(condition()).toBe(false);
    // Planned again on every sync, with nothing changed.
    const before = links();
    sync();
    expect(links()).toEqual(before);
  });

  it("suggests a fit that assumes a bank fee, and learns the fee from its confirmation", () => {
    debits([["1994-01-10", 20_000_000 + FEE], ["1994-01-11", 500_000 + FEE]]);
    property(20_500_000);
    const [s, ...more] = sync().suggestions;
    expect(more).toEqual([]);
    expect(links()).toEqual([]);
    expect(condition()).toBe(true);
    expect(s?.options.map((o) => o.debits.map(feeOf))).toEqual([[FEE, FEE]]);

    const after = answer(s?.options[0]?.id, "confirm");
    expect(after.suggestions).toEqual([]);
    expect(after.linked.map((p) => [p.kind, p.debits.map(feeOf)])).toEqual([["down_payment", [FEE, FEE]]]);
    expect(condition()).toBe(false);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM flow_parts WHERE kind = 'bank_fee' AND amount_minor = ?`).get(FEE)).toEqual({ n: 2 });

    // The same fee on a prepayment is no assumption any more.
    simulate();
    debits([["1994-01-20", 3_020_000 + FEE]]);
    answer(sync().suggestions[0]?.options[0]?.id, "confirm");
    db.prepare(`DELETE FROM flow_links WHERE depto_cuota = 'prepago 1'`).run();
    db.prepare(`DELETE FROM loan_prepayment_ties`).run();
    expect(sync().suggestions).toEqual([]);
    expect(links()).toContainEqual({ link_source: "auto", depto_cuota: "prepago 1", payment_clp: 3_020_000 });
  });

  it("never picks between two sets of debits, and refuses them together", () => {
    debits([["1994-01-10", 20_500_000], ["1994-01-11", 20_500_000]]);
    property(20_500_000);
    const [s] = sync().suggestions;
    expect(s?.options).toHaveLength(2);
    expect(links()).toEqual([]);
    expect(answer(s?.options[0]?.id, "refuse").suggestions).toEqual([]);
    expect([links(), condition()]).toEqual([[], false]);
  });

  it("does not read money above one UF per debit, or a stranger's debit, as a fee", () => {
    debits([["1994-01-10", 20_500_000 + UF + 1], ["1994-01-11", 500_000 + FEE, "OTRO CARGO VITESTCAP"], ["1994-01-11", 20_000_000]]);
    property(20_500_000);
    expect(sync().suggestions).toEqual([]);
    expect(links()).toEqual([]);
  });

  it("completes a payment a person linked in part", () => {
    debits([["1994-01-10", 20_000_000 + FEE], ["1994-01-11", 500_000 + FEE]]);
    property(20_500_000);
    answer(sync().suggestions[0]?.options[0]?.id, "confirm");
    // As linked by hand before: the first debit alone, with no fee stated, and nothing known of the fee.
    const second = db.prepare(`SELECT flow_id FROM flow_links WHERE depto_cuota = 'pie' AND payment_clp = 500000`).get() as { flow_id: number };
    db.prepare(`DELETE FROM flow_links WHERE flow_id = ?`).run(second.flow_id);
    db.prepare(`DELETE FROM flow_parts WHERE kind = 'bank_fee'`).run();
    db.prepare(`UPDATE flow_links SET payment_clp = ?, amortization_clp = ? WHERE depto_cuota = 'pie'`).run(20_000_000 + FEE, 20_000_000 + FEE);
    const [s] = sync().suggestions;
    expect(s?.options.map((o) => o.debits.map((d) => [d.linked, feeOf(d)]))).toEqual([[[true, FEE], [false, FEE]]]);
    answer(s?.options[0]?.id, "confirm");
    expect(links()).toEqual([
      { link_source: "manual", depto_cuota: "pie", payment_clp: 500_000 },
      { link_source: "manual", depto_cuota: "pie", payment_clp: 20_000_000 },
    ]);
  });

  it("never links by itself a debit two payments want", () => {
    debits([["1994-01-10", 20_500_000]]);
    property(20_500_000);
    const first = loan;
    property(20_500_000);
    sync();
    expect(links()).toEqual([]);
    expect([first, loan].map((id) => loanCapitalPayments(id, bankLines()).suggestions.length)).toEqual([1, 1]);
  });

  it("waits with a prepayment paid as simulated while the cuotas before it are missing", () => {
    db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES ('1994-03-22', ?) ON CONFLICT DO NOTHING`).run(UF);
    simulate({ quoted_on: "1994-03-22" });
    debits([["1994-03-22", 3_020_000 + FEE]]);
    property(20_500_000);
    const [s] = sync().suggestions;
    expect(s?.split_ready).toBe(false);
    const [w] = answer(s?.options[0]?.id, "confirm").waiting;
    expect(w?.split_ready).toBe(false);
    expect(() => settleLoanPrepayment(loan, w?.debit.purchase_key ?? "", null)).toThrow(/are not in the ledger/);
    expect(deptoLedgerForLoan(loan)).toHaveLength(1);
  });

  it("takes a link back and does not make it again", () => {
    debits([["1994-01-10", 20_500_000]]);
    property(20_500_000);
    const [paid] = sync().linked;
    unlinkLoanCapitalDebit(loan, paid?.debits[0]?.purchase_key ?? "");
    expect([sync().linked, links()]).toEqual([[], []]);
  });

  it("stores a simulation once, with no loan on file", () => {
    expect(simulate().status).toBe("applied");
    expect(simulate().details).toMatchObject({ outcome: "on_file", loan_account_id: null });
    expect(() => simulate({ total: 3_000_000 })).toThrow(/add up/);
    loan = -1;
    syncExpenseLinksNow();
    expect(openAppMessageKeys("loan-capital-to-confirm:")).toEqual([]);
  });

  it("writes a prepayment paid on the simulated day at its total, once confirmed", () => {
    simulate();
    simulate({ kind: "total", capital_loan: 2000, capital: 60_000_000, total: 60_020_000 });
    debits([["1994-01-20", 3_020_000 + FEE]]);
    property(20_500_000);
    const [s] = sync().suggestions;
    expect([s?.simulation?.quoted_on, s?.split_ready, deptoLedgerForLoan(loan).length]).toEqual(["1994-01-20", true, 1]);
    const after = answer(s?.options[0]?.id, "confirm");
    expect(after.waiting).toEqual([]);
    expect(deptoLedgerForLoan(loan).at(-1)).toMatchObject({
      cuota: "prepago 1", occurred_on: "1994-01-20", pago_clp: 3_020_000, credito_restante_uf: 1900,
      amortizacion_ext_clp: 3_000_000, interes_clp: 5_000, prepayment_charge_clp: 15_000,
    });
    expect(after.linked.map((p) => p.debits.map(feeOf))).toEqual([[FEE]]);
  });

  it("stores a simulation whose rounded rows miss its total by some coins, and leaves its split to the lender", () => {
    expect(simulate({ total: 3_020_002 }).status).toBe("applied");
    debits([["1994-01-20", 3_020_002 + FEE]]);
    property(20_500_000);
    const [s] = sync().suggestions;
    expect(s?.split_ready).toBe(false);
    expect(answer(s?.options[0]?.id, "confirm").waiting).toHaveLength(1);
  });

  /** Paid two banking days late, for a little more. */
  const paidLate = () => {
    simulate();
    debits([["1994-01-24", 3_025_000 + FEE]]);
    property(20_500_000);
    const [s] = sync().suggestions;
    expect(s?.split_ready).toBe(false);
    const [w] = answer(s?.options[0]?.id, "confirm").waiting;
    expect(deptoLedgerForLoan(loan)).toHaveLength(1);
    return w?.debit.purchase_key ?? "";
  };
  const SPLIT = { capital: 3_000_000, interest: 10_000, charge: 15_000 };

  it("keeps a prepayment paid another day waiting, with its bank amount and no split", () => {
    const key = paidLate();
    expect(() => settleLoanPrepayment(loan, key, null)).toThrow(/not paid as the simulation says/);
    expect(() => settleLoanPrepayment(loan, key, 2000)).toThrow(/below the one before/);
    expect(() => settleLoanPrepayment(loan, key, 1500)).toThrow(/does not explain/);
    expect(() => settleLoanPrepayment(loan, key, 1900, { ...SPLIT, capital: 2_000_000 })).toThrow(/does not pay/);
    // A cuota after it would start from the wrong balance; one before it would not.
    expect(prepaymentMissingBefore(loan, "1994-01-23")).toBeNull();
    expect(prepaymentMissingBefore(loan, "1994-02-10")).toMatch(/enter the balance/);
  });

  const statement = (balance: number, history: MortgageLenderStatementPayload["history"]) => {
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'lender_pattern', 'METLIFE')`).run(loan);
    clearAggregationCache();
    return receiveIngest(
      "mortgage.lender_statement",
      {
        lender: "metlife", credit_number: "CR-VITEST", read_at: "1994-02-15T10:00:00-03:00", pending: [], history,
        credit: { balance_uf: balance, original_debt_uf: null, total_cuotas: null, last_paid_cuota: null, last_paid_on: null, last_paid_pesos: null },
      } satisfies MortgageLenderStatementPayload,
      { source: { channel: "web_session", ref: "vitest-cap" } }
    );
  };

  /** A person's yes to the capital the app worked out. */
  const confirmProposal = (capital: number) => answerCapitalProposal(loan, { id: loanFillStop(loan)?.proposal?.id ?? "", proposed_loan: capital, capital_loan: capital });

  it("proposes the capital by the lender's next statement, and writes it on a yes", () => {
    paidLate();
    expect(statement(1900, []).status).toBe("applied");
    expect(deptoLedgerForLoan(loan)).toHaveLength(1);
    confirmProposal(100);
    expect(deptoLedgerForLoan(loan).map((r) => [r.cuota, r.credito_restante_uf])).toEqual([["pie", 2000], ["prepago 1", 1900]]);
  });

  it("proposes the capital by the balance the next cuota started from", () => {
    paidLate();
    const r = statement(1890, [
      {
        cuota: 1, due_on: "1994-02-10", status: "paid", paid_on: "1994-02-10", amortization_pesos: 300_000, extra_amortization_pesos: 0,
        interest_pesos: 100_000, default_interest_pesos: 0, collection_fee_pesos: 0, total_pesos: 410_000,
        insurance: { fire_uf: 0.2, life_uf: 0.1333, other_uf: null, fire_pesos: 6_000, life_pesos: 4_000, other_pesos: 0 },
      },
    ]);
    expect(r.conflicts ?? []).toEqual([]);
    expect(deptoLedgerForLoan(loan)).toHaveLength(1);
    confirmProposal(100);
    expect(deptoLedgerForLoan(loan).map((x) => [x.cuota, x.credito_restante_uf])).toEqual([["pie", 2000], ["prepago 1", 1900], ["1", 1890]]);
  });

  it("places a prepayment before the cuota paid the same day that started from its balance", () => {
    const key = paidLate();
    settleLoanPrepayment(loan, key, 1900, SPLIT);
    // Both on one day, the cuota already on file: the prepayment is written again under it.
    const read = statement(1890, [
      {
        cuota: 1, due_on: "1994-02-10", status: "paid", paid_on: "1994-02-10", amortization_pesos: 300_000, extra_amortization_pesos: 0,
        interest_pesos: 100_000, default_interest_pesos: 0, collection_fee_pesos: 0, total_pesos: 410_000,
        insurance: { fire_uf: 0.2, life_uf: 0.1333, other_uf: null, fire_pesos: 6_000, life_pesos: 4_000, other_pesos: 0 },
      },
    ]);
    expect(read.conflicts ?? []).toEqual([]);
    db.prepare(`UPDATE movements SET occurred_on = '1994-01-24' WHERE id IN (SELECT movement_id FROM loan_payments WHERE loan_account_id = ? AND cuota = '1')`).run(loan);
    const prepaid = db.prepare(`SELECT movement_id FROM loan_payments WHERE loan_account_id = ? AND cuota = 'prepago 1'`).all(loan) as { movement_id: number }[];
    const { flow_id: flow, simulation_id: simulation } = db.prepare(`SELECT flow_id, simulation_id FROM loan_prepayment_ties`).get() as { flow_id: number; simulation_id: number };
    deleteMovements(prepaid.map((p) => p.movement_id));
    db.prepare(`INSERT INTO loan_prepayment_ties (flow_id, loan_account_id, simulation_id) VALUES (?, ?, ?)`).run(flow, loan, simulation);
    settleLoanPrepayment(loan, key, 1900, SPLIT);
    expect(deptoLedgerForLoan(loan).map((x) => x.cuota)).toEqual(["pie", "prepago 1", "1"]);
  });

  it("writes the lender's balance and split when both are stated", () => {
    const key = paidLate();
    settleLoanPrepayment(loan, key, 1900, SPLIT);
    const after = sync();
    expect(after.waiting).toEqual([]);
    expect(deptoLedgerForLoan(loan).at(-1)).toMatchObject({ pago_clp: 3_025_000, credito_restante_uf: 1900, interes_clp: 10_000 });
    expect(after.linked[0]?.debits.map(feeOf)).toEqual([FEE]);
  });

  it("keeps a balance without inventing its split, and takes the split later", async () => {
    const key = paidLate();
    expect(() => settleLoanPrepayment(loan, key, 1500)).toThrow(/does not explain/);
    settleLoanPrepayment(loan, key, 1900);
    expect(deptoLedgerForLoan(loan).at(-1)).toMatchObject({
      cuota: "prepago 1", credito_restante_uf: 1900, amortizacion_ext_clp: null, interes_clp: null, interes_oculto_clp: null,
    });
    expect(listMortgageExtraPayments(loan)).toEqual([]);
    expect(sync().waiting).toMatchObject([{ balance_on_file: true }]);
    // The property page draws it by what the balance fell.
    const glance = (await buildAccountDetailBundle(deptoPropertyIdOfAccount(loan)!, "clp", "monthly"))?.depto_glance;
    expect(glance?.kind === "property" && glance.property.value.prepagos).toEqual([{ date: "1994-01-24", amount_loan: 100 }]);

    settleLoanPrepayment(loan, key, null, SPLIT);
    expect(sync().waiting).toEqual([]);
    expect(deptoLedgerForLoan(loan)).toHaveLength(2);
    expect(deptoLedgerForLoan(loan).at(-1)).toMatchObject({ cuota: "prepago 1", pago_clp: 3_025_000, credito_restante_uf: 1900, amortizacion_ext_clp: 3_000_000 });
    expect(listMortgageExtraPayments(loan)).toMatchObject([{ amortization_clp: 3_000_000 }]);
  });

  it("takes a written prepayment back with its ledger row", () => {
    const key = paidLate();
    settleLoanPrepayment(loan, key, 1900, SPLIT);
    unlinkLoanCapitalDebit(loan, key);
    const after = sync();
    expect([after.linked, after.waiting, after.suggestions]).toEqual([[], [], []]);
    expect(deptoLedgerForLoan(loan)).toHaveLength(1);
  });
});

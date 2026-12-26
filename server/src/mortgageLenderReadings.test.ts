import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mortgageLenderStatementKind, type MortgageLenderStatementApplyDetails, type MortgageLenderStatementPayload } from "nw-tracker-contracts";
import { propertyLoanPairs } from "./accountRoles.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { receiveIngest } from "./ingestHandlers.js";
import { mortgageLenderWaitingConditionKey } from "./mortgageLenderConditions.js";
import { planLoanFill, takeLendersFigures } from "./loanFillForward.js";
import { setLoanFields } from "./mortgageCompleteness.js";
import { readingOfStatement } from "./mortgageWaitingReadings.js";
import { applyWaitingLenderReadings, mortgageHistoryOnFile } from "./mortgageLenderReadings.js";
import { metlifeReadInputs } from "./mortgageLenderQuotes.js";
import { commitMortgagePayment } from "./mortgagePaymentCreate.js";
import { createPropertyByHand } from "./realEstateSetup.js";

/** A loan created by hand and its lender's portal, all synthetic and far in the past; every test is rolled back. */
const UF = 40_000;
const CREDIT = "VITEST-LR-1";
const CONDITION = mortgageLenderWaitingConditionKey("metlife", CREDIT);

type History = MortgageLenderStatementPayload["history"][number];
/** Cuota `n`, paid in month n of 1993: 10 UF of capital, 300.000 of interest, 44.000 of insurance. */
const paidOn = (n: number) => `1993-${String(n).padStart(2, "0")}-11`;
const paid = (n: number, over: Partial<History> = {}): History => ({
  cuota: n, due_on: `1993-${String(n + 1).padStart(2, "0")}-10`, status: "paid", paid_on: paidOn(n),
  amortization_pesos: 10 * UF, extra_amortization_pesos: 0, interest_pesos: 300_000, default_interest_pesos: 0, collection_fee_pesos: 0,
  total_pesos: 10 * UF + 344_000,
  insurance: { fire_uf: 1, life_uf: 0.1, other_uf: null, fire_pesos: 40_000, life_pesos: 4_000, other_pesos: 0 },
  ...over,
});
/** The portal after cuota `last`, listing it and the two before; the loan owed 2000 UF before cuota 1. */
const reading = (last: number, history = [paid(last), paid(last - 1), paid(last - 2)]): MortgageLenderStatementPayload => ({
  lender: "metlife", credit_number: CREDIT, read_at: `${paidOn(last).slice(0, 8)}12T10:00:00-03:00`,
  credit: { balance_uf: 2000 - 10 * last, original_debt_uf: null, total_cuotas: 360, last_paid_cuota: last, last_paid_on: paidOn(last), last_paid_pesos: 744_000 },
  pending: [], history,
});

describe("a lender's readings and a loan created by hand", { timeout: 60_000 }, () => {
  beforeEach((ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    for (let n = 1; n <= 9; n += 1) {
      for (const day of [paidOn(n), `1993-0${n}-05`]) {
        db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?) ON CONFLICT DO UPDATE SET clp_per_uf = excluded.clp_per_uf`).run(day, UF);
      }
    }
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('1993-01-01', 400)`).run();
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES ('1993-01-01', 440)`).run();
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', '1993-01-01', 1.1, 'vitest')`).run();
  });
  afterEach(() => {
    if (db.inTransaction) db.exec("ROLLBACK");
    clearAggregationCache();
  });

  const send = (p: MortgageLenderStatementPayload) => {
    const r = receiveIngest(mortgageLenderStatementKind.kind, p, { source: { channel: "web_session", ref: p.read_at } });
    return { status: r.status, details: r.details as unknown as MortgageLenderStatementApplyDetails };
  };
  const property = (openedOn: string, balance: number, name = "Vitest Reading") => {
    const loan = createPropertyByHand({
      name, opened_on: openedOn, appraisal_currency: "uf", appraisal: 3000,
      loan: { name: `${name} Banco`, currency: "uf", payment_currency: "clp", balance_loan: balance, equity_paid_pay: 40_000_000, payment_terms: { payment_type: "variable", cuota_day: 11, minimum_extra_cuotas: 3 } },
    }).loan_account_id ?? 0;
    return loan;
  };
  const ledger = (loan: number) => deptoLedgerForLoan(loan).map((r) => [r.cuota, r.occurred_on, r.pago_clp, r.amortizacion_clp, r.credito_restante_uf]);
  const conditions = () => {
    syncExpenseLinksNow();
    return openAppMessageKeys("mortgage-lender-waiting:");
  };
  const reason = () => (db.prepare(`SELECT waiting_reason AS r FROM mortgage_lender_readings WHERE applied_at IS NULL ORDER BY id DESC LIMIT 1`).get() as { r: string } | undefined)?.r;
  const byHand = (loan: number, n: number, cuota: string, interest = 300_000) =>
    commitMortgagePayment(loan, {
      occurred_on: paidOn(n), pago_clp: 744_000, interes_clp: interest, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota,
      min_uf: null, max_uf: null, amortizacion_ext_clp: 0, credito_restante_uf: null,
    });

  const FILLED = [
    ["pie", "1993-03-05", 40_000_000, null, 1980],
    ["3", paidOn(3), 744_000, 400_000, 1970],
    ["4", paidOn(4), 744_000, 400_000, 1960],
    ["5", paidOn(5), 744_000, 400_000, 1950],
  ];

  it("keeps the reading with no loan on file, says what to create, and fills the loan once it is", () => {
    const first = send(reading(5));
    expect(first.status).toBe("applied");
    expect(first.details.waiting_for_loan).toContain("owed 1980 UF before cuota 3");
    expect(conditions()).toEqual([CONDITION]);
    // The portal is one to read once the person turned it on, and the waiting reading says what was paid.
    db.prepare(`INSERT INTO source_switches (source, enabled, reported_at) VALUES ('metlife', 0, '1993-06-12') ON CONFLICT(source) DO UPDATE SET enabled = 0`).run();
    expect(metlifeReadInputs().quoteDays).toBeNull();
    db.prepare(`UPDATE source_switches SET enabled = 1 WHERE source = 'metlife'`).run();
    expect(metlifeReadInputs()).toMatchObject({ quoteDays: { stated_until: "1993-06-10" }, ledgerLastDueMonth: "1993-06" });
    const loan = property("1993-03-05", 1980);
    expect(ledger(loan)).toEqual(FILLED);
    expect(conditions()).toEqual([]);
    expect(reason()).toBeUndefined();
    // From here on the credit number names the loan.
    expect(send(reading(6)).details.paid.map((p) => p.outcome)).toEqual(["matches", "matches", "written"]);
    expect(metlifeReadInputs().quoteDays).toEqual({ cuota_day: 11 });
  });

  it("gives the same ledger when the loan came first", () => {
    const loan = property("1993-03-05", 1980);
    expect(send(reading(5)).details.paid.map((p) => p.outcome)).toEqual(["written", "written", "written"]);
    expect(ledger(loan)).toEqual(FILLED);
  });

  it("marks the balances it worked out, and the lender's own replaces one when a reading states it", () => {
    const loan = property("1993-03-05", 1980);
    send(reading(5));
    const balances = () =>
      db
        .prepare(`SELECT cuota, balance_after_minor AS balance, balance_derived AS derived FROM loan_payments WHERE loan_account_id = ? AND leg = 'loan' ORDER BY movement_id`)
        .all(loan) as { cuota: string; balance: number; derived: number }[];
    const [three, four, five] = balances().filter((r) => ["3", "4", "5"].includes(r.cuota));
    expect([three, four, five].map((r) => r?.derived)).toEqual([1, 1, 0]);
    // An earlier reading that arrives late states the balance after cuota 4, a rounding away.
    const late = reading(4, [paid(4), paid(3)]);
    expect(send({ ...late, credit: { ...late.credit, balance_uf: 1960.0004 } }).status).toBe("applied");
    expect(ledger(loan).find((r) => r[0] === "4")?.[4]).toBe(1960.0004);
    expect(balances().find((r) => r.cuota === "4")?.derived).toBe(0);
    expect(balances().find((r) => r.cuota === "3")).toEqual(three);
    // Stated now: another figure is a difference, not a correction.
    expect(send({ ...late, read_at: "1993-04-13T10:00:00-03:00", credit: { ...late.credit, balance_uf: 1960.0009 } }).status).toBe("conflict");
  });

  it("applies every waiting reading, oldest first, and leaves out what was paid before the loan opens", () => {
    send(reading(4));
    send(reading(6));
    const loan = property("1993-04-05", 1970);
    expect(ledger(loan).map((r) => [r[0], r[4]])).toEqual([["pie", 1970], ["4", 1960], ["5", 1950], ["6", 1940]]);
  });

  it("waits while the ledger does not reach the lender's first cuota, and goes on from the cuota a person logs", () => {
    const loan = property("1993-02-05", 1990);
    const before = ledger(loan);
    expect(send(reading(5)).details.waiting_for_loan).toBeDefined();
    expect(ledger(loan)).toEqual(before);
    expect(conditions()).toEqual([CONDITION]);
    byHand(loan, 2, "1");
    applyWaitingLenderReadings();
    expect(ledger(loan).map((r) => [r[0], r[4]])).toEqual([["pie", 1990], ["1", 1980], ["3", 1970], ["4", 1960], ["5", 1950]]);
    expect(conditions()).toEqual([]);
  });

  it("never writes over a cuota logged by hand: an equal one stands under its own number, a different one stops the reading", () => {
    const loan = property("1993-03-05", 1980);
    byHand(loan, 3, "1");
    const rows = () => db.prepare(`SELECT * FROM loan_payments WHERE loan_account_id = ? AND origin = 'manual' ORDER BY movement_id`).all(loan);
    const logged = rows();
    db.exec("SAVEPOINT vitest_equal");
    expect(send(reading(5)).details.paid.map((p) => p.outcome)).toEqual(["matches", "written", "written"]);
    expect(rows()).toEqual(logged);
    expect(ledger(loan).map((r) => r[0])).toEqual(["pie", "1", "4", "5"]);
    db.exec("ROLLBACK TO vitest_equal");
    db.exec("RELEASE vitest_equal");
    clearAggregationCache();

    // The lender splits the same payment otherwise.
    const other = paid(3, { interest_pesos: 290_000, amortization_pesos: 410_000 });
    const before = ledger(loan);
    expect(send(reading(5, [paid(5), paid(4), other])).details.waiting_for_loan).toContain("cuota 3 principal");
    expect(ledger(loan)).toEqual(before);
    expect(rows()).toEqual(logged);
  });

  it("of a fixed payment typed whole, compares the capital as one sum and takes the lender's split of it", () => {
    const loan = property("1993-03-05", 1980);
    setLoanFields(loan, { payment_type: "fixed", minimum_extra_cuotas: null, agreed_payment_loan: 18.6 });
    commitMortgagePayment(loan, { occurred_on: paidOn(3), pago_clp: 744_000, interes_clp: 300_000, incendio_clp: 40_000, desgravamen_clp: 4_000, cuota: "3" });
    const split = (extra: number, over: Partial<History> = {}) => paid(3, { amortization_pesos: 400_000 - extra, extra_amortization_pesos: extra, ...over });
    const legs = () =>
      db.prepare(`SELECT leg, origin, principal_minor, extra_principal_minor, balance_after_minor FROM loan_payments WHERE loan_account_id = ? AND cuota = '3' ORDER BY leg`).raw().all(loan);
    expect(legs()).toEqual(["loan", "property"].map((leg) => [leg, "manual", 400_000, null, 19_700_000]));
    // What the pages read of the payment follows its split, the rest of it as it was.
    const parts = () =>
      db.prepare(`SELECT f.kind, f.amount_minor FROM flow_parts f JOIN movements m ON m.flow_id = f.flow_id JOIN loan_payments p ON p.movement_id = m.id
                  WHERE p.loan_account_id = ? AND p.cuota = '3' AND p.leg = 'property' ORDER BY f.kind`).raw().all(loan);
    const others = [["insurance_fire", 40_000], ["insurance_life", 4_000], ["interest", 300_000]];
    expect(parts()).toEqual([...others, ["principal", 400_000]]);
    // Another sum is a conflict, as on any loan.
    const more = split(100_000, { amortization_pesos: 310_000, interest_pesos: 290_000 });
    expect(send(reading(5, [paid(5), paid(4), more])).details.waiting_for_loan).toContain("cuota 3 principal with extra: lender 410000, ledger 400000");
    expect(legs()[0]).toEqual(["loan", "manual", 400_000, null, 19_700_000]);
    db.prepare(`DELETE FROM mortgage_lender_readings`).run();

    const same = reading(5, [paid(5), paid(4), split(100_000)]);
    expect(send(same).details.paid.map((p) => p.outcome)).toEqual(["matches", "written", "written"]);
    const taken = ["loan", "property"].map((leg) => [leg, "manual", 300_000, 100_000, 19_700_000]);
    expect(legs()).toEqual(taken);
    expect(parts()).toEqual([["extra_principal", 100_000], ...others, ["principal", 300_000]]);
    // Read again, nothing changes; and the walk, which plans before it writes, takes a split the same way.
    expect(send({ ...same, read_at: "1993-05-13T10:00:00-03:00" }).status).toBe("applied");
    expect(legs()).toEqual(taken);
    const walked = [readingOfStatement(reading(5, [paid(5), paid(4), split(150_000)]))];
    expect(planLoanFill(loan, walked).stop).toBeNull();
    expect(legs()).toEqual(taken);
    takeLendersFigures(loan, walked);
    expect(legs()[1]).toEqual(["property", "manual", 250_000, 150_000, 19_700_000]);
    // On a variable loan the person's split came from the minimum: a different one is still a conflict.
    setLoanFields(loan, { payment_type: "variable" });
    expect(send({ ...same, read_at: "1993-05-14T10:00:00-03:00" }).status).toBe("conflict");
  });

  it("does not read the portal of a loan whose cuota day nobody stated, and asks for it", () => {
    const loan = property("1993-03-05", 1980);
    send(reading(5));
    const asked = () => {
      syncExpenseLinksNow();
      return openAppMessageKeys("mortgage-cuota-day-missing:");
    };
    expect(asked()).toEqual([]);
    setLoanFields(loan, { cuota_day: null });
    expect(metlifeReadInputs().quoteDays).toBeNull();
    expect(asked()).toEqual([`mortgage-cuota-day-missing:${loan}`]);
    setLoanFields(loan, { cuota_day: 5 });
    expect(asked()).toEqual([]);
    expect(metlifeReadInputs().quoteDays).toEqual({ cuota_day: 5 });
    // A second loan of the same lender is asked for its own.
    const other = property("1993-03-05", 1500, "Vitest Reading Two");
    db.prepare(`INSERT INTO loan_lender_credits (loan_account_id, lender, credit_number) VALUES (?, 'metlife', 'VITEST-LR-2')`).run(other);
    setLoanFields(other, { cuota_day: null });
    expect(asked()).toEqual([`mortgage-cuota-day-missing:${other}`]);
  });

  describe("the whole history", () => {
    const DEBT = 2000;
    const grace = paid(1, {
      amortization_pesos: 0, interest_pesos: 0, total_pesos: 0,
      insurance: { fire_uf: null, life_uf: null, other_uf: null, fire_pesos: 0, life_pesos: 0, other_pesos: 0 },
    });
    /** Cuota 1 of grace, then cuotas 2 to `last`; `lent` above what they explain is a prepayment they leave out. */
    const whole = (last: number, lent: number, over: Partial<Record<number, Partial<History>>> = {}): MortgageLenderStatementPayload => {
      const p = reading(last, [...Array.from({ length: last - 1 }, (_, i) => paid(i + 2, over[i + 2])), grace]);
      return { ...p, credit: { ...p.credit, balance_uf: DEBT - 10 * (last - 1), original_debt_uf: lent, granted_on: "1993-01-05" } };
    };
    const outcomes = (d: MortgageLenderStatementApplyDetails) => d.paid.map((p) => [p.cuota, p.outcome]);

    it("fills a loan opened with what the lender lent, a month of grace paying nothing", () => {
      expect(send(whole(9, DEBT)).details.waiting_for_loan).toContain("owed 2000 UF before cuota 2");
      const loan = property("1993-01-05", DEBT);
      expect(ledger(loan).map((r) => [r[0], r[4]])).toEqual([["pie", 2000], ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), 2010 - 10 * n])]);
      expect(outcomes(send({ ...whole(9, DEBT), read_at: "1993-09-13T10:00:00-03:00" }).details)).toEqual([[1, "nothing_paid"], ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => [n, "matches"])]);
    });

    it("gives no first balance worked back past prepayments the lender does not list, and writes none", () => {
      const p = whole(9, DEBT + 500);
      const waits = send(p).details.waiting_for_loan;
      expect(waits).toContain("lent 2500 UF, and its cuotas leave 500 UF");
      expect(waits).toContain("If none came after 1993-04-11, the loan owed 1980 UF before cuota 4");
      // The balance the chain would give before the first cuota is not the loan's.
      expect(ledger(property("1993-01-05", DEBT))).toHaveLength(1);
      expect(ledger(property("1993-04-05", 1980, "Vitest Reading Later")).map((r) => r[0])).toEqual(["pie", "4", "5", "6", "7", "8", "9"]);
    });

    it("keeps the lender's parts of a row short of its own total, and says so", () => {
      send(whole(4, DEBT, { 3: { total_pesos: 750_000, unexplained_pesos: 6_000 } }));
      const loan = property("1993-01-05", DEBT);
      const row = db
        .prepare(`SELECT principal_minor AS principal, interest_minor AS interest, balance_after_minor / 10000.0 AS balance, parts_difference_reason AS reason FROM loan_payments WHERE loan_account_id = ? AND cuota = '3' AND leg = 'loan'`)
        .get(loan);
      expect(row).toEqual({ principal: 400_000, interest: 300_000, balance: 1980, reason: "the lender's own row is short of its total" });
    });

    it("takes the pesos a row leaves unexplained where the ledger has them, all in one part, and no others", () => {
      const loan = property("1993-03-05", 1980);
      byHand(loan, 3, "3", 300_000);
      const short = (interest: number, unexplained: number) => [paid(5), paid(4), paid(3, { interest_pesos: interest, unexplained_pesos: unexplained })];
      expect(send(reading(5, short(240_000, 60_000))).details.paid[0]).toMatchObject({ cuota: 3, outcome: "matches" });
      const other = { ...reading(5, short(230_000, 70_000)), read_at: "1993-05-13T10:00:00-03:00" };
      expect(send(other).status).toBe("applied");
      const apart = [paid(5), paid(4), paid(3, { amortization_pesos: 370_000, interest_pesos: 260_000, unexplained_pesos: 70_000 })];
      expect(send({ ...other, read_at: "1993-05-14T10:00:00-03:00", history: apart }).status).toBe("conflict");
    });

    it("says up to when the cuotas are on file: the whole history once, then only what came after", () => {
      expect(mortgageHistoryOnFile({ lender: "metlife" })).toEqual({ paid_through: null });
      send(reading(4));
      expect(mortgageHistoryOnFile({ lender: "metlife" })).toEqual({ paid_through: null });
      send(whole(5, DEBT));
      expect(mortgageHistoryOnFile({ lender: "metlife" })).toEqual({ paid_through: paidOn(5) });
      send({ ...reading(6), credit: { ...reading(6).credit, balance_uf: DEBT - 50 } });
      expect(mortgageHistoryOnFile({ lender: "metlife" })).toEqual({ paid_through: paidOn(6) });
    });
  });

  it("applies to none when two loans fit", () => {
    const loans = [property("1993-03-05", 1980), property("1993-03-05", 1980, "Vitest Reading Twin")];
    expect(send(reading(5)).details.waiting_for_loan).toContain("more than one loan");
    for (const loan of loans) expect(ledger(loan)).toHaveLength(1);
  });
});

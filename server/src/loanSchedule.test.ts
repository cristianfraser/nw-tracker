import { describe, expect, it } from "vitest";
import type { DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { chargedOutsideBalance, graceProposal, requireGraceFits } from "./loanGraceProposal.js";
import { monthlyRateOfAnnual } from "./loanRate.js";
import { chargedBase, cuotasLeft, firstPaidCuota, interestOnlyOutside, lastCuotaNumber, owedAfterRows, owedOutside } from "./loanSchedule.js";
import { annuityPayment } from "./mortgageScenarioPayments.js";

const NUMBERED = { term_cuotas: 180, grace_cuotas: 5, first_cuota_number: 6 };
const RESTARTED = { ...NUMBERED, first_cuota_number: 1 };
const PLAIN = { term_cuotas: 180, grace_cuotas: 0, first_cuota_number: null };

describe("a loan's schedule", () => {
  it("has the same cuotas left whichever way the lender numbers them, and the term's last one last", () => {
    for (const month of [6, 7, 100, 180]) {
      expect(cuotasLeft(NUMBERED, month)).toBe(181 - month);
      expect(cuotasLeft(RESTARTED, month - 5)).toBe(181 - month);
    }
    expect([NUMBERED, RESTARTED, PLAIN].map(lastCuotaNumber)).toEqual([180, 175, 180]);
    expect(cuotasLeft(RESTARTED, 176)).toBe(0);
  });

  it("says nothing while something is not stated, and takes 0 as stated", () => {
    expect(firstPaidCuota({ grace_cuotas: null, first_cuota_number: 1 })).toBeNull();
    expect(firstPaidCuota({ grace_cuotas: 5, first_cuota_number: null })).toBeNull();
    expect(cuotasLeft({ ...PLAIN, term_cuotas: null }, 1)).toBeNull();
    expect(chargedBase(900, { charged_outside_balance: null })).toBeNull();
    expect(chargedBase(900, { charged_outside_balance: 0 })).toBe(900);
  });

  it("owes the amount outside the balance from the first cuota until nothing is owed", () => {
    const row = (cuota: string, credito_restante_uf: number | null) => ({ cuota, credito_restante_uf, loan_currency: "uf" });
    const terms = { ...NUMBERED, charged_outside_balance: 7.25, outside_balance_owed: "owed" as const };
    const rows = [row("pie", 1000), row("6", 1010), row("prepago 1", 810), row("7", null), row("8", 0)];
    expect(owedAfterRows(rows, terms)).toEqual([1000, 1017.25, 817.25, null, 0]);
    // Opened after its first cuota, it owes it from the opening.
    expect(owedAfterRows([row("pie", 1000), row("9", 990)], terms)).toEqual([1007.25, 997.25]);
    // Charged on is not owed: until somebody says it is, the debt is the lender's balance.
    for (const other of [{ charged_outside_balance: null }, { outside_balance_owed: null }, { outside_balance_owed: "not_owed" as const }]) {
      expect(owedAfterRows(rows, { ...terms, ...other })).toEqual([1000, 1010, 810, null, 0]);
    }
  });

  it("asks whether the amount is owed only when there is one", () => {
    const of = (charged_outside_balance: number | null, outside_balance_owed: "owed" | "not_owed" | null) => ({ charged_outside_balance, outside_balance_owed });
    expect([of(null, null), of(0, null), of(7.25, null), of(7.25, "owed"), of(7.25, "not_owed")].map(owedOutside)).toEqual([null, 0, null, 7.25, 0]);
    expect([of(7.25, null), of(7.25, "owed"), of(7.25, "not_owed")].map(interestOnlyOutside)).toEqual([0, 0, 7.25]);
  });
});

/** A ledger whose lender charges on `outside` more than the balance it states, from `first` on. */
function chargedLedger(outside: number, first: number, last: number, cuotas = 6, rate = 0.036): DeptoMortgageSheetRow[] {
  const i = monthlyRateOfAnnual(rate);
  const round = (n: number) => Math.round(n * 1e4) / 1e4;
  const base = { loan_currency: "uf", payment_currency: "clp", uf_clp_day: 40_000 };
  const rows: unknown[] = [{ ...base, cuota: "pie", occurred_on: "2001-01-20", credito_restante_uf: 1500 }];
  let balance = 1520;
  for (let k = 0; k < cuotas; k++) {
    const number = first + k;
    const interes_uf = round((balance + outside) * i);
    const minimum = annuityPayment(balance + outside, i, last - number + 1);
    const amortizacion_uf = round(minimum - interes_uf);
    balance = round(balance - amortizacion_uf);
    const month = first === 1 ? 2 + k : number + 1;
    rows.push({ ...base, cuota: String(number), occurred_on: `2001-${String(month).padStart(2, "0")}-08`, credito_restante_uf: balance, interes_uf, amortizacion_uf, min_uf: round(minimum + 0.4), total_seguros_uf: 0.4 });
  }
  return rows as DeptoMortgageSheetRow[];
}

describe("what a loan's page proposes of its grace", () => {
  const NONE = { annual_rate: 0.036, term_cuotas: 180, grace_cuotas: null, first_cuota_number: null, charged_outside_balance: null, outside_balance_owed: null };

  it("reads the months of grace off the first number, and the amount beyond the balance off what was charged", () => {
    const proposal = graceProposal(chargedLedger(7.25, 6, 180), NONE, "2001-01-20")!;
    expect(proposal.grace).toEqual({ cuotas: 5, first_cuota_number: 6 });
    expect(proposal.outside_balance).toMatchObject({ amount: { currency: "uf" }, cuotas: 5 });
    expect(proposal.outside_balance!.amount.value).toBeCloseTo(7.25, 1);
  });

  it("reads the same amount past a first cuota with interest taken off it and one charged as if a later prepayment were in", () => {
    const terms = { ...NONE, ...NUMBERED };
    const even = chargedLedger(7.25, 6, 180, 7);
    const odd = even.map((r) => {
      if (r.cuota === "6") return { ...r, interes_uf: r.interes_uf! * 0.4 };
      return r.cuota === "9" ? { ...r, interes_uf: r.interes_uf! * 0.8, min_uf: r.min_uf! * 0.8 } : r;
    });
    const read = chargedOutsideBalance(odd, terms)!;
    expect(read.cuotas).toBe(chargedOutsideBalance(even, terms)!.cuotas - 1);
    expect(Math.abs(read.amount - 7.25)).toBeLessThanOrEqual(read.tolerance);
  });

  it("proposes none of either for a plain loan, and only what is not stated", () => {
    const plain = chargedLedger(0, 1, 180);
    expect(graceProposal(plain, NONE, null)).toMatchObject({ grace: { cuotas: 0, first_cuota_number: 1 }, outside_balance: { amount: { value: 0 } } });
    expect(graceProposal(plain, { ...NONE, grace_cuotas: 0, charged_outside_balance: 0 }, null)).toBeNull();
    // A stated amount leaves its question until it is answered.
    const stated = { ...NONE, grace_cuotas: 0, charged_outside_balance: 7.25 };
    expect(graceProposal(plain, stated, null)).toEqual({ grace: null, outside_balance: null, owed_question: { value: 7.25, currency: "uf" } });
    expect(graceProposal(plain, { ...stated, outside_balance_owed: "not_owed" }, null)).toBeNull();
  });

  it("proposes nothing it cannot tell: a ledger opened later than the loan, a wrong rate, too few cuotas", () => {
    const ledger = chargedLedger(7.25, 6, 180);
    expect(graceProposal(ledger, NONE, "2000-06-01")?.grace ?? null).toBeNull();
    // The contract is of the month before the ledger's first day; a month later it is a ledger opened late.
    const opened = (day: string) => graceProposal([{ ...ledger[0]!, occurred_on: day }, ...ledger.slice(1)], NONE, null)?.grace ?? null;
    expect(opened("2001-03-02")).toEqual({ cuotas: 5, first_cuota_number: 6 });
    expect(opened("2001-04-02")).toBeNull();
    expect(chargedOutsideBalance(ledger, { ...NONE, ...NUMBERED, annual_rate: 0.05 })).toBeNull();
    expect(chargedOutsideBalance(ledger, { ...NONE, ...NUMBERED, annual_rate: null })).toBeNull();
    expect(chargedOutsideBalance(chargedLedger(7.25, 6, 180, 3), { ...NONE, ...NUMBERED })).toBeNull();
  });

  it("refuses numbers that cannot be true together", () => {
    const ledger = chargedLedger(0, 6, 180);
    expect(() => requireGraceFits(NUMBERED, ledger)).not.toThrow();
    expect(() => requireGraceFits(RESTARTED, ledger)).not.toThrow();
    expect(() => requireGraceFits({ ...NUMBERED, first_cuota_number: 5 }, ledger)).toThrow(/number 1, or 6/);
    expect(() => requireGraceFits({ ...NUMBERED, grace_cuotas: 7, first_cuota_number: 8 }, ledger)).toThrow(/cuota 6 is on file/);
    expect(() => requireGraceFits({ ...NUMBERED, grace_cuotas: 180, first_cuota_number: 1 }, ledger)).toThrow(/leave no cuota/);
  });
});

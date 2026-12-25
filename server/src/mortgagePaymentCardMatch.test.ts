import { describe, expect, it } from "vitest";
import { propertyLoanPairsWithLoan } from "./accountRoles.js";
import {
  CHECK_WINDOW_DAYS,
  checkMortgageCardMatches,
  mortgagePaymentCardMatchesFromLinks,
  type MortgageCardLine,
} from "./mortgagePaymentCardMatch.js";

function line(id: number, date: string, amount: number, flowId = 100 + id): MortgageCardLine & { flow_id: number } {
  return { source: "card", line_id: id, account_id: 9, account_name: "Card", date, merchant: "TOKU *METLIFE HIPOTECAR (T)", amount_clp: amount, flow_id: flowId };
}

describe("mortgagePaymentCardMatchesFromLinks", () => {
  it("pairs each cuota with the card line its link names, whatever the line's day", () => {
    const r = mortgagePaymentCardMatchesFromLinks(
      [
        { cuota: "31", paid_on: "2099-09-11", pago_clp: 526_013, payment_currency: "clp" },
        { cuota: "32", paid_on: "2099-10-11", pago_clp: 831_801, payment_currency: "clp" },
        { cuota: "33", paid_on: "2099-11-11", pago_clp: 831_801, payment_currency: "clp" },
      ],
      // Cuota 32's card charge is dated before the ledger day: the link (±14 days) pairs it.
      [line(1, "2099-09-11", 526_013), line(2, "2099-10-05", 831_801), line(3, "2099-10-20", 500_000)],
      new Map([
        ["31", 101],
        ["32", 102],
      ])
    );
    expect(r.payments.map((p) => [p.cuota, p.status, p.line?.line_id ?? null])).toEqual([
      ["31", "matched", 1],
      ["32", "matched", 2],
      ["33", "awaiting_card_line", null],
    ]);
    expect(r.unmatched_lines.map((l) => l.line_id)).toEqual([3]);
    expect(r.payments[0]!.line).not.toHaveProperty("flow_id");
  });

  it("a link that names no single bank line, a line two cuotas name, or a cuota several lines fit: ambiguous, never a throw", () => {
    const payments = [
      { cuota: "11", paid_on: "2099-02-10", pago_clp: 3_706_662, payment_currency: "clp" },
      { cuota: "12", paid_on: "2099-03-10", pago_clp: 3_706_662, payment_currency: "clp" },
    ];
    const statuses = (r: ReturnType<typeof mortgagePaymentCardMatchesFromLinks>) => r.payments.map((p) => [p.cuota, p.status, p.line?.line_id ?? null]);
    const noLine = mortgagePaymentCardMatchesFromLinks(payments, [line(1, "2099-02-10", 3_706_662)], new Map([["11", 999]]));
    expect(statuses(noLine)).toEqual([["11", "ambiguous", null], ["12", "awaiting_card_line", null]]);
    expect(noLine.unmatched_lines.map((l) => l.line_id)).toEqual([1]);
    const twoCuotas = mortgagePaymentCardMatchesFromLinks(payments, [line(1, "2099-02-10", 3_706_662)], new Map([["11", 101], ["12", 101]]));
    expect(statuses(twoCuotas)).toEqual([["11", "matched", 1], ["12", "ambiguous", null]]);
    const severalFit = mortgagePaymentCardMatchesFromLinks(payments, [line(1, "2099-02-10", 3_706_662)], new Map(), new Set(["12"]));
    expect(statuses(severalFit)).toEqual([["11", "awaiting_card_line", null], ["12", "ambiguous", null]]);
  });
});

describe("checkMortgageCardMatches", () => {
  it("passes on an empty ledger", () => {
    // The Vitest person rents (`testPerson` houses: []): no property/loan pair, so nothing to judge.
    expect(propertyLoanPairsWithLoan()).toEqual([]);
    const c = checkMortgageCardMatches("2099-01-01");
    expect(c).toEqual({ ok: true, report: [`No mortgage cuota or card line in the last ${CHECK_WINDOW_DAYS} days.`] });
  });
});

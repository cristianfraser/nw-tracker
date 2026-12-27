import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pairCardPayments, type CardPaymentEvidence, type CardPaymentMade } from "./cardPaymentPairing.js";

type P = CardPaymentMade & { settled: boolean };
const day = (d: number) => new Date(Date.UTC(2026, 10, d)).toISOString().slice(0, 10);
const paid = (d: number, settled = false): P => ({ currency: "clp", amount: 50_000, paid_on: day(d), settled });
const doc = (d: number, kind: CardPaymentEvidence["kind"] = "header", amount = 50_000): CardPaymentEvidence => ({
  kind, line_id: kind === "header" ? null : d, statement_id: 1, currency: "clp", amount, date: day(d),
});
const dayNo = (iso: string) => Number(iso.slice(8));

function pair(payments: P[], evidence: CardPaymentEvidence[]) {
  const r = pairCardPayments(payments, evidence);
  return {
    held: [...r.held].map(([p, e]) => [dayNo(p.paid_on), dayNo(e.date)]),
    left: [...r.left].map((p) => dayNo(p.paid_on)),
    ties: r.ties.map((t) => t.payments.map((p) => dayNo(p.paid_on))),
  };
}

describe("pairCardPayments", () => {
  it("a document holds the one payment that fits it", () => {
    expect(pair([paid(20)], [doc(21)])).toEqual({ held: [[20, 21]], left: [], ties: [] });
    // Before the payment's day, out of the window, or of other money: another payment's.
    for (const other of [doc(19), doc(26), doc(21, "header", 50_001)]) expect(pair([paid(20)], [other])).toEqual({ held: [], left: [20], ties: [] });
  });

  it("a document that prints a payment's day is that payment's", () => {
    expect(pair([paid(7), paid(9)], [doc(9)])).toEqual({ held: [[9, 9]], left: [7], ties: [] });
    expect(pair([paid(7), paid(9)], [doc(7), doc(9, "statement_line")])).toEqual({ held: [[7, 7], [9, 9]], left: [], ties: [] });
    // Unless that leaves a payment and a document of its money with nothing.
    expect(pair([paid(7), paid(9)], [doc(9), doc(13)])).toEqual({ held: [[7, 9], [9, 13]], left: [], ties: [] });
  });

  it("one document that fits payments of two days is a tie that leaves the later one", () => {
    expect(pair([paid(9), paid(7)], [doc(10)])).toEqual({ held: [[7, 10]], left: [9], ties: [[7, 9]] });
    // Payments of one day are interchangeable.
    expect(pair([paid(9), paid(9)], [doc(10)])).toEqual({ held: [[9, 10]], left: [9], ties: [] });
    // A second document of the money ends it.
    expect(pair([paid(9), paid(7)], [doc(10), doc(9)])).toEqual({ held: [[7, 10], [9, 9]], left: [], ties: [] });
  });

  it("a payment that plants no line takes its document first", () => {
    expect(pair([paid(7), paid(9, true)], [doc(10)])).toEqual({ held: [[9, 10]], left: [7], ties: [] });
  });

  const days = fc.array(fc.integer({ min: 1, max: 14 }), { maxLength: 6 });

  it("the payments left do not depend on the order, and one more payment leaves at most one more", () => {
    fc.assert(
      fc.property(days, days, fc.integer({ min: 1, max: 14 }), (ps, es, extra) => {
        const left = (payments: number[], documents: number[]) => pair(payments.map((d) => paid(d)), documents.map((d) => doc(d))).left.sort((a, b) => a - b);
        const before = left(ps, es);
        expect(left([...ps].reverse(), [...es].reverse())).toEqual(before);
        const after = left([...ps, extra], es);
        // Every payment left before is still left, and at most one more.
        for (const d of before) expect(after.splice(after.indexOf(d) >= 0 ? after.indexOf(d) : after.length, 1)).toEqual([d]);
        expect(after.length).toBeLessThanOrEqual(1);
        // One more document leaves only payments that were left.
        const fewer = left(ps, [...es, extra]);
        for (const d of fewer) expect(before.splice(before.indexOf(d) >= 0 ? before.indexOf(d) : before.length, 1)).toEqual([d]);
      }),
      { numRuns: 2000 }
    );
  });
});

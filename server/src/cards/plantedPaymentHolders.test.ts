import { describe, expect, it } from "vitest";
import { plantedPaymentHolders, type CardPaymentLineOnFile, type CardPaymentMade } from "./plantedPaymentHolders.js";

const paid = (paid_on: string, amount = 50_000): CardPaymentMade => ({ currency: "clp", amount, paid_on });
const line = (id: number, date: string, source: CardPaymentLineOnFile["source"] = "statement"): CardPaymentLineOnFile => ({ id, source, currency: "clp", amount: -50_000, date });

type Input = { planted: CardPaymentMade[]; others?: CardPaymentMade[]; lines?: CardPaymentLineOnFile[]; headers?: CardPaymentMade[] };
/** Each planted payment held, by the line's id or the header's day; and the days of the ambiguous ones. */
function holders(i: Input) {
  const r = plantedPaymentHolders({ others: [], lines: [], headers: [], ...i });
  return {
    held: r.held.map((h) => [h.payment.paid_on, "line" in h ? h.line.id : h.header.paid_on]),
    ambiguous: r.ambiguous.map((a) => a.payments.map((p) => p.paid_on)),
  };
}

describe("plantedPaymentHolders", () => {
  it("a header holds the one planted payment that fits it, and no second one", () => {
    expect(holders({ planted: [paid("2026-11-20")], headers: [paid("2026-11-21")] })).toEqual({ held: [["2026-11-20", "2026-11-21"]], ambiguous: [] });
    // Before the payment's day, out of the window, or of other money: another payment's.
    for (const header of [paid("2026-11-19"), paid("2026-11-26"), paid("2026-11-21", 50_001)]) {
      expect(holders({ planted: [paid("2026-11-20")], headers: [header] })).toEqual({ held: [], ambiguous: [] });
    }
  });

  it("the card's other payments take their line or header first", () => {
    const planted = [paid("2026-11-20")];
    const others = [paid("2026-11-19")];
    const headers = [paid("2026-11-21")];
    expect(holders({ planted, others, headers }).held).toEqual([]);
    expect(holders({ planted, others, headers, lines: [line(7, "2026-11-19", "listing")] }).held).toEqual([["2026-11-20", "2026-11-21"]]);
    expect(holders({ planted, others, headers, lines: [line(8, "2026-11-19"), line(9, "2026-11-20")] }).held).toEqual([["2026-11-20", 9]]);
  });

  it("two planted payments of different days and one header are for a person; as many headers as payments are not", () => {
    const planted = [paid("2026-11-18"), paid("2026-11-20")];
    expect(holders({ planted, headers: [paid("2026-11-21")] })).toEqual({ held: [], ambiguous: [["2026-11-18", "2026-11-20"]] });
    expect(holders({ planted, headers: [paid("2026-11-21"), paid("2026-11-19")] })).toEqual({
      held: [["2026-11-18", "2026-11-19"], ["2026-11-20", "2026-11-21"]],
      ambiguous: [],
    });
    // A line of the statement decides which payment is left.
    expect(holders({ planted, lines: [line(9, "2026-11-18")], headers: [paid("2026-11-21")] })).toEqual({
      held: [["2026-11-18", 9], ["2026-11-20", "2026-11-21"]],
      ambiguous: [],
    });
  });

  it("two planted payments of one day are interchangeable: the header holds the first", () => {
    const [a, b] = [paid("2026-11-20"), paid("2026-11-20")];
    const r = plantedPaymentHolders({ planted: [a!, b!], others: [], lines: [], headers: [paid("2026-11-20")] });
    expect(r.held).toHaveLength(1);
    expect(r.held[0]!.payment).toBe(a);
    expect(r.ambiguous).toEqual([]);
  });
});

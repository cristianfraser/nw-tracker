import { describe, expect, it } from "vitest";
import { prepaymentSettlement } from "./prepaymentSettlement";

describe("prepaymentSettlement", () => {
  const split = { capital: "3000000", interest: "10000", charge: "0" };
  const read = { capital_pay: 3_000_000, interest_pay: 10_000, charge_pay: 0 };

  it("takes the balance alone, or with a whole split (a charge of zero is stated)", () => {
    expect(prepaymentSettlement({ balance: "1900" }, false)).toEqual({ ok: true, body: { balance_after_loan: 1900, split: null } });
    expect(prepaymentSettlement({ balance: "1900", ...split }, false)).toEqual({ ok: true, body: { balance_after_loan: 1900, split: read } });
  });
  it("needs the whole split once part of it is typed, and the balance unless it is on file", () => {
    expect(prepaymentSettlement({ balance: "1900", capital: "3000000" }, false)).toEqual({ ok: false, missing: "split" });
    expect(prepaymentSettlement(split, false)).toEqual({ ok: false, missing: "balance" });
    expect(prepaymentSettlement({}, true)).toEqual({ ok: false, missing: "split" });
    expect(prepaymentSettlement(split, true)).toEqual({ ok: true, body: { balance_after_loan: null, split: read } });
  });
  it("asks for nothing of a prepayment that may be stated alone, but for the rest of a split", () => {
    expect(prepaymentSettlement({}, false, true)).toEqual({ ok: true, body: { balance_after_loan: null, split: null } });
    expect(prepaymentSettlement({ capital: "3000000" }, false, true)).toEqual({ ok: false, missing: "split" });
  });
  it("refuses a figure that does not read", () => {
    expect(prepaymentSettlement({ balance: "abc" }, false)).toMatchObject({ ok: false, message: expect.any(String) });
  });
});

import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { fromMinor, isWholeCoin, roundToMinor, toMinor } from "./money.js";

type Cases = {
  round: { amount: number; digits: number; minor: number; whole: boolean }[];
  back: { minor: number; digits: number; amount: number }[];
};
const cases = readCaseFile<Cases>("moneyMinorCases.json");

describe("money in minor units (shared case table)", () => {
  it.each(cases.round)("$amount in $digits decimals rounds to $minor (whole: $whole)", (c) => {
    expect(Object.is(roundToMinor(c.amount, c.digits), c.minor)).toBe(true);
    expect(isWholeCoin(c.amount, c.digits)).toBe(c.whole);
    if (c.whole) expect(Object.is(toMinor(c.amount, c.digits), c.minor)).toBe(true);
    else expect(() => toMinor(c.amount, c.digits)).toThrow(/not a whole coin/);
  });

  it.each(cases.back)("$minor in $digits decimals is $amount", (c) => {
    expect(Object.is(fromMinor(c.minor, c.digits), c.amount)).toBe(true);
  });

  it("refuses what is no amount", () => {
    expect(() => roundToMinor(Number.NaN, 2)).toThrow(/not a finite amount/);
    expect(() => roundToMinor(Number.POSITIVE_INFINITY, 0)).toThrow(/not a finite amount/);
    expect(() => roundToMinor(1e17, 2)).toThrow(/beyond a safe count/);
    expect(() => fromMinor(19.5, 2)).toThrow(/not a safe integer/);
    expect(() => roundToMinor(1, 2.5)).toThrow(/minor digits/);
    expect(isWholeCoin(Number.NaN, 2)).toBe(false);
  });
});

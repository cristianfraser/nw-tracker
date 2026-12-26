import { expect, it } from "vitest";
import { annualRateOfMonthly, monthlyRateOfAnnual } from "./loanRate.js";

it("a year at the month's rate charges the yearly rate, and back", () => {
  let owed = 1000;
  for (let i = 0; i < 12; i += 1) owed += owed * monthlyRateOfAnnual(0.06);
  expect(owed).toBeCloseTo(1060, 9);
  expect(annualRateOfMonthly(monthlyRateOfAnnual(0.06))).toBeCloseTo(0.06, 12);
  expect(monthlyRateOfAnnual(0)).toBe(0);
});

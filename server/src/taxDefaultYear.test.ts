import { describe, expect, it } from "vitest";
import { F1040_DEADLINE_MM_DD, F22_DEADLINE_MM_DD, openIncomeYear } from "./taxDefaultYear.js";

describe("openIncomeYear", () => {
  const filedThrough = (last: number) => (y: number) => y <= last;

  it("opens on this year's income once last year's return is filed", () => {
    // 2026-12-19: AT2026 (2025 income) filed → AT2027.
    expect(openIncomeYear("2026-12-19", F22_DEADLINE_MM_DD, filedThrough(2025)) + 1).toBe(2027);
  });

  it("keeps last year's income open until it is filed, within its deadline", () => {
    expect(openIncomeYear("2027-03-10", F22_DEADLINE_MM_DD, filedThrough(2025)) + 1).toBe(2027);
    expect(openIncomeYear("2027-04-30", F22_DEADLINE_MM_DD, filedThrough(2025)) + 1).toBe(2027);
    expect(openIncomeYear("2027-04-12", F22_DEADLINE_MM_DD, filedThrough(2026)) + 1).toBe(2028);
  });

  it("moves on past the deadline even when last year's return is not on file", () => {
    expect(openIncomeYear("2027-05-01", F22_DEADLINE_MM_DD, filedThrough(2025)) + 1).toBe(2028);
    expect(openIncomeYear("2027-04-16", F1040_DEADLINE_MM_DD, filedThrough(2025))).toBe(2027);
    expect(openIncomeYear("2027-04-15", F1040_DEADLINE_MM_DD, filedThrough(2025))).toBe(2026);
  });
});

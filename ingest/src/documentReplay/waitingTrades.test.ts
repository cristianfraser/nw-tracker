import { expect, it } from "vitest";
import { waitingTradeProblems } from "./waitingTrades.js";

it("says nothing when no trade waits", () => {
  expect(waitingTradeProblems({})).toEqual([]);
});

it("says each reason on its own line, by month", () => {
  expect(waitingTradeProblems({ "fund_name:lookup_failed": { "2026-05": 1, "2026-03": 2 }, mail_not_placed: { "2026-03": 1 } })).toEqual([
    "3 trade(s) read and not booked, fund_name:lookup_failed (2026-03: 2, 2026-05: 1)",
    "1 trade(s) read and not booked, mail_not_placed (2026-03: 1)",
  ]);
});

it("refuses a summary without the counts, or with anything but months and reason codes", () => {
  expect(() => waitingTradeProblems(undefined)).toThrow();
  expect(() => waitingTradeProblems({ mail_not_placed: { "Invented fund": 1 } })).toThrow();
  expect(() => waitingTradeProblems({ inventedco: { "2026-03": 1 } })).toThrow();
  expect(() => waitingTradeProblems({ "fund_name:inventedco": { "2026-03": 1 } })).toThrow();
  expect(() => waitingTradeProblems({ "Invented fund": { "2026-03": 1 } })).toThrow();
});

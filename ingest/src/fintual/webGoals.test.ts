/** Synthetic answers of the site's goals query. */
import { describe, expect, it } from "vitest";
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";
import { decodeFintualWebGoals } from "./webGoals.js";

const answer = (over: Record<string, unknown> = {}, balances: Record<string, unknown> = {}) => ({
  me: { id: "7" },
  clReserves: [{ id: "11", name: "Vitest reserve" }],
  clGoals: [{ id: "12", name: "Vitest goal" }, { id: "13", name: "Vitest empty goal" }],
  clApvAGoalsUserApvAGoal: { id: "14", name: "Vitest APV" },
  clApvBGoalsUserApvBGoal: null,
  clApvDcGoalsUserApvDcGoal: null,
  clCustomAllocatedInvestments: [],
  clGroupGoals: [{ id: "15", name: "Vitest shared" }],
  clUserLatestAccruedBalance: {
    userAccruedBalancesBreakdown: {
      reserveAccruedBalances: [{ reserveId: "11", accruedValuationAmount: 100 }],
      goalAccruedBalances: [{ goalId: "12", accruedValuationAmount: "200" }],
      apvAGoalAccruedBalances: [{ apvAGoalId: "14", accruedValuationAmount: 300 }],
      apvBGoalAccruedBalances: [],
      ...balances,
    },
  },
  ...over,
});

describe("decodeFintualWebGoals", () => {
  it("reads each goal with its worth and the kind its balance query needs, and names what is not valued", () => {
    const { goals, not_valued } = decodeFintualWebGoals(answer());
    expect(goals.map((g) => [g.goal_id, g.listed_value, g.goal_type, g.regime])).toEqual([
      ["11", 100, "inbox", null],
      ["12", 200, "investment", null],
      ["13", 0, "investment", null],
      ["14", 300, "apv", "a"],
    ]);
    expect(not_valued).toEqual([{ goal_id: "15", name: "Vitest shared", kind: "shared goal" }]);
  });

  it("throws on a visitor's answer and on any other shape, never an empty list", () => {
    expect(() => decodeFintualWebGoals(answer({ me: null }))).toThrow(FintualSignInNeededError);
    expect(() => decodeFintualWebGoals(answer({ clGoals: undefined }))).toThrow(/clGoals is missing/);
    expect(() => decodeFintualWebGoals(answer({ clReserves: [{ name: "x" }] }))).toThrow(/has no id/);
    expect(() => decodeFintualWebGoals(answer({}, { goalAccruedBalances: [{ goalId: "12", accruedValuationAmount: null }] }))).toThrow(/not a number/);
    expect(() => decodeFintualWebGoals(answer({}, { reserveAccruedBalances: undefined }))).toThrow(/reserveAccruedBalances is missing/);
  });
});

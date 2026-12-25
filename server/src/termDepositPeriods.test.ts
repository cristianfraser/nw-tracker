import { describe, expect, it } from "vitest";
import { handPeriods, statedPeriods } from "./termDepositPeriods.js";
import { termDepositSchedule, type HandDepositRow, type PlannedDeposit, type TermDepositFacts } from "./termDeposits.js";

const TODAY = "2024-12-31";
let id = 0;
const row = (on: string, delta: number, interest = false): HandDepositRow => ({ id: ++id, on, delta, interest });

describe("handPeriods", () => {
  it("closes the deposit whose principal is the payout less an interest row of the day, renewals included", () => {
    const { paid, unknown } = handPeriods(
      [
        row("2024-03-04", 1_000_000),
        row("2024-03-05", 2_000_000),
        row("2024-04-03", 3_000, true),
        row("2024-04-03", 7_000, true),
        row("2024-04-03", -1_003_000),
        row("2024-04-03", -2_007_000),
        row("2024-04-03", 1_003_000),
        row("2024-05-03", 4_000, true),
        row("2024-05-03", -1_007_000),
      ],
      TODAY
    );
    expect(unknown).toEqual([]);
    expect(paid.map((p) => [p.start_on, p.end_on, p.principal, p.payout])).toEqual([
      ["2024-03-04", "2024-04-03", 1_000_000, 1_003_000],
      ["2024-03-05", "2024-04-03", 2_000_000, 2_007_000],
      ["2024-04-03", "2024-05-03", 1_003_000, 1_007_000],
    ]);
  });

  it("reads a payout with no interest row when one deposit covers it, and lists it when two could", () => {
    expect(handPeriods([row("2024-03-04", 1_000_000), row("2024-04-03", -1_003_000)], TODAY).paid).toHaveLength(1);
    const two = handPeriods([row("2024-03-04", 1_000_000), row("2024-03-05", 1_001_000), row("2024-04-03", -1_003_000)], TODAY);
    expect(two.paid).toEqual([]);
    expect(two.unknown[0]).toEqual({ reason: "unmatched", deposit_number: null, from: "2024-04-03", to: "2024-04-03" });
  });

  it("lists a deposit nothing pays out", () => {
    expect(handPeriods([row("2024-03-04", 1_000_000)], TODAY).unknown).toEqual([{ reason: "payout", deposit_number: null, from: "2024-03-04", to: null }]);
  });
});

describe("statedPeriods", () => {
  const planned = (facts: TermDepositFacts): PlannedDeposit => ({ ...facts, number: "099900000001", bank: "santander", key: "k", schedule: termDepositSchedule("099900000001", facts, TODAY) });
  const opened = { principal: 1_000_000, payout: 1_003_000, start_on: "2024-03-04", end_on: "2024-04-03", renewable: true };
  const second = { principal: 1_003_000, payout: 1_006_000, start_on: "2024-04-03", end_on: "2024-05-03" };

  it("gives a period per renewal, the receipt's and the certificate's as one", () => {
    const { renewable: _r, ...first } = opened;
    const d = planned({ opened, periods: [first, second], certifiedYears: new Set([2024]) });
    expect(statedPeriods(d, TODAY)).toMatchObject({ paid: [{ payout: 1_003_000 }, { payout: 1_006_000, bank: "santander" }], unknown: [] });
  });

  it("lists the renewals no document states, and a deposit with no payout", () => {
    const paid = planned({ opened, credit: { occurred_on: "2024-08-05", amount: 1_020_000 } });
    expect(statedPeriods(paid, TODAY)).toMatchObject({ paid: [{ payout: 1_003_000 }], unknown: [{ reason: "renewals", from: "2024-04-03", to: "2024-08-05" }] });
    expect(statedPeriods(planned({ opened }), TODAY).unknown).toMatchObject([{ reason: "payout", from: "2024-04-03", to: null }]);
    // Still running: nothing is missing yet.
    expect(statedPeriods(planned({ opened }), "2024-03-20")).toEqual({ paid: [], unknown: [] });
  });
});

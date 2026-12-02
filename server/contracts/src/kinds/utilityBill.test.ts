import { describe, expect, it } from "vitest";
import { announcedPeriodFor, utilityBillKind, utilityBillOutcomeAlarms, type UtilityBill } from "./utilityBill.js";

const bill = (over: Partial<UtilityBill> = {}): UtilityBill => ({
  provider: "enel",
  service: "electricity",
  service_account: "000123456-7",
  bill_number: "900001",
  issued_on: "2036-05-06",
  amount: 30_002,
  due_on: "2036-05-21",
  period_from: null,
  period_to: null,
  next_period: { from: "2036-05-02", to: "2036-06-01" },
  kwh: 175,
  m3: null,
  estimated_reading: false,
  message_id: "<m@example.test>",
  ...over,
});

describe("utility.bill v2", () => {
  it("carries each bill's announced next period, null when the bill prints none", () => {
    expect(utilityBillKind.payload.parse({ bills: [bill()] }).bills[0]!.next_period).toEqual({ from: "2036-05-02", to: "2036-06-01" });
    expect(utilityBillKind.payload.parse({ bills: [bill({ next_period: null })] }).bills[0]!.next_period).toBeNull();
  });

  it("refuses a next period that ends before it starts", () => {
    const backwards = utilityBillKind.payload.safeParse({ bills: [bill({ next_period: { from: "2036-06-01", to: "2036-05-02" } })] });
    expect(backwards.success).toBe(false);
    expect(JSON.stringify(backwards.error?.issues)).toContain("next period ends before it starts");
  });
});

describe("announcedPeriodFor", () => {
  const april = { next_period: { from: "2036-04-02", to: "2036-05-01" } };

  it("is the predecessor's announced period for a bill issued up to 10 days after it closed", () => {
    expect(announcedPeriodFor(april, bill())).toEqual({ kind: "period", from: "2036-04-02", to: "2036-05-01" });
    expect(announcedPeriodFor(april, bill({ issued_on: "2036-05-11" })).kind).toBe("period");
    expect(announcedPeriodFor(april, bill({ issued_on: "2036-05-12" }))).toEqual({ kind: "none" });
    expect(announcedPeriodFor(april, bill({ issued_on: "2036-04-30" }))).toEqual({ kind: "none" });
    expect(announcedPeriodFor({ next_period: null }, bill())).toEqual({ kind: "none" });
  });

  it("takes a next period starting on the announced end or the day after, and names one that does not follow", () => {
    expect(announcedPeriodFor(april, bill({ next_period: { from: "2036-05-01", to: "2036-05-31" } })).kind).toBe("period");
    expect(announcedPeriodFor(april, bill({ next_period: null })).kind).toBe("period");
    expect(announcedPeriodFor(april, bill({ next_period: { from: "2036-05-20", to: "2036-06-19" } }))).toEqual({
      kind: "does_not_follow",
      message: "enel bill 900001: announces 2036-05-20 → 2036-06-19 after 2036-04-02 → 2036-05-01",
    });
  });
});

describe("utilityBillOutcomeAlarms", () => {
  it("fails on a conflict, and on an overdue bill issued in the last 75 days", () => {
    expect(utilityBillOutcomeAlarms({ outcome: "conflict", issued_on: "2030-01-01" }, "2036-05-30")).toBe(true);
    expect(utilityBillOutcomeAlarms({ outcome: "overdue", issued_on: "2036-03-16" }, "2036-05-30")).toBe(true);
    expect(utilityBillOutcomeAlarms({ outcome: "overdue", issued_on: "2036-03-15" }, "2036-05-30")).toBe(false);
    expect(utilityBillOutcomeAlarms({ outcome: "waiting", issued_on: "2036-05-20" }, "2036-05-30")).toBe(false);
  });
});

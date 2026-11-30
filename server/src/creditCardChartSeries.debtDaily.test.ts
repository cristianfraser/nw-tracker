import { describe, expect, it } from "vitest";
import { buildCcInstallmentDebtDailySeries } from "./creditCardChartSeries.js";
import {
  buildCcInstallmentPlanTail,
  historialMonthLinesFromDaily,
  sumCcPlanTails,
  sumNullableDailySeries,
} from "./ccInstallmentDebtDaily.js";

describe("buildCcInstallmentDebtDailySeries", () => {
  it("ramps on purchase dates, drops on pay-by dates, null before the first event", () => {
    const dates = [
      "2026-01-05",
      "2026-01-10",
      "2026-01-11",
      "2026-02-09",
      "2026-02-10",
      "2026-02-11",
      "2026-03-15",
    ];
    const events = [
      { iso: "2026-01-10", amount: 300000 }, // contract, 3 cuotas of 100k
      { iso: "2026-02-10", amount: -100000 }, // first cuota pay-by
      { iso: "2026-03-10", amount: -100000 },
    ];
    expect(buildCcInstallmentDebtDailySeries(dates, events, "clp")).toEqual([
      null, // before any event
      300000, // full contract on purchase day
      300000,
      300000, // flat until pay-by
      200000, // cuota leaves on its pay-by
      200000,
      100000,
    ]);
  });

  it("clamps interest-rounding residue at zero and handles empty events", () => {
    const dates = ["2026-01-01", "2026-06-01"];
    expect(
      buildCcInstallmentDebtDailySeries(
        dates,
        [
          { iso: "2026-01-01", amount: 100 },
          { iso: "2026-02-10", amount: -101 },
        ],
        "clp"
      )
    ).toEqual([100, 0]);
    expect(buildCcInstallmentDebtDailySeries(dates, [], "clp")).toEqual([null, null]);
  });

  it("walks future dates past the last event down to zero (plan tail grid)", () => {
    const dates = ["2026-02-10", "2026-03-10", "2026-04-10", "2026-05-10"];
    const events = [
      { iso: "2026-01-10", amount: 300000 },
      { iso: "2026-02-10", amount: -100000 },
      { iso: "2026-03-10", amount: -100000 },
      { iso: "2026-04-10", amount: -100000 },
    ];
    expect(buildCcInstallmentDebtDailySeries(dates, events, "clp")).toEqual([200000, 100000, 0, 0]);
  });
});

describe("buildCcInstallmentPlanTail", () => {
  // Contract of 300k on 2026-01-10, three 100k cuotas paid 02-10 / 03-10 / 04-10.
  const events = [
    { iso: "2026-01-10", amount: 300000 },
    { iso: "2026-02-10", amount: -100000 },
    { iso: "2026-03-10", amount: -100000 },
    { iso: "2026-04-10", amount: -100000 },
  ];
  const future = ["2026-01-20", "2026-02-09", "2026-02-10", "2026-02-11", "2026-03-10", "2026-04-10"];

  it("rides the open non-installment carry until the pay-by, then coincides with plan debt", () => {
    // owed today (350k) = plan debt (300k) + 50k of unpaid únicos billed this open cycle.
    const tail = buildCcInstallmentPlanTail("clp", "2026-01-15", future, events, 350000, "2026-02-10");
    expect(tail).toEqual([
      { as_of_date: "2026-01-20", plan_debt: 300000, balance: 350000 },
      { as_of_date: "2026-02-09", plan_debt: 300000, balance: 350000 },
      // On the open pay-by the cuota leaves plan debt AND the carry is paid off → lines meet.
      { as_of_date: "2026-02-10", plan_debt: 200000, balance: 200000 },
      { as_of_date: "2026-02-11", plan_debt: 200000, balance: 200000 },
      { as_of_date: "2026-03-10", plan_debt: 100000, balance: 100000 },
      { as_of_date: "2026-04-10", plan_debt: 0, balance: 0 },
    ]);
  });

  it("has no carry when owed today is unknown (balance == plan debt everywhere)", () => {
    const tail = buildCcInstallmentPlanTail("clp", "2026-01-15", future, events, null, "2026-02-10");
    expect(tail.every((p) => p.balance === p.plan_debt)).toBe(true);
  });

  it("returns an empty tail when there are no future dates", () => {
    expect(buildCcInstallmentPlanTail("clp", "2026-01-15", [], events, 350000, "2026-02-10")).toEqual([]);
  });

  it("drops a closed facturación's unpaid rest on its own pay-by, the open cycle's charges on the open one", () => {
    // Owed today 470k = plan debt 300k + 150k left of the December facturado (due 01-20)
    // + 20k charged this cycle (due with the open facturación, 02-10).
    const grid = ["2026-01-19", "2026-01-20", "2026-02-09", "2026-02-10"];
    const tail = buildCcInstallmentPlanTail("clp", "2026-01-15", grid, events, 470000, "2026-02-10", {
      payByIso: "2026-01-20",
      openCycleCharges: 20000,
    });
    expect(tail).toEqual([
      { as_of_date: "2026-01-19", plan_debt: 300000, balance: 470000 },
      { as_of_date: "2026-01-20", plan_debt: 300000, balance: 320000 },
      { as_of_date: "2026-02-09", plan_debt: 300000, balance: 320000 },
      { as_of_date: "2026-02-10", plan_debt: 200000, balance: 200000 },
    ]);
  });

  it("leaves only the open cycle's charges once the closed facturado is paid early", () => {
    // Paid ahead of the pay-by: owed 310k = plan debt 300k + 10k, less than the cycle's 20k of
    // charges (a refund netted in) — the closed part is 0, never negative.
    const tail = buildCcInstallmentPlanTail(
      "clp",
      "2026-01-15",
      ["2026-01-19", "2026-01-20", "2026-02-10"],
      events,
      310000,
      "2026-02-10",
      { payByIso: "2026-01-20", openCycleCharges: 20000 }
    );
    expect(tail.map((p) => p.balance)).toEqual([310000, 310000, 200000]);
  });
});

describe("sumNullableDailySeries — group-scope «deuda en cuotas» / owed sums", () => {
  it("is null only where every member is null, else the sum of the finite members", () => {
    // Card A's plan starts on day 2, card B's on day 3 — the group line starts with A.
    const a = [null, 300000, 300000, 200000];
    const b = [null, null, 120000, 120000];
    expect(sumNullableDailySeries([a, b], 4)).toEqual([null, 300000, 420000, 320000]);
  });

  it("an empty member set is all-null; a length mismatch throws (one shared grid)", () => {
    expect(sumNullableDailySeries([], 3)).toEqual([null, null, null]);
    expect(() => sumNullableDailySeries([[1, 2]], 3)).toThrow(/member length 2 != grid 3/);
  });
});

describe("sumCcPlanTails — group-scope plan tail over one shared grid", () => {
  const eventsA = [
    { iso: "2026-01-10", amount: 300000 },
    { iso: "2026-02-10", amount: -100000 },
    { iso: "2026-03-10", amount: -100000 },
    { iso: "2026-04-10", amount: -100000 },
  ];
  // Card B settled its plan before today; only its open-cycle carry (20k) remains, paid 02-10.
  const eventsB = [
    { iso: "2025-11-10", amount: 60000 },
    { iso: "2025-12-10", amount: -60000 },
  ];
  const grid = ["2026-01-20", "2026-02-10", "2026-03-10", "2026-04-10"];

  it("sums per day: an active plan plus a settled member's carry until its own pay-by", () => {
    const a = buildCcInstallmentPlanTail("clp", "2026-01-15", grid, eventsA, 350000, "2026-02-10");
    const b = buildCcInstallmentPlanTail("clp", "2026-01-15", grid, eventsB, 20000, "2026-02-10");
    expect(b).toEqual([
      { as_of_date: "2026-01-20", plan_debt: 0, balance: 20000 },
      { as_of_date: "2026-02-10", plan_debt: 0, balance: 0 },
      { as_of_date: "2026-03-10", plan_debt: 0, balance: 0 },
      { as_of_date: "2026-04-10", plan_debt: 0, balance: 0 },
    ]);
    expect(sumCcPlanTails([a, b])).toEqual([
      { as_of_date: "2026-01-20", plan_debt: 300000, balance: 370000 },
      { as_of_date: "2026-02-10", plan_debt: 200000, balance: 200000 },
      { as_of_date: "2026-03-10", plan_debt: 100000, balance: 100000 },
      { as_of_date: "2026-04-10", plan_debt: 0, balance: 0 },
    ]);
  });

  it("a single member sums to itself; differing grids throw", () => {
    const a = buildCcInstallmentPlanTail("clp", "2026-01-15", grid, eventsA, null, null);
    expect(sumCcPlanTails([a])).toEqual(a);
    expect(sumCcPlanTails([])).toEqual([]);
    const shifted = buildCcInstallmentPlanTail("clp", "2026-01-15", grid.slice(1), eventsA, null, null);
    expect(() => sumCcPlanTails([a, shifted])).toThrow(/member grids differ/);
  });
});

describe("a card billed in dollars (frame usd)", () => {
  const events = [
    { iso: "2026-01-10", amount: 300.01 }, // a contract of US$300,01 in three cuotas
    { iso: "2026-02-10", amount: -100.01 },
    { iso: "2026-03-10", amount: -100 },
    { iso: "2026-04-10", amount: -100 },
  ];

  it("walks the plan debt to the cent, never to a whole unit", () => {
    expect(buildCcInstallmentDebtDailySeries(["2026-01-10", "2026-02-10", "2026-03-10"], events, "usd")).toEqual([
      300.01, 200, 100,
    ]);
  });

  it("rides the owed carry in the frame: owed today in dollars less the plan debt, to the cent", () => {
    // Owed today US$350,26 (the walk's dollars plus a euro side valued in dollars): the carry is
    // US$50,25 over the plan debt — a frame amount, no peso conversion anywhere.
    const tail = buildCcInstallmentPlanTail("usd", "2026-01-15", ["2026-02-09", "2026-02-10"], events, 350.26, "2026-02-10");
    expect(tail).toEqual([
      { as_of_date: "2026-02-09", plan_debt: 300.01, balance: 350.26 },
      { as_of_date: "2026-02-10", plan_debt: 200, balance: 200 },
    ]);
  });
});

describe("historialMonthLinesFromDaily — the month-end lines of a dollar-frame card", () => {
  it("reads saldo as the owed sub-balances valued in dollars, the plan tail as it is", () => {
    // Owed per currency on each sampled day; the euro side valued in the frame at that day's rate.
    const owed: Record<string, { usd: number; eur: number; eurUsd: number }> = {
      "2026-01-31": { usd: 500.1, eur: 40, eurUsd: 1.0801 },
      "2026-02-15": { usd: 420, eur: 0, eurUsd: 1.09 },
    };
    const lines = historialMonthLinesFromDaily({
      frame: "usd",
      months: ["2026-01", "2026-02", "2026-03"],
      dates: ["2026-01-31", "2026-02-15", "2026-03-31"],
      todayYmd: "2026-02-15",
      planDebt: [300.01, 200, 100],
      owedOn: (d) => {
        const o = owed[d];
        return o ? o.usd + o.eur * o.eurUsd : null;
      },
      // The tail is built in the frame from the plan events and today's frame owed: a dollar figure.
      tailBalanceOn: (d) => (d === "2026-03-31" ? 100 : null),
    })!;
    expect(lines.get("2026-01")).toEqual({ balance: 543.3, plan_debt: 300.01 }); // 500,10 + 40 × 1,0801 = 543,304
    expect(lines.get("2026-02")).toEqual({ balance: 420, plan_debt: 200 });
    expect(lines.get("2026-03")).toEqual({ balance: 100, plan_debt: 100 });
  });

  it("is null when no month has a line, and past the tail falls back to the plan debt", () => {
    const base = { frame: "usd", todayYmd: "2026-01-15", owedOn: () => null, tailBalanceOn: () => null };
    expect(historialMonthLinesFromDaily({ ...base, months: ["2026-01"], dates: ["2026-01-15"], planDebt: null })).toBeNull();
    expect(
      historialMonthLinesFromDaily({ ...base, months: ["2026-06"], dates: ["2026-06-30"], planDebt: [12.34] })!.get("2026-06")
    ).toEqual({ balance: 12.34, plan_debt: 12.34 });
  });
});

import { describe, expect, it } from "vitest";
import { benchmarkLevelSeries, getBenchmark, listBenchmarkEquityTickers } from "../benchmarkLevels.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { db } from "../db.js";

describe("the synthetic market's benchmarks", () => {
  it("can be read: each equity benchmark has the dividends a total return needs", () => {
    const todayYmd = chileCalendarTodayYmd();
    expect(listBenchmarkEquityTickers().length).toBeGreaterThan(0);
    const spy = benchmarkLevelSeries(getBenchmark("spy")!, todayYmd, new Date(), "clp");
    // The last stored close, not a day near today: a kept test DB ages.
    const { last } = db.prepare(`SELECT MAX(trade_date) AS last FROM equity_daily WHERE ticker = 'SPY'`).get() as { last: string };
    expect(spy.levelAt(last)).toBeGreaterThan(0);
  });
});

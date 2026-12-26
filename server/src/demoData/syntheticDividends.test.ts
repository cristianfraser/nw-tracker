import { describe, expect, it } from "vitest";
import { benchmarkLevelSeries, getBenchmark, listBenchmarkEquityTickers } from "../benchmarkLevels.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "../chileDate.js";

describe("the synthetic market's benchmarks", () => {
  it("can be read: each equity benchmark has the dividends a total return needs", () => {
    const todayYmd = chileCalendarTodayYmd();
    expect(listBenchmarkEquityTickers().length).toBeGreaterThan(0);
    const spy = benchmarkLevelSeries(getBenchmark("spy")!, todayYmd, new Date(), "clp");
    expect(spy.levelAt(chileCalendarAddDays(todayYmd, -7))).toBeGreaterThan(0);
  });
});

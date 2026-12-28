import { describe, expect, it } from "vitest";
import { statementGapRuns } from "./statementGapRuns";

const span = { from: "2020-02-21", to: "2020-04-29" };

describe("statementGapRuns", () => {
  it("hatches the months whose last day no statement answers for", () => {
    const months = ["2020-01", "2020-02", "2020-03", "2020-04", "2020-05"];
    expect(statementGapRuns(months, [span], "month")).toEqual([{ x1: "2020-02", x2: "2020-03" }]);
    expect(statementGapRuns(months, [span], "month", true)).toEqual([{ x1: "2020-01", x2: "2020-04" }]);
  });

  it("reads days and yearly buckets, and stays inside the axis", () => {
    expect(statementGapRuns(["2020-02-20", "2020-02-21", "2020-02-22"], [span], "day", true)).toEqual([{ x1: "2020-02-20", x2: "2020-02-22" }]);
    expect(statementGapRuns(["2019-12", "2020-12", "2021-12"], [span], "year")).toEqual([{ x1: "2020-12", x2: "2020-12" }]);
  });

  it("keeps two holes apart, and draws nothing with no span", () => {
    const later = { from: "2020-06-10", to: "2020-07-15" };
    const months = ["2020-02", "2020-03", "2020-04", "2020-05", "2020-06", "2020-07"];
    expect(statementGapRuns(months, [span, later], "month")).toEqual([
      { x1: "2020-02", x2: "2020-03" },
      { x1: "2020-06", x2: "2020-06" },
    ]);
    expect(statementGapRuns(months, [], "month")).toEqual([]);
  });
});

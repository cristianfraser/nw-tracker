import { describe, expect, it } from "vitest";
import { buildCoverageAmounts, buildReferenceCoverage, sumAlignedValues, sumKeysPerRow } from "./referenceCoverage.js";

describe("buildReferenceCoverage", () => {
  const dates = ["2024-03-31", "2024-04-30", "2024-05-31"];

  it("divides each reference by the total owed, null where nothing is owed", () => {
    const block = buildReferenceCoverage(dates, [null, 100, 80], [
      { dataKey: "ref:a", name: "A", values: [50, 25, -8] },
      { dataKey: "ref:b", name: "B", name_i18n_key: "x.b", values: [90, 120, null] },
    ])!;
    expect(block.dates).toEqual(dates);
    expect(block.series.map((s) => s.dataKey)).toEqual(["coverage:ref:a", "coverage:ref:b"]);
    expect(block.series[0]!.values).toEqual([null, 0.25, -0.1]);
    expect(block.series[1]!.values).toEqual([null, 1.2, null]);
    expect(block.series[1]!.name_i18n_key).toBe("x.b");
  });

  it("is null when no date has debt", () => {
    expect(buildReferenceCoverage(dates, [null, 0, null], [{ dataKey: "r", name: "R", values: [1, 2, 3] }])).toBeNull();
  });

  it("throws on misaligned inputs", () => {
    expect(() => buildReferenceCoverage(dates, [1, 2], [])).toThrow(/2 liability values/);
    expect(() => buildReferenceCoverage(dates, [1, 2, 3], [{ dataKey: "r", name: "R", values: [1] }])).toThrow(
      /r has 1 values/
    );
  });
});

describe("buildCoverageAmounts", () => {
  const dates = ["2024-03-31", "2024-04-30", "2024-05-31"];
  const debts = [
    { dataKey: "debt:loan", name: "Loan", values: [null, 70, 60] },
    { dataKey: "debt:cards", name: "Cards", color_rgb: "1,2,3", values: [null, 30, null] },
  ];
  const references = [{ dataKey: "ref:a", name: "A", values: [50, 25, -8] }];

  it("carries the total owed, the debt buckets that add up to it and the references as money", () => {
    const block = buildCoverageAmounts(dates, [null, 100, 60], debts, references);
    expect(block.dates).toEqual(dates);
    expect(block.owed).toEqual([null, 100, 60]);
    expect(block.debts.map((d) => [d.dataKey, d.values])).toEqual([
      ["debt:loan", [null, 70, 60]],
      ["debt:cards", [null, 30, null]],
    ]);
    expect(block.debts[1]!.color_rgb).toBe("1,2,3");
    expect(block.references).toEqual([{ dataKey: "ref:a", name: "A", values: [50, 25, -8] }]);
  });

  it("throws when the buckets do not add up to the total owed", () => {
    expect(() => buildCoverageAmounts(dates, [null, 100, 75], debts, references)).toThrow(/sum to 60 on 2024-05-31/);
    expect(() => buildCoverageAmounts(dates, [10, 100, 60], debts, references)).toThrow(/sum to null on 2024-03-31/);
  });

  it("throws on misaligned inputs", () => {
    expect(() => buildCoverageAmounts(dates, [1, 2], [], [])).toThrow(/2 liability values/);
    expect(() => buildCoverageAmounts(dates, [1, 2, 3], [{ dataKey: "d", name: "D", values: [1] }], [])).toThrow(/d has 1 values/);
  });
});

describe("row sums", () => {
  it("sum the given keys, null where none has a number", () => {
    expect(sumKeysPerRow([{ a: 1, b: 2 }, { a: null }, { b: 3 }], ["a", "b"])).toEqual([3, null, 3]);
    expect(sumAlignedValues([[1, null, 2], [3, null, null]], 3)).toEqual([4, null, 2]);
  });
});

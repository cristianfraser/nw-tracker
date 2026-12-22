import { describe, expect, it } from "vitest";
import { resolveLineSeriesColors } from "./chartColors";
import { nearestReferenceKey } from "./chartReferenceLines";

const keys = ["a", "b", "c"];
const rows = (last: Record<string, number | null>) => [{ net: 1, a: 1, b: 1, c: 1 }, last];

describe("nearestReferenceKey", () => {
  it("picks the line closest to the anchor's last value", () => {
    expect(nearestReferenceKey(rows({ net: 260, a: 50, b: 250, c: 400 }), "net", keys, [0, 500])).toBe("b");
  });

  it("keeps a line that was in view for most of the window and ends just above the axis", () => {
    // In pesos: the level wiggles with the dollar and its last value tops the axis.
    const pesos = [
      { net: 300, a: 250, b: 470 },
      { net: 420, a: 250, b: 495 },
      { net: 467, a: 254, b: 508 },
    ];
    expect(nearestReferenceKey(pesos, "net", ["a", "b"], [0, 500])).toBe("b");
  });

  it("takes the second nearest when the nearest is nowhere inside the domain", () => {
    const above = [{ net: 400, b: 250, c: 510 }, { net: 480, b: 250, c: 520 }];
    expect(nearestReferenceKey(above, "net", ["b", "c"], [0, 500])).toBe("b");
  });

  it("picks none when no line is inside the domain", () => {
    expect(nearestReferenceKey(rows({ net: 10, a: 50, b: 250, c: 400 }), "net", keys, [2, 20])).toBeNull();
  });

  it("breaks a tie toward the lower line, whatever the order", () => {
    expect(nearestReferenceKey(rows({ net: 150, a: 200, b: 100, c: 400 }), "net", keys, [0, 500])).toBe("b");
  });

  it("reads the last row where the anchor has a value", () => {
    const trailing = [{ net: 260, a: 50, b: 250 }, { net: null, a: 500, b: null }];
    expect(nearestReferenceKey(trailing, "net", ["a", "b"], [0, 500])).toBe("b");
  });

  it("picks none when the anchor has no value anywhere", () => {
    expect(nearestReferenceKey([{ net: null, a: 1 }], "net", ["a"], [0, 5])).toBeNull();
  });
});

describe("an added reference line", () => {
  it("is a candidate like the app's own", () => {
    const series = resolveLineSeriesColors(
      [
        { dataKey: "total_nw", name: "Net worth", colorIndex: 0 },
        { dataKey: "usd_250k", name: "US$250.000", colorIndex: 1, levelCurrency: "usd" },
        { dataKey: "custom_ref_7", name: "US$300.000", colorIndex: 2, levelCurrency: "usd" },
      ],
      { kind: "dashboard-overview" }
    );
    const candidates = series.filter((s) => s.isFaintReference).map((s) => s.dataKey);
    const row = { total_nw: 290, usd_250k: 250, custom_ref_7: 300 };
    expect(nearestReferenceKey([row], "total_nw", candidates, [0, 500])).toBe("custom_ref_7");
  });
});

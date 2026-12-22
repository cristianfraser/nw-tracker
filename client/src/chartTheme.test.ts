import { describe, expect, it } from "vitest";
import { chartFontSize, entityCss, heatmapCellVars, readChartTheme } from "./chartTheme";
import { darkenStroke, desaturateStroke, lightenStrokeForAccumulated } from "./chartColors";

describe("readChartTheme", () => {
  it("reads an unset theme as today's charts", () => {
    const theme = readChartTheme(() => "");
    expect(theme).toMatchObject({ curve: "smooth", animation: true, plotBox: false, fontSize: null, lineWidth: null });
    expect(theme).toMatchObject({ referenceLines: "all", referenceStroke: null, referenceDash: null, referenceWidth: null });
    expect(theme).toMatchObject({ legendPlacement: "below", legendPlacementNarrow: "below" });
    expect(chartFontSize(11, theme)).toBe(11);
  });

  it("takes the small size below 11px and the normal one from there", () => {
    const tokens: Record<string, string> = { "--chart-font-size": "22px", "--chart-font-size-sm": " 11px " };
    const theme = readChartTheme((name) => tokens[name] ?? "");
    expect([chartFontSize(10, theme), chartFontSize(11, theme)]).toEqual([11, 22]);
  });

  it("throws on a trait it does not know", () => {
    expect(() => readChartTheme((name) => (name === "--chart-curve" ? "wavy" : ""))).toThrow("--chart-curve");
  });
});

describe("entityCss", () => {
  it("routes white through the total's token and the rest through the data colours'", () => {
    expect(entityCss("12,34,56")).toBe("var(--data-0c2238, rgb(12,34,56))");
    expect(entityCss("255,255,255")).toBe("var(--series-total, rgb(255,255,255))");
  });
});

describe("a colour derived from a token's", () => {
  it("derives the site's own and keeps the token", () => {
    expect(lightenStrokeForAccumulated("var(--series-total, #000000)", 0.2)).toBe("var(--series-total, rgb(51,51,51))");
    expect(desaturateStroke("var(--series-total, #ffffff)")).toBe("var(--series-total, hsl(0.0, 0.0%, 100.0%))");
    expect(darkenStroke("var(--data-0a141e, rgb(10,20,30))", 0.5)).toBe("var(--data-0a141e, rgb(5,10,15))");
  });

  it("does not lighten a stored rgb()", () => {
    expect(lightenStrokeForAccumulated("rgb(1,2,3)")).toBe("rgb(1,2,3)");
  });
});

describe("heatmapCellVars", () => {
  it("steps a strength by its size, and next to nothing is flat", () => {
    const cell = (n: number) => (heatmapCellVars(n) as Record<string, string>)["--heatmap-cell"];
    expect([0.04, 0.25, 0.26, 1, -1, -0.04, 0.01, 0].map(cell)).toEqual([
      "var(--heatmap-gain-1)",
      "var(--heatmap-gain-1)",
      "var(--heatmap-gain-2)",
      "var(--heatmap-gain-4)",
      "var(--heatmap-loss-4)",
      "var(--heatmap-loss-1)",
      "var(--heatmap-flat)",
      "var(--heatmap-flat)",
    ]);
  });
});

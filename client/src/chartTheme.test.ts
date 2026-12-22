import { describe, expect, it } from "vitest";
import { chartFontSize, entityCss, readChartTheme, seriesTotalFallback } from "./chartTheme";
import { desaturateStroke, lightenStrokeForAccumulated } from "./chartColors";

describe("readChartTheme", () => {
  it("reads an unset theme as today's charts", () => {
    const theme = readChartTheme(() => "");
    expect(theme).toMatchObject({ curve: "smooth", animation: true, plotBox: false, fontSize: null, lineWidth: null });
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
  it("routes white through --series-total and leaves the rest as stored", () => {
    expect(entityCss("12,34,56")).toBe("rgb(12,34,56)");
    expect(entityCss("255,255,255")).toBe("var(--series-total, rgb(255,255,255))");
  });

  it("derives a colour from a total's literal as before the token", () => {
    expect(seriesTotalFallback("var(--series-total, #e2e8f0)")).toBe("#e2e8f0");
    expect(lightenStrokeForAccumulated("var(--series-total, #ffffff)")).toBe("rgb(255,255,255)");
    expect(desaturateStroke("var(--series-total, #ffffff)")).toBe("hsl(0.0, 0.0%, 100.0%)");
  });
});

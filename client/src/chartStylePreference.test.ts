import { describe, expect, it } from "vitest";
import {
  CHART_STYLES,
  chartStyleFor,
  chartStyleStorageKey,
  chartStyleThemeOfKey,
  chartStylesOfTheme,
  type StoredChartStyles,
} from "./chartStylePreference";
import { APP_THEMES } from "./themePreference";

const stored = (partial: Partial<StoredChartStyles>): StoredChartStyles => ({ default: null, win95: null, ...partial });

describe("chart styles per app theme", () => {
  it("offers the hand-drawn styles in the default theme only", () => {
    expect(chartStylesOfTheme("default")).toEqual(CHART_STYLES);
    expect(chartStylesOfTheme("win95")).toEqual(["plain"]);
  });

  it("keeps each theme's choice apart, so switching back restores it", () => {
    const choices = stored({ default: "pencil" });
    expect(chartStyleFor("default", choices)).toBe("pencil");
    expect(chartStyleFor("win95", choices)).toBe("plain");
  });

  it("draws the theme's own style over one it does not offer", () => {
    expect(chartStyleFor("win95", stored({ win95: "crayon" }))).toBe("plain");
  });

  it("stores the default theme's choice under the key that was there before themes", () => {
    expect(chartStyleStorageKey("default")).toBe("nw-tracker.chartStyle");
    for (const theme of APP_THEMES) expect(chartStyleThemeOfKey(chartStyleStorageKey(theme))).toBe(theme);
    expect(chartStyleThemeOfKey("nw-tracker.chartStyle.other")).toBeNull();
  });
});

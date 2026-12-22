import { describe, expect, it } from "vitest";
import { CHANGE_DISPLAY_LS_KEY, PCT_DECIMALS_LS_KEY, SHORT_AMOUNTS_LS_KEY } from "./changeDisplayPreference";
import { DISPLAY_UNIT_LS_KEY, parsePreferenceStorageChange } from "./displayPreferenceStorageSync";
import { LANGUAGE_LS_KEY } from "./languagePreference";
import { DECIMAL_SEPARATOR_LS_KEY } from "./numberFormatPreference";
import { APP_THEME_LS_KEY } from "./themePreference";
import { chartStyleStorageKey } from "./chartStylePreference";

describe("parsePreferenceStorageChange", () => {
  it("maps each preference key's valid values", () => {
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, "clp")).toEqual({
      pref: "displayUnit",
      value: "clp",
    });
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, "usd")).toEqual({
      pref: "displayUnit",
      value: "usd",
    });
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, "eur")).toEqual({
      pref: "displayUnit",
      value: "eur",
    });
    expect(parsePreferenceStorageChange(DECIMAL_SEPARATOR_LS_KEY, "comma")).toEqual({
      pref: "decimalSeparator",
      value: "comma",
    });
    expect(parsePreferenceStorageChange(DECIMAL_SEPARATOR_LS_KEY, "period")).toEqual({
      pref: "decimalSeparator",
      value: "period",
    });
    expect(parsePreferenceStorageChange(LANGUAGE_LS_KEY, "es")).toEqual({
      pref: "language",
      value: "es",
    });
    expect(parsePreferenceStorageChange(LANGUAGE_LS_KEY, "en")).toEqual({
      pref: "language",
      value: "en",
    });
  });

  it("ignores invalid values for a known key", () => {
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, "EUR")).toBeNull();
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, "euro")).toBeNull();
    expect(parsePreferenceStorageChange(DECIMAL_SEPARATOR_LS_KEY, "dot")).toBeNull();
    expect(parsePreferenceStorageChange(LANGUAGE_LS_KEY, "pt")).toBeNull();
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, "")).toBeNull();
  });

  it("ignores key removal and localStorage.clear()", () => {
    // Removal fires with newValue null; clear() fires with key null.
    expect(parsePreferenceStorageChange(DISPLAY_UNIT_LS_KEY, null)).toBeNull();
    expect(parsePreferenceStorageChange(null, null)).toBeNull();
  });

  it("ignores unrelated keys, including the retired global Período/Rango keys", () => {
    expect(parsePreferenceStorageChange("nw-tracker.metricsPeriod", "month")).toBeNull();
    expect(parsePreferenceStorageChange("nw-tracker.timeRange", "3y")).toBeNull();
    expect(parsePreferenceStorageChange("nw-tracker.chartGranularity", "yearly")).toBeNull();
    expect(parsePreferenceStorageChange("nw:dashboard-nav-snapshot-v5", "{}")).toBeNull();
    expect(parsePreferenceStorageChange("some-other-app.key", "usd")).toBeNull();
  });

  it("parses the change-display preferences and refuses other values", () => {
    expect(parsePreferenceStorageChange(CHANGE_DISPLAY_LS_KEY, "pct")).toEqual({ pref: "changeDisplay", value: "pct" });
    expect(parsePreferenceStorageChange(SHORT_AMOUNTS_LS_KEY, "mm")).toEqual({ pref: "shortAmounts", value: "mm" });
    expect(parsePreferenceStorageChange(PCT_DECIMALS_LS_KEY, "0")).toEqual({ pref: "pctDecimals", value: 0 });
    expect(parsePreferenceStorageChange(CHANGE_DISPLAY_LS_KEY, "percent")).toBeNull();
    expect(parsePreferenceStorageChange(SHORT_AMOUNTS_LS_KEY, "m4")).toBeNull();
    expect(parsePreferenceStorageChange(PCT_DECIMALS_LS_KEY, "3")).toBeNull();
  });

  it("parses the theme and refuses an unknown one", () => {
    expect(parsePreferenceStorageChange(APP_THEME_LS_KEY, "win95")).toEqual({ pref: "appTheme", value: "win95" });
    expect(parsePreferenceStorageChange(APP_THEME_LS_KEY, "default")).toEqual({ pref: "appTheme", value: "default" });
    expect(parsePreferenceStorageChange(APP_THEME_LS_KEY, "dark")).toBeNull();
  });

  it("carries the theme whose chart style changed", () => {
    expect(parsePreferenceStorageChange(chartStyleStorageKey("default"), "pencil")).toEqual({
      pref: "chartStyle",
      theme: "default",
      value: "pencil",
    });
    expect(parsePreferenceStorageChange(chartStyleStorageKey("win95"), "plain")).toEqual({
      pref: "chartStyle",
      theme: "win95",
      value: "plain",
    });
    expect(parsePreferenceStorageChange(chartStyleStorageKey("win95"), "nope")).toBeNull();
  });
});

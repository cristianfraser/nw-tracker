/**
 * Cross-tab sync for the global display preferences (DisplayPreferencesContext).
 * Período/Rango are per-surface now (`surfaceDisplayPrefs.ts`, deliberately unsynced).
 *
 * The preferences persist to localStorage, so another tab's change arrives
 * here as a native `storage` event (fired only in *other* same-origin tabs, and
 * only when the value actually changed — no echo in the writing tab, no loops).
 * This module is the pure, node-testable half: it maps a storage event's
 * `{key, newValue}` to a typed preference change, or `null` for anything that
 * isn't a valid preference write (unrelated keys, invalid values, key removal —
 * a cleared key keeps the tab's current in-memory state; the next write
 * re-seeds it).
 */
import {
  CHANGE_DISPLAY_LS_KEY,
  PCT_DECIMALS_LS_KEY,
  SHORT_AMOUNTS_LS_KEY,
  isChangeDisplay,
  isShortAmountForm,
  parsePctDecimals,
  type ChangeDisplay,
  type PctDecimals,
  type ShortAmountForm,
} from "./changeDisplayPreference";
import { CLOCK_FORMAT_LS_KEY, isClockFormat, type ClockFormat } from "./clockFormatPreference";
import { chartStyleThemeOfKey, isChartStyle, type ChartStyle } from "./chartStylePreference";
import { LANGUAGE_LS_KEY, type AppLanguage } from "./languagePreference";
import { DECIMAL_SEPARATOR_LS_KEY, type DecimalSeparator } from "./numberFormatPreference";
import { isDisplayUnitCode, type DisplayUnit } from "./queries/keys";
import { APP_THEME_LS_KEY, isAppTheme, type AppTheme } from "./themePreference";
import { isUiSoundsChoice, UI_SOUNDS_LS_KEY, type UiSoundsChoice } from "./uiSoundsPreference";

export const DISPLAY_UNIT_LS_KEY = "nw-tracker.displayUnit";

export type DisplayPreferenceStorageChange =
  | { pref: "displayUnit"; value: DisplayUnit }
  | { pref: "decimalSeparator"; value: DecimalSeparator }
  | { pref: "language"; value: AppLanguage }
  | { pref: "chartStyle"; theme: AppTheme; value: ChartStyle }
  | { pref: "appTheme"; value: AppTheme }
  | { pref: "changeDisplay"; value: ChangeDisplay }
  | { pref: "shortAmounts"; value: ShortAmountForm }
  | { pref: "pctDecimals"; value: PctDecimals }
  | { pref: "clockFormat"; value: ClockFormat }
  | { pref: "uiSounds"; value: UiSoundsChoice };

export function parsePreferenceStorageChange(
  key: string | null,
  newValue: string | null
): DisplayPreferenceStorageChange | null {
  if (key === null || newValue === null) return null;
  const chartStyleTheme = chartStyleThemeOfKey(key);
  if (chartStyleTheme) {
    return isChartStyle(newValue) ? { pref: "chartStyle", theme: chartStyleTheme, value: newValue } : null;
  }
  switch (key) {
    case DISPLAY_UNIT_LS_KEY:
      if (isDisplayUnitCode(newValue)) {
        return { pref: "displayUnit", value: newValue };
      }
      return null;
    case DECIMAL_SEPARATOR_LS_KEY:
      if (newValue === "comma" || newValue === "period") {
        return { pref: "decimalSeparator", value: newValue };
      }
      return null;
    case LANGUAGE_LS_KEY:
      if (newValue === "es" || newValue === "en") {
        return { pref: "language", value: newValue };
      }
      return null;
    case APP_THEME_LS_KEY:
      return isAppTheme(newValue) ? { pref: "appTheme", value: newValue } : null;
    case CHANGE_DISPLAY_LS_KEY:
      return isChangeDisplay(newValue) ? { pref: "changeDisplay", value: newValue } : null;
    case SHORT_AMOUNTS_LS_KEY:
      return isShortAmountForm(newValue) ? { pref: "shortAmounts", value: newValue } : null;
    case PCT_DECIMALS_LS_KEY: {
      const decimals = parsePctDecimals(newValue);
      return decimals == null ? null : { pref: "pctDecimals", value: decimals };
    }
    case CLOCK_FORMAT_LS_KEY:
      return isClockFormat(newValue) ? { pref: "clockFormat", value: newValue } : null;
    case UI_SOUNDS_LS_KEY:
      return isUiSoundsChoice(newValue) ? { pref: "uiSounds", value: newValue } : null;
    default:
      return null;
  }
}

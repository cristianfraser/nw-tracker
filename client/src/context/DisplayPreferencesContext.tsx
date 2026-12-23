import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
  DISPLAY_UNIT_LS_KEY,
  parsePreferenceStorageChange,
} from "../displayPreferenceStorageSync";
import {
  persistChangeDisplay,
  persistPctDecimals,
  persistShortAmounts,
  readInitialChangeDisplay,
  readInitialPctDecimals,
  readInitialShortAmounts,
  type ChangeDisplay,
  type PctDecimals,
  type ShortAmountForm,
} from "../changeDisplayPreference";
import { persistClockFormat, readInitialClockFormat, type ClockFormat } from "../clockFormatPreference";
import {
  chartStyleFor,
  persistChartStyle,
  readStoredChartStyles,
  type ChartStyle,
} from "../chartStylePreference";
import { setDecimalSeparatorForFormatting } from "../format";
import i18n from "../i18n";
import {
  persistLanguage,
  readInitialLanguage,
  type AppLanguage,
} from "../languagePreference";
import {
  persistDecimalSeparator,
  readInitialDecimalSeparator,
  type DecimalSeparator,
} from "../numberFormatPreference";
import {
  loadThemeFonts,
  persistAppTheme,
  readInitialAppTheme,
  setThemeAttribute,
  themeFontsReady,
  type AppTheme,
} from "../themePreference";
import { isDisplayUnitCode, type DisplayUnit } from "../queries/keys";
import { playUiSound, setUiSoundsEnabled } from "../uiSounds";
import { persistUiSounds, readInitialUiSounds } from "../uiSoundsPreference";
import { sweepRetiredStorage } from "../queries/retiredStorage";

function readStoredUnit(): DisplayUnit {
  try {
    const v = localStorage.getItem(DISPLAY_UNIT_LS_KEY);
    if (isDisplayUnitCode(v)) return v;
  } catch {
    /* ignore */
  }
  return "clp";
}

type DisplayPreferencesContextValue = {
  /**
   * The unit requests are made in (query keys) and the picker shows. A payload on screen is
   * formatted in its own `unit`, never this one: across a switch it may be a held payload of
   * another unit (`queries/heldUnitPayload.ts`).
   */
  displayUnit: DisplayUnit;
  setDisplayUnit: (u: DisplayUnit) => void;
  /** Separator convention shared by every number, whatever the display currency. */
  decimalSeparator: DecimalSeparator;
  setDecimalSeparator: (s: DecimalSeparator) => void;
  /** UI language (es | en); dates and the decimal separator are independent of it. */
  language: AppLanguage;
  setLanguage: (l: AppLanguage) => void;
  /** The chart rendering style the app theme draws in, and its setter for that theme (`chartStylePreference.ts`). */
  chartStyle: ChartStyle;
  setChartStyle: (s: ChartStyle) => void;
  /** The app's look (`themePreference.ts`), on `<html data-theme>`. */
  appTheme: AppTheme;
  setAppTheme: (t: AppTheme) => void;
  /** How a card shows a change: amount, %, or both (`changeDisplayPreference.ts`). */
  changeDisplay: ChangeDisplay;
  setChangeDisplay: (v: ChangeDisplay) => void;
  /** How «both» writes an amount of a thousand or more in a currency without decimals. */
  shortAmounts: ShortAmountForm;
  setShortAmounts: (v: ShortAmountForm) => void;
  /** Decimals of a % change. */
  pctDecimals: PctDecimals;
  setPctDecimals: (v: PctDecimals) => void;
  /** How the dashboard clocks write the time (24h | 12h; `clockFormatPreference.ts`). */
  clockFormat: ClockFormat;
  setClockFormat: (v: ClockFormat) => void;
  /** «Sounds», heard only under a theme that has them (`uiSounds.ts`). */
  uiSounds: boolean;
  setUiSounds: (v: boolean) => void;
};

const DisplayPreferencesContext = createContext<DisplayPreferencesContextValue | null>(null);

export function DisplayPreferencesProvider({ children }: { children: ReactNode }) {
  const [displayUnit, setDisplayUnitState] = useState<DisplayUnit>(readStoredUnit);
  const [decimalSeparator, setDecimalSeparatorState] = useState<DecimalSeparator>(
    readInitialDecimalSeparator
  );
  const [language, setLanguageState] = useState<AppLanguage>(readInitialLanguage);
  const [chartStyles, setChartStyles] = useState(readStoredChartStyles);
  const [appTheme, setAppThemeState] = useState<AppTheme>(readInitialAppTheme);
  const chartStyle = chartStyleFor(appTheme, chartStyles);
  const [changeDisplay, setChangeDisplayState] = useState<ChangeDisplay>(readInitialChangeDisplay);
  const [shortAmounts, setShortAmountsState] = useState<ShortAmountForm>(readInitialShortAmounts);
  const [pctDecimals, setPctDecimalsState] = useState<PctDecimals>(readInitialPctDecimals);
  const [clockFormat, setClockFormatState] = useState<ClockFormat>(readInitialClockFormat);

  const [uiSounds, setUiSoundsState] = useState(readInitialUiSounds);

  // Each preference splits into apply (side effects + state, shared with the
  // cross-tab storage handler below) and set (apply + persist; user-initiated).
  const applyDecimalSeparator = useCallback((s: DecimalSeparator) => {
    // Update the module-level formatter locale before React re-renders.
    setDecimalSeparatorForFormatting(s);
    setDecimalSeparatorState(s);
  }, []);

  const applyLanguage = useCallback((l: AppLanguage) => {
    // changeLanguage notifies react-i18next subscribers; the context state change
    // re-renders AppTree top-down so module-level i18n.t helpers re-run too.
    void i18n.changeLanguage(l);
    setLanguageState(l);
  }, []);

  const askedTheme = useRef(appTheme);
  const applyAppTheme = useCallback((t: AppTheme) => {
    askedTheme.current = t;
    // Rendered in the task that sets the attribute (a click, another tab's write, the fonts
    // arriving): a later render would let a frame show the new styles over the old drawings.
    const apply = () =>
      flushSync(() => {
        // Before React re-renders: a child's layout effect that reads a CSS colour (Pill, the
        // value map) runs before any effect of this provider.
        setThemeAttribute(t);
        setAppThemeState(t);
      });
    if (themeFontsReady(t)) {
      apply();
      return;
    }
    void loadThemeFonts(t).then(() => {
      if (askedTheme.current === t) apply();
    });
  }, []);

  const applyUiSounds = useCallback((v: boolean) => {
    setUiSoundsEnabled(v);
    setUiSoundsState(v);
  }, []);

  const setDisplayUnit = useCallback((u: DisplayUnit) => {
    setDisplayUnitState(u);
    try {
      localStorage.setItem(DISPLAY_UNIT_LS_KEY, u);
    } catch {
      /* ignore */
    }
  }, []);

  const setDecimalSeparator = useCallback(
    (s: DecimalSeparator) => {
      applyDecimalSeparator(s);
      persistDecimalSeparator(s);
    },
    [applyDecimalSeparator]
  );

  const setLanguage = useCallback(
    (l: AppLanguage) => {
      applyLanguage(l);
      persistLanguage(l);
    },
    [applyLanguage]
  );

  const setChartStyle = useCallback(
    (s: ChartStyle) => {
      setChartStyles((prev) => ({ ...prev, [appTheme]: s }));
      persistChartStyle(appTheme, s);
    },
    [appTheme]
  );

  const setAppTheme = useCallback(
    (t: AppTheme) => {
      applyAppTheme(t);
      persistAppTheme(t);
      // The click that switches to a theme with sounds greets; a theme without them is silent.
      if (t !== appTheme) playUiSound("theme-on", { gesture: true });
    },
    [applyAppTheme, appTheme]
  );

  const setUiSounds = useCallback(
    (v: boolean) => {
      applyUiSounds(v);
      persistUiSounds(v);
    },
    [applyUiSounds]
  );

  const setChangeDisplay = useCallback((v: ChangeDisplay) => {
    setChangeDisplayState(v);
    persistChangeDisplay(v);
  }, []);

  const setShortAmounts = useCallback((v: ShortAmountForm) => {
    setShortAmountsState(v);
    persistShortAmounts(v);
  }, []);

  const setPctDecimals = useCallback((v: PctDecimals) => {
    setPctDecimalsState(v);
    persistPctDecimals(v);
  }, []);

  const setClockFormat = useCallback((v: ClockFormat) => {
    setClockFormatState(v);
    persistClockFormat(v);
  }, []);

  // The chart CSS keys on `<html data-chart-style>`; a ChartStyleScope sets the same attribute
  // on a subtree to override it there.
  useEffect(() => {
    document.documentElement.dataset.chartStyle = chartStyle;
  }, [chartStyle]);

  // The attribute at mount; a change writes it in `applyAppTheme`.
  useEffect(() => {
    setThemeAttribute(appTheme);
  }, [appTheme]);

  // Cross-tab sync: another tab's preference write lands here as a `storage`
  // event (other tabs only, value actually changed) — apply without persisting.
  useEffect(() => {
    sweepRetiredStorage();
  }, []);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      const change = parsePreferenceStorageChange(e.key, e.newValue);
      if (!change) return;
      switch (change.pref) {
        case "displayUnit":
          setDisplayUnitState(change.value);
          break;
        case "decimalSeparator":
          applyDecimalSeparator(change.value);
          break;
        case "language":
          applyLanguage(change.value);
          break;
        case "chartStyle":
          setChartStyles((prev) => ({ ...prev, [change.theme]: change.value }));
          break;
        case "appTheme":
          applyAppTheme(change.value);
          break;
        case "changeDisplay":
          setChangeDisplayState(change.value);
          break;
        case "shortAmounts":
          setShortAmountsState(change.value);
          break;
        case "pctDecimals":
          setPctDecimalsState(change.value);
          break;
        case "clockFormat":
          setClockFormatState(change.value);
          break;
        case "uiSounds":
          applyUiSounds(change.value === "on");
          break;
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [applyDecimalSeparator, applyLanguage, applyAppTheme, applyUiSounds]);

  const value = useMemo(
    (): DisplayPreferencesContextValue => ({
      displayUnit,
      setDisplayUnit,
      decimalSeparator,
      setDecimalSeparator,
      language,
      setLanguage,
      chartStyle,
      setChartStyle,
      appTheme,
      setAppTheme,
      changeDisplay,
      setChangeDisplay,
      shortAmounts,
      setShortAmounts,
      pctDecimals,
      setPctDecimals,
      clockFormat,
      setClockFormat,
      uiSounds,
      setUiSounds,
    }),
    [
      displayUnit,
      setDisplayUnit,
      decimalSeparator,
      setDecimalSeparator,
      language,
      setLanguage,
      chartStyle,
      setChartStyle,
      appTheme,
      setAppTheme,
      changeDisplay,
      setChangeDisplay,
      shortAmounts,
      setShortAmounts,
      pctDecimals,
      setPctDecimals,
      clockFormat,
      setClockFormat,
      uiSounds,
      setUiSounds,
    ]
  );

  return (
    <DisplayPreferencesContext.Provider value={value}>{children}</DisplayPreferencesContext.Provider>
  );
}

export function useDisplayPreferences(): DisplayPreferencesContextValue {
  const ctx = useContext(DisplayPreferencesContext);
  if (!ctx) {
    throw new Error("useDisplayPreferences must be used within DisplayPreferencesProvider");
  }
  return ctx;
}

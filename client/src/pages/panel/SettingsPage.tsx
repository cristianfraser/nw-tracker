import { useState, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { APP_THEMES } from "../../themePreference";
import { chartStylesOfTheme, type ChartStyle } from "../../chartStylePreference";
import { CLOCK_FORMATS } from "../../clockFormatPreference";
import { PCT_DECIMALS, SHORT_AMOUNT_FORMS, type ChangeDisplay } from "../../changeDisplayPreference";
import { currencySymbol, formatPct, formatShortChange } from "../../format";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { ChartStylesPreviewModal } from "../../components/charts/ChartStylesPreviewModal";
import { RoughPolylines, roughPenFor } from "../../components/charts/roughShapes";
import { TaxResidencySection } from "../../components/panel/TaxResidencySection";
import { ClocksSettingsSection } from "../../components/panel/ClocksSettingsSection";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { Tooltip } from "../../components/ui/Tooltip";
import { useUiSoundScheme } from "../../uiSounds";
import { useWarmThemeFonts } from "../../useWarmThemeFonts";
import styles from "./SettingsPage.module.css";

const STYLE_SHORT_KEY: Record<ChartStyle, string> = {
  plain: "panelSettings.display.chartStyleShort.plain",
  pen: "panelSettings.display.chartStyleShort.pen",
  pencil: "panelSettings.display.chartStyleShort.pencil",
  marker: "panelSettings.display.chartStyleShort.marker",
  watercolor: "panelSettings.display.chartStyleShort.watercolor",
  crayon: "panelSettings.display.chartStyleShort.crayon",
};

/** The sample every chart style draws: one short series in an 80×30 box. */
const SAMPLE_RUNS: [number, number][][] = [
  [
    [3, 24],
    [16, 18],
    [30, 21],
    [44, 11],
    [58, 14],
    [77, 5],
  ],
];
const [SAMPLE_RUN] = SAMPLE_RUNS;
if (SAMPLE_RUN === undefined) throw new Error("SettingsPage: the chart style sample has no run");
const SAMPLE_POINTS = SAMPLE_RUN.map(([x, y]) => `${x},${y}`).join(" ");
const SAMPLE_COLOR = "#3d9cf9";

/** A chart style drawn as itself: the app's line in the plain style, the style's own pen otherwise. */
function ChartStyleSample({ style }: { style: ChartStyle }) {
  const pen = roughPenFor(style);
  return (
    <svg className={styles.sample} viewBox="0 0 80 30" aria-hidden="true">
      {pen ? (
        <RoughPolylines runs={SAMPLE_RUNS} color={SAMPLE_COLOR} pen={pen} seed={7} width={1.6} />
      ) : (
        <polyline points={SAMPLE_POINTS} fill="none" stroke={SAMPLE_COLOR} strokeWidth={1.6} />
      )}
    </svg>
  );
}

/** The sample the short-amount forms are shown on: a peso change of 1.219.504. */
const SHORT_SAMPLE = 1_219_504;
/** The sample the % decimals are shown on: 2,45 %. */
const PCT_SAMPLE = 2.45;

/** One setting: its name and what it changes, then its choices as a group. */
function Setting({ id, name, what, children }: { id: string; name: string; what: ReactNode; children: ReactNode }) {
  return (
    <li className={styles.setting}>
      <span className={styles.name} id={id}>
        {name}
      </span>
      <span className={`muted ${styles.what}`}>{what}</span>
      <span className={styles.choice} role="group" aria-labelledby={id}>
        {children}
      </span>
    </li>
  );
}

/**
 * /panel/settings: «Display» as a list of settings — each a line with its choices as text
 * buttons, the current one underlined (the chart controls' look); the chart style is picked from
 * a sample of each — then the dashboard's clocks, over the tax residency.
 */
export function SettingsPage() {
  const { t } = useTranslation();
  const {
    displayUnit,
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
  } = useDisplayPreferences();
  const soundScheme = useUiSoundScheme();
  const changeChoices: { value: ChangeDisplay; label: string; name: string }[] = [
    { value: "abs", label: currencySymbol(displayUnit, "bare").trim(), name: t("panelSettings.display.changeDisplayAbsName") },
    { value: "pct", label: "%", name: t("panelSettings.display.changeDisplayPctName") },
    { value: "both", label: t("panelSettings.display.changeDisplayBoth"), name: t("panelSettings.display.changeDisplayBoth") },
  ];
  const [previewOpen, setPreviewOpen] = useState(false);
  const warmThemeFonts = useWarmThemeFonts();
  // A theme with one chart style has nothing to pick: the setting is left out.
  const chartStyles = chartStylesOfTheme(appTheme);

  return (
    <>
      <section className={styles.frame}>
        <h2>{t("panelSettings.display.title")}</h2>
        <ul className={styles.settings}>
          <Setting id="nw-settings-lang" name={t("settings.language")} what={t("panelSettings.display.languageWhat")}>
            <span className="surface-controls__set">
              <button type="button" className={language === "es" ? "is-on" : undefined} aria-pressed={language === "es"} onClick={() => setLanguage("es")}>
                {t("settings.languageEs")}
              </button>
              <button type="button" className={language === "en" ? "is-on" : undefined} aria-pressed={language === "en"} onClick={() => setLanguage("en")}>
                {t("settings.languageEn")}
              </button>
            </span>
          </Setting>
          <Setting id="nw-settings-theme" name={t("panelSettings.display.theme")} what={t("panelSettings.display.themeWhat")}>
            <span className="surface-controls__set">
              {APP_THEMES.map((theme) => (
                <button
                  key={theme}
                  type="button"
                  className={appTheme === theme ? "is-on" : undefined}
                  aria-pressed={appTheme === theme}
                  onClick={() => setAppTheme(theme)}
                  {...warmThemeFonts}
                >
                  {t(`panelSettings.display.themes.${theme}`)}
                </button>
              ))}
            </span>
          </Setting>
          <Setting
            id="nw-settings-ds"
            name={t("app.displayPreferences.numberFormat")}
            what={t("panelSettings.display.numberFormatWhat")}
          >
            <span className={`surface-controls__set mono`}>
              <button
                type="button"
                className={decimalSeparator === "comma" ? "is-on" : undefined}
                aria-pressed={decimalSeparator === "comma"}
                onClick={() => setDecimalSeparator("comma")}
              >
                1.234,56
              </button>
              <button
                type="button"
                className={decimalSeparator === "period" ? "is-on" : undefined}
                aria-pressed={decimalSeparator === "period"}
                onClick={() => setDecimalSeparator("period")}
              >
                1,234.56
              </button>
            </span>
          </Setting>
          {soundScheme !== "none" ? (
            <Setting id="nw-settings-sounds" name={t("panelSettings.display.sounds")} what={t("panelSettings.display.soundsWhat")}>
              <span className="surface-controls__set">
                {[true, false].map((on) => (
                  <button
                    key={String(on)}
                    type="button"
                    className={uiSounds === on ? "is-on" : undefined}
                    aria-pressed={uiSounds === on}
                    onClick={() => setUiSounds(on)}
                  >
                    {t(on ? "panelSettings.display.soundsOn" : "panelSettings.display.soundsOff")}
                  </button>
                ))}
              </span>
            </Setting>
          ) : null}
          {chartStyles.length > 1 ? (
            <Setting
              id="nw-settings-chart-style"
              name={t("app.displayPreferences.chartStyle")}
              what={
                <>
                  {t("panelSettings.display.chartStyleWhat")}{" "}
                  <button type="button" className={styles.link} onClick={() => setPreviewOpen(true)}>
                    {t("panelSettings.display.compareCharts")}
                  </button>
                </>
              }
            >
              <span className={styles.styles}>
                {chartStyles.map((s) => (
                  <Tooltip key={s} content={t(`app.displayPreferences.chartStyles.${s}`)}>
                    <button
                      type="button"
                      className={`${styles.style} ${s === chartStyle ? styles.styleOn : ""}`}
                      aria-pressed={s === chartStyle}
                      onClick={() => setChartStyle(s)}
                    >
                      <ChartStyleSample style={s} />
                      {t(STYLE_SHORT_KEY[s])}
                    </button>
                  </Tooltip>
                ))}
              </span>
            </Setting>
          ) : null}
          <Setting
            id="nw-settings-change-display"
            name={t("panelSettings.display.changeDisplay")}
            what={t("panelSettings.display.changeDisplayWhat")}
          >
            <span className="surface-controls__set">
              {changeChoices.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  className={changeDisplay === c.value ? "is-on" : undefined}
                  aria-pressed={changeDisplay === c.value}
                  aria-label={c.name}
                  onClick={() => setChangeDisplay(c.value)}
                >
                  {c.label}
                </button>
              ))}
            </span>
          </Setting>
          <Setting
            id="nw-settings-short-amounts"
            name={t("panelSettings.display.shortAmounts")}
            what={t("panelSettings.display.shortAmountsWhat")}
          >
            <span className="surface-controls__set mono">
              {SHORT_AMOUNT_FORMS.map((form) => (
                <button
                  key={form}
                  type="button"
                  className={shortAmounts === form ? "is-on" : undefined}
                  aria-pressed={shortAmounts === form}
                  onClick={() => setShortAmounts(form)}
                >
                  {formatShortChange(SHORT_SAMPLE, HOME_CURRENCY, form) ?? t("panelSettings.display.shortAmountsOff")}
                </button>
              ))}
            </span>
          </Setting>
          <Setting
            id="nw-settings-pct-decimals"
            name={t("panelSettings.display.pctDecimals")}
            what={t("panelSettings.display.pctDecimalsWhat")}
          >
            <span className="surface-controls__set mono">
              {PCT_DECIMALS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={pctDecimals === d ? "is-on" : undefined}
                  aria-pressed={pctDecimals === d}
                  onClick={() => setPctDecimals(d)}
                >
                  {formatPct(PCT_SAMPLE, d)}
                </button>
              ))}
            </span>
          </Setting>
          <Setting
            id="nw-settings-clock-format"
            name={t("panelSettings.display.clockFormat")}
            what={t("panelSettings.display.clockFormatWhat")}
          >
            <span className="surface-controls__set mono">
              {CLOCK_FORMATS.map((f) => (
                <button
                  key={f}
                  type="button"
                  className={clockFormat === f ? "is-on" : undefined}
                  aria-pressed={clockFormat === f}
                  onClick={() => setClockFormat(f)}
                >
                  {f === "24h" ? t("panelSettings.display.clockFormat24") : t("panelSettings.display.clockFormat12")}
                </button>
              ))}
            </span>
          </Setting>
        </ul>
      </section>
      {/* Mounted only while open: the samples draw every style at once. */}
      {previewOpen && chartStyles.length > 1 ? <ChartStylesPreviewModal open onClose={() => setPreviewOpen(false)} /> : null}
      {/* The clocks are the person's (server rows): the read-only demo leaves the section out. */}
      {DEMO_EDITS_LIMITED ? null : <ClocksSettingsSection />}
      <TaxResidencySection />
    </>
  );
}

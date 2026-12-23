import { useState, type HTMLAttributes, type ReactNode } from "react";
import { oneOf, themeStore } from "../../themeTraits";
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

/** How the settings are laid out (the trait's contract: `styles/tokens.css`). */
const useSettingsForm = themeStore((get) =>
  oneOf("--settings-form", get("--settings-form"), ["list", "property-sheet"])
).use;

/** One setting: its name and what it changes, then its choices as a group. */
function Setting({ id, name, what, children }: { id: string; name: string; what: ReactNode; children: ReactNode }) {
  if (useSettingsForm() === "property-sheet") {
    return (
      <li>
        <fieldset className={styles.box}>
          <legend>{name}</legend>
          <p className={styles.boxWhat}>{what}</p>
          <div className={styles.options}>{children}</div>
        </fieldset>
      </li>
    );
  }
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

type Choice<T> = { value: T; label: string; /** The accessible name where the label is a symbol. */ name?: string };

/** One of several: buttons with the current one marked, or option buttons on a property sheet. */
function Choices<T extends string | number>({
  group,
  value,
  choices,
  onChange,
  mono = false,
  controlProps,
}: {
  /** The radios' group name. */
  group: string;
  value: T;
  choices: readonly Choice<T>[];
  onChange: (value: T) => void;
  mono?: boolean;
  controlProps?: HTMLAttributes<HTMLElement>;
}) {
  if (useSettingsForm() === "property-sheet") {
    return choices.map((c) => (
      <label key={c.value} className={styles.option} {...controlProps}>
        <input
          type="radio"
          name={group}
          checked={value === c.value}
          aria-label={c.name}
          onChange={() => onChange(c.value)}
        />
        <span className={mono ? "mono" : undefined} data-focus-label="">
          {c.label}
        </span>
      </label>
    ));
  }
  return (
    <span className={mono ? "surface-controls__set mono" : "surface-controls__set"}>
      {choices.map((c) => (
        <button
          key={c.value}
          type="button"
          className={value === c.value ? "is-on" : undefined}
          aria-pressed={value === c.value}
          aria-label={c.name}
          onClick={() => onChange(c.value)}
          {...controlProps}
        >
          {c.label}
        </button>
      ))}
    </span>
  );
}

/** A yes / no setting: an On / Off pair, or one check box on a property sheet. */
function Switch({ checkLabel, on, onChange }: { checkLabel: string; on: boolean; onChange: (on: boolean) => void }) {
  const { t } = useTranslation();
  if (useSettingsForm() === "property-sheet") {
    return (
      <label className={styles.option}>
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
        <span data-focus-label="">{checkLabel}</span>
      </label>
    );
  }
  return (
    <span className="surface-controls__set">
      {[true, false].map((value) => (
        <button
          key={String(value)}
          type="button"
          className={on === value ? "is-on" : undefined}
          aria-pressed={on === value}
          onClick={() => onChange(value)}
        >
          {t(value ? "panelSettings.display.soundsOn" : "panelSettings.display.soundsOff")}
        </button>
      ))}
    </span>
  );
}

/**
 * /panel/settings: «Display» as a list of settings — each a line with its choices as text
 * buttons, the current one underlined (the chart controls' look); the chart style is picked from
 * a sample of each — then the dashboard's clocks, over the tax residency. A theme may draw it as a
 * property sheet instead: each setting a group box of option buttons or a check box.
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
  const sheet = useSettingsForm() === "property-sheet";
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
        <ul className={sheet ? styles.boxes : styles.settings}>
          <Setting id="nw-settings-lang" name={t("settings.language")} what={t("panelSettings.display.languageWhat")}>
            <Choices
              group="nw-settings-lang"
              value={language}
              onChange={setLanguage}
              choices={[
                { value: "es", label: t("settings.languageEs") },
                { value: "en", label: t("settings.languageEn") },
              ]}
            />
          </Setting>
          <Setting id="nw-settings-theme" name={t("panelSettings.display.theme")} what={t("panelSettings.display.themeWhat")}>
            <Choices
              group="nw-settings-theme"
              value={appTheme}
              onChange={setAppTheme}
              choices={APP_THEMES.map((theme) => ({ value: theme, label: t(`panelSettings.display.themes.${theme}`) }))}
              controlProps={warmThemeFonts}
            />
          </Setting>
          <Setting
            id="nw-settings-ds"
            name={t("app.displayPreferences.numberFormat")}
            what={t("panelSettings.display.numberFormatWhat")}
          >
            <Choices
              group="nw-settings-ds"
              value={decimalSeparator}
              onChange={setDecimalSeparator}
              choices={[
                { value: "comma", label: "1.234,56" },
                { value: "period", label: "1,234.56" },
              ]}
              mono
            />
          </Setting>
          {soundScheme !== "none" ? (
            <Setting id="nw-settings-sounds" name={t("panelSettings.display.sounds")} what={t("panelSettings.display.soundsWhat")}>
              <Switch checkLabel={t("panelSettings.display.soundsEnable")} on={uiSounds} onChange={setUiSounds} />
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
            <Choices group="nw-settings-change-display" value={changeDisplay} onChange={setChangeDisplay} choices={changeChoices} />
          </Setting>
          <Setting
            id="nw-settings-short-amounts"
            name={t("panelSettings.display.shortAmounts")}
            what={t("panelSettings.display.shortAmountsWhat")}
          >
            <Choices
              group="nw-settings-short-amounts"
              value={shortAmounts}
              onChange={setShortAmounts}
              choices={SHORT_AMOUNT_FORMS.map((form) => ({
                value: form,
                label: formatShortChange(SHORT_SAMPLE, HOME_CURRENCY, form) ?? t("panelSettings.display.shortAmountsOff"),
              }))}
              mono
            />
          </Setting>
          <Setting
            id="nw-settings-pct-decimals"
            name={t("panelSettings.display.pctDecimals")}
            what={t("panelSettings.display.pctDecimalsWhat")}
          >
            <Choices
              group="nw-settings-pct-decimals"
              value={pctDecimals}
              onChange={setPctDecimals}
              choices={PCT_DECIMALS.map((d) => ({ value: d, label: formatPct(PCT_SAMPLE, d) }))}
              mono
            />
          </Setting>
          <Setting
            id="nw-settings-clock-format"
            name={t("panelSettings.display.clockFormat")}
            what={t("panelSettings.display.clockFormatWhat")}
          >
            <Choices
              group="nw-settings-clock-format"
              value={clockFormat}
              onChange={setClockFormat}
              choices={CLOCK_FORMATS.map((f) => ({
                value: f,
                label: f === "24h" ? t("panelSettings.display.clockFormat24") : t("panelSettings.display.clockFormat12"),
              }))}
              mono
            />
          </Setting>
        </ul>
      </section>
      {/* Mounted only while open: the samples draw every style at once. */}
      {previewOpen && chartStyles.length > 1 ? <ChartStylesPreviewModal open onClose={() => setPreviewOpen(false)} /> : null}
      {/* The clocks are the person's (server rows): the read-only demo leaves the section out. */}
      {DEMO_EDITS_LIMITED ? null : sheet ? (
        <div className={styles.sheetSection}>
          <ClocksSettingsSection />
        </div>
      ) : (
        <ClocksSettingsSection />
      )}
      {sheet ? (
        <div className={styles.sheetSection}>
          <TaxResidencySection />
        </div>
      ) : (
        <TaxResidencySection />
      )}
    </>
  );
}

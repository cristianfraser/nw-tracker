import { useMemo } from "react";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { HERO_DEFAULT_WINDOW, HERO_WINDOWS, HERO_WINDOW_DAYS, nextHeroWindow, sparklinePaths } from "../../heroSparkline";
import { useTranslation } from "../../i18n";
import { useLiveChartValue } from "../../liveChartCadence";
import { useHeldDashboardHeroSeries } from "../../queries/hooks";
import { useSurfaceTab } from "../../surfaceDisplayPrefs";
import { useNavGroupColor } from "../../useNavGroupColor";
import { loadableClass } from "../ui/Loadable";
import styles from "./HeroSparkline.module.css";

const VIEW_W = 300;
const VIEW_H = 40;

/**
 * The net-worth hero's sparkline: the server's points for the chosen window (`hero-series`), drawn
 * as a small area line with no axes; its label cycles 1M / 3M / 6M / 1Y (`home.hero`), a year until one is chosen. On the
 * charts' slow clock under live prices (`liveChartCadence.ts`); while its window loads it keeps the
 * line it drew, dimmed (an empty box at its height before the first).
 */
export function HeroSparkline() {
  const { t } = useTranslation();
  const stroke = useNavGroupColor()("net_worth", "total_nw");
  const { displayUnit } = useDisplayPreferences();
  const { tab: win, setTab } = useSurfaceTab("home.hero", HERO_WINDOWS, HERO_DEFAULT_WINDOW);
  const days = HERO_WINDOW_DAYS[win];
  const q = useHeldDashboardHeroSeries("home.hero", displayUnit, days, true);
  const values = useMemo(() => q.data?.points.map((p) => p.value) ?? null, [q.data]);
  const drawn = useLiveChartValue(values, `${q.data?.days ?? ""}|${q.unit ?? ""}|${values?.length ? "points" : "empty"}`, !q.loading);
  const paths = drawn ? sparklinePaths(drawn, VIEW_W, VIEW_H) : null;
  const windowName = t(`dashboard.hero.windows.${win}`);
  return (
    <div className={loadableClass(q.loading, styles.root)}>
      <svg className={`chart-svg ${styles.spark}`} viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="none" aria-hidden="true">
        {paths ? (
          <>
            <path d={paths.area} className={styles.area} />
            <path d={paths.line} className={styles.line} stroke={stroke} />
          </>
        ) : null}
      </svg>
      {q.error != null && q.data == null ? <span className={styles.error}>{t("common.loadFailed")}</span> : null}
      <button
        type="button"
        data-track="hero-window"
        className={styles.window}
        onClick={() => setTab(nextHeroWindow(win))}
        aria-label={t("dashboard.hero.windowCycle", { window: windowName })}
      >
        {t(`dashboard.hero.windowShort.${win}`)}
      </button>
    </div>
  );
}

/** The sparkline's blank at its height, for the nameless first-visit strip. */
export function HeroSparklineFrame() {
  return <div className={styles.root} aria-hidden="true" />;
}

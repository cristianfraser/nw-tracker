import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { aboutTraits } from "../../aboutTraits";
import { DASHBOARD_ALIAS_PATH } from "../../dashboardPath";
import styles from "./AboutFeatures.module.css";

/** The `--icon-set: pixel` drawings, one 16 by 16 SVG per feature id. */
const PIXEL_ICONS = import.meta.glob<string>("../../assets/win95/icons/*.svg", { eager: true, query: "?url", import: "default" });

function pixelIcon(id: string): string {
  const url = PIXEL_ICONS[`../../assets/win95/icons/${id}.svg`];
  if (!url) throw new Error(`about features: no pixel icon for ${id}`);
  return url;
}

/**
 * The About page's «What it does» band: one panel of cells split by hairlines, each feature a
 * link to the demo page that shows it (`demo.about.features.<id>`: name, one line, link label).
 */

type Feature = { id: string; to: string; icon: ReactNode };

/** 24-unit line icons, drawn in the text colour (stroke set by the stylesheet). */
const FEATURES: readonly Feature[] = [
  {
    id: "tracking",
    to: "/panel/activity",
    icon: (
      <>
        <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
        <path d="M21 3v5h-5" />
        <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
        <path d="M8 16H3v5" />
      </>
    ),
  },
  { id: "market", to: "/rates", icon: <path d="M22 12h-4l-3 9L9 3l-3 9H2" /> },
  {
    id: "netWorth",
    to: DASHBOARD_ALIAS_PATH,
    icon: (
      <>
        <path d="M3 3v18h18" />
        <path d="m19 9-5 5-4-4-3 3" />
      </>
    ),
  },
  {
    id: "expenses",
    to: "/flows/expenses",
    icon: (
      <>
        <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
        <circle cx="7.5" cy="7.5" r="0.6" fill="currentColor" />
      </>
    ),
  },
  {
    id: "tax",
    to: "/tax-return",
    icon: (
      <>
        <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
        <path d="M14 2v4a2 2 0 0 0 2 2h4" />
        <path d="M10 9H8" />
        <path d="M16 13H8" />
        <path d="M16 17H8" />
      </>
    ),
  },
  {
    id: "returns",
    to: DASHBOARD_ALIAS_PATH,
    icon: (
      <>
        <path d="M12 20V10" />
        <path d="M18 20V4" />
        <path d="M6 20v-4" />
      </>
    ),
  },
  {
    id: "property",
    to: "/real_estate",
    icon: (
      <>
        <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        <path d="M9 22V12h6v10" />
      </>
    ),
  },
  {
    id: "projections",
    to: "/projections",
    icon: (
      <>
        <path d="M22 7 13.5 15.5l-5-5L2 17" />
        <path d="M16 7h6v6" />
      </>
    ),
  },
  {
    id: "checks",
    to: "/panel/activity",
    icon: (
      <>
        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
        <path d="M22 4 12 14.01l-3-3" />
      </>
    ),
  },
];

export function AboutFeatures({ titleId }: { titleId: string }) {
  const { t } = useTranslation();
  const { icons } = aboutTraits.use();
  return (
    <div className={styles.band}>
      <h2 id={titleId} className={styles.title}>
        {t("demo.about.whatTitle")}
      </h2>
      <ul className={styles.grid}>
        {FEATURES.map((f) => (
          <li key={f.id} className={styles.cell}>
            <Link to={f.to} className={styles.feature}>
              <span className={styles.icon}>
                {icons === "pixel" ? (
                  <img src={pixelIcon(f.id)} width={32} height={32} alt="" />
                ) : (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    {f.icon}
                  </svg>
                )}
              </span>
              <span className={styles.body}>
                <b>{t(`demo.about.features.${f.id}.name`)}</b>
                <span className={styles.desc}>{t(`demo.about.features.${f.id}.desc`)}</span>
              </span>
              <span className={styles.go}>
                {t(`demo.about.features.${f.id}.link`)}
                <i aria-hidden="true" data-arrow="">→</i>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

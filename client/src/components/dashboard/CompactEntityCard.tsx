import { CardFigures } from "./cardReveal";
import type { ReactNode } from "react";
import type { DashboardCardValueVariant } from "./DashboardCardValue";
import { DashboardCardValue } from "./DashboardCardValue";
import { DashboardCardTitleRow } from "./DashboardCardTitleRow";
import { cn } from "../../cn";
import type { DisplayUnit } from "../../queries/keys";
import styles from "./CompactEntityCard.module.css";
import type { OffHoursPrice } from "../offHours/OffHoursMark";
import { useTranslation } from "../../i18n";
import type { CardSheetContent } from "./CardSheet";
import { useCardSheet } from "./useCardSheet";

export type CompactEntityCardProps = {
  /** Omit to skip the title row (e.g. the hero card, whose name repeats the page title). */
  label?: string;
  /** When set, label is rendered as a `Link`. */
  to?: string;
  /** The bucket's colour (`r,g,b`): the label becomes a pill in it. */
  labelColorRgb?: string | null;
  /** The balance in `unit` (null: none on file). */
  value: number | null;
  unit: DisplayUnit;
  animated?: boolean;
  fxMissing?: boolean;
  /** Lower opacity when linked sync source(s) are stale. */
  syncStale?: boolean;
  /** Priced by an off-hours trade (some account under it): the session icon, dimmed a little. */
  offHours?: OffHoursPrice | null;
  subtitle?: ReactNode;
  /** Day Δ rendered right-aligned on the balance row (e.g. `CardValueDayPl`). */
  valueDelta?: ReactNode;
  /** Deposits / Δ rows (e.g. `DashboardCardGroupMetrics`). */
  metrics?: ReactNode;
  /** `main` vs `breakdown`: number-flow alignment / animation (font size is shared). */
  valueVariant?: DashboardCardValueVariant;
  /** Optional account list / footer (e.g. cash bucket breakdown). */
  breakdown?: ReactNode;
  /** Under the balance: the dashboard hero's net-worth sparkline (`HeroSparkline`). */
  heroSlot?: ReactNode;
  /** What the card's sheet shows; a click on the card (or its title) opens it. */
  sheet?: CardSheetContent;
};

/**
 * Compact summary card (sub-group or account on a class page): title + optional Δ, single value.
 */
export function CompactEntityCard({
  label,
  to,
  labelColorRgb,
  value,
  unit,
  animated = true,
  subtitle,
  valueDelta,
  metrics,
  valueVariant = "breakdown",
  breakdown,
  fxMissing = false,
  syncStale = false,
  offHours = null,
  heroSlot,
  sheet,
}: CompactEntityCardProps) {
  const { t } = useTranslation();
  const cardSheet = useCardSheet(sheet);
  return (
    // The click is a pointer convenience: the title (or, untitled, the hidden button) opens the
    // sheet by keyboard.
    // react-doctor-disable-next-line react-doctor/no-noninteractive-element-interactions
    <div
      className={cn(
        styles.root,
        breakdown != null && breakdown !== false && styles.rootWithBreakdown,
        cardSheet.open && "card-opens-sheet"
      )}
      data-track={cardSheet.track}
      data-row-click={cardSheet.open ? "" : undefined}
      onClick={cardSheet.onCardClick}
    >
      {label != null ? (
        <DashboardCardTitleRow label={label} titleTo={to} colorRgb={labelColorRgb} onOpen={cardSheet.open} offHours={offHours} />
      ) : cardSheet.open && sheet ? (
        <button type="button" className="visually-hidden card-sheet-button" aria-haspopup="dialog" onClick={cardSheet.open}>
          {t("dashboard.cardSheet.details", { name: sheet.title })}
        </button>
      ) : null}
      {subtitle ? <span className={cn("muted", styles.subtitle)}>{subtitle}</span> : null}
      <CardFigures className="value mono">
        {/* No change flash on a summary card (the page's own total, an account's hero): only the
            detail cards and breakdown lines below it flash (2026-11-04). */}
        <DashboardCardValue
          value={value}
          unit={unit}
          animated={animated}
          variant={valueVariant}
          fxMissing={fxMissing}
          syncStale={syncStale}
          // A titled card draws the session icon after its title, not on the balance.
          offHours={label != null ? null : offHours}
        />
        {valueDelta}
      </CardFigures>
      {heroSlot}
      {metrics ? <CardFigures>{metrics}</CardFigures> : null}
      {breakdown}
      {cardSheet.sheet}
    </div>
  );
}

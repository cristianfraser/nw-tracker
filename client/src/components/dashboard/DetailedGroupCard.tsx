import { CardFigures } from "./cardReveal";
import type { ReactNode } from "react";
import { cn } from "../../cn";
import type { DisplayUnit } from "../../queries/keys";
import { DashboardCardTitleRow } from "./DashboardCardTitleRow";
import { DashboardCardValue } from "./DashboardCardValue";
import type { OffHoursPrice } from "../offHours/OffHoursMark";
import type { CardSheetContent } from "./CardSheet";
import { useCardSheet } from "./useCardSheet";

export type DetailedGroupCardProps = {
  title: string;
  /** When set, title is rendered as a `Link` (see `DashboardCardTitleRow`). */
  titleTo?: string;
  /** The bucket's colour (`r,g,b`): the title becomes a pill in it. */
  titleColorRgb?: string | null;
  /** The balance in `unit` (null: none on file). */
  value: number | null;
  unit: DisplayUnit;
  animated?: boolean;
  /** Day Δ rendered right-aligned on the balance row (e.g. `CardValueDayPl`). */
  valueDelta?: ReactNode;
  /** Deposits / Δ rows (e.g. `DashboardCardGroupMetrics`). */
  metrics?: ReactNode;
  /** Breakdown list or other footer content. */
  breakdown?: ReactNode;
  /** Extra classes on the outer `card` wrapper (e.g. `card--cash`). */
  className?: string;
  /** Outer wrapper classes (default: stretched detail card). */
  outerClassName?: string;
  fxMissing?: boolean;
  /** Lower opacity when all contributing accounts have stale sync sources. */
  syncStale?: boolean;
  /** Priced by an off-hours trade (some account under it): the session icon, dimmed a little. */
  offHours?: OffHoursPrice | null;
  /** What the card's sheet shows; a click on the card (or its title) opens it. */
  sheet?: CardSheetContent;
  /** A line under the balance (the credit cards' «due in N days», `CardDueNote`). */
  note?: ReactNode;
};

/**
 * Full-height dashboard / group summary card: title, main value, optional metrics and breakdown.
 */
export function DetailedGroupCard({
  title,
  titleTo,
  titleColorRgb,
  value,
  unit,
  animated = true,
  valueDelta,
  metrics,
  breakdown,
  className,
  outerClassName = "card card--detail card--detail-stretch",
  fxMissing = false,
  syncStale = false,
  offHours = null,
  sheet,
  note,
}: DetailedGroupCardProps) {
  const cardSheet = useCardSheet(sheet);
  return (
    // The click is a pointer convenience: the title button opens the sheet by keyboard.
    // react-doctor-disable-next-line react-doctor/no-noninteractive-element-interactions
    <div className={cn(outerClassName, className, cardSheet.open && "card-opens-sheet")} onClick={cardSheet.onCardClick}>
      <DashboardCardTitleRow label={title} titleTo={titleTo} colorRgb={titleColorRgb} onOpen={cardSheet.open} />
      <CardFigures className="value">
        <DashboardCardValue
          flashOnChange
          value={value}
          unit={unit}
          animated={animated}
          fxMissing={fxMissing}
          syncStale={syncStale}
          offHours={offHours}
        />
        {valueDelta}
      </CardFigures>
      {note}
      {metrics ? <CardFigures>{metrics}</CardFigures> : null}
      {breakdown}
      {cardSheet.sheet}
    </div>
  );
}

import { createPortal } from "react-dom";
import { cn } from "../../cn";
import {
  roundedMetricDelta,
  roundedMetricDeposits,
  type CardBreakdownLine,
  type CardGroupMetricsByPeriod,
} from "../../dashboardCardBreakdown";
import { useTranslation } from "../../i18n";
import { cardPeriodPct, type NavCardPeriod } from "../../navCardPct";
import type { DisplayUnit } from "../../queries/keys";
import type { NavPctByPeriod } from "../../types";
import { ModalDrawer } from "../ui/ModalDrawer";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import type { OffHoursPrice } from "../offHours/OffHoursMark";
import { CardRevealScope } from "./cardReveal";
import { ChangeFigure } from "./ChangeFigure";
import { BreakdownStartsOpen } from "./breakdownOpenChoices";
import { DashboardCardBreakdown } from "./DashboardCardBreakdown";
import { cardDeltaFractionDigits, DepositedMetricFlow } from "./DashboardCardGroupMetrics";
import { DashboardCardsValueGroup, DashboardCardValue } from "./DashboardCardValue";
import styles from "./CardSheet.module.css";

/**
 * What a strip card's sheet shows — only figures the card already has (no fetch): its balance,
 * its metrics and %, its breakdown, and its page (the title).
 */
export type CardSheetContent = {
  title: string;
  /** The group's page, opened by the sheet's title; none for a page's own summary card. */
  to?: string;
  /** The balance in `unit`. */
  value: number | null;
  unit: DisplayUnit;
  metricsByPeriod: CardGroupMetricsByPeriod;
  /** The % per period that goes with `metricsByPeriod`; undefined: no % (a liability). */
  pct?: NavPctByPeriod;
  fxMissing?: boolean;
  syncStale?: boolean;
  offHours?: OffHoursPrice | null;
  breakdown?: { lines: CardBreakdownLine[]; bottomLines?: CardBreakdownLine[] } | null;
};

type Row = { period: NavCardPeriod; label: string; deposits: number | null; delta: number | null };

/**
 * A strip card's sheet (docs/history/dashboard-mobile-redesign-plan.md, phase 3): a bottom sheet on a
 * phone and a centred dialog from 880 (a responsive `ModalDrawer`, so focus stays inside, Escape and
 * a backdrop tap close it). Every period × deposits and change in the chosen display (amounts in full: there is
 * room), the groups (every one open, folding only in the sheet), and its page through the title
 * (a theme with a plain title: a button under the bar).
 *
 * Rendered into `document.body`: inside the card it would inherit the card's type and line height,
 * and the card's own state (its reveal scope) is reset here, and so is its number-flow group: a portal
 * keeps React context, so the strip's group would otherwise make every number in the sheet — closed
 * (display:none) most of the time — measure itself on each live card update.
 */
export function CardSheet({
  open,
  onClose,
  content,
}: {
  open: boolean;
  onClose: () => void;
  content: CardSheetContent;
}) {
  const { t } = useTranslation();
  const { metricsByPeriod: m, unit, pct } = content;
  const fractionDigits = cardDeltaFractionDigits(m, unit);
  const narrow = useIsNarrowViewport();
  const rows: Row[] = [
    // The day has no deposits figure on the card, so none here either.
    { period: "day", label: t("dashboard.cardChange.day"), deposits: null, delta: roundedMetricDelta(m.day, unit, "period") },
    {
      period: "month",
      label: t("dashboard.cardChange.month"),
      deposits: roundedMetricDeposits(m.month, "period"),
      delta: roundedMetricDelta(m.month, unit, "period"),
    },
    {
      period: "year",
      label: t("dashboard.cardChange.year"),
      deposits: roundedMetricDeposits(m.year, "period"),
      delta: roundedMetricDelta(m.year, unit, "period"),
    },
    {
      period: "total",
      label: t("dashboard.cardChange.total"),
      deposits: roundedMetricDeposits(m.month, "total"),
      delta: roundedMetricDelta(m.month, unit, "total"),
    },
  ];
  const breakdown = content.breakdown;
  return createPortal(
    <CardRevealScope pending={false}>
      <DashboardCardsValueGroup>
      <ModalDrawer
        open={open}
        onClose={onClose}
        title={content.title}
        titleLink={content.to ? { to: content.to, openLabel: t("common.openPage") } : undefined}
        windowIcon
        className={styles.sheet}
        closeAriaLabel={t("common.close")}
        subtitle={
          <span className={cn(styles.value, "mono")}>
            <DashboardCardValue
              value={content.value}
              unit={unit}
              animated={false}
              variant="main"
              fxMissing={content.fxMissing}
              syncStale={content.syncStale}
              offHours={content.offHours}
            />
          </span>
        }
      >
        <table className={styles.periods}>
          <thead>
            <tr>
              <th scope="col">
                <span className="visually-hidden">{t("dashboard.cardSheet.period")}</span>
              </th>
              <th scope="col">{t("dashboard.cardSheet.deposits")}</th>
              <th scope="col">{t("dashboard.cardSheet.change")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.period}>
                <th scope="row">{row.label}</th>
                <td className="mono">
                  <DepositedMetricFlow value={row.deposits} unit={unit} animated={false} />
                </td>
                <td>
                  <ChangeFigure
                    delta={row.delta}
                    pct={cardPeriodPct(pct, row.period)}
                    unit={unit}
                    fractionDigits={fractionDigits}
                    animated={false}
                    short={false}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {breakdown && (breakdown.lines.length > 0 || (breakdown.bottomLines?.length ?? 0) > 0) ? (
          <div className={styles.groups}>
            <BreakdownStartsOpen>
              <DashboardCardBreakdown
                lines={breakdown.lines}
                bottomLines={breakdown.bottomLines}
                unit={unit}
                animated={false}
                rowToggles
                // A liability's card has no % and its lines no day (`pct` undefined).
                dayFigures={pct ? { fractionDigits, narrow } : undefined}
              />
            </BreakdownStartsOpen>
          </div>
        ) : null}
      </ModalDrawer>
      </DashboardCardsValueGroup>
    </CardRevealScope>,
    document.body
  );
}

import { useMemo } from "react";
import { CardDueLine, DashboardCardBreakdown } from "./DashboardCardBreakdown";
import { CardValueDayPl, DashboardCardGroupMetrics } from "./DashboardCardGroupMetrics";
import { DetailedGroupCard } from "./DetailedGroupCard";
import {
  breakdownForNavChild,
  mainValueForNavChild,
  navChildCardHasActivity,
  requireNavCardMetrics,
} from "../../portfolioNavDashboardCards";
import { compareDashboardCardMainDesc } from "../../dashboardCardBreakdown";
import type { DashboardResponse, NavTreeNodeDto } from "../../types";
import { resolveNavTreeLabel } from "../../sidebarNavFromApi";
import type { DisplayUnit } from "../../queries/keys";
import { offHoursPriceOfNavValue } from "../offHours/OffHoursMark";
import { navCardPct, navNodeShowsPct } from "../../navCardPct";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";

export type PortfolioNavChildDetailCardsProps = {
  dash: Pick<
    DashboardResponse,
    "accounts" | "liabilities_breakdown" | "dashboard_layout" | "card_metrics_by_slug"
  > & { pending?: boolean };
  navChildren: NavTreeNodeDto[];
  /** The payload's unit (every figure of `dash` is in it). */
  unit: DisplayUnit;
  animated?: boolean;
  /**
   * False under a liability (`navNodeShowsPct` of the strip's parent): its account leaves carry no
   * Pasivos marker of their own, so they inherit the parent's «no %».
   */
  parentShowsPct: boolean;
};

/** Second-row dashboard-style cards for first-level portfolio nav children (subset of dashboard accounts). */
export function PortfolioNavChildDetailCards({
  dash,
  navChildren,
  unit,
  animated = true,
  parentShowsPct,
}: PortfolioNavChildDetailCardsProps) {
  // On a phone a card's groups start folded and a whole group row is its toggle.
  const narrow = useIsNarrowViewport();
  const sorted = useMemo(() => {
    const filtered = navChildren.filter(
      (c) =>
        c.route_path?.trim() &&
        (c.chart_inactive !== true || navChildCardHasActivity(dash, c))
    );
    // By balance, largest first. Before the bundle (a pending dash, every balance 0) by the nav
    // tree's `card_order_value` — the same balance at yesterday's close — so the pending cards
    // sit where the loaded ones will.
    const rankValue = (c: NavTreeNodeDto) =>
      dash.pending ? (c.card_order_value ?? null) : mainValueForNavChild(dash, c);
    return [...filtered].sort((a, b) => compareDashboardCardMainDesc(rankValue(a), rankValue(b)));
  }, [navChildren, dash]);

  if (!sorted.length) return null;

  return (
    <>
      {sorted.map((child) => {
        const value = mainValueForNavChild(dash, child);
        const entry = requireNavCardMetrics(dash, child);
        const metricsByPeriod = entry.child;
        const br = breakdownForNavChild(child, dash);
        const rp = child.route_path?.trim() ?? "";
        const cashClass =
          child.slug === "cash_eqs" ||
          child.slug === "cash_savings" ||
          child.asset_group_slug?.startsWith("cash_eqs")
            ? "card--cash"
            : "";
        const fxMissing = entry.value.fx_missing;
        const syncStale = entry.value.sync_stale;
        // The detail card shows the `child` metrics, so its % is the matching `row_pct`.
        const pct = parentShowsPct && navNodeShowsPct(child) ? navCardPct(entry, "child") : undefined;
        const title = resolveNavTreeLabel(child);

        return (
          <DetailedGroupCard
            key={child.node_id}
            title={title}
            titleTo={rp || undefined}
            titleColorRgb={child.color_rgb}
            value={value}
            unit={unit}
            fxMissing={fxMissing}
            syncStale={syncStale}
            offHours={offHoursPriceOfNavValue(entry.value)}
            animated={animated}
            className={cashClass}
            note={entry.upcoming_due?.length && !dash.pending ? <CardDueLine due={entry.upcoming_due} /> : null}
            sheet={
              dash.pending
                ? undefined
                : {
                    title,
                    to: rp || undefined,
                    value,
                    unit,
                    metricsByPeriod,
                    pct,
                    fxMissing,
                    syncStale,
                    offHours: offHoursPriceOfNavValue(entry.value),
                    breakdown: br ? { lines: br.lines, bottomLines: br.bottomLines } : null,
                  }
            }
            valueDelta={
              <CardValueDayPl
                metricsByPeriod={metricsByPeriod}
                pct={pct}
                unit={unit}
                animated={animated}
                offHours={offHoursPriceOfNavValue(entry.value)}
              />
            }
            metrics={
              <DashboardCardGroupMetrics
                metricsByPeriod={metricsByPeriod}
                pct={pct}
                unit={unit}
                animated={animated}
              />
            }
            breakdown={
              br ? (
                <DashboardCardBreakdown
                  lines={br.lines}
                  bottomLines={br.bottomLines}
                  pinBottomToCard={br.pinBottom}
                  unit={unit}
                  animated={false}
                  rowToggles={narrow}
                />
              ) : null
            }
          />
        );
      })}
    </>
  );
}

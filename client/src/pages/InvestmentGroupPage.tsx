import type { ReactNode } from "react";
import { cn } from "../cn";
import { useTranslation } from "../i18n";
import {
  GroupGlanceStrip,
  GroupGlanceTable,
  GroupGlanceTitle,
  type GlancePendingNode,
} from "../components/group/GroupGlance";
import { GroupInfoBase, type GroupInfoPortfolioStrip } from "../components/group/GroupInfoBase";
import { PageGridTile } from "../components/layout/PageGridTile";
import { loadableClass } from "../components/ui/Loadable";
import type { GroupInfoTableAccount } from "../useGroupInfoConsolidatedTables";
import type { GroupGlanceDto, GroupGlanceRowDto } from "../types";
import styles from "./InvestmentGroupPage.module.css";

/**
 * The page of a group at or under «Inversiones» (`NavTreeNodeDto.investment_glance`;
 * docs/history/investment-group-pages-plan.md) and, in its cash form (`cash`: `NavTreeNodeDto.cash_glance`;
 * docs/remaining-pages-redesign-plan.md item C), of a group of the cash bucket: a title line
 * (value, day P/L, positions · aportes · total), the band [valuation chart | value map, the sold children under it], the strip
 * [composition of today's value | día / mes / año], the children table (server `group_glance` on
 * the nav context), the pair [«Valor por posición» | «P/L mensual»] , then
 * Rentabilidad | Detalle, the movements and the export. No card strip, no accounts tree. The
 * charts are the group page's (built by `GroupInfoPage`), the tables `GroupInfoBase`'s. One
 * column below 880, in DOM order.
 *
 * A cash group keeps the frame and leaves out what reads a return: the strip is [balance by
 * currency | change of the balance], the table has no % or P/L columns, «Saldo por cuenta» takes
 * the pair's row alone (no «P/L mensual»), there is no Rentabilidad list and Detalle spans the page.
 */
export function InvestmentGroupPage({
  cash = false,
  title,
  glance,
  glanceLoading,
  slug,
  pendingTree,
  loading,
  portfolio,
  tableAccounts,
  exportSlot,
  valuationChart,
  valueMap,
  positionsChart,
  plChart,
  colorForRow,
  totalColor,
}: {
  /** The page's cash form (the nav node's `cash_glance`). */
  cash?: boolean;
  /** The nav node's label (the title while the glance is pending). */
  title: string;
  /** The nav context's `group_glance`; undefined while pending. */
  glance: GroupGlanceDto | undefined;
  /** The nav context is not this unit's yet: the title figures, the strip and the table dim. */
  glanceLoading: boolean;
  /** The group's slug (the pending table reads the viewer's stored open choices by it). */
  slug: string;
  /** The nav node's children and theirs (the pending table's rows). */
  pendingTree: readonly GlancePendingNode[];
  /** The page bundle is a placeholder or held (its charts dim; the page itself dims on `glanceLoading`). */
  loading: boolean;
  portfolio: GroupInfoPortfolioStrip | null;
  tableAccounts: readonly GroupInfoTableAccount[];
  exportSlot: ReactNode;
  /** «Valorización y aportes» (the group total and its aportes). */
  valuationChart: ReactNode;
  /** The value map (always the map, its own día / mes / año row). */
  valueMap: ReactNode;
  /** «Valor por posición» (stacked value, or the share view) with its own Período; carries the
   *  pair's shared Rango in its title row when there is no «P/L mensual» beside it. */
  positionsChart: ReactNode;
  /** «P/L mensual», whose title row carries its own Período and the pair's shared Rango; null when the loaded bundle says the group has no P/L. Not drawn on a cash page. */
  plChart: ReactNode | null;
  /** A child row's dot colour (the charts' colour maps). */
  colorForRow: (row: GroupGlanceRowDto) => string;
  /** The total row's dot colour (the group's). */
  totalColor: string;
}) {
  const { t } = useTranslation();
  return (
    <GroupInfoBase
      title={title}
      loading={loading}
      mainFigureLoading={glanceLoading}
      portfolio={portfolio}
      charts={null}
      tableAccounts={tableAccounts}
      accountsTree={null}
      exportSlot={exportSlot}
      layout={{
        titleRow: <GroupGlanceTitle glance={glance} fallbackTitle={title} loading={glanceLoading} />,
        arrange: ({ returns, detail, flows, exportRow }) => (
          <>
            <PageGridTile id="investment-band" className={cn("page-grid", styles.band)}>
              <div className={cn("chart-grid chart-grid--full-line", styles.bandChart)}>{valuationChart}</div>
              <div className={cn("chart-grid chart-grid--full-line", styles.bandMap)}>
                {valueMap}
              </div>
            </PageGridTile>

            <PageGridTile
              id="investment-strip"
              className={loadableClass(glanceLoading, cn("page-grid", styles.strip))}
              aria-busy={glanceLoading || undefined}
            >
              <GroupGlanceStrip glance={glance} cash={cash} />
            </PageGridTile>

            <PageGridTile id="investment-table" className={styles.tableTile}>
              <GroupGlanceTable
                glance={glance}
                title={title}
                slug={slug}
                pendingTree={pendingTree}
                colorFor={colorForRow}
                totalColor={totalColor}
                loading={glanceLoading}
                cash={cash}
              />
            </PageGridTile>

            <PageGridTile id="investment-pair" className={cn("page-grid", styles.pair)}>
              <div className={cn("chart-grid chart-grid--full-line", styles.pairFirst, cash && styles.pairAlone)}>
                {positionsChart}
              </div>
              {cash ? null : (
                <div className={cn("chart-grid chart-grid--full-line", styles.pairSecond)}>
                  {plChart ?? (
                    <>
                      <h2>{t("accountDetail.positionGlance.plMonthlyTitle")}</h2>
                      <p className="muted">{t("accountDetail.monthlyPerfNotEnough")}</p>
                    </>
                  )}
                </div>
              )}
            </PageGridTile>

            {returns && !cash ? (
              <PageGridTile id="returns" className={styles.narrow}>
                {returns}
              </PageGridTile>
            ) : null}

            {detail ? (
              <PageGridTile
                id="detail"
                className={cash ? styles.fullRow : cn(styles.wide, returns != null && styles.second)}
              >
                {detail}
              </PageGridTile>
            ) : null}

            {flows ? (
              <PageGridTile id="wealth-flows" className={styles.fullRow}>
                {flows}
              </PageGridTile>
            ) : null}

            {exportRow ? (
              <PageGridTile id="export" className="page-tile--end">
                {exportRow}
              </PageGridTile>
            ) : null}
          </>
        ),
      }}
    />
  );
}

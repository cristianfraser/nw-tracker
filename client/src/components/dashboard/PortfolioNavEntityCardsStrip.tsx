import { memo, useMemo, type ReactNode } from "react";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { CardValueDayPl, DashboardCardGroupMetrics } from "./DashboardCardGroupMetrics";
import { CompactEntityCard } from "./CompactEntityCard";
import { PortfolioEntityCardsStrip } from "./PortfolioEntityCardsStrip";
import { CardRevealScope } from "./cardReveal";
import { PortfolioNavAccountsSummaryTable } from "./PortfolioNavAccountsSummaryTable";
import { PortfolioNavChildDetailCards } from "./PortfolioNavChildDetailCards";
import {
  inactiveAccountNavLeaf,
  navChildCardHasActivity,
  navParentMainValue,
  routableNavStripChildren,
  requireNavCardMetrics,
} from "../../portfolioNavDashboardCards";
import {
  portfolioStripAccountChildren,
  portfolioStripGroupChildren,
  portfolioStripSummaryHubs,
} from "../../portfolioNavFromApi";
import { resolveNavTreeLabel } from "../../sidebarNavFromApi";
import type { DashboardResponse, NavTreeNodeDto } from "../../types";
import type { DisplayUnit } from "../../queries/keys";
import { offHoursPriceOfNavValue } from "../offHours/OffHoursMark";
import { navCardPct, navNodeShowsPct } from "../../navCardPct";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";

type StripDash = Pick<
  DashboardResponse,
  "accounts" | "liabilities_breakdown" | "dashboard_layout" | "card_metrics_by_slug"
> & { pending?: boolean };

export type PortfolioNavEntityCardsStripProps = {
  dash: StripDash;
  parentNavNode: NavTreeNodeDto;
  /** The payload's unit (every figure of `dash` is in it). */
  unit: DisplayUnit;
  animated?: boolean;
  /** Nodes for `parentNavNode.linked_card_slugs`, resolved by the page against the sidebar nav. */
  linkedCardNavChildren?: NavTreeNodeDto[];
  /** Under the page's own summary card's balance (the dashboard's sparkline); a stable element. */
  heroSlot?: ReactNode;
  /** Right of the summary row's cards (the dashboard's clocks); a stable element. */
  summaryAside?: ReactNode;
};

type NavSummaryCardProps = {
  dash: StripDash;
  node: NavTreeNodeDto;
  label?: string;
  to?: string;
  /** The payload's unit (every figure of `dash` is in it). */
  unit: DisplayUnit;
  animated: boolean;
  /** Whether the card shows a % (false for a liability). */
  showsPct: boolean;
  heroSlot?: ReactNode;
};

/**
 * A nav node's own summary card: the hero on the node's page, and a spread hub's card beside
 * the hero on its parent's page — one rendering, so both show the same numbers.
 */
function NavSummaryCard({
  dash,
  node,
  label,
  to,
  unit,
  animated,
  showsPct,
  heroSlot,
}: NavSummaryCardProps) {
  const value = navParentMainValue(dash, node);
  const entry = requireNavCardMetrics(dash, node);
  const metricsByPeriod = entry.parent;
  // The summary card shows the `parent` metrics, so its % is the matching `parent_pct`.
  const pct = showsPct ? navCardPct(entry, "parent") : undefined;
  const offHours = offHoursPriceOfNavValue(entry.value);
  return (
    <CompactEntityCard
      label={label}
      to={to}
      labelColorRgb={node.color_rgb}
      value={value}
      unit={unit}
      animated={animated}
      offHours={offHours}
      valueVariant="main"
      heroSlot={heroSlot}
      sheet={
        dash.pending
          ? undefined
          : {
              title: label ?? resolveNavTreeLabel(node),
              to,
              value,
              unit,
              metricsByPeriod,
              pct,
              fxMissing: entry.value.fx_missing,
              syncStale: entry.value.sync_stale,
              offHours,
            }
      }
      valueDelta={
        <CardValueDayPl
          metricsByPeriod={metricsByPeriod}
          pct={pct}
          unit={unit}
          animated={animated}
          offHours={offHours}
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
    />
  );
}

const NO_LINKED_CARD_NAV_CHILDREN: NavTreeNodeDto[] = [];

/**
 * Portfolio strip: compact parent (plus a summary card per spread hub), optional detailed group
 * children, and — on leaf buckets — one accounts summary table for the account leaves.
 *
 * Memoized: its page re-renders each time any of its queries answers (several times per price
 * move), the strip only when its own payload, node or unit changes.
 */
export const PortfolioNavEntityCardsStrip = memo(function PortfolioNavEntityCardsStrip({
  dash,
  parentNavNode,
  unit,
  animated = true,
  linkedCardNavChildren = NO_LINKED_CARD_NAV_CHILDREN,
  heroSlot,
  summaryAside,
}: PortfolioNavEntityCardsStripProps) {
  // On a phone the summary cards after the hero join the detail block's two columns.
  const narrow = useIsNarrowViewport();
  // Memoized, so its figures follow the number format and language through its own subscription.
  useDisplayPreferences();
  const summaryHubs = useMemo(() => portfolioStripSummaryHubs(parentNavNode), [parentNavNode]);
  // Beside other summary cards the parent's is titled too (repeating the page title), so the
  // cards' rows line up.
  const parentLabel = summaryHubs.length > 0 ? resolveNavTreeLabel(parentNavNode) : undefined;

  const stripGroupChildren = useMemo(
    () => portfolioStripGroupChildren(parentNavNode),
    [parentNavNode]
  );

  const stripAccountChildren = useMemo(
    () => portfolioStripAccountChildren(parentNavNode),
    [parentNavNode]
  );

  /**
   * Beside accounts a sub-bucket is one more row of the accounts table, not a detail card
   * (Portafolio IPSA among Acciones' stocks) — a leaf of this page, sorted by balance with them.
   */
  const groupsAsRows = stripAccountChildren.length > 0 && stripGroupChildren.length > 0;

  /**
   * A chart-inactive sub-bucket listed as a detail card stays only while some period still
   * shows activity, as `PortfolioNavChildDetailCards` keeps it. Listed beside accounts it is a
   * liquidated table row instead (below).
   */
  const filteredGroupChildren = useMemo(
    () =>
      routableNavStripChildren(stripGroupChildren).filter((c) =>
        c.chart_inactive !== true
          ? true
          : !groupsAsRows && navChildCardHasActivity(dash, c)
      ),
    [stripGroupChildren, groupsAsRows, dash]
  );

  const filteredAccountChildren = useMemo(
    () => routableNavStripChildren(stripAccountChildren),
    [stripAccountChildren]
  );

  const accountCardChildren = useMemo(
    () => [...filteredAccountChildren, ...(groupsAsRows ? filteredGroupChildren : [])],
    [filteredAccountChildren, groupsAsRows, filteredGroupChildren]
  );

  /**
   * The table's liquidated rows, as the server lists them (`card_metrics_by_slug[…].liquidated`):
   * chart-inactive sub-buckets beside accounts and the chart-inactive accounts the nav tree
   * omits — every one that ever held money, so the Total column stays complete.
   */
  const liquidated = dash.card_metrics_by_slug?.[parentNavNode.slug]?.liquidated ?? null;
  const liquidatedChildren = useMemo(() => {
    if (!liquidated) return [];
    const groups = liquidated.group_slugs.map((slug) => {
      const node = parentNavNode.children.find((c) => c.slug === slug);
      if (!node) throw new Error(`liquidated sub-bucket "${slug}" is not a child of ${parentNavNode.slug}`);
      return node;
    });
    const accounts = liquidated.account_ids.map((id) => {
      const row = dash.accounts.find((r) => r.account_id === id);
      if (!row) throw new Error(`liquidated account ${id} has no dashboard row`);
      return inactiveAccountNavLeaf(row);
    });
    return [...groups, ...accounts];
  }, [liquidated, parentNavNode, dash.accounts]);

  /** Groups hosted from elsewhere in the tree (Efectivo ← Pasivos > tarjeta de crédito). */
  const detailChildren = useMemo(
    () => [...(groupsAsRows ? [] : filteredGroupChildren), ...linkedCardNavChildren],
    [groupsAsRows, filteredGroupChildren, linkedCardNavChildren]
  );

  const showDetailSlots = detailChildren.length > 0;
  const showAccountsTable = accountCardChildren.length + liquidatedChildren.length > 0;
  /**
   * A page whose cards are only its own summary (a leaf bucket: Acciones) shows that summary
   * as the table's first «Total» row instead of a card.
   */
  const tableCarriesPage = showAccountsTable && !showDetailSlots && summaryHubs.length === 0;

  const isCashParent = parentNavNode.slug === "cash_eqs" || parentNavNode.slug === "cash_savings";

  return (
    // Before the bundle (a nav-framed dash) the figures are laid out hidden; the real ones fade in.
    <CardRevealScope pending={dash.pending === true}>
      <PortfolioEntityCardsStrip
        compactStripClassName={isCashParent ? "card--cash" : undefined}
        compactSlot={
          tableCarriesPage ? null : (
            <NavSummaryCard
              dash={dash}
              node={parentNavNode}
              label={parentLabel}
              unit={unit}
              animated={animated}
              showsPct={navNodeShowsPct(parentNavNode)}
              heroSlot={heroSlot}
            />
          )
        }
        summaryJoinsDetail={narrow}
        summaryAside={summaryAside}
        summarySlots={summaryHubs.map((hub) => ({
          key: hub.node_id,
          slot: (
            <NavSummaryCard
              dash={dash}
              node={hub}
              label={resolveNavTreeLabel(hub)}
              to={hub.route_path?.trim() || undefined}
              unit={unit}
              animated={animated}
              showsPct={navNodeShowsPct(hub)}
            />
          ),
        }))}
        detailSlots={
          showDetailSlots ? (
            <PortfolioNavChildDetailCards
              dash={dash}
              navChildren={detailChildren}
              unit={unit}
              animated={animated}
              parentShowsPct={navNodeShowsPct(parentNavNode)}
            />
          ) : null
        }
        accountsTableSlot={
          showAccountsTable ? (
            <PortfolioNavAccountsSummaryTable
              dash={dash}
              pageNode={parentNavNode}
              navChildren={accountCardChildren}
              liquidatedChildren={liquidatedChildren}
              showTotalRow={tableCarriesPage}
              unit={unit}
              animated={animated}
            />
          ) : null
        }
      />
    </CardRevealScope>
  );
});

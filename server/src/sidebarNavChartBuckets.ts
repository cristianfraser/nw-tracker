import { CACHE_KEY_SIDEBAR_NAV } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { accountChartInactive } from "./accountChartInactive.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { db } from "./db.js";
import { linkedCardsOwedInUnit } from "./nodeValue.js";
import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import { chartBucketsDtoForNavNode, peakGridYmds } from "./groupChartBuckets.js";
import { getNavChartGroupNodeBySlug, getSidebarNavPayload, type NavTreeNodeDto } from "./navTree.js";
import { cardOrderValue, glanceRowsForNode } from "./navGlanceOrder.js";
import { orderingCloseYmd } from "./periodAnchorDates.js";
import { stripBlockOrder } from "./stripBlockOrder.js";

/**
 * Annotate the sidebar-nav `main` forest with each group node's grouped chart structure
 * (`chart_buckets`), so the client's loading skeleton can render the same bucket lines the real
 * grouped blocks will carry. Plans are computed from the SAME node source the chart payloads use
 * (`getNavChartGroupNodeBySlug` semantics: chart-inactive-inclusive net_worth tree, Pasivos
 * subtree fallback) — the sidebar tree itself omits chart-inactive accounts, which could change
 * a plan whose buckets are account nodes.
 */
export function annotateSidebarNavChartBuckets(main: NavTreeNodeDto[]): NavTreeNodeDto[] {
  const orderYmd = orderingCloseYmd();
  const annotate = (node: NavTreeNodeDto): NavTreeNodeDto => {
    const children = node.children.map(annotate);
    const isGroupPageNode =
      node.account_id == null && node.expense_account_id == null && Boolean(node.route_path?.trim());
    const full = isGroupPageNode ? getNavChartGroupNodeBySlug(node.slug) : null;
    const chartBuckets = full ? chartBucketsDtoForNavNode(full) : null;
    // A glance page's table rows, for its pending table (navGlanceOrder.ts): from the
    // chart-inactive-inclusive node, whose sold-out children are rows of the table.
    const glanceKind = node.cash_glance ? "cash" : node.investment_glance ? "investment" : null;
    const glanceRows = glanceKind ? glanceRowsForNode(full ?? node, glanceKind, orderYmd) : null;
    const cardValue = isGroupPageNode ? cardOrderValue(node.slug, orderYmd) : null;
    const blockOrder = isGroupPageNode ? stripBlockOrder(node, orderYmd) : {};
    return {
      ...node,
      children,
      ...(blockOrder.top ? { strip_block_order: blockOrder.top } : {}),
      ...(blockOrder.nested ? { strip_nested_order: blockOrder.nested } : {}),
      ...(chartBuckets ? { chart_buckets: chartBuckets } : {}),
      ...(glanceRows ? { glance_rows: glanceRows } : {}),
      ...(cardValue != null ? { card_order_value: cardValue } : {}),
    };
  };

  return main.map(annotate);
}

/**
 * The net-worth tree (the home strip's) with each group node's `card_order_value`, so the
 * pending strip ranks its detail cards as the loaded one will (navGlanceOrder.ts).
 */
export function annotateNetWorthCardOrder(root: NavTreeNodeDto): NavTreeNodeDto {
  const orderYmd = orderingCloseYmd();
  const annotate = (node: NavTreeNodeDto): NavTreeNodeDto => {
    const children = node.children.map(annotate);
    const isGroupPageNode =
      node.account_id == null && node.expense_account_id == null && Boolean(node.route_path?.trim());
    const cardValue = isGroupPageNode ? cardOrderValue(node.slug, orderYmd) : null;
    const blockOrder = isGroupPageNode ? stripBlockOrder(node, orderYmd) : {};
    return {
      ...node,
      children,
      ...(cardValue != null ? { card_order_value: cardValue } : {}),
      ...(blockOrder.top ? { strip_block_order: blockOrder.top } : {}),
      ...(blockOrder.nested ? { strip_nested_order: blockOrder.nested } : {}),
    };
  };
  return annotate(root);
}

/**
 * The sidebar payload (`GET /api/meta/sidebar-nav`), cached with the page bundle's lifetime: its
 * chart-inactive flags read the accounts' month series, and a nav-tree edit clears the whole cache
 * (`seedNavTree`). Shared with the visited-pages warm.
 */
export function cachedSidebarNavPayload() {
  return getAggregationCached(CACHE_KEY_SIDEBAR_NAV, () => {
    const built = getSidebarNavPayload();
    return {
      ...built,
      schema_version: DTO_SCHEMA_VERSIONS.sidebar_nav,
      net_worth: built.net_worth ? annotateNetWorthCardOrder(built.net_worth) : null,
      main: annotateSidebarNavChartBuckets(built.main),
    };
  });
}

/**
 * The sidebar payload built in pieces, for the cache warmer. Its build reads, per account of the
 * net-worth tree, whether the account is chart-inactive (its month series and today's holding) and,
 * for a page past the band budget, its month-end marks (each band's peak, `navNodePeakClp`), plus
 * the linked cards' owed for the cash card's order. What those read is cached (the account's
 * monthly perf rows, the history tier's marks and card walk) and the same month-end marks are what
 * the home overview sums, so they are read here one account at a time with the loop given back
 * between, and the payload's own build finds them in memory. Cold on the demo person the payload
 * alone held the loop about 200 ms on the laptop.
 */
export async function warmSidebarNavPayload(between: () => Promise<void>): Promise<void> {
  const accountIds = (
    db.prepare(`SELECT DISTINCT account_id FROM portfolio_group_items WHERE account_id IS NOT NULL`).all() as {
      account_id: number;
    }[]
  ).map((r) => r.account_id);
  const grid = peakGridYmds();
  for (const id of accountIds) {
    accountChartInactive(id);
    await between();
    for (const ymd of grid) {
      accountMarkClpAtYmd(id, ymd);
      await between();
    }
  }
  linkedCardsOwedInUnit(orderingCloseYmd(), "clp");
  await between();
  cachedSidebarNavPayload();
}

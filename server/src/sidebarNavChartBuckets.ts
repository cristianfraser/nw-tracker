import { CACHE_KEY_SIDEBAR_NAV } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import { chartBucketsDtoForNavNode } from "./groupChartBuckets.js";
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

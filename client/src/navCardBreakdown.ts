import type { CardBreakdownLine } from "./dashboardCardBreakdown";
import {
  accountLineMeta,
  compareDashboardCardMainDesc,
  dashboardAccountRowsById,
  groupLineMeta,
} from "./dashboardCardBreakdown";
import {
  accountCountsTowardGroupTotals,
  hasMaterialDashboardBalance,
  isChartActiveAccount,
} from "./accountGroupTotals";
import { navAccountIdSet, requireNavCardMetrics } from "./navCardMetrics";
import { accountBreakdownBlockKey, breakdownBlockKey, capBreakdownBlocks, type BreakdownBlock } from "./stripBreakdownCap";
import { mixedNavChildren, stripChartBucketNavNodes } from "./navChartBuckets";
import {
  portfolioStripAccountChildren,
  portfolioStripGroupChildren,
} from "./portfolioNavFromApi";
import { resolveNavTreeLabel } from "./sidebarNavFromApi";
import type { DashboardAccountRow, DashboardResponse, NavTreeNodeDto } from "./types";

type BreakdownDash = Pick<DashboardResponse, "accounts" | "card_metrics_by_slug"> & {
  /** The strip's frame before the bundle: rows from the nav tree, every listed leaf a line. */
  pending?: boolean;
};

function accountDetailPath(accountId: number): string {
  return `/account/${accountId}`;
}

/**
 * Rows a breakdown lists: counted, chart-active, with a balance (visibility, not a figure); in a
 * pending dash every nav leaf, its balance not known yet.
 */
function valueRows(rows: DashboardAccountRow[], pending = false): DashboardAccountRow[] {
  return rows.filter(
    (a) =>
      accountCountsTowardGroupTotals(a) &&
      isChartActiveAccount(a) &&
      (pending || hasMaterialDashboardBalance(a))
  );
}

function sortByValueDesc<T extends { value: number | null }>(items: T[]): T[] {
  return [...items].sort((a, b) => compareDashboardCardMainDesc(a.value, b.value));
}

function accountLines(
  rows: DashboardAccountRow[],
  depth: 0 | 1 | 2
): CardBreakdownLine[] {
  return sortByValueDesc(
    rows.map((r) => ({
      label: r.name,
      value: r.current_value,
      depth,
      to: accountDetailPath(r.account_id),
      ...accountLineMeta(r),
    }))
  );
}

/**
 * A group's line: the server's un-netted balance of its members (`value.members`), shown while
 * one of its accounts is listed. Never a Σ of rows here.
 */
function groupLine(
  g: NavTreeNodeDto,
  listedRows: DashboardAccountRow[],
  depth: 0 | 1 | 2,
  dash: BreakdownDash,
  rowsById: Map<number, DashboardAccountRow>
): CardBreakdownLine | null {
  if (!listedRows.length) return null;
  const { members } = requireNavCardMetrics(dash, g).value;
  const gPath = g.route_path?.trim();
  return {
    label: resolveNavTreeLabel(g),
    value: members,
    depth,
    ...(gPath ? { to: gPath } : {}),
    ...groupLineMeta(
      listedRows.map((r) => r.account_id),
      rowsById
    ),
  };
}

function rowsUnder(node: NavTreeNodeDto, rows: DashboardAccountRow[]): DashboardAccountRow[] {
  const ids = navAccountIdSet(node);
  return rows.filter((r) => ids.has(r.account_id));
}

type ValuedBlock = BreakdownBlock<CardBreakdownLine> & { value: number | null };

/** One block per account row (its line), by value: a list of sibling account lines. */
function accountBlocks(rows: DashboardAccountRow[], depth: 0 | 1 | 2): ValuedBlock[] {
  return sortByValueDesc(
    rows.map((r) => ({
      key: accountBreakdownBlockKey(r.account_id),
      value: r.current_value,
      lines: accountLines([r], depth),
    }))
  );
}

/**
 * Blocks for a node that holds accounts beside sub-buckets: each first-level child one line at
 * `depth`, sub-buckets listed as leaves (their accounts are on their own page), by value.
 */
function mixedChildBlocks(
  children: NavTreeNodeDto[],
  rows: DashboardAccountRow[],
  depth: 1 | 2,
  dash: BreakdownDash,
  rowsById: Map<number, DashboardAccountRow>
): ValuedBlock[] {
  const out: ValuedBlock[] = [];
  for (const c of children) {
    if (c.account_id != null) {
      out.push(...accountBlocks(rows.filter((r) => r.account_id === c.account_id), depth));
      continue;
    }
    const line = groupLine(c, rowsUnder(c, rows), depth, dash, rowsById);
    if (line) out.push({ key: breakdownBlockKey(c), value: line.value, lines: [line] });
  }
  return sortByValueDesc(out);
}

function breakdownBlockForNavNode(
  node: NavTreeNodeDto,
  activeRows: DashboardAccountRow[],
  dash: BreakdownDash,
  rowsById: Map<number, DashboardAccountRow>,
  card: NavTreeNodeDto,
  leafLike = false
): CardBreakdownLine[] | null {
  const nodeRows = rowsUnder(node, activeRows);
  if (!nodeRows.length) return null;
  if (node.account_id != null) {
    // An account bucket: a head line under the nav label, then the account itself.
    const row = nodeRows[0]!;
    const rp = node.route_path?.trim();
    return [
      {
        label: resolveNavTreeLabel(node),
        value: row.current_value,
        depth: 0,
        ...(rp ? { to: rp } : {}),
        ...groupLineMeta([row.account_id], rowsById),
      },
      ...accountLines(nodeRows, 1),
    ];
  }
  const head = groupLine(node, nodeRows, 0, dash, rowsById)!;
  if (leafLike) return [head];
  // The lines under a head line are capped like the card's top level (`stripBreakdownCap.ts`).
  const capped = (blocks: ValuedBlock[], parent: NavTreeNodeDto, depth: 1 | 2) =>
    capBreakdownBlocks(blocks, card, dash, { parent, depth });
  const lines: CardBreakdownLine[] = [head];

  const mixed = mixedNavChildren(node);
  if (mixed) {
    lines.push(...capped(mixedChildBlocks(mixed, nodeRows, 1, dash, rowsById), node, 1));
    return lines;
  }

  const innerGroups = portfolioStripGroupChildren(node).filter((c) => c.route_path?.trim());
  if (innerGroups.length >= 1) {
    const groupBlocks: ValuedBlock[] = [];
    for (const g of innerGroups) {
      const gRows = rowsUnder(g, nodeRows);
      const line = groupLine(g, gRows, 1, dash, rowsById);
      if (!line) continue;
      const gLines: CardBreakdownLine[] = [line];
      const gMixed = mixedNavChildren(g);
      if (gMixed) {
        gLines.push(...capped(mixedChildBlocks(gMixed, gRows, 2, dash, rowsById), g, 2));
      } else {
        const accountKids = portfolioStripAccountChildren(g);
        if (accountKids.length >= 1) {
          const leafIds = new Set<number>();
          for (const ak of accountKids) {
            for (const id of navAccountIdSet(ak)) leafIds.add(id);
          }
          gLines.push(...capped(accountBlocks(gRows.filter((r) => leafIds.has(r.account_id)), 2), g, 2));
        } else {
          gLines.push(...capped(accountBlocks(gRows, 2), g, 2));
        }
      }
      groupBlocks.push({ key: breakdownBlockKey(g), value: line.value, lines: gLines });
    }
    lines.push(...capped(groupBlocks, node, 1));
    return lines;
  }

  lines.push(...capped(accountBlocks(nodeRows, 1), node, 1));
  return lines;
}

/**
 * The tree as the card's rows see it: an account leaf is listed while its own dashboard row holds
 * something (`chart_inactive` unset), whether the tree in hand still listed it or had left it out
 * (`inactive_account_children`). The tree and the rows are two requests, so after a write one can
 * be newer than the other; the row decides, so a line comes and goes with its figures. An account
 * with no row (the pending strip's rows are the tree's leaves) keeps the tree's say.
 */
export function stripNavViewForRows(node: NavTreeNodeDto, rows: readonly DashboardAccountRow[]): NavTreeNodeDto {
  const rowById = new Map(rows.map((r) => [r.account_id, r]));
  const view = (n: NavTreeNodeDto): NavTreeNodeDto => {
    if (n.account_id != null) return n;
    const children: NavTreeNodeDto[] = [];
    for (const c of n.children) {
      if (c.account_id == null) {
        children.push(view(c));
        continue;
      }
      const row = rowById.get(c.account_id);
      if (row == null || isChartActiveAccount(row)) children.push(c);
    }
    for (const c of n.inactive_account_children ?? []) {
      const row = c.account_id != null ? rowById.get(c.account_id) : undefined;
      if (row != null && isChartActiveAccount(row)) children.push(c);
    }
    const { inactive_account_children: _left, ...rest } = n;
    return { ...rest, children };
  };
  return view(node);
}

/**
 * Card breakdown from immediate nav child buckets under `navNode` (matches chart agrupado
 * buckets), over the tree as the rows see it ({@link stripNavViewForRows}). Group lines carry
 * the server's balances; account lines their own row's.
 */
export function buildNavCardBreakdown(
  treeNode: NavTreeNodeDto,
  dash: BreakdownDash
): CardBreakdownLine[] | null {
  const navNode = stripNavViewForRows(treeNode, dash.accounts);
  const scopedRows = rowsUnder(navNode, dash.accounts);
  const active = valueRows(scopedRows, dash.pending === true);
  if (!active.length) return null;
  const rowsById = dashboardAccountRowsById(scopedRows);

  const childNodes = stripChartBucketNavNodes(navNode);
  /**
   * Too few children to bucket (a single-account leaf such as Ahorros y reservas): list the
   * node's own accounts flat, the way a bucket's sole account already renders through the
   * nesting collapse.
   */
  if (childNodes.length === 0) {
    return capBreakdownBlocks(accountBlocks(active, 0), navNode, dash);
  }

  // Beside accounts a sub-bucket is listed as a leaf (Portafolio IPSA among Acciones' stocks).
  const leafLikeGroups = mixedNavChildren(navNode) != null;
  const blocks: { key: string; value: number | null; lines: CardBreakdownLine[] }[] = [];
  for (const child of childNodes) {
    const block = breakdownBlockForNavNode(
      child,
      active,
      dash,
      rowsById,
      navNode,
      leafLikeGroups && child.account_id == null
    );
    if (!block?.length) continue;
    blocks.push({ key: breakdownBlockKey(child), value: block[0]!.value, lines: block });
  }
  if (!blocks.length) return null;
  return capBreakdownBlocks(sortByValueDesc(blocks), navNode, dash);
}

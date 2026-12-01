import { accountChartInactive } from "./accountChartInactive.js";
import { colorRgbOfLargestBalanceAccount, getAccountColorRgb, rgbTripletToCss } from "./chartColorRgb.js";
import { cardIdleSettled } from "./cards/idleSettled.js";
import { cardHasGroupLane, cardNavRetired, cardSuperseded, supersededTargetLast4 } from "./cards/lifecycle.js";
import { resolveMasterAccountIdForCardLast4 } from "./cards/config.js";
import { db } from "./db.js";
import type { NavTreeNodeDto } from "./navTreeTypes.js";

export type { NavTreeNodeDto };

type LiabilityGroupRow = {
  id: number;
  parent_id: number | null;
  slug: string;
  label: string;
  sort_order: number;
  label_i18n_key: string | null;
  route_path: string | null;
  liability_kind: string | null;
  color_rgb: string | null;
};

type LiabilityItemRow = {
  group_id: number;
  item_kind: "group" | "account";
  child_group_id: number | null;
  account_id: number | null;
  sort_order: number;
};

function loadLiabilityGroups(): LiabilityGroupRow[] {
  return db
    .prepare(
      `SELECT id, parent_id, slug, label, sort_order, label_i18n_key, route_path, liability_kind, color_rgb
       FROM liability_groups
       ORDER BY sort_order, id`
    )
    .all() as LiabilityGroupRow[];
}

function loadLiabilityItems(): LiabilityItemRow[] {
  return db
    .prepare(
      `SELECT group_id, item_kind, child_group_id, account_id, sort_order
       FROM liability_group_items
       ORDER BY sort_order, id`
    )
    .all() as LiabilityItemRow[];
}

function pruneEmptyLiabilityNavGroups(nodes: NavTreeNodeDto[]): NavTreeNodeDto[] {
  return nodes
    .map((n) => ({ ...n, children: pruneEmptyLiabilityNavGroups(n.children) }))
    .filter((n) => n.account_id != null || n.children.length > 0);
}

/**
 * The tree's options. `includeChartInactiveAccounts` (the control panel): keep every account —
 * chart-inactive ones, retired, idle and superseded cards. `keepIdleSettledCards` (the chart tree,
 * `getNavChartGroupNodeBySlug`): keep a card that stopped billing and owes nothing as a leaf, so a
 * group's chart buckets do not depend on whether a card is idle today; the sidebar drops it.
 */
export type LiabilityTreeOptions = { includeChartInactiveAccounts?: boolean; keepIdleSettledCards?: boolean };

function accountLeaf(
  group: LiabilityGroupRow,
  accountId: number,
  accountMeta: Map<number, { name: string; color_rgb: string }>
): NavTreeNodeDto {
  const meta = accountMeta.get(accountId);
  const color_rgb = meta?.color_rgb ?? getAccountColorRgb(accountId);
  return {
    node_id: `liab-acc.${accountId}`,
    slug: `liability_account_${accountId}`,
    label: meta?.name ?? `Account ${accountId}`,
    label_i18n_key: null,
    route_path: `/account/${accountId}`,
    active_prefix: null,
    nav_end: true,
    show_leaf_hyphen: true,
    account_id: accountId,
    portfolio_group_id: null,
    expense_account_id: null,
    expense_account_slug: null,
    // A card leaf names its asset group, as card leaves always have (placeholder pages read it).
    asset_group_slug: group.liability_kind === "credit_card" ? "credit_cards" : "liabilities",
    kind_slug: null,
    dashboard_bucket_slug: null,
    exclude_from_parent_total: false,
    investment_glance: false,
    cash_glance: false,
    // A card leaf says whether the group page's lanes draw it, so their pending frame has its row.
    ...(group.liability_kind === "credit_card" ? { has_cc_lane: cardHasGroupLane(accountId) } : {}),
    api_group: null,
    api_subgroup: group.liability_kind,
    color_rgb,
    color: rgbTripletToCss(color_rgb),
    group_kind: "bucket",
    children: [],
  };
}

function buildLiabilityNode(
  group: LiabilityGroupRow,
  itemsByGroup: Map<number, LiabilityItemRow[]>,
  groupsById: Map<number, LiabilityGroupRow>,
  accountMeta: Map<number, { name: string; color_rgb: string }>,
  options: LiabilityTreeOptions,
  extraLeavesByGroup: ReadonlyMap<number, readonly number[]>
): NavTreeNodeDto {
  const items = itemsByGroup.get(group.id) ?? [];
  const keepAll = options.includeChartInactiveAccounts === true;
  const children: NavTreeNodeDto[] = [];
  const memberIds = new Set<number>();
  const pushGroupChild = (node: NavTreeNodeDto) => {
    children.push(node);
    for (const id of node.member_account_ids ?? []) memberIds.add(id);
  };

  for (const item of items) {
    if (item.item_kind === "group" && item.child_group_id != null) {
      const child = groupsById.get(item.child_group_id);
      if (child) {
        pushGroupChild(buildLiabilityNode(child, itemsByGroup, groupsById, accountMeta, options, extraLeavesByGroup));
      }
    } else if (item.item_kind === "account" && item.account_id != null) {
      memberIds.add(item.account_id);
      if (!keepAll) {
        if (accountChartInactive(item.account_id)) continue;
        // A retired card, and one that stopped billing and owes nothing, stays a member (group
        // totals keep its history) but leaves the nav; the chart tree keeps the idle one a leaf.
        const isCard = group.liability_kind === "credit_card";
        if (isCard && cardNavRetired(item.account_id)) continue;
        if (isCard && options.keepIdleSettledCards !== true && cardIdleSettled(item.account_id)) continue;
      }
      children.push(accountLeaf(group, item.account_id, accountMeta));
    }
  }
  // The panel's tree also shows the group's superseded cards (no group item: tracked on a successor).
  for (const accountId of extraLeavesByGroup.get(group.id) ?? []) children.push(accountLeaf(group, accountId, accountMeta));

  // An explicit colour wins; otherwise the largest member's, as for a portfolio group.
  const groupColor = group.color_rgb ?? colorRgbOfLargestBalanceAccount([...memberIds]);

  return {
    node_id: group.slug,
    slug: group.slug,
    label: group.label,
    label_i18n_key: group.label_i18n_key,
    route_path: group.route_path ?? "/liabilities",
    active_prefix: group.route_path ?? "/liabilities",
    nav_end: false,
    show_leaf_hyphen: true,
    account_id: null,
    portfolio_group_id: null,
    liability_group_id: group.id,
    expense_account_id: null,
    expense_account_slug: null,
    asset_group_slug: "liabilities",
    kind_slug: null,
    dashboard_bucket_slug: null,
    exclude_from_parent_total: false,
    investment_glance: false,
    cash_glance: false,
    api_group: null,
    api_subgroup: group.liability_kind,
    color_rgb: groupColor,
    color: groupColor ? rgbTripletToCss(groupColor) : null,
    group_kind: "bucket",
    member_account_ids: [...memberIds].sort((a, b) => a - b),
    children: pruneEmptyLiabilityNavGroups(children),
  };
}

/**
 * The superseded card masters (no group item: their statements are tracked on a successor), each
 * under the group that holds its successor (followed down a chain of successors), else the first
 * credit-card group: where the control panel's tree shows them. A superseded card with no
 * credit-card group to sit in is left out of the map: the panel lists it under «Not in the tree»
 * (the client's `looseAccounts`).
 */
function supersededCardLeavesByGroup(
  groups: readonly LiabilityGroupRow[],
  items: readonly LiabilityItemRow[]
): Map<number, number[]> {
  const groupOfAccount = new Map<number, number>();
  for (const item of items) if (item.item_kind === "account" && item.account_id != null) groupOfAccount.set(item.account_id, item.group_id);
  const firstCardGroup = groups.find((g) => g.liability_kind === "credit_card");
  const masters = db
    .prepare(`SELECT id FROM accounts WHERE import_key LIKE 'credit_card_master|%' ORDER BY import_key`)
    .all() as { id: number }[];
  const out = new Map<number, number[]>();
  for (const { id } of masters) {
    if (!cardSuperseded(id) || groupOfAccount.has(id)) continue;
    let groupId: number | undefined;
    const seen = new Set<number>([id]);
    for (let at = id; groupId == null; ) {
      const last4 = supersededTargetLast4(at);
      const next = last4 == null ? null : resolveMasterAccountIdForCardLast4(last4);
      if (next == null || seen.has(next)) break;
      seen.add(next);
      groupId = groupOfAccount.get(next);
      at = next;
    }
    groupId ??= firstCardGroup?.id;
    if (groupId == null) continue;
    const list = out.get(groupId) ?? [];
    list.push(id);
    out.set(groupId, list);
  }
  return out;
}

/**
 * Pasivos > tarjeta de crédito / hipoteca > accounts (DB-driven liability_groups). The nav leaves
 * out chart-inactive accounts, retired cards and cards that stopped billing and owe nothing; with
 * `includeChartInactiveAccounts` (the control panel) every account is a leaf, superseded cards too.
 */
export function getLiabilitiesNavChildren(options: LiabilityTreeOptions = {}): NavTreeNodeDto[] {
  const groups = loadLiabilityGroups();
  const items = loadLiabilityItems();
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const itemsByGroup = new Map<number, LiabilityItemRow[]>();
  for (const item of items) {
    const arr = itemsByGroup.get(item.group_id) ?? [];
    arr.push(item);
    itemsByGroup.set(item.group_id, arr);
  }
  const extraLeavesByGroup =
    options.includeChartInactiveAccounts === true ? supersededCardLeavesByGroup(groups, items) : new Map<number, number[]>();

  const accountIds = new Set<number>();
  for (const item of items) {
    if (item.account_id != null) accountIds.add(item.account_id);
  }
  for (const ids of extraLeavesByGroup.values()) for (const id of ids) accountIds.add(id);

  const accountMeta = new Map<
    number,
    { name: string; color_rgb: string }
  >();
  if (accountIds.size > 0) {
    const ph = [...accountIds].map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT id, name, color_rgb FROM accounts WHERE id IN (${ph})`
      )
      .all(...accountIds) as {
      id: number;
      name: string;
      color_rgb: string | null;
    }[];
    for (const r of rows) {
      accountMeta.set(r.id, {
        name: r.name,
        color_rgb: r.color_rgb ?? getAccountColorRgb(r.id),
      });
    }
  }

  const roots = groups.filter((g) => g.parent_id == null);
  return roots.map((g) => buildLiabilityNode(g, itemsByGroup, groupsById, accountMeta, options, extraLeavesByGroup));
}

export {
  creditCardLiabilityLinkRowsForCashCard,
  linkedCreditCardClpForCashCardAsOf,
  linkedCreditCardClpForCashCardByDates,
  type CreditCardCashLinkRow,
} from "./linkedCreditCards.js";

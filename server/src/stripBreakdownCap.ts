/**
 * The home strip's breakdown cap (`STRIP_BREAKDOWN_MAX_LINES`, contracts `apiConstants.ts`): a
 * card lists at most that many top-level blocks, the rest one «+N more» line. The cut and the
 * left-out sum are the server's — the client only draws (GUIDELINES «The server computes display
 * shapes»); `client/src/stripBreakdownCap.ts` states which blocks it draws from this payload and
 * throws when its own blocks are not the ones named here.
 *
 * A block is what the client's `navCardBreakdown.ts` / `buildRealEstateCardBreakdown` draw under
 * one top-level line: a sub-group's head line with its nested lines, or one account line. The
 * enumeration below mirrors those builders over the nav tree (the sidebar's view of it: chart-inactive
 * nodes are not in it); keys: `a:<account id>` / `g:<group slug>`.
 */
import { STRIP_BREAKDOWN_MAX_LINES } from "nw-tracker-contracts/dto/apiConstants";
import type { NavBreakdownCapDto } from "nw-tracker-contracts/dto/dashboard";
import { chartBucketGroupChildren, isLiabilityGroupNavNode } from "./groupChartBuckets.js";
import type { NavTreeNodeDto } from "./navTree.js";

export type StripBlockSource = { key: string; node: NavTreeNodeDto };
export type StripBlock = { key: string; value: number | null };

function accountBlockKey(accountId: number): string {
  return `a:${accountId}`;
}

function blockKey(node: NavTreeNodeDto): string {
  return node.account_id != null ? accountBlockKey(node.account_id) : `g:${node.slug}`;
}

/** The tree the strip draws: chart-inactive nodes are the sidebar's omissions. */
function withoutInactive(node: NavTreeNodeDto): NavTreeNodeDto {
  return {
    ...node,
    children: (node.children ?? []).filter((c) => c.chart_inactive !== true).map(withoutInactive),
  };
}

function isAccountLeaf(n: NavTreeNodeDto): boolean {
  return n.account_id != null && n.account_id > 0;
}

function accountChildren(n: NavTreeNodeDto): NavTreeNodeDto[] {
  return (n.children ?? []).filter((c) => isAccountLeaf(c) && Boolean(c.route_path?.trim()));
}

function mixedChildren(n: NavTreeNodeDto): NavTreeNodeDto[] | null {
  const groups = chartBucketGroupChildren(n);
  const accounts = accountChildren(n);
  if (groups.length === 0 || accounts.length === 0) return null;
  return [...groups, ...accounts];
}

/** The nodes that each become one top-level block (`stripChartBucketNavNodes` on the client, unranked). */
function topLevelNodes(n: NavTreeNodeDto): NavTreeNodeDto[] {
  const mixed = mixedChildren(n);
  if (mixed) return mixed;
  const groups = chartBucketGroupChildren(n);
  const accounts = accountChildren(n);
  if (groups.length >= 2) return groups;
  if (groups.length === 1) {
    const sole = groups[0]!;
    const soleMixed = mixedChildren(sole);
    if (soleMixed) return soleMixed;
    const innerAccounts = accountChildren(sole);
    if (innerAccounts.length >= 2) return innerAccounts;
    const innerGroups = chartBucketGroupChildren(sole);
    if (innerGroups.length >= 2) return innerGroups;
    return [sole];
  }
  if (accounts.length >= 2) return accounts;
  return [];
}

function accountLeaves(n: NavTreeNodeDto): NavTreeNodeDto[] {
  const out: NavTreeNodeDto[] = [];
  const visit = (x: NavTreeNodeDto) => {
    if (isAccountLeaf(x)) out.push(x);
    for (const c of x.children ?? []) visit(c);
  };
  visit(n);
  return out;
}

/**
 * Whether the card's breakdown is built from nav nodes and rows, the same dispatch as the
 * client's `breakdownForNavChild`: the Pasivos root draws its two kinds (no cap).
 */
export function stripBreakdownIsCappable(node: NavTreeNodeDto): boolean {
  return !isLiabilityGroupNavNode(node);
}

/** A real-estate card lists its properties (an account leaf each); every other card its top-level nodes. */
export function stripBlockSources(node: NavTreeNodeDto): StripBlockSource[] {
  const tree = withoutInactive(node);
  if (tree.asset_group_slug === "real_estate") {
    return accountLeaves(tree).map((n) => ({ key: accountBlockKey(n.account_id!), node: n }));
  }
  const tops = topLevelNodes(tree);
  const nodes = tops.length === 0 ? accountLeaves(tree) : tops;
  return nodes.map((n) => ({ key: blockKey(n), node: n }));
}

/** One list of sibling lines a card draws under a head line: the parent group's slug and its items. */
export type StripList = { parentSlug: string; sources: StripBlockSource[] };

function sourcesOf(nodes: readonly NavTreeNodeDto[]): StripBlockSource[] {
  return nodes.map((n) => ({ key: blockKey(n), node: n }));
}

/**
 * The lists of sibling lines under a top-level block's head line, at every depth the client's
 * `breakdownBlockForNavNode` draws them: a group's mixed children (each sub-group among them with
 * its own lines one level deeper), or its inner groups with each one's own lines, or its accounts.
 * An account block has one account line (no list). The card draws two levels under a head line,
 * so a group on the second level heads no list. Keyed by the parent group's slug, which a card
 * holds once.
 */
export function stripNestedLists(node: NavTreeNodeDto): StripList[] {
  if (!stripBreakdownIsCappable(node)) return [];
  const tree = withoutInactive(node);
  if (tree.asset_group_slug === "real_estate") return [];
  const out: StripList[] = [];
  /** The lines under a group on the first level (the client's `groupSubBlocks`). */
  const subList = (g: NavTreeNodeDto): StripList => {
    const gMixed = mixedChildren(g);
    if (gMixed) return { parentSlug: g.slug, sources: sourcesOf(gMixed) };
    const kids = accountChildren(g);
    return { parentSlug: g.slug, sources: sourcesOf(kids.length >= 1 ? kids : accountLeaves(g)) };
  };
  for (const src of topLevelNodes(tree)) {
    if (src.account_id != null) continue;
    const mixed = mixedChildren(src);
    if (mixed) {
      out.push({ parentSlug: src.slug, sources: sourcesOf(mixed) });
      for (const g of mixed) if (!isAccountLeaf(g)) out.push(subList(g));
      continue;
    }
    const inner = chartBucketGroupChildren(src).filter((c) => Boolean(c.route_path?.trim()));
    if (inner.length === 0) {
      out.push({ parentSlug: src.slug, sources: sourcesOf(accountLeaves(src)) });
      continue;
    }
    out.push({ parentSlug: src.slug, sources: sourcesOf(inner) });
    for (const g of inner) out.push(subList(g));
  }
  const slugs = out.map((l) => l.parentSlug);
  if (new Set(slugs).size !== slugs.length) {
    throw new Error(`strip breakdown: a group heads two lists in "${node.slug}": ${slugs.join(", ")}`);
  }
  return out;
}

/** Descending by value, a missing one last, ties in their given order (the client's `sortByValueDesc`). */
export function rankStripBlocks<T extends { value: number | null }>(items: readonly T[]): T[] {
  const key = (v: number | null) => (v != null && Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY);
  return [...items].sort((a, b) => key(b.value) - key(a.value));
}

/**
 * The cap over a card's blocks (in the order `stripBlockSources` lists them): null while they fit,
 * else the heaviest `MAX − 1` shown and the rest hidden, their head values summed by `sumHidden`.
 */
export function capStripBlocks(
  blocks: readonly StripBlock[],
  sumHidden: (values: readonly (number | null)[]) => number | null
): NavBreakdownCapDto | null {
  if (blocks.length <= STRIP_BREAKDOWN_MAX_LINES) return null;
  const ranked = rankStripBlocks(blocks);
  const shown = ranked.slice(0, STRIP_BREAKDOWN_MAX_LINES - 1);
  const hidden = ranked.slice(STRIP_BREAKDOWN_MAX_LINES - 1);
  return {
    shown: shown.map((b) => b.key),
    hidden: hidden.map((b) => b.key),
    hidden_value: sumHidden(hidden.map((b) => b.value)),
  };
}

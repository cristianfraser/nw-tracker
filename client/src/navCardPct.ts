import type { NavCardMetricsDto, NavPctByPeriod, NavTreeNodeDto } from "./types";

/**
 * Which of a nav node's figures a surface shows: `child` — the node as a strip detail card or as
 * one row of its parent's accounts table; `parent` — the node on its own page (its summary card,
 * the accounts table's «Total» row).
 */
export type NavCardVariant = "child" | "parent";

export type NavCardPeriod = keyof NavPctByPeriod;

/**
 * The server's chained period % that goes with the metrics variant a surface shows: `child`
 * metrics ↔ `row_pct` (computed over the same strip rows), `parent` metrics ↔ `parent_pct` (over
 * the page's scope). The accounts table and the cards both read it here, so a card's % is the
 * table's. Cells are FRACTIONS (0,0045 = 0,45 %). The client never computes a %.
 */
export function navCardPct(entry: Pick<NavCardMetricsDto, "row_pct" | "parent_pct">, variant: NavCardVariant): NavPctByPeriod {
  return variant === "child" ? entry.row_pct : entry.parent_pct;
}

/** One period's % (a fraction) from a `navCardPct` block; null when the server has none. */
export function navPctValue(pct: NavPctByPeriod, period: NavCardPeriod): number | null {
  const v = pct[period].value;
  return v != null && Number.isFinite(v) ? v : null;
}

/**
 * A card's % for one period, for `ChangeFigure`: undefined when the card shows no % (a liability,
 * `pct` undefined), else the fraction or null.
 */
export function cardPeriodPct(pct: NavPctByPeriod | undefined, period: NavCardPeriod): number | null | undefined {
  return pct === undefined ? undefined : navPctValue(pct, period);
}

/**
 * Whether a nav node's card shows a %: not a liability's (its P/L is a cost, not a return). A
 * Pasivos node is the root (`liability_group`) or a group built from `liability_groups` — which
 * carries its `liability_group_id` wherever it is shown (its own page, the cash page's linked
 * cards), though its `group_kind` reads `bucket`.
 */
export function navNodeShowsPct(node: Pick<NavTreeNodeDto, "group_kind" | "liability_group_id">): boolean {
  return node.group_kind !== "liability_group" && node.liability_group_id == null;
}

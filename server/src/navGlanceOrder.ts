import { GROUP_GLANCE_HELD_MAX, GROUP_GLANCE_LIQUIDATED_MIN_ROWS } from "./groupGlance.js";
import { linkedCardsOwedInUnit, nodeNetsLinkedCards, nodeValue } from "./nodeValue.js";
import { groupAccountIds, groupSubtreeHoldsNettingNode, nettedGroup } from "./navTreeModel.js";
import { GLANCE_OTHERS_LABEL_KEY, type NavGlanceRowDto } from "nw-tracker-contracts/dto/groups";
import type { NavTreeNodeDto } from "./navTreeTypes.js";

/**
 * The rows a group page's table lists, in its order, on the nav tree (`glance_rows`), so the
 * table's pending rows (before the page's glance is in) are the rows the loaded table will hold,
 * where it will hold them: held first, heaviest first, then by name (`sortGroupGlanceRows`; on an
 * investment page past 15 held rows the lightest fold into one «Others (n)» row, `foldOthers`), then
 * the sold-out ones — on an investment page two or more of them beside a held row fold into one
 * «Liquidated (n)» row (`foldLiquidated`) — and last, on a cash group that nets the linked cards,
 * the cards' row while they owe something. Ranked by YESTERDAY's values in pesos: stored values,
 * so the tree stays the same all day (its cache drops on valuation changes and the day rollover)
 * and differs from the loaded table only on a day today's moves swap two rows; pesos because one
 * rate converts every row the same way into any unit.
 */

/** One child of a page, as the rank reads it. */
export type GlanceOrderEntry = { key: string; label: string; value: number };

/** Below this a child holds nothing (half a peso). */
const HELD_EPS = 0.5;

const isHeld = (e: GlanceOrderEntry) => Math.abs(e.value) > HELD_EPS;

/** Held rows by value (largest first), then by name. */
export function rankHeld(entries: readonly GlanceOrderEntry[]): GlanceOrderEntry[] {
  return [...entries].sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}

/** A row's key as the client's table keys it (`rowKey`): `a:<account id>` or `g:<slug>`. */
export function glanceRowKey(node: Pick<NavTreeNodeDto, "account_id" | "slug">): string {
  return node.account_id != null ? `a:${node.account_id}` : `g:${node.slug}`;
}

/**
 * The table's rows from its children's values: held ones ranked, then the sold-out ones by name —
 * folded into one liquidated row (`l:<page slug>`, with their count) on an investment page with
 * at least {@link GROUP_GLANCE_LIQUIDATED_MIN_ROWS} of them beside a held row; the held ones past
 * {@link GROUP_GLANCE_HELD_MAX} fold into one others row (`o:<page slug>`) right after the heaviest.
 */
export function glanceRowsFromEntries(
  pageSlug: string,
  kind: "investment" | "cash",
  entries: readonly GlanceOrderEntry[]
): NavGlanceRowDto[] {
  const held = rankHeld(entries.filter(isHeld));
  const sold = entries.filter((e) => !isHeld(e)).sort((a, b) => a.label.localeCompare(b.label));
  // Past GROUP_GLANCE_HELD_MAX held rows the lightest fold into one «others» row after the
  // heaviest ones (`foldOthers`); a cash page lists them all.
  const folds = kind === "investment" && held.length > GROUP_GLANCE_HELD_MAX;
  const shown = folds ? held.slice(0, GROUP_GLANCE_HELD_MAX - 1) : held;
  const rows: NavGlanceRowDto[] = shown.map((e) => ({ key: e.key, label: e.label }));
  if (folds) {
    rows.push({
      key: `o:${pageSlug}`,
      label: "",
      label_i18n_key: GLANCE_OTHERS_LABEL_KEY,
      count: held.length - shown.length,
      fold: "others",
    });
  }
  if (kind === "investment" && sold.length >= GROUP_GLANCE_LIQUIDATED_MIN_ROWS && held.length > 0) {
    rows.push({
      key: `l:${pageSlug}`,
      label: "",
      label_i18n_key: "groupPage.accountsTable.liquidated",
      count: sold.length,
      held: false,
    });
  } else {
    rows.push(...sold.map((e) => ({ key: e.key, label: e.label, held: false as const })));
  }
  return rows;
}

/** Account ids of a nav subtree's leaves (its own id for an account node). */
function leafAccountIds(n: NavTreeNodeDto): number[] {
  const out: number[] = [];
  const visit = (x: NavTreeNodeDto) => {
    if (x.account_id != null && x.account_id > 0) out.push(x.account_id);
    for (const c of x.children ?? []) visit(c);
  };
  visit(n);
  return out;
}

/**
 * A glance page's rows from its chart-inactive-inclusive node (`full`: the sold-out children the
 * sidebar tree leaves out are rows of the table). A child's value is its accounts' (the node's
 * members, else its leaves), never net of the cards: a cash group's rows are its accounts, the
 * cards are a row of their own.
 */
export function glanceRowsForNode(full: NavTreeNodeDto, kind: "investment" | "cash", ymd: string): NavGlanceRowDto[] {
  const entries = full.children
    .filter((c) => c.expense_account_id == null)
    .map((c) => {
      const ids = c.account_id != null ? [c.account_id] : (c.member_account_ids ?? leafAccountIds(c));
      const value = nodeValue(ids.map((account_id) => ({ account_id })), ymd, "clp", { netsLinkedCards: false }) ?? 0;
      return { key: glanceRowKey(c), label: c.label, value };
    });
  const rows = glanceRowsFromEntries(full.slug, kind, entries);
  if (kind === "cash" && nodeNetsLinkedCards(full.slug) && Math.abs(linkedCardsOwedInUnit(ymd, "clp")) > HELD_EPS) {
    const cards = nettedGroup();
    rows.push({ key: `c:${cards.slug}`, label: cards.label, label_i18n_key: "liabilities.creditCard" });
  }
  return rows;
}

/**
 * A group node's card value at the close of `ymd` in pesos (`card_order_value` on the nav tree):
 * what the strip's detail cards are ranked by while their bundle is out, so the pending cards sit
 * where the loaded ones will (`PortfolioNavChildDetailCards` ranks those by today's `value.child`).
 * The card's balance as the card shows it: the counted accounts of its subtree, net of the linked
 * cards when the subtree holds the netting node (the cash bucket). Stored values, like
 * `glance_rows`: the same all day; pesos, since one rate per day converts every card alike.
 * Null for a node with no group of that slug (a Pasivos node built outside the portfolio tree).
 */
export function cardOrderValue(slug: string, ymd: string): number | null {
  const ids = groupAccountIds(slug, { forTotals: true });
  if (ids.length === 0) return null;
  const value = nodeValue(
    ids.map((account_id) => ({ account_id })),
    ymd,
    "clp",
    { netsLinkedCards: groupSubtreeHoldsNettingNode(slug) }
  );
  return value == null ? null : Math.round(value);
}

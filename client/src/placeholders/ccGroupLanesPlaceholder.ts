import type { CcGroupLaneCardDto, CcGroupLanesResponse, NavTreeNodeDto } from "../types";
import type { DisplayUnit } from "../queries/keys";
import { resolveNavTreeLabel } from "../sidebarNavFromApi";

function accountLeaves(node: NavTreeNodeDto): NavTreeNodeDto[] {
  return node.account_id != null ? [node] : node.children.flatMap(accountLeaves);
}

/**
 * The lanes' frame while the first payload loads, dimmed: the head, the total row and a row per
 * card the nav tree says the lanes draw (`has_cc_lane`, the server's rule), in the tree's order,
 * with its name, colour and link. The figures are not known: `CreditCardGroupLanes` with `framed`
 * draws them blank at the loaded row's height. With the tree still out (or no group node) there
 * are no rows.
 */
export function emptyCcGroupLanes(unit: DisplayUnit, navGroup?: NavTreeNodeDto | null): CcGroupLanesResponse {
  const cards: CcGroupLaneCardDto[] = (navGroup ? accountLeaves(navGroup) : [])
    .filter((leaf) => leaf.has_cc_lane === true)
    .map((leaf) => {
      if (leaf.color_rgb == null) throw new Error(`Nav card leaf ${leaf.account_id} has no colour`);
      return {
        account_id: leaf.account_id!,
        name: resolveNavTreeLabel(leaf),
        color_rgb: leaf.color_rgb,
        billing_currency: unit,
        owed: [],
        owed_total: 0,
        owed_in_unit: null,
        previous: null,
        cuotas_ahead: 0,
        cupo: null,
        next_payment: null,
        events: [],
      };
    });
  return {
    unit,
    today_iso: "",
    axis: { start_iso: "", end_iso: "", days: 1, today_share: 0, ticks: [] },
    total: { owed: [], owed_total: 0, cuotas_ahead: 0, cupo: null, next_payment: null },
    cards,
    upcoming_months: [],
  };
}

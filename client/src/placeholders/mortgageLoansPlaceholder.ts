import type { NavTreeNodeDto } from "../types";
import { resolveNavTreeLabel } from "../sidebarNavFromApi";

/** A loan row the loan list frames from the nav tree while its payload loads. */
export type FramedLoan = { account_id: number; name: string; color_rgb: string };

function accountLeaves(node: NavTreeNodeDto): NavTreeNodeDto[] {
  return node.account_id != null ? [node] : node.children.flatMap(accountLeaves);
}

/**
 * The mortgage group's loans as the nav tree lists them (its account leaves, in the tree's
 * order), so the pending loan list draws a row per loan with its name, colour and link, figures
 * blank (`MortgageLoanList` `framedLoans`). None while the tree is still out.
 */
export function mortgageLoansFromNav(navGroup: NavTreeNodeDto | null | undefined): FramedLoan[] {
  if (navGroup == null) return [];
  return accountLeaves(navGroup).map((leaf) => {
    if (leaf.color_rgb == null) throw new Error(`Nav loan leaf ${leaf.account_id} has no colour`);
    return { account_id: leaf.account_id!, name: resolveNavTreeLabel(leaf), color_rgb: leaf.color_rgb };
  });
}

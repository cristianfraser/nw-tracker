import type { GroupGlanceRowDto } from "../../types";

type RowShape = Pick<GroupGlanceRowDto, "kind"> & { members?: readonly RowShape[] };

/** A row that stands for others in its list (the sold fold, the lightest-held fold), never a page of its own. */
const isFold = (kind: GroupGlanceRowDto["kind"]) => kind === "liquidated" || kind === "others";

/**
 * A child row starts open while it holds something and every row under it is a group (a group of
 * groups); one holding accounts — a basket, a leaf group, a group mixing accounts and sub-groups —
 * or a sold-out one starts closed. Same rule as the accounts tree: the rows a liquidated row folds
 * count as if they stood in the list (folded accounts keep the group closed), though a list of
 * nothing but folds never opens. The «others» row counts the same way; a fold row itself starts
 * closed (the liquidated one holds nothing, the others one holds the long tail).
 */
export function openByDefault(
  row: Pick<GroupGlanceRowDto, "held"> & { kind?: GroupGlanceRowDto["kind"]; members: readonly RowShape[] }
): boolean {
  if (row.kind != null && isFold(row.kind)) return false;
  const listed = row.members.flatMap((m) => (isFold(m.kind) ? (m.members ?? []) : [m]));
  return row.held && row.members.some((m) => !isFold(m.kind)) && listed.every((m) => m.kind === "group");
}

/** A row's key among its siblings (and, joined along its path, of its stored open / closed choice). */
export function rowKey(row: Pick<GroupGlanceRowDto, "kind" | "slug" | "account_id">): string {
  if (row.kind === "account") return `a:${row.account_id}`;
  if (row.kind === "group") return `g:${row.slug}`;
  // A fold is keyed by the group whose list it folds.
  if (row.kind === "liquidated") return `l:${row.slug}`;
  return row.kind === "others" ? `o:${row.slug}` : `c:${row.slug}`;
}

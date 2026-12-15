import { pairOneToOne } from "./pairing.js";

/** A ledger row a planned record would accept as already on file, and how far from it it is. */
export type LedgerCandidate = { id: number; distance: number };

/**
 * Which ledger row already on file each planned record stands for, one row per record: an
 * importer that dedupes a batch of source documents against the ledger asks this, never «is there
 * any matching row», so two real events of the same money never collapse into one row.
 *
 * `candidates[i]` lists the rows record `i` would accept (null or empty: none). Nearest first,
 * then the earlier record, then the lower id (`nearest_global`, so same-money twins never strand
 * each other); rows in `taken` are already claimed by something else in the batch. Returns, per
 * record, the claimed row's id or null (nothing on file stands for it: it is new).
 */
export function claimLedgerRows(
  candidates: readonly (readonly LedgerCandidate[] | null)[],
  taken: ReadonlySet<number> = new Set()
): (number | null)[] {
  const distanceOf = candidates.map((list) => new Map((list ?? []).map((c) => [c.id, c.distance])));
  const lefts = candidates.map((_, index) => index);
  const rights = [...new Set(candidates.flatMap((list) => (list ?? []).map((c) => c.id)))].filter((id) => !taken.has(id));
  const { pairs } = pairOneToOne(lefts, rights, {
    strategy: "nearest_global",
    accepts: (left, right) => distanceOf[left]!.has(right),
    distance: (left, right) => distanceOf[left]!.get(right)!,
    tieBreak: (a, b) => a.left - b.left || a.right - b.right,
  });
  const claimed: (number | null)[] = candidates.map(() => null);
  for (const p of pairs) claimed[p.left] = p.right;
  return claimed;
}

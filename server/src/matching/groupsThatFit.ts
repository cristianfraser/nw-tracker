/** More rows than this are not one record's parts to search. */
const GROUP_ROWS_MAX = 12;

/**
 * Every group of two or more of `rows` that `fits`: a record the ledger may hold as several rows of
 * one day (a retiro the bank received in parts, a purchase filled twice). The caller refuses more
 * than one group: nothing says which is the record's.
 */
export function groupsThatFit<T>(rows: readonly T[], fits: (group: readonly T[]) => boolean): T[][] {
  if (rows.length > GROUP_ROWS_MAX) return [];
  const groups: T[][] = [];
  for (let mask = 1; mask < 1 << rows.length; mask++) {
    const group = rows.filter((_, i) => (mask >> i) & 1);
    if (group.length > 1 && fits(group)) groups.push(group);
  }
  return groups;
}

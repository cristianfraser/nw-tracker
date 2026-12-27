/**
 * Pairs two lists one to one only where there is one way to do it (pure): the pairs a person would not have to choose.
 * What may be paired with what is judged over the whole lists, never row by row, so the order the rows are given in, and
 * so the order their documents arrived in, changes nothing.
 *
 * The rows joined by possible pairs, directly or through another row, are one group:
 *  - a pair that something on file names goes before those nothing names;
 *  - a group with as many rows on each side is paired when every row has one partner once the others have theirs, or when
 *    `decided` says that exchanging two pairs would change nothing or is ruled out;
 *  - a group with more rows on one side is paired when those are all alike (`alikeLefts`, `alikeRights`): whichever are
 *    left over, the result is the same, so the first of them in order are taken;
 *  - any other group is left whole: something in it would be a guess.
 */
export type OnlyWayRules<L, R> = {
  fits: (left: L) => readonly R[];
  /** Something on file says this pair, and not by amount and day alone. */
  names?: (left: L, right: R) => boolean;
  /** The order the pairs of a group with several ways are made in, before `decided` is asked about them. */
  compareLefts: (a: L, b: L) => number;
  compareRights: (a: R, b: R) => number;
  /** Of two pairs, whether `a.left` with `b.right` instead is no real alternative. */
  decided: (a: { left: L; right: R }, b: { left: L; right: R }) => boolean;
  /** Whether nothing on file tells these rows apart, so that any of them may be the one left over. */
  alikeLefts?: (rows: readonly L[]) => boolean;
  alikeRights?: (rows: readonly R[]) => boolean;
};

export type OnlyWayPairs<L, R> = {
  pairs: { left: L; right: R }[];
  /** The groups left for a person: every row in one has a partner it could take. */
  open: { lefts: L[]; rights: R[]; edges: { left: L; right: R }[] }[];
};

type Edge<L, R> = { left: L; right: R };

function groupsOf<L, R>(edges: readonly Edge<L, R>[]): Edge<L, R>[][] {
  const byLeft = new Map<L, Edge<L, R>[]>();
  const byRight = new Map<R, Edge<L, R>[]>();
  for (const e of edges) {
    byLeft.set(e.left, [...(byLeft.get(e.left) ?? []), e]);
    byRight.set(e.right, [...(byRight.get(e.right) ?? []), e]);
  }
  const seen = new Set<Edge<L, R>>();
  return edges.flatMap((start) => {
    if (seen.has(start)) return [];
    seen.add(start);
    const group = [start];
    for (const e of group) {
      for (const next of [...(byLeft.get(e.left) ?? []), ...(byRight.get(e.right) ?? [])]) {
        if (seen.has(next)) continue;
        seen.add(next);
        group.push(next);
      }
    }
    return [group];
  });
}

const leftsOf = <L, R>(edges: readonly Edge<L, R>[]): L[] => [...new Set(edges.map((e) => e.left))];
const rightsOf = <L, R>(edges: readonly Edge<L, R>[]): R[] => [...new Set(edges.map((e) => e.right))];

/** The pairs of a group with more rows on one side, all of them alike and each a partner of every row of the other; or null. */
function amongAlike<L, R>(group: readonly Edge<L, R>[], rules: OnlyWayRules<L, R>): Edge<L, R>[] | null {
  const [lefts, rights] = [leftsOf(group).sort(rules.compareLefts), rightsOf(group).sort(rules.compareRights)];
  if (group.length !== lefts.length * rights.length) return null;
  if (!(lefts.length > rights.length ? rules.alikeLefts?.(lefts) : rules.alikeRights?.(rights))) return null;
  return lefts.flatMap((left, i) => (i < rights.length ? [{ left, right: rights[i] as R }] : []));
}

/** The one way to pair the rows of a group, or null. */
function onlyWayOfGroup<L, R>(group: readonly Edge<L, R>[], rules: OnlyWayRules<L, R>): Edge<L, R>[] | null {
  if (leftsOf(group).length !== rightsOf(group).length) return amongAlike(group, rules);
  // A row with one partner takes it, which may leave another with one.
  const pairs: Edge<L, R>[] = [];
  let rest = group;
  for (;;) {
    const forced = rest.find((e) => rest.filter((o) => o.left === e.left).length === 1 || rest.filter((o) => o.right === e.right).length === 1);
    if (forced == null) break;
    const left = rest.filter((e) => e.left !== forced.left && e.right !== forced.right);
    if (leftsOf(left).length !== leftsOf(rest).length - 1 || rightsOf(left).length !== rightsOf(rest).length - 1) return null;
    pairs.push(forced);
    rest = left;
  }
  for (const several of groupsOf(rest)) {
    const lefts = leftsOf(several).sort(rules.compareLefts);
    const rights = rightsOf(several).sort(rules.compareRights);
    if (lefts.length !== rights.length) return null;
    const made = lefts.map((left, i) => ({ left, right: rights[i] as R }));
    const possible = (left: L, right: R) => several.some((e) => e.left === left && e.right === right);
    if (!made.every((p) => possible(p.left, p.right))) return null;
    if (!made.every((a) => made.every((b) => a === b || !possible(a.left, b.right) || rules.decided(a, b)))) return null;
    pairs.push(...made);
  }
  return pairs;
}

export function pairOnlyWay<L, R>(lefts: readonly L[], rules: OnlyWayRules<L, R>): OnlyWayPairs<L, R> {
  const out: OnlyWayPairs<L, R> = { pairs: [], open: [] };
  const leave = (edges: Edge<L, R>[]) => out.open.push({ lefts: leftsOf(edges), rights: rightsOf(edges), edges });
  for (const group of groupsOf(lefts.flatMap((left) => rules.fits(left).map((right) => ({ left, right }))))) {
    const named = group.filter((e) => rules.names?.(e.left, e.right) === true);
    const [namedLefts, namedRights] = [new Set(leftsOf(named)), new Set(rightsOf(named))];
    const parts = groupsOf(group.filter((e) => named.includes(e) || (!namedLefts.has(e.left) && !namedRights.has(e.right)))).map((edges) => ({
      edges,
      pairs: onlyWayOfGroup(edges, rules),
    }));
    if (named.length > 0 && parts.some((p) => p.pairs == null)) {
      // Fewer rows are named than there are: the whole group, when no row it names goes elsewhere.
      const whole = onlyWayOfGroup(group, rules);
      const kept = (p: Edge<L, R>) => (!namedLefts.has(p.left) && !namedRights.has(p.right)) || named.some((e) => e.left === p.left && e.right === p.right);
      // One row of several alike that only some name is paired like the others.
      if (whole != null && whole.every((p) => kept(p) || !namedLefts.has(p.left))) {
        out.pairs.push(...whole);
        continue;
      }
    }
    for (const p of parts) {
      if (p.pairs != null) out.pairs.push(...p.pairs);
      else leave(p.edges);
    }
  }
  return out;
}

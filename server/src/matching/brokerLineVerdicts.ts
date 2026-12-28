/**
 * Which bank line is which broker transfer, over a whole batch (pure): the one verdict for a mail looking
 * among the lines on file and for a bank document's lines looking for the transfers mails wrote.
 *
 * One to one, nearest day first, in two rounds: the lines that print the broker, then, for the transfers
 * left, every line. A transfer is ambiguous when, in the round that gives it a line, another that fits it
 * is left over. One whose lines all went to nearer transfers has no line: it waits for its own.
 *
 * Between equally near ones the order of the documents may not decide: the transfer of the earlier mail and
 * the earlier line go first, whatever order they are given in.
 *
 * A transfer whose mail does not say where its pesos went (`only_way`) is judged after the others, and takes a line
 * only when nothing is left to choose: one line that prints the broker fits it, over every account, and no other
 * transfer without its line fits that one. Otherwise it is ambiguous, or has no line, and a person says.
 */
import { requireAt } from "../requireAt.js";
import { claimLedgerRows } from "./ledgerClaims.js";

export type BrokerLineCandidate = {
  /** The line. */
  id: number;
  /** The line's day. */
  day: string;
  /** Days between the line and the transfer's stated day. */
  distance: number;
  /** The line prints the transfer's broker. */
  named: boolean;
};

/** A transfer looking for its line. */
export type BrokerLineSeeker = {
  candidates: readonly BrokerLineCandidate[];
  /**
   * Transfers of one kind are interchangeable (two deposits into one account), so whichever of them takes a
   * line leaves the same ledger. When two of different kinds are equally near a line and there are not
   * enough lines for both, neither takes it.
   */
  kind: string | number;
  /** The day its mail states, and the mail: which of two equally near goes first. */
  mail_day: string;
  message_id: string;
  /** `only_way`: see above. `rival`: a mail that waits for a person and takes no line itself, but may be the one a line is of. */
  role?: "only_way" | "rival";
};

export type BrokerLineVerdict = { line: number } | { ambiguous: number[] };

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One verdict per transfer; null for one with no line (or that looks for none). */
export function brokerLineVerdicts(seekers: readonly (BrokerLineSeeker | null)[]): (BrokerLineVerdict | null)[] {
  const verdicts = verdictsOfPlaced(seekers.map((s) => (s == null || s.role != null ? null : s)));
  const settled = verdicts.map((v) => v != null && "line" in v);
  const taken = new Set(verdicts.flatMap((v) => (v != null && "line" in v ? [v.line] : [])));
  return seekers.map((s, i) => {
    if (s?.role !== "only_way") return verdicts[i] ?? null;
    const fits = s.candidates.filter((c) => c.named && !taken.has(c.id)).map((c) => c.id);
    const [only] = fits;
    if (only == null) return null;
    const contested = seekers.some((o, k) => k !== i && o != null && settled[k] !== true && o.candidates.some((c) => c.id === only));
    return fits.length === 1 && !contested ? { line: only } : { ambiguous: [...fits].sort((a, b) => a - b) };
  });
}

/** The verdicts of the transfers whose mails say which account the line is on. */
function verdictsOfPlaced(seekers: readonly (BrokerLineSeeker | null)[]): (BrokerLineVerdict | null)[] {
  const verdicts: (BrokerLineVerdict | null)[] = seekers.map(() => null);
  const ordered = seekers
    .flatMap((s, index) => (s == null ? [] : [{ ...s, index }]))
    .sort((a, b) => compare(a.mail_day, b.mail_day) || compare(a.message_id, b.message_id) || a.index - b.index);
  const days = new Map(ordered.flatMap((s) => s.candidates.map((c) => [c.id, c.day] as const)));
  const lines = [...days].sort(([a, dayA], [b, dayB]) => compare(dayA, dayB) || a - b).map(([id]) => id);
  const rankOf = new Map(lines.map((id, i) => [id, i]));
  const rank = (id: number): number => {
    const r = rankOf.get(id);
    if (r == null) throw new Error(`bank line ${id} was not offered`);
    return r;
  };
  const candidates = ordered.map((s) => s.candidates.map((c) => ({ rank: rank(c.id), distance: c.distance, named: c.named })));
  const decided = verdictsInOrder(candidates, (i) => requireAt(ordered, i, "transfers looking for a line").kind);
  const idAt = (rank: number): number => requireAt(lines, rank, "bank lines");
  for (const [i, { index }] of ordered.entries()) {
    const v = decided[i];
    if (v != null) verdicts[index] = "line" in v ? { line: idAt(v.line) } : { ambiguous: v.ambiguous.map(idAt).sort((a, b) => a - b) };
  }
  return verdicts;
}

type Ranked = { rank: number; distance: number; named: boolean };

/** The verdicts over transfers and lines already in the order that decides between equals; `line` is a line's rank. */
function verdictsInOrder(candidates: readonly (readonly Ranked[])[], kindOf: (index: number) => string | number): (BrokerLineVerdict | null)[] {
  const verdicts: (BrokerLineVerdict | null)[] = candidates.map(() => null);
  const taken = new Set<number>();
  for (const named of [true, false]) {
    const round = candidates.map((list, i) => (verdicts[i] != null ? null : list.filter((c) => !named || c.named).map((c) => ({ id: c.rank, distance: c.distance }))));
    const claimed = claimLedgerRows(round, taken);
    const distance = (i: number, id: number) => round[i]?.find((c) => c.id === id)?.distance;
    const contested = new Set<number>();
    for (const [i, list] of round.entries()) {
      if (list == null || claimed[i] != null) continue;
      for (const [other, id] of claimed.entries()) {
        if (id != null && kindOf(other) !== kindOf(i) && distance(i, id) === distance(other, id)) contested.add(id);
      }
    }
    for (const id of claimed) if (id != null) taken.add(id);
    for (const [i, list] of round.entries()) {
      if (list == null || list.length === 0) continue;
      const mine = claimed[i] ?? null;
      if (mine == null && !list.some((c) => contested.has(c.id))) continue;
      verdicts[i] =
        mine == null || contested.has(mine) || list.some((c) => !taken.has(c.id))
          ? { ambiguous: (candidates[i] ?? []).filter((c) => !named || c.named).map((c) => c.rank).sort((a, b) => a - b) }
          : { line: mine };
    }
  }
  return verdicts;
}

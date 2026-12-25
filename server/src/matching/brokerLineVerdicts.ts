/**
 * Which bank line is which broker transfer, over a whole batch (pure): the one verdict for a mail looking
 * among the lines on file and for a bank document's lines looking for the transfers mails wrote.
 *
 * One to one, nearest day first, in two rounds: the lines that print the broker, then, for the transfers
 * left, every line. A transfer is ambiguous when, in the round that gives it a line, another that fits it
 * is left over. One whose lines all went to nearer transfers has no line: it waits for its own.
 */
import { claimLedgerRows } from "./ledgerClaims.js";

export type BrokerLineCandidate = {
  /** The line. */
  id: number;
  /** Days between the line and the transfer's stated day. */
  distance: number;
  /** The line prints the transfer's broker. */
  named: boolean;
};

export type BrokerLineVerdict = { line: number } | { ambiguous: number[] };

/**
 * One verdict per transfer; null for one with no line. `kindOf`: transfers of one kind are interchangeable
 * (two deposits into one account), so whichever of them takes a line leaves the same ledger. When two of
 * different kinds are equally near a line and there are not enough lines for both, neither takes it.
 */
export function brokerLineVerdicts(
  candidates: readonly (readonly BrokerLineCandidate[] | null)[],
  kindOf: (index: number) => string | number
): (BrokerLineVerdict | null)[] {
  const verdicts: (BrokerLineVerdict | null)[] = candidates.map(() => null);
  const taken = new Set<number>();
  for (const named of [true, false]) {
    const round = candidates.map((list, i) => (verdicts[i] != null || list == null ? null : list.filter((c) => !named || c.named)));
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
          ? { ambiguous: (candidates[i] ?? []).filter((c) => !named || c.named).map((c) => c.id).sort((a, b) => a - b) }
          : { line: mine };
    }
  }
  return verdicts;
}

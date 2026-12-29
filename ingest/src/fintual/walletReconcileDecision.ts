/**
 * Whether a run reads Fintual's whole wallet list: a cash or shares verdict that differs and has no
 * list compared for its difference yet. The server keeps that state per difference
 * (`list_compared`), so a list a pending order postponed is read on a later run, and a difference
 * already compared is not read again every hour, unless the compare never judged the quantities on
 * file (`brokerListCompareStands` on the server).
 */
export function walletListNeeded(verdicts: readonly { status: "ok" | "mismatch"; list_compared: boolean }[]): boolean {
  return verdicts.some((v) => v.status === "mismatch" && !v.list_compared);
}

/**
 * What a run does with the list: `compare` it with the ledger (a difference asks for it, or a person's `--reconcile`),
 * and `read` it, which a trade mail waiting for its name's ticker asks for too. A stored list is asked of no site, so
 * its trades are always sent.
 */
export function walletListUse(o: { verdicts: Parameters<typeof walletListNeeded>[0]; force: boolean; stored: boolean; tradesWanted: boolean }): { read: boolean; compare: boolean } {
  const compare = o.force || walletListNeeded(o.verdicts);
  return { compare, read: compare || o.stored || o.tradesWanted };
}

/**
 * The mails of a broker that share a bank line are judged together, whichever was read first. A mail read
 * later may be nearer to a line than the one that has it, or as near; and a transfer written with no line on
 * file may fit one by now. Each is taken back here (`releaseTransferLine`), and the caller plans the send
 * again on the rows that leaves. Only matches the joint verdict contradicts are undone, so a send with
 * nothing new undoes none.
 *
 * Kept as they are: a transfer a person filed something on, and one whose mail is not in the send, since
 * nothing would book it again. Two brokers' mails are never judged together: each broker sends its own.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { brokerPrintedOn, lineMayBeOf } from "./brokerBankLines.js";
import { heldByAPerson, openMailTransfers, recordedTransferLines, releaseTransferLine } from "./brokerMailTransfers.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { db } from "./db.js";
import { brokerLineVerdicts } from "./matching/brokerLineVerdicts.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { deleteMovements } from "./movementWrites.js";

/** Plans a send again until no match has to be taken back. Each round undoes at least one, and planning writes none. */
export function planUntilNothingReleased<T>(plan: () => T, release: (planned: T) => number): T {
  for (let round = 0; round < 1000; round += 1) {
    const planned = plan();
    if (release(planned) === 0) return planned;
  }
  throw new Error("a broker's mails: the matches to take back never end");
}

/** A mail's money looking for the bank line it is. */
export type LineSeeker = {
  message_id: string;
  mail_day: string;
  first_day: string;
  last_day: string;
  /** What the line moves its account by, in the currency's coin. */
  signed_coins: number;
  account_ids: readonly number[];
  /** Where the pesos went to, or came from: two of one kind are interchangeable. */
  kind: string | number;
};

type Line = { id: number; day: string; signed_coins: number; account_id: number; printed: BrokerSlug | null };

export function releaseContestedLines(p: {
  broker: BrokerSlug;
  /** Whether the pesos leave the bank account or arrive in it. */
  side: "out" | "in";
  /** The mails with no transfer that has its line. */
  looking: readonly LineSeeker[];
  /** Every mail of the send. */
  messageIds: ReadonlySet<string>;
  /** The plain lines of an account that may be a mail's. */
  plain: (accountId: number) => { id: number; day: string; signed_coins: number }[];
}): number {
  const { broker } = p;
  type Transfer = { id: number; broker: BrokerSlug; message_id: string; mail_day: string; first_day: string; last_day: string; signed_coins: number; other_account_id: number };
  const ofSend = <T extends Transfer>(rows: T[]): T[] =>
    rows.filter((r) => r.broker === broker && r.signed_coins < 0 === (p.side === "out") && p.messageIds.has(r.message_id) && !heldByAPerson(r.id, db));
  const accounts = listMovementBalanceCashAccountIds();
  const seekers: (LineSeeker & { transfer?: number })[] = [...p.looking];
  const asSeeker = (t: Transfer, account_id: number) => ({ ...t, account_ids: [account_id], kind: t.other_account_id, transfer: t.id });
  for (const id of accounts) seekers.push(...ofSend(openMailTransfers(id).filter((t) => !t.goal_alone)).map((t) => asSeeker(t, id)));
  if (seekers.length === 0) return 0;

  const fits = (l: Line, s: LineSeeker): boolean =>
    s.account_ids.includes(l.account_id) && l.signed_coins === s.signed_coins && l.day >= s.first_day && l.day <= s.last_day && lineMayBeOf(l.printed, broker);
  // The matches one of them reaches, and the ones those reach: any other is as it was.
  const lines: Line[] = [];
  let left = accounts.flatMap((account_id) => ofSend(recordedTransferLines(account_id)).map((t) => ({ t, account_id })));
  for (let reached = true; reached; ) {
    reached = false;
    for (const m of left) {
      const own: Line = { id: m.t.id, day: m.t.line.stored_day, signed_coins: m.t.signed_coins, account_id: m.account_id, printed: m.t.line.printed };
      if (!seekers.some((s) => fits(own, s))) continue;
      reached = true;
      lines.push(own);
      seekers.push(asSeeker(m.t, m.account_id));
      left = left.filter((x) => x !== m);
    }
  }
  const matched = new Set(lines.map((l) => l.id));
  for (const account_id of new Set(seekers.flatMap((s) => s.account_ids))) {
    for (const l of p.plain(account_id)) {
      if (seekers.some((s) => l.signed_coins === s.signed_coins && l.day >= s.first_day && l.day <= s.last_day)) lines.push({ ...l, account_id, printed: brokerPrintedOn(l.id) });
    }
  }
  const verdicts = brokerLineVerdicts(
    seekers.map((s) => ({
      candidates: lines
        .filter((l) => (l.id === s.transfer && matched.has(l.id)) || fits(l, s))
        .map((l) => ({ id: l.id, day: l.day, distance: Math.abs(daysBetweenIso(s.mail_day, l.day)), named: l.printed != null })),
      kind: s.kind,
      mail_day: s.mail_day,
      message_id: s.message_id,
    }))
  );
  let released = 0;
  for (const [i, s] of seekers.entries()) {
    if (s.transfer == null) continue;
    const verdict = verdicts[i] ?? null;
    const hasLine = matched.has(s.transfer);
    if (hasLine ? verdict != null && "line" in verdict && verdict.line === s.transfer : verdict == null) continue;
    if (hasLine) releaseTransferLine(s.transfer, true);
    else deleteMovements([s.transfer]);
    released += 1;
    console.log(`${broker} transfer ${s.transfer}, of the mail of ${s.mail_day}: taken back, its mail is judged again with the others that fit its bank line`);
  }
  return released;
}

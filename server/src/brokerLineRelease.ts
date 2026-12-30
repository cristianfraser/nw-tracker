/**
 * The mails of a broker that share a bank line are judged together, whichever was read first. A mail read
 * later may be nearer to a line than the one that has it, or as near; and a transfer written with no line on
 * file may fit one by now. Each is taken back here (`releaseTransferLine`), and the caller plans the send
 * again on the rows that leaves. Only matches the joint verdict contradicts are undone, so a send with
 * nothing new undoes none. A match is judged by what the send says of its mail now, not by what was known when
 * it was made: an announcement read later dates the deposit earlier, and a goal's deposit may have left any
 * checking account, so a line of another one contests it too, and so does one the bank's mail
 * has dated into its days since. A line's day is the one its documents state (`bankLineDay.ts`).
 *
 * Kept as they are: a transfer a person filed something on or paired, and one whose mail is not in the send, since
 * nothing would book it again. Two brokers' mails are never judged together: each broker sends its own.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { brokerPrintedOn, lineMayBeOf } from "./brokerBankLines.js";
import { movementExplained, printExplains } from "./brokerMoneyLines.js";
import { heldByAPerson, openMailTransfers, recordedTransferLines, releaseTransferLine } from "./brokerMailTransfers.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { db } from "./db.js";
import { joinFundSale } from "./fintualFundSaleRows.js";
import { movementArrival, oldestArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { brokerLineVerdicts, type BrokerLineSeeker } from "./matching/brokerLineVerdicts.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { deleteMovements } from "./movementWrites.js";

/** The arrival of each transfer taken back, by its mail: the row the mail is booked on next is no new money. */
export type ReleasedArrivals = Map<string, FlowArrival>;

/** Plans a send again until no match has to be taken back. Each round undoes at least one, and planning writes none. */
export function planUntilNothingReleased<P extends { source: { message_id: string }; known_arrival?: FlowArrival }, T extends { planned: P[] }>(
  plan: () => T,
  release: (planned: T, released: ReleasedArrivals) => number,
  released: ReleasedArrivals = new Map()
): T {
  for (let round = 0; round < 1000; round += 1) {
    const plannedNow = plan();
    if (release(plannedNow, released) > 0) continue;
    return { ...plannedNow, planned: plannedNow.planned.map((p) => ({ ...p, known_arrival: released.get(p.source.message_id) })) };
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
  /** The lines a person said are not it. */
  refused?: ReadonlySet<number>;
  /** A mail that does not say which account the line is on, or that takes none (`matching/brokerLineVerdicts.ts`). */
  role?: BrokerLineSeeker["role"];
};

/** What a send says of a mail that has its transfer already. */
export type StatedSearch = Pick<LineSeeker, "mail_day" | "first_day" | "last_day" | "account_ids" | "role">;

type Line = { id: number; day: string; signed_coins: number; account_id: number; printed: BrokerSlug | null };

export function releaseContestedLines(p: {
  broker: BrokerSlug;
  /** Whether the pesos leave the bank account or arrive in it. */
  side: "out" | "in";
  /** The mails with no transfer that has its line. */
  looking: readonly LineSeeker[];
  /** Every mail of the send. */
  messageIds: ReadonlySet<string>;
  /** By Message-ID, where a later mail or another account can change it. */
  stated?: ReadonlyMap<string, StatedSearch>;
  /** The plain lines of an account that may be a mail's, by the day its documents state. */
  plain: (accountId: number) => { id: number; day: string; signed_coins: number }[];
  released: ReleasedArrivals;
}): number {
  const { broker } = p;
  type Transfer = { id: number; broker: BrokerSlug; message_id: string; mail_day: string; first_day: string; last_day: string; signed_coins: number; other_account_id: number };
  const ofSend = <T extends Transfer>(rows: T[]): T[] =>
    rows.filter((r) => r.broker === broker && r.signed_coins < 0 === (p.side === "out") && p.messageIds.has(r.message_id) && !heldByAPerson(r.id, db));
  const accounts = listMovementBalanceCashAccountIds();
  const matches = accounts.flatMap((account_id) => ofSend(recordedTransferLines(account_id)).map((t) => ({ t, account_id })));
  const byPrint = printExplains();
  const outdated = matches.flatMap(({ t }) => {
    const now = p.stated?.get(t.message_id);
    if (now != null && (now.mail_day !== t.mail_day || now.last_day !== t.last_day)) return [{ t, why: `the mails now date its deposit ${now.mail_day}, not ${t.mail_day}` }];
    // The owner's RUT may have been learnt since: until then a line that prints another person's says nothing.
    return byPrint(t.description) ? [{ t, why: "what its bank line prints is another's money" }] : [];
  });
  const remember = (messageId: string, transfer: number) => {
    const before = p.released.get(messageId);
    const arrival = oldestArrival([movementArrival(transfer), ...(before ? [before] : [])]);
    if (arrival !== null) p.released.set(messageId, arrival);
  };
  for (const { t, why } of outdated) {
    remember(t.message_id, t.id);
    releaseTransferLine(t.id, true);
    console.log(`${broker} transfer ${t.id}: taken back, ${why}`);
  }
  if (outdated.length > 0) return outdated.length;

  const seekers: (LineSeeker & { transfer?: number })[] = [...p.looking];
  const asSeeker = (t: Transfer, account_id: number) => {
    const now = p.stated?.get(t.message_id);
    return { ...t, account_ids: now?.account_ids ?? [account_id], role: now?.role, kind: t.other_account_id, transfer: t.id };
  };
  for (const id of accounts) seekers.push(...ofSend(openMailTransfers(id).filter((t) => !t.goal_alone)).map((t) => asSeeker(t, id)));
  // Each line is read once, and only when some mail is of its pesos.
  const sought = new Set([...seekers, ...matches.map((m) => m.t)].map((s) => s.signed_coins));
  const explained = movementExplained();
  const plainOf = new Map<number, Omit<Line, "account_id">[]>();
  const plain = (accountId: number) => {
    let lines = plainOf.get(accountId);
    if (lines == null) {
      lines = p.plain(accountId).filter((l) => sought.has(l.signed_coins) && !explained(l.id)).map((l) => ({ ...l, printed: brokerPrintedOn(l.id) }));
      plainOf.set(accountId, lines);
    }
    return lines;
  };
  const fits = (l: Line, s: LineSeeker): boolean =>
    s.refused?.has(l.id) !== true && s.account_ids.includes(l.account_id) && l.signed_coins === s.signed_coins && l.day >= s.first_day && l.day <= s.last_day && lineMayBeOf(l.printed, broker);
  // The matches one of them reaches, and the ones those reach: any other is as it was.
  const lines: Line[] = [];
  let left = matches;
  for (let reached = true; reached; ) {
    reached = false;
    for (const m of left) {
      const own: Line = { id: m.t.id, day: m.t.line.line_day, signed_coins: m.t.signed_coins, account_id: m.account_id, printed: m.t.line.printed };
      const asked = asSeeker(m.t, m.account_id);
      // The document that lists a line judges it for its own account's matches, but by its day then: the bank's mail may
      // have dated it since, and no document judges it again.
      const redated = (l: { id: number; day: string }) => bankPostedOn(l.id, m.account_id) !== l.day;
      const contested = () =>
        [...new Set([...asked.account_ids, m.account_id])].some((id) =>
          plain(id).some((l) => (id !== m.account_id || redated(l)) && fits({ ...l, account_id: id }, { ...asked, account_ids: [id] }))
        );
      if (!seekers.some((s) => fits(own, s)) && !contested()) continue;
      reached = true;
      lines.push(own);
      seekers.push(asked);
      left = left.filter((x) => x !== m);
    }
  }
  if (seekers.length === 0) return 0;
  const matched = new Set(lines.map((l) => l.id));
  for (const account_id of new Set(seekers.flatMap((s) => s.account_ids))) {
    for (const l of plain(account_id)) {
      if (seekers.some((s) => l.signed_coins === s.signed_coins && l.day >= s.first_day && l.day <= s.last_day)) lines.push({ ...l, account_id });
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
      role: s.role,
    }))
  );
  let released = 0;
  for (const [i, s] of seekers.entries()) {
    if (s.transfer == null) continue;
    const verdict = verdicts[i] ?? null;
    const hasLine = matched.has(s.transfer);
    if (hasLine ? verdict != null && "line" in verdict && verdict.line === s.transfer : verdict == null) continue;
    remember(s.message_id, s.transfer);
    if (hasLine) releaseTransferLine(s.transfer, true);
    else {
      joinFundSale(s.transfer);
      deleteMovements([s.transfer]);
    }
    released += 1;
    console.log(`${broker} transfer ${s.transfer}, of the mail of ${s.mail_day}: taken back, its mail is judged again with the others that fit its bank line`);
  }
  return released;
}

/**
 * Which transfer on file each line of a bank document lists (pure), for the cartola planner and the daily
 * listing alike. In order, one to one:
 *
 *  1. a transfer the bank already filed on the line's day, or dated on it: a document read again finds the
 *     transfers it found before, whatever else looks like them;
 *  2. the transfers a broker's mail wrote and no bank document lists yet, by the verdict the mail's own side
 *     uses (`matching/brokerLineVerdicts.ts`) and its window: one that is undecided takes no line and is
 *     `withdrawn`, which leaves the ledger the bank's document would have found without the mail;
 *  3. any other transfer inside the posting window.
 *
 * In 1 and 3 the lines that print a broker choose first, among that broker's transfers (`brokerBankLines.ts`).
 */
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { lineMayBeOf } from "./brokerBankLines.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { pickTransferLegForBankRow, type TransferLegCandidate } from "./checkingTransferLegReconcile.js";
import { brokerLineVerdicts } from "./matching/brokerLineVerdicts.js";

/** A transfer written from a broker's mail that no bank document lists yet (`brokerMailTransfers.ts`). */
export type OpenMailTransfer = {
  id: number;
  broker: BrokerSlug;
  /** The day the mail states. */
  mail_day: string;
  /** The days a line may be dated to be its money. */
  first_day: string;
  last_day: string;
  /** Its signed delta on the account, in the currency's coin. */
  signed_coins: number;
  /** The account at its other end: two transfers of one are interchangeable. */
  other_account_id: number;
};

export type AssignableBankLine = {
  key: number;
  /** The bank's day. */
  bank_day: string;
  /** The day the line would be stored on: a listing read before the bank's day stores the read's. */
  stored_day: string;
  signed_coins: number;
  printed: BrokerSlug | null;
  window_start: string;
  stated_day_window_start: string;
  /** Never the money of an open mail-written transfer: a bank charge, or a line that has a row on file. */
  no_mail_transfer?: boolean;
  /** A line of another document of the same import: it counts in the verdict of 2 and takes nothing here. */
  elsewhere?: boolean;
};

/** What the lines decide of the open mail-written transfers (`applyMailTransferVerdicts`). */
export type MailTransferVerdicts = {
  /** The ones that found their line, with the line's stored day. */
  listed_mail_transfers: Map<number, string>;
  /** The ones left to a person: several lines, or another transfer, may be theirs. */
  withdrawn: number[];
};

export type TransferLegAssignment = MailTransferVerdicts & {
  /** The transfer each line lists, by the line's key. */
  leg_of: Map<number, number>;
};

export function assignTransferLegs(
  lines: readonly AssignableBankLine[],
  storedLegs: readonly TransferLegCandidate[],
  open: readonly OpenMailTransfer[]
): TransferLegAssignment {
  const out: TransferLegAssignment = { leg_of: new Map(), listed_mail_transfers: new Map(), withdrawn: [] };
  const legs = storedLegs.map((l) => ({ ...l }));
  const consumed = new Set<number>();
  const settled = new Set<number>();
  const claim = (line: AssignableBankLine, among: readonly TransferLegCandidate[]) => {
    if (settled.has(line.key)) return;
    const id = pickTransferLegForBankRow(among, line.bank_day, line.window_start, line.stated_day_window_start, line.signed_coins, consumed, line.printed);
    if (id == null) return;
    consumed.add(id);
    settled.add(line.key);
    // The claim records the bank's day as the leg's posting: later lines match it only that day.
    const leg = legs.find((l) => l.id === id);
    if (leg != null) leg.posted_on = line.bank_day;
    if (!line.elsewhere) out.leg_of.set(line.key, id);
  };
  const claimBrokerFirst = (own: readonly AssignableBankLine[], among: (line: AssignableBankLine) => TransferLegCandidate[]) => {
    for (const line of own) if (line.printed != null) claim(line, among(line).filter((l) => l.broker === line.printed));
    for (const line of own) claim(line, among(line));
  };

  claimBrokerFirst(lines, (line) => legs.filter((l) => (l.posted_on ?? (l.stated_day ? null : l.occurred_on)) === line.bank_day));

  const free = lines.filter((l) => !settled.has(l.key) && l.no_mail_transfer !== true);
  const verdicts = brokerLineVerdicts(
    open.map((t) =>
      free
        .filter((l) => l.signed_coins === t.signed_coins && l.stored_day >= t.first_day && l.stored_day <= t.last_day && lineMayBeOf(l.printed, t.broker))
        .map((l) => ({ id: l.key, distance: Math.abs(daysBetweenIso(t.mail_day, l.stored_day)), named: l.printed != null }))
    ),
    (i) => open[i]?.other_account_id ?? -1
  );
  const lineOf = new Map(free.map((l) => [l.key, l]));
  for (const [i, t] of open.entries()) {
    const verdict = verdicts[i];
    if (verdict == null) continue;
    if ("ambiguous" in verdict) {
      out.withdrawn.push(t.id);
      continue;
    }
    settled.add(verdict.line);
    const line = lineOf.get(verdict.line);
    if (line == null) throw new Error(`mail-written transfer ${t.id}: matched to line ${verdict.line}, which was not offered`);
    if (line.elsewhere) continue;
    out.leg_of.set(line.key, t.id);
    out.listed_mail_transfers.set(t.id, line.stored_day);
  }

  claimBrokerFirst(lines.filter((l) => l.elsewhere !== true), () => legs);
  return out;
}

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
 * A mail's transfer that has its line is judged again in 2, with that line, when a new line fits it and the
 * bank's documents did not answer for all its days yet: one that would no longer be that line is `withdrawn`
 * too, as the ledger may not depend on which of the two lines was listed first.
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
  message_id: string;
  /** The day the mail states. */
  mail_day: string;
  /** The days a line may be dated to be its money. */
  first_day: string;
  last_day: string;
  /** Its signed delta on the account, in the currency's coin. */
  signed_coins: number;
  /** The account at its other end: two transfers of one are interchangeable. */
  other_account_id: number;
  /** No transfer yet: the row its mail wrote on the goal alone, which its line makes one. */
  goal_alone?: true;
};

/** A mail's transfer that has its line, while another may still fit it (`broker_transfer_lines`). */
export type MatchedMailTransfer = OpenMailTransfer & { line: { bank_day: string; line_day: string; printed: BrokerSlug | null } };

export type AssignableBankLine = {
  key: number;
  description: string;
  document_no: string;
  /** The bank's day: which transfer a line is goes by it, as every document of the line states the same one. */
  bank_day: string;
  /** The day the line would be stored on: a listing read before the bank's day stores the read's. */
  stored_day: string;
  signed_coins: number;
  printed: BrokerSlug | null;
  window_start: string;
  stated_day_window_start: string;
  /** Never the money of an open mail-written transfer: a line that is explained (`brokerMoneyLines.ts`) or has a row on file. */
  no_mail_transfer?: boolean;
  /** A line of another document of the same import: it counts in the verdict of 2 and takes nothing here. */
  elsewhere?: boolean;
};

/** What the lines decide of the open mail-written transfers (`applyMailTransferVerdicts`). */
export type MailTransferVerdicts = {
  /** The ones that found their line. */
  listed_mail_transfers: Map<number, AssignableBankLine>;
  /** The ones that had their line, and the line of this document that is it: of two alike, maybe not the one recorded. */
  relisted: Map<number, AssignableBankLine>;
  /** The ones whose mail decides again: several lines, or another transfer, may be theirs. */
  withdrawn: number[];
  /** Of the withdrawn, the ones that had a line this document does not list: it gets its row back. */
  restored: number[];
  /** The other withdrawn ones that had a line: the key of the line of this document that is it. */
  written_again: Map<number, number>;
};

export type TransferLegAssignment = MailTransferVerdicts & {
  /** The transfer each line lists, by the line's key. */
  leg_of: Map<number, number>;
};

export function assignTransferLegs(
  lines: readonly AssignableBankLine[],
  storedLegs: readonly TransferLegCandidate[],
  open: readonly OpenMailTransfer[],
  /** Among `storedLegs` too. */
  matched: readonly MatchedMailTransfer[] = []
): TransferLegAssignment {
  const out: TransferLegAssignment = { leg_of: new Map(), listed_mail_transfers: new Map(), relisted: new Map(), withdrawn: [], restored: [], written_again: new Map() };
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

  const free = lines.filter((l) => !settled.has(l.key) && l.no_mail_transfer !== true).map((l) => ({ ...l, day: l.bank_day }));
  type Fitting = Pick<AssignableBankLine, "key" | "signed_coins" | "printed"> & { day: string };
  const fits = (l: Fitting, t: OpenMailTransfer) =>
    l.signed_coins === t.signed_coins && l.day >= t.first_day && l.day <= t.last_day && lineMayBeOf(l.printed, t.broker);
  // The matched transfers count only when a new line may be one's: with none, nothing about them changed.
  const judged = matched.some((t) => free.some((l) => fits(l, t))) ? matched : [];
  /** Their lines, under keys no line of the document has; the document's own reading of one goes first. */
  const listedLineOf = (id: number) => lines.find((l) => out.leg_of.get(l.key) === id);
  const own = judged.map((t, i): Fitting => ({ key: -1 - i, signed_coins: t.signed_coins, day: t.line.line_day, printed: (listedLineOf(t.id) ?? t.line).printed }));
  const transfers = [...open, ...judged];
  const verdicts = brokerLineVerdicts(
    transfers.map((t) => ({
      candidates: [...free, ...own]
        .filter((l) => (l.key < 0 && transfers[open.length - 1 - l.key] === t) || fits(l, t))
        .map((l) => ({ id: l.key, day: l.day, distance: Math.abs(daysBetweenIso(t.mail_day, l.day)), named: l.printed != null })),
      kind: t.other_account_id,
      mail_day: t.mail_day,
      message_id: t.message_id,
    }))
  );
  for (const [i, t] of judged.entries()) {
    const verdict = verdicts[open.length + i];
    if (verdict != null && "line" in verdict && verdict.line === -1 - i) continue;
    out.withdrawn.push(t.id);
    const listed = listedLineOf(t.id);
    if (listed == null) {
      out.restored.push(t.id);
      continue;
    }
    out.written_again.set(t.id, listed.key);
    out.leg_of.delete(listed.key);
    settled.delete(listed.key);
  }
  for (const t of matched) consumed.add(t.id);
  const lineOf = new Map(free.map((l) => [l.key, l]));
  for (const [i, t] of open.entries()) {
    const verdict = verdicts[i];
    if (verdict == null) continue;
    // A line another mail's transfer has: that one is withdrawn, and their mails decide between them.
    if ("ambiguous" in verdict || verdict.line < 0) {
      out.withdrawn.push(t.id);
      continue;
    }
    settled.add(verdict.line);
    const line = lineOf.get(verdict.line);
    if (line == null) throw new Error(`mail-written transfer ${t.id}: matched to line ${verdict.line}, which was not offered`);
    if (line.elsewhere) continue;
    out.leg_of.set(line.key, t.id);
    out.listed_mail_transfers.set(t.id, line);
  }

  claimBrokerFirst(lines.filter((l) => l.elsewhere !== true), () => legs);
  for (const t of matched) {
    const line = listedLineOf(t.id);
    if (line != null) out.relisted.set(t.id, line);
  }
  return out;
}

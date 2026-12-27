/**
 * Which term deposit a checking line is about, read from what the bank prints: the capital-markets desk's
 * charge that opens one («Cargo Mercado Capitales», or the long reference that carries the deposit's number)
 * and the credit that pays one out («DAP <number> ABONADO», «COBRO VVISTA <number>»).
 *
 * The credit prints the whole number. The charge prints it only sometimes; its document number is always the
 * number's last {@link DOCUMENT_DIGITS} digits. The desk also charges money orders that open no deposit, so a
 * charge is a deposit's only when the bank's documents (`term_deposit_receipts`, `term_deposit_periods`) hold
 * that deposit starting then with those pesos.
 *
 * A deposit renewed with money added or taken out moves only the difference: one line that names the deposit that
 * ended or the one that began, for other pesos than either ({@link TermDepositRenewal}).
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { bankRowText, isBankListedRow } from "./bankRowFacts.js";
import { dapReferenceFromDescription, isMercadoCapitalesCargoDescription } from "./checkingDescriptionPredicates.js";
import { db } from "./db.js";
import { isChileBusinessDay, nextChileBusinessDayYmd } from "./marketHolidays.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { minorAmountSql } from "./moneySql.js";

const DOCUMENT_DIGITS = 7;

/** The day a deposit that starts or ends on `day` is paid: the bank moves money on bank days only. */
export function bankDayFrom(day: string): string {
  if (isChileBusinessDay(day)) return day;
  const next = nextChileBusinessDayYmd(day);
  if (!next) throw new Error(`term deposits: no bank day after ${day}`);
  return next;
}

/** A checking line as this module reads it; `amount` positive. */
export type DepositLine = { occurred_on: string; amount: number; description: string; document_no: string | null };
/** A principal or payout row of the deposit account; `number` when a document booked it. */
export type DepositRow = { occurred_on: string; amount: number; number: string | null };

/**
 * A deposit that ended on the bank day another one, or its own next period, began, for other pesos. The documents do
 * not say the first paid for the second: only a line of the difference does.
 */
export type TermDepositRenewal = { on: string; ended: string; payout: number; began: string; principal: number };

export type TermDepositLineReader = {
  /** The renewals on file whose difference the line may be: it names one of the two deposits, for fewer pesos, about that day. */
  renewalsNamed: (line: DepositLine) => TermDepositRenewal[];
  /** The deposits the documents give a row of the account: its own when a document booked it. */
  depositsOf: (row: DepositRow, side: "opening" | "payout") => string[];
  /** Whether the line names the deposit. */
  names: (line: DepositLine, number: string) => boolean;
  /** Whether the line names a deposit on file that is none of `deposits`. */
  namesAnother: (line: DepositLine, deposits: ReadonlySet<string>) => boolean;
  /** The one deposit on file a charge opened, or null: its documents state those pesos from about that day. */
  openedBy: (charge: DepositLine) => string | null;
  /** The one deposit on file a credit paid out, or null. */
  paidBy: (credit: DepositLine) => string | null;
  /** Whether the documents or the row itself say it is deposit `number`'s first principal, and no other's. */
  isOpeningOf: (row: DepositRow, number: string) => boolean;
  /** Whether the row is deposit `number`'s payout: a document booked it so, or no document gives another deposit those pesos on that day. */
  isPayoutOf: (row: DepositRow, number: string) => boolean;
};

/**
 * Whether a charge made on `paid` may be what opened a deposit dated `start`: up to the mirror window before it, or
 * as late as one bank day after the bank day it started on, as the credit of a payout is.
 */
export function openingDaysAllowed(paid: string, start: string): boolean {
  return paid <= bankDayFrom(addDaysIso(bankDayFrom(start), 1)) && paid >= addDaysIso(start, -MATCH_WINDOWS.mirror_pair.daysAfter);
}

/** Whether a credit of `paid` may be the payout of a deposit that ended on `end`: up to the mirror window after it. */
export function payoutDaysAllowed(end: string, paid: string): boolean {
  return paid >= end && daysBetweenIso(end, paid) <= MATCH_WINDOWS.mirror_pair.daysAfter;
}

/** Whether the line's pesos are what the renewal added (a charge) or took out (a credit). */
export const isRenewalDifference = (l: DepositLine, r: TermDepositRenewal): boolean =>
  l.amount === (dapReferenceFromDescription(l.description) == null ? r.principal - r.payout : r.payout - r.principal);

export function termDepositLineReader(): TermDepositLineReader {
  const starts = db
    .prepare(
      `SELECT bank, deposit_number AS number, start_on, ${minorAmountSql("principal_minor", "currency")} AS principal FROM term_deposit_receipts
       UNION SELECT bank, deposit_number, start_on, ${minorAmountSql("principal_minor", "currency")} FROM term_deposit_periods`
    )
    .all() as { bank: string; number: string; start_on: string; principal: number }[];
  const ends = db
    .prepare(
      `SELECT deposit_number AS number, end_on, ${minorAmountSql("payout_minor", "currency")} AS payout FROM term_deposit_receipts
       UNION SELECT deposit_number, end_on, ${minorAmountSql("payout_minor", "currency")} FROM term_deposit_periods`
    )
    .all() as { number: string; end_on: string; payout: number }[];
  const numbers = db.prepare(`SELECT deposit_number FROM term_deposit_receipts UNION SELECT deposit_number FROM term_deposit_periods`).pluck().all() as string[];
  const only = (found: Iterable<string>): string | null => {
    const [first, ...more] = new Set(found);
    return first != null && more.length === 0 ? first : null;
  };
  const names = (l: DepositLine, number: string): boolean => {
    const paidOut = dapReferenceFromDescription(l.description);
    if (paidOut != null) return paidOut === number;
    if (!isMercadoCapitalesCargoDescription(l.description)) return false;
    const documentNo = l.document_no?.trim() ?? "";
    return l.description.replace(/\s/g, "").endsWith(number) || (documentNo.length === DOCUMENT_DIGITS && number.endsWith(documentNo));
  };
  const renewals = (() => {
    const found = new Map<string, TermDepositRenewal>();
    const begins = starts.map((s) => ({ ...s, on: bankDayFrom(s.start_on) }));
    for (const e of ends) {
      const on = bankDayFrom(e.end_on);
      for (const s of begins) {
        if (s.on !== on || s.principal === e.payout) continue;
        found.set(`${on}|${e.number}|${e.payout}|${s.number}|${s.principal}`, { on, ended: e.number, payout: e.payout, began: s.number, principal: s.principal });
      }
    }
    return [...found.values()];
  })();
  return {
    names,
    namesAnother: (l, deposits) => numbers.some((n) => !deposits.has(n) && names(l, n)),
    renewalsNamed: (l) => {
      const credit = dapReferenceFromDescription(l.description) != null;
      return renewals.filter(
        (r) =>
          (names(l, r.ended) || names(l, r.began)) &&
          l.amount < (credit ? r.payout : r.principal) &&
          (credit ? payoutDaysAllowed(r.on, l.occurred_on) : openingDaysAllowed(l.occurred_on, r.on))
      );
    },
    depositsOf: (row, side) => {
      if (row.number != null) return [row.number];
      const day = bankDayFrom(row.occurred_on);
      return [
        ...new Set(
          side === "opening"
            ? starts.filter((s) => s.principal === row.amount && bankDayFrom(s.start_on) === day).map((s) => s.number)
            : ends.filter((e) => e.payout === row.amount && bankDayFrom(e.end_on) === day).map((e) => e.number)
        ),
      ];
    },
    openedBy: (l) => {
      if (!isMercadoCapitalesCargoDescription(l.description)) return null;
      // Two deposits may end in the same digits: the one of those pesos and that day is meant, and two such are nobody's.
      return only(starts.filter((s) => names(l, s.number) && s.principal === l.amount && openingDaysAllowed(l.occurred_on, s.start_on)).map((s) => s.number));
    },
    paidBy: (l) => {
      const reference = dapReferenceFromDescription(l.description);
      return reference == null ? null : only(numbers.filter((n) => n === reference));
    },
    isOpeningOf: (row, number) =>
      row.number != null
        ? row.number === number
        : only(starts.filter((s) => s.principal === row.amount && bankDayFrom(s.start_on) === bankDayFrom(row.occurred_on)).map((s) => s.number)) === number,
    isPayoutOf: (row, number) =>
      row.number != null
        ? row.number === number
        : !ends.some((e) => e.number !== number && e.payout === row.amount && bankDayFrom(e.end_on) === bankDayFrom(row.occurred_on)),
  };
}

/** The transfer a leg already is, with what its bank line printed. */
export type LegTransfer = {
  movement_id: number;
  printed: string | null;
  document_no: string | null;
  /** The transfer is only a part of this row, which is still there with the rest (`termDepositDifferences.ts`). */
  difference_of?: number;
};

type Leg = {
  id: number;
  account_id: number;
  occurred_on: string;
  /** Signed: an outflow negative. */
  amount: number;
  /** The transfer the leg already is, when a settle judges it again. */
  transfer?: LegTransfer;
};

/** `possible`: a person may pair the two. `proven`: the line names the row's deposit. */
export type TermDepositFit = "possible" | "proven";
export type TermDepositFitReader<L extends Leg = Leg> = {
  /** How a checking line and a deposit account's row fit; null when they cannot be one move. Their pesos are equal already. */
  fit: (out: Leg, inn: Leg) => TermDepositFit | null;
  /**
   * The same for a line of fewer pesos than the row, as what a renewal of that day added or took out: the rest of the row
   * stayed in the account. `other`: the row of the other side of the renewal, when the pesos of the three add up.
   */
  difference: (out: Leg, inn: Leg) => { fit: TermDepositFit; other: L | null } | null;
  /** Whether the bank prints the line as a deposit's own, so that it is no move with any other account. */
  isDepositLine: (line: Leg) => boolean;
  /** Whether the row is one half of a renewal: the account has the same pesos the other way that day, and no money moved. */
  isRenewal: (row: Leg) => boolean;
};

/** The rows of a renewal whose difference is a transfer already: with it out, what is left stayed in the account. */
function renewedAroundDifferences(rows: readonly Leg[]): Leg[] {
  const split = new Set(db.prepare(`SELECT row_movement_id FROM term_deposit_differences`).pluck().all() as number[]);
  return rows.flatMap((r) => {
    if (!split.has(r.id) || r.transfer != null) return [];
    const day = bankDayFrom(r.occurred_on);
    const ofDay = rows.filter((o) => o.transfer == null && bankDayFrom(o.occurred_on) === day);
    const other = ofDay.find((o) => o.amount === -r.amount);
    // Several deposits may end in one: then the day's rows add up only together.
    if (other == null && ofDay.reduce((sum, o) => sum + o.amount, 0) === 0) return ofDay;
    return other == null ? [r] : [r, other];
  });
}

/**
 * Reads how the rows of the deposit account and the checking lines among `legs` fit. A payout is credited up to
 * the mirror window's days after its row; the charge of an opening comes about its day (`openingDaysAllowed`). A
 * line that names another deposit than the one a document booked the row for never fits it.
 */
export function termDepositFitReader<L extends Leg>(legs: readonly L[], kindSlugFor: (accountId: number) => string | null, checkingIds: ReadonlySet<number>): TermDepositFitReader<L> {
  const isDeposit = (l: Leg) => kindSlugFor(l.account_id) === TERM_DEPOSIT_KIND;
  const reader = termDepositLineReader();
  const owned = new Map(
    (db.prepare(`SELECT movement_id, deposit_number FROM term_deposit_movements`).all() as { movement_id: number; deposit_number: string }[]).map((r) => [r.movement_id, r.deposit_number])
  );
  const linkedByHand = db.prepare(`SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.flow_id WHERE m.id = ? AND l.kind <> 'funded_deposit' AND l.link_source = 'manual'`);
  const numberOf = (l: Leg) => owned.get(l.transfer != null && l.transfer.difference_of == null ? l.transfer.movement_id : l.id) ?? null;
  const depositRow = (l: Leg): DepositRow => ({ occurred_on: l.occurred_on, amount: Math.abs(l.amount), number: numberOf(l) });
  const rows = legs.filter(isDeposit);
  // By leg, not by id: a leg of a transfer has the id of a row that is gone, which a later row may have.
  const renewals = new Set<Leg>([
    ...rows.filter((r) =>
      rows.some((o) => {
        const [a, b] = [numberOf(r), numberOf(o)];
        return o.occurred_on === r.occurred_on && o.amount === -r.amount && (a == null || b == null || a === b);
      })
    ),
    ...renewedAroundDifferences(rows),
  ]);
  const lines = new Map<Leg, DepositLine | null>();
  const lineOf = (l: Leg): DepositLine | null => {
    const known = lines.get(l);
    if (known !== undefined) return known;
    const text = l.transfer != null ? { description: l.transfer.printed, document_no: l.transfer.document_no } : isBankListedRow(l.id) ? bankRowText(l.id) : null;
    const line = text?.description == null || !checkingIds.has(l.account_id) ? null : { occurred_on: l.occurred_on, amount: Math.abs(l.amount), description: text.description, document_no: text.document_no };
    lines.set(l, line);
    return line;
  };
  /** The line of a pair whose print and day may be the row's, whatever their pesos. */
  const lineFor = (row: Leg, checking: Leg, opening: boolean): DepositLine | null => {
    const line = lineOf(checking);
    if (line == null || renewals.has(row)) return null;
    if (!opening) return dapReferenceFromDescription(line.description) != null && payoutDaysAllowed(row.occurred_on, line.occurred_on) ? line : null;
    if (!isMercadoCapitalesCargoDescription(line.description) || !openingDaysAllowed(line.occurred_on, row.occurred_on)) return null;
    // The desk charges money orders too: one a person linked to what it paid is answered. One linked to a deposit is no
    // outflow of a pairing context, and is listed only blocked, for the person to take the link back.
    return checking.transfer == null && linkedByHand.get(checking.id) != null ? null : line;
  };
  return {
    fit: (out, inn) => {
      if (isDeposit(out) === isDeposit(inn)) return null;
      const opening = isDeposit(inn);
      const [row, checking] = opening ? [inn, out] : [out, inn];
      const line = lineFor(row, checking, opening);
      if (line == null) return null;
      const number = numberOf(row);
      if (opening) {
        const names = reader.openedBy(line);
        if (names != null && number != null && names !== number) return null;
        return names != null && reader.isOpeningOf(depositRow(row), names) ? "proven" : "possible";
      }
      const reference = dapReferenceFromDescription(line.description);
      if (reference == null || (number != null && number !== reference)) return null;
      return reader.paidBy(line) != null && reader.isPayoutOf(depositRow(row), reference) ? "proven" : "possible";
    },
    difference: (out, inn) => {
      if (isDeposit(out) === isDeposit(inn)) return null;
      const opening = isDeposit(inn);
      const [row, checking] = opening ? [inn, out] : [out, inn];
      const line = lineFor(row, checking, opening);
      if (line == null || line.amount >= Math.abs(row.amount)) return null;
      const day = bankDayFrom(row.occurred_on);
      const others = rows.filter((o) => o.amount < 0 !== row.amount < 0 && o.transfer == null && !renewals.has(o) && bankDayFrom(o.occurred_on) === day);
      if (others.length === 0) return null;
      const deposits = new Set([row, ...others].flatMap((r) => reader.depositsOf(depositRow(r), r.amount > 0 ? "opening" : "payout")));
      const named = [...deposits].some((n) => reader.names(line, n));
      const closing = others.filter((o) => Math.abs(row.amount) - Math.abs(o.amount) === line.amount);
      const [other, ...more] = closing;
      if (!named) return other != null && !reader.namesAnother(line, deposits) ? { fit: "possible", other: null } : null;
      if (other == null || more.length > 0) return { fit: "possible", other: null };
      const [began, ended] = (opening ? [row, other] : [other, row]).map(depositRow) as [DepositRow, DepositRow];
      const proven = reader
        .renewalsNamed(line)
        .filter((r) => r.principal === began.amount && r.payout === ended.amount && r.on === day && reader.isOpeningOf(began, r.began) && reader.isPayoutOf(ended, r.ended));
      return { fit: proven.length === 1 ? "proven" : "possible", other };
    },
    isDepositLine: (l) => {
      const line = lineOf(l);
      if (line == null) return false;
      return l.amount < 0 ? reader.openedBy(line) != null || reader.renewalsNamed(line).length > 0 : dapReferenceFromDescription(line.description) != null;
    },
    isRenewal: (row) => renewals.has(row),
  };
}

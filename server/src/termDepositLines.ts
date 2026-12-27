/**
 * Which term deposit a checking line is about, read from what the bank prints: the capital-markets desk's
 * charge that opens one («Cargo Mercado Capitales», or the long reference that carries the deposit's number)
 * and the credit that pays one out («DAP <number> ABONADO», «COBRO VVISTA <number>»).
 *
 * The credit prints the whole number. The charge prints it only sometimes; its document number is always the
 * number's last {@link DOCUMENT_DIGITS} digits. The desk also charges money orders that open no deposit, so a
 * charge is a deposit's only when the bank's documents (`term_deposit_receipts`, `term_deposit_periods`) hold
 * that deposit starting then with those pesos.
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

export type TermDepositLineReader = {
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

export function termDepositLineReader(): TermDepositLineReader {
  const starts = db
    .prepare(
      `SELECT bank, deposit_number AS number, start_on, ${minorAmountSql("principal_minor", "currency")} AS principal FROM term_deposit_receipts WHERE event = 'opened'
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
  return {
    openedBy: (l) => {
      if (!isMercadoCapitalesCargoDescription(l.description)) return null;
      const reference = l.description.replace(/\s/g, "");
      const documentNo = l.document_no?.trim() ?? "";
      const named = (number: string) => reference.endsWith(number) || (documentNo.length === DOCUMENT_DIGITS && number.endsWith(documentNo));
      // Two deposits may end in the same digits: the one of those pesos and that day is meant, and two such are nobody's.
      return only(starts.filter((s) => named(s.number) && s.principal === l.amount && openingDaysAllowed(l.occurred_on, s.start_on)).map((s) => s.number));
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

type Leg = {
  id: number;
  account_id: number;
  occurred_on: string;
  /** Signed: an outflow negative. */
  amount: number;
  /** The transfer the leg already is, when a settle judges it again. */
  transfer?: { movement_id: number; printed: string | null; document_no: string | null };
};

/** `possible`: a person may pair the two. `proven`: the line names the row's deposit. */
export type TermDepositFit = "possible" | "proven";
export type TermDepositFitReader = {
  /** How a checking line and a deposit account's row fit; null when they cannot be one move. Their pesos are equal already. */
  fit: (out: Leg, inn: Leg) => TermDepositFit | null;
  /** Whether the bank prints the line as a deposit's own, so that it is no move with any other account. */
  isDepositLine: (line: Leg) => boolean;
  /** Whether the row is one half of a renewal: the account has the same pesos the other way that day, and no money moved. */
  isRenewal: (row: Leg) => boolean;
};

/**
 * Reads how the rows of the deposit account and the checking lines among `legs` fit. A payout is credited up to
 * the mirror window's days after its row; the charge of an opening comes about its day (`openingDaysAllowed`). A
 * line that names another deposit than the one a document booked the row for never fits it.
 */
export function termDepositFitReader(legs: readonly Leg[], kindSlugFor: (accountId: number) => string | null, checkingIds: ReadonlySet<number>): TermDepositFitReader {
  const isDeposit = (l: Leg) => kindSlugFor(l.account_id) === TERM_DEPOSIT_KIND;
  const reader = termDepositLineReader();
  const owned = new Map(
    (db.prepare(`SELECT movement_id, deposit_number FROM term_deposit_movements`).all() as { movement_id: number; deposit_number: string }[]).map((r) => [r.movement_id, r.deposit_number])
  );
  const linkedByHand = db.prepare(`SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.flow_id WHERE m.id = ? AND l.kind <> 'funded_deposit' AND l.link_source = 'manual'`);
  const numberOf = (l: Leg) => owned.get(l.transfer?.movement_id ?? l.id) ?? null;
  const rows = legs.filter(isDeposit);
  const renewals = new Set(
    rows
      .filter((r) =>
        rows.some((o) => {
          const [a, b] = [numberOf(r), numberOf(o)];
          return o.occurred_on === r.occurred_on && o.amount === -r.amount && (a == null || b == null || a === b);
        })
      )
      .map((r) => r.id)
  );
  const lines = new Map<number, DepositLine | null>();
  const lineOf = (l: Leg): DepositLine | null => {
    const known = lines.get(l.id);
    if (known !== undefined) return known;
    const text = l.transfer != null ? { description: l.transfer.printed, document_no: l.transfer.document_no } : isBankListedRow(l.id) ? bankRowText(l.id) : null;
    const line = text?.description == null || !checkingIds.has(l.account_id) ? null : { occurred_on: l.occurred_on, amount: Math.abs(l.amount), description: text.description, document_no: text.document_no };
    lines.set(l.id, line);
    return line;
  };
  return {
    fit: (out, inn) => {
      if (isDeposit(out) === isDeposit(inn)) return null;
      const opening = isDeposit(inn);
      const [row, checking] = opening ? [inn, out] : [out, inn];
      const line = lineOf(checking);
      if (line == null || renewals.has(row.id)) return null;
      const number = numberOf(row);
      if (opening) {
        if (!isMercadoCapitalesCargoDescription(line.description) || !openingDaysAllowed(line.occurred_on, row.occurred_on)) return null;
        // The desk charges money orders too: one a person linked to what it paid is answered. One linked to a deposit is no
        // outflow of a pairing context, and is listed only blocked, for the person to take the link back.
        if (checking.transfer == null && linkedByHand.get(checking.id) != null) return null;
        const names = reader.openedBy(line);
        if (names != null && number != null && names !== number) return null;
        return names != null && reader.isOpeningOf({ occurred_on: row.occurred_on, amount: Math.abs(row.amount), number }, names) ? "proven" : "possible";
      }
      const reference = dapReferenceFromDescription(line.description);
      if (reference == null || line.occurred_on < row.occurred_on) return null;
      if (daysBetweenIso(row.occurred_on, line.occurred_on) > MATCH_WINDOWS.mirror_pair.daysAfter) return null;
      if (number != null && number !== reference) return null;
      return reader.paidBy(line) != null && reader.isPayoutOf({ occurred_on: row.occurred_on, amount: Math.abs(row.amount), number }, reference) ? "proven" : "possible";
    },
    isDepositLine: (l) => {
      const line = lineOf(l);
      if (line == null) return false;
      return l.amount < 0 ? reader.openedBy(line) != null : dapReferenceFromDescription(line.description) != null;
    },
    isRenewal: (row) => renewals.has(row.id),
  };
}

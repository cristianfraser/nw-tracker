/**
 * Transfer notices the bank mailed (`bank_account.transfer_notices`) and the bank movements they
 * describe. A notice states who a transfer went to or came from — name, RUT, bank, account,
 * e-mail, comment — which no cartola prints, so pairing it with its bank row lets the expenses
 * and income pages say who each transfer was with.
 *
 * Pairing (`matchTransferNotices`, pure): a notice pairs with a bank row on the account it names,
 * of its amount (signed by direction), posted from the mail's day up to `WINDOW_DAYS` later. A
 * transfer between two of the client's tracked accounts pairs with that transfer (both sides) or
 * with a row on each side; a transfer to or from anyone else never pairs with a transfer between
 * two tracked checking accounts. Notices are paired in the order they were sent, each bank row at
 * most once: a second mail about the same transfer (the recipient's notice of a transfer between
 * own accounts, the notice that a scheduled transfer was set up) finds nothing left to pair with.
 * Among rows on the same day the matcher prefers, in order: a transfer to or from the account the
 * counterparty is (`transfer_counterparty_accounts`, by RUT or account number), a single-leg row,
 * a transfer to some other account. A notice that names two tracked accounts takes the row that is that
 * move over any other of its amount in the window (an ATM withdrawal the same day): the transfer
 * between the two, or the row the bank prints as the client's own traspaso, so it pairs the same
 * before and after `automaticMirrorSettle.ts` made the two rows one transfer. While a row of the window is
 * known to be a transfer, a line the bank does not print as one (a bill of the same amount) is left aside; with
 * none known, every row stays, since the print may be one no rule knows. Of rows left
 * tied, the one written from the mail is taken, then the one whose line prints whom the mail names, then, of lines that
 * state the same, the first of the statement. The pairing also dates the row and may choose a bill's payment, so rows
 * that differ with nothing to say which is the mail's (transfers to different accounts, lines with
 * different texts) are left unpaired and reported; a mail already on one of such lines stays there.
 *
 * A paired row the bank filed after the mail's day, inside its posting window, is dated the mail's
 * day with the bank's day kept as its posting (`redatePairedRowsToMailDay`); the pairing reads the
 * posting, so it holds on every later apply.
 */
import { minorAmountSql } from "./moneySql.js";
import { movementNotAnchorSql } from "./flows/flowEvidence.js";
import type { MovementEvidence } from "./flows/movementEvidence.js";
import { movementNotHistoryGapSql, resettleOpenBankHistoryGaps } from "./bankHistoryGaps.js";
import { addDaysIso, foldUpper, normalizeAccountNumber, normalizeRut } from "nw-tracker-contracts";
import { repairMojibake } from "./textRepair.js";
import type { BankAccountTransferNoticesApplyDetails, BankAccountTransferNoticesPayload, TransferNotice } from "nw-tracker-contracts";

import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { holdsAnswer } from "./interchangeableRows.js";
import { printedCounterpart, type BankCounterpart } from "./bankCounterpart.js";
import { pairOnlyWay } from "./matching/onlyWay.js";
import { brokerByAccount } from "./brokerBankLines.js";
import { bankRowText, isBankListedRow } from "./bankRowFacts.js";
import { bankPrintsTransfer, stripCheckingBranchPrefix } from "./checkingDescriptionPredicates.js";
import { bankPrintsOwnTraspaso } from "./ownTraspasoEvidence.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { storeOnce } from "./ingestReceiver.js";
import { listOverdueTransferNoticeMovements } from "./transferNoticeMovements.js";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { deleteMovements, insertMovement, restateMovementDay } from "./movementWrites.js";
import { transferDayOfLine } from "./bankLineDay.js";
import { bankLineOf, stateMovementDescription } from "./movementListingFacts.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL, bankPostedOn, recordBankPosting, redateMovementKeepingBankDay, type OccurredOnBasis } from "./movementBankPostings.js";
import { foldListedRowIntoConfirmed } from "./checkingCartolaRestate.js";
import { claimTransferLegForBankRow, recordTransferLegCounterpart } from "./checkingTransferLegReconcile.js";
import { confirmTransferNoticeMovementForTransferLeg } from "./transferNoticeMovements.js";

const WINDOW_DAYS = MATCH_WINDOWS.transfer_notice.daysAfter;

/** One account side of a bank movement on a tracked checking account. */
export type TransferCandidateLeg = {
  movement_id: number;
  account_id: number;
  /** The transfer's other account; null for a single-leg row. */
  other_account_id: number | null;
  /** The day the bank filed it on this account. */
  day: string;
  /** Signed for this account: + money in, − money out. */
  amount: number;
  /** Its place in the statement that lists it; 0 where none is stated. */
  position: number;
};

/** Of rows one day lists alike, the first of the statement goes first, whichever was written first. */
const inListedOrder = (a: TransferCandidateLeg, b: TransferCandidateLeg): number => a.day.localeCompare(b.day) || a.position - b.position || a.movement_id - b.movement_id;

export type TransferNoticePair = { message_id: string; movement_id: number; account_id: number };

/** Which app accounts a counterparty is: by RUT (digits + check digit) or by account number (digits). */
export type CounterpartyAccounts = { byRut: ReadonlyMap<string, ReadonlySet<number>>; byNumber: ReadonlyMap<string, ReadonlySet<number>> };

/** Why a notice paired with nothing (the keys of `unpaired`). */
export const NO_BANK_ROW_YET = "no bank row (yet)";

export type TransferNoticeMatch = {
  pairs: TransferNoticePair[];
  unpaired: Record<string, number>;
  /** Every unpaired notice with its reason. */
  unpaired_notices: { message_id: string; reason: string }[];
  ambiguous: string[];
};

/** The app accounts a transfer's counterparty is (`transfer_counterparty_accounts`). */
export function counterpartyAccountsOf(counterparties: CounterpartyAccounts, p: TransferNotice["to"]): ReadonlySet<number> {
  const out = new Set<number>();
  for (const a of counterparties.byRut.get(normalizeRut(p.rut)) ?? []) out.add(a);
  for (const a of counterparties.byNumber.get(normalizeAccountNumber(p.account_number)) ?? []) out.add(a);
  return out;
}

/** What a single-leg row says of being a transfer: `other` for a bank's line that does not print it as one, null when nothing says. */
export type StatedAsTransfer = "transfer" | "other" | null;

/** {@link StatedAsTransfer} by the bank's print, or by the transfer mail the row was written from. */
function statedAsTransfer(l: TransferCandidateLeg): StatedAsTransfer {
  if (l.other_account_id != null) return null;
  if (!isBankListedRow(l.movement_id)) {
    return db.prepare(`SELECT 1 FROM transfer_notice_movements WHERE movement_id = ?`).get(l.movement_id) != null ? "transfer" : null;
  }
  const text = bankRowText(l.movement_id).description;
  return bankPrintsTransfer(text) || bankPrintsTransfer(stripCheckingBranchPrefix(text)) ? "transfer" : "other";
}

/** Joining words and forms of company, which many names share. */
const NOT_A_NAME = new Set(["DEL", "LAS", "LOS", "SPA", "LTDA", "LIMITADA", "EIRL", "CHILE"]);

/** Whether a line prints the party a mail names: 2 by its RUT, 1 by its name, -1 when it prints someone else, 0 when nothing says. The bank cuts a name short and puts the surnames first. */
function printsParty(printed: BankCounterpart | null, party: TransferNotice["to"]): -1 | 0 | 1 | 2 {
  const rut = normalizeRut(party.rut);
  if (printed?.rut != null && rut !== "") return printed.rut === rut ? 2 : -1;
  const words = (name: string | null | undefined) => foldUpper(name ?? "").split(/[^A-Z0-9]+/).filter((w) => w.length > 2 && !NOT_A_NAME.has(w));
  const [ofLine, ofMail] = [words(printed?.name), new Set(words(party.name))];
  if (ofLine.length === 0 || ofMail.size === 0) return 0;
  const shared = ofLine.filter((w) => ofMail.has(w)).length;
  return shared === 0 ? -1 : shared >= Math.min(2, ofLine.length, ofMail.size) ? 1 : 0;
}

/** What is on file of a row that the mails it may be compare. */
export type LegOnFile = {
  /** The bank's text for its line; null when no bank document lists it. */
  text: string | null;
  /** The mail it was written from, while no bank document lists it. */
  written_from: string | null;
  /** The mail it is paired with. */
  paired_with: string | null;
};
const NOTHING_ON_FILE: LegOnFile = { text: null, written_from: null, paired_with: null };

type NoticeSide = { account: number; amount: number; /** The tracked account at the other end. */ other: number | null };

/** The tracked accounts a notice says money left or reached, the amount signed for each. */
function noticeSides(n: TransferNotice, trackedAccounts: ReadonlyMap<string, number>): NoticeSide[] {
  const from = trackedAccounts.get(normalizeAccountNumber(n.from.account_number)) ?? null;
  const to = trackedAccounts.get(normalizeAccountNumber(n.to.account_number)) ?? null;
  if (n.kind === "incoming") return to == null ? [] : [{ account: to, amount: n.amount, other: null }];
  return [
    ...(from != null ? [{ account: from, amount: -n.amount, other: to }] : []),
    ...(to != null ? [{ account: to, amount: n.amount, other: from }] : []),
  ];
}

type ListedText = { description: string; document_no: string | null; position: number };

/** `<transfer>|<account>` → what the bank had listed of that side, for the transfers the app made from what a mail said. */
function listedBeforeMerge(): ReadonlyMap<string, ListedText> {
  return dbStateMemo("mail_transfer_listed_sides", 0, () => {
    const side = (s: "out" | "in", account: "from_account_id" | "to_account_id") =>
      `SELECT g.transfer_movement_id || '|' || m.${account} AS side, g.${s}_listed_description AS description, g.${s}_listed_document_no AS document_no, COALESCE(g.${s}_listed_position, 0) AS position
       FROM movement_mirror_merges g JOIN automatic_mirror_rules r ON r.transfer_movement_id = g.transfer_movement_id AND r.rule = 'named_counterpart'
       JOIN movements m ON m.id = g.transfer_movement_id WHERE g.${s}_listed_description IS NOT NULL`;
    const rows = db.prepare(`${side("out", "from_account_id")} UNION ALL ${side("in", "to_account_id")}`).all() as (ListedText & { side: string })[];
    return new Map(rows.map(({ side: key, ...text }) => [key, text]));
  });
}

/**
 * What the bank lists of a row; null for one no bank document lists. A transfer the app made from what a mail said is
 * read as the row it was: read as a transfer it would lose what made it, and every settle would undo it and make it again.
 */
function listedText(l: TransferCandidateLeg): Pick<ListedText, "description" | "document_no"> | null {
  if (l.other_account_id != null) return listedBeforeMerge().get(`${l.movement_id}|${l.account_id}`) ?? null;
  return isBankListedRow(l.movement_id) ? bankRowText(l.movement_id) : null;
}

/** Whether one day of the bank lists the two rows with the same text and document number, and no person's answer is on either. */
function rowsListedAlike(a: TransferCandidateLeg, b: TransferCandidateLeg): boolean {
  const stated = (l: TransferCandidateLeg): string | null => {
    const text = listedText(l);
    if (text == null || (l.other_account_id == null && holdsAnswer(l.movement_id))) return null;
    return JSON.stringify([text.description.trim(), text.document_no || null]);
  };
  const statedOfA = a.day === b.day ? stated(a) : null;
  return statedOfA != null && statedOfA === stated(b);
}

export function matchTransferNotices(
  notices: readonly TransferNotice[],
  /** Bank account number (digits, no leading zeros) → tracked account id. */
  trackedAccounts: ReadonlyMap<string, number>,
  legs: readonly TransferCandidateLeg[],
  counterparties: CounterpartyAccounts = { byRut: new Map(), byNumber: new Map() },
  /** Whether the bank prints a single-leg row as the client's own traspaso (`bankPrintsOwnTraspaso`). */
  printsOwnTraspaso: (l: TransferCandidateLeg) => boolean = () => false,
  statedAs: (l: TransferCandidateLeg) => StatedAsTransfer = () => null,
  /** The day the broker's mail states of the transfer the leg is; null when none does. */
  brokerMailDay: (l: TransferCandidateLeg) => string | null = () => null,
  onFile: (l: TransferCandidateLeg) => LegOnFile = () => NOTHING_ON_FILE
): TransferNoticeMatch {
  const tracked = new Set(trackedAccounts.values());
  const claimed = new Set<string>();
  const legKey = (l: TransferCandidateLeg) => `${l.movement_id}|${l.account_id}`;
  const byAccountAmount = new Map<string, TransferCandidateLeg[]>();
  const firstDay = new Map<number, string>();
  for (const l of legs) {
    const k = `${l.account_id}|${Math.round(l.amount)}`;
    (byAccountAmount.get(k) ?? byAccountAmount.set(k, []).get(k)!).push(l);
    if (!firstDay.has(l.account_id) || l.day < firstDay.get(l.account_id)!) firstDay.set(l.account_id, l.day);
  }
  const pairs: TransferNoticePair[] = [];
  const unpaired: Record<string, number> = {};
  const unpaired_notices: { message_id: string; reason: string }[] = [];
  const ambiguous: string[] = [];
  let current = "";
  const skip = (reason: string) => {
    unpaired[reason] = (unpaired[reason] ?? 0) + 1;
    unpaired_notices.push({ message_id: current, reason });
  };

  /** The leg a notice describes on `account`, or a reason it has none. */
  function find(
    n: TransferNotice,
    account: number,
    amount: number,
    /** The tracked account the notice names on the other side. */
    otherSide: number | null,
    counterparty: ReadonlySet<number>
  ): TransferCandidateLeg | "none" | "ambiguous" {
    const day = n.sent_at_chile.slice(0, 10);
    const otherOk = (other: number | null) => (other == null ? true : otherSide != null ? other === otherSide : !tracked.has(other));
    const inWindow = (byAccountAmount.get(`${account}|${amount}`) ?? [])
      .filter((l) => !claimed.has(legKey(l)) && l.day >= day && l.day <= addDaysIso(day, WINDOW_DAYS) && otherOk(l.other_account_id))
      .sort((a, b) => a.day.localeCompare(b.day) || a.movement_id - b.movement_id);
    if (inWindow.length === 0) return "none";
    const ownMoves = otherSide != null && inWindow.length > 1 ? inWindow.filter((l) => l.other_account_id === otherSide || printsOwnTraspaso(l)) : [];
    const rank = (l: TransferCandidateLeg) =>
      l.other_account_id != null && (l.other_account_id === otherSide || counterparty.has(l.other_account_id)) ? 2 : l.other_account_id == null ? 1 : 0;
    const knownTransfer = inWindow.some((l) => rank(l) === 2 || statedAs(l) === "transfer");
    const candidates = ownMoves.length > 0 ? ownMoves : knownTransfer ? inWindow.filter((l) => statedAs(l) !== "other") : inWindow;
    const sameDay = candidates.filter((l) => l.day === candidates[0]!.day);
    const best = Math.max(...sameDay.map(rank));
    let tied = sameDay.filter((l) => rank(l) === best);
    const unknownWhich = (rows: readonly TransferCandidateLeg[]): "ambiguous" => {
      ambiguous.push(`${n.sent_at_chile} ${n.kind} ${amount} on account ${account}: movements ${rows.map((l) => l.movement_id).join(", ")}`);
      return "ambiguous";
    };
    if (!tied.every((l) => l.other_account_id === tied[0]!.other_account_id)) return unknownWhich(tied);
    // Of two equal wires, the line its broker's mail took is that mail's, so the bank's mail of the same day goes with it.
    const byMailDay = (l: TransferCandidateLeg): number => {
      const mailed = brokerMailDay(l);
      return mailed == null ? 1 : mailed === day ? 0 : 2;
    };
    const nearest = Math.min(...tied.map(byMailDay));
    tied = tied.filter((l) => byMailDay(l) === nearest);
    const [only, ...more] = tied;
    if (more.length === 0) return only!;
    const party = amount < 0 ? n.to : n.from;
    const facts = new Map(tied.map((l) => [l, onFile(l)]));
    const proof = (l: TransferCandidateLeg): number => {
      const { text, written_from } = facts.get(l)!;
      if (written_from != null) return written_from === n.message_id ? 3 : -1;
      return text == null ? 0 : printsParty(printedCounterpart(text), party);
    };
    const proven = Math.max(...tied.map(proof));
    const all = tied;
    tied = all.filter((l) => proof(l) === proven);
    const textOf = (l: TransferCandidateLeg) => facts.get(l)!.text;
    // Relatives share surnames, so a name decides only for one line. A line left because the others print someone else
    // is the mail's only when it prints nobody.
    const decided =
      proven >= 2 ||
      tied[0]!.other_account_id != null ||
      (tied.length === 1
        ? proven === 1 || printedCounterpart(textOf(tied[0]!) ?? "") == null
        : new Set(tied.map(textOf)).size === 1);
    // The id says which document was imported first: it decides only between lines no statement places.
    if (decided) return tied.sort(inListedOrder)[0]!;
    return all.find((l) => facts.get(l)!.paired_with === n.message_id) ?? unknownWhich(all);
  }

  const accountsOf = (p: TransferNotice["to"]) => counterpartyAccountsOf(counterparties, p);

  const ordered = [...notices].sort((a, b) => a.sent_at_chile.localeCompare(b.sent_at_chile) || a.message_id.localeCompare(b.message_id));
  for (const n of ordered) {
    current = n.message_id;
    if (n.kind === "schedule_created") {
      skip("scheduled-transfer notice (no money moved)");
      continue;
    }
    const sides = noticeSides(n, trackedAccounts);
    if (sides.length === 0) {
      skip(n.kind === "incoming" ? "incoming to an account the app does not track (own transfer echoes among them)" : "between accounts the app does not track");
      continue;
    }
    // Before an account's bank history starts there is nothing to pair with.
    const lastPostingDay = addDaysIso(n.sent_at_chile.slice(0, 10), WINDOW_DAYS);
    if (sides.every((s) => lastPostingDay < (firstDay.get(s.account) ?? "9999"))) {
      skip("before the account's bank history");
      continue;
    }
    const chosen: TransferCandidateLeg[] = [];
    let failed: "none" | "ambiguous" | null = null;
    for (const s of sides) {
      // Already claimed as the other side of a transfer chosen for this notice.
      const same = chosen.find((c) => c.other_account_id === s.account);
      if (same) {
        const twin = legs.find((l) => l.movement_id === same.movement_id && l.account_id === s.account);
        if (twin && !claimed.has(legKey(twin))) {
          chosen.push(twin);
          continue;
        }
      }
      const counterparty = accountsOf(s.amount < 0 ? n.to : n.from);
      const leg = find(n, s.account, s.amount, s.other, counterparty);
      if (typeof leg === "string") {
        failed = leg;
        break;
      }
      chosen.push(leg);
      claimed.add(legKey(leg));
    }
    if (failed) {
      for (const c of chosen) claimed.delete(legKey(c));
      skip(failed === "ambiguous" ? "ambiguous" : NO_BANK_ROW_YET);
      continue;
    }
    for (const c of chosen) {
      claimed.add(legKey(c));
      pairs.push({ message_id: n.message_id, movement_id: c.movement_id, account_id: c.account_id });
    }
  }
  return { pairs, unpaired, unpaired_notices, ambiguous };
}

/** Every bank movement leg on the given accounts (the opening-balance anchor aside), in pesos. */
export function loadTransferCandidateLegs(accountIds: readonly number[]): TransferCandidateLeg[] {
  if (accountIds.length === 0) return [];
  const ids = accountIds.join(",");
  const position = `COALESCE((SELECT e.stated_position FROM flow_evidence e WHERE e.source_table = 'movements' AND e.source_row_id = m.id), 0) AS position`;
  const legs = db
    .prepare(
      `SELECT m.id AS movement_id, m.account_id, NULL AS other_account_id, COALESCE(p.posted_on, m.occurred_on) AS day, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, ${position}
       FROM movements m LEFT JOIN movement_bank_postings p ON p.movement_id = m.id AND p.account_id = m.account_id
       WHERE m.account_id IN (${ids}) AND m.currency = 'clp' AND ${movementNotAnchorSql("m")} AND ${movementNotHistoryGapSql("m")}
       UNION ALL
       SELECT m.id, m.from_account_id, m.to_account_id, COALESCE(p.posted_on, m.occurred_on), -${minorAmountSql("m.amount_minor", "m.currency")} AS amount, ${position}
       FROM movements m LEFT JOIN movement_bank_postings p ON p.movement_id = m.id AND p.account_id = m.from_account_id
       WHERE m.from_account_id IN (${ids}) AND m.currency = 'clp'
       UNION ALL
       SELECT m.id, m.to_account_id, m.from_account_id, COALESCE(p.posted_on, m.occurred_on),
              CASE WHEN m.counter_currency = 'clp' THEN ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} ELSE ${minorAmountSql("m.amount_minor", "m.currency")} END, ${position}
       FROM movements m LEFT JOIN movement_bank_postings p ON p.movement_id = m.id AND p.account_id = m.to_account_id
       WHERE m.to_account_id IN (${ids}) AND COALESCE(m.counter_currency, m.currency) = 'clp'`
    )
    .all() as TransferCandidateLeg[];
  const listed = listedBeforeMerge();
  return legs.map((l) => (l.other_account_id == null ? l : { ...l, position: listed.get(`${l.movement_id}|${l.account_id}`)?.position ?? l.position }));
}

function loadCounterpartyAccounts(): CounterpartyAccounts {
  const byRut = new Map<string, Set<number>>();
  const byNumber = new Map<string, Set<number>>();
  for (const r of db.prepare(`SELECT rut, account_number, account_id FROM transfer_counterparty_accounts`).all() as {
    rut: string | null;
    account_number: string | null;
    account_id: number;
  }[]) {
    const [map, key] = r.rut != null ? [byRut, normalizeRut(r.rut)] : [byNumber, normalizeAccountNumber(r.account_number)];
    (map.get(key) ?? map.set(key, new Set()).get(key)!).add(r.account_id);
  }
  return { byRut, byNumber };
}

/** The counterparties, with each broker's RUT (`broker_bank_identities`) naming the broker's accounts too. */
function withBrokerAccounts(c: CounterpartyAccounts): CounterpartyAccounts {
  const byRut = new Map([...c.byRut].map(([rut, ids]) => [rut, new Set(ids)]));
  const brokers = [...brokerByAccount()];
  for (const { rut, broker } of db.prepare(`SELECT value AS rut, broker FROM broker_bank_identities WHERE kind = 'rut'`).all() as { rut: string; broker: string }[]) {
    byRut.set(rut, new Set([...(byRut.get(rut) ?? []), ...brokers.filter(([, b]) => b === broker).map(([id]) => id)]));
  }
  return { byRut, byNumber: c.byNumber };
}

/**
 * Every peso account the app knows the number of, whichever bank holds it: a notice is about the
 * account it names, and the bank that mailed it need not hold that account (Banco de Chile mails
 * the recipient of its clients' transfers to a Santander account).
 */
function trackedAccounts(): Map<string, number> {
  const rows = db
    .prepare(`SELECT account_id, number FROM bank_account_numbers WHERE currency = 'clp'`)
    .all() as { account_id: number; number: string }[];
  const out = new Map<string, number>();
  for (const r of rows) {
    const key = normalizeAccountNumber(r.number);
    if (out.has(key) && out.get(key) !== r.account_id) throw new Error(`bank account number ${r.number} names two accounts`);
    out.set(key, r.account_id);
  }
  return out;
}

/** How old a mail may be and still have its movement written: past this, the bank feed decides. */
export const TRANSFER_NOTICE_MOVEMENT_MAX_AGE_DAYS = MATCH_WINDOWS.transfer_notice_movement_max_age.daysBefore;

const MAILER_NOTE_PREFIX: Record<string, string> = {
  santander: "import:santander-mail|",
  bancochile: "import:bancochile-mail|",
};

/**
 * The note of a movement written from a mail, in the mail-rebuilt family
 * (`import:<issuer>-mail|<mail time>|<description>`, evidence kind `mail_rebuilt`): «Transf a
 * <payee>» / «Transf. de <sender>». The payee's bank and account live in the notice the movement is
 * paired with (`movement_transfer_notices`), so the description does not repeat them (until
 * 2026-10-31 it read «Transf a <payee> (<bank>)»).
 */
export function transferNoticeMovementNote(issuer: string, n: TransferNotice): string {
  const prefix = MAILER_NOTE_PREFIX[issuer];
  if (!prefix) throw new Error(`no note prefix for transfer mails from "${issuer}"`);
  return `${prefix}${n.sent_at_chile}|${transferNoticeMovementDescription(n)}`;
}

/** The description of a movement written from a mail (stated on its evidence; its note repeats it). */
export function transferNoticeMovementDescription(n: TransferNotice): string {
  const head =
    n.kind === "incoming"
      ? `Transf. de ${n.from.name ?? "?"}`
      : n.kind === "between_own_products"
        ? "Transferencia entre productos"
        : `Transf a ${n.to.name ?? "?"}`;
  return `${head}${n.comment ? ` — ${n.comment}` : ""}`.replace(/\|/g, "/");
}

const COLUMNS = [
  "message_id", "issuer", "sent_at_chile", "subject", "kind", "notice_date", "amount", "scheduled", "comment",
  "from_name", "from_rut", "from_bank", "from_account_type", "from_account_number", "from_email",
  "to_name", "to_rut", "to_bank", "to_account_type", "to_account_number", "to_email",
] as const;

/**
 * The stored row of a notice. Text is repaired of UTF-8 read as Latin-1 («SebastiÃ¡n») on the way
 * in (`repairMojibake`), so a resend of the same mail compares equal to the repaired row.
 */
function noticeRow(issuer: string, n: TransferNotice): Record<(typeof COLUMNS)[number], string | number | null> {
  const t = repairMojibake;
  return {
    message_id: n.message_id, issuer, sent_at_chile: n.sent_at_chile, subject: t(n.subject), kind: n.kind,
    notice_date: n.date, amount: n.amount, scheduled: n.scheduled ? 1 : 0, comment: t(n.comment),
    from_name: t(n.from.name), from_rut: n.from.rut, from_bank: t(n.from.bank), from_account_type: t(n.from.account_type),
    from_account_number: n.from.account_number, from_email: n.from.email,
    to_name: t(n.to.name), to_rut: n.to.rut, to_bank: t(n.to.bank), to_account_type: t(n.to.account_type),
    to_account_number: n.to.account_number, to_email: n.to.email,
  };
}

function rowNotice(r: Record<string, unknown>): TransferNotice {
  const party = (p: "from" | "to") => ({
    name: r[`${p}_name`] as string | null, rut: r[`${p}_rut`] as string | null, bank: r[`${p}_bank`] as string | null,
    account_type: r[`${p}_account_type`] as string | null, account_number: r[`${p}_account_number`] as string | null,
    email: r[`${p}_email`] as string | null,
  });
  return {
    message_id: String(r.message_id), sent_at_chile: String(r.sent_at_chile), subject: String(r.subject),
    kind: r.kind as TransferNotice["kind"], date: String(r.notice_date), amount: Number(r.amount),
    from: party("from"), to: party("to"), comment: r.comment as string | null, scheduled: r.scheduled === 1,
  };
}


/** What a mail writes: one side on a checking account, or a transfer between two accounts. */
export type MailMovement =
  | { kind: "single"; account_id: number; amount: number }
  | { kind: "transfer"; from_account_id: number; to_account_id: number; amount: number; checking_account_id: number };

/**
 * The account a payment to a known counterparty lands in (`transfer_counterparty_accounts`): its
 * only account, or among several the one peso balance account (Fintual → «Fintual CLP», Racional →
 * «Racional CLP»), where the money waits before it is invested. Null when a card is among them
 * (card payments are written from their payment receipts) or no single landing account exists.
 */
export function landingAccountFor(
  accounts: ReadonlySet<number>,
  info: ReadonlyMap<number, { import_key: string | null; is_card: boolean }>
): number | null {
  const ids = [...accounts];
  if (ids.length === 0 || ids.some((id) => info.get(id)?.is_card)) return null;
  if (ids.length === 1) return ids[0]!;
  const balances = ids.filter((id) => (info.get(id)?.import_key ?? "").startsWith("import:panel|kind=clp|"));
  return balances.length === 1 ? balances[0]! : null;
}

/**
 * The movement a mail describes on its own, or null when it must wait for the bank:
 *  - an incoming transfer: a credit on the account it names;
 *  - a transfer between two numbered accounts (corriente ↔ vista, «Transferencia entre
 *    productos»): a transfer between them, written once — the bank mails one notice per transfer
 *    (a transfer to an own account at another bank is mailed twice, the second as an incoming
 *    notice to an account the app has no number for, which writes nothing);
 *  - a payment to a known counterparty (the fund manager, the broker, the BancoEstado ahorro): a
 *    transfer into its landing account (`landingAccountFor`). The broker's own mail («Recibimos tu
 *    depósito», Racional's deposit mail) writes the same transfer and recognizes this one, and the
 *    other way around;
 *  - a payment to anyone else: a debit.
 * Pesos are signed for the checking side (+ in, − out).
 */
export function mailMovementForNotice(
  n: TransferNotice,
  tracked: ReadonlyMap<string, number>,
  counterparties: CounterpartyAccounts,
  landing: (accounts: ReadonlySet<number>) => number | null
): MailMovement | null {
  const fromAcct = tracked.get(normalizeAccountNumber(n.from.account_number)) ?? null;
  const toAcct = tracked.get(normalizeAccountNumber(n.to.account_number)) ?? null;
  if (n.kind === "schedule_created") return null;
  if (n.kind === "incoming") return toAcct == null ? null : { kind: "single", account_id: toAcct, amount: n.amount };
  if (fromAcct == null) return null;
  if (toAcct != null) {
    return toAcct === fromAcct
      ? null
      : { kind: "transfer", from_account_id: fromAcct, to_account_id: toAcct, amount: n.amount, checking_account_id: fromAcct };
  }
  if (n.kind === "between_own_products") return null;
  const known = counterpartyAccountsOf(counterparties, n.to);
  if (known.size === 0) return { kind: "single", account_id: fromAcct, amount: -n.amount };
  const target = landing(known);
  return target == null
    ? null
    : { kind: "transfer", from_account_id: fromAcct, to_account_id: target, amount: n.amount, checking_account_id: fromAcct };
}

/**
 * The daily listing's row for one side of a transfer the mail has just written. A transfer between
 * two own accounts waits for a bank row on EVERY side (`matchTransferNotices`), so while one account
 * has no daily listing (the cuenta vista: its cartola comes monthly) the mail writes the transfer
 * even though the other account's listing already shows its side — the nightly imports the listing
 * before the mail import — and the money would be counted twice. Mirrors what a cartola does to a
 * daily row a transfer leg lists: the listed row is confirmed on the transfer (its bank day becomes
 * the leg's posting day), folded into it (its flow's assignments move) and removed.
 *
 * Exactly one candidate (single-leg, a daily listing's, of the leg's signed pesos, its bank day
 * inside the posting window of the mail's day, paired with no notice) or nothing is changed: with
 * several the cartola's import tells them apart.
 */
function foldListedRowIntoMailTransfer(transferId: number, accountId: number, signedPesos: number, mailDay: string): number | null {
  const rows = (
    db
      .prepare(
        `SELECT m.id, ${BANK_POSTED_ON_SQL} AS bank_day, e.stated_description AS description
         FROM movements m
         ${BANK_POSTING_JOIN_SQL}
         JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id AND e.source_kind = 'daily_listing'
         WHERE m.account_id = ? AND m.currency = ? AND ROUND(${minorAmountSql("m.amount_minor", "m.currency")}) = ?
           AND NOT EXISTS (SELECT 1 FROM movement_transfer_notices n WHERE n.movement_id = m.id)
         ORDER BY m.id`
      )
      .all(accountId, accountId, HOME_CURRENCY, Math.round(signedPesos)) as { id: number; bank_day: string; description: string | null }[]
  ).filter((r) => bankDateMatchesTransferDate(r.bank_day, mailDay));
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  claimTransferLegForBankRow(transferId, accountId, row.bank_day, bankLineOf(row.id, db));
  if (row.description != null) recordTransferLegCounterpart(transferId, accountId, row.description);
  confirmTransferNoticeMovementForTransferLeg(transferId, row.bank_day, "ultimos_xlsx", row.description ?? "");
  foldListedRowIntoConfirmed(row.id, transferId, accountId);
  deleteMovements([row.id]);
  return row.id;
}

/**
 * Transfers mailed in the last few days whose bank row has not arrived: their movement is written
 * from the mail (`mailMovementForNotice`), dated the day it was sent. Never twice for one mail (the
 * record outlives its movement), never for a notice the matcher found ambiguous, never for an older one.
 */
function writeMovementsFromMails(
  stored: readonly { issuer: string; notice: TransferNotice }[],
  match: TransferNoticeMatch,
  tracked: ReadonlyMap<string, number>,
  counterparties: CounterpartyAccounts,
  todayYmd: string
): BankAccountTransferNoticesApplyDetails["synthesized"] {
  const info = new Map(
    (
      db
        .prepare(
          `SELECT a.id, a.import_key, EXISTS (SELECT 1 FROM credit_card_account_config c WHERE c.account_id = a.id) AS is_card
           FROM accounts a WHERE a.id IN (SELECT account_id FROM transfer_counterparty_accounts)`
        )
        .all() as { id: number; import_key: string | null; is_card: number }[]
    ).map((r) => [r.id, { import_key: r.import_key, is_card: r.is_card === 1 }])
  );
  const landing = (accounts: ReadonlySet<number>) => landingAccountFor(accounts, info);
  const waiting = new Set(match.unpaired_notices.filter((u) => u.reason === NO_BANK_ROW_YET).map((u) => u.message_id));
  const oldest = chileCalendarAddDays(todayYmd, -TRANSFER_NOTICE_MOVEMENT_MAX_AGE_DAYS);
  const known = db.prepare(`SELECT 1 FROM transfer_notice_movements WHERE message_id = ?`);
  const insRecord = db.prepare(
    `INSERT INTO transfer_notice_movements (message_id, movement_id, account_id, amount, notice_date) VALUES (?, ?, ?, ?, ?)`
  );
  const out: BankAccountTransferNoticesApplyDetails["synthesized"] = [];
  for (const { issuer, notice: n } of stored) {
    if (!waiting.has(n.message_id)) continue;
    const day = n.sent_at_chile.slice(0, 10);
    if (day < oldest || day > todayYmd || known.get(n.message_id)) continue;
    const mv = mailMovementForNotice(n, tracked, counterparties, landing);
    if (mv == null) continue;
    const note = transferNoticeMovementNote(issuer, n);
    const evidence: MovementEvidence = { kind: "mail_rebuilt", documentKey: null };
    // A transfer is recorded on its checking side: that account's feed is the one that confirms it.
    const [account, signed, movementId] =
      mv.kind === "single"
        ? [mv.account_id, mv.amount, insertMovement({ accountId: mv.account_id, amount: mv.amount, currency: HOME_CURRENCY, occurredOn: day, note, evidence })]
        : [
            mv.checking_account_id,
            mv.checking_account_id === mv.from_account_id ? -mv.amount : mv.amount,
            insertMovement({
              fromAccountId: mv.from_account_id,
              toAccountId: mv.to_account_id,
              amount: mv.amount,
              currency: HOME_CURRENCY,
              occurredOn: day,
              note,
              evidence,
            }),
          ];
    stateMovementDescription(movementId, transferNoticeMovementDescription(n).trim(), db);
    insRecord.run(n.message_id, movementId, account, signed, day);
    const folded =
      mv.kind === "transfer"
        ? [
            foldListedRowIntoMailTransfer(movementId, mv.from_account_id, -mv.amount, day),
            foldListedRowIntoMailTransfer(movementId, mv.to_account_id, mv.amount, day),
          ].filter((id): id is number => id != null)
        : [];
    resettleOpenBankHistoryGaps(mv.kind === "single" ? [mv.account_id] : [mv.from_account_id, mv.to_account_id], `transfer mail:${n.message_id}`);
    out.push({ message_id: n.message_id, movement_id: movementId, account_id: account, date: day, amount: signed, folded_listing_row_ids: folded });
  }
  return out;
}

type RedateDetails = Pick<BankAccountTransferNoticesApplyDetails, "redated"> & {
  conflicts: BankAccountTransferNoticesApplyDetails["redate_conflicts"];
  skipped: BankAccountTransferNoticesApplyDetails["redate_skipped"];
};

/**
 * A paired bank row the bank filed after the mail's day moves to the mail's day: the mail states
 * when the transfer was made, the bank's day (after Santander's 14:00 cutoff, the next business
 * day) stays as each paired side's posting day, which is what the pairing, the cartola dedupe and
 * the month tables read. Only inside the bank's posting window of the mail's day
 * (`bankDateMatchesTransferDate`): a row listed days later is not a cutoff case. Never over a date
 * another document set (a posting on file means `occurred_on` was already moved by evidence — a
 * receipt, a broker mail, the mail itself): that is a conflict when it disagrees with the mail. But a plain row dated by
 * a mail that turned out to be another row's (`formerMailDay`) gives that day up, or the order they came in would stay.
 * A broker's deposit is dated by the bank's mail of its line whatever dated it before, or by its broker's mail when the
 * line has none: which of the two mails, and which of two equal lines, came first may not stay in its day.
 * Any other transfer has one date for both sides, so it moves only when its unpaired side has no evidence
 * of its own on that date (a numbered bank account or a card, with no posting of its own).
 */
function redatePairedRowsToMailDay(
  pairs: readonly TransferNoticePair[],
  notices: readonly TransferNotice[],
  legs: readonly TransferCandidateLeg[],
  trackedIds: ReadonlySet<number>,
  formerMailDay: ReadonlyMap<number, string>
): RedateDetails {
  const out: RedateDetails = { redated: [], conflicts: [], skipped: [] };
  const mailDay = new Map(notices.map((n) => [n.message_id, n.sent_at_chile.slice(0, 10)]));
  const legDay = new Map(legs.map((l) => [`${l.movement_id}|${l.account_id}`, l.day]));
  const byMovement = new Map<string, { message_id: string; movement_id: number; accounts: number[] }>();
  for (const p of pairs) {
    const k = `${p.message_id}|${p.movement_id}`;
    (byMovement.get(k) ?? byMovement.set(k, { message_id: p.message_id, movement_id: p.movement_id, accounts: [] }).get(k)!).accounts.push(
      p.account_id
    );
  }
  const movementRow = db.prepare(`SELECT occurred_on, account_id, from_account_id, to_account_id FROM movements WHERE id = ?`);
  const paired = new Set(pairs.map((p) => p.movement_id));
  for (const [movementId, day] of formerMailDay) {
    const mv = movementRow.get(movementId) as { occurred_on: string; account_id: number | null } | undefined;
    if (mv == null || mv.occurred_on !== day || paired.has(movementId)) continue;
    if (mv.account_id == null) {
      const line = depositLine(movementId);
      if (line != null) restateMovementDay(movementId, transferDayOfLine(line.bank_day, line.mail_day));
      continue;
    }
    const posted = bankPostedOn(movementId, mv.account_id);
    redateMovementKeepingBankDay({ movementId, accountId: mv.account_id, occurredOn: posted, bankPostedOn: posted });
  }
  if (byMovement.size === 0) return out;
  const cards = new Set(
    (db.prepare(`SELECT account_id FROM credit_card_account_config`).all() as { account_id: number }[]).map((r) => r.account_id)
  );
  const postingsOf = db.prepare(
    `SELECT account_id, posted_on, occurred_on_basis FROM movement_bank_postings WHERE movement_id = ?`
  );
  for (const { message_id, movement_id, accounts } of byMovement.values()) {
    const day = mailDay.get(message_id);
    if (day == null) throw new Error(`pairing names notice ${message_id}, which is not stored`);
    const mv = movementRow.get(movement_id) as
      | { occurred_on: string; account_id: number | null; from_account_id: number | null; to_account_id: number | null }
      | undefined;
    if (!mv) throw new Error(`pairing names movement ${movement_id}, which does not exist`);
    const postingRows = postingsOf.all(movement_id) as { account_id: number; posted_on: string; occurred_on_basis: OccurredOnBasis }[];
    if (mv.occurred_on === day) {
      // The mail confirms a listing's fetch day: the day now rests on the mail.
      for (const r of postingRows) {
        if (r.occurred_on_basis === "fetch" && accounts.includes(r.account_id)) {
          recordBankPosting(movement_id, r.account_id, r.posted_on, db, "evidence");
        }
      }
      continue;
    }
    const bankDays = accounts.map((a) => {
      const d = legDay.get(`${movement_id}|${a}`);
      if (d == null) throw new Error(`pairing names movement ${movement_id} on account ${a}, which no candidate leg holds`);
      return d;
    });
    if (!bankDays.every((d) => bankDateMatchesTransferDate(d, day))) continue;
    const postings = new Map(postingRows.map((r) => [r.account_id, r.posted_on]));
    const basisOf = new Map(postingRows.map((r) => [r.account_id, r.occurred_on_basis]));
    // A posting on a paired leg means a document already set `occurred_on`. A listing's fetch day
    // is only the latest day the money could have moved, so a mail stating an earlier day replaces
    // it; any other disagreement is a conflict.
    const replacesFetchDay =
      day < mv.occurred_on && accounts.every((a) => !postings.has(a) || basisOf.get(a) === "fetch");
    const line = depositLine(movement_id);
    const isDepositLine = line != null && accounts.includes(line.account_id);
    const replacesFormerMail = mv.account_id != null && formerMailDay.get(movement_id) === mv.occurred_on;
    if (accounts.some((a) => postings.has(a)) && !replacesFetchDay && !replacesFormerMail && !isDepositLine) {
      // A transfer's `occurred_on` may rest on its OTHER side's document (a broker's credit day, a
      // receipt): the paired side's bank day is already its posting, and the date is not the bank
      // row's to give up for the mail, so it stays and nothing is in conflict.
      const otherSide = [mv.from_account_id, mv.to_account_id].filter((a): a is number => a != null && !accounts.includes(a));
      const datedByOtherSide =
        mv.from_account_id != null &&
        mv.to_account_id != null &&
        otherSide.length > 0 &&
        accounts.every((a) => !postings.has(a) || postings.get(a) !== mv.occurred_on);
      if (datedByOtherSide) {
        out.skipped.push({
          message_id,
          movement_id,
          occurred_on: mv.occurred_on,
          mail_day: day,
          reason: `the transfer's date rests on its other side, account ${otherSide[0]}; the paired side keeps its own bank day as posting`,
        });
        continue;
      }
      out.conflicts.push({ message_id, movement_id, occurred_on: mv.occurred_on, mail_day: day });
      continue;
    }
    const others = [mv.account_id, mv.from_account_id, mv.to_account_id].filter(
      (a): a is number => a != null && !accounts.includes(a)
    );
    const held = others.find((a) => !postings.has(a) && (trackedIds.has(a) || cards.has(a)));
    if (held != null) {
      out.skipped.push({
        message_id,
        movement_id,
        occurred_on: mv.occurred_on,
        mail_day: day,
        reason: `the transfer's other side, account ${held}, is dated by its own ${cards.has(held) ? "card" : "bank"} evidence`,
      });
      continue;
    }
    const [first, ...rest] = accounts.map((a, i) => ({ account_id: a, posted_on: bankDays[i]! }));
    redateMovementKeepingBankDay({ movementId: movement_id, accountId: first!.account_id, occurredOn: day, bankPostedOn: first!.posted_on });
    for (const p of rest) recordBankPosting(movement_id, p.account_id, p.posted_on);
    // An unpaired side's own posting on the new date is no longer a difference: drop it (sparse).
    for (const a of others) if (postings.get(a) === day) recordBankPosting(movement_id, a, day);
    out.redated.push({ message_id, movement_id, from: mv.occurred_on, to: day, postings: [first!, ...rest] });
  }
  return out;
}

/** The bank line of a broker's deposit (`broker_transfer_lines`); null for any other movement, a retiro's credit included. */
function depositLine(movementId: number): { account_id: number; mail_day: string; bank_day: string } | null {
  const row = db
    .prepare(
      `SELECT l.account_id, l.mail_day, l.bank_day FROM broker_transfer_lines l JOIN movements m ON m.id = l.movement_id AND m.from_account_id = l.account_id
       WHERE l.movement_id = ?`
    )
    .get(movementId) as { account_id: number; mail_day: string; bank_day: string } | undefined;
  return row ?? null;
}

/** What settling the stored notices did: a send's details without what the send itself stored. */
export type BankTransferNoticesSettlement = Omit<BankAccountTransferNoticesApplyDetails, "received" | "new_notices">;

/**
 * Stores the notices a send carries: a resent notice must state the same, a different one is an
 * `IngestConflict`. Returns how many were new.
 */
export function storeBankTransferNotices(payload: BankAccountTransferNoticesPayload): number {
  const existing = db.prepare(`SELECT * FROM bank_transfer_notices WHERE message_id = ?`);
  const insert = db.prepare(
    `INSERT INTO bank_transfer_notices (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((c) => `@${c}`).join(", ")})`
  );
  return storeOnce(payload.notices, {
    table: "bank_transfer_notices",
    key: (n) => n.message_id,
    load: (n) => {
      const old = existing.get(n.message_id) as Record<string, unknown> | undefined;
      return old ? Object.fromEntries(COLUMNS.map((c) => [c, old[c] ?? null])) : undefined;
    },
    row: (n) => noticeRow(payload.issuer, n),
    insert: (n) => void insert.run(noticeRow(payload.issuer, n)),
  }).added;
}

/**
 * Stores the notices, then settles every stored one ({@link settleBankTransferNotices}), in one
 * transaction: a send does what the `transfer_notices_settle` task does, after storing its mails.
 */
export function applyBankTransferNotices(payload: BankAccountTransferNoticesPayload): BankAccountTransferNoticesApplyDetails {
  return db.transaction((): BankAccountTransferNoticesApplyDetails => {
    const added = storeBankTransferNotices(payload);
    return { received: payload.notices.length, new_notices: added, ...settleBankTransferNotices() };
  }).immediate();
}

/**
 * Make `movement_transfer_notices` hold exactly `pairs`, writing only the rows that changed: the
 * settle runs every hour and almost always finds the same pairing, and every written row is a
 * logged change that drops the cached pages (`cacheFamilies.ts`). Returns the mail each movement had and has no more.
 */
function storeTransferNoticePairs(pairs: readonly { movement_id: number; account_id: number; message_id: string }[]): Map<number, string> {
  const keyOf = (movementId: number, accountId: number) => `${movementId}|${accountId}`;
  const wanted = new Map(pairs.map((p) => [keyOf(p.movement_id, p.account_id), p]));
  if (wanted.size !== pairs.length) throw new Error("transfer notices: the pairing paired one movement side twice");
  const stored = db.prepare(`SELECT movement_id, account_id, message_id FROM movement_transfer_notices`).all() as {
    movement_id: number;
    account_id: number;
    message_id: string;
  }[];
  const remove = db.prepare(`DELETE FROM movement_transfer_notices WHERE movement_id = ? AND account_id = ?`);
  const kept = new Set<string>();
  const former = new Map<number, string>();
  // Deletes first: a notice moving to another movement must leave its row before (message, account) is taken again.
  for (const r of stored) {
    const key = keyOf(r.movement_id, r.account_id);
    if (wanted.get(key)?.message_id === r.message_id) kept.add(key);
    else {
      remove.run(r.movement_id, r.account_id);
      former.set(r.movement_id, r.message_id);
    }
  }
  const insert = db.prepare(`INSERT INTO movement_transfer_notices (movement_id, account_id, message_id) VALUES (?, ?, ?)`);
  for (const [key, p] of wanted) if (!kept.has(key)) insert.run(p.movement_id, p.account_id, p.message_id);
  return former;
}

/**
 * Works over the stored notices only, whatever a send carried: rebuilds every pairing from all
 * stored notices of every mailer (so a bank row that lands after its mail pairs on the next
 * settle), writes the movements fresh mails describe that no bank feed lists yet (a notice whose
 * mail's day is within `TRANSFER_NOTICE_MOVEMENT_MAX_AGE_DAYS` of `todayYmd`), re-dates paired rows
 * to the mail's day and lists the mail-written movements no feed confirmed by their deadline. Run by
 * every send after it stores, and by the `transfer_notices_settle` task after the bank imports.
 */
export function settleBankTransferNotices(todayYmd: string = chileCalendarTodayYmd()): BankTransferNoticesSettlement {
  return db.transaction((): BankTransferNoticesSettlement => {
    // Every mailer's notices pair together: two mails can describe one bank row.
    const tracked = trackedAccounts();
    const stored = (db.prepare(`SELECT * FROM bank_transfer_notices`).all() as Record<string, unknown>[]).map((r) => ({
      issuer: String(r.issuer),
      notice: rowNotice(r),
    }));
    const notices = stored.map((s) => s.notice);
    const counterparties = loadCounterpartyAccounts();
    // A transfer to a broker's account ranks as one to the RUT it names, whoever made it a transfer: a mail
    // must stay on the line that `automaticMirrorSettle.ts` paired by it.
    const matchedBy = withBrokerAccounts(counterparties);
    const writtenFrom = db.prepare(`SELECT message_id FROM transfer_notice_movements WHERE movement_id = ? AND confirmed_on IS NULL`).pluck();
    const pairedWith = db.prepare(`SELECT message_id FROM movement_transfer_notices WHERE movement_id = ? AND account_id = ?`).pluck();
    let legs: TransferCandidateLeg[] = [];
    const matchAll = () => {
      legs = loadTransferCandidateLegs([...new Set(tracked.values())]);
      return matchTransferNotices(notices, tracked, legs, matchedBy, (l) => bankPrintsOwnTraspaso(l.movement_id, l.amount), statedAsTransfer, (l) => {
        const line = l.other_account_id == null ? null : depositLine(l.movement_id);
        return line?.account_id === l.account_id ? line.mail_day : null;
      }, (l) => ({
        text: listedText(l)?.description.trim() ?? null,
        written_from: (writtenFrom.get(l.movement_id) as string | undefined) ?? null,
        paired_with: (pairedWith.get(l.movement_id, l.account_id) as string | undefined) ?? null,
      }));
    };
    let match = matchAll();
    const synthesized = writeMovementsFromMails(stored, match, tracked, counterparties, todayYmd);
    // The movements just written are the bank rows those notices describe.
    if (synthesized.length > 0) match = matchAll();
    const former = storeTransferNoticePairs(match.pairs);
    const dayOfMail = new Map(notices.map((n) => [n.message_id, n.sent_at_chile.slice(0, 10)]));
    const formerMailDay = new Map(
      [...former].flatMap(([id, mail]) => {
        const day = dayOfMail.get(mail);
        return day == null ? [] : [[id, day] as const];
      })
    );
    // Re-dating keeps every leg's bank day (its posting), so the pairing above holds on every later apply.
    const redates = redatePairedRowsToMailDay(match.pairs, notices, legs, new Set(tracked.values()), formerMailDay);
    return {
      paired: new Set(match.pairs.map((p) => p.message_id)).size,
      unpaired: match.unpaired,
      ambiguous: match.ambiguous,
      synthesized,
      overdue: listOverdueTransferNoticeMovements(todayYmd),
      redated: redates.redated,
      redate_conflicts: redates.conflicts,
      redate_skipped: redates.skipped,
    };
  }).immediate();
}

/** A bank movement's counterparty as its transfer mail states it (expenses and income pages). */
export type TransferCounterpartyDto = {
  /** `out`: the client paid them; `in`: they paid the client; `own`: between the client's accounts. */
  direction: "out" | "in" | "own";
  name: string | null;
  rut: string | null;
  bank: string | null;
  account_type: string | null;
  account_number: string | null;
  email: string | null;
  comment: string | null;
  /** When the mail was sent (Chile clock). */
  sent_at_chile: string;
};

/** Whom a mail names at the other end of a bank movement's side, as they compare. */
export type NoticeCounterpart = {
  rut: string | null;
  account_number: string | null;
  /**
   * Whether the mail can only be this row's: no other row of its amount and days could be, every mail that could be
   * this row's says the same, or each such row has its mail and they go in order (a wire sent later is never listed on
   * an earlier day; of rows one day lists alike, either is right). A mail is paired by amount and day, so with a row or a
   * mail to spare it proves nothing.
   */
  certain: boolean;
};

const partyKey = (p: { rut: string | null; account_number: string | null }): string => JSON.stringify([normalizeRut(p.rut) || null, normalizeAccountNumber(p.account_number) || null]);

/**
 * `<movement_id>|<account_id>` → the party ({@link partyKey}) that row's mail must name, whichever mail it is. A
 * transfer the app made from what a mail said counts as the plain row it was, so the answer is the same before and after.
 */
function partiesCertainOf(): Map<string, string> {
  type Mail = { message_id: string; party: string; rut: string | null; sent: string; day: string; other: number | null; counterparty: ReadonlySet<number> };
  const tracked = trackedAccounts();
  const counterparties = withBrokerAccounts(loadCounterpartyAccounts());
  const mails = new Map<string, Mail[]>();
  for (const r of db.prepare(`SELECT * FROM bank_transfer_notices WHERE kind <> 'schedule_created'`).all() as Record<string, unknown>[]) {
    const n = rowNotice(r);
    for (const s of noticeSides(n, tracked)) {
      const end = s.amount < 0 ? n.to : n.from;
      const key = `${s.account}|${Math.round(s.amount)}`;
      const mail = { message_id: n.message_id, party: partyKey(end), rut: normalizeRut(end.rut) || null, sent: n.sent_at_chile, day: n.sent_at_chile.slice(0, 10), other: s.other, counterparty: counterpartyAccountsOf(counterparties, end) };
      mails.set(key, [...(mails.get(key) ?? []), mail]);
    }
  }
  const madeFromMails = new Set(db.prepare(`SELECT transfer_movement_id FROM automatic_mirror_rules WHERE rule = 'named_counterpart'`).pluck().all() as number[]);
  const rows = new Map<string, TransferCandidateLeg[]>();
  for (const l of loadTransferCandidateLegs([...new Set(tracked.values())])) {
    const key = `${l.account_id}|${Math.round(l.amount)}`;
    if (mails.has(key)) rows.set(key, [...(rows.get(key) ?? []), l]);
  }
  /** Whether what is on file of the row lets it be the mail's. */
  const mayBe = (m: Mail, l: TransferCandidateLeg): boolean => {
    if (l.day < m.day || l.day > addDaysIso(m.day, WINDOW_DAYS)) return false;
    if (l.other_account_id != null) {
      if (l.other_account_id === m.other || m.counterparty.has(l.other_account_id)) return true;
      if (!madeFromMails.has(l.movement_id)) return false;
    } else {
      if (statedAsTransfer(l) === "other") return false;
      if (bankPrintsOwnTraspaso(l.movement_id, l.amount)) return m.other != null;
    }
    const text = listedText(l);
    const printed = text == null ? null : (printedCounterpart(text.description)?.rut ?? null);
    return printed == null || m.rut == null || printed === m.rut;
  };
  const out = new Map<string, string>();
  for (const [key, ofAmount] of mails) {
    const legs = rows.get(key) ?? [];
    const { pairs, open } = pairOnlyWay(ofAmount, {
      fits: (m) => legs.filter((l) => mayBe(m, l)),
      // As the pairing on file takes them (`matchTransferNotices`).
      compareLefts: (a, b) => a.sent.localeCompare(b.sent) || a.message_id.localeCompare(b.message_id),
      compareRights: inListedOrder,
      decided: (a, b) => a.left.party === b.left.party || (a.right.day !== b.right.day ? a.left.sent !== b.left.sent : rowsListedAlike(a.right, b.right)),
    });
    for (const p of pairs) out.set(`${p.right.movement_id}|${p.right.account_id}`, p.left.party);
    for (const group of open) {
      const [party, ...others] = new Set(group.lefts.map((m) => m.party));
      if (party == null || others.length > 0 || group.lefts.length < group.rights.length) continue;
      for (const l of group.rights) out.set(`${l.movement_id}|${l.account_id}`, party);
    }
  }
  return out;
}

/**
 * `<movement_id>|<account_id>` → the party at the other end of that side: the recipient of the money that
 * left it, the sender of the money that arrived.
 */
export function noticeCounterpartsByMovementSide(): ReadonlyMap<string, NoticeCounterpart> {
  return dbStateMemo("bankTransferNotices:counterparts", "", readNoticeCounterparts);
}

function readNoticeCounterparts(): Map<string, NoticeCounterpart> {
  const certain = partiesCertainOf();
  const rows = db
    .prepare(
      `SELECT t.movement_id, t.account_id, n.from_rut, n.from_account_number, n.to_rut, n.to_account_number,
              m.to_account_id = t.account_id OR (m.account_id = t.account_id AND m.amount_minor > 0) AS arrived
       FROM movement_transfer_notices t JOIN bank_transfer_notices n USING (message_id) JOIN movements m ON m.id = t.movement_id`
    )
    .all() as {
    movement_id: number;
    account_id: number;
    from_rut: string | null;
    from_account_number: string | null;
    to_rut: string | null;
    to_account_number: string | null;
    arrived: number | null;
  }[];
  return new Map(
    rows.map((r) => {
      const [rut, number] = r.arrived ? [r.from_rut, r.from_account_number] : [r.to_rut, r.to_account_number];
      const side = `${r.movement_id}|${r.account_id}`;
      const party = { rut: normalizeRut(rut) || null, account_number: normalizeAccountNumber(number) || null };
      return [side, { ...party, certain: certain.get(side) === partyKey(party) }];
    })
  );
}

/** `<movement_id>|<account_id>` → the counterparty of every bank movement side a mail describes. */
export function transferCounterpartiesByMovementSide(): Map<string, TransferCounterpartyDto> {
  const rows = db
    .prepare(
      `SELECT t.movement_id, t.account_id, n.kind, n.sent_at_chile, n.comment,
              n.from_name, n.from_rut, n.from_bank, n.from_account_type, n.from_account_number, n.from_email,
              n.to_name, n.to_rut, n.to_bank, n.to_account_type, n.to_account_number, n.to_email
       FROM movement_transfer_notices t JOIN bank_transfer_notices n USING (message_id)`
    )
    .all() as Record<string, string | number | null>[];
  const out = new Map<string, TransferCounterpartyDto>();
  for (const r of rows) {
    const incoming = r.kind === "incoming";
    const side = incoming ? "from" : "to";
    out.set(`${r.movement_id}|${r.account_id}`, {
      direction: r.kind === "between_own_products" ? "own" : incoming ? "in" : "out",
      name: r[`${side}_name`] as string | null,
      rut: r[`${side}_rut`] as string | null,
      bank: r[`${side}_bank`] as string | null,
      account_type: r[`${side}_account_type`] as string | null,
      account_number: r[`${side}_account_number`] as string | null,
      email: r[`${side}_email`] as string | null,
      comment: r.comment as string | null,
      sent_at_chile: String(r.sent_at_chile),
    });
  }
  return out;
}

/** Income-style lines (`movement_id` + `account_id`) with their counterparty attached where a mail names it. */
export function withTransferCounterparties<T extends { movement_id: number; account_id: number }>(
  lines: readonly T[],
  byMovementSide: ReadonlyMap<string, TransferCounterpartyDto> = transferCounterpartiesByMovementSide()
): (T & { transfer_counterparty?: TransferCounterpartyDto })[] {
  return lines.map((l) => {
    const counterparty = byMovementSide.get(`${l.movement_id}|${l.account_id}`);
    return counterparty ? { ...l, transfer_counterparty: counterparty } : l;
  });
}

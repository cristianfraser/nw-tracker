/**
 * Term deposits (depósitos a plazo) from the bank's receipts and its yearly certificates.
 * `term_deposit.receipt` stores what a receipt states, `term_deposit.certificate` the periods a year's
 * certificate lists, and {@link settleTermDeposits} derives the deposit account from both.
 *
 * The two are one deposit by its number, and what both state must agree: another amount or another
 * day is a conflict, whichever arrived first. A receipt states calendar days and the certificate the
 * bank day each falls on, so days are compared as bank days.
 *
 * A receipt cannot book its own end: a deposit opened today matures on a later day, and a renewable
 * one keeps renewing with no mail until it is collected. So the ledger is derived again on each
 * receipt and by the `term_deposits_settle` task of every poll, and only what changed is written.
 *
 * - **Rows** are written single-leg on the deposit account: the principal in, the interest
 *   (`savings_earnings`) and the payout. A principal or a payout then becomes one transfer with the
 *   checking line that names the deposit (`termDepositPairs.ts`), whichever of the two came first. A
 *   transfer is read here as the row it was (`depositMovements`); one the documents now state
 *   otherwise is taken apart, restated and judged again.
 * - **A renewal has rows of its own** (`StatedRenewal`), the interest, the payout and the new principal, only on a day the
 *   documents state one period ended and the next began. One period's end alone does not say so: interest over renewals
 *   nothing states is one row, on the next day that is stated, until a document splits it.
 * - **Money added or taken out at a renewal** is the one checking line of the difference (`termDepositDifferences.ts`).
 *   Without it the rows stand as stated and wait for their line, listed (`open_differences`). A certificate that brings
 *   such a renewal is a conflict only while the line may still arrive: no old one is refused for good.
 * - **When it ends**, by the best evidence on file: the checking credit that names the deposit
 *   («DAP <number> ABONADO») for no less than its capital, the bank's `collected` receipt, its last certified period, or, for a
 *   deposit that does not renew (the bank mails nothing when it ends), its stated maturity on the next
 *   bank day. A certificate does not say whether a period was renewed: it was the last one when the
 *   renewal would have ended in a year whose certificate is on file and does not list it. A renewable
 *   deposit with none of these stays open at the last amount stated, and is reported.
 * - **Marks** are the sum over the deposits open each day, straight lines between the amounts the
 *   bank states. Renewals no document states are one line: their periods are not invented.
 * - **A row that splits or restates a stretch already booked is not a new arrival** ({@link bookedStretches}): it takes
 *   the arrival of the end or renewal that closed the stretch. One past everything booked for its deposit, or before
 *   its opening, is: also the principal that goes back in on the day the deposit was thought to end.
 * - **Rows this module does not own are never touched.** A deposit whose first day is on or before
 *   the account's last such row is taken as already entered there (`covered`) and is not booked.
 * - **The part of a covered deposit before the account's first row for it is booked** (`leads`): when
 *   a row this module does not own puts in, on a day a document names, just what the deposit had
 *   reached by then, the periods before that day are missing. They are booked as a deposit of their
 *   own that is paid out into that row the same day, so no later balance changes and what was put in
 *   becomes the first principal. A checking line pays it (`openingChargeDay`); with none on file the
 *   principal row is an opening balance (`opening_balance`), and the settlement names it.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { TermDepositCertificateApplied, TermDepositCertificatePayload, TermDepositReceiptPayload, TermDepositSettlement } from "nw-tracker-contracts";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { TERM_DEPOSIT_ACCOUNT_IMPORT_KEY } from "./accountIdentityKeys.js";
import { TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { SAVINGS_EARNINGS_FLOW_KIND } from "./cashAccountInterest.js";
import { dapReferenceFromDescription, isMercadoCapitalesCargoDescription } from "./checkingDescriptionPredicates.js";
import { loadAllCheckingWithdrawals, loadTermDepositCharges, loadTermDepositReturnCredits, type CheckingCredit } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { isHomeCurrency, toMinorIn } from "./displayUnits.js";
import { documentLateIsRecent } from "./documentLateDays.js";
import { handLinksOfDebits } from "./flows/debitClaims.js";
import { bookedArrivalOn, movementArrival, movementArrivesAs, type BookedStretches } from "./flows/flowFirstSeen.js";
import { createImportedAccount } from "./importedAccounts.js";
import { requireLoadedCurrency } from "./ingestCurrencies.js";
import { IngestConflict, IngestRefusal, storeOnce } from "./ingestReceiver.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { minorAmountSql } from "./moneySql.js";
import { MOVEMENT_AMOUNT_COLUMNS_SQL } from "./movementAmounts.js";
import { signedClpDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import { convertMirrorPairs, undoMirrorConversion, type MirrorPairRef } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates, resolveMirrorPairRef } from "./movementMirrorPairs.js";
import { settleTermDepositPairs } from "./automaticMirrorSettle.js";
import { differenceRows } from "./termDepositDifferences.js";
import { bankDayFrom, isRenewalDifference, openingDaysAllowed, payoutDaysAllowed, termDepositLineReader, type DepositLine } from "./termDepositLines.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { deleteMovements, insertMovement, movementWrite, restateMovementAmount, restateMovementUnits } from "./movementWrites.js";

/** What one receipt states, in pesos. */
export type TermDepositStatement = { principal: number; payout: number; start_on: string; end_on: string; renewable: boolean };
/** One period a yearly certificate lists, in pesos. */
export type TermDepositPeriod = Omit<TermDepositStatement, "renewable">;
export type TermDepositCredit = { occurred_on: string; amount: number };
/** `reached`: what the deposit was worth just before, when money went in or out that day. */
type Point = { on: string; value: number; reached?: number };
/** A day the documents state one period ended and the next began: what it had reached, and what it went on with. */
export type StatedRenewal = { on: string; payout: number; principal: number };
export type TermDepositSchedule = {
  opened_on: string;
  principal: number;
  /** What the bank stated the deposit was worth, by day; the value runs straight between two and holds after the last. */
  points: Point[];
  /** The renewals before its end that the documents state on both sides, oldest first. */
  renewals: StatedRenewal[];
  /** Null while it is open (a payout after `today` has not happened yet). */
  closed: { on: string; amount: number } | null;
  /** Renewable, past its stated end, and nothing says it was paid out. */
  awaiting_payout: boolean;
};

function conflict(number: string, message: string): never {
  const at = `term_deposit:${number}`;
  throw new IngestConflict(`${at}: ${message}`, [{ at, fields: [], message }]);
}

/** Periods of one deposit differ by a few days: each ends on a bank day. */
export const RENEWAL_LENGTH_SLACK_DAYS = 7;

export type TermDepositFacts = {
  opened?: TermDepositStatement;
  collected?: TermDepositStatement;
  credit?: TermDepositCredit;
  /** What the certificates list, oldest first. */
  periods?: readonly TermDepositPeriod[];
  /** The years whose certificate is on file. */
  certifiedYears?: ReadonlySet<number>;
};

/** Every period the documents state of a deposit, by bank days, oldest first. */
export function statedPeriodsOf({ opened, collected, periods = [] }: TermDepositFacts): TermDepositPeriod[] {
  const stated = periods.map(({ start_on, end_on, principal, payout }): TermDepositPeriod => ({ start_on, end_on, principal, payout }));
  for (const r of [opened, collected]) {
    if (!r) continue;
    const start_on = bankDayFrom(r.start_on);
    if (!stated.some((p) => p.start_on === start_on)) stated.push({ start_on, end_on: bankDayFrom(r.end_on), principal: r.principal, payout: r.payout });
  }
  return stated.sort((a, b) => a.start_on.localeCompare(b.start_on));
}

/** The days the documents state one period ended and the next began, oldest first. */
function statedRenewals(facts: TermDepositFacts): StatedRenewal[] {
  const stated = statedPeriodsOf(facts);
  return stated.flatMap((p, i) => {
    const before = stated[i - 1];
    return before?.end_on === p.start_on ? [{ on: p.start_on, payout: before.payout, principal: p.principal }] : [];
  });
}

/** Holds the certified periods to each other and to the receipts; returns the one the `collected` receipt states. */
function assertPeriodsAgree(number: string, facts: TermDepositFacts): TermDepositPeriod | undefined {
  const { opened, collected, periods = [], certifiedYears } = facts;
  if (periods.length === 0) return undefined;
  for (const [i, p] of periods.entries()) {
    const before = periods[i - 1];
    if (!before) continue;
    if (p.start_on < before.end_on) conflict(number, `its certified periods from ${before.start_on} and ${p.start_on} overlap`);
  }
  /** The certified period a receipt states: the same days, as bank days, and the same amounts. */
  const certified = (event: string, r: TermDepositStatement): TermDepositPeriod | undefined => {
    const [start, end] = [bankDayFrom(r.start_on), bankDayFrom(r.end_on)];
    const p = periods.find((x) => x.start_on === start);
    if (!p) {
      if (certifiedYears?.has(Number(end.slice(0, 4)))) conflict(number, `the certificate lists no period from ${start}, which its ${event} receipt states`);
      return undefined;
    }
    if (p.end_on !== end || p.principal !== r.principal || p.payout !== r.payout) {
      conflict(number, `the certificate states ${p.principal} → ${p.payout} on ${p.end_on}, its ${event} receipt ${r.principal} → ${r.payout} on ${end}`);
    }
    return p;
  };
  if (opened) {
    certified("opening", opened);
    if (periods[0]!.start_on < opened.start_on) conflict(number, `the certificate lists a period from ${periods[0]!.start_on}, before it was placed on ${opened.start_on}`); // convention-ok: not empty, checked above
    if (!opened.renewable && periods.length > 1) conflict(number, `the certificates list ${periods.length} periods, and its receipt says it does not renew`);
  }
  const last = collected && certified("payout", collected);
  const after = collected && periods.find((p) => p.start_on >= bankDayFrom(collected.end_on));
  if (after) conflict(number, `the certificate lists a period from ${after.start_on}, after its payout receipt of ${collected.end_on}`);
  return last;
}

/** One deposit's life as of `today`, from the bank's documents and the checking credit that paid it (see the header). */
export function termDepositSchedule(number: string, facts: TermDepositFacts, today: string): TermDepositSchedule {
  const { opened, collected, credit, periods = [], certifiedYears } = facts;
  const collectedPeriod = assertPeriodsAgree(number, facts);
  const firstPeriod = periods[0];
  const lastPeriod = periods.at(-1);
  const first = opened ?? (firstPeriod && (!collected || firstPeriod.start_on <= bankDayFrom(collected.start_on)) ? firstPeriod : collected);
  if (!first) throw new Error(`term deposit ${number}: no document states it`);
  const renewable = (opened ?? collected)?.renewable;
  const renewals = statedRenewals(facts);
  const tookOut = renewals.some((r) => r.principal < r.payout);
  if (opened && collected && (collected.start_on < opened.start_on || (collected.principal < opened.principal && !tookOut))) {
    conflict(number, `the payout receipt's last period (${collected.start_on}) does not follow the opening one (${opened.start_on})`);
  }
  if (credit && collected && credit.amount !== collected.payout) {
    conflict(number, `the bank paid ${credit.amount} on ${credit.occurred_on}, its payout receipt says ${collected.payout}`);
  }
  if (credit && credit.occurred_on <= first.start_on) {
    conflict(number, `the bank paid it on ${credit.occurred_on}, not after its first day ${first.start_on}`);
  }
  // The latest day a renewal of the last certified period would have ended.
  const renewedBy =
    lastPeriod && addDaysIso(lastPeriod.end_on, dayNumber(lastPeriod.end_on) - dayNumber(lastPeriod.start_on) + RENEWAL_LENGTH_SLACK_DAYS);
  const certifiedLast = lastPeriod && renewedBy && (renewable === false || certifiedYears?.has(Number(renewedBy.slice(0, 4)))) ? lastPeriod : null;
  if (credit && lastPeriod) {
    const { occurred_on: paid, amount } = credit;
    if (lastPeriod.end_on > paid) conflict(number, `the bank paid it on ${paid}, and its certificate lists a period to ${lastPeriod.end_on}`);
    // The period a credit paid is in the certificate of the credit's year: without that one, it may be a later period.
    if ((lastPeriod.end_on === paid || certifiedYears?.has(Number(paid.slice(0, 4)))) && amount !== lastPeriod.payout) {
      conflict(number, `the bank paid ${amount} on ${paid}, its certificate says ${lastPeriod.payout}`);
    }
  }

  const end = credit
    ? { on: credit.occurred_on, amount: credit.amount }
    : collected
      ? { on: collectedPeriod?.end_on ?? collected.end_on, amount: collected.payout }
      : certifiedLast
        ? { on: certifiedLast.end_on, amount: certifiedLast.payout }
        : renewable === false
          ? { on: bankDayFrom(first.end_on), amount: first.payout }
          : null;
  const before = renewals.filter((r) => !end || r.on < end.on);
  let principal = first.principal;
  for (const [what, paid] of [...before.map((r) => [r, r.payout] as const), ...(end ? [[null, end.amount] as const] : [])]) {
    if (paid < principal) conflict(number, `it was paid ${paid}${what ? ` on ${what.on}` : ""}, less than its principal ${principal}`);
    if (what) principal = what.principal;
  }

  const points: Point[] = [
    ...(opened ? [{ on: opened.start_on, value: opened.principal }, { on: opened.end_on, value: opened.payout }] : []),
    ...periods.flatMap((p) => [{ on: p.start_on, value: p.principal }, { on: p.end_on, value: p.payout }]),
    ...(collected ? [{ on: collected.start_on, value: collected.principal }, { on: collected.end_on, value: collected.payout }] : []),
  ];
  // On a shared day (one period's end, the next one's start) the later receipt wins.
  const byDay = new Map(points.filter((p) => !end || p.on < end.on).map((p) => [p.on, p]));
  for (const r of before) {
    if (r.principal === r.payout) continue;
    // A mail states the calendar day, and the money moves on the bank day it falls on.
    for (const day of byDay.keys()) if (day < r.on && bankDayFrom(day) === r.on) byDay.set(day, { on: day, value: r.payout });
    byDay.set(r.on, { on: r.on, value: r.principal, reached: r.payout });
  }
  if (end) byDay.set(end.on, { on: end.on, value: end.amount });
  const closed = end && end.on <= today ? end : null;
  return {
    opened_on: first.start_on,
    principal: first.principal,
    points: [...byDay.values()].sort((a, b) => a.on.localeCompare(b.on)),
    renewals: before,
    closed,
    awaiting_payout: end == null && (lastPeriod ?? first).end_on < today,
  };
}

export const dayNumber = (ymd: string): number => Date.parse(`${ymd}T00:00:00Z`) / 86_400_000;

/** What the deposit is worth at the end of `day`: 0 before it opens and from the day it is paid out. */
export function termDepositValueOn(s: TermDepositSchedule, day: string): number {
  if (day < s.opened_on || (s.closed && day >= s.closed.on)) return 0;
  const next = s.points.findIndex((p) => p.on > day);
  if (next === -1) return s.points.at(-1)!.value; // convention-ok: a schedule always has its opening point
  const a = s.points[next - 1];
  const b = s.points[next];
  if (!a || !b) throw new Error(`term deposit: no stated amount on or before ${day}`);
  return Math.round(a.value + (((b.reached ?? b.value) - a.value) * (dayNumber(day) - dayNumber(a.on))) / (dayNumber(b.on) - dayNumber(a.on)));
}

type ReceiptRow = {
  bank: string;
  deposit_number: string;
  event: "opened" | "collected";
  currency: string;
  principal: number;
  payout: number;
  start_on: string;
  end_on: string;
  renewable: number;
};
const RECEIPT_COLUMNS = `bank, deposit_number, event, currency, ${minorAmountSql("principal_minor", "currency")} AS principal,
  ${minorAmountSql("payout_minor", "currency")} AS payout, start_on, end_on, renewable`;

export const isTermDepositAccount = (accountId: number): boolean => accountKindSlugForAccountId(accountId) === TERM_DEPOSIT_KIND;

/** The account term deposits sit on, whatever import key it was created under; null when there is none. */
function findTermDepositAccount(): number | null {
  const ids = (db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[])
    .map((a) => a.id)
    .filter(isTermDepositAccount);
  if (ids.length > 1) throw new Error(`term deposits: accounts ${ids.join(", ")} are all of kind ${TERM_DEPOSIT_KIND}; one is expected`);
  return ids[0] ?? null;
}

type Part = "principal" | "interest" | "payout";
const PART_NOTE: Readonly<Record<Part, string>> = { principal: "abono", interest: "interes", payout: "retiro" };

type PeriodRow = TermDepositPeriod & { bank: string; deposit_number: string; currency: string };
const PERIOD_COLUMNS = `bank, deposit_number, currency, ${minorAmountSql("principal_minor", "currency")} AS principal,
  ${minorAmountSql("payout_minor", "currency")} AS payout, start_on, end_on`;

type StoredDeposit = { number: string; bank: string } & Omit<TermDepositFacts, "credit">;

/** Everything the bank's documents state of its deposits, by `<bank>|<number>`. */
function storedDeposits(): Map<string, StoredDeposit> {
  const years = new Map<string, Set<number>>();
  for (const c of db.prepare(`SELECT DISTINCT bank, year FROM term_deposit_certificates`).all() as { bank: string; year: number }[]) {
    years.set(c.bank, (years.get(c.bank) ?? new Set()).add(c.year));
  }
  const deposits = new Map<string, { number: string; bank: string; periods: TermDepositPeriod[] } & Omit<StoredDeposit, "periods">>();
  const depositOf = (r: { bank: string; deposit_number: string }) => {
    const key = `${r.bank}|${r.deposit_number}`;
    const d = deposits.get(key) ?? { number: r.deposit_number, bank: r.bank, periods: [], certifiedYears: years.get(r.bank) };
    deposits.set(key, d);
    return d;
  };
  for (const r of db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM term_deposit_receipts ORDER BY id`).all() as ReceiptRow[]) {
    depositOf(r)[r.event] = { principal: r.principal, payout: r.payout, start_on: r.start_on, end_on: r.end_on, renewable: r.renewable === 1 };
  }
  for (const p of db.prepare(`SELECT ${PERIOD_COLUMNS} FROM term_deposit_periods ORDER BY start_on, id`).all() as PeriodRow[]) {
    depositOf(p).periods.push({ principal: p.principal, payout: p.payout, start_on: p.start_on, end_on: p.end_on });
  }
  return deposits;
}

/** Derives the deposit account from every stored document, through `today`; writes only what changed. */
export function settleTermDeposits(today: string): TermDepositSettlement {
  const deposits = storedDeposits();
  if (deposits.size === 0) return { account_id: findTermDepositAccount(), rows_changed: 0, covered: [], awaiting_payout: [], added_before: [], open_differences: [] };
  return movementWrite(() =>
    db.transaction(() => {
      const settled = settleStored(deposits, today);
      settleTermDepositPairs();
      return settled;
    })()
  );
}

/** A deposit the ledger books from the documents. A lead is paid out into the row the account already had. */
export type PlannedDeposit = StoredDeposit & { key: string; schedule: TermDepositSchedule };
/** A row on the deposit account that no document derived. */
export type HandDepositRow = { id: number; on: string; delta: number; interest: boolean };
/** A row a document booked, as it is on the deposit account. `paired`: it is a transfer with a checking account now. */
type OwnedRow = {
  id: number;
  deposit: string;
  part: Part;
  amount: number;
  occurred_on: string;
  flow_kind: string | null;
  paired: { by_hand: boolean; checking_on: string } | null;
  /** The transfers a part of its pesos is now (`termDepositDifferences.ts`); `amount` counts them. */
  differences: { transfer: number; by_hand: boolean; checking_on: string }[];
};

export type TermDepositPlan = {
  owned: Map<string, OwnedRow>;
  others: HandDepositRow[];
  covered: string[];
  booked: PlannedDeposit[];
  leads: PlannedDeposit[];
  /** The renewals stated for other pesos than the deposit had reached, with no checking line of the difference. */
  open_differences: TermDepositSettlement["open_differences"];
  /** Every certified period, and the banks any document names. */
  certified: (TermDepositPeriod & { bank: string })[];
  banks: string[];
};

/** The key of a deposit's row: its part, and the day of the renewal it is of. */
const rowKey = (deposit: string, part: Part, renewedOn = ""): string => `${deposit}|${part}${renewedOn === "" ? "" : `|${renewedOn}`}`;

/** The periods of `d` before the account's own first row for it (see the header), or null when none is missing. */
function leadOf(key: string, d: StoredDeposit, others: readonly HandDepositRow[], taken: Set<number>, today: string): PlannedDeposit | null {
  const periods = d.periods ?? [];
  const last = periods.at(-1);
  const reached = [...periods.map((p) => ({ on: p.start_on, amount: p.principal })), ...(last ? [{ on: last.end_on, amount: last.payout }] : [])];
  for (const at of reached) {
    const same = others.filter((o) => o.on === at.on && !o.interest && o.delta === at.amount);
    if (same.length === 0) continue;
    // The account pays the same amount out that day too: it already has the deposit's earlier life.
    if (others.some((o) => o.on === at.on && o.delta === -at.amount)) return null;
    const before = periods.filter((p) => p.end_on <= at.on);
    if (before.length === 0 && !(d.opened && bankDayFrom(d.opened.start_on) < at.on)) return null;
    const row = same.find((o) => !taken.has(o.id));
    if (!row) conflict(d.number, `another deposit also reached ${at.amount} on ${at.on}, and the account has one row for both`);
    taken.add(row.id);
    const facts: StoredDeposit = { number: d.number, bank: d.bank, opened: d.opened, periods: before };
    // It is paid out for what it had reached: a renewal stated for other pesos that day is the row's.
    const reachedBefore = statedPeriodsOf(facts).find((p) => p.end_on === at.on)?.payout ?? at.amount;
    return { ...facts, key, schedule: termDepositSchedule(d.number, { ...facts, credit: { occurred_on: at.on, amount: reachedBefore } }, today) };
  }
  return null;
}

/**
 * The deposit account's rows, oldest first, with the amount signed for it. A transfer made from a pair is read as
 * the row it was, on that row's own day: the transfer itself has the paying side's. One that is a part of a row is
 * counted in it.
 */
function depositMovements(accountId: number): (Omit<OwnedRow, "deposit" | "part"> & { owned: { key: string; deposit: string; part: Part } | null })[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, m.occurred_on, m.note, m.units_delta, m.flow_kind,
              ${MOVEMENT_AMOUNT_COLUMNS_SQL}, t.bank, t.deposit_number, t.part, t.renewed_on,
              g.automatic, g.out_occurred_on, g.in_occurred_on
       FROM movements m LEFT JOIN movement_mirror_merges g ON g.transfer_movement_id = m.id LEFT JOIN term_deposit_movements t ON t.movement_id = m.id
       WHERE m.account_id = @a OR m.from_account_id = @a OR m.to_account_id = @a ORDER BY m.occurred_on, m.id`
    )
    .all({ a: accountId }) as (MovementTransferRow & {
    id: number;
    occurred_on: string;
    bank: string | null;
    deposit_number: string | null;
    part: Part | null;
    renewed_on: string | null;
    automatic: number | null;
    out_occurred_on: string | null;
    in_occurred_on: string | null;
  })[];
  const partOf = differenceRows();
  const read = rows.map((m) => {
    const [on, checkingOn] = m.to_account_id === accountId ? [m.in_occurred_on, m.out_occurred_on] : [m.out_occurred_on, m.in_occurred_on];
    return {
      id: m.id,
      owned: m.part == null ? null : { key: rowKey(`${m.bank}|${m.deposit_number}`, m.part, m.renewed_on ?? ""), deposit: `${m.bank}|${m.deposit_number}`, part: m.part },
      amount: signedClpDeltaForAccountMovement(m, accountId),
      occurred_on: on ?? m.occurred_on,
      flow_kind: m.flow_kind ?? null,
      paired: checkingOn == null ? null : { by_hand: m.automatic === 0, checking_on: checkingOn },
      differences: [] as OwnedRow["differences"],
    };
  });
  const byId = new Map(read.map((m) => [m.id, m]));
  const parts = new Set<number>();
  for (const [transfer, rowId] of partOf) {
    const [part, row] = [byId.get(transfer), byId.get(rowId)];
    if (!part?.paired || !row) throw new Error(`term deposits: transfer ${transfer} is no part of a row of account ${accountId}`);
    row.amount += part.amount;
    row.differences.push({ transfer, ...part.paired });
    parts.add(transfer);
  }
  return read.filter((m) => !parts.has(m.id)).sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.id - b.id);
}

/** What the checking lines that name deposits say of them (`termDepositLines.ts`). */
function checkingEvidence(deposits: ReadonlyMap<string, StoredDeposit>): {
  credits: Map<string, TermDepositCredit>;
  /** Whether a line that names the deposit moved those pesos into it (negative: out of it) about that day. */
  moneyMoved: (number: string, on: string, pesos: number) => boolean;
} {
  if (deposits.size === 0) return { credits: new Map(), moneyMoved: () => false };
  const reader = termDepositLineReader();
  const paidOut = loadTermDepositReturnCredits().filter((c) => dapReferenceFromDescription(c.description) != null);
  const lineOf = (c: CheckingCredit): DepositLine => ({ ...c, amount: Math.abs(c.amount_clp) });
  const byNumber = new Map([...deposits.values()].map((d) => [d.number, d]));

  const credits = new Map<string, TermDepositCredit>();
  for (const c of paidOut) {
    const number = dapReferenceFromDescription(c.description);
    if (number == null) continue;
    const line = lineOf(c);
    if (reader.renewalsNamed(line).some((r) => isRenewalDifference(line, r))) continue;
    // Less than the capital it had is no payout: money taken out at a renewal nothing states yet. It waits, listed.
    const stated = statedPeriodsOf(byNumber.get(number) ?? {}).filter((p) => p.start_on <= c.occurred_on);
    const running = stated.filter((p) => payoutDaysAllowed(p.end_on, c.occurred_on));
    if (Math.max(0, ...(running.length > 0 ? running : stated.slice(-1)).map((p) => p.principal)) > c.amount_clp) continue;
    if (credits.has(number)) conflict(number, `two checking credits name it (${credits.get(number)!.occurred_on}, ${c.occurred_on})`);
    credits.set(number, { occurred_on: c.occurred_on, amount: c.amount_clp });
  }
  const charges = loadTermDepositCharges();
  return {
    credits,
    moneyMoved: (number, on, pesos) =>
      pesos > 0
        ? charges.some((c) => -c.amount_clp === pesos && reader.names(lineOf(c), number) && openingDaysAllowed(c.occurred_on, on))
        : paidOut.some((c) => c.amount_clp === -pesos && reader.names(lineOf(c), number) && payoutDaysAllowed(on, c.occurred_on)),
  };
}

/** What the account's rows are to be: which documents it books, and which its own rows already hold. */
function planDeposits(deposits: ReadonlyMap<string, StoredDeposit>, accountId: number, today: string): TermDepositPlan {
  const movements = depositMovements(accountId);
  const owned = new Map(movements.flatMap(({ owned: o, ...m }) => (o ? [[o.key, { ...m, deposit: o.deposit, part: o.part }] as const] : [])));
  const others = movements
    .filter((m) => !m.owned)
    .map((m) => ({ id: m.id, on: m.occurred_on, delta: m.amount, interest: m.flow_kind === SAVINGS_EARNINGS_FLOW_KIND }));
  const lastOther = others.at(-1)?.on ?? null;

  const { credits, moneyMoved } = checkingEvidence(deposits);
  const plan: TermDepositPlan = {
    owned,
    others,
    covered: [],
    booked: [],
    leads: [],
    open_differences: [...deposits.values()].flatMap((d) =>
      statedRenewals(d)
        .filter((r) => r.on <= today && r.principal !== r.payout && !moneyMoved(d.number, r.on, r.principal - r.payout))
        .map((r) => ({ deposit_number: d.number, ...r }))
    ),
    certified: [...deposits.values()].flatMap((d) => (d.periods ?? []).map((p) => ({ ...p, bank: d.bank }))),
    banks: [...new Set([...deposits.values()].map((d) => d.bank))],
  };
  const taken = new Set<number>();
  for (const [key, d] of deposits) {
    const s = termDepositSchedule(d.number, { ...d, credit: credits.get(d.number) }, today);
    const lead = leadOf(key, d, others, taken, today);
    if (lead) plan.leads.push(lead);
    else if (lastOther != null && s.opened_on <= lastOther && !owned.has(rowKey(key, "principal"))) plan.covered.push(d.number);
    else plan.booked.push({ ...d, key, schedule: s });
  }
  return plan;
}

/** The deposit account's plan as of `today`, for its readers; null when there is no such account. */
export function termDepositPlan(today: string): TermDepositPlan | null {
  const accountId = findTermDepositAccount();
  return accountId == null ? null : planDeposits(storedDeposits(), accountId, today);
}

/**
 * The day of the checking line that paid `principal` into deposit `number` of `day`, or null: the row's own when the
 * two are a transfer already, else the nearest charge of the desk for those pesos that names no other deposit and that no person linked to one.
 */
function openingChargeDay(number: string, day: string, principal: number, stored: OwnedRow | undefined): string | null {
  if (stored?.amount === principal) {
    const paired = stored.paired ?? stored.differences[0];
    if (paired) return paired.checking_on;
  }
  const lines = termDepositLineReader();
  const linked = new Set(handLinksOfDebits().map((l) => l.debit_movement_id));
  const away = (on: string) => Math.abs(dayNumber(on) - dayNumber(day));
  const near = loadAllCheckingWithdrawals()
    .filter((w) => Math.abs(w.amount_clp) === principal && openingDaysAllowed(w.occurred_on, day) && isMercadoCapitalesCargoDescription(w.description))
    .filter((w) => (lines.openedBy({ ...w, amount: principal }) ?? number) === number && !linked.has(w.id))
    .sort((a, b) => away(a.occurred_on) - away(b.occurred_on));
  if (near[0]) return near[0].occurred_on;
  // A renewal of another deposit under this number: the charge is only what was added to it.
  const added = loadTermDepositCharges().find((c) => {
    const line = { ...c, amount: Math.abs(c.amount_clp) };
    return lines.renewalsNamed(line).some((r) => r.began === number && r.principal === principal && isRenewalDifference(line, r));
  });
  return added?.occurred_on ?? null;
}

/** Takes a row off its checking lines: its id now, all its pesos its own again, and the pairs a person had made. */
function unpair(row: OwnedRow): { id: number; byHand: MirrorPairRef[] } {
  const undo = (transfer: number): MirrorPairRef => {
    const legs = undoMirrorConversion(transfer);
    return { out_movement_id: legs.restored_out_id, in_movement_id: legs.restored_in_id };
  };
  if (row.paired) {
    const pair = undo(row.id);
    return { id: row.amount > 0 ? pair.in_movement_id : pair.out_movement_id, byHand: row.paired.by_hand ? [pair] : [] };
  }
  const pairs = row.differences.map((d) => ({ pair: undo(d.transfer), by_hand: d.by_hand }));
  return { id: row.id, byHand: pairs.filter((p) => p.by_hand).map((p) => p.pair) };
}

/** What is booked of each deposit, by its key: its stretches run from its opening, and each interest or payout closes one. */
function bookedStretches(owned: ReadonlyMap<string, OwnedRow>): Map<string, BookedStretches> {
  const rowsOf = new Map<string, OwnedRow[]>();
  for (const m of owned.values()) (rowsOf.get(m.deposit) ?? rowsOf.set(m.deposit, []).get(m.deposit)!).push(m);
  return new Map(
    [...rowsOf].flatMap(([deposit, rows]): [string, BookedStretches][] => {
      const opening = owned.get(rowKey(deposit, "principal"));
      if (!opening) return [];
      return [[deposit, { from: opening.occurred_on, rows: rows.filter((m) => m.part !== "principal").map((m) => ({ on: m.occurred_on, arrival: movementArrival(m.id) })) }]];
    })
  );
}

type WantedRow = { deposit: string; bank: string; number: string; part: Part; renewedOn: string; on: string; amount: number; flowKind: string | null };

/**
 * A booked row that turns out to be another row of its deposit on the same day (its end was a renewal, its opening one of
 * an earlier life) is that row from now on: the end or the opening elsewhere is the one to write. Returns how many.
 */
function moveToWantedKeys(owned: Map<string, OwnedRow>, wanted: ReadonlyMap<string, WantedRow>): number {
  const setKey = db.prepare(`UPDATE term_deposit_movements SET renewed_on = ? WHERE movement_id = ?`);
  let moved = 0;
  for (const [key, m] of [...owned]) {
    if (wanted.get(key)?.on === m.occurred_on) continue;
    const now = [...wanted].find(([k, w]) => !owned.has(k) && w.deposit === m.deposit && w.part === m.part && w.on === m.occurred_on);
    if (!now) continue;
    setKey.run(now[1].renewedOn, m.id);
    owned.delete(key);
    owned.set(now[0], m);
    moved++;
  }
  return moved;
}

function settleStored(deposits: ReturnType<typeof storedDeposits>, today: string): TermDepositSettlement {
  const accountId =
    findTermDepositAccount() ??
    createImportedAccount({ assetGroupSlug: "cash_eqs__dap", name: "Depósito a plazo", importKey: TERM_DEPOSIT_ACCOUNT_IMPORT_KEY });
  const { owned, others, covered, booked, leads, open_differences } = planDeposits(deposits, accountId, today);

  const wanted = new Map<string, WantedRow>();
  const want = (d: PlannedDeposit, part: Part, on: string, amount: number, flowKind: string | null, renewedOn = "") =>
    wanted.set(rowKey(d.key, part, renewedOn), { deposit: d.key, bank: d.bank, number: d.number, part, renewedOn, on, amount, flowKind });
  const addedBefore: TermDepositSettlement["added_before"] = [];
  const bookEnd = (d: PlannedDeposit) => {
    const { closed, renewals } = d.schedule;
    let { principal } = d.schedule;
    // The interest since the last renewal booked, also over renewals nothing states.
    for (const r of renewals.filter((x) => x.on <= today)) {
      if (r.payout !== principal) want(d, "interest", r.on, r.payout - principal, SAVINGS_EARNINGS_FLOW_KIND, r.on);
      want(d, "payout", r.on, -r.payout, null, r.on);
      want(d, "principal", r.on, r.principal, null, r.on);
      ({ principal } = r);
    }
    if (!closed) return;
    if (closed.amount !== principal) want(d, "interest", closed.on, closed.amount - principal, SAVINGS_EARNINGS_FLOW_KIND);
    want(d, "payout", closed.on, -closed.amount, null);
  };
  for (const d of booked) {
    if (d.schedule.opened_on <= today) want(d, "principal", d.schedule.opened_on, d.schedule.principal, null);
    bookEnd(d);
  }
  for (const d of leads) {
    const { opened_on, principal, closed } = d.schedule;
    if (!closed) throw new Error(`term deposit ${d.number}: the account's own row for it is after ${today}`);
    const paidOn = openingChargeDay(d.number, opened_on, principal, owned.get(rowKey(d.key, "principal")));
    want(d, "principal", opened_on, principal, paidOn == null ? FLOW_KIND_OPENING_BALANCE : null);
    bookEnd(d);
    addedBefore.push({ deposit_number: d.number, from: opened_on, to: closed.on, paid_on: paidOn });
  }

  // Read before a row goes or changes its key.
  const before = bookedStretches(owned);
  const moved = moveToWantedKeys(owned, wanted);
  // A transfer is the checking line too: only the deposit's side of it may go.
  const unwanted = [...owned].filter(([key]) => !wanted.has(key)).map(([, m]) => unpair(m).id);
  let changed = moved + deleteMovements(unwanted);
  const own = db.prepare(`INSERT INTO term_deposit_movements (movement_id, bank, deposit_number, part, renewed_on) VALUES (?, ?, ?, ?, ?)`);
  for (const [key, w] of wanted) {
    const note = `import:dap|${PART_NOTE[w.part]}|doc=${w.number}`;
    const stored = owned.get(key);
    if (stored) {
      if (stored.amount === w.amount && stored.occurred_on === w.on && stored.flow_kind === w.flowKind) continue;
      const { id, byHand } = unpair(stored);
      restateMovementAmount(id, { amount: w.amount, currency: "clp", occurredOn: w.on, note });
      if (stored.flow_kind !== w.flowKind) restateMovementUnits(id, { amount: w.amount, unitsDelta: null, flowKind: w.flowKind, note });
      // The rule judges its own pairs again after this; a person's stays where it still fits.
      for (const pair of byHand) if (resolveMirrorPairRef(listMirrorPairCandidates(), pair)) convertMirrorPairs([pair]);
    } else {
      const id = insertMovement({ accountId, amount: w.amount, currency: "clp", occurredOn: w.on, note, flowKind: w.flowKind, evidence: { kind: "legacy_import", documentKey: null, generatedNote: true } });
      own.run(id, w.bank, w.number, w.part, w.renewedOn);
      movementArrivesAs(id, bookedArrivalOn(before.get(w.deposit), w.on, w.part === "principal"));
    }
    changed++;
  }

  const balances = others.map((o) => ({ on: o.on, delta: o.delta }));
  writeLeadMarks(accountId, leads.map((d) => d.schedule), balances);
  writeMarks(accountId, booked.map((d) => d.schedule), balances, today);
  return {
    account_id: accountId,
    rows_changed: changed,
    covered,
    awaiting_payout: booked.filter((d) => d.schedule.awaiting_payout).map((d) => d.number),
    added_before: addedBefore,
    open_differences,
  };
}

const PUT_MARK = `INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')
     ON CONFLICT (account_id, as_of_date) DO UPDATE SET value = excluded.value, currency = excluded.currency`;

/**
 * The marks of the days before the account's own rows for a deposit: each bank day of the lead, and
 * each day in it already marked. From its last day on the account's marks stand.
 */
function writeLeadMarks(accountId: number, leads: readonly TermDepositSchedule[], others: readonly { on: string; delta: number }[]): void {
  const put = db.prepare(PUT_MARK);
  const markOn = db.prepare(`SELECT value, currency FROM valuations WHERE account_id = ? AND as_of_date = ?`);
  const days = new Set<string>();
  for (const s of leads) for (let day = s.opened_on; s.closed && day < s.closed.on; day = addDaysIso(day, 1)) days.add(day);
  for (const day of days) {
    const mark = markOn.get(accountId, day) as { value: number; currency: string } | undefined;
    if (!mark && !isChileBusinessDay(day)) continue;
    const value = leads.reduce((sum, s) => sum + termDepositValueOn(s, day), 0) + others.reduce((sum, o) => (o.on <= day ? sum + o.delta : sum), 0);
    if (mark && mark.value === value && isHomeCurrency(mark.currency)) continue;
    put.run(accountId, day, value);
  }
}

/** The account's marks from the first booked deposit's day: each bank day with a deposit open, and each day one opens or ends. */
function writeMarks(accountId: number, booked: readonly TermDepositSchedule[], others: readonly { on: string; delta: number }[], today: string): void {
  const from = booked.map((s) => s.opened_on).sort()[0];
  if (from === undefined) return;
  const events = new Set(booked.flatMap((s) => [s.opened_on, ...(s.closed ? [s.closed.on] : [])]));
  const stored = new Map(
    (
      db.prepare(`SELECT as_of_date, value, currency FROM valuations WHERE account_id = ? AND as_of_date BETWEEN ? AND ?`).all(accountId, from, today) as {
        as_of_date: string;
        value: number;
        currency: string;
      }[]
    ).map((v) => [v.as_of_date, v])
  );
  const put = db.prepare(PUT_MARK);
  for (let day = from; day <= today; day = addDaysIso(day, 1)) {
    const open = booked.some((s) => s.opened_on <= day && !(s.closed && s.closed.on <= day));
    if (!events.has(day) && !(open && isChileBusinessDay(day))) continue;
    const value = booked.reduce((sum, s) => sum + termDepositValueOn(s, day), 0) + others.reduce((sum, o) => (o.on <= day ? sum + o.delta : sum), 0);
    const mark = stored.get(day);
    stored.delete(day);
    if (mark && mark.value === value && isHomeCurrency(mark.currency)) continue;
    put.run(accountId, day, value);
  }
  const drop = db.prepare(`DELETE FROM valuations WHERE account_id = ? AND as_of_date = ?`);
  for (const day of stored.keys()) drop.run(accountId, day);
}

function requirePesoDeposit(currency: string, kind: string): void {
  requireLoadedCurrency(currency, kind);
  if (!isHomeCurrency(currency)) throw new IngestRefusal("unsupported_currency", `${kind}: a deposit in ${currency.toUpperCase()} is not handled yet`);
}

/** `term_deposit.receipt` v1: stores the receipt, then settles the account. */
export function applyTermDepositReceipt(payload: TermDepositReceiptPayload, messageId: string, today: string): TermDepositSettlement {
  requirePesoDeposit(payload.currency, "term_deposit.receipt");
  const fields = (r: Omit<ReceiptRow, "renewable" | "bank" | "deposit_number" | "event"> & { renewable: number | boolean }) => ({
    currency: r.currency,
    principal: r.principal,
    payout: r.payout,
    start_on: r.start_on,
    end_on: r.end_on,
    renewable: Number(r.renewable),
  });
  storeOnce<TermDepositReceiptPayload>([payload], {
    table: "term_deposit_receipts",
    key: (p) => `${p.bank}|${p.deposit_number}|${p.event}`,
    load: (p) => {
      const row = db
        .prepare(`SELECT ${RECEIPT_COLUMNS} FROM term_deposit_receipts WHERE bank = ? AND deposit_number = ? AND event = ?`)
        .get(p.bank, p.deposit_number, p.event) as ReceiptRow | undefined;
      return row ? fields(row) : undefined;
    },
    row: fields,
    insert: (p) => {
      db.prepare(
        `INSERT INTO term_deposit_receipts (bank, deposit_number, event, currency, principal_minor, payout_minor, start_on, end_on, renewable, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(p.bank, p.deposit_number, p.event, p.currency, toMinorIn(p.principal, p.currency), toMinorIn(p.payout, p.currency), p.start_on, p.end_on, Number(p.renewable), messageId);
    },
  });
  return settleTermDeposits(today);
}

/** `term_deposit.certificate` v2: stores the year's periods and totals, then settles the account. */
export function applyTermDepositCertificate(payload: TermDepositCertificatePayload, today: string): Omit<TermDepositCertificateApplied, "interest_check"> {
  const { bank, year, certificate_number, periods, totals, other_rows } = payload;
  for (const { currency } of [...periods, totals]) requirePesoDeposit(currency, "term_deposit.certificate");
  type Period = (typeof periods)[number];
  type StoredPeriod = PeriodRow & { id: number; real_interest: number | null; origin: string | null };
  const fields = (p: Period | StoredPeriod) => ({
    currency: p.currency,
    principal: p.principal,
    payout: p.payout,
    end_on: p.end_on,
    real_interest: p.real_interest,
    origin: p.origin,
  });
  const storedPeriod = (p: Period) =>
    db
      .prepare(
        `SELECT id, ${PERIOD_COLUMNS}, ${minorAmountSql("real_interest_minor", "currency")} AS real_interest, origin
         FROM term_deposit_periods WHERE bank = ? AND deposit_number = ? AND start_on = ?`
      )
      .get(bank, p.deposit_number, p.start_on) as StoredPeriod | undefined;
  storeOnce<Period>(periods, {
    table: "term_deposit_periods",
    key: (p) => `${bank}|${p.deposit_number}|${p.start_on}`,
    load: (p) => {
      const row = storedPeriod(p);
      return row ? { id: row.id, ...fields(row) } : undefined;
    },
    row: fields,
    insert: (p) => {
      db.prepare(
        `INSERT INTO term_deposit_periods (bank, deposit_number, start_on, end_on, currency, principal_minor, payout_minor, real_interest_minor, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(bank, p.deposit_number, p.start_on, p.end_on, p.currency, toMinorIn(p.principal, p.currency), toMinorIn(p.payout, p.currency), toMinorIn(p.real_interest, p.currency), p.origin);
    },
    fill: (stored, p) => {
      if (stored.real_interest != null) return [];
      db.prepare(`UPDATE term_deposit_periods SET real_interest_minor = ?, origin = ? WHERE id = ?`).run(toMinorIn(p.real_interest, p.currency), p.origin, stored.id);
      return ["real_interest", "origin"];
    },
  });
  // A rectified certificate that leaves a period out would otherwise keep the old one's row.
  const listed = new Set(periods.map((p) => `${p.deposit_number}|${p.start_on}`));
  const dropped = (
    db.prepare(`SELECT deposit_number, start_on FROM term_deposit_periods WHERE bank = ? AND substr(end_on, 1, 4) = ?`).all(bank, String(year)) as {
      deposit_number: string;
      start_on: string;
    }[]
  ).find((p) => !listed.has(`${p.deposit_number}|${p.start_on}`));
  if (dropped) conflict(dropped.deposit_number, `another certificate of ${year} lists its period from ${dropped.start_on}, and this one does not`);
  storeCertificateTotals({ bank, year, certificate_number, totals, other_rows });

  const settled = settleTermDeposits(today);
  // Its line may still come, and proves the pesos: until it is late for good, the certificate waits for it.
  const states = (o: { deposit_number: string; on: string }) => periods.some((p) => p.deposit_number === o.deposit_number && (p.start_on === o.on || p.end_on === o.on));
  const unproven = settled.open_differences.find((o) => states(o) && documentLateIsRecent("checking_cartola", o.on.slice(0, 7), today));
  if (unproven) conflict(unproven.deposit_number, `it renewed on ${unproven.on} for ${unproven.principal}, not for the ${unproven.payout} it had reached, and no checking line of the difference is on file yet`);
  const receipts = (db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM term_deposit_receipts WHERE bank = ?`).all(bank) as ReceiptRow[]);
  const mailed = new Set(receipts.map((r) => r.deposit_number));
  const certified = [...new Set(periods.map((p) => p.deposit_number))];
  return {
    ...settled,
    confirmed: certified.filter((n) => mailed.has(n)),
    only_in_certificate: certified.filter((n) => !mailed.has(n)),
    only_in_receipts: [...new Set(receipts.filter((r) => bankDayFrom(r.end_on).startsWith(`${year}-`)).map((r) => r.deposit_number))].filter((n) => !certified.includes(n)),
  };
}

/** A certificate's own totals; one stored before migration 511 has none, and takes them now. */
function storeCertificateTotals(c: Pick<TermDepositCertificatePayload, "bank" | "year" | "certificate_number" | "totals" | "other_rows">): void {
  const { currency } = c.totals;
  const row = {
    currency,
    real_positive_minor: toMinorIn(c.totals.real_positive, currency),
    real_negative_minor: toMinorIn(c.totals.real_negative, currency),
    adjusted_positive_minor: toMinorIn(c.totals.adjusted_positive, currency),
    adjusted_negative_minor: toMinorIn(c.totals.adjusted_negative, currency),
    other_rows: c.other_rows,
  };
  const id = [c.bank, c.year, c.certificate_number] as const;
  const columns = Object.keys(row);
  storeOnce([row], {
    table: "term_deposit_certificates",
    key: () => id.join("|"),
    load: () => db.prepare(`SELECT ${columns.join(", ")} FROM term_deposit_certificates WHERE bank = ? AND year = ? AND certificate_number = ?`).get(...id) as Record<string, unknown> | undefined,
    row: (r) => r,
    insert: (r) => {
      db.prepare(`INSERT INTO term_deposit_certificates (bank, year, certificate_number, ${columns.join(", ")}) VALUES (?, ?, ?, ${columns.map(() => "?").join(", ")})`).run(...id, ...Object.values(r));
    },
    fill: (stored, r) => {
      if (stored.currency != null) return [];
      db.prepare(`UPDATE term_deposit_certificates SET ${columns.map((x) => `${x} = ?`).join(", ")} WHERE bank = ? AND year = ? AND certificate_number = ?`).run(...Object.values(r), ...id);
      return columns;
    },
  });
}

/**
 * History a cartola account's bank documents do not hold: the calendar months with no cartola
 * between two cartolas on file. Missing history is expected (a new installation has the statements
 * its mail kept), so the cartolas after a hole are imported and the hole is recorded here.
 *
 * **What is known at a gap is exact, and nothing else is written.** The cartola before prints its
 * closing balance and the one after its opening balance, so the gap's net is known and its
 * movements are not. A gap is a `bank_history_gaps` row: its days (`from_day`, the day after the
 * earlier cartola closes, through `to_day`, the day whose closing balance opens the later one), the
 * two printed balances and the document that showed it.
 *
 * **The ledger stays a sum of its rows.** Every balance reader adds movements (the shown balance,
 * the cartola checks, the daily series, the statement walk, deposits), so the gap carries one
 * balancing entry: a single-leg movement of kind {@link FLOW_KIND_HISTORY_GAP} dated `to_day`, worth
 * the net less what the movements on file inside the gap explain. The balance is flat at the
 * printed closing through the gap and steps to the printed opening on its last day. The entry is
 * no bank row (its evidence kind is `manual`): expenses, income and transfer pairing never read it,
 * and the statement, the flows tables and «Últimos movimientos» show or leave it out by its kind.
 * An adjustment kept outside `movements` would need every one of those readers to add it, and one
 * that forgot would show another balance.
 *
 * **A movement written from mail inside an open gap is part of its net** (a card payment from its
 * receipt, a Fintual withdrawal, a transfer notice): the bank's balances on both sides already hold
 * it. It is recorded as the gap's (`bank_history_gap_movements`), counts in the sums held to a bank
 * document (`bankListedSql`) and comes off the entry, so it is never counted twice.
 *
 * **Gaps are derived, never edited** ({@link settleBankHistoryGaps}): the cartola months on file
 * decide them, whatever order the documents arrived in. A missing cartola that arrives closes the
 * gap (`closed_at`, the entry deleted) or leaves a smaller one on either side, inside the cartola's
 * own transaction; its ledger guard then holds the result to the printed balances.
 *
 * **Only days no bank document answers for are missing.** A month with no cartola whose every day the
 * account's daily listings answer for (`bankDocumentsCover`) is known history: no gap opens there, so
 * a row the listing import missed or wrote twice still refuses the next cartola (`ledger_opening`)
 * instead of vanishing into an entry. A gap already open stays one, whatever a later listing reaches.
 *
 * What stays an error: a balance that does not follow between two cartolas of consecutive months
 * (drift, `ledger_opening`), a cartola whose rows do not add up to its printed balances, a second
 * document that states a month differently.
 */
import type { Database } from "better-sqlite3";
import { addCalendarMonths } from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { mailUnconfirmedSql, bankListedSql } from "./bankListedMovements.js";
import { isCartolaDesdeBoundaryPhantomMonth } from "./calendarMonth.js";
import { cartolaClosingDay, cartolaOpeningDay } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { movementNotAnchorSql } from "./flows/flowEvidence.js";
import { minorAmountSql } from "./moneySql.js";
import { MOVEMENT_AMOUNT_COLUMNS_SQL } from "./movementAmounts.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL } from "./movementBankPostings.js";
import { signedClpDeltaForAccountMovement, type MovementClpDeltaRow } from "./movementTransfer.js";
import { FLOW_KIND_HISTORY_GAP } from "./movementFlowType.js";
import { deleteMovements, insertMovement, restateMovementAmount } from "./movementWrites.js";
import { GENERATED_EVIDENCE } from "./flows/movementEvidence.js";


/** SQL condition on movement `alias`: it is money that moved, not a gap's balancing entry. */
export function movementNotHistoryGapSql(alias: string): string {
  return `COALESCE(${alias}.flow_kind, '') <> '${FLOW_KIND_HISTORY_GAP}'`;
}

export type BankHistoryGap = {
  id: number;
  account_id: number;
  from_day: string;
  to_day: string;
  first_missing_month: string;
  last_missing_month: string;
  currency: string;
  /** The printed closing balance of the cartola before the gap. */
  balance_before: number;
  /** The printed opening balance of the cartola after it. */
  balance_after: number;
  /** `balance_after − balance_before`. */
  net: number;
  /** The balancing entry: the part of `net` no movement on file explains (0 with no entry). */
  unexplained: number;
  movement_id: number | null;
  detected_by: string;
  detected_at: string;
  closed_by: string | null;
  closed_at: string | null;
};

const GAP_COLUMNS_SQL = `g.id, g.account_id, g.from_day, g.to_day, g.first_missing_month, g.last_missing_month, g.currency,
  ${minorAmountSql("g.balance_before_minor", "g.currency")} AS balance_before,
  ${minorAmountSql("g.balance_after_minor", "g.currency")} AS balance_after,
  ${minorAmountSql("g.balance_after_minor - g.balance_before_minor", "g.currency")} AS net,
  COALESCE((SELECT ${minorAmountSql("m.amount_minor", "m.currency")} FROM movements m WHERE m.id = g.movement_id), 0) AS unexplained,
  g.movement_id, g.detected_by, g.detected_at, g.closed_by, g.closed_at`;

/** The account's gaps still open, oldest first. */
export function openBankHistoryGaps(accountId: number, dbHandle: Database = db): BankHistoryGap[] {
  return dbHandle
    .prepare(`SELECT ${GAP_COLUMNS_SQL} FROM bank_history_gaps g WHERE g.account_id = ? AND g.closed_at IS NULL ORDER BY g.from_day`)
    .all(accountId) as BankHistoryGap[];
}

/** The open gap of the account that holds `day`, or null. */
export function openBankHistoryGapOn(accountId: number, day: string, dbHandle: Database = db): BankHistoryGap | null {
  return (
    (dbHandle
      .prepare(
        `SELECT ${GAP_COLUMNS_SQL} FROM bank_history_gaps g
         WHERE g.account_id = ? AND g.closed_at IS NULL AND g.from_day <= ? AND g.to_day >= ?`
      )
      .get(accountId, day, day) as BankHistoryGap | undefined) ?? null
  );
}

type CartolaMonthOnFile = {
  period_month: string;
  period_from: string | null;
  period_to: string | null;
  movement_count: number;
  saldo_inicial_clp: number | null;
  saldo_final_clp: number | null;
};

type WantedGap = {
  from_day: string;
  to_day: string;
  first_missing_month: string;
  last_missing_month: string;
  balance_before: number;
  balance_after: number;
};

/** The account's cartola months on file, oldest first (a DESDE-boundary phantom month is no month). */
function cartolaMonthsOnFile(accountId: number, dbHandle: Database): CartolaMonthOnFile[] {
  return (
    dbHandle
      .prepare(
        `SELECT period_month, period_from, period_to, movement_count, saldo_inicial_clp, saldo_final_clp
         FROM checking_cartola_imports WHERE account_id = ? ORDER BY period_month`
      )
      .all(accountId) as CartolaMonthOnFile[]
  ).filter((m) => !isCartolaDesdeBoundaryPhantomMonth({ ...m, movement_count: Number(m.movement_count) || 0 }));
}

/**
 * Whether a calendar month with no cartola lies between the nearest cartola month on file before
 * `periodMonth` and it: the cartola then opens after a gap, and its opening balance is held to the
 * ledger only once the gap is settled.
 */
export function cartolaFollowsMissingMonth(accountId: number, periodMonth: string, dbHandle: Database = db): boolean {
  const before = cartolaMonthsOnFile(accountId, dbHandle).filter((m) => m.period_month < periodMonth);
  const previous = before[before.length - 1];
  return previous != null && addCalendarMonths(previous.period_month, 1) < periodMonth;
}

/** The gaps the cartola months on file state: two neighbours with a month between them and both balances printed. */
function wantedGaps(months: readonly CartolaMonthOnFile[]): WantedGap[] {
  const out: WantedGap[] = [];
  for (let i = 1; i < months.length; i++) {
    const before = months[i - 1]!;
    const after = months[i]!;
    const firstMissing = addCalendarMonths(before.period_month, 1);
    if (firstMissing >= after.period_month) continue;
    // A balance the documents do not print leaves nothing exact to record: the ledger guard decides.
    if (before.saldo_final_clp == null || after.saldo_inicial_clp == null) continue;
    const fromDay = addDaysIso(cartolaClosingDay(before), 1);
    const toDay = cartolaOpeningDay(after);
    if (toDay < fromDay) throw new Error(`history gap between ${before.period_month} and ${after.period_month}: it would end (${toDay}) before it starts (${fromDay})`);
    out.push({
      from_day: fromDay,
      to_day: toDay,
      first_missing_month: firstMissing,
      last_missing_month: addCalendarMonths(after.period_month, -1),
      balance_before: Math.round(before.saldo_final_clp),
      balance_after: Math.round(after.saldo_inicial_clp),
    });
  }
  return out;
}

const ACCOUNT_SIDE_SQL = `(m.account_id = ? OR m.from_account_id = ? OR m.to_account_id = ?)`;

/** Records the movements written from mail inside the gap as its own; returns whether the set changed. */
function settleGapMovements(accountId: number, gapId: number, gap: WantedGap, dbHandle: Database): boolean {
  const wanted = (
    dbHandle
      .prepare(
        `SELECT m.id FROM movements m
         WHERE ${ACCOUNT_SIDE_SQL} AND m.occurred_on >= ? AND m.occurred_on <= ? AND (${mailUnconfirmedSql("m")}) ORDER BY m.id`
      )
      .all(accountId, accountId, accountId, gap.from_day, gap.to_day) as { id: number }[]
  ).map((r) => r.id);
  const onFile = (
    dbHandle.prepare(`SELECT movement_id AS id FROM bank_history_gap_movements WHERE gap_id = ? ORDER BY movement_id`).all(gapId) as { id: number }[]
  ).map((r) => r.id);
  if (wanted.length === onFile.length && wanted.every((id, i) => id === onFile[i])) return false;
  dbHandle.prepare(`DELETE FROM bank_history_gap_movements WHERE gap_id = ?`).run(gapId);
  const insert = dbHandle.prepare(`INSERT INTO bank_history_gap_movements (movement_id, gap_id) VALUES (?, ?)`);
  for (const id of wanted) insert.run(id, gapId);
  return true;
}

/** What the movements on file inside the gap move the account by, as the bank dates them (the gap's own entry aside). */
function explainedInsideGap(accountId: number, gap: WantedGap, dbHandle: Database): number {
  const rows = dbHandle
    .prepare(
      `SELECT m.account_id, m.from_account_id, m.to_account_id, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, m.flow_kind
       FROM movements m ${BANK_POSTING_JOIN_SQL}
       WHERE ${ACCOUNT_SIDE_SQL} AND ${BANK_POSTED_ON_SQL} >= ? AND ${BANK_POSTED_ON_SQL} <= ?
         AND ${bankListedSql("m")} AND ${movementNotAnchorSql("m")} AND ${movementNotHistoryGapSql("m")}`
    )
    .all(accountId, accountId, accountId, accountId, gap.from_day, gap.to_day) as MovementClpDeltaRow[];
  let total = 0;
  for (const r of rows) total += signedClpDeltaForAccountMovement(r, accountId);
  return Math.round(total);
}

function gapNote(gap: WantedGap): string {
  return `Missing history ${gap.from_day} to ${gap.to_day}: no statement on file for ${gap.first_missing_month}${
    gap.last_missing_month === gap.first_missing_month ? "" : ` to ${gap.last_missing_month}`
  }`;
}

type SettledHistoryGaps = { opened: number; closed: number; changed: number };

/**
 * Makes the account's open gaps the ones its cartola months on file state (see the module doc),
 * each with its mail-written movements and its balancing entry. A gap on file that still holds a
 * stated gap is that gap, restated in place; one that holds none is closed. Writes nothing when the
 * gaps on file already are the stated ones. `document`: the document whose import asks (recorded on
 * a gap it opens or closes). The caller's transaction holds the result to the printed balances.
 */
export function settleBankHistoryGaps(accountId: number, document: string, dbHandle: Database = db): SettledHistoryGaps {
  const stated = wantedGaps(cartolaMonthsOnFile(accountId, dbHandle));
  const onFile = openBankHistoryGaps(accountId, dbHandle);
  if (stated.length === 0 && onFile.length === 0) return { opened: 0, closed: 0, changed: 0 };

  const taken = new Set<number>();
  const pairs: { gap: WantedGap; held: BankHistoryGap | null }[] = [];
  for (const gap of stated) {
    const holding = onFile.find((g) => g.from_day <= gap.from_day && g.to_day >= gap.to_day) ?? null;
    // Days the daily listings answer for are no missing history: the ledger guard holds them to the printed balances.
    if (holding == null && bankDocumentsCover(accountId, gap.from_day, gap.to_day, dbHandle)) continue;
    const held = holding != null && !taken.has(holding.id) ? holding : null;
    if (held) taken.add(held.id);
    pairs.push({ gap, held });
  }
  const out: SettledHistoryGaps = { opened: 0, closed: 0, changed: 0 };

  // Closed first: a gap opened below may start on the day one of these did.
  for (const g of onFile.filter((x) => !taken.has(x.id))) {
    dbHandle.prepare(`DELETE FROM bank_history_gap_movements WHERE gap_id = ?`).run(g.id);
    if (g.movement_id != null) deleteMovements([g.movement_id], dbHandle);
    dbHandle
      .prepare(`UPDATE bank_history_gaps SET closed_at = datetime('now'), closed_by = ?, movement_id = NULL WHERE id = ?`)
      .run(document, g.id);
    out.closed += 1;
  }

  for (const { gap, held } of pairs) {
    let changed = false;
    let gapId: number;
    let movementId = held?.movement_id ?? null;
    if (held == null) {
      gapId = Number(
        dbHandle
          .prepare(
            `INSERT INTO bank_history_gaps (account_id, from_day, to_day, first_missing_month, last_missing_month,
               balance_before_minor, balance_after_minor, currency, detected_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            accountId, gap.from_day, gap.to_day, gap.first_missing_month, gap.last_missing_month,
            toMinorIn(gap.balance_before, HOME_CURRENCY), toMinorIn(gap.balance_after, HOME_CURRENCY), HOME_CURRENCY, document
          ).lastInsertRowid
      );
      out.opened += 1;
    } else {
      gapId = held.id;
      const same =
        held.from_day === gap.from_day && held.to_day === gap.to_day &&
        held.first_missing_month === gap.first_missing_month && held.last_missing_month === gap.last_missing_month &&
        held.balance_before === gap.balance_before && held.balance_after === gap.balance_after;
      if (!same) {
        dbHandle
          .prepare(
            `UPDATE bank_history_gaps SET from_day = ?, to_day = ?, first_missing_month = ?, last_missing_month = ?,
               balance_before_minor = ?, balance_after_minor = ? WHERE id = ?`
          )
          .run(
            gap.from_day, gap.to_day, gap.first_missing_month, gap.last_missing_month,
            toMinorIn(gap.balance_before, HOME_CURRENCY), toMinorIn(gap.balance_after, HOME_CURRENCY), gapId
          );
        changed = true;
      }
    }
    if (settleGapMovements(accountId, gapId, gap, dbHandle)) changed = true;

    const unexplained = gap.balance_after - gap.balance_before - explainedInsideGap(accountId, gap, dbHandle);
    const entry =
      movementId == null
        ? null
        : ((dbHandle.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount, occurred_on, note FROM movements WHERE id = ?`).get(movementId) as
            | { amount: number; occurred_on: string; note: string | null }
            | undefined) ?? null);
    const note = gapNote(gap);
    if (unexplained === 0) {
      if (entry != null) {
        deleteMovements([movementId!], dbHandle);
        dbHandle.prepare(`UPDATE bank_history_gaps SET movement_id = NULL WHERE id = ?`).run(gapId);
        changed = true;
      }
    } else if (entry == null) {
      movementId = insertMovement(
        { accountId, amount: unexplained, currency: HOME_CURRENCY, occurredOn: gap.to_day, note, flowKind: FLOW_KIND_HISTORY_GAP, evidence: GENERATED_EVIDENCE },
        dbHandle
      );
      dbHandle.prepare(`UPDATE bank_history_gaps SET movement_id = ? WHERE id = ?`).run(movementId, gapId);
      changed = true;
    } else if (entry.amount !== unexplained || entry.occurred_on !== gap.to_day || entry.note !== note) {
      restateMovementAmount(movementId!, { amount: unexplained, currency: HOME_CURRENCY, occurredOn: gap.to_day, note }, dbHandle);
      changed = true;
    }
    if (changed && held != null) out.changed += 1;
  }
  return out;
}

/**
 * {@link settleBankHistoryGaps} for a writer that is no cartola import (a daily listing, a mail that
 * writes a movement), inside its own transaction: a movement it wrote, confirmed or moved in an open
 * gap changes what explains the gap's net. Unsettled, the shown balance counts it twice, and a row the
 * bank listed refuses the next cartola as `ledger_drift`. It opens no gap: only a cartola shows one.
 */
export function resettleOpenBankHistoryGaps(accountIds: Iterable<number>, document: string, dbHandle: Database = db): void {
  for (const id of new Set(accountIds)) {
    if (openBankHistoryGaps(id, dbHandle).length > 0) settleBankHistoryGaps(id, document, dbHandle);
  }
}

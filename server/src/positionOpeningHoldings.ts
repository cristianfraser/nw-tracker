/**
 * A position whose history starts before its first document. A broker's mails begin where the
 * mailbox begins, so a position can be older than every document on file: bought before the
 * oldest mail, in a mail no template reads, or transferred in. The documents that are on file then
 * prove it: a dividend or a sale dated before the first purchase, or a sale of more shares than
 * the purchases on file add up to.
 *
 * **Money is booked; the missing shares are recorded as missing.** A dividend's cash and a sale's
 * proceeds are facts their documents state, so they are movements like any other. What no document
 * states (how many shares were held before, when they were bought and for how much) is a
 * `position_opening_holdings` row, never a guess: its evidence (`position_opening_evidence`), the
 * day the documents know the position from, and the shares that are exactly implied, a sale of N
 * with K on file proves N − K more.
 *
 * **Units never go negative.** The shares a row carries are one movement on the position, kind
 * `opening_units` ({@link FLOW_KIND_OPENING_UNITS}): units only, so every unit reader adds it like
 * a split's row and the ledger stays a sum of its rows. Its size comes from the best source there
 * is (`basis`): a person's entry (`manual`), else what the broker's signed-in read states less the
 * shares on file (`broker_read`), else the shortfall of the sales (`implied`, a lower bound, on the
 * day of the first sale that proves it). Its cost is unknown unless a person stated the purchase
 * day and what was paid: the tax lots carry it as an acquisition of unknown cost
 * (`equityTaxLotEvents.ts`), and a sale that consumes it has no computable gain.
 *
 * **Everything is derived** ({@link settlePositionOpening}): the position's movements, the
 * person's entry and the broker's stated shares decide the row, the entry and the evidence,
 * whatever order the documents arrived in and however often it runs. A purchase document that
 * arrives later lowers the shortfall or removes the evidence, and the row shrinks or is deleted
 * with its entry in the same transaction: the ledger is then the one of an install that always had
 * the document. A person's entry that
 * states a purchase day is replaced by a purchase document of the same shares on the same day;
 * one without a day is never matched by guess and stays until the person removes it.
 *
 * **Shares are counted in the terms of their day.** The entry carries the shares as they were on
 * its day, and the position's `stock_split` row multiplies them like any other
 * (`stockSplitRows.ts`). So a broker's read, or a sale after a split, is divided back by the
 * recorded ratios to size it. The replay here takes the ratios from `equity_splits`, never the
 * stored split row: that row's size includes the entry, and each would follow the other for ever. A
 * person's count with no purchase day, beside a split that had happened by the day they typed it, is
 * of either side: it is refused, and one already on file (the split was recorded later, or an older
 * document moved the entry's day before it) sizes nothing until they state the purchase day.
 */
import { equityTickerForAccount } from "./accountEquityTicker.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { equityQuoteCurrency } from "./equityQuote.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { toMinorIn } from "./displayUnits.js";
import { minorAmountSql } from "./moneySql.js";
import { FLOW_KIND_OPENING_UNITS } from "./movementFlowType.js";
import { isMovementTransferRow, unitsDeltaForAccountMovement, type MovementUnitsDeltaRow } from "./movementTransfer.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "./shareUnitsFlowKinds.js";
import { unitsText } from "./unitsText.js";
import { recordedSplitsOfAccount, splitFactorBetween, type RecordedSplit } from "./stockSplitRows.js";

/** Shares within this are none: the float noise of a broker's 9-decimal counts summed. */
const UNITS_EPS = 1e-8;
const round9 = (n: number): number => Math.round(n * 1e9) / 1e9;
/** A count divided by a split's ratio keeps more decimals: multiplied back, 9 would leave a shortfall past the lots' tolerance. */
const round12 = (n: number): number => Math.round(n * 1e12) / 1e12;

export type PositionOpeningBasis = "none" | "implied" | "broker_read" | "manual";
export type PositionOpeningEvidenceKind = "dividend_before_first_purchase" | "sale_before_first_purchase" | "sale_exceeds_units";

export type PositionOpeningHolding = {
  id: number;
  account_id: number;
  cash_account_id: number | null;
  known_from_day: string | null;
  basis: PositionOpeningBasis;
  units: number;
  movement_id: number | null;
  manual_units: number | null;
  manual_acquired_on: string | null;
  manual_cost: number | null;
  manual_cost_currency: string | null;
  /** The day the person typed it; null for an entry older than the column. */
  manual_stated_on: string | null;
  broker_units: number | null;
  broker_read_day: string | null;
  closed_by: "broker_read" | "manual" | null;
  closed_at: string | null;
};

const HOLDING_COLUMNS_SQL = `h.id, h.account_id, h.cash_account_id, h.known_from_day, h.basis, h.units, h.movement_id,
  h.manual_units, h.manual_acquired_on, ${minorAmountSql("h.manual_cost_minor", "h.manual_cost_currency")} AS manual_cost, h.manual_cost_currency, h.manual_stated_on,
  h.broker_units, h.broker_read_day, h.closed_by, h.closed_at`;

/** The position's opening-holding row, open or closed; null when its documents show no earlier shares. */
export function positionOpeningHolding(accountId: number): PositionOpeningHolding | null {
  return (
    (db.prepare(`SELECT ${HOLDING_COLUMNS_SQL} FROM position_opening_holdings h WHERE h.account_id = ?`).get(accountId) as
      | PositionOpeningHolding
      | undefined) ?? null
  );
}

/** Every position whose opening holding is still unknown or only bounded, by account. */
export function openPositionOpeningHoldings(): PositionOpeningHolding[] {
  return db
    .prepare(`SELECT ${HOLDING_COLUMNS_SQL} FROM position_opening_holdings h WHERE h.closed_at IS NULL ORDER BY h.account_id`)
    .all() as PositionOpeningHolding[];
}

export type PositionOpeningEvidence = { movement_id: number; kind: PositionOpeningEvidenceKind; day: string; implied_units: number | null };

export function positionOpeningEvidence(holdingId: number): PositionOpeningEvidence[] {
  return db
    .prepare(`SELECT movement_id, kind, day, implied_units FROM position_opening_evidence WHERE holding_id = ? ORDER BY day, movement_id`)
    .all(holdingId) as PositionOpeningEvidence[];
}

/**
 * The cash account an opening entry counts as held against (`equityBrokerHoldings.ts` groups a
 * position's shares by the cash leg of each trade, and the entry has none); null for any other
 * movement, or an entry whose position trades at no single broker.
 */
export function openingEntryCashAccountId(movementId: number): number | null {
  const row = db.prepare(`SELECT cash_account_id FROM position_opening_holdings WHERE movement_id = ?`).get(movementId) as
    | { cash_account_id: number | null }
    | undefined;
  return row?.cash_account_id ?? null;
}

/** Positions with an opening-holding row held against `cashAccountId`: at that broker whatever their trades say. */
export function positionsWithOpeningAtCash(cashAccountId: number): number[] {
  return (
    db.prepare(`SELECT account_id FROM position_opening_holdings WHERE cash_account_id = ? ORDER BY account_id`).all(cashAccountId) as {
      account_id: number;
    }[]
  ).map((r) => r.account_id);
}

/** Whether the shares of the position's opening entry have a purchase day and a cost a tax lot can use. */
export function openingEntryCostKnown(movementId: number): boolean {
  const row = db
    .prepare(`SELECT basis, manual_acquired_on, manual_cost_minor FROM position_opening_holdings WHERE movement_id = ?`)
    .get(movementId) as { basis: string; manual_acquired_on: string | null; manual_cost_minor: number | null } | undefined;
  if (row == null) throw new Error(`opening entry ${movementId} belongs to no position_opening_holdings row`);
  return row.basis === "manual" && row.manual_acquired_on != null && row.manual_cost_minor != null;
}

type LedgerRow = MovementUnitsDeltaRow & { id: number; occurred_on: string; currency: string };

const shareKindsPh = BROKERAGE_SHARE_UNITS_FLOW_KINDS.map(() => "?").join(", ");
const stmtRows = db.prepare(
  `SELECT id, occurred_on, account_id, from_account_id, to_account_id, units_delta, counter_units_delta, flow_kind, currency
   FROM movements
   WHERE (account_id = @a OR from_account_id = @a OR to_account_id = @a)
     AND (flow_kind IN (${shareKindsPh}) OR flow_kind = 'dividend_payout')
     AND flow_kind <> '${FLOW_KIND_OPENING_UNITS}'`
);

/** A split takes effect at the open of its day, a purchase before a sale, and a dividend moves no share. */
function rank(r: LedgerRow): number {
  if (r.flow_kind === "stock_split") return 0;
  if (r.flow_kind === "stock_sell") return 2;
  if (r.flow_kind === "dividend_payout") return 3;
  return 1;
}

type Wanted = {
  knownFromDay: string | null;
  evidence: PositionOpeningEvidence[];
  /** The shares exactly implied by the sales' shortfalls, as they were on the day of the first one. */
  implied: number;
  impliedDay: string | null;
  firstDay: string | null;
  cashAccountIds: number[];
  /** The cash account of the first movement that proves earlier shares: the broker they were held at. */
  evidenceCashAccountId: number | null;
  currency: string | null;
  rows: LedgerRow[];
  splits: RecordedSplit[];
};

/** What the position's own movements prove, with `opening` shares (on `openingDay`) counted as held. */
function evidenceOf(accountId: number, opening: { units: number; day: string } | null): Wanted {
  const splits = recordedSplitsOfAccount(accountId, db);
  const recorded = new Set(splits.map((s) => s.ex_date));
  // A recorded split is replayed by its ratio; its row's size already counts the opening entry.
  const rows = (stmtRows.all(...BROKERAGE_SHARE_UNITS_FLOW_KINDS, { a: accountId }) as LedgerRow[])
    .filter((r) => r.flow_kind !== "stock_split" || !recorded.has(r.occurred_on))
    .sort((x, y) => x.occurred_on.localeCompare(y.occurred_on) || rank(x) - rank(y) || x.id - y.id);
  const firstIn = rows.find((r) => r.flow_kind !== "stock_split" && unitsDeltaForAccountMovement(r, accountId) > 0) ?? null;
  const knownFromDay = firstIn?.occurred_on ?? null;
  const evidence: PositionOpeningEvidence[] = [];
  const cash = new Set<number>();
  let running = 0;
  // In the shares of the day being replayed; `implied` is the same count in the shares of `impliedDay`.
  let impliedNow = 0;
  let implied = 0;
  let nextSplit = 0;
  let impliedDay: string | null = null;
  let openingCounted = opening == null;
  const otherLeg = (r: LedgerRow): number | null =>
    isMovementTransferRow(r) ? (r.from_account_id === accountId ? r.to_account_id : r.from_account_id) : null;
  for (const r of rows) {
    for (let s = splits[nextSplit]; s !== undefined && s.ex_date <= r.occurred_on; s = splits[++nextSplit]) {
      if (!openingCounted && opening != null && opening.day < s.ex_date) {
        running += opening.units;
        openingCounted = true;
      }
      running *= s.numerator / s.denominator;
      impliedNow *= s.numerator / s.denominator;
    }
    if (!openingCounted && opening != null && opening.day <= r.occurred_on) {
      running += opening.units;
      openingCounted = true;
    }
    const other = otherLeg(r);
    if (other != null) cash.add(other);
    if (r.flow_kind === "dividend_payout") {
      // Paid on shares held at its record day, which is before it: at or before the first purchase, none is on file.
      const explained = opening != null && opening.day <= r.occurred_on && opening.units > UNITS_EPS;
      if (r.from_account_id === accountId && !explained && (knownFromDay == null || r.occurred_on <= knownFromDay)) {
        evidence.push({ movement_id: r.id, kind: "dividend_before_first_purchase", day: r.occurred_on, implied_units: null });
      }
      continue;
    }
    running += unitsDeltaForAccountMovement(r, accountId);
    if (r.flow_kind !== "stock_sell" || running + impliedNow >= -UNITS_EPS) continue;
    const shortfall = round9(-(running + impliedNow));
    impliedNow += shortfall;
    impliedDay ??= r.occurred_on;
    implied = round12(implied + shortfall / splitFactorBetween(splits, impliedDay, r.occurred_on));
    evidence.push({
      movement_id: r.id,
      kind: knownFromDay == null || r.occurred_on < knownFromDay ? "sale_before_first_purchase" : "sale_exceeds_units",
      day: r.occurred_on,
      implied_units: shortfall,
    });
  }
  const firstProof = rows.find((r) => r.id === evidence[0]?.movement_id);
  return {
    knownFromDay,
    evidence,
    implied,
    impliedDay,
    firstDay: rows[0]?.occurred_on ?? null,
    cashAccountIds: [...cash].sort((a, b) => a - b),
    evidenceCashAccountId: firstProof == null ? null : otherLeg(firstProof),
    currency: rows.find((r) => isMovementTransferRow(r))?.currency ?? null,
    rows,
    splits,
  };
}

function sameEvidence(a: readonly PositionOpeningEvidence[], b: readonly PositionOpeningEvidence[]): boolean {
  if (a.length !== b.length) return false;
  const key = (e: PositionOpeningEvidence) => `${e.movement_id}|${e.kind}|${e.day}|${e.implied_units ?? ""}`;
  const have = new Set(a.map(key));
  return b.every((e) => have.has(key(e)));
}

type Entry = { units: number; day: string; amount: number; currency: string };

const stmtEntry = db.prepare(
  `SELECT id, occurred_on, units_delta, ${minorAmountSql("amount_minor", "currency")} AS amount, currency FROM movements WHERE id = ?`
);

/** Writes the opening entry as wanted, touching nothing when it already is; returns its movement (null for none). */
function writeEntry(accountId: number, currentId: number | null, wanted: Entry | null): number | null {
  const current =
    currentId == null
      ? null
      : ((stmtEntry.get(currentId) as { id: number; occurred_on: string; units_delta: number; amount: number; currency: string } | undefined) ?? null);
  if (
    current != null &&
    wanted != null &&
    current.occurred_on === wanted.day &&
    Math.abs(current.units_delta - wanted.units) <= UNITS_EPS &&
    current.currency === wanted.currency &&
    toMinorIn(current.amount, current.currency) === toMinorIn(wanted.amount, wanted.currency)
  ) {
    return current.id;
  }
  if (current != null) deleteMovements([current.id]);
  if (wanted == null) return null;
  return insertMovement({
    accountId,
    amount: wanted.amount,
    currency: wanted.currency,
    occurredOn: wanted.day,
    note: "Shares held before the first document on file",
    unitsDelta: wanted.units,
    flowKind: FLOW_KIND_OPENING_UNITS,
  });
}

/**
 * The split that leaves a person's count with no purchase day ambiguous: after the day the entry
 * would sit on, and past by the day they typed it. Null when the count reads one way.
 */
function undatedCountSplit(splits: readonly RecordedSplit[], entryDay: string | null, statedOn: string | null): RecordedSplit | null {
  return splits.find((s) => (entryDay == null || s.ex_date > entryDay) && (statedOn == null || s.ex_date <= statedOn)) ?? null;
}

/** The ex-date of the split that keeps the person's entry from counting until its purchase day is stated; null when it counts. */
export function uncountedEntrySplitDay(row: PositionOpeningHolding): string | null {
  if (row.manual_units == null || row.manual_acquired_on != null) return null;
  const { splits, firstDay } = evidenceOf(row.account_id, null);
  return undatedCountSplit(splits, firstDay ?? row.known_from_day, row.manual_stated_on)?.ex_date ?? null;
}

/** The currency the position's opening entry is written in: its trades', else its instrument's quote currency. */
function entryCurrency(accountId: number, wanted: Wanted): string {
  if (wanted.currency != null) return wanted.currency;
  const ticker = equityTickerForAccount(accountId);
  if (ticker == null) throw new Error(`position opening: account ${accountId} has no ticker`);
  return equityQuoteCurrency(ticker);
}

/** The currency a hand entry's cost is stated in: the position's trades', else its instrument's quote currency. */
export function positionOpeningCurrency(accountId: number): string {
  return entryCurrency(accountId, evidenceOf(accountId, null));
}

/**
 * Derives the position's opening holding from its movements, the person's entry and the broker's
 * stated shares, and writes the row, its entry and its evidence where they differ. The row's cash
 * account is the one the first proving movement was paid into, whichever broker's import settles it;
 * a person's entry with no proof keeps the one it has, else `cashAccountId` (the calling import's).
 * Returns the row (null when nothing ever showed earlier shares).
 */
export function settlePositionOpening(accountId: number, cashAccountId: number | null = null): PositionOpeningHolding | null {
  return db.transaction((): PositionOpeningHolding | null => {
    let existing = positionOpeningHolding(accountId);
    const bare = evidenceOf(accountId, null);

    // A purchase document of the same shares on the day the person stated is that purchase: the entry goes.
    if (existing?.manual_units != null && existing.manual_acquired_on != null) {
      const stated = bare.rows.find(
        (r) =>
          r.flow_kind === "stock_buy" &&
          r.occurred_on === existing!.manual_acquired_on &&
          Math.abs(unitsDeltaForAccountMovement(r, accountId) - existing!.manual_units!) <= UNITS_EPS
      );
      if (stated != null) {
        db.prepare(
          `UPDATE position_opening_holdings SET manual_units = NULL, manual_acquired_on = NULL, manual_cost_minor = NULL, manual_cost_currency = NULL, manual_stated_on = NULL WHERE id = ?`
        ).run(existing.id);
        existing = positionOpeningHolding(accountId);
      }
    }

    // No document shows earlier shares and the person stated none: nothing to record. A row left from before goes
    // with its entry (the purchase's document arrived), so the ledger is the one of an install that never lacked it.
    if (bare.evidence.length === 0 && existing?.manual_units == null) {
      if (existing != null) {
        writeEntry(accountId, existing.movement_id, null);
        db.prepare(`DELETE FROM position_opening_holdings WHERE id = ?`).run(existing.id);
      }
      return null;
    }
    const firstDay = bare.firstDay;
    const currency = entryCurrency(accountId, bare);

    let basis: PositionOpeningBasis;
    let entry: Entry | null;
    let closedBy: PositionOpeningHolding["closed_by"];
    let evidence = bare.evidence;

    const manual =
      existing?.manual_units != null && uncountedEntrySplitDay(existing) == null
        ? { units: existing.manual_units, day: existing.manual_acquired_on ?? firstDay ?? existing.known_from_day }
        : null;
    const manualLeft = manual?.day != null ? evidenceOf(accountId, { units: manual.units, day: manual.day }) : null;
    const brokerDay = existing?.broker_read_day ?? null;
    const brokerOpening =
      existing?.broker_units != null && brokerDay != null && firstDay != null && firstDay <= brokerDay
        ? brokerStatedOpening(accountId, bare, existing.broker_units, brokerDay, firstDay)
        : null;

    if (manual?.day != null && manualLeft != null && manualLeft.implied <= UNITS_EPS) {
      // A person's count that the documents do not contradict.
      basis = "manual";
      entry = {
        units: manual.units,
        day: manual.day,
        amount: existing!.manual_acquired_on != null && existing!.manual_cost != null ? existing!.manual_cost : 0,
        currency: existing!.manual_cost_currency ?? currency,
      };
      closedBy = "manual";
      evidence = bare.evidence;
    } else if (brokerOpening != null && brokerOpening + UNITS_EPS >= impliedOn(bare, firstDay!)) {
      basis = "broker_read";
      entry = brokerOpening > UNITS_EPS ? { units: brokerOpening, day: firstDay!, amount: 0, currency } : null;
      closedBy = "broker_read";
    } else {
      basis = bare.implied > UNITS_EPS ? "implied" : "none";
      entry = bare.implied > UNITS_EPS ? { units: bare.implied, day: bare.impliedDay!, amount: 0, currency } : null;
      closedBy = null;
    }

    const cash =
      bare.evidenceCashAccountId ??
      existing?.cash_account_id ??
      cashAccountId ??
      (bare.cashAccountIds.length === 1 ? (bare.cashAccountIds[0] ?? null) : null);
    if (existing == null) {
      const id = Number(
        db
          .prepare(`INSERT INTO position_opening_holdings (account_id, cash_account_id, known_from_day, basis, units) VALUES (?, ?, ?, 'none', 0)`)
          .run(accountId, cash, bare.knownFromDay).lastInsertRowid
      );
      existing = positionOpeningHolding(accountId);
      if (existing == null || existing.id !== id) throw new Error(`position opening: row of account ${accountId} was not written`);
    }
    // The row names the cash account before the entry exists: the unit readers group the entry by it.
    if (existing.cash_account_id !== cash) {
      db.prepare(`UPDATE position_opening_holdings SET cash_account_id = ? WHERE id = ?`).run(cash, existing.id);
    }
    const movementId = writeEntry(accountId, existing.movement_id, entry);
    const units = entry?.units ?? 0;
    // Read again: deleting the old entry cleared the column, and SQLite may give the new entry the same id.
    const linked = (db.prepare(`SELECT movement_id FROM position_opening_holdings WHERE id = ?`).get(existing.id) as { movement_id: number | null }).movement_id;
    if (
      existing.known_from_day !== bare.knownFromDay ||
      existing.basis !== basis ||
      Math.abs(existing.units - units) > UNITS_EPS ||
      linked !== movementId ||
      existing.closed_by !== closedBy
    ) {
      db.prepare(
        `UPDATE position_opening_holdings
         SET known_from_day = ?, basis = ?, units = ?, movement_id = ?, closed_by = ?,
             closed_at = CASE WHEN ? IS NULL THEN NULL WHEN closed_by IS ? THEN closed_at ELSE datetime('now') END
         WHERE id = ?`
      ).run(bare.knownFromDay, basis, units, movementId, closedBy, closedBy, closedBy, existing.id);
    }
    if (!sameEvidence(positionOpeningEvidence(existing.id), evidence)) {
      db.prepare(`DELETE FROM position_opening_evidence WHERE holding_id = ?`).run(existing.id);
      const ins = db.prepare(`INSERT INTO position_opening_evidence (holding_id, movement_id, kind, day, implied_units) VALUES (?, ?, ?, ?, ?)`);
      for (const e of evidence) ins.run(existing.id, e.movement_id, e.kind, e.day, e.implied_units);
    }
    return positionOpeningHolding(accountId);
  })();
}

/** The shares the sales prove, as they were on `day` (on or before the first of those sales). */
function impliedOn(wanted: Wanted, day: string): number {
  return wanted.impliedDay == null ? 0 : wanted.implied / splitFactorBetween(wanted.splits, day, wanted.impliedDay);
}

/**
 * The opening shares the broker's read states, as they were on `openingDay`: its shares on
 * `readDay` less the shares the documents account for through that day, divided by the splits
 * between. Null when a split on file has no recorded ratio, or when the documents hold more than the broker states (a difference the holdings
 * check reports, no opening).
 */
function brokerStatedOpening(accountId: number, { rows, splits }: Wanted, brokerUnits: number, readDay: string, openingDay: string): number | null {
  let known = 0;
  for (const r of rows) {
    if (r.occurred_on > readDay || r.flow_kind === "dividend_payout") continue;
    // A split row with no recorded split has no ratio to restate the read by.
    if (r.flow_kind === "stock_split" && r.occurred_on > openingDay) return null;
    // A split takes effect before its day's trades: a trade of that day is already in its shares.
    known += unitsDeltaForAccountMovement(r, accountId) * splitFactorBetween(splits, r.occurred_on, readDay);
  }
  const factor = splitFactorBetween(splits, openingDay, readDay);
  const opening = factor === 1 ? round9(brokerUnits - known) : round12((brokerUnits - known) / factor);
  return opening < -UNITS_EPS ? null : Math.max(0, opening);
}

/** Every equity position with a movement against one of `cashAccountIds`, settled; returns the rows that exist after. */
export function settlePositionOpeningsAtCash(cashAccountIds: readonly number[]): PositionOpeningHolding[] {
  const out = new Map<number, PositionOpeningHolding>();
  for (const cash of cashAccountIds) {
    const positions = db
      .prepare(
        `SELECT DISTINCT a.id FROM accounts a
         JOIN movements m ON (m.from_account_id = a.id AND m.to_account_id = @cash) OR (m.to_account_id = a.id AND m.from_account_id = @cash)
         WHERE a.equity_ticker IS NOT NULL AND trim(a.equity_ticker) <> ''
         ORDER BY a.id`
      )
      .all({ cash }) as { id: number }[];
    for (const { id } of positions) {
      const row = settlePositionOpening(id, cash);
      if (row != null) out.set(id, row);
    }
  }
  return [...out.values()];
}

/**
 * The broker's signed-in read states the position's shares on `readDay`: kept on the row of a
 * position whose opening is not a person's entry, and the row settled with it. A position with no
 * row is left alone: its difference, if any, is the holdings check's.
 */
export function recordBrokerStatedUnits(accountId: number, brokerUnits: number, readDay: string, cashAccountId: number): PositionOpeningHolding | null {
  const existing = positionOpeningHolding(accountId);
  if (existing == null) return null;
  if (existing.broker_units !== brokerUnits || existing.broker_read_day !== readDay) {
    db.prepare(`UPDATE position_opening_holdings SET broker_units = ?, broker_read_day = ? WHERE id = ?`).run(brokerUnits, readDay, existing.id);
  }
  return settlePositionOpening(accountId, cashAccountId);
}

/** A hand entry the person can fix: the route answers it as a 400. */
export class PositionOpeningInputError extends InputError {}

export type PositionOpeningByHand = {
  units: number;
  /** The purchase day, when known; the cost counts only with it (a tax lot needs both). */
  acquired_on: string | null;
  cost: number | null;
  cost_currency: string | null;
};

/**
 * A person's entry of the shares held before the documents begin. Refused when the position is
 * not a stock, when a cost comes without its purchase day, when the day is not before the first
 * purchase on file, when it has no day and a split followed (its shares could be of either side), when
 * a split row on file has no recorded ratio to multiply it by, or when the documents prove more shares than stated. The shares are the ones bought that day.
 */
export function supplyPositionOpeningByHand(
  accountId: number,
  input: PositionOpeningByHand,
  statedOn: string = chileCalendarTodayYmd()
): PositionOpeningHolding {
  return db.transaction((): PositionOpeningHolding => {
    if (equityTickerForAccount(accountId) == null) throw new PositionOpeningInputError(`account ${accountId} is not a stock position`);
    if (!(input.units > 0)) throw new PositionOpeningInputError("the shares must be more than zero");
    if ((input.cost == null) !== (input.cost_currency == null)) throw new PositionOpeningInputError("a cost needs its currency");
    if (input.cost != null && input.acquired_on == null) throw new PositionOpeningInputError("a cost needs the purchase day");
    const bare = evidenceOf(accountId, null);
    if (input.acquired_on != null && bare.firstDay != null && input.acquired_on > bare.firstDay) {
      throw new PositionOpeningInputError(`the purchase day must be on or before ${bare.firstDay}, the first document on file`);
    }
    const day = input.acquired_on ?? bare.firstDay;
    const split = input.acquired_on != null || day == null ? null : undatedCountSplit(bare.splits, day, statedOn);
    if (split != null) {
      throw new PositionOpeningInputError(
        `the stock split on ${split.ex_date}: state the purchase day too, and the shares as they were bought that day`
      );
    }
    const unrecorded = day == null ? undefined : bare.rows.find((r) => r.flow_kind === "stock_split" && r.occurred_on > day);
    if (unrecorded != null) {
      throw new PositionOpeningInputError(`the split row of ${unrecorded.occurred_on} on file has no recorded split: record it first (npm run equity:record-split)`);
    }
    if (day != null && evidenceOf(accountId, { units: input.units, day }).implied > UNITS_EPS) {
      throw new PositionOpeningInputError(`the documents on file prove at least ${unitsText(impliedOn(bare, day), 9)} shares were held: state at least that many`);
    }
    const cash = bare.cashAccountIds.length === 1 ? (bare.cashAccountIds[0] ?? null) : null;
    db.prepare(
      `INSERT INTO position_opening_holdings (account_id, cash_account_id, known_from_day, basis, units) VALUES (?, ?, ?, 'none', 0)
       ON CONFLICT (account_id) DO NOTHING`
    ).run(accountId, cash, bare.knownFromDay);
    db.prepare(
      `UPDATE position_opening_holdings SET manual_units = ?, manual_acquired_on = ?, manual_cost_minor = ?, manual_cost_currency = ?, manual_stated_on = ? WHERE account_id = ?`
    ).run(
      input.units,
      input.acquired_on,
      input.cost != null && input.cost_currency != null ? toMinorIn(input.cost, input.cost_currency) : null,
      input.cost_currency,
      statedOn,
      accountId
    );
    const row = settlePositionOpening(accountId);
    if (row == null) throw new Error(`position opening: account ${accountId} has no row after a hand entry`);
    return row;
  })();
}

/** Removes the person's entry: the row goes back to what the documents and the broker's read state. */
export function removePositionOpeningByHand(accountId: number): PositionOpeningHolding | null {
  return db.transaction(() => {
    db.prepare(
      `UPDATE position_opening_holdings SET manual_units = NULL, manual_acquired_on = NULL, manual_cost_minor = NULL, manual_cost_currency = NULL, manual_stated_on = NULL WHERE account_id = ?`
    ).run(accountId);
    const row = settlePositionOpening(accountId);
    return row;
  })();
}

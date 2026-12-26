/**
 * A position's `stock_split` rows, derived from its ledger: each recorded split of its ticker
 * (`equity_splits`) adds the shares held at the open of its ex-date × (ratio − 1). The movements
 * write funnel (`movementWrites.ts`) settles them after every write that touches a position with a
 * recorded split, so a purchase imported after the split resizes the row, and the order documents
 * arrive in cannot matter.
 *
 * A row here states nothing of its own. What a broker's notice stated is kept apart
 * (`equity_split_notices`) and held to the ledger by `splitNoticeCondition.ts`.
 *
 * A `stock_split` row of a day with no recorded split is not this module's: it counts as stored.
 *
 * It imports no writer: the funnel hands its own in ({@link SplitRowWriter}), since importing it
 * here would close an import cycle.
 */
import type { Database } from "better-sqlite3";
import { equityQuoteCurrency } from "./equityQuote.js";
import { unitsDeltaForAccountMovement, type MovementUnitsDeltaRow } from "./movementTransfer.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "./shareUnitsFlowKinds.js";

/** Held shares at or under this are none: no split row. */
const HELD_EPS = 1e-7;
/** A stored row this close to the derived one (relative to the shares held) is it: float noise, never a purchase. */
const ROW_REL_EPS = 1e-9;

export type RecordedSplit = { ex_date: string; numerator: number; denominator: number };

export type StockSplitLedgerRow = {
  account_id: number;
  ex_date: string;
  /** The row's movement; the one deleted on `removed`. */
  movement_id: number;
  units_before: number;
  units_added: number;
  status: "written" | "resized" | "removed" | "present";
};

/** The writes a settle makes, straight to the table (they must not settle again). */
export type SplitRowWriter = {
  insert(row: { accountId: number; currency: string; occurredOn: string; unitsDelta: number; note: string }): number;
  resize(movementId: number, unitsDelta: number, note: string): void;
  remove(movementId: number): void;
};

/** The recorded splits of the account's ticker, oldest first; none for an account with no ticker. */
export function recordedSplitsOfAccount(accountId: number, dbHandle: Database): RecordedSplit[] {
  return dbHandle
    .prepare(
      `SELECT s.ex_date, s.numerator, s.denominator FROM equity_splits s
       JOIN accounts a ON UPPER(TRIM(a.equity_ticker)) = UPPER(s.ticker)
       WHERE a.id = ? ORDER BY s.ex_date`
    )
    .all(accountId) as RecordedSplit[];
}

/** Which of these accounts hold a ticker with a split recorded on `fromYmd` or later: a row of that day changes no earlier one. */
export function accountsWithRecordedSplits(accountIds: readonly (number | null)[], fromYmd: string, dbHandle: Database): number[] {
  const ids = [...new Set(accountIds.filter((id): id is number => id != null))];
  if (ids.length === 0) return [];
  const rows = dbHandle
    .prepare(
      `SELECT a.id FROM accounts a WHERE a.id IN (${ids.map(() => "?").join(", ")}) AND a.equity_ticker IS NOT NULL
         AND EXISTS (SELECT 1 FROM equity_splits s WHERE UPPER(s.ticker) = UPPER(TRIM(a.equity_ticker)) AND s.ex_date >= ?)`
    )
    .all(...ids, fromYmd) as { id: number }[];
  return rows.map((r) => r.id);
}

/** What one share on `fromYmd` (after that day's own split) has become by the end of `throughYmd`. */
export function splitFactorBetween(splits: readonly RecordedSplit[], fromYmd: string, throughYmd: string): number {
  let factor = 1;
  for (const s of splits) if (s.ex_date > fromYmd && s.ex_date <= throughYmd) factor *= s.numerator / s.denominator;
  return factor;
}

/**
 * The shares held at the open of each split's ex-date and those it adds (0 when none were held).
 * `entries` are the ledger's other unit rows, any order; a split takes effect before its day's trades.
 */
export function deriveSplitUnits(
  entries: readonly { occurred_on: string; units: number }[],
  splits: readonly RecordedSplit[]
): { ex_date: string; held: number; added: number }[] {
  const sorted = [...entries].sort((a, b) => (a.occurred_on < b.occurred_on ? -1 : a.occurred_on > b.occurred_on ? 1 : 0));
  let held = 0;
  let next = 0;
  return [...splits]
    .sort((a, b) => a.ex_date.localeCompare(b.ex_date))
    .map((s) => {
      for (let e = sorted[next]; e !== undefined && e.occurred_on < s.ex_date; e = sorted[++next]) held += e.units;
      const before = held;
      const added = before > HELD_EPS ? before * (s.numerator / s.denominator - 1) : 0;
      held += added;
      return { ex_date: s.ex_date, held: before, added };
    });
}

type ShareRow = MovementUnitsDeltaRow & { id: number; occurred_on: string };

/** Brings the account's split rows to what its ledger implies; writes nothing where they already are. */
export function settleSplitRows(accountId: number, dbHandle: Database, writer: SplitRowWriter): StockSplitLedgerRow[] {
  const splits = recordedSplitsOfAccount(accountId, dbHandle);
  if (splits.length === 0) return [];
  const rows = dbHandle
    .prepare(
      `SELECT id, occurred_on, account_id, from_account_id, to_account_id, units_delta, counter_units_delta, flow_kind
       FROM movements
       WHERE (account_id = @a OR from_account_id = @a OR to_account_id = @a)
         AND flow_kind IN (${BROKERAGE_SHARE_UNITS_FLOW_KINDS.map(() => "?").join(", ")})
       ORDER BY occurred_on, id`
    )
    .all(...BROKERAGE_SHARE_UNITS_FLOW_KINDS, { a: accountId }) as ShareRow[];
  const byDay = new Map(splits.map((s) => [s.ex_date, s]));
  const stored = new Map<string, ShareRow>();
  const entries: { occurred_on: string; units: number }[] = [];
  for (const r of rows) {
    if (r.flow_kind !== "stock_split" || !byDay.has(r.occurred_on)) {
      entries.push({ occurred_on: r.occurred_on, units: unitsDeltaForAccountMovement(r, accountId) });
      continue;
    }
    const other = stored.get(r.occurred_on);
    if (other != null) throw new Error(`account ${accountId} has two split rows on ${r.occurred_on} (movements ${other.id} and ${r.id})`);
    stored.set(r.occurred_on, r);
  }

  const out: StockSplitLedgerRow[] = [];
  for (const { ex_date, held, added } of deriveSplitUnits(entries, splits)) {
    const existing = stored.get(ex_date);
    const result = (movement_id: number, status: StockSplitLedgerRow["status"]) =>
      out.push({ account_id: accountId, ex_date, movement_id, units_before: held, units_added: added, status });
    if (added === 0) {
      if (existing == null) continue;
      writer.remove(existing.id);
      result(existing.id, "removed");
      continue;
    }
    if (existing?.units_delta != null && Math.abs(existing.units_delta - added) <= ROW_REL_EPS * Math.max(1, held)) {
      result(existing.id, "present");
      continue;
    }
    const split = byDay.get(ex_date)!;
    const ticker = (dbHandle.prepare(`SELECT UPPER(TRIM(equity_ticker)) AS t FROM accounts WHERE id = ?`).get(accountId) as { t: string }).t;
    const note = `Split ${split.numerator}:${split.denominator} (${ticker}): ${held} → ${held + added} shares`;
    if (existing != null) {
      writer.resize(existing.id, added, note);
      result(existing.id, "resized");
    } else {
      const id = writer.insert({ accountId, currency: equityQuoteCurrency(ticker), occurredOn: ex_date, unitsDelta: added, note });
      result(id, "written");
    }
  }
  return out;
}

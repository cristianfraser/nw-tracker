import { db } from "./db.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { transferLegUnitsThroughDate } from "./movementTransfer.js";
import { assertFundSeriesClp, fundUnitRowOnOrBeforeForDisplay } from "./fundUnitDaily.js";

/**
 * Cumulative AFP cuotas: Σ `movements.units_delta` on the account plus manual transfer legs.
 * The cuota ledger is cert-backed and reconciled (Σ equals the official AFP website total,
 * including the one small historical reconcile correction, itself a movement). A wrong sum
 * is data to fix in the ledger — no target snapping or note-filtered fallbacks.
 */
export function afpCuotasCumulativeThroughDate(accountId: number, asOfYmd: string): number {
  const manual = transferLegUnitsThroughDate(accountId, asOfYmd);
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(units_delta, 0)), 0) AS u
       FROM movements
       WHERE account_id = ? AND date(occurred_on) <= date(?)`
    )
    .get(accountId, asOfYmd) as { u: number };
  return Math.round(((row?.u ?? 0) + manual) * 10000) / 10000;
}

export function latestFundUnitRowOnOrBefore(
  seriesKey: string,
  asOfYmd: string
): { day: string; unit_value: number } | null {
  assertFundSeriesClp(seriesKey, "latestFundUnitRowOnOrBefore");
  const r = db
    .prepare(
      `SELECT day, unit_value FROM fund_unit_daily
       WHERE series_key = ? AND day <= ?
       ORDER BY day DESC LIMIT 1`
    )
    .get(seriesKey, asOfYmd) as { day: string; unit_value: number } | undefined;
  const v = r?.unit_value;
  if (v == null || !Number.isFinite(v) || v <= 0 || !r?.day) return null;
  return { day: r.day, unit_value: v };
}

/**
 * Prefer a **quoted** valor cuota (the official series) over certificate scratch rows
 * (`monto/cuotas` per movement line can be wrong for display). A peso series only.
 */
export function latestAfpUnoFundUnitRowOnOrBeforeForDisplay(
  seriesKey: string,
  asOfYmd: string
): { day: string; unit_value: number } | null {
  assertFundSeriesClp(seriesKey, "latestAfpUnoFundUnitRowOnOrBeforeForDisplay");
  const r = fundUnitRowOnOrBeforeForDisplay(seriesKey, asOfYmd);
  return r ? { day: r.day, unit_value: r.unit_value } : null;
}


export function latestFundUnitClpOnOrBefore(seriesKey: string, asOfYmd: string): number | null {
  return latestFundUnitRowOnOrBefore(seriesKey, asOfYmd)?.unit_value ?? null;
}

/**
 * Spot valuation at an explicit valor cuota (the display series' value shown on the day).
 */
export function upsertAfpSpotValuationWithExplicitPx(opts: {
  accountId: number;
  asOfYmd?: string;
  px: number;
  dryRun: boolean;
}): { as_of_date: string; value_clp: number; units: number; px: number } | null {
  const asOf = opts.asOfYmd ?? chileCalendarTodayYmd();
  const px = opts.px;
  if (!Number.isFinite(px) || px <= 0) return null;
  const units = afpCuotasCumulativeThroughDate(opts.accountId, asOf);
  if (units <= 0) return null;
  const value_clp = Math.round(units * px * 100) / 100;
  if (!opts.dryRun) {
    db.prepare(
      `INSERT INTO valuations (account_id, as_of_date, value, currency, units_snapshot)
       VALUES (?, ?, ?, 'clp', ?)
       ON CONFLICT(account_id, as_of_date) DO UPDATE SET
         value = excluded.value,
         currency = excluded.currency,
         units_snapshot = excluded.units_snapshot`
    ).run(opts.accountId, asOf, value_clp, units);
  }
  return { as_of_date: asOf, value_clp, units, px };
}

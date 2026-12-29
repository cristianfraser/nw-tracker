/**
 * The price of a pension account through every manager its member was at (`pension_account_stays`), a series of
 * the account's own: `fund_unit_daily` under `afpWholeHistorySeriesKey`. An earlier stay carries its manager's
 * official display value from the first day it prices the account to the day the units were sold, and no row after:
 * readers take the value on or before, so money in transit keeps the pesos it was sold for. The present stay
 * copies the fund's published series, which the sync, a backfill and the end of the series keep in step here.
 */
import { afpDisplaySeriesKey, afpWholeHistorySeriesKey, type AfpFund } from "./afpUnoSeries.js";
import { db } from "./db.js";

export type PensionStay = AfpFund & {
  from_day: string;
  /** Null on the first stay. */
  arrived_cuotas: number | null;
  /** Null on the present one. */
  sold_on: string | null;
  sold_cuotas: number | null;
  /** The row that swaps the units, null on the first stay. */
  movement_id: number | null;
};

const stmtStays = db.prepare(
  `SELECT afp, fund, from_day, arrived_cuotas, sold_on, sold_cuotas, movement_id FROM pension_account_stays WHERE account_id = ? ORDER BY seq`
);

/** The stays of an account that holds a whole history, oldest first; none for any other. */
export function pensionStays(accountId: number): PensionStay[] {
  return stmtStays.all(accountId) as PensionStay[];
}

/** The first day each account that holds a whole history is priced by this fund. */
function presentStaysOf(f: AfpFund): string[] {
  return db
    .prepare(`SELECT s.from_day FROM pension_account_stays s WHERE s.afp = ? AND s.fund = ? AND s.sold_on IS NULL ORDER BY s.from_day`)
    .pluck()
    .all(f.afp, f.fund) as string[];
}

/** Brings the published rows of a fund to the whole history it prices, if there is one. */
export function copyToWholeHistory(f: AfpFund): void {
  const [from] = presentStaysOf(f);
  if (from === undefined) return;
  db.prepare(
    `INSERT INTO fund_unit_daily (series_key, day, unit_value, currency, note)
     SELECT @whole, p.day, p.unit_value, p.currency, p.note FROM fund_unit_daily p
      WHERE p.series_key = @published AND p.day >= @from
        AND NOT EXISTS (SELECT 1 FROM fund_unit_daily w WHERE w.series_key = @whole AND w.day = p.day AND w.unit_value = p.unit_value)
     ON CONFLICT(series_key, day) DO UPDATE SET unit_value = excluded.unit_value, note = excluded.note, cert_scratch = 0`
  ).run({ whole: afpWholeHistorySeriesKey(f.afp, f.fund), published: afpDisplaySeriesKey(f.afp, f.fund), from });
}

/**
 * What a unit held on a day became in today's units: 1 in the present stay, and before each change of manager times
 * the units bought per unit sold. A price of that day divided by it is in today's units, as a split's.
 */
export function presentUnitsPerUnit(stays: readonly PensionStay[]): (day: string) => number {
  return (day) =>
    stays.reduce((factor, s, i) => {
      const before = stays[i - 1];
      return before?.sold_cuotas != null && s.arrived_cuotas != null && day < s.from_day ? factor * (s.arrived_cuotas / before.sold_cuotas) : factor;
    }, 1);
}

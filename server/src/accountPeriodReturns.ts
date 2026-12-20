import { chileWallClockAt } from "./chileDate.js";
import { accountDailyPctPoints } from "./dailyPctSeries.js";
import { computePeriodReturns, type PeriodReturnInputRow, type PeriodReturnsPayload } from "./periodReturns.js";
import { withDailyChainedReturns } from "./periodReturnsDaily.js";
import { withShortHorizonCells } from "./periodReturnsShortHorizon.js";
import type { TsUnit } from "./valuationTimeseries.js";

/** The account an account's Rentabilidad table is built for. */
export type AccountPeriodReturnsRef = {
  account_id: number;
  name: string | null;
  bucket_slug: string;
  import_key: string | null;
};

/**
 * One account's Rentabilidad cells as its page shows them: the monthly windows, the 1D/1W cells,
 * then every % but the live day chained from the account's daily returns. The account page and
 * the benchmark comparison both read it, so the comparison's % gap is against the % on screen.
 */
export function accountPeriodReturns(
  ref: AccountPeriodReturnsRef,
  monthly: readonly PeriodReturnInputRow[],
  unit: TsUnit,
  now?: Date
): PeriodReturnsPayload | null {
  const withShort = withShortHorizonCells(
    computePeriodReturns(monthly, unit),
    [{ ...ref, exclude_from_group_totals: 0 }],
    unit,
    now
  );
  return withDailyChainedReturns(
    withShort,
    accountDailyPctPoints(ref, unit),
    now != null ? chileWallClockAt(now).ymd : undefined
  );
}

import { chileCalendarAddDays, chileWallClockAt } from "./chileDate.js";
import { netDepositFlowBetween } from "./flowsDeposits.js";
import { accountValueAt } from "./accountValue.js";
import { nodeValue, nodeValueAtMemberDates, type NodeValuePolicy } from "./nodeValue.js";
import { liveDayAnchorYmd, liveDayAnchorYmdForMarket } from "./liveDayAnchor.js";
import { withRegularPrices } from "./offHoursPrices.js";
import { endChargedFlow, flowAdjustedPct, groupStartFrameFlow, periodPl } from "./perfKernel.js";
import type { PeriodReturnCell, PeriodReturnsPayload } from "./periodReturns.js";
import type { TsUnit } from "./rates.js";

/**
 * Short-horizon (1D / 1W) returns for the Rentabilidad strip. Unlike the monthly windows
 * (chained `pct_month`), these are reconstructed from daily marks: value the bucket on two
 * anchor dates by summing `accountMarkClpAtYmd`, flow-adjust with the same deposit-event
 * accounting the monthly builder uses, and express in the request unit.
 *
 * Real calendar framing (2026-07-21): 1D = today (live) vs each account's
 * live-day anchor (`liveDayAnchor.ts`), 1W = today vs 7 calendar days ago. The 1D cell equals the
 * daily table's last row only where every member follows the Chile day. Marks are flat on each account's closed days, so a
 * closed-market constituent contributes 0 with no per-class anchor machinery; weekend
 * crypto/UF drift shows on the weekend itself, never folded into Monday. Fail-fast: an
 * unavailable leg yields a null cell, never a fake 0%.
 */

export type ShortHorizonAccountRef = {
  account_id: number;
  name?: string | null;
  bucket_slug: string;
  import_key?: string | null;
  exclude_from_group_totals?: number;
};

/** Accounts that participate in bucket values/flows (shared with the daily series builder). */
export function includeShortHorizonAccount(a: ShortHorizonAccountRef): boolean {
  return a.account_id > 0 && a.exclude_from_group_totals !== 1;
}

/**
 * One account's value at `ymd` in `unit` (`accountValueAt`): what it held that day, converted
 * once into the unit at its side — today at today's rate. Null when the account has no value,
 * or no rate is on file. Shared with the daily series builder (`dailySeries.ts`), so both derive
 * identical legs.
 */
export function accountValueInUnitAt(
  a: ShortHorizonAccountRef,
  ymd: string,
  unit: TsUnit,
  now: Date
): number | null {
  return (
    accountValueAt(a.account_id, ymd, unit, { now })?.value ?? null
  );
}

/**
 * A value leg of a return window: the counted members' own values in the unit, absent
 * when none has one. Nothing is netted (returns read the members themselves).
 */
const BUCKET_VALUE_LEG: NodeValuePolicy = { netsLinkedCards: false };

/**
 * The bucket's value at `ymd` in `unit`: Σ of each member's own value in the unit
 * ({@link accountValueInUnitAt} — never Σ pesos ÷ one rate, which would frame every member on
 * today's rate and a USD cash account at the mid). Null when no account has a value.
 */
export function bucketValueInUnitAt(
  accounts: readonly ShortHorizonAccountRef[],
  ymd: string,
  unit: TsUnit
): number | null {
  return nodeValue(accounts, ymd, unit, BUCKET_VALUE_LEG);
}

function emptyCell(
  period: PeriodReturnCell["period"],
  windowStartDate: string | null
): PeriodReturnCell {
  return {
    period,
    pct: null,
    nominal_pl: null,
    annualized_pct: null,
    months: 0,
    window_start_month: null,
    window_start_date: windowStartDate,
  };
}

/**
 * Pure flow-adjusted cell from the two value legs and the window flow (all in the display
 * unit). Return = `(V_end − V_start − flow)` over the capital at work, by the shared rule
 * (`flowAdjustedPct`): `V_start + flow`, or `V_start` when the window ends at zero or a
 * withdrawal exceeds it; a null leg or no positive capital base → null pct (fail-fast,
 * never a fabricated 0%).
 */
export function shortHorizonCellFromLegs(
  period: PeriodReturnCell["period"],
  vEnd: number | null,
  vStart: number | null,
  flow: number,
  startYmd: string | null,
  unit: TsUnit,
  /** Σ `endChargedFlow` of the accounts that ended the window at zero (see `groupStartFrameFlow`). */
  endCharged: number
): PeriodReturnCell {
  if (vEnd == null || vStart == null || !Number.isFinite(vEnd) || !Number.isFinite(vStart)) {
    return emptyCell(period, startYmd);
  }
  const nominal = periodPl({ valueStart: vStart, valueEnd: vEnd, flow, side: "asset" });
  return {
    period,
    pct: flowAdjustedPct(nominal, vStart, groupStartFrameFlow(flow, endCharged), vEnd, unit),
    nominal_pl: Number.isFinite(nominal) ? nominal : null,
    annualized_pct: null,
    months: 0,
    window_start_month: null,
    window_start_date: startYmd,
  };
}

function shortHorizonCell(
  period: PeriodReturnCell["period"],
  accounts: readonly ShortHorizonAccountRef[],
  unit: TsUnit,
  /** Each account's window start: one day for 1W, its own live day anchor for 1D. */
  startYmdOf: (accountId: number) => string,
  /** The start a cell with no counted member states (the Chile-day start). */
  calendarStartYmd: string,
  endYmd: string,
  now: Date
): PeriodReturnCell {
  const counted = accounts.filter(includeShortHorizonAccount);
  // The cell's stated start: the earliest of its members' (all one day unless markets differ).
  const starts = counted.map((a) => startYmdOf(a.account_id));
  const windowStart = starts.length > 0 ? starts.reduce((m, d) => (d < m ? d : m)) : calendarStartYmd;
  const vEnd = bucketValueInUnitAt(accounts, endYmd, unit);
  const vStart = nodeValueAtMemberDates(accounts, startYmdOf, windowStart, unit, BUCKET_VALUE_LEG);
  if (vEnd == null || vStart == null) return emptyCell(period, windowStart);

  let flow = 0;
  // A member that ends the window at zero on a withdrawal charges it at the window end, as the
  // daily series does (`endChargedFlow`).
  let endCharged = 0;
  for (const a of counted) {
    const accFlow = netDepositFlowBetween(a.account_id, startYmdOf(a.account_id), endYmd, unit);
    flow += accFlow;
    if (!(accFlow < 0)) continue;
    const close = accountValueInUnitAt(a, endYmd, unit, now);
    if (close == null || !Number.isFinite(close)) continue;
    endCharged += endChargedFlow(accFlow, close, unit);
  }

  return shortHorizonCellFromLegs(period, vEnd, vStart, flow, windowStart, unit, endCharged);
}

/** The 1D and 1W cells: today (live) vs each account's live day anchor / vs 7 calendar days ago. */
export function computeShortHorizonReturnCells(
  accounts: readonly ShortHorizonAccountRef[],
  unit: TsUnit,
  now: Date = new Date()
): { cells: PeriodReturnCell[] } {
  const todayYmd = chileWallClockAt(now).ymd;
  const w1Start = chileCalendarAddDays(todayYmd, -7);

  const d1Calendar = liveDayAnchorYmdForMarket("chile_day", now);
  // The live day at regular-session prices: off-hours trades are no part of «Día».
  const d1 = withRegularPrices(() =>
    shortHorizonCell("d1", accounts, unit, (id) => liveDayAnchorYmd(id, now), d1Calendar, todayYmd, now)
  );
  const w1 = shortHorizonCell("w1", accounts, unit, () => w1Start, w1Start, todayYmd, now);

  return { cells: [d1, w1] };
}

/** Prepend the 1D/1W cells to a monthly period-returns payload (null passes through). */
export function withShortHorizonCells(
  payload: PeriodReturnsPayload | null,
  accounts: readonly ShortHorizonAccountRef[],
  unit: TsUnit,
  now: Date = new Date()
): PeriodReturnsPayload | null {
  if (payload == null) return null;
  const { cells } = computeShortHorizonReturnCells(accounts, unit, now);
  return { ...payload, periods: [...cells, ...payload.periods] };
}

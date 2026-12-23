import type {
  UnemploymentFundBalanceApplyDetails,
  UnemploymentFundBalancePayload,
  UnemploymentFundVerdict,
} from "nw-tracker-contracts";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { AFC_CIC_SERIES_KEY } from "./afcCicSeries.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { nextMismatchStreak, settleDifference } from "./differenceStreak.js";
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { priorChileBusinessDayYmd } from "./marketHolidays.js";
import { insertProvisionalFee, provisionalFeeCuotasAt, provisionalFeeStep, type StatedCuotas } from "./unemploymentFundProvisionalFees.js";

/**
 * S2 band: the ledger's cuotas may sit this share away from the stated balance's cuotas without a
 * verdict: the AFC deducts its commission in cuotas between cartolas, which only the next cartola's
 * true-up books. Sized from the true-ups on file (2025-04-30 → 2026-04-30: 0,133–0,137 % of the
 * cuotas per four-month period, about 0,034 % a month): the longest normal stretch without a true-up
 * is a period plus the cartola's mail lag (saldo 30 April, mail about 10 June), about 5,5 months or
 * 0,19 %; 0,25 % leaves room for a cartola a month late. A missed contribution is a whole month's
 * cuotas (2 % of the 2026-04 balance, far more of a small one), well outside it.
 */
export const AFC_CUOTAS_BAND_REL = 0.0025;
/**
 * The AFC's home page prices its saldo at the valor cuota of the second Chile business day before
 * the day it is read (read on a Monday: the previous Thursday's; on a Saturday or Sunday: Thursday's),
 * found from the stored reads of 2026-11 and 2026-12, whose stated pesos give one cuota count only at
 * that day's value. The page states no date of its own.
 */
const AFC_SALDO_PRICE_LAG_BUSINESS_DAYS = 2;
/** Two reads' cuota differences are the same difference within this share of the earlier one. */
const AFC_SAME_DIFFERENCE_REL = 0.01;

/**
 * `unemployment_fund.balance`: the AFC's stated balance against the app's value of the account on
 * the read's Chile day, recorded in `unemployment_fund_reads`. The commission the fund deducts in
 * units between statements is booked as provisional (`unemploymentFundProvisionalFees.ts`); any other
 * difference is reported only (a new contribution shows here before the certificate is read).
 *
 * Two verdicts on each read, in `unemployment_fund_verdicts` (docs/invariant-checks-plan.md S2, S9):
 * - `cuotas`: the ledger's cuotas on the read's Chile day minus the stated pesos / the AFC valor cuota
 *   of the day the AFC priced its saldo (`afcSaldoPriceDay`). Compared in cuotas because a peso difference moves with the valor cuota
 *   every day; `ok` within `AFC_CUOTAS_BAND_REL` of the ledger's cuotas. The ledger is counted without its
 *   provisional commission, so that commission can never make this verdict agree.
 * - `contribution_month`: months from the ledger's newest contribution period to the AFC's last
 *   credited month; `ok` when equal.
 * Each difference that stood two reads (within `AFC_SAME_DIFFERENCE_REL`, or the same months)
 * notifies under `unemployment-fund:<account>` / `unemployment-fund-month:<account>`; a read that
 * agrees resolves it. A read without a stated balance (or month) judges nothing of it.
 */
export function applyUnemploymentFundBalance(payload: UnemploymentFundBalancePayload): UnemploymentFundBalanceApplyDetails {
  const rows = db.prepare(`SELECT id FROM accounts WHERE fund_series_key = ? ORDER BY id`).all(AFC_CIC_SERIES_KEY) as { id: number }[];
  if (rows.length !== 1) throw new Error(`unemployment fund: expected one account on ${AFC_CIC_SERIES_KEY}, found ${rows.length}`);
  const accountId = rows[0]!.id;
  const today = chileCalendarTodayYmd();
  const mark = accountMarkClpAtYmd(accountId, today)?.value_clp;
  if (mark == null) throw new Error(`unemployment fund: account ${accountId} has no value on ${today}`);
  const appValue = Math.round(mark);
  const stated = payload.balance_pesos;
  const difference = stated == null ? null : stated - appValue;
  const ledgerLast = db
    .prepare(
      `SELECT MAX(p.period_month) AS m FROM pension_contribution_periods p JOIN movements m ON m.id = p.movement_id WHERE m.account_id = ?`
    )
    .get(accountId) as { m: string | null };
  const info = db
    .prepare(
      `INSERT INTO unemployment_fund_reads (provider, account_id, read_at, received_at, stated_pesos, app_value_clp, difference_clp, last_contribution_month, unavailable_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(payload.provider, accountId, payload.read_at, new Date().toISOString(), stated, appValue, difference, payload.last_contribution_month, payload.unavailable_reason);
  const readId = Number(info.lastInsertRowid);
  const readYmd = chileWallClockAt(new Date(payload.read_at)).ymd;
  const verdicts: UnemploymentFundVerdict[] = [];
  let provisionalFee: UnemploymentFundBalanceApplyDetails["provisional_fee"] = null;
  if (stated != null) {
    const cuotas = judgeCuotas(accountId, readId, readYmd, stated);
    verdicts.push(cuotas);
    if (cuotas.status === "ok") {
      const read = statedCuotasOf({ read_at: payload.read_at, stated_pesos: stated, last_contribution_month: payload.last_contribution_month });
      provisionalFee = bookProvisionalFee(accountId, readId, readYmd, read, ledgerLast.m);
    }
  }
  if (payload.last_contribution_month != null && ledgerLast.m != null) {
    verdicts.push(judgeContributionMonth(accountId, readId, payload.last_contribution_month, ledgerLast.m));
  }
  return {
    account_id: accountId,
    read_id: readId,
    verdicts,
    stated_pesos: stated,
    app_value_clp: appValue,
    difference_clp: difference,
    difference_pct: difference == null || appValue === 0 ? null : Math.round((difference / appValue) * 10_000) / 100,
    ledger_last_contribution_month: ledgerLast.m,
    provisional_fee: provisionalFee,
  };
}

type StatedRead = { read_at: string; stated_pesos: number; last_contribution_month: string | null };

function statedCuotasOf(r: StatedRead): StatedCuotas {
  const priceDay = afcSaldoPriceDay(chileWallClockAt(new Date(r.read_at)).ymd);
  return { price_day: priceDay, pesos: r.stated_pesos, unit_value: afcValorCuotaOn(priceDay), contribution_month: r.last_contribution_month };
}

/** The newest stated balance read before `readId` that the AFC priced on an earlier day; null when none. */
function readPricedEarlier(accountId: number, readId: number, priceDay: string): StatedCuotas | null {
  const rows = db
    .prepare(
      `SELECT read_at, stated_pesos, last_contribution_month FROM unemployment_fund_reads
        WHERE account_id = ? AND id < ? AND stated_pesos IS NOT NULL ORDER BY read_at DESC, id DESC`
    )
    .iterate(accountId, readId) as IterableIterator<StatedRead>;
  for (const r of rows) {
    if (afcSaldoPriceDay(chileWallClockAt(new Date(r.read_at)).ymd) < priceDay) return statedCuotasOf(r);
  }
  return null;
}

function bookProvisionalFee(accountId: number, readId: number, readYmd: string, read: StatedCuotas, ledgerMonth: string | null): UnemploymentFundBalanceApplyDetails["provisional_fee"] {
  const earlier = readPricedEarlier(accountId, readId, read.price_day);
  if (earlier == null) return null;
  const step = provisionalFeeStep({ read, earlier, ledger_cuotas: afpCuotasCumulativeThroughDate(accountId, readYmd), ledger_month: ledgerMonth });
  return step == null ? null : insertProvisionalFee(accountId, readId, step, earlier, read);
}

export function unemploymentFundConditionKey(check: UnemploymentFundVerdict["check"], accountId: number): string {
  return check === "cuotas" ? `unemployment-fund:${accountId}` : `unemployment-fund-month:${accountId}`;
}

/** The day whose valor cuota the AFC's saldo read on `readYmd` is priced at. */
export function afcSaldoPriceDay(readYmd: string): string {
  let day = readYmd;
  for (let i = 0; i < AFC_SALDO_PRICE_LAG_BUSINESS_DAYS; i++) {
    const prior = priorChileBusinessDayYmd(day);
    if (prior == null) throw new Error(`unemployment fund: no Chile business day before ${day}`);
    day = prior;
  }
  return day;
}

function afcValorCuotaOn(day: string): number {
  assertFundSeriesClp(AFC_CIC_SERIES_KEY, "afcValorCuotaOn");
  const row = db.prepare(`SELECT unit_value FROM fund_unit_daily WHERE series_key = ? AND day = ?`).get(AFC_CIC_SERIES_KEY, day) as { unit_value: number } | undefined;
  if (row == null || !(row.unit_value > 0)) throw new Error(`unemployment fund: no ${AFC_CIC_SERIES_KEY} valor cuota on ${day}`);
  return row.unit_value;
}

function judgeCuotas(accountId: number, readId: number, readYmd: string, statedPesos: number): UnemploymentFundVerdict {
  const priceDay = afcSaldoPriceDay(readYmd);
  const unitValue = afcValorCuotaOn(priceDay);
  const statedCuotas = statedPesos / unitValue;
  const ledgerCuotas = afpCuotasCumulativeThroughDate(accountId, readYmd) + provisionalFeeCuotasAt(accountId, readYmd);
  const raw = ledgerCuotas - statedCuotas;
  const status = Math.abs(raw) <= AFC_CUOTAS_BAND_REL * Math.abs(ledgerCuotas) ? "ok" : "mismatch";
  const verdict = record(accountId, readId, "cuotas", statedCuotas, ledgerCuotas, status === "ok" ? 0 : raw, (a, b) =>
    Math.abs(a - b) <= AFC_SAME_DIFFERENCE_REL * Math.abs(b)
  );
  return settle(verdict, () => ({
    title: "AFC balance differs from the app",
    body:
      `The AFC states $${statedPesos} on ${readYmd}, ${statedCuotas.toFixed(4)} cuotas at ${unitValue} (the valor cuota of ${priceDay}); the ledger holds without provisional commission ` +
      `${ledgerCuotas.toFixed(4)} (ledger minus AFC = ${verdict.diff.toFixed(4)} cuotas), about the same over ${verdict.streak} reads ` +
      `(a contribution or withdrawal missing from the ledger, or commission beyond the next cartola's true-up).`,
  }));
}

function judgeContributionMonth(accountId: number, readId: number, fundMonth: string, ledgerMonth: string): UnemploymentFundVerdict {
  const fundIdx = monthIndex(fundMonth);
  const ledgerIdx = monthIndex(ledgerMonth);
  const months = fundIdx - ledgerIdx;
  const verdict = record(accountId, readId, "contribution_month", fundIdx, ledgerIdx, months, (a, b) => a === b);
  const gap =
    months > 0
      ? `${months} month(s) the ledger lacks: the certificate was not imported`
      : `the ledger is ${Math.abs(months)} month(s) ahead of the AFC`;
  return settle(verdict, () => ({
    title: "AFC credited month differs from the app",
    body: `The AFC's last credited contribution is ${fundMonth}; the ledger's newest is ${ledgerMonth} (${gap}), over ${verdict.streak} reads.`,
  }));
}

/** Months since year 0, for differences between two `YYYY-MM`. */
function monthIndex(ym: string): number {
  return Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
}

function record(
  accountId: number,
  readId: number,
  check: UnemploymentFundVerdict["check"],
  stated: number,
  app: number,
  diff: number,
  same: (a: number, b: number) => boolean
): UnemploymentFundVerdict {
  const status = diff === 0 ? "ok" : "mismatch";
  const previous = db
    .prepare(
      `SELECT status, diff, streak FROM unemployment_fund_verdicts
        WHERE account_id = ? AND check_kind = ? AND read_id < ? ORDER BY read_id DESC LIMIT 1`
    )
    .get(accountId, check, readId) as { status: string; diff: number; streak: number } | undefined;
  const streak = nextMismatchStreak(diff, previous ?? null, same);
  db.prepare(
    `INSERT INTO unemployment_fund_verdicts (read_id, check_kind, account_id, stated, app, diff, status, streak)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(readId, check, accountId, stated, app, diff, status, streak);
  return { account_id: accountId, check, stated, app, diff, status, streak, notified: false, resolved: 0 };
}

function settle(verdict: UnemploymentFundVerdict, message: () => { title: string; body: string }): UnemploymentFundVerdict {
  return { ...verdict, ...settleDifference(unemploymentFundConditionKey(verdict.check, verdict.account_id), verdict, message) };
}

/**
 * Newest AFC contribution period (YYYY-MM) in the ledger — `pension_contribution_periods` over
 * the account on the AFC series; null without such an account (demo) or contributions.
 */
export function latestUnemploymentFundContributionPeriod(): string | null {
  const row = db
    .prepare(
      `SELECT MAX(p.period_month) AS period
         FROM pension_contribution_periods p
         JOIN movements m ON m.id = p.movement_id
         JOIN accounts a ON a.id = m.account_id
        WHERE a.fund_series_key = ?`
    )
    .get(AFC_CIC_SERIES_KEY) as { period: string | null } | undefined;
  return row?.period ?? null;
}

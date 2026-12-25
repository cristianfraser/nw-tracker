/**
 * I6 (docs/invariants.md): a group's P/L is the same whichever grain reads it. The daily series
 * (`dailySeries.ts`) and the monthly consolidation (`groupMonthlyPerfConsolidation.ts`) both read
 * P/L as Δvalue − flow (`periodPl`), but each builds its own flows: the daily grid buckets every
 * deposit event on its day, the monthly rows sum them per month. With I4 holding the month-end
 * values together, a closed month whose days' P/L do not add up to its monthly row is a flow one
 * grain counts and the other does not (a flow dated outside its month on the grid, a member that
 * enters the sum with no flow).
 *
 * Once per Chile day, after the first full warm (`dashboardCacheWarmer.ts`), for every warmed
 * unit and every group a Rentabilidad table reads (`rentabilidadGroupSlugs`) and every Pasivos
 * group. A debt member's first months are set aside: from the month of its first daily value
 * through the month of its first monthly row. The monthly rows open a debt with a row that has no
 * prior close — a loan's P/L that month is 0 by convention, while its days after the disbursement
 * carry the UF move and interest, and a card's first row carries its cost since its opening, which
 * the days put in the month before when it opened late in one (docs/invariant-checks-plan.md §7c).
 * The daily side is built uncached and reduced to month sums at once (a full-history payload per
 * scope would stay on the heap), one scope at a time with requests going first. A closed month is
 * judged only when every one of its days has a P/L (a month a group starts in has days before its
 * first value); the current month never. A month whose monthly P/L is empty because a member is left out of
 * returns whole (`valuationIncomplete.ts`) is judged as a P/L of zero: the days must add nothing of it either. Tolerance: two of the unit's coins (the sums are
 * unrounded; on the synthetic data they agree to 1e-9). A difference notifies once the same
 * difference stood for two days (`settleStoredStreak`, key `pl-identity:<unit>`; the streak is
 * stored, so a restart continues it, and a check run again the same day counts once). Never on the demo.
 */
import { expandYearMonthsInclusive } from "nw-tracker-contracts/formats/months";
import { accountIsDebt } from "./accountProfile.js";
import { whenNoApiRequestsInFlight } from "./apiRequestsInFlight.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { getBucketDailySeries } from "./dailySeries.js";
import { db } from "./db.js";
import { settleStoredStreak } from "./differenceStreak.js";
import { getGroupConsolidatedMonthlyRows } from "./groupConsolidatedTables.js";
import { monthlyPerfForAccountId } from "./groupMonthlyPerfConsolidation.js";
import { zeroCloseEps } from "./perfKernel.js";
import { rentabilidadGroupSlugs } from "./rentabilidadDailyWarm.js";
import { returnLeavesOutWhole } from "./valuationIncomplete.js";
import { listAccountsForGroupTab, type TsUnit } from "./valuationTimeseries.js";

export type PlIdentityDifference = { scope: string; month: string; daily: number; monthly: number };

export type PlIdentityVerdict = {
  unit: TsUnit;
  /** Closed months compared, over every scope. */
  checked: number;
  /** Every closed month that differs, by scope then month. */
  differences: PlIdentityDifference[];
};

/** Each month's Σ of daily P/L; a month with a day without one is `partial`. */
export function dailyPlByMonth(points: readonly { as_of_date: string; pl: number | null }[]): Map<string, { sum: number; partial: boolean }> {
  const out = new Map<string, { sum: number; partial: boolean }>();
  for (const p of points) {
    const month = p.as_of_date.slice(0, 7);
    const m = out.get(month) ?? { sum: 0, partial: false };
    if (p.pl == null) m.partial = true;
    else m.sum += p.pl;
    out.set(month, m);
  }
  return out;
}

/** Compares one scope's closed months on both grains. Pure. */
export function comparePlGrains(
  unit: TsUnit,
  scope: string,
  daily: ReadonlyMap<string, { sum: number; partial: boolean }>,
  monthly: readonly { as_of_date: string; nominal_pl: number | null }[],
  today: string,
  exempt: ReadonlySet<string> = new Set(),
  /** Whether a member is left out of returns whole on the day of a monthly row: only then may its P/L be empty. */
  leavesOutWhole: (ymd: string) => boolean = () => false
): { checked: number; differences: PlIdentityDifference[] } {
  const currentMonth = today.slice(0, 7);
  const tolerance = 2 * zeroCloseEps(unit);
  const differences: PlIdentityDifference[] = [];
  let checked = 0;
  for (const row of monthly) {
    const month = row.as_of_date.slice(0, 7);
    if (month >= currentMonth || exempt.has(month)) continue;
    const d = daily.get(month);
    if (d == null || d.partial) continue;
    if (row.nominal_pl == null && !leavesOutWhole(row.as_of_date)) {
      throw new Error(`P/L identity: ${scope} ${month} has days with a P/L and no monthly P/L`);
    }
    const monthlyPl = row.nominal_pl ?? 0;
    checked += 1;
    if (Math.abs(d.sum - monthlyPl) >= tolerance) differences.push({ scope, month, daily: d.sum, monthly: monthlyPl });
  }
  return { checked, differences };
}

/** One scope's comparison, the daily series built uncached and dropped once reduced. */
function checkScope(slug: string, unit: TsUnit, today: string): { checked: number; differences: PlIdentityDifference[] } {
  const accounts = listAccountsForGroupTab(slug).filter((r) => r.account_id > 0);
  if (accounts.length === 0) return { checked: 0, differences: [] };
  const debtIds = new Set(accounts.filter((a) => accountIsDebt(a.account_id)).map((a) => a.account_id));
  const series = getBucketDailySeries(accounts, { unit, days: 0, includeAccounts: debtIds.size > 0 });
  const exempt = new Set<string>();
  for (const line of series.accounts ?? []) {
    if (!debtIds.has(line.account_id)) continue;
    const firstValue = line.values.findIndex((v) => v != null);
    const monthly = monthlyPerfForAccountId(line.account_id, unit)?.monthly ?? [];
    const firstRow = monthly.reduce<string | null>((min, r) => (min == null || r.as_of_date < min ? r.as_of_date : min), null);
    if (firstValue < 0 || firstRow == null) continue;
    const point = series.points[firstValue];
    if (point == null) throw new Error(`P/L identity: ${slug} account ${line.account_id} has a value past the series' days`);
    const from = point.as_of_date.slice(0, 7);
    for (const m of expandYearMonthsInclusive(from < firstRow.slice(0, 7) ? from : firstRow.slice(0, 7), firstRow.slice(0, 7))) exempt.add(m);
  }
  const daily = dailyPlByMonth(series.points);
  return comparePlGrains(unit, slug, daily, getGroupConsolidatedMonthlyRows(slug, unit), today, exempt, (ymd) =>
    accounts.some((a) => returnLeavesOutWhole(a.account_id, ymd))
  );
}

/** The Rentabilidad groups and the Pasivos groups, each once. */
function plIdentityScopes(): string[] {
  const liabilityGroups = (
    db.prepare(`SELECT slug FROM portfolio_groups WHERE group_kind = 'liability_group' ORDER BY id`).all() as { slug: string }[]
  ).map((r) => r.slug);
  return [...new Set([...rentabilidadGroupSlugs(), ...liabilityGroups])];
}

const lastCheckedDay = new Map<TsUnit, string>();

/** What a difference is across days: every differing scope and month with both figures, to the coin. */
function differenceSignature(v: PlIdentityVerdict): string {
  const coin = zeroCloseEps(v.unit);
  return v.differences.map((x) => `${x.scope}|${x.month}|${Math.round(x.daily / coin)}|${Math.round(x.monthly / coin)}`).join(";");
}

/** Checks every scope in one unit and settles its condition. */
export async function checkPlIdentity(unit: TsUnit, today: string = chileCalendarTodayYmd()): Promise<PlIdentityVerdict> {
  const verdict: PlIdentityVerdict = { unit, checked: 0, differences: [] };
  for (const slug of plIdentityScopes()) {
    await whenNoApiRequestsInFlight();
    const r = checkScope(slug, unit, today);
    verdict.checked += r.checked;
    verdict.differences.push(...r.differences);
  }
  const message = () => ({
    title: "Daily and monthly P/L disagree",
    body:
      `In ${unit.toUpperCase()}, ${verdict.differences.length} closed month(s) of ${verdict.checked} have days whose P/L does ` +
      `not add up to the month's, on two days in a row; first: ` +
      verdict.differences
        .slice(0, 3)
        .map((x) => `${x.scope} ${x.month} days ${x.daily.toFixed(2)} vs month ${x.monthly.toFixed(2)}`)
        .join("; ") +
      ". A flow is counted on one grain and not the other.",
  });
  settleStoredStreak(`pl-identity:${unit}`, differenceSignature(verdict), message, today);
  return verdict;
}

/** {@link checkPlIdentity} once per Chile day and unit; null when the unit was checked today. */
export async function checkPlIdentityOncePerDay(unit: TsUnit): Promise<PlIdentityVerdict | null> {
  const today = chileCalendarTodayYmd();
  if (lastCheckedDay.get(unit) === today) return null;
  const verdict = await checkPlIdentity(unit, today);
  lastCheckedDay.set(unit, today);
  return verdict;
}

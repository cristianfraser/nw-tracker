/**
 * I4 (docs/invariants.md): the home net-worth chart agrees with itself across grains. The monthly
 * overview values each month-end as Σ of the accounts' marks read directly (`slugMarkTotalsAtDatesClp`),
 * the daily overview reads the per-account mark store (`accountMarkDailyCache.ts`), which keeps its
 * past days across writes and trims them by the change log; a mark store that kept a day it should
 * have trimmed shows here as a past month-end where the two disagree.
 *
 * Run after each full cache warm, on the payloads the warm left cached (the page bundle's monthly
 * overview, the overview-daily window), for every warmed unit. Only past month-ends are compared
 * (today moves with live quotes); net worth and the invested line, to two of the unit's coins (the
 * parity test's tolerance). A difference notifies once the same difference stood for two warms
 * (`settleDifference`, key `series-identity:<unit>`); the streak lives in memory, so a restart
 * starts it again. Never on the demo.
 */
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { getDashboardOverviewDaily } from "./dashboardOverviewDaily.js";
import { settleDifference } from "./differenceStreak.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { zeroCloseEps } from "./perfKernel.js";
import type { TsUnit } from "./valuationTimeseries.js";

const PAIRS = [
  ["net_worth", "total_nw"],
  ["invested", "invested"],
] as const;

export type SeriesIdentityDifference = { date: string; line: string; daily: number | null; monthly: number | null };

export type SeriesIdentityVerdict = {
  unit: TsUnit;
  checked: number;
  /** Every shared past month-end line that differs, oldest first. */
  differences: SeriesIdentityDifference[];
};

type MonthlyPoint = { as_of_date: unknown } & Record<string, unknown>;
type DailyPoint = { as_of_date: string } & Record<string, unknown>;

/** Compares the two overviews at every shared month-end before `today`. Pure. */
export function compareOverviewGrains(
  unit: TsUnit,
  monthly: readonly MonthlyPoint[],
  daily: readonly DailyPoint[],
  today: string
): SeriesIdentityVerdict {
  const byDay = new Map(daily.map((p) => [p.as_of_date, p]));
  const tolerance = 2 * zeroCloseEps(unit);
  const differences: SeriesIdentityDifference[] = [];
  let checked = 0;
  for (const m of monthly) {
    const date = String(m.as_of_date);
    if (date >= today) continue;
    const d = byDay.get(date);
    if (d == null) continue;
    checked += 1;
    for (const [dailyKey, monthlyKey] of PAIRS) {
      const dv = numberOrNull(d[dailyKey], `daily ${dailyKey} on ${date}`);
      const mv = numberOrNull(m[monthlyKey], `monthly ${monthlyKey} on ${date}`);
      const same = dv == null || mv == null ? dv === mv : Math.abs(dv - mv) < tolerance;
      if (!same) differences.push({ date, line: dailyKey, daily: dv, monthly: mv });
    }
  }
  return { unit, checked, differences };
}

function numberOrNull(v: unknown, what: string): number | null {
  if (v == null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`series identity: ${what} is ${JSON.stringify(v)}`);
  return v;
}

const previous = new Map<TsUnit, { signature: string; streak: number }>();

/** The streak a verdict continues: 0 when it agrees, +1 when the previous warm differed the same way, else 1. */
export function nextSeriesStreak(signature: string, prior: { signature: string; streak: number } | null): number {
  if (signature === "") return 0;
  return prior != null && prior.signature === signature ? prior.streak + 1 : 1;
}

/** What a difference is across warms: every differing date and line with both figures, to the coin. */
function differenceSignature(v: SeriesIdentityVerdict): string {
  const coin = zeroCloseEps(v.unit);
  const at = (n: number | null) => (n == null ? "null" : String(Math.round(n / coin)));
  return v.differences.map((x) => `${x.date}|${x.line}|${at(x.daily)}|${at(x.monthly)}`).join(";");
}

/** Checks one unit on the cached payloads and settles its condition. */
export async function checkSeriesIdentity(unit: TsUnit, overviewDays: number): Promise<SeriesIdentityVerdict> {
  const bundle = await buildDashboardPageBundle(unit);
  const daily = getDashboardOverviewDaily(unit, overviewDays);
  const verdict = compareOverviewGrains(unit, bundle.ts.overview.points as MonthlyPoint[], daily.points, chileCalendarTodayYmd());
  const status = verdict.differences.length === 0 ? "ok" : "mismatch";
  const signature = differenceSignature(verdict);
  const streak = nextSeriesStreak(signature, previous.get(unit) ?? null);
  previous.set(unit, { signature, streak });
  const key = `series-identity:${unit}`;
  settleDifference(key, { status, streak }, () => ({
    title: "Net-worth chart disagrees with itself",
    body:
      `In ${unit.toUpperCase()}, the monthly and the daily net-worth chart differ at ${verdict.differences.length} past ` +
      `month-end line(s) of ${verdict.checked}, for two warms in a row; first: ` +
      verdict.differences
        .slice(0, 3)
        .map((x) => `${x.date} ${x.line} daily ${x.daily ?? "—"} vs monthly ${x.monthly ?? "—"}`)
        .join("; ") +
      ". The per-account mark store may hold a stale day.",
  }));
  return verdict;
}

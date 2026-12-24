/**
 * The named stretches of the demo's life its report compares (demoVisitReport.ts), oldest first; each
 * ends where the next starts. Add one by hand for a release whose effect is worth measuring: with
 * several releases a day, one period per release would hold too few visits to say anything.
 *
 * `start` is a UTC hour, as the endpoint totals are stored by hour: the first full hour after the
 * deploy went live. The time between the first and the last deploy of a change that shipped in steps
 * is its own period with `rollout`, which is shown but never compared with.
 */
export type DemoPeriod = { name: string; start: string; rollout?: true };

export const DEMO_PERIODS: readonly DemoPeriod[] = [
  { name: "before the speed fixes", start: "2026-11-21T00:00:00.000Z" },
  // fafd2276c live 2026-12-21 06:37 UTC, ba817e1c4 live 2026-12-22 04:07 UTC.
  { name: "speed fixes, rolling out", start: "2026-12-21T06:00:00.000Z", rollout: true },
  { name: "speed fixes", start: "2026-12-22T05:00:00.000Z" },
];

const HOUR_START = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/;

/** The latest period and the one it is compared with: the last before it that is not a rollout. */
export function comparedPeriods(periods: readonly DemoPeriod[]): { current: DemoPeriod; baseline: DemoPeriod | null } {
  periods.forEach((p, i) => {
    if (!HOUR_START.test(p.start)) throw new Error(`demo period «${p.name}»: start ${p.start} is not a UTC hour`);
    const before = periods[i - 1];
    if (before && before.start >= p.start) throw new Error(`demo period «${p.name}» does not start after «${before.name}»`);
  });
  const current = periods.at(-1);
  if (!current) throw new Error("no demo periods");
  return { current, baseline: periods.slice(0, -1).filter((p) => !p.rollout).at(-1) ?? null };
}

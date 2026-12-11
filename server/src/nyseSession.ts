import { isNyseTradingDay, priorNyseSessionYmd } from "./marketHolidays.js";

const NY_TZ = "America/New_York";

export type NyseWallClock = {
  ymd: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
};

const nyseWallClockFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: NY_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
  hour12: false,
});

/** Memoized per UTC minute, like `chileWallClockAt` (minute resolution, whole-hour offsets). */
const nyseWallClockByMinute = new Map<number, NyseWallClock>();

export function nyseWallClock(now: Date = new Date()): NyseWallClock {
  const minute = Math.floor(now.getTime() / 60_000);
  if (!Number.isFinite(minute)) return nyseWallClockUncached(now);
  let clock = nyseWallClockByMinute.get(minute);
  if (!clock) {
    if (nyseWallClockByMinute.size >= 4096) nyseWallClockByMinute.clear();
    clock = nyseWallClockUncached(now);
    nyseWallClockByMinute.set(minute, clock);
  }
  return { ...clock };
}

function nyseWallClockUncached(now: Date): NyseWallClock {
  const parts = nyseWallClockFormatter.formatToParts(now);
  const g = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value;
  const y = g("year");
  const m = g("month");
  const d = g("day");
  const h = g("hour");
  const min = g("minute");
  const wd = g("weekday");
  if (!y || !m || !d || h == null || min == null) {
    throw new Error("Could not read NY wall clock");
  }
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    ymd: `${y}-${m}-${d}`,
    year: parseInt(y, 10),
    month: parseInt(m, 10),
    day: parseInt(d, 10),
    hour: parseInt(h, 10),
    minute: parseInt(min, 10),
    weekday: weekdayMap[wd ?? ""] ?? 0,
  };
}

/** Unix seconds → `YYYY-MM-DD` in America/New_York (for Yahoo daily bars). */
export function nyseYmdFromUnix(sec: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: NY_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(sec * 1000));
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  if (!y || !m || !d) throw new Error("nyseYmdFromUnix failed");
  return `${y}-${m}-${d}`;
}

/** Current NYSE session label: last trading day on or before NY today. */
export function nyseSessionYmd(now: Date = new Date()): string {
  const ny = nyseWallClock(now);
  if (isNyseTradingDay(ny.ymd)) return ny.ymd;
  let cur = ny.ymd;
  for (let i = 0; i < 12; i++) {
    const [y, m, d] = cur.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d! - 1));
    cur = dt.toISOString().slice(0, 10);
    if (isNyseTradingDay(cur)) return cur;
  }
  return ny.ymd;
}

/** Regular cash session close 16:00 America/New_York (4pm ET). */
export function isAfterNyseRegularClose(now: Date = new Date()): boolean {
  const ny = nyseWallClock(now);
  if (!isNyseTradingDay(ny.ymd)) return false;
  return ny.hour > 16 || (ny.hour === 16 && ny.minute >= 5);
}

/** NYSE regular session has not started yet (before 9:30 ET on a trading day). */
export function isBeforeNyseRegularOpen(now: Date = new Date()): boolean {
  const ny = nyseWallClock(now);
  if (!isNyseTradingDay(ny.ymd)) return false;
  return ny.hour < 9 || (ny.hour === 9 && ny.minute < 30);
}

/** Regular cash session 9:30–16:05 America/New_York on a scheduled trading day. */
export function isNyseRegularSessionOpen(now: Date = new Date()): boolean {
  const ny = nyseWallClock(now);
  if (!isNyseTradingDay(ny.ymd)) return false;
  if (isBeforeNyseRegularOpen(now)) return false;
  return !isAfterNyseRegularClose(now);
}

/**
 * NYSE session whose close (or live quote) the marquee shows when not in regular hours.
 */
export function nyseDisplaySessionYmd(now: Date = new Date()): string {
  const ny = nyseWallClock(now);
  if (!isNyseTradingDay(ny.ymd)) return nyseSessionYmd(now);
  if (isBeforeNyseRegularOpen(now)) {
    const prior = priorNyseSessionYmd(ny.ymd);
    if (prior == null) throw new Error(`no NYSE session before ${ny.ymd}`);
    return prior;
  }
  return ny.ymd;
}

export function utcTodayYmd(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

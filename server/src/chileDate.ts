/** Chile wall clock (America/Santiago) for sync scheduling. */
export type ChileWallClock = {
  ymd: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** `YYYY-MM` */
  monthKey: string;
};

// Intl.DateTimeFormat construction costs ~20µs and these helpers run in hot per-line/per-month
// loops (dashboard builds call them tens of thousands of times) — build each formatter once.
const wallClockFormatterByTimeZone = new Map<string, Intl.DateTimeFormat>();

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = wallClockFormatterByTimeZone.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    wallClockFormatterByTimeZone.set(timeZone, fmt);
  }
  return fmt;
}

const chileDateOnlyFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Wall clocks have minute resolution and both zones' offsets are whole hours, so every instant of
 * one UTC minute reads the same clock: memoized per minute (hot — every today/fx reader asks).
 */
const chileWallClockByMinute = new Map<number, ChileWallClock>();

export function chileWallClockAt(now: Date): ChileWallClock {
  const minute = Math.floor(now.getTime() / 60_000);
  if (!Number.isFinite(minute)) return chileWallClockAtUncached(now);
  let clock = chileWallClockByMinute.get(minute);
  if (!clock) {
    if (chileWallClockByMinute.size >= 4096) chileWallClockByMinute.clear();
    clock = chileWallClockAtUncached(now);
    chileWallClockByMinute.set(minute, clock);
  }
  return { ...clock };
}

function chileWallClockAtUncached(now: Date): ChileWallClock {
  const parts = wallClockFormatter("America/Santiago").formatToParts(now);
  const g = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value;
  const y = g("year");
  const m = g("month");
  const d = g("day");
  const h = g("hour");
  const min = g("minute");
  if (!y || !m || !d || h == null || min == null) {
    throw new Error("Could not read Chile wall clock");
  }
  const year = parseInt(y, 10);
  const month = parseInt(m, 10);
  const day = parseInt(d, 10);
  const hour = parseInt(h, 10);
  const minute = parseInt(min, 10);
  return {
    ymd: `${y}-${m}-${d}`,
    year,
    month,
    day,
    hour,
    minute,
    monthKey: `${y}-${m}`,
  };
}

export function chileWallClockNow(): ChileWallClock {
  return chileWallClockAt(new Date());
}

/** Calendar `YYYY-MM-DD` in America/Santiago (DST-safe via Intl). */
/** Calendar add in UTC (safe for `YYYY-MM-DD` portfolio dates; not wall-clock DST edges). */
export function chileCalendarAddDays(ymd: string, deltaDays: number): string {
  const parts = ymd.split("-").map((x) => parseInt(x, 10));
  const y = parts[0];
  const m = parts[1];
  const d = parts[2];
  if (!y || !m || !d || !Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    throw new Error(`Invalid YMD: ${ymd}`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

/**
 * Instant when wall clock in `timeZone` reads `ymd` HH:mm (DST-safe via Intl refinement).
 */
export function dateAtTimeZoneWallClock(
  ymd: string,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const [y, m, d] = ymd.split("-").map((x) => parseInt(x, 10));
  if (!y || !m || !d || !Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    throw new Error(`Invalid YMD: ${ymd}`);
  }
  let ms = Date.UTC(y, m - 1, d, hour, minute);
  for (let i = 0; i < 10; i++) {
    const parts = wallClockFormatter(timeZone).formatToParts(new Date(ms));
    const g = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value;
    const wy = g("year");
    const wmo = g("month");
    const wd = g("day");
    const wh = g("hour");
    const wmin = g("minute");
    if (!wy || !wmo || !wd || wh == null || wmin == null) break;
    const wallYmd = `${wy}-${wmo}-${wd}`;
    const wallHour = parseInt(wh, 10);
    const wallMin = parseInt(wmin, 10);
    if (wallYmd === ymd && wallHour === hour && wallMin === minute) return new Date(ms);
    const targetMins = hour * 60 + minute;
    const wallMins = wallHour * 60 + wallMin;
    let dayDiff = 0;
    if (wallYmd < ymd) dayDiff = 1;
    else if (wallYmd > ymd) dayDiff = -1;
    ms += (targetMins - wallMins + dayDiff * 24 * 60) * 60_000;
  }
  return new Date(ms);
}

/**
 * The instant a Chile wall clock reading names: «YYYY-MM-DD HH:MM[:SS]» (or with a «T»), as the
 * receipts and mails print it — no offset, the zone's own (DST-aware) one applies. Throws on any
 * other shape.
 */
export function chileWallTimeToInstant(wall: string): Date {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(wall.trim());
  if (!m) throw new Error(`not a Chile wall time: «${wall}»`);
  const at = dateAtTimeZoneWallClock(m[1]!, Number(m[2]), Number(m[3]), "America/Santiago");
  return new Date(at.getTime() + Number(m[4] ?? 0) * 1000);
}

const chileMinuteFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** An instant as the Chile wall clock reads it: «YYYY-MM-DD HH:MM». */
export function chileMinuteLabel(at: Date): string {
  const parts = chileMinuteFormatter.formatToParts(at);
  const g = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value;
  const y = g("year"), mo = g("month"), d = g("day"), h = g("hour"), mi = g("minute");
  if (!y || !mo || !d || !h || !mi) throw new Error("Could not format Chile time");
  return `${y}-${mo}-${d} ${h}:${mi}`;
}

let todayYmdCache: { atSecond: number; ymd: string } | null = null;

export function chileCalendarTodayYmd(): string {
  const atSecond = Math.floor(Date.now() / 1000);
  if (todayYmdCache?.atSecond === atSecond) return todayYmdCache.ymd;
  const parts = chileDateOnlyFormatter.formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  if (!y || !m || !d) {
    throw new Error("Could not format Chile date");
  }
  const ymd = `${y}-${m}-${d}`;
  todayYmdCache = { atSecond, ymd };
  return ymd;
}

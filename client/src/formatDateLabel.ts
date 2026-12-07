/**
 * Language-aware date labels.
 *
 * Convention: numeric dates in the app are always ISO `YYYY-MM-DD` (and
 * timestamps `YYYY-MM-DD HH:MM`) — unambiguous in any language, so they never
 * localize. Only month NAMES follow the UI language preference (es | en).
 *
 * Month helpers read `i18n.language` at call time; a language switch
 * re-renders the tree, so — same rule as format.ts / t() — do not cache their
 * output in `useMemo`/state without the language in the deps.
 *
 * Pure string parsing, no `Date` construction: the input `YYYY-MM(-DD)` is a
 * calendar label and must not shift with the browser timezone.
 */
import i18n from "./i18n";

const MONTHS_SHORT_ES = [
  "ene",
  "feb",
  "mar",
  "abr",
  "may",
  "jun",
  "jul",
  "ago",
  "sep",
  "oct",
  "nov",
  "dic",
] as const;

const MONTHS_SHORT_EN = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * `2026-10-30` → `30 vie` / `30 Fri`: a day under its month's heading (the checking statement's rows
 * on a phone), the month and year already said above it. The weekday is the calendar date's (UTC
 * arithmetic, no timezone shift).
 */
export function formatDayWeekdayLabel(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd.trim());
  if (!m) throw new Error(`formatDayWeekdayLabel: not an ISO date: ${ymd}`);
  const weekday = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${Number(m[3])} ${i18n.t(`common.weekdayShort.${weekday}`)}`;
}

/**
 * `2026-12-07` → `lun` / `Mon`: the day's weekday as the month grids head their columns
 * (`common.weekdayShort`; the calendar's day column).
 */
export function formatWeekdayShort(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd.trim());
  if (!m) throw new Error(`formatWeekdayShort: not an ISO date: ${ymd}`);
  const weekday = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return i18n.t(`common.weekdayShort.${weekday}`);
}

function monthShort(month1: number): string {
  const months = i18n.language === "en" ? MONTHS_SHORT_EN : MONTHS_SHORT_ES;
  return months[month1 - 1]!;
}

/**
 * `2026-12` → `dic 2026` / `Dec 2026` (tables, month pickers, modal titles). A full
 * `2026-12-31` labels its month the same way.
 */
export function formatYearMonthLabel(ym: string): string {
  const [y, m] = ym.split("-");
  const mo = Number(m);
  if (!Number.isFinite(mo) || mo < 1 || mo > 12) return ym;
  return `${monthShort(mo)} ${y}`;
}

/** `2026-12` (or `2026-12-31`) → `dic` / `Dec`: the month alone, where the year is evident (bar labels). */
export function formatMonthShortLabel(ym: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(ym.trim());
  if (!m) return ym;
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return ym;
  return monthShort(mo);
}

/** `2026-12-31` (or `2026-12`) → `dic 26` / `Dec 26` (chart X-axis ticks, tooltips). */
export function formatMonthYearShortLabel(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(dateStr.trim());
  if (!m) return dateStr;
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return dateStr;
  return `${monthShort(mo)} ${m[1]!.slice(2)}`;
}

/** `2026-12-16` → `dic 16` / `Dec 16` (day-grain chart X-axis ticks). */
export function formatDayMonthShortLabel(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd.trim());
  if (!m) return ymd;
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return ymd;
  return `${monthShort(mo)} ${Number(m[3])}`;
}

/** `2026-12-31` → `12-31` (the ISO day without its year, where the year is the surrounding block's: a ruler's range ends). */
export function formatMonthDayIso(ymd: string): string {
  const m = /^\d{4}-(\d{2}-\d{2})/.exec(ymd.trim());
  if (!m) throw new Error(`formatMonthDayIso: not an ISO date: ${ymd}`);
  return m[1]!;
}

/**
 * `2026-12-10` → `{ day: "10", suffix: "" }` / `{ day: "10", suffix: "th" }` (a day under a month
 * heading: «hasta el 10», «by the 10th»), apart so the number can be set in its own font.
 */
export function dayOfMonthLabelParts(ymd: string): { day: string; suffix: string } {
  const m = /^\d{4}-\d{2}-(\d{2})/.exec(ymd.trim());
  if (!m) throw new Error(`dayOfMonthLabelParts: not an ISO date: ${ymd}`);
  const day = Number(m[1]);
  if (!i18n.language.startsWith("en")) return { day: String(day), suffix: "" };
  const suffix = day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th";
  return { day: String(day), suffix };
}

/** Local-time `YYYY-MM-DD HH:MM` for timestamps (notifications, sync log). Language-independent. */
export function formatDateTimeLabel(d: Date): string {
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function newYorkParts(d: Date): { ymd: string; hm: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return { ymd: `${get("year")}-${get("month")}-${get("day")}`, hm: `${get("hour")}:${get("minute")}` };
}

/**
 * An off-hours trade's time on New York's clock: `HH:MM` on New York's today, `YYYY-MM-DD HH:MM`
 * for a trade held from an earlier day (the pause, the weekend). Language-independent.
 */
export function formatNewYorkTradeTime(tradedAtIso: string, now: Date = new Date()): string {
  const at = new Date(tradedAtIso);
  if (Number.isNaN(at.getTime())) throw new Error(`formatNewYorkTradeTime: not a time: ${tradedAtIso}`);
  const trade = newYorkParts(at);
  return trade.ymd === newYorkParts(now).ymd ? trade.hm : `${trade.ymd} ${trade.hm}`;
}

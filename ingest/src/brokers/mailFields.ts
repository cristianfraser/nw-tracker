/** What the brokers' mails print, read: Spanish dates with no year, Chile's clock, share counts, goal names. */
import { foldAccents, monthFromSpanishName } from "nw-tracker-contracts";

/** Share counts keep their decimals as a string; Racional/Fintual print up to 9. */
export function decimalString(raw: string): string {
  const t = String(raw ?? "").trim();
  // "0,002152366" (comma decimal) vs "24.74186066" (dot decimal, Racional's body).
  if (t.includes(",")) return t.replace(/\./g, "").replace(",", ".");
  return t;
}

/** A Spanish weekday as printed («miércoles») → 0 (Sunday) … 6, or null. */
function spanishWeekday(raw: string): number | null {
  const names = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
  const i = names.indexOf(foldAccents(String(raw ?? "")).trim().toLowerCase());
  return i >= 0 ? i : null;
}

export function ymdOf(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * A printed day and month with no year («el viernes 7 de agosto») as a date: the next such date on
 * or after `fromYmd` (`direction: "on_or_after"`: an expected day, a cancel deadline) or the latest
 * on or before it (`"on_or_before"`: the request's own day, which a mail sent at request time cannot
 * postdate). A printed weekday must be that date's; anything that does not read is null, never a
 * guess. A request mailed on 30 December for «el lunes 4 de enero» is next year's 4 January.
 */
export function yearlessSpanishDate(
  fromYmd: string,
  printed: { day: string; month: string; weekday?: string | null },
  direction: "on_or_after" | "on_or_before"
): string | null {
  const day = Number(printed.day);
  const month = monthFromSpanishName(printed.month);
  if (!Number.isInteger(day) || month == null) return null;
  const fromYear = Number(fromYmd.slice(0, 4));
  let ymd = ymdOf(fromYear, month, day);
  if (direction === "on_or_after" && (ymd == null || ymd < fromYmd)) ymd = ymdOf(fromYear + 1, month, day);
  if (direction === "on_or_before" && (ymd == null || ymd > fromYmd)) ymd = ymdOf(fromYear - 1, month, day);
  if (ymd == null) return null;
  if (printed.weekday) {
    const weekday = spanishWeekday(printed.weekday);
    if (weekday == null || new Date(`${ymd}T00:00:00Z`).getUTCDay() !== weekday) return null;
  }
  return ymd;
}

const chileClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * A Chile wall-clock minute as an instant with its offset (`2026-08-12T10:15:00-04:00`): the one
 * offset of Santiago's two (−03:00, −04:00) under which the instant reads back as that minute. A
 * minute the clock skips (the spring change) is null.
 */
export function chileWallClockIso(ymd: string, hour: number, minute: number): string | null {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  for (const offset of [3, 4]) {
    const instant = new Date(Date.UTC(y, m - 1, d, hour + offset, minute));
    if (chileClock.format(instant) === `${ymd} ${hh}:${mm}`) return `${ymd}T${hh}:${mm}:00-0${offset}:00`;
  }
  return null;
}

/** «Pagamos tu retiro de 🏦 Reserva» → «Reserva»: emoji stripped, whitespace collapsed. */
export function goalNameFromPrinted(raw: string): string {
  return String(raw ?? "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

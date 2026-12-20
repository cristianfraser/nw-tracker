import { formatDateTimeLabel, formatWeekdayShort } from "./formatDateLabel";

/** An ISO instant, or SQLite's «YYYY-MM-DD HH:MM:SS» (UTC, as `app_messages.created_at` stores it). */
export function parseStoredInstant(iso: string): Date {
  return new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
}

/** A stored instant on the viewer's clock («—» for none; the text itself when it is no date). */
export function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  const d = parseStoredInstant(iso);
  return Number.isNaN(d.getTime()) ? iso : formatDateTimeLabel(d);
}

/**
 * A stored instant in a narrow column, on the viewer's clock: `HH:MM` today, the weekday within the
 * last six days, else the ISO day («—» for none).
 */
export function formatWhenShort(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "—";
  const d = parseStoredInstant(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const [day, hm] = formatDateTimeLabel(d).split(" ") as [string, string];
  const today = formatDateTimeLabel(now).split(" ")[0] as string;
  if (day === today) return hm;
  const daysAgo = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
  return daysAgo > 0 && daysAgo < 7 ? formatWeekdayShort(day) : day;
}

/** A stored instant's time of day on the viewer's clock (`HH:MM`; «—» for none), under a day heading. */
export function formatWhenTime(iso: string | null): string {
  if (!iso) return "—";
  const d = parseStoredInstant(iso);
  return Number.isNaN(d.getTime()) ? iso : (formatDateTimeLabel(d).split(" ")[1] as string);
}

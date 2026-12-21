/**
 * SQLite's `datetime('now')` text (`YYYY-MM-DD HH:MM:SS`, UTC, no zone marker): what every
 * `created_at` / `resolved_at` column holds. One writer and one reader, so no caller parses it as
 * local time.
 */
import { chileDayOf } from "nw-tracker-contracts/formats/dates";

export function sqliteUtcText(at: Date): string {
  return at.toISOString().slice(0, 19).replace("T", " ");
}

/** The instant of a stored timestamp; throws on any other text. */
export function dateFromSqliteUtc(text: string): Date {
  const at = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? new Date(`${text.replace(" ", "T")}Z`) : null;
  if (at == null || Number.isNaN(at.getTime())) throw new Error(`not a UTC «YYYY-MM-DD HH:MM:SS» timestamp: «${text}»`);
  return at;
}

/** The Chile calendar day of a stored timestamp. */
export function chileDayOfSqliteUtc(text: string): string {
  return chileDayOf(dateFromSqliteUtc(text));
}

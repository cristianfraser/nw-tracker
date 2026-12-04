import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 418: `person_holiday_calendars` (docs/holiday-calendars-plan.md, wave 4) names the holiday
 * calendars a person's calendar surfaces show. The hook installs the write-log triggers the change log
 * reads, so the calendar payload's cache drops when the set changes.
 */
export function runPersonHolidayCalendars418(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all("person_holiday_calendars") as { name: string }[]).map((c) => c.name);
  if (columns.length === 0) throw new Error("migration 418: person_holiday_calendars does not exist");
  for (const sql of writeLogTriggerSql("person_holiday_calendars", columns, null)) dbi.exec(sql);
}

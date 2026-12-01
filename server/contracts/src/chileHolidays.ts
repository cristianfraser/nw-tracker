import { fileURLToPath } from "node:url";

/**
 * Chile's public holidays, one list (`data/chileHolidays.json`): `{date, key}` per holiday, the key
 * naming it in the client's `calendar.holidays.*`, and the years the list covers. Read by the
 * server's `marketHolidays.ts` (bank days) and the calendar (holiday names).
 */
export const CHILE_HOLIDAYS_PATH = fileURLToPath(new URL("../data/chileHolidays.json", import.meta.url));

export interface ChileHolidaysFile {
  covered_from_year: number;
  covered_through_year: number;
  source: string;
  holidays: { date: string; key: string }[];
}

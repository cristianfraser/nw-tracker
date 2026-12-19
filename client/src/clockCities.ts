import { foldUpper } from "nw-tracker-contracts/formats/text";
import type { DashboardClockDto } from "./types";

/**
 * The cities Settings «Clocks» offers to add: an IANA zone each, and the market (a server `markets`
 * id) a clock there follows by default, where the server has that exchange. The names are i18n
 * (`panelSettings.clocks.cities.<id>`); a clock stores the name as it was added (its `label`, which
 * the person may edit).
 */
export type ClockCity = { id: string; timeZone: string; marketId: string | null };

export const CLOCK_CITIES: readonly ClockCity[] = [
  { id: "santiago", timeZone: "America/Santiago", marketId: "santiago" },
  { id: "new_york", timeZone: "America/New_York", marketId: "nyse" },
  { id: "london", timeZone: "Europe/London", marketId: "london" },
  { id: "tokyo", timeZone: "Asia/Tokyo", marketId: "tokyo" },
  { id: "hong_kong", timeZone: "Asia/Hong_Kong", marketId: "hong_kong" },
  { id: "seoul", timeZone: "Asia/Seoul", marketId: "seoul" },
  { id: "sao_paulo", timeZone: "America/Sao_Paulo", marketId: null },
  { id: "buenos_aires", timeZone: "America/Argentina/Buenos_Aires", marketId: null },
  { id: "lima", timeZone: "America/Lima", marketId: null },
  { id: "bogota", timeZone: "America/Bogota", marketId: null },
  { id: "mexico_city", timeZone: "America/Mexico_City", marketId: null },
  { id: "toronto", timeZone: "America/Toronto", marketId: null },
  { id: "chicago", timeZone: "America/Chicago", marketId: null },
  { id: "denver", timeZone: "America/Denver", marketId: null },
  { id: "los_angeles", timeZone: "America/Los_Angeles", marketId: null },
  { id: "san_francisco", timeZone: "America/Los_Angeles", marketId: null },
  { id: "vancouver", timeZone: "America/Vancouver", marketId: null },
  { id: "honolulu", timeZone: "Pacific/Honolulu", marketId: null },
  { id: "madrid", timeZone: "Europe/Madrid", marketId: null },
  { id: "lisbon", timeZone: "Europe/Lisbon", marketId: null },
  { id: "dublin", timeZone: "Europe/Dublin", marketId: null },
  { id: "paris", timeZone: "Europe/Paris", marketId: null },
  { id: "amsterdam", timeZone: "Europe/Amsterdam", marketId: null },
  { id: "berlin", timeZone: "Europe/Berlin", marketId: null },
  { id: "frankfurt", timeZone: "Europe/Berlin", marketId: null },
  { id: "zurich", timeZone: "Europe/Zurich", marketId: null },
  { id: "milan", timeZone: "Europe/Rome", marketId: null },
  { id: "stockholm", timeZone: "Europe/Stockholm", marketId: null },
  { id: "istanbul", timeZone: "Europe/Istanbul", marketId: null },
  { id: "moscow", timeZone: "Europe/Moscow", marketId: null },
  { id: "johannesburg", timeZone: "Africa/Johannesburg", marketId: null },
  { id: "cairo", timeZone: "Africa/Cairo", marketId: null },
  { id: "dubai", timeZone: "Asia/Dubai", marketId: null },
  { id: "mumbai", timeZone: "Asia/Kolkata", marketId: null },
  { id: "bangkok", timeZone: "Asia/Bangkok", marketId: null },
  { id: "jakarta", timeZone: "Asia/Jakarta", marketId: null },
  { id: "singapore", timeZone: "Asia/Singapore", marketId: null },
  { id: "shanghai", timeZone: "Asia/Shanghai", marketId: null },
  { id: "taipei", timeZone: "Asia/Taipei", marketId: null },
  { id: "sydney", timeZone: "Australia/Sydney", marketId: null },
  { id: "auckland", timeZone: "Pacific/Auckland", marketId: null },
];

/** The cities whose name (in the UI language, `nameOf`) contains the query, accents and case ignored. */
export function searchClockCities(query: string, nameOf: (city: ClockCity) => string): ClockCity[] {
  const q = foldUpper(query);
  return q === "" ? [...CLOCK_CITIES] : CLOCK_CITIES.filter((c) => foldUpper(nameOf(c)).includes(q));
}

/** A row of the Settings list: a stored clock (`id`) or one added since the last save (`key` only). */
export type ClockDraft = {
  key: string;
  id?: number;
  label: string;
  time_zone: string;
  market_id: string | null;
  shown: boolean;
};

export function draftsFromClocks(clocks: readonly DashboardClockDto[]): ClockDraft[] {
  return [...clocks]
    .sort((a, b) => a.position - b.position || a.id - b.id)
    .map((c) => ({ key: `id:${c.id}`, id: c.id, label: c.label, time_zone: c.time_zone, market_id: c.market_id, shown: c.shown }));
}

/** The list with the row at `index` moved one place up (`-1`) or down (`+1`); unchanged at an end. */
export function moveClock<T>(list: readonly T[], index: number, step: -1 | 1): T[] {
  const to = index + step;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  const [row] = next.splice(index, 1);
  if (row === undefined) throw new Error(`moveClock: no row at ${index}`);
  next.splice(to, 0, row);
  return next;
}

/** The PUT body: the whole list in order, each stored row named by its id. */
export function clocksPutBody(drafts: readonly ClockDraft[]): {
  clocks: { id?: number; label: string; time_zone: string; market_id: string | null; shown: boolean }[];
} {
  return {
    clocks: drafts.map((d) => ({
      ...(d.id != null ? { id: d.id } : {}),
      label: d.label,
      time_zone: d.time_zone,
      market_id: d.market_id,
      shown: d.shown,
    })),
  };
}

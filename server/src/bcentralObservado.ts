/**
 * The Banco Central's observado for a foreign currency, in pesos per unit: what the SII converts a
 * persona natural's foreign-currency purchases and sales at («según el tipo de cambio observado de
 * la moneda que se trate, publicado por el Banco Central», Oficio 2573/2022; Oficio 233/2018 for
 * the dollar). The dollar's is `fx_daily_bcentral` (synced by `sbif_usd`, or by `sii_observado` from
 * the SII's table without a Banco Central account), the euro's `eur_daily` (Banco Central's euro,
 * synced by `sbif_eur`). A currency the Banco Central does not publish here throws, naming it —
 * never a market rate in its place. Which row answers a day or a year's end is `observadoRule.ts`.
 */
import { db } from "./db.js";
import { chileHolidaysCoveredFromYear, isChileBankDay } from "./marketHolidays.js";
import { observadoAtYearEnd, observadoBook, observadoInForce, type ObservadoBook, type ObservadoRow } from "./observadoRule.js";
import { requireRateSeriesSynced, type RateSeriesKey } from "./seriesNotSynced.js";

const calendar = { isBankDay: isChileBankDay, calendarFromYear: chileHolidaysCoveredFromYear };
const DOLLAR = { series: "observado_usd" as RateSeriesKey, book: observadoBook(db, "usd", calendar) };
const BOOKS: Readonly<Record<string, typeof DOLLAR>> = {
  usd: DOLLAR,
  eur: { series: "observado_eur", book: observadoBook(db, "eur", calendar) },
};

/** An empty table is a state of the install (`SeriesNotSyncedError`), not a missing day. */
function requireSynced(b: typeof DOLLAR): ObservadoBook {
  if (!b.book.onOrBefore("9999-12-31")) requireRateSeriesSynced(b.series);
  return b.book;
}

/** The observado of `currency` in force on `ymd` ({@link observadoInForce}). */
export function observadoClpOnOrBefore(currency: string, ymd: string): number {
  const b = BOOKS[currency];
  if (!b) {
    throw new Error(`The Banco Central publishes no observado for ${currency.toUpperCase()} in the app — it cannot be priced in pesos`);
  }
  return observadoInForce(requireSynced(b), ymd).clp;
}

/** The dólar observado in force on `ymd`. */
export function dollarObservadoOnOrBefore(ymd: string): number {
  return observadoClpOnOrBefore("usd", ymd);
}

/** The dólar observado `year` closes at ({@link observadoAtYearEnd}): the only reader of a year-end rate. */
export function dollarObservadoAtYearEnd(year: number, todayYmd: string): ObservadoRow & { pending: boolean } {
  return observadoAtYearEnd(requireSynced(DOLLAR), year, todayYmd);
}

/**
 * The Banco Central's observado for a foreign currency, in pesos per unit: what the SII converts a
 * persona natural's foreign-currency purchases and sales at («según el tipo de cambio observado de
 * la moneda que se trate, publicado por el Banco Central», Oficio 2573/2022; Oficio 233/2018 for
 * the dollar). The dollar's is `fx_daily_bcentral` (synced by `sbif_usd`, or by `sii_observado` from the SII's table without a Banco Central account), the euro's `eur_daily`
 * (Banco Central's euro, synced by `sbif_eur`). A currency the Banco Central does not publish
 * here throws, naming it — never a market rate in its place.
 */
import type { ObservadoSubstitution } from "nw-tracker-contracts/dto";
import { db } from "./db.js";
import { isIsoDate } from "nw-tracker-contracts/formats/dates";
import { InputError } from "./inputError.js";
import { insertManualObservado, storedObservadoOn } from "./sbifSyncDb.js";
import { requireRateSeriesSynced } from "./seriesNotSynced.js";

/** Days the observado may lag a date (weekends and holidays carry the last published value). */
export const OBSERVADO_MAX_CARRY_DAYS = 7;

const OBSERVADO_SERIES: Readonly<Record<string, { table: string; column: string; sync: string; name: string }>> = {
  usd: { table: "fx_daily_bcentral", column: "clp_per_usd", sync: "sbif_usd or sii_observado", name: "dólar observado" },
  eur: { table: "eur_daily", column: "clp_per_eur", sync: "sbif_eur", name: "euro observado" },
};

const stmtDollarDateOnOrBefore = db.prepare(`SELECT date FROM fx_daily_bcentral WHERE date <= ? ORDER BY date DESC LIMIT 1`);

const statements = new Map<string, ReturnType<typeof db.prepare>>();

/** The observado of `currency` in force on `ymd` (the last one published on or before it); throws past the carry limit. */
export function observadoClpOnOrBefore(currency: string, ymd: string): number {
  const series = OBSERVADO_SERIES[currency];
  if (!series) {
    throw new Error(`The Banco Central publishes no observado for ${currency.toUpperCase()} in the app — it cannot be priced in pesos`);
  }
  let stmt = statements.get(currency);
  if (!stmt) {
    stmt = db.prepare(`SELECT date, ${series.column} AS clp FROM ${series.table} WHERE date <= ? ORDER BY date DESC LIMIT 1`);
    statements.set(currency, stmt);
  }
  const r = stmt.get(ymd) as { date: string; clp: number } | undefined;
  const name = series.name;
  if (!r) {
    requireRateSeriesSynced(currency === "usd" ? "observado_usd" : "observado_eur"); // convention-ok: the two currencies the Banco Central's observado is stored for (OBSERVADO_SERIES)
    throw new Error(`No ${name} on or before ${ymd}`);
  }
  const gapDays = (Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${r.date}T00:00:00Z`)) / 86_400_000;
  if (gapDays > OBSERVADO_MAX_CARRY_DAYS) {
    throw new Error(`${name[0]!.toUpperCase()}${name.slice(1)} for ${ymd}: the latest is ${r.date}, ${gapDays} days earlier — sync ${series.sync}`);
  }
  return r.clp;
}

/** The dólar observado in force on `ymd`. */
export function dollarObservadoOnOrBefore(ymd: string): number {
  return observadoClpOnOrBefore("usd", ymd);
}

/**
 * The dólar observado a closed year converts at: the row of `ymd` (31 December) when the series
 * holds it, as Banco Central's does. When it does not (the SII's table leaves that bank holiday
 * blank), the last published value on or before it, with what stood in for what, so every page
 * that used it says so (`ObservadoSubstitution`). The two differ by 0,02% to 0,85% over the years
 * compared (docs/dj1929-plan.md, open question 1), so the stand-in is never silent; the row
 * entered by hand or synced from Banco Central ends it.
 */
export function dollarObservadoAtYearEnd(ymd: string): { clp: number; substitution: ObservadoSubstitution | null } {
  const clp = dollarObservadoOnOrBefore(ymd);
  const used = (stmtDollarDateOnOrBefore.get(ymd) as { date: string }).date;
  return { clp, substitution: used === ymd ? null : { asked_date: ymd, used_date: used, reason: "day_not_published" } };
}

/**
 * One day's dólar observado typed in by hand: for the day no configured source publishes (31
 * December on an install that reads the SII's table). Only a day with no row takes it, so a
 * published value is never overwritten from here. An official source that later publishes the day
 * with another value replaces it, and its sync run says so (`writeOfficialObservadoRows`).
 */
export function enterManualObservado(date: string, clpPerUsd: number, todayYmd: string): void {
  if (!isIsoDate(date)) throw new InputError(`${date} is not a calendar day`);
  if (date > todayYmd) throw new InputError(`${date} is after today`);
  const stored = storedObservadoOn(date);
  if (stored) {
    throw new InputError(`The dólar observado of ${date} is already stored (${stored.clpPerUsd})`, 409, {
      code: "observado_day_stored",
      date,
      clp_per_usd: stored.clpPerUsd,
    });
  }
  insertManualObservado(date, clpPerUsd);
}

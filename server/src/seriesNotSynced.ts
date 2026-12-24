/**
 * A rate series the global sync has never loaded: the table is empty. That is a state of the
 * install (a new one before its first sync, or one with no Banco Central account for the series
 * only it serves), not bad data, so a request that needs the series answers 409 with
 * `code: "series_not_synced"` and the series (`terminalErrorHandler.ts`), which the client words
 * (`client/src/api.ts`). A hole inside a loaded series, or a day before its first row, stays a
 * plain error.
 */
import { db } from "./db.js";

const SERIES = {
  uf: { table: "uf_daily", name: "UF", sync: "sbif_uf or sii_uf" },
  utm: { table: "utm_daily", name: "UTM", sync: "sbif_utm or sii_utm" },
  ipc_official: { table: "ipc_official_monthly", name: "official IPC", sync: "sbif_ipc or sii_ipc" },
  observado_usd: { table: "fx_daily_bcentral", name: "dólar observado", sync: "sbif_usd (Banco Central credentials)" },
  observado_eur: { table: "eur_daily", name: "euro observado", sync: "sbif_eur (Banco Central credentials)" },
} as const;

export type RateSeriesKey = keyof typeof SERIES;

export class SeriesNotSyncedError extends Error {
  readonly series: RateSeriesKey;
  constructor(series: RateSeriesKey) {
    super(`No ${SERIES[series].name} stored yet — sync ${SERIES[series].sync}`);
    this.series = series;
  }
}

/** Whether the series' table holds any row. */
export function rateSeriesSynced(series: RateSeriesKey): boolean {
  return db.prepare(`SELECT 1 FROM ${SERIES[series].table} LIMIT 1`).get() !== undefined;
}

/** Throws {@link SeriesNotSyncedError} when the series was never loaded. */
export function requireRateSeriesSynced(series: RateSeriesKey): void {
  if (!rateSeriesSynced(series)) throw new SeriesNotSyncedError(series);
}

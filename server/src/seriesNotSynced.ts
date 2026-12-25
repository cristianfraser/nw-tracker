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
  ipc_index: { table: "ipc_daily", name: "IPC index", sync: "sbif_ipc (Banco Central credentials)" },
  observado_usd: { table: "fx_daily_bcentral", name: "dólar observado", sync: "sbif_usd or sii_observado" },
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

/**
 * The public site a document's rates are read from did not answer: the document is fine and the same send
 * passes once the site is back, so an ingest send answers 409 `series_not_synced` (`routes/ingest.ts`).
 */
export class SeriesSourceDownError extends Error {}

/** Whether the series' table holds any row. */
export function rateSeriesSynced(series: RateSeriesKey): boolean {
  return db.prepare(`SELECT 1 FROM ${SERIES[series].table} LIMIT 1`).get() !== undefined;
}

/** Throws {@link SeriesNotSyncedError} when the series was never loaded. */
export function requireRateSeriesSynced(series: RateSeriesKey): void {
  if (!rateSeriesSynced(series)) throw new SeriesNotSyncedError(series);
}

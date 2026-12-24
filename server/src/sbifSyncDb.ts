import { db } from "./db.js";
import { assertStoredIpcMatchesFetch, type IpcIndexRow } from "./ipcSeries.js";

const upsertUf = db.prepare(`
  INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?)
  ON CONFLICT(date) DO UPDATE SET clp_per_uf = excluded.clp_per_uf
`);

const upsertUtm = db.prepare(`
  INSERT INTO utm_daily (date, utm_clp) VALUES (?, ?)
  ON CONFLICT(date) DO UPDATE SET utm_clp = excluded.utm_clp
`);

const upsertIpc = db.prepare(`
  INSERT INTO ipc_daily (date, ipc_index) VALUES (?, ?)
  ON CONFLICT(date) DO UPDATE SET ipc_index = excluded.ipc_index
`);

const upsertIpcDivision = db.prepare(`
  INSERT INTO ipc_division_monthly (division, date, ipc_index) VALUES (?, ?, ?)
  ON CONFLICT(division, date) DO UPDATE SET ipc_index = excluded.ipc_index
`);

const upsertFxBcentral = db.prepare(`
  INSERT INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, ?)
  ON CONFLICT(date) DO UPDATE SET clp_per_usd = excluded.clp_per_usd
`);

const upsertEur = db.prepare(`
  INSERT INTO eur_daily (date, clp_per_eur) VALUES (?, ?)
  ON CONFLICT(date) DO UPDATE SET clp_per_eur = excluded.clp_per_eur
`);

/** Who published a stored UF day, UTM month or dólar observado day (`rate_row_sources`), or `manual` for a day typed in. */
export type RateRowSource = "bcentral" | "sii" | "manual";
type OfficialRateSource = Exclude<RateRowSource, "manual">;
type RateSeries = "uf" | "utm";

const RATE_TABLES = {
  uf: { table: "uf_daily", column: "clp_per_uf", upsert: upsertUf },
  utm: { table: "utm_daily", column: "utm_clp", upsert: upsertUtm },
  observado: { table: "fx_daily_bcentral", column: "clp_per_usd", upsert: upsertFxBcentral },
} as const;

const upsertRateSource = db.prepare(`
  INSERT INTO rate_row_sources (series, date, source) VALUES (?, ?, ?)
  ON CONFLICT(series, date) DO UPDATE SET source = excluded.source
`);

type StoredRate = { value: number; source: RateRowSource | null };

function storedRateReader(series: keyof typeof RATE_TABLES): (date: string) => StoredRate | undefined {
  const { table, column } = RATE_TABLES[series];
  const stmt = db.prepare(
    `SELECT t.${column} AS value, s.source AS source
     FROM ${table} t LEFT JOIN rate_row_sources s ON s.series = ? AND s.date = t.date
     WHERE t.date = ?`
  );
  return (date) => stmt.get(table, date) as StoredRate | undefined;
}

/**
 * The Banco Central steps' rows, upserted, each with its source. A day or month the other publisher
 * stored with another value throws: both publish the same exact figure, so a difference is a parse
 * problem on one side, never a revision to take. One it stored with the same value keeps its source.
 */
function upsertRateRows(series: RateSeries, rows: readonly { date: string; value: number }[], source: OfficialRateSource): number {
  const stored = storedRateReader(series);
  const { upsert, table } = RATE_TABLES[series];
  return db.transaction(() => {
    for (const r of rows) {
      const s = stored(r.date);
      if (s && s.source != null && s.source !== source) {
        if (s.value === r.value) continue;
        throw new Error(`${series.toUpperCase()} ${r.date}: ${source} says ${r.value} but ${s.source} stored ${s.value}`);
      }
      upsert.run(r.date, r.value);
      upsertRateSource.run(table, r.date, source);
    }
    return rows.length;
  })();
}

/**
 * The SII's rows (`siiUfUtmSync.ts`), in one transaction: a day or month not stored is inserted with
 * its source; one already stored, by any source, must hold the same value or the whole write throws.
 * Returns the rows inserted (counted, not written, on a dry run).
 */
export function insertSiiRateRows(series: RateSeries, rows: readonly { date: string; value: number }[], dryRun: boolean): number {
  const stored = storedRateReader(series);
  const { upsert, table } = RATE_TABLES[series];
  return db.transaction(() => {
    let added = 0;
    for (const r of rows) {
      const s = stored(r.date);
      if (s) {
        if (s.value !== r.value) {
          throw new Error(
            `${series.toUpperCase()} ${r.date}: the SII says ${r.value} but ${s.source ?? "an earlier sync"} stored ${s.value}; nothing stored`
          );
        }
        continue;
      }
      added++;
      if (dryRun) continue;
      upsert.run(r.date, r.value);
      upsertRateSource.run(table, r.date, "sii");
    }
    return added;
  })();
}

/** `source`: who published the rows (the SII when the UF step fills the days Banco Central has not served yet). */
export function upsertUfRows(rows: { date: string; clpPerUf: number }[], dryRun: boolean, source: OfficialRateSource = "bcentral"): number {
  if (dryRun) return rows.length;
  return upsertRateRows("uf", rows.map((r) => ({ date: r.date, value: r.clpPerUf })), source);
}

export function upsertUtmRows(rows: { date: string; utmClp: number }[], dryRun: boolean): number {
  if (dryRun) return rows.length;
  return upsertRateRows("utm", rows.map((r) => ({ date: r.date, value: r.utmClp })), "bcentral");
}

/**
 * Writes IPC rows fetched by `fetchIpcMonthsVerified`, in one transaction. `replace` deletes the
 * whole table first (a rebase, or the pre-2026-09-29 rows the generic parser had corrupted);
 * otherwise every fetched month already stored must match the fetch
 * ({@link assertStoredIpcMatchesFetch}), so a revised series is never spliced onto an old one.
 * Returns the number of months not stored before.
 */
export function writeVerifiedIpcRows(
  rows: readonly IpcIndexRow[],
  opts: { replace: boolean; dryRun: boolean }
): number {
  return db.transaction(() => {
    const stored = new Map<string, number>(
      opts.replace
        ? []
        : (db.prepare(`SELECT date, ipc_index FROM ipc_daily`).all() as { date: string; ipc_index: number }[]).map(
            (r) => [r.date, r.ipc_index] as const
          )
    );
    assertStoredIpcMatchesFetch(stored, rows);
    const added = rows.filter((r) => !stored.has(r.date)).length;
    if (opts.dryRun) return added;
    if (opts.replace) db.prepare(`DELETE FROM ipc_daily`).run();
    for (const r of rows) upsertIpc.run(r.date, r.ipcIndex);
    return added;
  })();
}

/**
 * Writes one IPC division's rows (`ipc_division_monthly`), in one transaction, under the total's
 * rule ({@link writeVerifiedIpcRows}): every fetched month already stored must match the fetch, so a
 * revised or rebased division series throws instead of being spliced on. Returns the number of
 * months not stored before.
 */
export function writeVerifiedIpcDivisionRows(
  division: string,
  rows: readonly IpcIndexRow[],
  opts: { dryRun: boolean }
): number {
  return db.transaction(() => {
    const stored = new Map<string, number>(
      (
        db.prepare(`SELECT date, ipc_index FROM ipc_division_monthly WHERE division = ?`).all(division) as {
          date: string;
          ipc_index: number;
        }[]
      ).map((r) => [r.date, r.ipc_index] as const)
    );
    assertStoredIpcMatchesFetch(stored, rows);
    const added = rows.filter((r) => !stored.has(r.date)).length;
    if (opts.dryRun) return added;
    for (const r of rows) upsertIpcDivision.run(division, r.date, r.ipcIndex);
    return added;
  })();
}

/** The newest stored month of an IPC division (a first-of-month date), or null. */
export function maxIpcDivisionMonth(division: string): string | null {
  const r = db.prepare(`SELECT MAX(date) AS d FROM ipc_division_monthly WHERE division = ?`).get(division) as { d: string | null };
  return r.d;
}

const insertFxIfMissing = db.prepare(`
  INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, ?)
  ON CONFLICT(date) DO NOTHING
`);

/**
 * Write-once fx rows: a day's close is the quote observed at its fx day end and must never be
 * revised by a later fetch (Yahoo's daily bars disagree with its intraday feed by up to ~0,3%,
 * and a revision would move yesterday's P/L overnight). Returns the rows actually inserted.
 */
export function insertFxRowsIfMissing(rows: { date: string; clpPerUsd: number }[]): number {
  let n = 0;
  for (const r of rows) n += insertFxIfMissing.run(r.date, r.clpPerUsd).changes;
  return n;
}

/** A day typed in by hand that an official source then published with another value: the official one replaced it. */
export type ReplacedManualObservado = { date: string; manualClp: number; officialClp: number };

/**
 * The dólar observado rows of an official source, in one transaction, each with its source.
 * - Banco Central's rows are upserted, as they always were; the SII's are inserted only.
 * - A day the other official source stored with another value throws, and so does a day already
 *   stored that the SII states differently: both publish the same figure, so a difference is a
 *   parse problem. Nothing is written then.
 * - A day typed in by hand gives way to the official value: it is replaced and returned in
 *   `replacedManual`, so the sync run reports the change (never kept in silence, never a failed sync).
 * Returns the rows written, or on a dry run the rows it would write.
 */
export function writeOfficialObservadoRows(
  rows: readonly { date: string; clpPerUsd: number }[],
  source: OfficialRateSource,
  dryRun: boolean
): { written: number; replacedManual: ReplacedManualObservado[] } {
  const stored = storedRateReader("observado");
  const { table } = RATE_TABLES.observado;
  return db.transaction(() => {
    let written = 0;
    const replacedManual: ReplacedManualObservado[] = [];
    for (const r of rows) {
      const s = stored(r.date);
      if (s?.source === "manual") {
        if (s.value !== r.clpPerUsd) replacedManual.push({ date: r.date, manualClp: s.value, officialClp: r.clpPerUsd });
      } else if (s && s.value !== r.clpPerUsd && (source === "sii" || s.source === "sii")) {
        throw new Error(
          `Dólar observado ${r.date}: ${source} says ${r.clpPerUsd} but ${s.source ?? "an earlier sync"} stored ${s.value}; nothing stored`
        );
      } else if (s && source === "sii") {
        continue;
      }
      written++;
      if (dryRun) continue;
      upsertFxBcentral.run(r.date, r.clpPerUsd);
      // A day both official sources agree on keeps the one that stored it.
      if (s?.source == null || s.source === "manual") upsertRateSource.run(table, r.date, source);
    }
    return { written, replacedManual };
  })();
}

/** Banco Central's dólar observado rows ({@link writeOfficialObservadoRows}); returns the rows written. */
export function upsertFxBcentralRows(rows: { date: string; clpPerUsd: number }[], dryRun: boolean): number {
  return writeOfficialObservadoRows(rows, "bcentral", dryRun).written;
}

/** The stored dólar observado of exactly `date` and who stored it, or null. */
export function storedObservadoOn(date: string): { clpPerUsd: number; source: RateRowSource | null } | null {
  const s = storedRateReader("observado")(date);
  return s ? { clpPerUsd: s.value, source: s.source } : null;
}

/** One day's dólar observado typed in by hand, marked `manual`. The caller has checked the day holds no row. */
export function insertManualObservado(date: string, clpPerUsd: number): void {
  db.transaction(() => {
    db.prepare(`INSERT INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, ?)`).run(date, clpPerUsd);
    upsertRateSource.run(RATE_TABLES.observado.table, date, "manual");
  })();
}

export function upsertEurRows(rows: { date: string; clpPerEur: number }[], dryRun: boolean): number {
  if (dryRun) return rows.length;
  let n = 0;
  for (const r of rows) {
    upsertEur.run(r.date, r.clpPerEur);
    n++;
  }
  return n;
}

/** Latest Yahoo CLP=X EOD row on or before `asOfYmd`. */
export function maxFxDateOnOrBefore(asOfYmd: string): string | null {
  const r = db
    .prepare(`SELECT MAX(date) AS d FROM fx_daily WHERE date <= ?`)
    .get(asOfYmd) as { d: string | null };
  return r?.d ?? null;
}

/** Latest BCentral dólar observado row on or before `asOfYmd`. */
export function maxFxBcentralDateOnOrBefore(asOfYmd: string): string | null {
  const r = db
    .prepare(`SELECT MAX(date) AS d FROM fx_daily_bcentral WHERE date <= ?`)
    .get(asOfYmd) as { d: string | null };
  return r?.d ?? null;
}

/** Latest BCentral dólar observado value row on or before `asOfYmd`. */
export function fxBcentralRowOnOrBefore(
  asOfYmd: string
): { date: string; clp_per_usd: number } | null {
  const r = db
    .prepare(
      `SELECT date, clp_per_usd FROM fx_daily_bcentral WHERE date <= ? ORDER BY date DESC LIMIT 1`
    )
    .get(asOfYmd) as { date: string; clp_per_usd: number } | undefined;
  return r ?? null;
}

export function maxEurDateOnOrBefore(asOfYmd: string): string | null {
  const r = db
    .prepare(`SELECT MAX(date) AS d FROM eur_daily WHERE date <= ?`)
    .get(asOfYmd) as { d: string | null };
  return r?.d ?? null;
}

export function maxUfDate(): string | null {
  const r = db.prepare(`SELECT MAX(date) AS d FROM uf_daily`).get() as { d: string | null };
  return r?.d ?? null;
}

export function maxUtmMonthParts(): { y: number; m: number } | null {
  const r = db.prepare(`SELECT MAX(date) AS d FROM utm_daily`).get() as { d: string | null };
  if (!r?.d) return null;
  const [y, mo] = r.d.split("-").map((x) => parseInt(x, 10));
  if (y === undefined || mo === undefined || !Number.isFinite(y) || !Number.isFinite(mo)) return null;
  return { y, m: mo };
}

export function maxIpcMonthParts(): { y: number; m: number } | null {
  const r = db.prepare(`SELECT MAX(date) AS d FROM ipc_daily`).get() as { d: string | null };
  if (!r?.d) return null;
  const [y, mo] = r.d.split("-").map((x) => parseInt(x, 10));
  if (y === undefined || mo === undefined || !Number.isFinite(y) || !Number.isFinite(mo)) return null;
  return { y, m: mo };
}

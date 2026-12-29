/**
 * Fintual's OFFICIAL daily valor cuota per fund serie, from the public, unauthenticated
 * endpoint the fund pages on fintual.cl read (`GET /api/managed_funds/serie/share_price`
 * on `inversiones.fintual.com`, `[{ id, managed_fund_serie, date, value }]`, history since
 * each serie's inception, weekend/holiday days included).
 *
 * The endpoint publishes day D on D+1 — never on the evening of D — so it cannot serve the
 * evening write (`src/fintualRealAssetNav.ts` prices that from Fintual's own share count).
 * It is the next-day verifier and healer: every poll re-reads the last
 * `FINTUAL_PUBLIC_SERIE_VERIFY_WINDOW_DAYS`, fills days no poll wrote, replaces carry-forward / stand-in
 * placeholders, and CORRECTS a stored bar that disagrees beyond `FINTUAL_PUBLIC_SERIE_TOLERANCE_REL`
 * — loudly, as a sync error, since a correction means the evening derivation was wrong. It also
 * keeps a series current whose goal is empty (no evening publish, e.g. Risky Norris serie A,
 * the RN proxy anchor).
 *
 * Serie ids come from the `FINTUAL_MANAGED_FUNDS` table in the public fund-page bundle and were
 * verified value-for-value against 20 months of stored bars on 2026-09-17: max deviation 6,4e-5
 * (weekend restatements), everything else exact to the 4th decimal.
 */
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { fetchOutboundText } from "./outboundFetch.js";
import { type ChileWallClock, chileCalendarAddDays, chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { fintualGoalBySeriesKey, fintualGoals } from "./fintualGoals.js";
import { fintualPlaceholderDaysPending, isFintualCarryForwardFundUnitNote } from "./fintualFundUnitDaily.js";
import type { GlobalSyncStateFile } from "./globalSyncState.js";
import { formatSyncIndex, type SyncFieldChange, type SyncStepError } from "./syncRunLog.js";

export const FINTUAL_PUBLIC_SERIE_PRICE_URL =
  "https://inversiones.fintual.com/api/managed_funds/serie/share_price";

/** Every `fund_unit_daily.series_key` a tracked goal prices with (each has a public serie). */
export function fintualPublicSerieSeriesKeys(): string[] {
  return fintualGoals().map((g) => g.seriesKey);
}

/** Max |stored − official| ÷ official before a stored bar counts as wrong (noise tops at 6,4e-5). */
export const FINTUAL_PUBLIC_SERIE_TOLERANCE_REL = 1e-4;
/** How far back every poll re-verifies (covers a week of missed polls plus the publish lag). */
export const FINTUAL_PUBLIC_SERIE_VERIFY_WINDOW_DAYS = 14;
export const FINTUAL_PUBLIC_SERIE_NOTE_PREFIX = "fintual:public-serie:publish";

/** The `fintual_official_serie` source asks from this Chile hour (the serie publishes day D on D+1). */
export const FINTUAL_OFFICIAL_SERIE_CHECK_HOUR_CHILE = 12;
/** Minimum gap between two checks of the dedicated source while placeholders stay unhealed. */
export const FINTUAL_OFFICIAL_SERIE_RECHECK_MS = 2 * 60 * 60 * 1000;
/** Placeholders older than this many Chile days are left alone (a gap the serie never filled). */
export const FINTUAL_OFFICIAL_SERIE_PLACEHOLDER_WINDOW_DAYS = 7;

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

export type FintualPublicSeriePriceRow = { day: string; valueClp: number };

/** Parse the endpoint's JSON body; throws on any shape violation or a row of another serie. */
export function parseFintualPublicSeriePrices(body: unknown, serieId: number): FintualPublicSeriePriceRow[] {
  if (!Array.isArray(body)) {
    throw new Error(`Fintual public serie ${serieId}: expected an array, got ${JSON.stringify(body).slice(0, 200)}`);
  }
  const out: FintualPublicSeriePriceRow[] = [];
  const seen = new Set<string>();
  for (const item of body) {
    if (!item || typeof item !== "object") {
      throw new Error(`Fintual public serie ${serieId}: row is not an object`);
    }
    const o = item as Record<string, unknown>;
    const serie = Number(o.managed_fund_serie);
    if (serie !== serieId) {
      throw new Error(`Fintual public serie ${serieId}: row belongs to serie ${String(o.managed_fund_serie)}`);
    }
    const day = typeof o.date === "string" ? o.date : "";
    if (!YMD_RE.test(day)) throw new Error(`Fintual public serie ${serieId}: bad date ${String(o.date)}`);
    const value = typeof o.value === "number" ? o.value : Number(o.value);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Fintual public serie ${serieId}: bad value ${String(o.value)} on ${day}`);
    }
    if (seen.has(day)) throw new Error(`Fintual public serie ${serieId}: duplicate day ${day}`);
    seen.add(day);
    out.push({ day, valueClp: value });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

export async function fetchFintualPublicSeriePrices(
  serieId: number,
  fromYmd: string,
  toYmd: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Map<string, number>> {
  if (!YMD_RE.test(fromYmd) || !YMD_RE.test(toYmd)) {
    throw new Error(`Fintual public serie ${serieId}: bad window ${fromYmd}..${toYmd}`);
  }
  const url =
    `${FINTUAL_PUBLIC_SERIE_PRICE_URL}?fund_serie=${encodeURIComponent(String(serieId))}` +
    `&start_date=${fromYmd}&end_date=${toYmd}`;
  const res = await fetchOutboundText({
    label: `fintual_serie:${serieId}`,
    url,
    userAgent: "nw-tracker/1.0 (+fintual official serie price)",
    accept: "application/json",
    timeoutMs: opts?.timeoutMs ?? 20_000,
    fetchImpl: opts?.fetchImpl,
  });
  const text = res.text;
  if (!res.ok) {
    throw new Error(`Fintual public serie ${serieId}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  let body: unknown;
  try {
    // json-ok: parseFintualPublicSeriePrices checks the body and throws on a bad row
    body = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Fintual public serie ${serieId}: non-JSON body ${text.slice(0, 200)}`);
  }
  return new Map(parseFintualPublicSeriePrices(body, serieId).map((r) => [r.day, r.valueClp]));
}

export type FintualSerieReconcileAction = "filled" | "carry_replaced" | "corrected";

export type FintualSerieReconcileRow = {
  day: string;
  storedClp: number | null;
  storedNote: string | null;
  officialClp: number;
  action: FintualSerieReconcileAction;
};

export type FintualSerieReconcileResult = {
  seriesKey: string;
  serieId: number;
  /** Official days looked at. */
  checked: number;
  /** Stored published bars within tolerance (left untouched). */
  agreed: number;
  rows: FintualSerieReconcileRow[];
};

const stmtGetBar = db.prepare(
  `SELECT unit_value, COALESCE(note, '') AS note FROM fund_unit_daily WHERE series_key = ? AND day = ?`
);
const stmtUpsertBar = db.prepare(
  `INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, ?)
   ON CONFLICT(series_key, day) DO UPDATE SET unit_value = excluded.unit_value, note = excluded.note, cert_scratch = 0`
);

/**
 * Bring one series in line with the official prices for the days they cover: fill absent
 * days, replace placeholders (carry-forward or stand-in rows; action `carry_replaced`), correct published bars beyond tolerance. Bars
 * within tolerance keep their value and provenance.
 */
export function reconcileFundUnitSeriesWithOfficialPrices(opts: {
  seriesKey: string;
  serieId: number;
  official: ReadonlyMap<string, number>;
  dryRun: boolean;
}): FintualSerieReconcileResult {
  const note = `${FINTUAL_PUBLIC_SERIE_NOTE_PREFIX}|serie=${opts.serieId}`;
  const rows: FintualSerieReconcileRow[] = [];
  let checked = 0;
  let agreed = 0;
  for (const day of [...opts.official.keys()].sort()) {
    const officialRaw = opts.official.get(day);
    if (officialRaw == null || !(officialRaw > 0)) continue;
    const officialClp = Math.round(officialRaw * 10000) / 10000;
    checked += 1;
    assertFundSeriesClp(opts.seriesKey, "fintualPublicSeriePrice");
    const existing = stmtGetBar.get(opts.seriesKey, day) as
      | { unit_value: number; note: string }
      | undefined;
    let action: FintualSerieReconcileAction;
    if (!existing) {
      action = "filled";
    } else if (isFintualCarryForwardFundUnitNote(existing.note)) {
      action = "carry_replaced";
    } else {
      const rel = Math.abs(existing.unit_value - officialClp) / officialClp;
      if (rel <= FINTUAL_PUBLIC_SERIE_TOLERANCE_REL) {
        agreed += 1;
        continue;
      }
      action = "corrected";
    }
    if (!opts.dryRun) stmtUpsertBar.run(opts.seriesKey, day, officialClp, note);
    rows.push({
      day,
      storedClp: existing?.unit_value ?? null,
      storedNote: existing?.note ?? null,
      officialClp,
      action,
    });
  }
  return { seriesKey: opts.seriesKey, serieId: opts.serieId, checked, agreed, rows };
}

/** The first day the series has a price for; null with none. */
export function firstFundUnitDay(seriesKey: string): string | null {
  return (db.prepare(`SELECT MIN(day) AS day FROM fund_unit_daily WHERE series_key = ?`).get(seriesKey) as { day: string | null }).day;
}

/** The series' price of the day, unless it stands in for one nobody published; null without one. */
export function publishedFundUnit(seriesKey: string, day: string): number | null {
  const bar = stmtGetBar.get(seriesKey, day) as { unit_value: number; note: string } | undefined;
  return bar === undefined || isFintualCarryForwardFundUnitNote(bar.note) ? null : bar.unit_value;
}

/** Fetch the official prices for `[fromYmd, toYmd]` and reconcile every mapped series. */
export async function verifyFintualSeriesAgainstOfficialPrices(opts: {
  fromYmd: string;
  toYmd: string;
  dryRun: boolean;
  seriesKeys?: readonly string[];
  fetchImpl?: typeof fetch;
}): Promise<FintualSerieReconcileResult[]> {
  const keys = opts.seriesKeys ?? fintualPublicSerieSeriesKeys();
  const officialBySerie = new Map<number, Map<string, number>>();
  const results: FintualSerieReconcileResult[] = [];
  for (const seriesKey of keys) {
    const serieId = fintualGoalBySeriesKey(seriesKey)?.publicSerie;
    if (serieId == null) throw new Error(`Fintual public serie: no serie id mapped for ${seriesKey}`);
    let official = officialBySerie.get(serieId);
    if (!official) {
      official = await fetchFintualPublicSeriePrices(serieId, opts.fromYmd, opts.toYmd, {
        fetchImpl: opts.fetchImpl,
      });
      officialBySerie.set(serieId, official);
    }
    results.push(reconcileFundUnitSeriesWithOfficialPrices({ seriesKey, serieId, official, dryRun: opts.dryRun }));
  }
  return results;
}

/**
 * The day to ask a goal's prices from, by its first movement's: a few before it, for a movement can stand on a
 * day that publishes none, and a mail dates one before the day the certificado prints it as settled. No page
 * can value a goal that holds money before its first price.
 */
export const fintualPricesNeededFrom = (firstDay: string): string => chileCalendarAddDays(firstDay, -10);

/**
 * The goals whose prices start after their first movement (a goal just declared), each with the day to ask from. The daily check brings
 * theirs once: from then on it looks back only its own window.
 */
export function fintualSeriesMissingEarlyPrices(): { seriesKey: string; fromYmd: string }[] {
  const firstMovement = db.prepare(
    `SELECT MIN(substr(m.occurred_on, 1, 10)) AS day FROM movements m JOIN accounts a ON a.id IN (m.account_id, m.from_account_id, m.to_account_id) WHERE a.import_key = ?`
  );
  return fintualGoals().flatMap((g) => {
    const { day } = firstMovement.get(g.importKey) as { day: string | null };
    const priced = firstFundUnitDay(g.seriesKey);
    return day != null && (priced == null || priced > day) ? [{ seriesKey: g.seriesKey, fromYmd: fintualPricesNeededFrom(day) }] : [];
  });
}

export function fintualSeriesLabel(seriesKey: string): string {
  return fintualGoalBySeriesKey(seriesKey)?.name ?? seriesKey;
}

/** Sync-log change lines for every bar the verifier wrote (a relabelled equal placeholder is silent). */
export function fintualOfficialSerieSyncChanges(results: readonly FintualSerieReconcileResult[]): SyncFieldChange[] {
  const out: SyncFieldChange[] = [];
  for (const r of results) {
    for (const row of r.rows) {
      if (
        row.action === "carry_replaced" &&
        row.storedClp != null &&
        Math.abs(row.storedClp - row.officialClp) <= 0.00005
      ) {
        continue;
      }
      out.push({
        group: "fintual",
        label: `${fintualSeriesLabel(r.seriesKey)} (valor cuota oficial${row.action === "corrected" ? " · corregido" : ""})`,
        oldValue: row.storedClp != null ? formatSyncIndex(row.storedClp) : "—",
        newValue: formatSyncIndex(row.officialClp),
        oldDate: row.storedClp != null ? row.day : null,
        newDate: row.day,
      });
    }
  }
  return out;
}

/** A corrected published bar is an evening-derivation bug: surface each one as a step error. */
export function fintualOfficialSerieCorrectionErrors(results: readonly FintualSerieReconcileResult[]): SyncStepError[] {
  const out: SyncStepError[] = [];
  for (const r of results) {
    for (const row of r.rows) {
      if (row.action !== "corrected" || row.storedClp == null) continue;
      const relPct = ((row.storedClp - row.officialClp) / row.officialClp) * 100;
      out.push({
        step: "Fintual",
        message:
          `${fintualSeriesLabel(r.seriesKey)} ${row.day}: stored valor cuota ${formatSyncIndex(row.storedClp)}` +
          ` (${row.storedNote ?? "no note"}) corrected to the official ${formatSyncIndex(row.officialClp)}` +
          ` (${relPct >= 0 ? "+" : ""}${relPct.toFixed(3)}%)`,
      });
    }
  }
  return out;
}

/** Placeholder days (carry-forward or stand-in) of any mapped series within the last week, through today. */
function officialSeriePlaceholderDays(cl: ChileWallClock): string[] {
  return fintualPlaceholderDaysPending(
    fintualPublicSerieSeriesKeys(),
    chileCalendarAddDays(cl.ymd, -FINTUAL_OFFICIAL_SERIE_PLACEHOLDER_WINDOW_DAYS),
    cl.ymd
  );
}

function lastOfficialSerieCheckMs(state: GlobalSyncStateFile): number | null {
  const iso = state.fintualOfficialSerieLastCheckedAt?.trim();
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The goals poll runs only on publish days, so after a missed evening (or a block value applied
 * on a weekend) its placeholder rows would wait for the next weekday poll. This source heals them
 * from the official serie, which has every calendar day: stale when a placeholder dated within the
 * last week and on or before YESTERDAY exists (the serie publishes D on D+1), the Chile clock is
 * at or past 12:00, and the last check is at least two hours old (or never ran).
 */
export function isFintualOfficialSerieStale(
  cl: ChileWallClock,
  state: GlobalSyncStateFile,
  opts?: { nowMs?: number }
): boolean {
  if (cl.hour < FINTUAL_OFFICIAL_SERIE_CHECK_HOUR_CHILE) return false;
  const last = lastOfficialSerieCheckMs(state);
  const nowMs = opts?.nowMs ?? Date.now();
  if (last != null && nowMs - last < FINTUAL_OFFICIAL_SERIE_RECHECK_MS) return false;
  const yesterday = chileCalendarAddDays(cl.ymd, -1);
  return officialSeriePlaceholderDays(cl).some((d) => d <= yesterday);
}

/**
 * When the source is next due while it is not stale: the later of today's 12:00 and two hours
 * after the last check while a healable placeholder exists; tomorrow 12:00 when the only
 * placeholders are dated today; null with nothing pending.
 */
export function fintualOfficialSerieNextDue(
  cl: ChileWallClock,
  state: GlobalSyncStateFile
): { ymd: string; hour: number; minute: number } | null {
  const days = officialSeriePlaceholderDays(cl);
  if (days.length === 0) return null;
  const yesterday = chileCalendarAddDays(cl.ymd, -1);
  const healable = days.some((d) => d <= yesterday);
  const noonYmd = healable ? cl.ymd : chileCalendarAddDays(cl.ymd, 1);
  let dueMs = dateAtTimeZoneWallClock(noonYmd, FINTUAL_OFFICIAL_SERIE_CHECK_HOUR_CHILE, 0, "America/Santiago").getTime();
  const last = lastOfficialSerieCheckMs(state);
  if (healable && last != null) dueMs = Math.max(dueMs, last + FINTUAL_OFFICIAL_SERIE_RECHECK_MS);
  const due = chileWallClockAt(new Date(Math.ceil(dueMs / 60_000) * 60_000));
  return { ymd: due.ymd, hour: due.hour, minute: due.minute };
}

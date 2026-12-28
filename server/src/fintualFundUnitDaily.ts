import { assertValuationCurrency } from "./valuationValue.js";
/**
 * Append Fintual goal NAV polls to `fund_unit_daily` (marquee, rates charts).
 */
import { fundSeriesKeyForAccount, fundSeriesKeyFromImportNotes } from "./accountFundSeriesKey.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { isFintualCertV2AccountNotes } from "./fintualCertV2.js";

export { fundSeriesKeyFromImportNotes } from "./accountFundSeriesKey.js";
import { fintualGoalUnitsFromMovements } from "./fintualGoalUnits.js";
import { latestFundUnitRow, upsertFundUnitSpotPreservingHistory } from "./fundUnitDaily.js";
import type { FintualCertificadoAggregateScan } from "./fintualCertificadoTransacciones.js";
import type { GoalToImportNote } from "./fintualCertificadoTransacciones.js";

function latestValuationClp(accountId: number, onOrBefore: string): number | null {
  const r = db
    .prepare(
      `SELECT value AS value_clp, currency FROM valuations
       WHERE account_id = ? AND as_of_date <= ? AND value > 0
       ORDER BY as_of_date DESC LIMIT 1`
    )
    .get(accountId, onOrBefore) as { value_clp: number; currency: string } | undefined;
  if (r) assertValuationCurrency(r.currency, "clp", "fintualFundUnitDaily");
  const v = r?.value_clp;
  return v != null && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Implied valor cuota ≈ goal NAV ÷ shares, with shares from last (valuation ÷ unit) pair.
 */
export function impliedFintualUnitClpFromNav(
  accountId: number,
  seriesKey: string,
  navClp: number,
  asOfYmd: string
): number | null {
  const prevUnit = latestFundUnitRow(seriesKey);
  if (!prevUnit) return null;
  const val = latestValuationClp(accountId, asOfYmd);
  if (val == null || val <= 0) return null;
  const shares = val / prevUnit.unit_value;
  if (!Number.isFinite(shares) || shares <= 1e-9) return null;
  return Math.round((navClp / shares) * 10000) / 10000;
}

/**
 * Max relative step for an inferred (non-publish) valor cuota vs the last stored bar. A goals NAV
 * net of a pending retiro whose cuotas are still local would otherwise bootstrap a wildly wrong
 * cuota that then self-reconciles — refuse and stay unresolved until a real publish arrives.
 */
export const FINTUAL_INFERRED_UNIT_MAX_REL_STEP = 0.05;

function inferredUnitWithinBand(seriesKey: string, candidate: number): boolean {
  const prev = latestFundUnitRow(seriesKey);
  if (!prev || !(prev.unit_value > 0)) return true; // first-ever bar: nothing to compare
  return Math.abs(candidate / prev.unit_value - 1) <= FINTUAL_INFERRED_UNIT_MAX_REL_STEP;
}

/** Resolve valor cuota: publish price (evening API) → implied from history → NAV ÷ Σ cuotas bootstrap. */
export function resolveFintualUnitClp(opts: {
  accountId: number;
  seriesKey: string;
  navClp: number;
  asOfYmd: string;
  fundPriceClp?: number | null;
  units?: number | null;
}): number | null {
  if (
    opts.fundPriceClp != null &&
    Number.isFinite(opts.fundPriceClp) &&
    opts.fundPriceClp > 0
  ) {
    return Math.round(opts.fundPriceClp * 10000) / 10000;
  }

  const implied = impliedFintualUnitClpFromNav(
    opts.accountId,
    opts.seriesKey,
    opts.navClp,
    opts.asOfYmd
  );
  if (implied != null && implied > 0) {
    if (!inferredUnitWithinBand(opts.seriesKey, implied)) {
      console.warn(
        `fintual: refusing implied valor cuota ${implied} for ${opts.seriesKey} (out of ±${FINTUAL_INFERRED_UNIT_MAX_REL_STEP * 100}% band vs last bar)`
      );
      return null;
    }
    return implied;
  }

  let shares = opts.units;
  if (shares == null || !Number.isFinite(shares) || shares <= 0) {
    shares = fintualGoalUnitsFromMovements(opts.accountId);
  }
  if (shares != null && shares > 0 && Number.isFinite(opts.navClp) && opts.navClp > 0) {
    const bootstrap = Math.round((opts.navClp / shares) * 10000) / 10000;
    if (!inferredUnitWithinBand(opts.seriesKey, bootstrap)) {
      console.warn(
        `fintual: refusing NAV÷cuotas bootstrap ${bootstrap} for ${opts.seriesKey} (out of ±${FINTUAL_INFERRED_UNIT_MAX_REL_STEP * 100}% band vs last bar)`
      );
      return null;
    }
    return bootstrap;
  }

  return null;
}

/**
 * Provenance note prefixes of a REAL published cuota. Carries and the unreconciled-inferred
 * cleanup never touch these; the official-serie verifier (`fintualPublicSeriePrice.ts`)
 * corrects them only beyond its tolerance.
 * - `fintual:real_assets:publish` — the retired `GET /api/real_assets/:id` price (≤ 2026-09-14)
 *   and the one-day graph ÷ ledger-cuotas derivation that replaced it (2026-09-16/17 bars).
 * - `fintual:gql:shares-publish` — evening `/gql/` accrued balance: valuation ÷ Fintual's shares.
 * - `fintual:public-serie:publish` — the official public serie price (next-day verifier).
 */
export const FINTUAL_PUBLISHED_FUND_UNIT_NOTE_PREFIXES = [
  "fintual:real_assets:publish",
  "fintual:gql:shares-publish",
  "fintual:public-serie:publish",
] as const;

export const FINTUAL_GQL_SHARES_PUBLISH_NOTE_PREFIX = "fintual:gql:shares-publish";

export function isFintualPublishedFundUnitNote(note: string | null | undefined): boolean {
  if (!note) return false;
  return FINTUAL_PUBLISHED_FUND_UNIT_NOTE_PREFIXES.some(
    (prefix) => note === prefix || note.startsWith(`${prefix}|`) // convention-ok: the source of a cuota has no column yet
  );
}

/**
 * The latest day on which `seriesKey` holds a published cuota (never a carry or a stand-in), or
 * null when it holds none — a series Fintual does not publish (demo data, a generated fund).
 */
export function latestPublishedFintualCuotaDay(seriesKey: string): string | null {
  return dbStateMemo("fintual_latest_published_cuota_day", seriesKey, () => {
    const rows = db
      .prepare(`SELECT day, note FROM fund_unit_daily WHERE series_key = ? ORDER BY day DESC`)
      .iterate(seriesKey) as IterableIterator<{ day: string; note: string | null }>;
    for (const r of rows) {
      if (isFintualPublishedFundUnitNote(r.note)) return r.day;
    }
    return null;
  });
}

/**
 * Stand-in rows: days a later observation skipped over (a weekend/holiday block value dated the
 * block's last día inhábil), written at that NEW value as `fintual:stand-in|from=<observation day>`.
 * Placeholders like the carries below — the official serie replaces them the next day.
 */
export const FINTUAL_STAND_IN_NOTE_PREFIX = "fintual:stand-in";

/** Placeholder rows a later observation may overwrite (the previous bar carried across a gap). */
export const FINTUAL_CARRY_FORWARD_NOTES: ReadonlySet<string> = new Set([
  "fintual:carry-forward",
  "fintual:cert-carry-forward",
  "spot:carry-forward",
]);

/**
 * Placeholder rows a later observation or the official serie may overwrite: the previous bar
 * carried across a gap (`FINTUAL_CARRY_FORWARD_NOTES`) or a stand-in at the observation's value
 * (`FINTUAL_STAND_IN_NOTE_PREFIX`). Never a published cuota (`isFintualPublishedFundUnitNote`).
 */
export function isFintualCarryForwardFundUnitNote(note: string | null | undefined): boolean {
  if (note == null) return false;
  return (
    FINTUAL_CARRY_FORWARD_NOTES.has(note) ||
    note === FINTUAL_STAND_IN_NOTE_PREFIX ||
    note.startsWith(`${FINTUAL_STAND_IN_NOTE_PREFIX}|`) // convention-ok: the source of a cuota has no column yet
  );
}

/**
 * Sorted distinct days in `[fromYmd, throughYmd]` on which any of `seriesKeys` holds a
 * placeholder row — what the official serie can still heal.
 */
export function fintualPlaceholderDaysPending(
  seriesKeys: readonly string[],
  fromYmd: string,
  throughYmd: string
): string[] {
  const days = new Set<string>();
  const stmt = db.prepare(
    `SELECT day, COALESCE(note, '') AS note FROM fund_unit_daily
     WHERE series_key = ? AND day >= ? AND day <= ?`
  );
  for (const seriesKey of seriesKeys) {
    for (const r of stmt.all(seriesKey, fromYmd, throughYmd) as { day: string; note: string }[]) {
      if (isFintualCarryForwardFundUnitNote(r.note)) days.add(r.day);
    }
  }
  return [...days].sort();
}

export function recordFintualGoalFundUnitDaily(opts: {
  accountId: number;
  importNotes: string;
  asOfYmd: string;
  navClp: number;
  dryRun: boolean;
  /** Valor cuota from Fintual's own share count (evening `/gql/` accrued balance). */
  fundPriceClp?: number | null;
  units?: number | null;
}): { recorded: boolean; unitClp: number | null; gapDaysFilled: number } {
  const seriesKey =
    fundSeriesKeyForAccount(opts.accountId) ?? fundSeriesKeyFromImportNotes(opts.importNotes);
  if (!seriesKey) return { recorded: false, unitClp: null, gapDaysFilled: 0 };

  const unitClp = resolveFintualUnitClp({
    accountId: opts.accountId,
    seriesKey,
    navClp: opts.navClp,
    asOfYmd: opts.asOfYmd,
    fundPriceClp: opts.fundPriceClp,
    units: opts.units,
  });
  if (unitClp == null || unitClp <= 0) {
    return { recorded: false, unitClp: null, gapDaysFilled: 0 };
  }

  const isPublish = opts.fundPriceClp != null && opts.fundPriceClp > 0;
  const note = isPublish
    ? `${FINTUAL_GQL_SHARES_PUBLISH_NOTE_PREFIX}|${opts.importNotes}`
    : `fintual:api:goal-nav|${opts.importNotes}`;

  const { gapDaysFilled } = upsertFundUnitSpotPreservingHistory({
    seriesKey,
    observationDay: opts.asOfYmd,
    unitValueClp: unitClp,
    note,
    gapFill: "stand_in_new",
    standInNote: `${FINTUAL_STAND_IN_NOTE_PREFIX}|from=${opts.asOfYmd}`,
    dryRun: opts.dryRun,
  });

  return { recorded: true, unitClp, gapDaysFilled };
}

export function backfillFintualCertValorCuotaFromScan(
  scan: FintualCertificadoAggregateScan,
  matchGoal: GoalToImportNote,
  dryRun: boolean
): number {
  let n = 0;
  for (const a of scan.sortedAggregates) {
    const importNote = matchGoal(a.goalId, a.name);
    if (!importNote || !isFintualCertV2AccountNotes(importNote)) continue;
    const seriesKey = fundSeriesKeyFromImportNotes(importNote);
    const vq = a.valorCuotaHint;
    if (!seriesKey || vq == null || !(vq > 0)) continue;
    if (!dryRun) {
      upsertFundUnitSpotPreservingHistory({
        seriesKey,
        observationDay: a.ymd,
        unitValueClp: Math.round(vq * 10000) / 10000,
        note: `fintual:certificado|${importNote}`,
        carryNote: "fintual:cert-carry-forward",
        dryRun: false,
      });
    }
    n += 1;
  }
  return n;
}

import fs from "node:fs";
import { ccStatementSourceKindOf, isCorpusPdfSourceKind, isListingSourceKind } from "./ccStatementSourceKind.js";
import path from "node:path";
import { monthKeyFromYmd } from "./calendarMonth.js";
import {
  cartolaPeriodRangeCoversMonth,
  matrixMonthForCartolaPeriodMonth,
  matrixMonthForCcStatement,
  matrixMonthsForCartolaPeriodRange,
} from "./importSyncDocumentMonth.js";
import {
  ccStatementPdfSearchDirs,
  resolveCfraserCartolaParsedJsonDir,
  resolveCfraserCheckingCartolaPdfsDir,
  resolveCfraserCheckingCartolasDir,
  resolveCfraserCuentaVistaCartolaPdfsDir,
  resolveCcStatementSlotDir,
} from "./cfraserPaths.js";
import { normalizeCcImportCardLast4 } from "./ccConsolidatedCards.js";
import { db } from "./db.js";
import type { ImportSyncDocumentAccount } from "./importSyncDocumentTypes.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";


export type CartolaParsedPdfJsonEntry = {
  source_file: string;
  period_month: string;
  period_from?: string | null;
  period_to?: string | null;
  parse_status: string;
  movements?: { occurred_on?: string }[];
  cartola_sin_movimientos?: boolean;
};

function basenameOnly(name: string): string {
  const t = String(name ?? "").trim();
  if (!t) return "";
  return t.replace(/^pdf:/, "").split(/[/\\]/).pop() ?? t;
}

function resolveExistingFile(dirs: string[], fileName: string): string | null {
  const base = basenameOnly(fileName);
  if (!base) return null;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const full = path.join(dir, base);
    if (fs.existsSync(full)) return path.resolve(full);
  }
  if (path.isAbsolute(fileName) && fs.existsSync(fileName)) {
    return path.resolve(fileName);
  }
  return null;
}

function cartolaDirsForKind(kind: ImportSyncDocumentAccount["document_kind"]): string[] {
  if (kind === "cuenta_vista_cartola") {
    return [resolveCfraserCuentaVistaCartolaPdfsDir()];
  }
  return [resolveCfraserCheckingCartolasDir(), resolveCfraserCheckingCartolaPdfsDir()];
}

export function resolveCartolaParsedPdfJsonPath(
  kind: ImportSyncDocumentAccount["document_kind"]
): string {
  const fileName =
    kind === "cuenta_vista_cartola"
      ? "cuenta-vista-cartolas-from-pdf.json"
      : "checking-cartolas-from-pdf.json";
  return path.join(resolveCfraserCartolaParsedJsonDir(), fileName);
}

export function loadCartolaParsedPdfJsonEntries(
  kind: ImportSyncDocumentAccount["document_kind"]
): CartolaParsedPdfJsonEntry[] {
  const jsonPath = resolveCartolaParsedPdfJsonPath(kind);
  if (!fs.existsSync(jsonPath)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  } catch (e) {
    // Corrupt parse output must not read as "no coverage" — fail so the matrix shows the problem.
    throw new Error(
      `corrupt parsed-cartola JSON at ${jsonPath} (re-run the cartola parse): ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }
  return (raw as { cartolas?: CartolaParsedPdfJsonEntry[] }).cartolas ?? [];
}

/** Build month → PDF path map from parsed cartola JSON entries (testable without disk JSON). */
export function buildCartolaPathsFromParsedPdfEntries(
  entries: CartolaParsedPdfJsonEntry[],
  kind: ImportSyncDocumentAccount["document_kind"]
): Map<string, { path: string; movementCount: number }> {
  const out = new Map<string, { path: string; movementCount: number; score: number }>();
  for (const entry of entries) {
    if (entry.parse_status !== "ok") continue;
    const abs = resolveCartolaFilePath(kind, entry.source_file);
    if (!abs) continue;
    const months = matrixMonthsForCartolaPeriodRange(
      entry.period_from,
      entry.period_to,
      entry.period_month,
      entry.movements
    );
    const byMonth = new Map<string, number>();
    for (const mv of entry.movements ?? []) {
      const ym = monthKeyFromYmd(String(mv.occurred_on ?? ""));
      if (!ym) continue;
      byMonth.set(ym, (byMonth.get(ym) ?? 0) + 1);
    }
    const totalMovements = entry.movements?.length ?? 0;
    for (const ym of months) {
      const movementCount = byMonth.get(ym) ?? 0;
      const candidateScore = cartolaParsedEntryPreferenceScore(
        totalMovements,
        entry.cartola_sin_movimientos === true
      );
      const prev = out.get(ym);
      if (
        !prev ||
        candidateScore > prev.score ||
        (candidateScore === prev.score && movementCount > prev.movementCount)
      ) {
        out.set(ym, { path: abs, movementCount, score: candidateScore });
      }
    }
  }
  return new Map([...out.entries()].map(([ym, row]) => [ym, { path: row.path, movementCount: row.movementCount }]));
}

/**
 * Which parsed cartola stands for a month: one listing movements first (the more the better),
 * then one with none, then one the parser read the «SIN MOVIMIENTOS» banner on.
 */
function cartolaParsedEntryPreferenceScore(
  totalMovementsInCartola: number,
  parserSinMov: boolean
): number {
  if (totalMovementsInCartola > 0) return 1 + totalMovementsInCartola;
  return parserSinMov ? 0 : 1;
}

function cartolaPathMapPathsOnly(
  map: Map<string, { path: string; movementCount: number }>
): Map<string, string> {
  return new Map([...map.entries()].map(([ym, row]) => [ym, row.path]));
}

/** Parsed cartola PDFs (`parse_status=ok`) on disk — includes zero-movement months. */
export function buildCartolaPathsFromParsedPdfJson(
  kind: ImportSyncDocumentAccount["document_kind"]
): Map<string, string> {
  return cartolaPathMapPathsOnly(
    buildCartolaPathsFromParsedPdfEntries(loadCartolaParsedPdfJsonEntries(kind), kind)
  );
}

/** The month's file: the one with more movements; on a tie, the earlier map's (the import rows'). */
function mergeCartolaPathMaps(
  ...maps: Map<string, { path: string; movementCount: number }>[]
): Map<string, string> {
  const out = new Map<string, { path: string; movementCount: number }>();
  for (const map of maps) {
    for (const [ym, row] of map) {
      const prev = out.get(ym);
      if (!prev || row.movementCount > prev.movementCount) {
        out.set(ym, { path: row.path, movementCount: row.movementCount });
      }
    }
  }
  return new Map([...out.entries()].map(([ym, row]) => [ym, row.path]));
}

export function resolveCartolaFilePath(
  kind: ImportSyncDocumentAccount["document_kind"],
  sourceFile: string
): string | null {
  const raw = String(sourceFile ?? "").trim();
  if (!raw || raw.startsWith("screenshot:")) return null;
  return resolveExistingFile(cartolaDirsForKind(kind), raw);
}

/** Last four digits from `… tarjeta 1234.pdf` or `… tarjeta usd 1234.pdf`. */
export function ccCardLast4FromSourcePdf(sourcePdf: string): string | null {
  const m = String(sourcePdf ?? "").match(/tarjeta(?:\s+usd)?\s+(\d{4})\.pdf$/i);
  return m?.[1] ?? null;
}

function periodToIso(periodTo: string | null | undefined): string | null {
  const t = String(periodTo ?? "").trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return parseDdMmYyToIso(t);
}

/** A statement row's currency (its stream's), never its layout: an international statement may bill in any currency. */
export function ccStatementRowCurrency(row: { currency?: string | null }): string {
  const c = String(row.currency ?? "").trim().toLowerCase();
  if (!c) throw new Error("cc_statements row has no currency");
  return c;
}

/**
 * Whether a statement's PDF is filed in the corpus's dollar folder (`<last4>/usd/`, «tarjeta usd» in
 * its name): the corpus files peso and dollar statements only, so any other currency throws.
 */
function ccStatementFiledAsDollars(row: { currency?: string | null }): boolean {
  const c = ccStatementRowCurrency(row);
  if (c !== "usd" && c !== "clp") { // convention-ok: the statement PDF corpus is filed in clp/ and usd/ folders per card
    throw new CcStatementPdfPathError(`a ${c.toUpperCase()} statement has no folder in the PDF corpus (clp/ and usd/ only)`);
  }
  return c === "usd"; // convention-ok: the statement PDF corpus is filed in clp/ and usd/ folders per card
}

/**
 * The currencies a card's statements (not its listings) are in: its coverage columns, one per
 * currency, the card's billing frame first, then by code.
 */
export function ccStatementCoverageCurrencies(accountId: number, frame: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT lower(currency) AS currency FROM cc_statements
       WHERE account_id = ?
         AND trim(source_pdf) != ''
         AND source_kind NOT IN ('listing_open', 'listing_other')`
    )
    .all(accountId) as { currency: string }[];
  return rows.map((r) => r.currency).sort((a, b) => (a === frame ? -1 : b === frame ? 1 : a.localeCompare(b)));
}

/** Canonical on-disk basename for a CC statement PDF. */
export function canonicalCcStatementPdfName(
  periodTo: string | null | undefined,
  cardLast4: string,
  opts?: { usd?: boolean }
): string | null {
  const iso = periodToIso(periodTo);
  const last4 = String(cardLast4 ?? "").trim();
  if (!iso || !/^\d{4}$/.test(last4)) return null;
  const mid = opts?.usd ? "estado de cuenta tarjeta usd" : "estado de cuenta tarjeta";
  return `${iso} ${mid} ${last4}.pdf`;
}

/**
 * Target filename under `cfraser/credit-card-statements/<card>/clp|usd/` after import (aligned with
 * `ingest/python/organize-cfraser-statement-pdfs.py` stems).
 */
export function archivedCreditCardStatementPdfFileName(
  row: Record<string, string | undefined>
): string | null {
  const iso = periodToIso(String(row.period_to ?? "").trim());
  const last4 = String(row.card_last4 ?? "").trim();
  if (!iso || !/^\d{4}$/.test(last4)) return null;
  const mid = ccStatementFiledAsDollars(row) ? "estado de cuenta tarjeta usd" : "estado de cuenta tarjeta";
  return `${iso} ${mid} ${last4}.pdf`;
}

export class CcStatementPdfPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CcStatementPdfPathError";
  }
}

/** Validate `source_pdf` matches canonical naming for the statement currency and last4. */
export function assertCcStatementSourcePdfBasename(
  sourcePdf: string,
  row: { card_last4?: string | null; currency?: string | null; layout?: string | null }
): void {
  const base = basenameOnly(sourcePdf);
  const last4 = String(row.card_last4 ?? "").trim();
  if (!/^\d{4}$/.test(last4)) {
    throw new CcStatementPdfPathError(
      `cc_statements.source_pdf=${base}: missing card_last4 on statement row`
    );
  }
  const fromName = ccCardLast4FromSourcePdf(base);
  if (!fromName) {
    throw new CcStatementPdfPathError(
      `cc_statements.source_pdf=${base}: basename must end with "tarjeta [usd] ${last4}.pdf"`
    );
  }
  if (fromName !== last4) {
    throw new CcStatementPdfPathError(
      `cc_statements.source_pdf=${base}: last4 in filename (${fromName}) != card_last4 (${last4})`
    );
  }
  const usd = ccStatementFiledAsDollars(row);
  const hasUsdToken = /\btarjeta\s+usd\s+\d{4}\.pdf$/i.test(base);
  if (usd && !hasUsdToken) {
    throw new CcStatementPdfPathError(
      `cc_statements.source_pdf=${base}: USD statement must use "estado de cuenta tarjeta usd ${last4}.pdf"`
    );
  }
  if (!usd && hasUsdToken) {
    throw new CcStatementPdfPathError(
      `cc_statements.source_pdf=${base}: CLP statement must not include "usd" in the basename`
    );
  }
  if (/\(\d+\)\.pdf$/i.test(base)) {
    throw new CcStatementPdfPathError(
      `cc_statements.source_pdf=${base}: remove numbered copy suffix " (n)" from source_pdf`
    );
  }
}

/** Absolute path when `source_pdf` exists under `<last4>/clp|usd/`; null if missing. */
export function resolveCcStatementPdfPath(
  sourcePdf: string,
  opts: { usd: boolean }
): string | null {
  const t = String(sourcePdf ?? "").trim();
  if (!t || isListingSourceKind(ccStatementSourceKindOf(t))) return null;
  const last4 = ccCardLast4FromSourcePdf(t);
  if (!last4) return null;
  return resolveExistingFile(ccStatementPdfSearchDirs(last4, opts.usd), t);
}

/** Like `resolveCcStatementPdfPath` but throws when the file is not on disk. */
export function requireCcStatementPdfPath(
  sourcePdf: string,
  row: {
    card_last4?: string | null;
    currency?: string | null;
    layout?: string | null;
  }
): string {
  assertCcStatementSourcePdfBasename(sourcePdf, row);
  const abs = resolveCcStatementPdfPath(sourcePdf, { usd: ccStatementFiledAsDollars(row) });
  if (!abs) {
    const last4 = ccCardLast4FromSourcePdf(sourcePdf) ?? String(row.card_last4 ?? "").trim();
    const slotDir = resolveCcStatementSlotDir(
      normalizeCcImportCardLast4(last4),
      ccStatementFiledAsDollars(row)
    );
    throw new CcStatementPdfPathError(
      `missing PDF for source_pdf=${basenameOnly(sourcePdf)} (expected under ${slotDir})`
    );
  }
  return abs;
}

/** Fail when any statement from the PDF corpus (`statement_pdf` kind) has an invalid `source_pdf` or no on-disk file. */
export function assertAllCcStatementPdfsResolvable(): void {
  const rows = db
    .prepare(
      `SELECT s.id, s.account_id, a.name AS account_name, s.source_pdf, s.source_kind, s.currency, s.layout,
              s.card_last4
       FROM cc_statements s
       JOIN accounts a ON a.id = s.account_id
       ORDER BY s.account_id, s.source_pdf`
    )
    .all() as {
    id: number;
    account_id: number;
    account_name: string;
    source_pdf: string;
    source_kind: string;
    currency: string;
    layout: string | null;
    card_last4: string | null;
  }[];

  const errors: string[] = [];
  for (const row of rows) {
    if (!isCorpusPdfSourceKind(row.source_kind)) continue;
    try {
      requireCcStatementPdfPath(row.source_pdf, row);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${row.account_name} (id=${row.id}): ${msg}`);
    }
  }
  if (errors.length === 0) return;
  const sample = errors.slice(0, 8).join("; ");
  const more = errors.length > 8 ? ` (+${errors.length - 8} more)` : "";
  throw new CcStatementPdfPathError(
    `CC statement PDFs not resolvable (${errors.length} rows). ` +
      `Fix source_pdf / card_last4 / on-disk files under credit-card-statements/<last4>/clp|usd/, ` +
      `then run npm run repair:cc-source-pdf -w nw-tracker-server. ${sample}${more}`
  );
}

type CcStmtRow = {
  source_pdf: string;
  source_kind: string;
  currency: string;
  layout?: string | null;
  period_to: string | null;
  card_last4?: string | null;
};

function ccStatementRowHasPdfOnDisk(row: CcStmtRow): boolean {
  try {
    assertCcStatementSourcePdfBasename(row.source_pdf, row);
  } catch {
    return false;
  }
  return resolveCcStatementPdfPath(row.source_pdf, { usd: ccStatementFiledAsDollars(row) }) != null;
}

/** A column's statements: a card with one column (no currency) has statements in one currency only. */
function ccRowsForCurrencySlot(rows: CcStmtRow[], slot: string | undefined): CcStmtRow[] {
  const pdfs = rows.filter((r) => isCorpusPdfSourceKind(r.source_kind));
  return slot == null ? pdfs : pdfs.filter((r) => ccStatementRowCurrency(r) === slot);
}

function pickPrimaryCcStatement(rows: CcStmtRow[], slot?: string): CcStmtRow | null {
  const candidates = ccRowsForCurrencySlot(rows, slot);
  if (candidates.length === 0) return null;
  let best: CcStmtRow | null = null;
  let bestHasFile = false;
  for (const row of candidates) {
    const hasFile = ccStatementRowHasPdfOnDisk(row);
    if (!best || (hasFile && !bestHasFile)) {
      best = row;
      bestHasFile = hasFile;
    }
  }
  return best ?? candidates[0] ?? null;
}

/**
 * `row_month` → absolute file path.
 * Cartola: `checking_cartola_imports.period_month` + `source_file`.
 * Tarjeta: month of `credit_card_statements.period_to` + `source_pdf`.
 */
export function buildImportSyncDocumentPathsByMonth(
  account: ImportSyncDocumentAccount
): Map<string, string> {
  if (account.document_kind === "cc_statement") {
    return buildCcDocumentPathsByMonth(
      account.account_id,
      account.cc_statement_currency
    );
  }
  return buildCartolaDocumentPathsByMonth(account.account_id, account.document_kind);
}

function buildCartolaDocumentPathsByMonth(
  accountId: number,
  kind: ImportSyncDocumentAccount["document_kind"]
): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT period_month, source_file, period_from, period_to, movement_count
       FROM checking_cartola_imports WHERE account_id = ?`
    )
    .all(accountId) as {
    period_month: string;
    source_file: string;
    period_from: string | null;
    period_to: string | null;
    movement_count: number;
  }[];

  const fromDb = new Map<string, { path: string; movementCount: number }>();
  for (const row of rows) {
    const abs = resolveCartolaFilePath(kind, row.source_file);
    if (!abs) continue;
    const ym = matrixMonthForCartolaPeriodMonth(row.period_month);
    if (!ym) continue;
    const movementCount = Number(row.movement_count) || 0;
    const prev = fromDb.get(ym);
    if (!prev || movementCount > prev.movementCount) {
      fromDb.set(ym, { path: abs, movementCount });
    }
  }
  const fromJson = buildCartolaPathsFromParsedPdfEntries(
    loadCartolaParsedPdfJsonEntries(kind),
    kind
  );
  return mergeCartolaPathMaps(fromDb, fromJson);
}

function buildCcDocumentMonthsSet(accountId: number, slot?: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT period_to, source_pdf, source_kind, currency, layout FROM cc_statements WHERE account_id = ?`
    )
    .all(accountId) as {
    period_to: string | null;
    source_pdf: string;
    source_kind: string;
    currency: string;
    layout?: string | null;
  }[];

  const months = new Set<string>();
  for (const row of rows) {
    if (slot != null && ccStatementRowCurrency(row) !== slot) continue;
    const ym = matrixMonthForCcStatement(row);
    if (ym) months.add(ym);
  }
  return months;
}

function buildCcDocumentPathsByMonth(accountId: number, slot?: string): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT source_pdf, source_kind, currency, layout, period_to, card_last4 FROM cc_statements WHERE account_id = ?`
    )
    .all(accountId) as CcStmtRow[];

  const byMonth = new Map<string, CcStmtRow[]>();
  for (const row of rows) {
    if (!isCorpusPdfSourceKind(row.source_kind)) continue;
    const ym = matrixMonthForCcStatement(row);
    if (!ym) continue;
    const list = byMonth.get(ym) ?? [];
    list.push(row);
    byMonth.set(ym, list);
  }

  const out = new Map<string, string>();
  for (const [ym, picks] of byMonth) {
    const pick = pickPrimaryCcStatement(picks, slot);
    if (!pick) continue;
    const abs = requireCcStatementPdfPath(pick.source_pdf, pick);
    out.set(ym, abs);
  }
  return out;
}

/** Months with a document row (`period_month` / PDF statement `period_to` month). */
export function buildImportSyncDocumentMonths(
  account: ImportSyncDocumentAccount
): Set<string> {
  if (account.document_kind === "cc_statement") {
    return buildCcDocumentMonthsSet(account.account_id, account.cc_statement_currency);
  }
  const rows = db
    .prepare(
      `SELECT period_month, period_from, period_to FROM checking_cartola_imports WHERE account_id = ?`
    )
    .all(account.account_id) as {
    period_month: string;
    period_from: string | null;
    period_to: string | null;
  }[];
  const months = new Set<string>();
  for (const row of rows) {
    const ym = matrixMonthForCartolaPeriodMonth(row.period_month);
    if (ym) months.add(ym);
  }
  for (const ym of buildCartolaPathsFromParsedPdfJson(account.document_kind).keys()) {
    months.add(ym);
  }
  return months;
}

export function hasImportSyncDocumentForMonth(
  account: ImportSyncDocumentAccount,
  rowMonth: string
): boolean {
  if (account.document_kind === "cc_statement") {
    return buildCcDocumentMonthsSet(account.account_id, account.cc_statement_currency).has(
      rowMonth
    );
  }
  const rows = db
    .prepare(
      `SELECT period_month, period_from, period_to FROM checking_cartola_imports WHERE account_id = ?`
    )
    .all(account.account_id) as {
    period_month: string;
    period_from: string | null;
    period_to: string | null;
  }[];
  for (const row of rows) {
    if (cartolaPeriodRangeCoversMonth(row, rowMonth)) return true;
  }
  return buildCartolaPathsFromParsedPdfJson(account.document_kind).has(rowMonth);
}

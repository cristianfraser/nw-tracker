import { canonicalCcLineDedupeKeys } from "./ccDedupeKey.js";
import { ccIssuerBySlug, ccIssuerForParserLayout, type CcIssuer } from "./ccIssuers.js";
import { billingMonthForCcStatement } from "./cards/statementMonth.js";
import { feedBillingCloseForMonth } from "./cards/facturacion.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import { merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import {
  isInstallmentContractSummaryMerchant,
  merchantStemForInstallmentDedupe,
} from "./ccInstallmentLineDedupe.js";
import { classifyCcStatementLine, isGarbledUsdStatementMerchant } from "./ccStatementSection3.js";
import { listCcStatementLinesForStatement, listCcStatementsForAccount } from "./ccStatementsDb.js";
import { storedCardLineAmounts } from "./cards/statementStorage.js";
import {
  cardStatementKey,
  parseDdMmYyToIso,
  storedCardLineDate,
  isCcPaymentMerchant,
  isCcTraspasoDeudaMerchant,
  type CardCanonicalLine,
  type CardCanonicalStatement,
  type CardStatementUnverifiedLines,
} from "nw-tracker-contracts";
import { isHomeCurrency } from "./displayUnits.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { lineHasPesoDollarView } from "./cards/lineAmountSql.js";

const TOL_CLP = 1;
const TOL_USD = 0.02;

/**
 * A reconcile row: `currency` is the statement's — pesos, or the foreign currency of a foreign
 * statement (dollars, or a third currency a card's issuer bills in), whose amounts ride in the
 * `amount_usd` / `valor_cuota_mensual_usd` slots and reconcile by the international statement's rules.
 */
export type CcReconcileRow = {
  currency: string;
  installment_flag: boolean;
  merchant: string | null;
  amount_clp: number;
  amount_usd: number;
  valor_cuota_mensual_clp: number;
  valor_cuota_mensual_usd: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  parser_layout: string;
  dedupe_key: string | null;
  row_id: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  /** Web-paste bucket line (lower priority vs PDF when purchases match). */
  from_web_paste?: boolean;
  /** Statement PDF (scopes movement dedupe to one billing statement). */
  source_pdf?: string | null;
};

export type CcParsedSectionSums = {
  parsed_operaciones: number;
  /**
   * Peso credits outside section 3 that are no payment (a refund, `operaciones_credit`): the bank
   * nets them into «TOTAL OPERACIONES», so the operaciones check adds them back.
   */
  parsed_operaciones_credits: number;
  parsed_cargos_abonos: number;
  parsed_cuotas: number;
  parsed_mid_period_payments: number;
  parsed_traspaso_nacional: number;
};

export type CcImportReconcileCheck = {
  code: string;
  ok: boolean;
  expected: number | null;
  actual: number | null;
  delta: number | null;
  detail: string;
  /** The check sums the parsed lines; one comparing printed figures alone says nothing about the parse. */
  reads_lines: boolean;
  /** False for a line check on an OCR'd scan: reported (`unverified_reason`), never failing the import. */
  enforced: boolean;
};

export type CcImportReconcileResult = {
  billing_month: string;
  source_pdf: string | null;
  /** The statement's currency (the rows'). */
  currency: string;
  ok: boolean;
  skipped: boolean;
  skip_reason: string | null;
  checks: CcImportReconcileCheck[];
  parsed_sums: CcParsedSectionSums;
  row_count: number;
  /**
   * Why the parsed lines were imported unverified (no printed figure they can be checked against,
   * or an OCR'd scan missing one); null when a check read them and held.
   */
  unverified_reason: string | null;
};

/**
 * A statement whose parsed lines do not reproduce its printed figures. Thrown inside the card-line
 * write, so nothing of the account's batch is written; through the ingest route it is a refusal
 * (422 `statement_not_reconciled`) whose message names the statement, each figure and the rows
 * printed more than once, one fact per line.
 */
export class CcStatementImportReconcileError extends IngestRefusal {
  readonly detail: CcImportReconcileResult;

  constructor(message: string, detail: CcImportReconcileResult) {
    super("statement_not_reconciled", message);
    this.name = "CcStatementImportReconcileError";
    this.detail = detail;
  }
}

/** The statements of an import whose lines no printed figure verified. */
export function unverifiedStatementLines(results: readonly CcImportReconcileResult[]): CardStatementUnverifiedLines[] {
  return results.flatMap((r) =>
    r.unverified_reason == null
      ? []
      : [{ statement: r.source_pdf ?? "statement", currency: r.currency, billing_month: r.billing_month, reason: r.unverified_reason }]
  );
}

/**
 * A cuota line bills in «TOTAL OPERACIONES» when it prints the cuota it bills (1/N or later). A
 * 00/N row — section 4's «compras en cuotas en el período», whatever layout read it — bills
 * nothing yet, nor do the TCOM / periodic summaries.
 */
function installmentCuotaCountsTowardOperaciones(row: CcReconcileRow): boolean {
  const layout = row.parser_layout;
  if (layout.includes("wide_master_tcom_cuotas_tasa")) return false;
  if (layout.includes("wide_master_periodic_summary")) return false;
  return (row.nro_cuota_current ?? 0) >= 1;
}

/**
 * The statement's currency (a statement's rows carry one), which picks its layout's rules: pesos
 * are the Chilean issuers' national statement layout (TOTAL OPERACIONES, the Santander and BCI
 * «Monto Total Facturado» identities, cuota sections); any other currency — a Chilean card's
 * international side, or the primary statement of a card billed in dollars or euros — follows the
 * international layout (saldo + abono + compras = deuda). It is the layout, not the card's billing
 * frame: a dollar-primary card's statement is an international one.
 */
function reconcileCurrencyFromRows(rows: readonly CcReconcileRow[]): string {
  return rows.find((r) => !isHomeCurrency(r.currency))?.currency ?? "clp"; // convention-ok: the Chilean issuers' national statement layout is in pesos; no foreign row = that layout
}

function cuotaAmountClp(row: CcReconcileRow): number {
  const v = row.valor_cuota_mensual_clp;
  if (v !== 0) return v;
  return row.amount_clp;
}

/** Dedupe parsed lines per CSV row; `dedupe_key` is for cross-statement ledger only. */
function reconcileMovementDedupeKey(row: CcReconcileRow): string {
  const rowId = String(row.row_id ?? "").trim();
  if (rowId) {
    const pdf = String(row.source_pdf ?? "").trim();
    return pdf ? `${pdf}\t${rowId}` : rowId;
  }
  const dk = String(row.dedupe_key ?? "").trim();
  if (!dk) return "";
  const pdf = String(row.source_pdf ?? "").trim();
  return pdf ? `${pdf}\t${dk}` : dk;
}

/**
 * Sum CLP movements by statement section. Non-installment lines are placed by
 * `classifyCcStatementLine`, whose rules (`ccStatementLineRules.json`) the parse-time
 * `cc_statement_reconcile.sum_parsed_sections` reads too.
 */
export function sumParsedSectionsClp(rows: readonly CcReconcileRow[]): CcParsedSectionSums {
  const seenDedupe = new Set<string>();
  let operaciones = 0;
  let cargos_abonos = 0;
  let cuotas = 0;
  let midPeriodPayments = 0;
  let operacionesCredits = 0;

  for (const row of rows) {
    if (row.currency !== "clp") continue; // convention-ok: the Chilean issuers' national statement layout is in pesos; every other statement reconciles by the international layout
    const dk = reconcileMovementDedupeKey(row);
    if (dk) {
      if (seenDedupe.has(dk)) continue;
      seenDedupe.add(dk);
    }

    if (row.installment_flag) {
      if (isInstallmentContractSummaryMerchant(row.merchant)) continue;
      const cuota = cuotaAmountClp(row);
      if (cuota !== 0) {
        cuotas += cuota;
        if (installmentCuotaCountsTowardOperaciones(row)) {
          operaciones += cuota;
        }
      }
      continue;
    }

    const section = classifyCcStatementLine({
      currency: "clp",
      merchant: row.merchant,
      parser_layout: row.parser_layout,
      amount: row.amount_clp,
    });
    if (section === "operaciones") operaciones += row.amount_clp;
    else if (section === "cargos_abonos") cargos_abonos += row.amount_clp;
    else if (section === "mid_period_payments") midPeriodPayments += row.amount_clp;
    else if (section === "operaciones_credit") operacionesCredits += row.amount_clp;
  }

  return {
    parsed_operaciones: Math.round(operaciones),
    parsed_operaciones_credits: Math.round(operacionesCredits),
    parsed_cargos_abonos: Math.round(cargos_abonos),
    parsed_cuotas: Math.round(cuotas),
    parsed_mid_period_payments: Math.round(midPeriodPayments),
    parsed_traspaso_nacional: 0,
  };
}

/** Sum movements for international USD statements (same line rules as {@link sumParsedSectionsClp}). */
export function sumParsedSectionsUsd(rows: readonly CcReconcileRow[]): CcParsedSectionSums {
  const seenDedupe = new Set<string>();
  let operaciones = 0;
  let cargos_abonos = 0;
  let traspaso_nacional = 0;

  for (const row of rows) {
    if (isHomeCurrency(row.currency)) continue;
    if (isGarbledUsdStatementMerchant(row.merchant)) continue;
    const dk = reconcileMovementDedupeKey(row);
    if (dk) {
      if (seenDedupe.has(dk)) continue;
      seenDedupe.add(dk);
    }
    if (row.installment_flag) continue;

    const amt = row.amount_usd;
    const section = classifyCcStatementLine({
      currency: "usd",
      merchant: row.merchant,
      parser_layout: row.parser_layout,
      amount: amt,
    });
    if (section === "cargos_abonos") {
      cargos_abonos += amt;
      if (isCcTraspasoDeudaMerchant(row.merchant)) traspaso_nacional += amt;
    } else if (section === "operaciones") {
      operaciones += amt;
    }
  }

  return {
    parsed_operaciones: Math.round(operaciones * 100) / 100,
    parsed_operaciones_credits: 0,
    parsed_cargos_abonos: Math.round(cargos_abonos * 100) / 100,
    parsed_cuotas: 0,
    parsed_mid_period_payments: 0,
    parsed_traspaso_nacional: Math.round(traspaso_nacional * 100) / 100,
  };
}

function closeEnough(a: number, b: number, tol: number): boolean {
  return Math.abs(a - b) <= tol;
}

/**
 * Does the sum of parsed operaciones match the statement's own printed total?
 *
 * USD is held to the cent. Its line amounts are exact two-decimal values, so the sum must equal the
 * printed total — there is nothing to accumulate rounding from. The previous band allowed the larger
 * of 15% or a flat US$35 (and reached for `TOL_CLP`, one *peso*, as a dollar floor), which is wide
 * enough to swallow an entire line: statement ·0781 23/07/2026 imported short of its printed
 * TOTAL OPERACIONES by one small subscription charge — one of a same-day twin pair — without failing. On a
 * card whose USD side is mostly small subscriptions, almost any dropped line fell inside that band.
 *
 * CLP keeps its wider band: those amounts are whole pesos in the millions and the legacy layouts
 * genuinely round.
 */
function closeEnoughOperaciones(actual: number, expected: number, currency: string): boolean {
  if (!isHomeCurrency(currency)) return Math.abs(actual - expected) <= TOL_USD;
  const pct = 0.03;
  const floor = Math.min(5000, Math.max(500, Math.abs(expected) * pct));
  const band = Math.max(TOL_CLP, floor, Math.abs(expected) * pct);
  return Math.abs(actual - expected) <= band;
}

/**
 * The issuer whose «Monto total facturado» identity the statement follows: the one an
 * issuer-specific parser layout names (BCI Lider), else Santander's — the layout-less statements
 * (Santander, the CMR card's) reconcile by its candidates. The band is the issuer's
 * (`CC_ISSUERS[…].monto_facturado_tolerance_pct`).
 */
function reconcileIssuerForRows(rows: readonly CcReconcileRow[]): CcIssuer {
  for (const r of rows) {
    const issuer = ccIssuerForParserLayout(r.parser_layout);
    if (issuer) return issuer;
  }
  return ccIssuerBySlug("santander")!;
}

export type CcReconcileHeader = {
  monto_facturado: number | null;
  compras_cargos: number | null;
  source_pdf: string | null;
  saldo_anterior?: number | null;
  monto_facturado_anterior?: number | null;
  monto_pagado_anterior?: number | null;
  abono?: number | null;
  deuda_total?: number | null;
  pdf_total_operaciones?: number | null;
};

/** Every parsed line is a Chilean OCR read (`ocr_*` layouts): a scan, whose known gaps are OCR's. */
function isOcrScan(rows: readonly CcReconcileRow[]): boolean {
  return rows.length > 0 && rows.every((r) => r.parser_layout.startsWith("ocr_"));
}

/**
 * Reconciles one statement's parsed lines (`rows`, one currency) with the figures it prints
 * (`header`). The rule: wherever the statement prints a figure its lines can reproduce, the PARSED
 * LINES must reproduce it — a check of printed figures against each other is no evidence about
 * the parse (`reads_lines: false`) and never verifies a statement by itself.
 *
 * - Pesos, «TOTAL OPERACIONES» printed (Santander, BCI's operaciones subtotal): the parsed
 *   operaciones, refunds netted, equal it to the peso, both ways (`operaciones_lines`) — a doubled
 *   reading of a line is as wrong as a lost one.
 * - Santander pesos, «Monto Total Facturado» printed: one of the bank's identities built from the
 *   parsed lines (operaciones — or the printed total once `operaciones_lines` holds it equal — plus
 *   the parsed section 3, with the saldo / previous period's carries) equals it within the issuer's
 *   band; never the header alone.
 * - BCI pesos: parsed operaciones + section 3 = Monto Total Facturado (the issuer's band).
 * - Foreign currency: the parsed operaciones equal the printed compras to the cent
 *   (`header_compras_vs_operaciones`); with no compras printed, the monto check reads the lines.
 *
 * A statement none of whose checks reads its lines is imported as before and reported
 * (`unverified_reason`). On an OCR'd scan the line checks are reported, never enforced.
 */
export function reconcileBillingMonthMovements(
  billingMonth: string,
  rows: readonly CcReconcileRow[],
  header: CcReconcileHeader
): CcImportReconcileResult {
  // Monto facturado must match every PDF line on the statement (including rows that
  // share a purchase key with a prior statement). Cross-source dedupe is for web paste only.
  const facturadoRows = rows.filter((r) => !r.from_web_paste);
  const currency = reconcileCurrencyFromRows(facturadoRows);
  const parsed =
    !isHomeCurrency(currency)
      ? sumParsedSectionsUsd(facturadoRows)
      : sumParsedSectionsClp(facturadoRows);
  const checks: CcImportReconcileCheck[] = [];
  const ocrScan = isOcrScan(facturadoRows);
  const add = (check: Omit<CcImportReconcileCheck, "enforced">) =>
    checks.push({ ...check, enforced: !(ocrScan && check.reads_lines) });
  const monto = header.monto_facturado;
  const compras = header.compras_cargos;
  const opPdf = header.pdf_total_operaciones ?? null;
  const reconcileIssuer = reconcileIssuerForRows(facturadoRows);
  const bciLider = reconcileIssuer.slug === "bci";

  if (currency === "clp" && opPdf != null) { // convention-ok: the Chilean issuers' national statement layout is in pesos; every other statement reconciles by the international layout
    const actual = parsed.parsed_operaciones + parsed.parsed_operaciones_credits;
    add({
      code: "operaciones_lines",
      ok: closeEnough(actual, opPdf, TOL_CLP),
      expected: opPdf,
      actual,
      delta: actual - opPdf,
      detail: "parsed operaciones (refunds netted) vs printed TOTAL OPERACIONES",
      reads_lines: true,
    });
  }

  if (currency === "clp" && monto != null && monto > 0) { // convention-ok: the Chilean issuers' national statement layout is in pesos; every other statement reconciles by the international layout
    if (bciLider) {
      const billed = parsed.parsed_operaciones + parsed.parsed_cargos_abonos;
      const tol = Math.max(TOL_CLP, Math.abs(monto) * reconcileIssuer.monto_facturado_tolerance_pct);
      add({
        code: "monto_facturado",
        ok: closeEnough(billed, monto, tol),
        expected: monto,
        actual: billed,
        delta: billed - monto,
        detail: "operaciones+cargos vs Monto Total Facturado",
        reads_lines: true,
      });
    } else {
      const saldo = header.saldo_anterior ?? 0;
      let cargos = parsed.parsed_cargos_abonos;
      const pagado = header.monto_pagado_anterior;
      if (
        pagado != null &&
        cargos !== 0 &&
        Math.abs(Math.abs(cargos) - Math.abs(pagado)) <= Math.max(TOL_CLP, Math.abs(pagado) * 0.01)
      ) {
        cargos = 0;
      }
      const pay = parsed.parsed_mid_period_payments;
      const montoPrev = header.monto_facturado_anterior;
      // The printed operaciones stand for the parsed ones only beside `operaciones_lines`, which
      // holds the two equal; every candidate carries the parsed section 3.
      const operaciones = opPdf != null ? [parsed.parsed_operaciones, opPdf] : [parsed.parsed_operaciones];
      const candidates: number[] = [];
      for (const op of operaciones) {
        candidates.push(op + cargos + saldo, op + cargos);
        if (pay !== 0) candidates.push(op + cargos + pay);
        if (montoPrev != null && pagado != null) candidates.push(montoPrev + op + cargos + pagado);
      }
      const billed = candidates.reduce((best, c) => (Math.abs(c - monto) < Math.abs(best - monto) ? c : best));
      const tol = Math.max(TOL_CLP, Math.abs(monto) * reconcileIssuer.monto_facturado_tolerance_pct);
      add({
        code: "monto_facturado",
        ok: closeEnough(billed, monto, tol),
        expected: monto,
        actual: billed,
        delta: billed - monto,
        detail: "operaciones+cargos(+saldo_anterior | +payments | +previous period) vs Monto Total Facturado",
        reads_lines: true,
      });
    }
  }

  if (!isHomeCurrency(currency)) {
    const saldo = header.saldo_anterior;
    const abono = header.abono;
    const deuda = header.deuda_total;
    if (saldo != null && abono != null && compras != null && deuda != null) {
      const traspaso = parsed.parsed_traspaso_nacional;
      const expected = saldo + abono + compras + traspaso;
      // A card can bill interest and fees (section 3) on top of the purchases.
      const ok =
        closeEnough(expected, deuda, TOL_USD) || closeEnough(expected + parsed.parsed_cargos_abonos, deuda, TOL_USD);
      add({
        code: "usd_balance",
        ok,
        expected: deuda,
        actual: expected,
        delta: expected - deuda,
        detail: "saldo+abono+compras+traspaso vs deuda_total",
        reads_lines: false,
      });
    }
  }

  // The parsed lines against the printed compras: a statement whose lines were all lost still
  // prints its compras, so the check runs whatever the lines add up to.
  if (compras != null && compras > 0) {
    add({
      code: "header_compras_vs_operaciones",
      ok: closeEnoughOperaciones(parsed.parsed_operaciones, compras, currency),
      expected: compras,
      actual: parsed.parsed_operaciones,
      delta: compras - parsed.parsed_operaciones,
      detail: "parsed operaciones vs header compras/cargos",
      reads_lines: true,
    });
  }

  /**
   * USD equivalent of the CLP `monto_facturado` check.
   *
   * Two shapes occur across the corpus and neither is wrong, so this accepts either rather than
   * forcing one identity: sometimes the billed total is just the period's charges (·0781 23/06/2026:
   * monto = compras, with a saldo anterior NOT carried), and sometimes it is those
   * charges plus the prior balance and its payment (·0161 24/01/2024: monto = compras + the
   * prior balance − its payment), and sometimes it nets a traspaso de deuda internacional (compras − traspaso = monto) —
   * an abono that moves the USD debt onto the CLP side of the same card, so no cash leaves the
   * checking account and the card's total debt is unchanged.
   * Forcing a single formula would fail legitimate statements — and because
   * `assertCcImportReconcilesOrThrow` gates writes, a false failure blocks a real import.
   *
   * With compras printed this is a header-consistency check; the line-level guard is
   * `header_compras_vs_operaciones` above, which is what actually catches a dropped charge.
   */
  if (!isHomeCurrency(currency) && monto != null && monto > 0) {
    const saldo = header.saldo_anterior ?? 0;
    const abono = header.abono ?? 0;
    const comprasForMonto = compras ?? parsed.parsed_operaciones;
    const traspaso = parsed.parsed_traspaso_nacional;
    const candidates = [
      comprasForMonto,
      comprasForMonto + saldo + abono,
      comprasForMonto + traspaso,
      comprasForMonto + saldo + abono + traspaso,
      // A card can bill interest and fees (section 3) on top of the purchases.
      comprasForMonto + parsed.parsed_cargos_abonos,
      comprasForMonto + parsed.parsed_cargos_abonos + saldo + abono,
    ];
    const best = candidates.reduce((a, b) => (Math.abs(b - monto) < Math.abs(a - monto) ? b : a));
    add({
      code: "monto_facturado",
      ok: candidates.some((c) => closeEnough(c, monto, TOL_USD)),
      expected: monto,
      actual: best,
      delta: monto - best,
      detail: "compras, or compras+saldo+abono, vs monto facturado",
      reads_lines: compras == null,
    });
  }

  const base = { billing_month: billingMonth, source_pdf: header.source_pdf, currency, parsed_sums: parsed, row_count: facturadoRows.length };
  if (checks.length === 0) {
    return { ...base, ok: true, skipped: true, skip_reason: "no_header_totals", checks: [], unverified_reason: "the statement prints no total" };
  }
  const unenforcedMisses = checks.filter((c) => !c.enforced && !c.ok);
  const unverified_reason = !checks.some((c) => c.reads_lines)
    ? `no printed figure the parsed lines add up to (only ${checks.map((c) => c.code).join(", ")}, which compare printed figures)`
    : unenforcedMisses.length > 0
      ? `OCR scan: ${unenforcedMisses.map((c) => `${c.code} printed ${c.expected} vs parsed ${c.actual}`).join("; ")}`
      : null;
  return {
    ...base,
    ok: checks.every((c) => !c.enforced || c.ok),
    skipped: false,
    skip_reason: null,
    checks,
    unverified_reason,
  };
}

function billingMonthOfStatement(statement: CardCanonicalStatement): string | null {
  return billingMonthForCcStatement({ statement_date: statement.close, period_to: statement.period_to });
}

function canonicalLineToReconcileRow(statement: CardCanonicalStatement, line: CardCanonicalLine): CcReconcileRow {
  const inst = line.installment;
  const { amount_clp, amount_usd } = storedCardLineAmounts(line);
  const sourcePdf = statement.document.trim();
  return {
    currency: statement.currency,
    installment_flag: inst != null,
    merchant: line.merchant || null,
    amount_clp,
    // A third currency's line rides in the foreign slot, in its own statement only.
    amount_usd: amount_usd ?? (line.currency === statement.currency && !isHomeCurrency(line.currency) ? line.amount : 0),
    valor_cuota_mensual_clp: inst?.cuota_amount ?? 0,
    valor_cuota_mensual_usd: 0,
    nro_cuota_current: inst?.number || null,
    nro_cuota_total: inst?.count || null,
    // The parser's layout, as the row states it (none is a parser bug: `classifyCcStatementLine` throws).
    parser_layout: line.document.section,
    dedupe_key: line.document.dedupe_key,
    row_id: line.document.line_id,
    transaction_date: storedCardLineDate(line.printed_transaction_date, line.transaction_date),
    posting_date: storedCardLineDate(line.printed_posting_date, line.posting_date),
    from_web_paste: isListingSourceKind(ccStatementSourceKindOf(sourcePdf)),
    source_pdf: sourcePdf || null,
  };
}

function purchaseDateForReconcileRow(row: CcReconcileRow): string {
  return row.transaction_date ?? row.posting_date ?? "";
}

function isPaymentReconcileRow(row: CcReconcileRow): boolean {
  return isCcPaymentMerchant(row.merchant) || row.amount_clp < 0;
}

function reconcilePaymentRowsMatch(a: CcReconcileRow, b: CcReconcileRow): boolean {
  if (a.installment_flag || b.installment_flag) return false;
  if (a.currency !== "clp" || b.currency !== "clp") return false; // convention-ok: the Chilean issuers' national statement layout is in pesos; every other statement reconciles by the international layout
  if (!isPaymentReconcileRow(a) || !isPaymentReconcileRow(b)) return false;
  const absA = Math.abs(a.amount_clp);
  const absB = Math.abs(b.amount_clp);
  return absA > 0 && absA === absB;
}

export function reconcilePurchaseRowsMatch(a: CcReconcileRow, b: CcReconcileRow): boolean {
  if (a.installment_flag || b.installment_flag) return false;
  if (a.currency !== "clp" || b.currency !== "clp") return false; // convention-ok: the Chilean issuers' national statement layout is in pesos; every other statement reconciles by the international layout
  const crossSource = Boolean(a.from_web_paste) !== Boolean(b.from_web_paste);
  if (isPaymentReconcileRow(a) || isPaymentReconcileRow(b)) {
    if (!crossSource) {
      if (a.amount_clp !== b.amount_clp) return false;
      return isCcPaymentMerchant(a.merchant) && isCcPaymentMerchant(b.merchant);
    }
    return reconcilePaymentRowsMatch(a, b);
  }
  if (a.amount_clp !== b.amount_clp || a.amount_clp <= 0) return false;
  if (
    !crossSource &&
    purchaseDateForReconcileRow(a) !== purchaseDateForReconcileRow(b)
  ) {
    return false;
  }
  return merchantsMatchForCrossDedupe(a.merchant, b.merchant);
}

function pickPreferredReconcilePurchase(prev: CcReconcileRow, next: CcReconcileRow): CcReconcileRow {
  const prevWeb = prev.from_web_paste === true;
  const nextWeb = next.from_web_paste === true;
  if (prevWeb !== nextWeb) return prevWeb ? next : prev;
  return prev;
}

/** Collapse web-paste vs PDF one-shots that share date, amount, and merchant stem. */
export function dedupeCrossSourceReconcileRows(rows: readonly CcReconcileRow[]): CcReconcileRow[] {
  const installments: CcReconcileRow[] = [];
  const purchases: CcReconcileRow[] = [];
  for (const row of rows) {
    if (row.installment_flag) installments.push(row);
    else purchases.push(row);
  }

  const merged: CcReconcileRow[] = [];
  for (const row of purchases) {
    const idx = merged.findIndex((prev) => reconcilePurchaseRowsMatch(prev, row));
    if (idx < 0) merged.push(row);
    else merged[idx] = pickPreferredReconcilePurchase(merged[idx]!, row);
  }

  return [...installments, ...merged];
}

export function dbLineToReconcileRow(
  line: ReturnType<typeof listCcStatementLinesForStatement>[number],
  stmt: { currency: string; layout: string; source_pdf: string; source_kind: string }
): CcReconcileRow {
  // The reconcile row has a peso slot and one foreign slot (the international statement's rules):
  // a peso line fills the first with its own amount and cuota, a foreign line the second. The
  // foreign slot holds one currency per statement — dollars (the listing bucket's second currency)
  // or the statement's own; a line in any other currency has no slot there.
  const home = isHomeCurrency(line.currency);
  if (!home && !lineHasPesoDollarView(line.currency) && line.currency !== stmt.currency) {
    throw new Error(
      `card line ${line.id}: a ${line.currency.toUpperCase()} line on a ${stmt.currency.toUpperCase()} statement (${stmt.source_pdf}) has no slot in that statement's reconcile`
    );
  }
  const amount = line.amount ?? 0;
  const cuota = line.cuota_amount ?? 0;
  return {
    currency: stmt.currency,
    installment_flag: line.installment_flag,
    merchant: line.merchant,
    amount_clp: home ? amount : 0,
    amount_usd: home ? 0 : amount,
    valor_cuota_mensual_clp: home ? cuota : 0,
    valor_cuota_mensual_usd: home ? 0 : cuota,
    nro_cuota_current: line.nro_cuota_current,
    nro_cuota_total: line.nro_cuota_total,
    // A stored statement always has a layout (`cc_statements.layout` NOT NULL).
    parser_layout: stmt.layout,
    dedupe_key: line.dedupe_key,
    row_id: line.parser_row_id,
    transaction_date: line.transaction_date,
    posting_date: line.posting_date,
    from_web_paste: isListingSourceKind(stmt.source_kind),
    source_pdf: stmt.source_pdf,
  };
}

function findPdfAnchorForBillingMonth(
  accountId: number,
  billingMonth: string,
  currency: string = "clp",
  sourcePdf?: string | null
): CcReconcileHeader | null {
  let best: CcReconcileHeader & { score: number } | null = null;
  const pdfFilter = String(sourcePdf ?? "").trim();

  for (const st of listCcStatementsForAccount(accountId)) {
    if (st.billing_month !== billingMonth) continue;
    if (pdfFilter && st.source_pdf !== pdfFilter) continue;
    if (isListingSourceKind(st.source_kind)) continue;
    if (st.currency !== currency) continue;
    const monto = st.monto_facturado;
    const compras = st.compras_cargos;
    if (isHomeCurrency(currency)) {
      if ((monto == null || monto <= 0) && (compras == null || compras <= 0)) continue;
    } else {
      const deuda = st.deuda_total;
      if (
        (deuda == null || deuda === 0) &&
        (compras == null || compras === 0) &&
        (st.saldo_anterior ?? 0) === 0
      ) {
        continue;
      }
    }
    const score =
      !isHomeCurrency(currency)
        ? Math.abs(st.deuda_total ?? 0) + Math.abs(compras ?? 0) * 0.01
        : (monto ?? 0) + (compras ?? 0) * 0.01;
    if (!best || score > best.score) {
      best = {
        source_pdf: st.source_pdf,
        monto_facturado: monto,
        compras_cargos: compras,
        saldo_anterior: st.saldo_anterior,
        abono: st.abono,
        deuda_total: st.deuda_total,
        score,
      };
    }
  }
  if (!best) return null;
  const { score: _score, ...header } = best;
  return header;
}

export function mergeImportReconcileHeader(
  dbAnchor: CcReconcileHeader | null,
  csvHeader: CcReconcileHeader | null
): CcReconcileHeader | null {
  if (!dbAnchor && !csvHeader) return null;
  if (!dbAnchor) return csvHeader;
  if (!csvHeader) return dbAnchor;
  const dbAbono =
    dbAnchor.abono != null && dbAnchor.abono !== 0 ? dbAnchor.abono : null;
  const dbCompras =
    dbAnchor.compras_cargos != null && dbAnchor.compras_cargos !== 0
      ? dbAnchor.compras_cargos
      : null;
  return {
    monto_facturado: dbAnchor.monto_facturado ?? csvHeader.monto_facturado,
    compras_cargos: csvHeader.compras_cargos ?? dbCompras,
    source_pdf: dbAnchor.source_pdf ?? csvHeader.source_pdf,
    saldo_anterior: csvHeader.saldo_anterior ?? dbAnchor.saldo_anterior,
    monto_facturado_anterior:
      csvHeader.monto_facturado_anterior ?? dbAnchor.monto_facturado_anterior,
    monto_pagado_anterior: csvHeader.monto_pagado_anterior ?? dbAnchor.monto_pagado_anterior,
    abono: csvHeader.abono ?? dbAbono,
    deuda_total: csvHeader.deuda_total ?? dbAnchor.deuda_total,
    pdf_total_operaciones: csvHeader.pdf_total_operaciones ?? dbAnchor.pdf_total_operaciones,
  };
}

/** A header amount as the reconcile reads it: dollars to the cent, pesos whole; null when not printed. */
function headerAmount(statement: CardCanonicalStatement, raw: number | null): number | null {
  if (raw == null) return null;
  if (!isHomeCurrency(statement.currency)) return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null;
  const n = Math.trunc(raw);
  return n !== 0 ? n : raw === 0 ? 0 : null;
}

function headerFromStatement(statement: CardCanonicalStatement | undefined): CcReconcileHeader {
  if (!statement) {
    return { monto_facturado: null, compras_cargos: null, source_pdf: null };
  }
  const h = statement.header;
  const montoRaw = h.monto_facturado ?? 0;
  const comprasRaw = h.compras_cargos ?? 0;
  const usd = !isHomeCurrency(statement.currency);
  const monto = usd ? (montoRaw > 0 ? Math.round(montoRaw * 100) / 100 : null) : Math.trunc(montoRaw) > 0 ? Math.trunc(montoRaw) : null;
  const compras = usd
    ? comprasRaw !== 0
      ? Math.round(comprasRaw * 100) / 100
      : null
    : Math.trunc(comprasRaw) > 0
      ? Math.trunc(comprasRaw)
      : null;
  return {
    monto_facturado: monto,
    compras_cargos: compras,
    source_pdf: statement.document.trim() || null,
    saldo_anterior: headerAmount(statement, h.saldo_anterior),
    monto_facturado_anterior: headerAmount(statement, h.monto_facturado_anterior),
    monto_pagado_anterior: headerAmount(statement, h.monto_pagado_anterior),
    abono: headerAmount(statement, h.abono),
    deuda_total: headerAmount(statement, h.deuda_total),
    pdf_total_operaciones: headerAmount(statement, h.pdf_total_operaciones),
  };
}

export function buildProjectedReconcileRows(
  accountId: number,
  billingMonth: string,
  incoming: readonly CardCanonicalStatement[],
  replaceStatementKeys: ReadonlySet<string>,
  opts?: { pdfReconcileOnly?: boolean }
): CcReconcileRow[] {
  const pdfReconcileOnly = opts?.pdfReconcileOnly === true;
  const byDedupe = new Map<string, CcReconcileRow>();
  const withoutKey: CcReconcileRow[] = [];

  const addRow = (row: CcReconcileRow, dedupeKeys: string[], statementKey: string) => {
    const rowId = String(row.row_id ?? "").trim();
    if (rowId) {
      byDedupe.set(`${statementKey}\trow:${rowId}`, row);
      return;
    }
    const dk = dedupeKeys.find((k) => k.trim()) ?? row.dedupe_key ?? "";
    if (dk) {
      byDedupe.set(`${statementKey}\t${dk}`, row);
      return;
    }
    const stem = merchantStemForInstallmentDedupe(row.merchant);
    if (stem) {
      const alt = `${statementKey}\t${normalizeStemBucketKey(row, stem)}`;
      byDedupe.set(alt, row);
      return;
    }
    withoutKey.push(row);
  };

  for (const st of listCcStatementsForAccount(accountId)) {
    if (st.billing_month !== billingMonth) continue;
    if (pdfReconcileOnly && isListingSourceKind(st.source_kind)) continue;
    const stmtKey = `${st.card_group}\t${st.source_pdf}\t${st.statement_date}`;
    if (replaceStatementKeys.has(stmtKey)) continue;
    for (const line of listCcStatementLinesForStatement(st.id)) {
      const row = dbLineToReconcileRow(line, st);
      const keys = canonicalCcLineDedupeKeys(st.card_group, {
        installment: row.installment_flag,
        dateIso: parseDdMmYyToIso(row.transaction_date ?? "") ?? parseDdMmYyToIso(row.posting_date ?? ""),
        merchant: row.merchant ?? "",
        amountClp: row.amount_clp,
        documentKey: row.dedupe_key,
      });
      addRow(row, keys, stmtKey);
    }
  }

  for (const statement of incoming) {
    if (billingMonthOfStatement(statement) !== billingMonth) continue;
    if (pdfReconcileOnly && isListingSourceKind(ccStatementSourceKindOf(statement.document))) continue;
    const stmtKey = cardStatementKey(statement);
    for (const line of statement.lines) {
      const row = canonicalLineToReconcileRow(statement, line);
      const keys = canonicalCcLineDedupeKeys(statement.card_group, {
        installment: row.installment_flag,
        dateIso: line.transaction_date ?? line.posting_date,
        merchant: row.merchant ?? "",
        amountClp: row.amount_clp,
        documentKey: row.dedupe_key,
      });
      addRow(row, keys, stmtKey);
    }
  }

  const merged = [...byDedupe.values(), ...withoutKey];
  if (pdfReconcileOnly) {
    return merged;
  }
  return dedupeCrossSourceReconcileRows(merged);
}

function normalizeStemBucketKey(row: CcReconcileRow, stem: string): string {
  const date =
    row.transaction_date ??
    row.posting_date ??
    "";
  return `stem:${row.currency}:${date}:${stem}:${row.amount_clp}`;
}

function affectedBillingMonths(incoming: readonly CardCanonicalStatement[]): string[] {
  const months = new Set<string>();
  for (const statement of incoming) {
    const bm = billingMonthOfStatement(statement);
    if (bm) months.add(bm);
  }
  return [...months].sort();
}

/** A reconcile row's own amount as the statement prints it: a cuota line's cuota, else its amount. */
function printedRowAmount(row: CcReconcileRow): number {
  if (!isHomeCurrency(row.currency)) return row.amount_usd;
  return row.installment_flag ? cuotaAmountClp(row) : row.amount_clp;
}

function formatReconcileAmount(n: number, currency: string): string {
  const abs = Math.abs(n).toLocaleString("es-CL", { maximumFractionDigits: 2 });
  return `${n < 0 ? "-" : ""}${isHomeCurrency(currency) ? "$" : `${currency.toUpperCase()} `}${abs}`;
}

/**
 * Lines of one statement printed more than once on the same day, at the same amount, with the same
 * merchant letters and digits (one rendering may carry a glued column after them, «… COMPRAS
 * P.A.T.») — the shape of a statement read twice and merged badly (also of genuine twin purchases,
 * so a hint, never a verdict).
 */
export function repeatedReconcileRows(rows: readonly CcReconcileRow[]): { date: string; merchant: string; amount: number; count: number }[] {
  const byDayAmount = new Map<string, { letters: string; merchant: string; date: string; amount: number }[]>();
  for (const row of rows) {
    if (row.from_web_paste) continue;
    const date = purchaseDateForReconcileRow(row);
    const amount = printedRowAmount(row);
    const key = `${date}\t${amount}`;
    const merchant = String(row.merchant ?? "").replace(/\s+/g, " ").trim();
    byDayAmount.set(key, [...(byDayAmount.get(key) ?? []), { letters: merchant.toUpperCase().replace(/[^A-Z0-9]/g, ""), merchant, date, amount }]);
  }
  const out: { date: string; merchant: string; amount: number; count: number }[] = [];
  for (const group of byDayAmount.values()) {
    if (group.length < 2) continue;
    const clusters: { letters: string; merchant: string; date: string; amount: number; count: number }[] = [];
    for (const r of [...group].sort((x, y) => x.letters.length - y.letters.length)) {
      const c = clusters.find((k) => r.letters.startsWith(k.letters));
      if (c) c.count += 1;
      else clusters.push({ ...r, count: 1 });
    }
    for (const c of clusters) if (c.count > 1) out.push({ date: c.date, merchant: c.merchant, amount: c.amount, count: c.count });
  }
  return out;
}

/**
 * What a person needs to fix a refused statement, one fact per line: the statement, each failed
 * check's printed figure, parsed sum and difference, and the rows printed more than once.
 */
export function reconcileFailureMessage(result: CcImportReconcileResult, rows: readonly CcReconcileRow[]): string {
  const cur = result.currency;
  const lines = [
    `CC import reconcile failed for ${result.billing_month} (${result.source_pdf ?? "statement"}, ${cur.toUpperCase()}): ` +
      "the parsed lines do not add up to the figures the statement prints; nothing was written for this card.",
  ];
  for (const c of result.checks.filter((x) => x.enforced && !x.ok)) {
    const printed = c.expected != null ? formatReconcileAmount(c.expected, cur) : "—";
    const parsedSum = c.actual != null ? formatReconcileAmount(c.actual, cur) : "—";
    const diff = c.expected != null && c.actual != null ? c.actual - c.expected : null;
    const diffText = diff == null ? "—" : `${diff > 0 ? "+" : ""}${formatReconcileAmount(diff, cur)}`;
    lines.push(`${c.code}: printed ${printed}, parsed lines ${parsedSum}, difference ${diffText} (${c.detail})`);
  }
  const repeated = repeatedReconcileRows(rows);
  if (repeated.length > 0) {
    const sum = repeated.reduce((n, g) => n + g.amount * (g.count - 1), 0);
    lines.push(
      `Rows printed more than once (same day, amount and merchant; extra copies sum ${formatReconcileAmount(sum, cur)} — a doubled reading of the PDF?): ` +
        repeated.map((g) => `${g.date} ${g.merchant} ${formatReconcileAmount(g.amount, cur)} ×${g.count}`).join("; ")
    );
  }
  lines.push("Fix the parse of this statement (or quarantine it) and import again.");
  return lines.join("\n");
}

export function assertCcImportReconcilesOrThrow(
  accountId: number,
  incoming: readonly CardCanonicalStatement[],
  opts?: { replaceStatementKeys?: ReadonlySet<string> }
): CcImportReconcileResult[] {
  const replaceKeys = opts?.replaceStatementKeys ?? new Set<string>();
  const results: CcImportReconcileResult[] = [];

  for (const billingMonth of affectedBillingMonths(incoming)) {
    const incomingForMonth = incoming.filter((st) => billingMonthOfStatement(st) === billingMonth);
    const pdfIncoming = incomingForMonth.filter(
      (st) => st.lines.length > 0 && !isListingSourceKind(ccStatementSourceKindOf(st.document))
    );

    if (pdfIncoming.length === 0) {
      continue;
    }

    const projectedRows = buildProjectedReconcileRows(accountId, billingMonth, incoming, replaceKeys, {
      pdfReconcileOnly: true,
    });

    for (const sourcePdf of [...new Set(pdfIncoming.map((st) => st.document.trim()).filter(Boolean))].sort()) {
      const stmtPdfIncoming = pdfIncoming.filter((st) => st.document.trim() === sourcePdf);
      const reconcileCurrencies = [...new Set(stmtPdfIncoming.map((st) => st.currency))].sort();

      for (const headerCurrency of reconcileCurrencies) {
        const csvHeader = headerFromStatement(stmtPdfIncoming.find((st) => st.currency === headerCurrency));
        const dbAnchor = findPdfAnchorForBillingMonth(
          accountId,
          billingMonth,
          headerCurrency,
          sourcePdf
        );
        const header = mergeImportReconcileHeader(dbAnchor, csvHeader);

        const statementLabel = header?.source_pdf ?? sourcePdf;
        const statement = stmtPdfIncoming.find((st) => st.currency === headerCurrency);
        // A foreign statement that prints no total is held to the card feed's SALDO INICIAL for
        // its close and currency (`assertFeedClosesMatchStatements`, run by the same write over
        // what its lines bill): that feed close is the check its lines get.
        const feedClose = feedBillingCloseForMonth(accountId, billingMonth);
        const statementCloseIso = statement ? (parseDdMmYyToIso(statement.period_to ?? "") ?? parseDdMmYyToIso(statement.close)) : null;
        const heldToFeedClose =
          !isHomeCurrency(headerCurrency) &&
          feedClose != null &&
          feedClose.close_date === statementCloseIso &&
          feedClose.saldo_inicial[headerCurrency] != null;
        const noTotals = (): void => {
          results.push({
            billing_month: billingMonth,
            source_pdf: statementLabel,
            currency: headerCurrency,
            ok: true,
            skipped: true,
            skip_reason: "no_header_totals",
            checks: [],
            parsed_sums: { parsed_operaciones: 0, parsed_operaciones_credits: 0, parsed_cargos_abonos: 0, parsed_cuotas: 0, parsed_mid_period_payments: 0, parsed_traspaso_nacional: 0 },
            row_count: 0,
            unverified_reason: heldToFeedClose ? null : "the statement prints no total",
          });
        };
        if (!header) {
          noTotals();
          continue;
        }
        if (
          headerCurrency === "clp" && // convention-ok: the Chilean issuers' national statement layout is in pesos; every other statement reconciles by the international layout
          (header.monto_facturado ?? 0) <= 0 &&
          (header.compras_cargos ?? 0) <= 0 &&
          header.pdf_total_operaciones == null
        ) {
          noTotals();
          continue;
        }
        if (
          !isHomeCurrency(headerCurrency) &&
          (header.deuda_total ?? 0) === 0 &&
          (header.monto_facturado ?? 0) <= 0 &&
          (header.compras_cargos ?? 0) === 0 &&
          (header.saldo_anterior ?? 0) === 0
        ) {
          noTotals();
          continue;
        }

        const rows = projectedRows.filter(
          (r) => r.currency === headerCurrency && String(r.source_pdf ?? "").trim() === sourcePdf
        );
        const reconciled = reconcileBillingMonthMovements(billingMonth, rows, header);
        const result =
          heldToFeedClose && !reconciled.checks.some((c) => c.reads_lines && c.enforced)
            ? { ...reconciled, unverified_reason: null }
            : reconciled;
        results.push(result);

        if (!result.ok && !result.skipped) {
          const msg = reconcileFailureMessage(result, rows);
          console.error(`[cc-import-reconcile] ${msg}`);
          throw new CcStatementImportReconcileError(msg, result);
        }
      }
    }
  }

  return results;
}


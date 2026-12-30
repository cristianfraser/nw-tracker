import { canonicalCcLineDedupeKeys } from "./ccDedupeKey.js";
import { ccIssuerBySlug, ccIssuerForParserLayout, type CcIssuer } from "./ccIssuers.js";
import { billingMonthForCcStatement } from "./cards/statementMonth.js";
import { feedCrossCheckComparesStatement } from "./ccBillingCloses.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import { merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import {
  isInstallmentContractSummaryMerchant,
  merchantStemForInstallmentDedupe,
} from "./ccInstallmentLineDedupe.js";
import { classifyCcStatementLine, isGarbledUsdStatementMerchant } from "./ccStatementSection3.js";
import { listCcStatementLinesForStatement, listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import {
  cardStatementKey,
  parseDdMmYyToIso,
  statementLayoutFamily,
  storedCardLineDate,
  isCcPaymentMerchant,
  isCcTraspasoDeudaMerchant,
  type CardCanonicalLine,
  type CardCanonicalStatement,
  type CardStatementLayoutFamily,
  type CardStatementUnverifiedLines,
} from "nw-tracker-contracts";
import { currenciesPayload, roundToCurrency, toMinorIn } from "./displayUnits.js";
import { sameCoin } from "./matching/money.js";
import { IngestRefusal } from "./ingestReceiver.js";

/**
 * A reconcile row: one statement line in its own `currency` (a statement's lines are in the
 * statement's currency; a listing bucket's may not be), `amount` as printed, `cuota_amount` the
 * cuota a cuota line prints (0 when none), and the `family` of the document it was read from
 * (`statementLayoutFamily`), whose rules it reconciles by.
 */
export type CcReconcileRow = {
  currency: string;
  family: CardStatementLayoutFamily;
  installment_flag: boolean;
  merchant: string | null;
  amount: number;
  cuota_amount: number;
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

/** Said of the reading, not of the statement: a page or a figure the parser missed looks the same as one not printed. */
export const NO_PRINTED_TOTAL_REASON = "the reading found no printed total";

export type CcParsedSectionSums = {
  parsed_operaciones: number;
  /**
   * Credits outside section 3 that are no payment (a refund, `operaciones_credit`): the bank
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
  /**
   * Which check verified the lines when `unverified_reason` is null: a printed figure they
   * reproduce, or the close the card feed saw. Null on an unverified or failed statement.
   */
  verified_by: "printed_total" | "feed_close" | null;
  /** What the statement's lines bill, signed ({@link statementChainLinesSum}): the successor check's operand. */
  lines_billed: number;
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

/** A cuota line's billed cuota as printed; a line that prints no cuota of its own bills its amount. */
function rowCuotaAmount(row: CcReconcileRow): number {
  return row.cuota_amount !== 0 ? row.cuota_amount : row.amount;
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
 * The rule set of `ccStatementLineRules.json` a document family classifies its one-shot lines by:
 * the file keys its two sets by the printed currency of the Chilean issuers' two documents.
 */
const LINE_RULE_SET = {
  national: "clp", // convention-ok: the line-rules file's own key for the national document's rule set
  international: "usd", // convention-ok: the line-rules file's own key for the international document's rule set
} as const satisfies Record<CardStatementLayoutFamily, Parameters<typeof classifyCcStatementLine>[0]["currency"]>;

/**
 * Sums a statement's parsed lines by statement section, in the statement's `currency` (lines in
 * any other currency are not this statement's), each sum rounded to that currency's coin. One rule
 * for every statement: one dedupe per parsed row; a cuota line counts its billed cuota in the
 * cuotas, and in the operaciones only when it bills one (`installmentCuotaCountsTowardOperaciones`);
 * a one-shot line goes to the section `classifyCcStatementLine` places it in under its family's
 * rule set — the rules the parse-time `cc_statement_reconcile.sum_parsed_sections` reads too; a
 * traspaso de deuda in section 3 is tallied apart, whatever the document.
 */
export function sumParsedSections(
  rows: readonly CcReconcileRow[],
  currency: string,
  family: CardStatementLayoutFamily
): CcParsedSectionSums {
  const seenDedupe = new Set<string>();
  let operaciones = 0;
  let cargos_abonos = 0;
  let cuotas = 0;
  let midPeriodPayments = 0;
  let operacionesCredits = 0;
  let traspaso_nacional = 0;

  for (const row of rows) {
    if (row.currency !== currency) continue;
    // The international document's pdftotext can glue a page counter («… DE 2») onto a merchant,
    // with a wrong amount: such a row is the rendering's artifact, never a line, and takes no
    // dedupe slot.
    if (family === "international" && isGarbledUsdStatementMerchant(row.merchant)) continue;
    const dk = reconcileMovementDedupeKey(row);
    if (dk) {
      if (seenDedupe.has(dk)) continue;
      seenDedupe.add(dk);
    }

    if (row.installment_flag) {
      if (isInstallmentContractSummaryMerchant(row.merchant)) continue;
      const cuota = rowCuotaAmount(row);
      if (cuota !== 0) {
        cuotas += cuota;
        if (installmentCuotaCountsTowardOperaciones(row)) operaciones += cuota;
      }
      continue;
    }

    const section = classifyCcStatementLine({
      currency: LINE_RULE_SET[family],
      merchant: row.merchant,
      parser_layout: row.parser_layout,
      amount: row.amount,
    });
    if (section === "operaciones") operaciones += row.amount;
    else if (section === "cargos_abonos") {
      cargos_abonos += row.amount;
      if (isCcTraspasoDeudaMerchant(row.merchant)) traspaso_nacional += row.amount;
    } else if (section === "mid_period_payments") midPeriodPayments += row.amount;
    else if (section === "operaciones_credit") operacionesCredits += row.amount;
  }

  return {
    parsed_operaciones: roundToCurrency(operaciones, currency),
    parsed_operaciones_credits: roundToCurrency(operacionesCredits, currency),
    parsed_cargos_abonos: roundToCurrency(cargos_abonos, currency),
    parsed_cuotas: roundToCurrency(cuotas, currency),
    parsed_mid_period_payments: roundToCurrency(midPeriodPayments, currency),
    parsed_traspaso_nacional: roundToCurrency(traspaso_nacional, currency),
  };
}

/**
 * What a statement's lines bill, signed, in the statement's `currency`: every line once (the dedupe
 * and the skipped rows of {@link sumParsedSections}), a one-shot line at its amount whatever its
 * section (a payment or a credit is negative), a cuota line at the cuota it bills (a 00/N row and a
 * contract summary bill nothing). The printed opening balance plus this is the balance the
 * statement closes with, which its successor prints as its own opening (`cards/statementChain.ts`).
 * The parser's `cc_statement_chain.chain_lines_sum` reads the same rows.
 */
export function statementChainLinesSum(rows: readonly CcReconcileRow[], currency: string, family: CardStatementLayoutFamily): number {
  const seenDedupe = new Set<string>();
  let billed = 0;
  for (const row of rows) {
    if (row.currency !== currency || row.from_web_paste) continue;
    if (family === "international" && isGarbledUsdStatementMerchant(row.merchant)) continue;
    const dk = reconcileMovementDedupeKey(row);
    if (dk) {
      if (seenDedupe.has(dk)) continue;
      seenDedupe.add(dk);
    }
    if (row.installment_flag) {
      if (isInstallmentContractSummaryMerchant(row.merchant)) continue;
      if (installmentCuotaCountsTowardOperaciones(row)) billed += rowCuotaAmount(row);
      continue;
    }
    billed += row.amount;
  }
  return roundToCurrency(billed, currency);
}

/**
 * The issuer whose «Monto total facturado» identity the statement follows: the one an
 * issuer-specific parser layout names (BCI Lider), else Santander's — the layout-less statements
 * (Santander, the CMR card's) reconcile by its candidates.
 */
function reconcileIssuerForRows(rows: readonly CcReconcileRow[]): CcIssuer {
  for (const r of rows) {
    const issuer = ccIssuerForParserLayout(r.parser_layout);
    if (issuer) return issuer;
  }
  return ccIssuerBySlug("santander")!;
}

/** The statement a reconcile reads: its currency (its rows') and its document family. */
export type CcReconcileStatement = { currency: string; family: CardStatementLayoutFamily };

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
 * the parse (`reads_lines: false`) and never verifies a statement by itself. Every identity holds to
 * the statement currency's coin (`sameCoin`: a peso, a cent), never within a band: replayed over
 * every stored statement (2026-11-30), no statement whose checks are enforced needed one.
 *
 * The rule set is the document's family (`statementLayoutFamily`), never its currency: the
 * national document's header figures (DEUDA TOTAL with the installment debt in it, SALDO ADEUDADO
 * FINAL, MONTO PAGADO) do not make the international balance identity, by construction.
 *
 * - National, «TOTAL OPERACIONES» printed (Santander, BCI's operaciones subtotal): the parsed
 *   operaciones, refunds netted, equal it to the peso, both ways (`operaciones_lines`) — a doubled
 *   reading of a line is as wrong as a lost one.
 * - National Santander, «Monto Total Facturado» printed: one of the bank's identities built from the
 *   parsed lines (operaciones — or the printed total once `operaciones_lines` holds it equal — plus
 *   the parsed section 3, with the saldo / previous period's carries) equals it; never the header
 *   alone.
 * - National BCI: parsed operaciones + section 3 = Monto Total Facturado.
 * - International: saldo + abono + compras (+ traspaso, + section 3) = deuda (`balance_identity`,
 *   printed figures alone), and the monto candidates; with no compras printed, the monto check
 *   reads the lines.
 * - International, a printed debt of zero and no other total: the opening balance plus the lines is
 *   zero (`zero_debt_lines`).
 * - Either family: the parsed operaciones equal the printed compras to the coin
 *   (`header_compras_vs_operaciones`).
 *
 * A statement none of whose checks reads its lines is imported as before and reported
 * (`unverified_reason`). On an OCR'd scan the line checks are reported, never enforced.
 */
export function reconcileBillingMonthMovements(
  billingMonth: string,
  rows: readonly CcReconcileRow[],
  header: CcReconcileHeader,
  statement: CcReconcileStatement
): CcImportReconcileResult {
  // Monto facturado must match every PDF line on the statement (including rows that
  // share a purchase key with a prior statement). Cross-source dedupe is for web paste only.
  const facturadoRows = rows.filter((r) => !r.from_web_paste);
  const { currency, family } = statement;
  const parsed = sumParsedSections(facturadoRows, currency, family);
  const checks: CcImportReconcileCheck[] = [];
  const ocrScan = isOcrScan(facturadoRows);
  const add = (check: Omit<CcImportReconcileCheck, "enforced">) =>
    checks.push({ ...check, enforced: !(ocrScan && check.reads_lines) });
  const monto = header.monto_facturado;
  const compras = header.compras_cargos;
  const opPdf = header.pdf_total_operaciones ?? null;
  const reconcileIssuer = reconcileIssuerForRows(facturadoRows);
  const bciLider = reconcileIssuer.slug === "bci";

  if (family === "national" && opPdf != null) {
    const actual = parsed.parsed_operaciones + parsed.parsed_operaciones_credits;
    add({
      code: "operaciones_lines",
      ok: sameCoin(actual, opPdf, currency),
      expected: opPdf,
      actual,
      delta: actual - opPdf,
      detail: "parsed operaciones (refunds netted) vs printed TOTAL OPERACIONES",
      reads_lines: true,
    });
  }

  if (family === "national" && monto != null && monto > 0) {
    if (bciLider) {
      const billed = parsed.parsed_operaciones + parsed.parsed_cargos_abonos;
      add({
        code: "monto_facturado",
        ok: sameCoin(billed, monto, currency),
        expected: monto,
        actual: billed,
        delta: billed - monto,
        detail: "operaciones+cargos vs Monto Total Facturado",
        reads_lines: true,
      });
    } else {
      const saldo = header.saldo_anterior ?? 0;
      const cargos = parsed.parsed_cargos_abonos;
      const pagado = header.monto_pagado_anterior;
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
      add({
        code: "monto_facturado",
        ok: sameCoin(billed, monto, currency),
        expected: monto,
        actual: billed,
        delta: billed - monto,
        detail: "operaciones+cargos(+saldo_anterior | +payments | +previous period) vs Monto Total Facturado",
        reads_lines: true,
      });
    }
  }

  if (family === "international") {
    const saldo = header.saldo_anterior;
    const abono = header.abono;
    const deuda = header.deuda_total;
    if (saldo != null && abono != null && compras != null && deuda != null) {
      const traspaso = parsed.parsed_traspaso_nacional;
      const expected = saldo + abono + compras + traspaso;
      // A card can bill interest and fees (section 3) on top of the purchases.
      const ok =
        sameCoin(expected, deuda, currency) || sameCoin(expected + parsed.parsed_cargos_abonos, deuda, currency);
      add({
        code: "balance_identity",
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
      ok: sameCoin(parsed.parsed_operaciones, compras, currency),
      expected: compras,
      actual: parsed.parsed_operaciones,
      delta: compras - parsed.parsed_operaciones,
      detail: "parsed operaciones vs header compras/cargos",
      reads_lines: true,
    });
  }

  /**
   * The international document's `monto_facturado` check.
   *
   * Two shapes occur across the corpus and neither is wrong, so this accepts either rather than
   * forcing one identity: sometimes the billed total is just the period's charges (·1111 23/06/2026:
   * monto = compras, with a saldo anterior NOT carried), and sometimes it is those
   * charges plus the prior balance and its payment (·2222 24/01/2024: monto = compras + the
   * prior balance − its payment), and sometimes it nets a traspaso de deuda internacional (compras − traspaso = monto) —
   * an abono that moves the international debt onto the national side of the same card, so no cash leaves the
   * checking account and the card's total debt is unchanged.
   * Forcing a single formula would fail legitimate statements — and because
   * `assertCcImportReconcilesOrThrow` gates writes, a false failure blocks a real import.
   *
   * With compras printed this is a header-consistency check; the line-level guard is
   * `header_compras_vs_operaciones` above, which is what actually catches a dropped charge.
   */
  if (family === "international" && monto != null && monto > 0) {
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
      ok: candidates.some((c) => sameCoin(c, monto, currency)),
      expected: monto,
      actual: best,
      delta: monto - best,
      detail: "compras, or compras+saldo+abono, vs monto facturado",
      reads_lines: compras == null,
    });
  }

  const linesBilled = statementChainLinesSum(facturadoRows, currency, family);
  // A period that only pays the balance off prints zeros: compras and the billed total read as not
  // printed (`headerFromStatement`), so no check above runs, yet the printed debt of zero is a total
  // the lines reproduce when they bring the opening balance to it. Only a match is a check: a zero may
  // also stand for a figure the document lacks, so anything else stays unverified, never refused.
  if (checks.length === 0 && family === "international" && header.deuda_total === 0) {
    const opening = header.saldo_anterior ?? 0;
    const closing = roundToCurrency(opening + linesBilled, currency);
    if (opening !== 0 && closing === 0) {
      add({
        code: "zero_debt_lines",
        ok: true,
        expected: 0,
        actual: closing,
        delta: 0,
        detail: "opening balance + lines vs a printed debt of zero",
        reads_lines: true,
      });
    }
  }

  const base = {
    billing_month: billingMonth,
    source_pdf: header.source_pdf,
    currency,
    parsed_sums: parsed,
    row_count: facturadoRows.length,
    lines_billed: linesBilled,
  };
  if (checks.length === 0) {
    return { ...base, ok: true, skipped: true, skip_reason: "no_header_totals", checks: [], unverified_reason: NO_PRINTED_TOTAL_REASON, verified_by: null };
  }
  const unenforcedMisses = checks.filter((c) => !c.enforced && !c.ok);
  const unverified_reason = !checks.some((c) => c.reads_lines)
    ? `no printed figure the parsed lines add up to (only ${checks.map((c) => c.code).join(", ")}, which compare printed figures)`
    : unenforcedMisses.length > 0
      ? `OCR scan: ${unenforcedMisses.map((c) => `${c.code} printed ${c.expected} vs parsed ${c.actual}`).join("; ")}`
      : null;
  const ok = checks.every((c) => !c.enforced || c.ok);
  return {
    ...base,
    ok,
    skipped: false,
    skip_reason: null,
    checks,
    unverified_reason,
    verified_by: ok && unverified_reason == null ? "printed_total" : null,
  };
}

function billingMonthOfStatement(statement: CardCanonicalStatement): string | null {
  return billingMonthForCcStatement({ statement_date: statement.close, period_to: statement.period_to });
}

function canonicalLineToReconcileRow(statement: CardCanonicalStatement, line: CardCanonicalLine): CcReconcileRow {
  const inst = line.installment;
  const sourcePdf = statement.document.trim();
  return {
    currency: line.currency,
    family: statementLayoutFamily(statement.layout),
    installment_flag: inst != null,
    merchant: line.merchant || null,
    amount: line.amount,
    cuota_amount: inst?.cuota_amount ?? 0,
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
  return isCcPaymentMerchant(row.merchant) || row.amount < 0;
}

/**
 * Two rows a listing and a statement may both print: national documents (the listings' bucket
 * reads as one) in one currency. An international document's lines are never collapsed with a
 * listing's.
 */
function nationalRowsOfOneCurrency(a: CcReconcileRow, b: CcReconcileRow): boolean {
  return a.family === "national" && b.family === "national" && a.currency === b.currency;
}

function reconcilePaymentRowsMatch(a: CcReconcileRow, b: CcReconcileRow): boolean {
  if (a.installment_flag || b.installment_flag) return false;
  if (!nationalRowsOfOneCurrency(a, b)) return false;
  if (!isPaymentReconcileRow(a) || !isPaymentReconcileRow(b)) return false;
  const absA = Math.abs(a.amount);
  const absB = Math.abs(b.amount);
  return absA > 0 && absA === absB;
}

export function reconcilePurchaseRowsMatch(a: CcReconcileRow, b: CcReconcileRow): boolean {
  if (a.installment_flag || b.installment_flag) return false;
  if (!nationalRowsOfOneCurrency(a, b)) return false;
  const crossSource = Boolean(a.from_web_paste) !== Boolean(b.from_web_paste);
  if (isPaymentReconcileRow(a) || isPaymentReconcileRow(b)) {
    if (!crossSource) {
      if (a.amount !== b.amount) return false;
      return isCcPaymentMerchant(a.merchant) && isCcPaymentMerchant(b.merchant);
    }
    return reconcilePaymentRowsMatch(a, b);
  }
  if (a.amount !== b.amount || a.amount <= 0) return false;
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
  stmt: { layout: string; source_pdf: string; source_kind: string }
): CcReconcileRow {
  // Each line in its own currency: a listing bucket holds lines of several, a statement's are its own.
  return {
    currency: line.currency,
    family: statementLayoutFamily(stmt.layout),
    installment_flag: line.installment_flag,
    merchant: line.merchant,
    amount: line.amount ?? 0,
    cuota_amount: line.cuota_amount ?? 0,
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

/** What the lines on file of a statement bill, signed, in coins of its currency: the reading's own, and any a person added or changed. */
export function billedByLinesOnFileMinor(stmt: { id: number; currency: string; layout: string; source_pdf: string; source_kind: string }): number {
  const rows = listCcStatementLinesForStatement(stmt.id).map((line) => dbLineToReconcileRow(line, stmt));
  return toMinorIn(statementChainLinesSum(rows, stmt.currency, statementLayoutFamily(stmt.layout)), stmt.currency);
}

/**
 * The lines on file of the statement `read` is a reading of, as the gate's rows. The section a line was printed in is
 * known only to the reading, so a line it holds takes its layout; one a person added takes the layout whose merchant
 * rules place it, a scan's in a scan (whose misses are reported, never enforced).
 */
function onFileReconcileRows(read: CardCanonicalStatement, stmt: CcStatementRow): CcReconcileRow[] {
  const sections = new Map(read.lines.map((l) => [l.document.line_id, l.document.section]));
  const added = read.lines.every((l) => l.document.section.startsWith("ocr_")) ? "ocr_compact" : stmt.layout;
  return listCcStatementLinesForStatement(stmt.id).map((line) => ({
    ...dbLineToReconcileRow(line, stmt),
    parser_layout: sections.get(line.parser_row_id ?? "") ?? added,
  }));
}

function findPdfAnchorForBillingMonth(
  accountId: number,
  billingMonth: string,
  currency: string,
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
    const family = statementLayoutFamily(st.layout);
    if (family === "national") {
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
    // The national document is ranked by its billed total, the international one by its debt.
    const score =
      family === "international"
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

/**
 * The figures a statement's reconcile reads: the incoming document's own (`csvHeader`), else the
 * stored statement's (`dbAnchor`). The incoming document wins for every figure it prints — a corrected
 * re-send restates its total, and the copy on file still holds the old one until this write.
 */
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
    monto_facturado: csvHeader.monto_facturado ?? dbAnchor.monto_facturado,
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

/** A header amount as the reconcile reads it: to the statement currency's coin; null when not printed. */
function headerAmount(statement: CardCanonicalStatement, raw: number | null): number | null {
  if (raw == null) return null;
  return Number.isFinite(raw) ? roundToCurrency(raw, statement.currency) : null;
}

function headerFromStatement(statement: CardCanonicalStatement | undefined): CcReconcileHeader {
  if (!statement) {
    return { monto_facturado: null, compras_cargos: null, source_pdf: null };
  }
  const h = statement.header;
  // A billed total is one above zero; compras are read whatever their sign (a period of refunds).
  const montoRaw = roundToCurrency(h.monto_facturado ?? 0, statement.currency);
  const comprasRaw = roundToCurrency(h.compras_cargos ?? 0, statement.currency);
  const monto = montoRaw > 0 ? montoRaw : null;
  const compras = comprasRaw !== 0 ? comprasRaw : null;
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
        amountClp: row.amount,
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
        amountClp: row.amount,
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
  return `stem:${row.currency}:${date}:${stem}:${row.amount}`;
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
  return row.installment_flag ? rowCuotaAmount(row) : row.amount;
}

/** An amount for the refusal message, printed with its currency's symbol on its side (`currencies`). */
function formatReconcileAmount(n: number, currency: string): string {
  const row = currenciesPayload().currencies.find((c) => c.code === currency);
  if (!row) throw new Error(`reconcile message: currency «${currency}» is not loaded`);
  const abs = Math.abs(n).toLocaleString("es-CL", { maximumFractionDigits: row.minor_digits });
  return `${n < 0 ? "-" : ""}${row.symbol_after ? `${abs} ${row.symbol}` : `${row.symbol}${abs}`}`;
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

/**
 * A header the gate has nothing to hold the lines to, by the document's family: a national
 * statement printing no billed total, no compras and no TOTAL OPERACIONES; an international one
 * printing no debt, billed total, compras or previous balance.
 */
export function statementPrintsNoTotals(header: CcReconcileHeader, family: CardStatementLayoutFamily): boolean {
  if (family === "national") {
    return (header.monto_facturado ?? 0) <= 0 && (header.compras_cargos ?? 0) <= 0 && header.pdf_total_operaciones == null;
  }
  return (
    (header.deuda_total ?? 0) === 0 &&
    (header.monto_facturado ?? 0) <= 0 &&
    (header.compras_cargos ?? 0) === 0 &&
    (header.saldo_anterior ?? 0) === 0
  );
}

/** One statement of an import as the gate read it: its result, and the rows it was held to. */
export type CcImportReconcileEntry = { result: CcImportReconcileResult; rows: CcReconcileRow[]; statement: CardCanonicalStatement };

/**
 * The gate's reading of each statement document of `incoming` (listings and statements without lines
 * apart), one entry per document and currency, in the order the gate judges them. Lazy: the caller
 * that refuses the first failure never reads the statements after it. It throws nothing of its own.
 * `onFile`: hold each statement's lines on file to its figures, not the lines of the reading.
 */
export function* reconcileImportStatements(
  accountId: number,
  incoming: readonly CardCanonicalStatement[],
  opts?: { replaceStatementKeys?: ReadonlySet<string>; onFile?: ReadonlyMap<CardCanonicalStatement, number> }
): Generator<CcImportReconcileEntry> {
  const replaceKeys = opts?.replaceStatementKeys ?? new Set<string>();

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
        const statement = stmtPdfIncoming.find((st) => st.currency === headerCurrency)!;
        const reconcileStatement: CcReconcileStatement = {
          currency: headerCurrency,
          family: statementLayoutFamily(statement.layout),
        };
        // A statement the card feed's cross-check compares with its SALDO INICIAL
        // (`assertFeedClosesMatchStatements`, run by the same write) is verified by it; one it does
        // not compare (no feed close, or no billed figure to compare) keeps its unverified reason.
        const heldToFeedClose = feedCrossCheckComparesStatement(accountId, {
          billing_month: billingMonth,
          close_iso: parseDdMmYyToIso(statement.period_to ?? "") ?? parseDdMmYyToIso(statement.close),
          currency: headerCurrency,
          monto_facturado: header?.monto_facturado ?? null,
        });
        const onFileId = opts?.onFile?.get(statement);
        const stored = onFileId == null ? undefined : listCcStatementsForAccount(accountId).find((s) => s.id === onFileId);
        const rows = stored
          ? onFileReconcileRows(statement, stored)
          : projectedRows.filter((r) => r.currency === headerCurrency && String(r.source_pdf ?? "").trim() === sourcePdf);
        if (!header || statementPrintsNoTotals(header, reconcileStatement.family)) {
          yield {
            statement,
            rows,
            result: {
              billing_month: billingMonth,
              source_pdf: statementLabel,
              currency: headerCurrency,
              ok: true,
              skipped: true,
              skip_reason: "no_header_totals",
              checks: [],
              parsed_sums: { parsed_operaciones: 0, parsed_operaciones_credits: 0, parsed_cargos_abonos: 0, parsed_cuotas: 0, parsed_mid_period_payments: 0, parsed_traspaso_nacional: 0 },
              row_count: 0,
              unverified_reason: heldToFeedClose ? null : NO_PRINTED_TOTAL_REASON,
              verified_by: heldToFeedClose ? "feed_close" : null,
              lines_billed: statementChainLinesSum(rows, headerCurrency, reconcileStatement.family),
            },
          };
          continue;
        }

        const reconciled = reconcileBillingMonthMovements(billingMonth, rows, header, reconcileStatement);
        const result: CcImportReconcileResult =
          heldToFeedClose && !reconciled.checks.some((c) => c.reads_lines && c.enforced)
            ? { ...reconciled, unverified_reason: null, verified_by: reconciled.ok ? "feed_close" : null }
            : reconciled;
        yield { statement, rows, result };
      }
    }
  }
}

/** The gate: every statement document of `incoming` as it read it, or the refusal of the first that does not reconcile. */
export function assertCcImportReconcilesOrThrow(
  accountId: number,
  incoming: readonly CardCanonicalStatement[],
  opts?: { replaceStatementKeys?: ReadonlySet<string> }
): CcImportReconcileEntry[] {
  const entries: CcImportReconcileEntry[] = [];
  for (const entry of reconcileImportStatements(accountId, incoming, opts)) {
    const { result, rows } = entry;
    if (!result.ok && !result.skipped) {
      const msg = reconcileFailureMessage(result, rows);
      console.error(`[cc-import-reconcile] ${msg}`);
      throw new CcStatementImportReconcileError(msg, result);
    }
    entries.push(entry);
  }
  return entries;
}

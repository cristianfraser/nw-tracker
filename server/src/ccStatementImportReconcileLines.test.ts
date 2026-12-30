import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsedStatements, type ParsedRecord } from "./test/parsedStatementRecords.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { importStatementDocuments } from "./cards/statementLinePlanApply.js";
import { recordFeedBillingClose } from "./ccBillingCloses.js";
import {
  assertCcImportReconcilesOrThrow,
  CcStatementImportReconcileError,
  type CcReconcileRow,
} from "./ccStatementImportReconcile.js";
import { reconcileRows } from "./test/reconcileRows.js";

/**
 * The reconcile gate holds the PARSED LINES to the figures a statement prints: a candidate built
 * from printed figures alone (the printed TOTAL OPERACIONES standing in for the lines) never
 * verifies a statement by itself. Synthetic statements of a test-owned card.
 */

const DOC = "vitest-lines 2036-07-22 estado de cuenta tarjeta 4242.pdf";

/** A Santander peso statement's parser rows: `lines` are [merchant, pesos, layout?]. */
function santanderRecords(
  doc: string,
  lines: readonly [string, number, string?][],
  header: { monto: number; operaciones: number; pagadoAnterior?: number; saldoAnterior?: number }
): ParsedRecord[] {
  return lines.map(([merchant, amount, layout], i) => ({
    card_group: "santander",
    source_pdf: doc,
    statement_date: "22/07/2036",
    period_from: "23/06/2036",
    period_to: "22/07/2036",
    transaction_date: `${String(1 + (i % 20)).padStart(2, "0")}/07/2036`,
    merchant,
    amount_clp: String(amount),
    installment_flag: "false",
    dedupe_key: `vitest-lines-${doc}-${i}`,
    row_id: `vitest-lines-${doc}-r${i}`,
    currency: "clp",
    parser_layout: layout ?? "wide_master_simple",
    statement_monto_facturado: String(header.monto),
    pdf_total_operaciones: String(header.operaciones),
    statement_monto_pagado_anterior: String(header.pagadoAnterior ?? -50_000),
    statement_saldo_anterior: String(header.saldoAnterior ?? 0),
  }));
}

/** Seven purchases summing 100.000, two of them on one day each. */
const PURCHASES: [string, number, string?][] = [
  ["TIENDA UNO", 30_000],
  ["TIENDA DOS", 25_000],
  ["SUPERMERCADO DEMO", 20_000],
  ["FARMACIA DEMO", 12_000],
  ["CAFE DEMO", 11_500],
  ["PAYU *UBER TRIP", 700],
  ["SEG AUTO DEMO", 800],
];

/** Same day as the original (index), the other text rendering: spaced, or with a glued column. */
function doubledReadings(): [string, number, string?][] {
  return [...PURCHASES, ["PAYU   *UBER TRIP", 700, "compact_de_simple"], ["SEG AUTO DEMO          COMPRAS P.A.T.", 800, "compact_de_simple"]];
}

function withSameDayCopies(records: ParsedRecord[]): ParsedRecord[] {
  // The copies (last two rows) print on their originals' days (rows 5 and 6).
  const n = records.length;
  records[n - 2]!.transaction_date = records[5]!.transaction_date!;
  records[n - 1]!.transaction_date = records[6]!.transaction_date!;
  return records;
}

const gateResults = (...args: Parameters<typeof assertCcImportReconcilesOrThrow>) => assertCcImportReconcilesOrThrow(...args).map((e) => e.result);

describe("reconcile gate: the parsed lines reproduce the printed figures", () => {
  let accountId = 0;
  beforeAll(() => {
    accountId = createTempCardMaster({ issuer: "santander", last4: "4242", key: "vitest-reconcile-lines" });
  });
  afterAll(() => {
    deleteTempCardMaster(accountId);
  });

  it("refuses a statement whose lines exceed the printed operaciones by doubled readings, naming the difference and the repeated rows", () => {
    // The printed TOTAL OPERACIONES equals the billed total by itself (no section 3), so a
    // candidate built from it reconciled whatever the lines were; with a payment in the period the
    // old gate also took the monto «from the header» once the lines were within 3% of it.
    const records = withSameDayCopies(santanderRecords(DOC, doubledReadings(), { monto: 100_000, operaciones: 100_000 }));
    let thrown: unknown;
    try {
      assertCcImportReconcilesOrThrow(accountId, parsedStatements(records));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CcStatementImportReconcileError);
    const err = thrown as CcStatementImportReconcileError;
    expect(err.code).toBe("statement_not_reconciled");
    expect(err.message).toMatch(/operaciones_lines: printed \$100\.000, parsed lines \$101\.500, difference \+\$1\.500/);
    expect(err.message).toMatch(/Rows printed more than once/);
    expect(err.message).toMatch(/PAYU \*UBER TRIP \$700 ×2/);
    expect(err.message).toMatch(/SEG AUTO DEMO \$800 ×2/);
    expect(err.message).toMatch(/extra copies sum \$1\.500/);
  });

  it("imports the same statement read once", () => {
    const results = gateResults(
      accountId,
      parsedStatements(santanderRecords(DOC, PURCHASES, { monto: 100_000, operaciones: 100_000 }))
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.unverified_reason).toBeNull();
    expect(results[0]!.checks.find((c) => c.code === "operaciones_lines")?.ok).toBe(true);
  });

  it("refuses lines short of the printed operaciones", () => {
    const short = PURCHASES.filter(([m]) => m !== "FARMACIA DEMO");
    expect(() =>
      assertCcImportReconcilesOrThrow(accountId, parsedStatements(santanderRecords(DOC, short, { monto: 100_000, operaciones: 100_000 })))
    ).toThrow(/operaciones_lines: printed \$100\.000, parsed lines \$88\.000, difference -\$12\.000/);
  });

  it("imports a statement that prints no total the lines can meet, and lists it as unverified", () => {
    // The Santander international JSON's header is all null: lines only.
    const records: ParsedRecord[] = [
      {
        card_group: "INTL",
        source_pdf: "vitest-lines 2036-07-22 estado de cuenta tarjeta usd 4242.pdf",
        statement_date: "22/07/2036",
        period_from: "23/06/2036",
        period_to: "22/07/2036",
        transaction_date: "05/07/2036",
        merchant: "APP STORE DEMO",
        amount_usd: "9,99",
        installment_flag: "false",
        dedupe_key: "vitest-lines-usd-0",
        row_id: "vitest-lines-usd-r0",
        currency: "usd",
        parser_layout: "international_usd",
      },
    ];
    const result = importStatementDocuments(accountId, parsedStatements(records));
    expect(result.keep_rows.wrote).toBe(true);
    expect(result.keep_rows.unverified_lines).toEqual([
      {
        statement: "vitest-lines 2036-07-22 estado de cuenta tarjeta usd 4242.pdf",
        currency: "usd",
        billing_month: "2036-07",
        reason: "the reading found no printed total",
      },
    ]);
  });

  it("does not list a non-frame statement with no printed total whose close the card feed states", () => {
    // Same shape a month later: the feed's SALDO INICIAL for that close holds what its lines bill
    // (`assertFeedClosesMatchStatements`, run by the same write).
    const doc = "vitest-lines 2036-08-22 estado de cuenta tarjeta usd 4242.pdf";
    recordFeedBillingClose(accountId, { close_iso: "2036-08-22", saldo_inicial: { usd: 12.5 }, source_file: "vitest-feed.json" });
    const records: ParsedRecord[] = [
      {
        card_group: "INTL",
        source_pdf: doc,
        statement_date: "22/08/2036",
        period_from: "23/07/2036",
        period_to: "22/08/2036",
        transaction_date: "05/08/2036",
        merchant: "APP STORE DEMO",
        amount_usd: "12,50",
        installment_flag: "false",
        dedupe_key: "vitest-lines-usd-1",
        row_id: "vitest-lines-usd-r1",
        currency: "usd",
        parser_layout: "international_usd",
      },
    ];
    const result = importStatementDocuments(accountId, parsedStatements(records));
    expect(result.keep_rows.wrote).toBe(true);
    expect(result.keep_rows.unverified_lines).toEqual([]);
  });

  it("lists a frame statement with no printed total as unverified even when the card feed states its close", () => {
    // The feed's cross-check has no billed figure for a peso statement that prints none (its lines
    // are not its billed total: cuota lines store their purchase's total), so nothing verified it.
    const doc = "vitest-lines 2036-10-22 estado de cuenta tarjeta 4242.pdf";
    recordFeedBillingClose(accountId, { close_iso: "2036-10-22", saldo_inicial: { clp: 10_000 }, source_file: "vitest-feed.json" });
    const records: ParsedRecord[] = [
      {
        card_group: "santander",
        source_pdf: doc,
        statement_date: "22/10/2036",
        period_from: "23/09/2036",
        period_to: "22/10/2036",
        transaction_date: "05/10/2036",
        merchant: "TIENDA UNO",
        amount_clp: "10000",
        installment_flag: "false",
        dedupe_key: "vitest-lines-clp-nototal-0",
        row_id: "vitest-lines-clp-nototal-r0",
        currency: "clp",
        parser_layout: "wide_master_simple",
      },
    ];
    const result = importStatementDocuments(accountId, parsedStatements(records));
    expect(result.keep_rows.wrote).toBe(true);
    expect(result.keep_rows.unverified_lines).toEqual([
      { statement: doc, currency: "clp", billing_month: "2036-10", reason: "the reading found no printed total" },
    ]);
  });

  it("checks TOTAL OPERACIONES even when the billed total is not positive", () => {
    // A period whose payments left the card in credit: monto ≤ 0, operaciones still printed.
    const doc = "vitest-lines 2036-09-22 estado de cuenta tarjeta 4242.pdf";
    const month = (r: ParsedRecord) => ({ ...r, statement_date: "22/09/2036", period_from: "23/08/2036", period_to: "22/09/2036", transaction_date: r.transaction_date!.replace("/07/", "/09/"), statement_monto_facturado: "0" });
    const once = santanderRecords(doc, [["TIENDA UNO", 10_000]], { monto: 0, operaciones: 10_000 }).map(month);
    const results = gateResults(accountId, parsedStatements(once));
    expect(results[0]!.checks.find((c) => c.code === "operaciones_lines")?.ok).toBe(true);
    expect(results[0]!.unverified_reason).toBeNull();
    const twice = santanderRecords(doc, [["TIENDA UNO", 10_000], ["TIENDA DOS", 2_000]], { monto: 0, operaciones: 10_000 }).map(month);
    expect(() => assertCcImportReconcilesOrThrow(accountId, parsedStatements(twice))).toThrow(/operaciones_lines: printed \$10\.000, parsed lines \$12\.000/);
  });

  it("reconciles a period with a payment, a nota de crédito, a refund and a prepaid plan as before", () => {
    // Printed: TOTAL OPERACIONES 100.000 nets the 2.000 refund; section 3 = nota −5.000 + the
    // prepaid plan's 40.000 + 300 of tax; Monto Total Facturado = 100.000 + 35.300.
    const lines: [string, number, string?][] = [
      ...PURCHASES.map(([m, a]) => [m, a] as [string, number]),
      ["DEVOLUCION TIENDA DEMO", -2_000],
      ["TIENDA TRES", 2_000],
      ["NOTA DE CREDITO", -5_000],
      ["PREPAGO EN CUOTAS", 40_000],
      ["IMPTO. DECRETO LEY 3475", 300],
      ["MONTO CANCELADO", -50_000, "compact_payment_abono"],
    ];
    const results = gateResults(
      accountId,
      parsedStatements(
        santanderRecords("vitest-lines 2036-08-22 estado de cuenta tarjeta 4242.pdf", lines, {
          monto: 135_300,
          operaciones: 100_000,
        }).map((r) => ({ ...r, statement_date: "22/08/2036", period_from: "23/07/2036", period_to: "22/08/2036", transaction_date: r.transaction_date!.replace("/07/", "/08/") }))
      )
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.ok).toBe(true);
    expect(results[0]!.parsed_sums.parsed_operaciones_credits).toBe(-2_000);
    expect(results[0]!.parsed_sums.parsed_cargos_abonos).toBe(35_300);
  });
});

describe("reconcile rows: cuotas and BCI", () => {
  function row(partial: Partial<CcReconcileRow>): CcReconcileRow {
    return {
      currency: "clp",
      family: "national",
      installment_flag: false,
      merchant: "TIENDA",
      amount: 0,
      cuota_amount: 0,
      nro_cuota_current: null,
      nro_cuota_total: null,
      parser_layout: "wide_master_simple",
      dedupe_key: null,
      row_id: null,
      transaction_date: "05/07/2036",
      posting_date: null,
      ...partial,
    };
  }

  it("does not bill a 00/N cuota row in TOTAL OPERACIONES, whatever layout read it", () => {
    const rows = [
      row({ amount: 50_000, row_id: "a" }),
      row({ installment_flag: true, merchant: "PLAN NUEVO", amount: 90_000, cuota_amount: 30_000, nro_cuota_total: 3, parser_layout: "wide_master_precio_summary", row_id: "b" }),
      row({ installment_flag: true, merchant: "PLAN VIEJO", amount: 60_000, cuota_amount: 10_000, nro_cuota_current: 2, nro_cuota_total: 6, parser_layout: "wide_master_precio_summary", row_id: "c" }),
    ];
    const result = reconcileRows("2036-07", rows, {
      monto_facturado: 60_000,
      compras_cargos: null,
      source_pdf: "vitest-cuotas.pdf",
      pdf_total_operaciones: 60_000,
      monto_pagado_anterior: -10_000,
    });
    expect(result.parsed_sums.parsed_operaciones).toBe(60_000);
    expect(result.ok).toBe(true);
  });

  it("BCI: refuses lines over the operaciones subtotal, and the monto identity holds to the peso", () => {
    const bci = (merchant: string, amount: number, id: string) =>
      row({ merchant, amount: amount, parser_layout: "bci_lider_operaciones", row_id: id });
    const header = { monto_facturado: 200_000, compras_cargos: null, source_pdf: "vitest-bci.pdf", pdf_total_operaciones: 200_000 };
    const once = [bci("TIENDA UNO (T)", 150_000, "a"), bci("TIENDA DOS (T)", 50_000, "b")];
    expect(reconcileRows("2036-07", once, header).ok).toBe(true);

    // 800 more fails both: the operaciones subtotal and the monto identity, each to the peso.
    const doubled = reconcileRows("2036-07", [...once, bci("TIENDA TRES (T)", 800, "c")], header);
    expect(doubled.ok).toBe(false);
    expect(doubled.checks.find((c) => c.code === "monto_facturado")).toMatchObject({ ok: false, delta: 800 });
    expect(doubled.checks.find((c) => c.code === "operaciones_lines")).toMatchObject({ ok: false, delta: 800 });

    // One peso off is off: no band on either identity.
    const onePeso = reconcileRows("2036-07", [once[0]!, bci("TIENDA DOS (T)", 50_001, "b")], header);
    expect(onePeso.checks.find((c) => c.code === "monto_facturado")).toMatchObject({ ok: false, delta: 1 });
    expect(onePeso.checks.find((c) => c.code === "operaciones_lines")).toMatchObject({ ok: false, delta: 1 });

    const lost = reconcileRows("2036-07", [once[0]!], header);
    expect(lost.checks.find((c) => c.code === "monto_facturado")?.ok).toBe(false);
  });

  const header60 = { monto_facturado: 60_000, compras_cargos: null, source_pdf: "vitest-sections.pdf", pdf_total_operaciones: 60_000, monto_pagado_anterior: -500_000 };

  it("a payment worded otherwise in a wide layout is a payment, not a refund netted into operaciones", () => {
    const rows = [
      row({ amount: 60_000, row_id: "a" }),
      row({ merchant: "PAGO EN LINEA", amount: -500_000, parser_layout: "wide_master_date_first", row_id: "p" }),
    ];
    const result = reconcileRows("2036-07", rows, header60);
    expect(result.parsed_sums.parsed_operaciones_credits).toBe(0);
    expect(result.ok).toBe(true);
  });

  it("a purchase whose merchant matches the section-3 pattern stays in operaciones when its layout says so", () => {
    const rows = [
      row({ amount: 25_000, row_id: "a" }),
      row({ merchant: "SERVICIO ADMINISTRACION EDIFICIO DEMO", amount: 35_000, parser_layout: "wide_master_mcc_date", row_id: "b" }),
    ];
    const result = reconcileRows("2036-07", rows, header60);
    expect(result.parsed_sums.parsed_operaciones).toBe(60_000);
    expect(result.ok).toBe(true);
  });

  it("a merchant-named refund printed in section 3 nets into section 3", () => {
    const rows = [
      row({ amount: 60_000, row_id: "a" }),
      row({ merchant: "TIENDA ONLINE DEMO", amount: -12_000, parser_layout: "compact_cargos_charge", row_id: "n" }),
    ];
    const result = reconcileRows("2036-07", rows, { ...header60, monto_facturado: 48_000 });
    expect(result.parsed_sums.parsed_cargos_abonos).toBe(-12_000);
    expect(result.parsed_sums.parsed_operaciones_credits).toBe(0);
    expect(result.ok).toBe(true);
  });

  it("zero operaciones printed: a section-3-only statement passes, a stray purchase is refused", () => {
    const header = { monto_facturado: 300, compras_cargos: null, source_pdf: "vitest-zero.pdf", pdf_total_operaciones: 0 };
    const tax = row({ merchant: "IMPTO. DECRETO LEY 3475", amount: 300, row_id: "t" });
    expect(reconcileRows("2036-07", [tax], header).ok).toBe(true);
    const stray = reconcileRows("2036-07", [tax, row({ amount: 5_000, row_id: "s" })], header);
    expect(stray.checks.find((c) => c.code === "operaciones_lines")).toMatchObject({ ok: false, delta: 5_000 });
  });

  it("a multi-card statement sums the titular's and the additional card's sections into one TOTAL OPERACIONES", () => {
    const rows = [
      row({ amount: 40_000, row_id: "t1" }),
      row({ amount: 20_000, merchant: "TIENDA ADICIONAL", row_id: "a1" }),
    ];
    expect(reconcileRows("2036-07", rows, header60).ok).toBe(true);
    const missing = reconcileRows("2036-07", [rows[0]!], header60);
    expect(missing.checks.find((c) => c.code === "operaciones_lines")?.ok).toBe(false);
  });

  it("an unknown parser layout throws instead of guessing a section", () => {
    expect(() =>
      reconcileRows("2036-07", [row({ amount: 1_000, parser_layout: "some_new_layout", row_id: "x" })], header60)
    ).toThrow(/parser layout «some_new_layout» states no section/);
  });

  it("reports, never refuses, an OCR'd scan whose lines miss a printed figure", () => {
    const rows = [row({ amount: 95_000, parser_layout: "ocr_compact", row_id: "a" })];
    const result = reconcileRows("2036-07", rows, {
      monto_facturado: 100_000,
      compras_cargos: null,
      source_pdf: "vitest-ocr.pdf",
      pdf_total_operaciones: 100_000,
    });
    expect(result.ok).toBe(true);
    expect(result.unverified_reason).toMatch(/^OCR scan: operaciones_lines printed 100000 vs parsed 95000/);
  });
});

/**
 * An international statement with cuota lines: the billed cuotas are operaciones charges, so the
 * printed compras hold the lines that bill them (before one reconcile, the international sum
 * skipped cuota lines and such a statement could only import printing no total).
 */
describe("reconcile gate: an international statement with cuota lines", () => {
  const cards: number[] = [];
  afterAll(() => {
    for (const id of cards) deleteTempCardMaster(id);
  });

  /** An international dollar statement's parser rows: a purchase, a billed cuota (2/6) and a 00/6 plan. */
  function internationalRecords(doc: string, cuota: string, compras: string): ParsedRecord[] {
    const base = {
      card_group: "INTL",
      source_pdf: doc,
      statement_date: "22/07/2036",
      period_from: "23/06/2036",
      period_to: "22/07/2036",
      currency: "usd",
      parser_layout: "international_usd",
      statement_saldo_anterior: "20",
      statement_abono: "-20",
      statement_compras_cargos: compras,
      statement_deuda_total: compras,
      statement_monto_facturado: compras,
    };
    return [
      { ...base, transaction_date: "05/07/2036", merchant: "VITEST SHOP", amount_usd: "30,25", installment_flag: "false", row_id: `${doc}-a`, dedupe_key: `${doc}-a` },
      { ...base, transaction_date: "06/07/2036", merchant: "VITEST PLAN", amount_usd: cuota, installment_flag: "true", nro_cuota_current: "2", nro_cuota_total: "6", row_id: `${doc}-b`, dedupe_key: `${doc}-b` },
      { ...base, transaction_date: "07/07/2036", merchant: "VITEST PLAN NUEVO", amount_usd: "15", installment_flag: "true", nro_cuota_current: "0", nro_cuota_total: "6", row_id: `${doc}-c`, dedupe_key: `${doc}-c` },
    ];
  }

  for (const [issuer, last4, frame] of [["santander", "4343", "a peso-primary card's dollar side"], ["atlantic", "4344", "a dollar-primary card"]] as const) {
    it(`${frame}: the billed cuota counts in the operaciones, to the cent`, () => {
      const id = createTempCardMaster({ issuer, last4, key: `vitest-intl-cuotas-${issuer}` });
      cards.push(id);
      const doc = `vitest-intl-cuotas ${issuer} 2036-07-22 estado de cuenta tarjeta usd ${last4}.pdf`;
      const results = gateResults(id, parsedStatements(internationalRecords(doc, "10", "40,25")));
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ ok: true, currency: "usd", unverified_reason: null });
      expect(results[0]!.parsed_sums).toMatchObject({ parsed_operaciones: 40.25, parsed_cuotas: 25 });
      expect(results[0]!.checks.map((c) => c.code).sort()).toEqual(["balance_identity", "header_compras_vs_operaciones", "monto_facturado"]);
      expect(() => assertCcImportReconcilesOrThrow(id, parsedStatements(internationalRecords(doc, "10,01", "40,25")))).toThrow(
        CcStatementImportReconcileError
      );
    });
  }
});

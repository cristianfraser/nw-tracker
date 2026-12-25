import { parsedStatements, type ParsedRecord } from "./test/parsedStatementRecords.js";
import { describe, expect, it } from "vitest";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { db } from "./db.js";
import {
  assertCcImportReconcilesOrThrow,
  dedupeCrossSourceReconcileRows,
  mergeImportReconcileHeader,
  sumParsedSections,
  type CcReconcileRow,
} from "./ccStatementImportReconcile.js";
import { reconcileRows } from "./test/reconcileRows.js";

function line(partial: Partial<CcReconcileRow>): CcReconcileRow {
  return {
    currency: "clp",
    family: "national",
    installment_flag: false,
    merchant: "TEST SHOP",
    amount: 10_000,
    cuota_amount: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    parser_layout: "compact",
    dedupe_key: "dk1",
    row_id: "r1",
    transaction_date: "01/05/2026",
    posting_date: null,
    ...partial,
  };
}

describe("ccStatementImportReconcile", () => {
  it("sums one-shot charges into operaciones", () => {
    const sums = sumParsedSections([
      line({ amount: 1000, merchant: "SHOP A" }),
      line({ amount: 2000, merchant: "SHOP B", dedupe_key: "dk2", row_id: "r2" }),
    ], "clp", "national");
    expect(sums.parsed_operaciones).toBe(3000);
    expect(sums.parsed_cargos_abonos).toBe(0);
  });

  it("fails when monto_facturado does not match movement sum", () => {
    const rows = [line({ amount: 1000 })];
    const result = reconcileRows("2026-05", rows, {
      monto_facturado: 5000,
      compras_cargos: null,
      source_pdf: "test.pdf",
    });
    expect(result.ok).toBe(false);
    expect(result.checks.some((c) => c.code === "monto_facturado" && !c.ok)).toBe(true);
  });

  /**
   * Regression for a real drop: statement ·1111 23/07/2026 imported 691.43 against a printed
   * TOTAL OPERACIONES of 705,50, losing a 14,07 charge (one of a same-day twin pair). The old USD
   * band — 15% or a flat US$35 — passed it silently.
   */
  it("fails a USD statement whose operaciones fall short of the printed total", () => {
    const rows = [line({ currency: "usd", family: "international", amount: 691.43, merchant: "APPLE.COM/BILL" })];
    const result = reconcileRows("2026-07", rows, {
      monto_facturado: null,
      compras_cargos: 705.5,
      source_pdf: "test-usd.pdf",
    });
    const check = result.checks.find((c) => c.code === "header_compras_vs_operaciones");
    expect(check?.ok).toBe(false);
    expect(check?.delta).toBeCloseTo(14.07, 2);
  });

  it("holds a USD statement's operaciones to the cent: one cent off fails", () => {
    const at = (usd: number) =>
      reconcileRows("2026-07", [line({ currency: "usd", family: "international", amount: usd, merchant: "APPLE.COM/BILL" })], {
        monto_facturado: null,
        compras_cargos: 705.5,
        source_pdf: "test-usd.pdf",
      }).checks.find((c) => c.code === "header_compras_vs_operaciones")?.ok;
    expect(at(705.5)).toBe(true);
    expect(at(705.49)).toBe(false);
  });

  it("counts duplicate merchant lines on the same statement toward monto", () => {
    const rows = [
      line({
        amount: 5000,
        merchant: "GRUPO AYRES SPA",
        transaction_date: "01/01/2025",
        source_pdf: "jan.pdf",
        row_id: "a1",
        dedupe_key: "shared",
      }),
      line({
        amount: 5000,
        merchant: "GRUPO AYRES SPA",
        transaction_date: "01/01/2025",
        source_pdf: "jan.pdf",
        row_id: "a2",
        dedupe_key: "shared",
      }),
    ];
    const sums = sumParsedSections(rows, "clp", "national");
    expect(sums.parsed_operaciones).toBe(10_000);
  });

  it("dedupes web-paste vs PDF one-shot before summing", () => {
    const rows = dedupeCrossSourceReconcileRows([
      line({
        amount: 180_000,
        merchant: "METLIFE CHILE SEGUROS DE",
        transaction_date: "20/05/2026",
        from_web_paste: true,
        dedupe_key: "wp1",
        row_id: "wp1",
      }),
      line({
        amount: 180_000,
        merchant: "METLIFE CHILE SEGUROS",
        transaction_date: "25/05/2026",
        from_web_paste: false,
        dedupe_key: "pdf1",
        row_id: "pdf1",
      }),
      line({ amount: 1000, merchant: "OTHER", dedupe_key: "dk3", row_id: "r3" }),
    ]);
    const sums = sumParsedSections(rows, "clp", "national");
    expect(rows).toHaveLength(2);
    expect(sums.parsed_operaciones).toBe(181_000);
  });

  it("counts the same dedupe_key on two statements when row_id differs", () => {
    const shared = {
      amount: 4680,
      merchant: "LONDON COFFEE",
      transaction_date: "02/12/2024",
      dedupe_key: "same-dk",
    };
    const sums = sumParsedSections([
      line({ ...shared, source_pdf: "nov.pdf", row_id: "n1" }),
      line({ ...shared, source_pdf: "dec.pdf", row_id: "d1" }),
    ], "clp", "national");
    expect(sums.parsed_operaciones).toBe(9360);
  });

  it("passes when operaciones+cargos match monto_facturado", () => {
    const rows = [
      line({ amount: 4000, merchant: "SHOP" }),
      line({
        amount: 500,
        merchant: "IMPUESTOS",
        dedupe_key: "dk-tax",
        row_id: "r-tax",
      }),
    ];
    const result = reconcileRows("2026-05", rows, {
      monto_facturado: 4500,
      compras_cargos: 4000,
      source_pdf: "test.pdf",
    });
    expect(result.ok).toBe(true);
  });

  it("reconciles legacy Santander rolling billing (4113-style anterior headers)", () => {
    const rows = [line({ amount: 231_099, merchant: "ALMACENES BILBAO" })];
    const result = reconcileRows("2017-09", rows, {
      monto_facturado: 126_428,
      compras_cargos: null,
      source_pdf: "2017-09-22 estado de cuenta tarjeta 4113.pdf",
      monto_facturado_anterior: 263_533,
      monto_pagado_anterior: -368_204,
      pdf_total_operaciones: 231_099,
    });
    expect(result.ok).toBe(true);
  });

  it("reconciles USD 4113 Jan 2018 saldo+abono+compras balance", () => {
    const rows: CcReconcileRow[] = [];
    for (const [merchant, usd] of [
      ["Uber BV", 18.13],
      ["Uber BV", 7.82],
      ["UDEMY ONLINE COURSES", 10.99],
      ["AMAZON.COM AMZN.COM/BI", 45.38],
      ["UBER BV", 5.59],
      ["CABIFY", 3.98],
      ["CABIFY", 2.77],
      ["ABONO DE DIVISAS", -53.42],
      ["ABONO DE DIVISAS", -10.99],
      ["NOTA DE CREDITO", -3.98],
    ] as const) {
      rows.push(
        line({
          amount: usd,
          merchant,
          currency: "usd",
          family: "international",
          dedupe_key: `${merchant}-${usd}`,
          row_id: `${merchant}-${usd}`,
        })
      );
    }
    const result = reconcileRows("2018-01", rows, {
      monto_facturado: 61.56,
      compras_cargos: 94.66,
      source_pdf: "2018-01-24 estado de cuenta tarjeta usd 4113.pdf",
      saldo_anterior: 35.29,
      abono: -68.39,
      deuda_total: 61.56,
    });
    expect(result.ok).toBe(true);
  });

  /**
   * The stored copy prints only its monto; the incoming document carries the rolling figures (the
   * previous period's monto and payment, TOTAL OPERACIONES), which the merge takes. The identity is
   * the previous monto + operaciones + section 3 + the payment, to the peso: a section-3 credit the
   * parse drops fails it (before c0a84c19 this case omitted such a credit and passed within the
   * monto band).
   */
  it("uses CSV rolling headers when DB anchor only has monto facturado", () => {
    const dbAnchor = {
      monto_facturado: 619_950,
      compras_cargos: null,
      source_pdf: "2036-12-22 estado de cuenta tarjeta 9999.pdf",
    };
    const csvHeader = {
      monto_facturado: 619_950,
      compras_cargos: null,
      source_pdf: "2036-12-22 estado de cuenta tarjeta 9999.pdf",
      monto_facturado_anterior: 300_000,
      monto_pagado_anterior: -300_000,
      pdf_total_operaciones: 620_000,
    };
    const header = mergeImportReconcileHeader(dbAnchor, csvHeader)!;
    expect(header.monto_facturado_anterior).toBe(300_000);
    expect(header.monto_pagado_anterior).toBe(-300_000);
    expect(header.pdf_total_operaciones).toBe(620_000);
    const purchases = [
      line({ amount: 500_000, merchant: "TIENDA UNO" }),
      line({ amount: 120_000, merchant: "TIENDA DEMO", dedupe_key: "dk2", row_id: "r2" }),
    ];
    const credit = line({ amount: -50, merchant: "NOTA DE CREDITO", dedupe_key: "dk3", row_id: "r3" });
    expect(reconcileRows("2036-12", [...purchases, credit], header).ok).toBe(true);
    const dropped = reconcileRows("2036-12", purchases, header);
    expect(dropped.ok).toBe(false);
    expect(dropped.checks.find((c) => c.code === "monto_facturado")?.delta).toBe(50);
  });

  it("the incoming document's monto wins over the stored copy's, and is the one reconciled", () => {
    const stored = { monto_facturado: 10_000, compras_cargos: null, source_pdf: "2036-05-20 estado de cuenta tarjeta 9999.pdf" };
    const incoming = { monto_facturado: 12_000, compras_cargos: null, source_pdf: "2036-05-20 estado de cuenta tarjeta 9999.pdf" };
    const header = mergeImportReconcileHeader(stored, incoming)!;
    expect(header.monto_facturado).toBe(12_000);
    const rows = [line({ amount: 12_000 })];
    const result = reconcileRows("2036-05", rows, header);
    expect(result.checks.find((c) => c.code === "monto_facturado")).toMatchObject({ ok: true, expected: 12_000 });
    // The stored copy's figure would have refused the corrected re-send.
    expect(reconcileRows("2036-05", rows, stored).ok).toBe(false);
  });

  it("an incoming document that prints no monto falls back to the stored copy's", () => {
    const stored = { monto_facturado: 10_000, compras_cargos: null, source_pdf: "2036-05-20 estado de cuenta tarjeta 9999.pdf" };
    const incoming = { monto_facturado: null, compras_cargos: null, source_pdf: "2036-05-20 estado de cuenta tarjeta 9999.pdf" };
    const header = mergeImportReconcileHeader(stored, incoming)!;
    expect(header.monto_facturado).toBe(10_000);
    expect(reconcileRows("2036-05", [line({ amount: 10_000 })], header).checks.find((c) => c.code === "monto_facturado")?.ok).toBe(true);
  });

  it("reconciles each source pdf separately when consolidated account shares a billing month", () => {
    const rows4112 = [
      line({
        amount: 93.3,
        merchant: "SMALL SHOP",
        currency: "usd",
          family: "international",
        source_pdf: "2025-07-23 estado de cuenta tarjeta usd 4112.pdf",
      }),
    ];
    const rows4111 = [
      line({
        amount: 9165.26,
        merchant: "BIG TRIP",
        currency: "usd",
          family: "international",
        source_pdf: "2025-07-23 estado de cuenta tarjeta usd 4111.pdf",
      }),
    ];
    const header4112 = {
      monto_facturado: 84.77,
      compras_cargos: 93.3,
      source_pdf: "2025-07-23 estado de cuenta tarjeta usd 4112.pdf",
      saldo_anterior: 0,
      abono: -8.53,
      deuda_total: 84.77,
    };
    const header4111 = {
      monto_facturado: 9165.26,
      compras_cargos: 9165.26,
      source_pdf: "2025-07-23 estado de cuenta tarjeta usd 4111.pdf",
      saldo_anterior: 1327.04,
      abono: -1327.04,
      deuda_total: 9165.26,
    };
    expect(reconcileRows("2025-07", rows4112, header4112).ok).toBe(true);
    expect(reconcileRows("2025-07", rows4111, header4111).ok).toBe(true);
    expect(
      reconcileRows("2025-07", [...rows4112, ...rows4111], header4112).ok
    ).toBe(false);
  });

  it("includes traspaso deuda in USD balance reconcile", () => {
    const rows = [
      line({
        amount: 257.39,
        merchant: "HOTEL",
        currency: "usd",
          family: "international",
        dedupe_key: "hotel",
        row_id: "hotel",
      }),
      line({
        amount: -79.37,
        merchant: "ABONO DE DIVISAS",
        currency: "usd",
          family: "international",
        dedupe_key: "abono",
        row_id: "abono",
      }),
      line({
        amount: -79.37,
        merchant: "TRASPASO DE DEUDA INTERNACIO",
        currency: "usd",
          family: "international",
        dedupe_key: "traspaso",
        row_id: "traspaso",
      }),
    ];
    const result = reconcileRows("2025-10", rows, {
      monto_facturado: 178.02,
      compras_cargos: 257.39,
      source_pdf: "2025-10-22 estado de cuenta tarjeta usd 4111.pdf",
      saldo_anterior: 79.37,
      abono: -79.37,
      deuda_total: 178.02,
    });
    expect(result.ok).toBe(true);
  });

  it("skips garbled DE N intl rows when summing USD operaciones", () => {
    const rows = [
      line({ amount: 53.39, merchant: "RENDER.COM", currency: "usd", family: "international", dedupe_key: "r", row_id: "r" }),
      line({
        amount: 50.61,
        merchant: "APPLE.COM/BILL DE 2",
        currency: "usd",
          family: "international",
        dedupe_key: "garbled",
        row_id: "garbled",
      }),
    ];
    const result = reconcileRows("2026-03", rows, {
      monto_facturado: 53.39,
      compras_cargos: 53.39,
      source_pdf: "2026-03-24 estado de cuenta tarjeta usd 4111.pdf",
      saldo_anterior: 50.61,
      abono: -50.61,
      deuda_total: 53.39,
    });
    expect(result.ok).toBe(true);
  });

  it("fails (never skips) a BCI Lider import whose rows do not sum to monto facturado", () => {
    // The old `bci_incomplete_parse` hatch SKIPPED this case, which is exactly how the
    // 2026-08 ·6666 facturación imported with 9 of 16 lines missing and nothing thrown
    // (its >8% arm was tripped permanently by the doubled pdf_total_operaciones the old
    // concat-text collection produced). An incomplete row set must fail the hard gate.
    const rows = Array.from({ length: 11 }, (_, i) =>
      line({
        amount: 10_000 + i,
        merchant: `SHOP ${i}`,
        parser_layout: "bci_lider_operaciones",
        dedupe_key: `s${i}`,
        row_id: `s${i}`,
      })
    );
    const result = reconcileRows("2025-09", rows, {
      monto_facturado: 231_913,
      compras_cargos: null,
      source_pdf: "2025-09-26 estado de cuenta tarjeta 4343.pdf",
      pdf_total_operaciones: 231_913,
    });
    expect(result.skipped).toBe(false);
    expect(result.ok).toBe(false);
    const facturado = result.checks.find((c) => c.code === "monto_facturado");
    expect(facturado?.ok).toBe(false);
  });

  it("passes a complete BCI Lider row set against monto facturado", () => {
    const rows = [
      line({
        amount: 200_000,
        merchant: "SHOP A",
        parser_layout: "bci_lider_operaciones",
        dedupe_key: "bci-a",
        row_id: "bci-a",
      }),
      line({
        amount: 31_913,
        merchant: "SHOP B",
        parser_layout: "bci_lider_operaciones",
        dedupe_key: "bci-b",
        row_id: "bci-b",
      }),
    ];
    const result = reconcileRows("2025-09", rows, {
      monto_facturado: 231_913,
      compras_cargos: null,
      source_pdf: "2025-09-26 estado de cuenta tarjeta 4343.pdf",
      pdf_total_operaciones: 231_913,
    });
    expect(result.skipped).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("nets BCI section-3 rows into facturado — abonos and impuestos count, PAGOs never", () => {
    // The 2026-06 shape: the bank nets a merchant-named nota («GLASS LIDER.CL» -3x.xxx)
    // and the stamp tax («IMPUESTO DL 3475» — singular, missed by the Santander regex)
    // into Monto Total Facturado, while the PAGO stays out of it.
    const rows = [
      line({
        amount: 250_000,
        merchant: "SHOP A",
        parser_layout: "bci_lider_operaciones",
        dedupe_key: "op-a",
        row_id: "op-a",
      }),
      line({
        amount: -33_269,
        merchant: "GLASS LIDER.CL (T)",
        parser_layout: "bci_lider_cargos",
        dedupe_key: "c-nota",
        row_id: "c-nota",
      }),
      line({
        amount: 811,
        merchant: "IMPUESTO DL 3475 C. CONTADO (T)",
        parser_layout: "bci_lider_cargos",
        dedupe_key: "c-impto",
        row_id: "c-impto",
      }),
      line({
        amount: -427_738,
        merchant: "PAGO",
        parser_layout: "bci_lider_cargos",
        dedupe_key: "c-pago",
        row_id: "c-pago",
      }),
    ];
    const result = reconcileRows("2026-06", rows, {
      monto_facturado: 250_000 - 33_269 + 811,
      compras_cargos: null,
      source_pdf: "2026-06-26 estado de cuenta tarjeta 4343.pdf",
      pdf_total_operaciones: 250_000,
    });
    expect(result.skipped).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("assertCcImportReconcilesOrThrow skips when incoming is empty", () => {
    const master = db
      .prepare(`SELECT id FROM accounts WHERE import_key = 'credit_card_master|santander|4321'`)
      .get() as { id: number };

    expect(() => assertCcImportReconcilesOrThrow(master.id, parsedStatements([]))).not.toThrow();
  });

  it("assertCcImportReconcilesOrThrow skips web-paste-only import when closed PDF exists", () => {
    const accountId = createTempCardMaster({ issuer: "santander", last4: "4242", key: "vitest-wp-only-reconcile" });
    try {
      // May is closed by a statement that billed 50.000.
      const pdfId = Number(
        db
          .prepare(
            `INSERT INTO cc_statements (
               account_id, card_group, source_pdf, statement_date, period_from, period_to,
               card_last4, layout, currency, monto_facturado_minor
             ) VALUES (?, 'santander', 'vitest 2026-05-20 clp.pdf', '20/05/2026', '21/04/2026', '20/05/2026',
                       '4242', 'compact', 'clp', 50000)`
          )
          .run(accountId).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO cc_statement_lines (
           statement_id, transaction_date, merchant, amount_minor, installment_flag, dedupe_key, parser_row_id, raw_line
         ) VALUES (?, '10/05/2026', 'ACME STORE', 50000, 0, 'vitest-wp-only-pdf', 'vitest-wp-only-pdf', 'raw')`
      ).run(pdfId);

      const record = (sourcePdf: string, key: string): ParsedRecord => ({
        card_group: "santander",
        source_pdf: sourcePdf,
        statement_date: "20/05/2026",
        period_to: "20/05/2026",
        transaction_date: "15/05/2026",
        merchant: "ACME CAFE",
        amount_clp: "99999",
        installment_flag: "false",
        dedupe_key: key,
        currency: "clp",
        parser_layout: "compact",
        statement_monto_facturado: "50000",
      });

      // A paste for the closed month does not reconcile against its statement.
      expect(
        assertCcImportReconcilesOrThrow(
          accountId,
          parsedStatements([record("import:web-paste|open|2026-05|clp", "vitest-wp-only-paste")])
        )
      ).toEqual([]);
      // The same line arriving on the statement itself breaks its printed total.
      expect(() =>
        assertCcImportReconcilesOrThrow(
          accountId,
          parsedStatements([record("vitest 2026-05-20 clp.pdf", "vitest-wp-only-stmt")])
        )
      ).toThrow(/CC import reconcile failed for 2026-05/);
    } finally {
      deleteTempCardMaster(accountId);
    }
  });
});

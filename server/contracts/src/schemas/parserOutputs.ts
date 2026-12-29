import { z } from "zod";
import { PAYSLIP_COMPUTED_TOTALS, payslipLineSchema } from "../kinds/employmentPayslips.js";

/**
 * JSON the Python parsers write and ingest reads (docs/untangle-plan.md F8). Each schema states
 * what the TypeScript reader takes (`ingest/src/...`, named per schema); the Python test
 * `ingest/python/shared_schema_test.py` validates each parser's output against the exported JSON
 * Schema. Extra keys a parser writes for its own report are allowed unless the schema is strict.
 */

const clpOrNull = z.number().int().nullable();

/** One payslip in `cfraser/payroll-parsing-output/all.json` (`ingest/src/payroll/payslips.ts` `ParsedPayrollRow`). */
export const parsedPayrollRowSchema = z.looseObject({
  source_pdf: z.string(),
  period_month: z.string().regex(/^\d{4}-\d{2}$/),
  employer_name: z.string(),
  employer_rut: z.string().nullable(),
  pay_period_label: z.string().nullable(),
  earning_type: z.enum(["salary", "severance"]).optional(),
  base_salary_clp: clpOrNull,
  colacion_clp: clpOrNull,
  movilizacion_clp: clpOrNull,
  gratificacion_clp: clpOrNull,
  total_imponible_clp: clpOrNull,
  total_no_imponible_clp: clpOrNull,
  total_haberes_clp: clpOrNull,
  desc_afp_clp: clpOrNull,
  desc_health_clp: clpOrNull,
  desc_tax_clp: clpOrNull,
  desc_cesantia_clp: clpOrNull,
  desc_apv_clp: clpOrNull,
  desc_other_clp: clpOrNull,
  total_descuentos_clp: clpOrNull,
  liquido_clp: z.number().int(),
  uf_mes: z.number().nullable(),
  utm_mes: z.number().nullable(),
  tope_previsional_uf: z.number().nullable(),
  tope_cesantia_uf: z.number().nullable(),
  format: z.string().optional(),
  lines: z.array(payslipLineSchema).optional(),
  pension_fund: z.string().nullable().optional(),
  health_provider: z.string().nullable().optional(),
  /** Written by the app, not by a parser: how the payslip entered, and which totals its lines gave. */
  entry: z.enum(["read", "confirmed", "typed"]).optional(),
  computed_totals: z.array(z.enum(PAYSLIP_COMPUTED_TOTALS)).optional(),
});

/** The payroll parser's index, `all.json` (`PayrollParseIndex`). */
export const parsedPayrollIndexSchema = z.looseObject({
  parser_version: z.string().optional(),
  rows: z.array(parsedPayrollRowSchema).optional(),
  /** The payslips it did not read: `unknown_layout`, `no_text` (a scan), or `unread` for any other fault. */
  failures: z.array(z.object({ document: z.string(), code: z.enum(["unknown_layout", "no_text", "unread"]), reason: z.string() })),
  waiting: z.array(z.object({ document: z.string(), since: z.string() })).optional(),
});

const parsedCartolaMovementSchema = z.looseObject({
  occurred_on: z.string(),
  amount_clp: z.number().int(),
  branch: z.string(),
  description: z.string(),
  document_no: z.string(),
});

/**
 * One cartola in `checking-cartolas-from-pdf.json` / `cuenta-vista-cartolas-from-pdf.json`, written
 * by `parse-checking-cartola-pdfs.py` and `parse-cuenta-vista-cartola-pdfs.py`
 * (`ingest/src/santander/cartolas.ts` `CartolaPdfEntry`).
 */
export const parsedCartolaPdfEntrySchema = z.looseObject({
  source_file: z.string(),
  /** The digits of the account it prints; absent on a reading stored before 2026-12-23. */
  account_number: z.string().regex(/^\d+$/).nullable().optional(),
  period_month: z.string(),
  period_from: z.string().nullable(),
  period_to: z.string().nullable(),
  saldo_inicial_clp: clpOrNull,
  saldo_final_clp: clpOrNull,
  month_saldo_final_clp: z.record(z.string(), z.number().int()).nullable().optional(),
  movements: z.array(parsedCartolaMovementSchema),
  skipped: z.array(z.record(z.string(), z.unknown())).optional(),
  parse_status: z.enum(["ok", "unreadable", "error", "skipped"]),
  parse_error: z.string().nullable().optional(),
  /** The bytes this reading was read from: a PDF whose bytes change under its name is read again. */
  pdf_sha256: z.string().optional(),
});

/** A cartola parser's whole file. */
export const parsedCartolaPdfFileSchema = z.looseObject({
  generated_at: z.string(),
  pdfs_dir: z.string(),
  cartolas: z.array(parsedCartolaPdfEntrySchema),
});

/**
 * One cartola in `foreign-checking-cartolas-from-pdf.json` (`parse-checking-cartola-pdfs.py --foreign`;
 * `ingest/src/santander/cartolas.ts`). Amounts are as printed; one that did not parse holds only why.
 */
export const parsedForeignCartolaPdfEntrySchema = z.looseObject({
  source_file: z.string(),
  account_number: z.string().regex(/^\d+$/).nullable(),
  period_from: z.string().nullable(),
  period_to: z.string().nullable(),
  opening_balance: z.number().nullable(),
  closing_balance: z.number().nullable(),
  days: z.array(
    z.looseObject({
      dates: z.array(z.string()),
      closing_balance: z.number(),
      movements: z.array(z.looseObject({ amount: z.number(), branch: z.string(), description: z.string(), document_no: z.string() })),
    })
  ),
  parse_status: z.enum(["ok", "unreadable", "error"]),
  parse_error: z.string().nullable(),
  pdf_sha256: z.string().optional(),
});

export const parsedForeignCartolaPdfFileSchema = z.looseObject({
  generated_at: z.string(),
  pdfs_dir: z.string(),
  cartolas: z.array(parsedForeignCartolaPdfEntrySchema),
});

/** A grocery receipt's `parsed.json` (`parse-grocery-receipts.py`; `ingest/src/grocery/stagedReceipts.ts` `ParsedReceipt`). */
export const parsedGroceryReceiptSchema = z.looseObject({
  chain: z.string().optional(),
  boleta_number: z.string().nullable(),
  caja: z.string(),
  sucursal: z.string(),
  city: z.string().nullable(),
  purchased_at: z.string().nullable(),
  purchase_date_source: z.enum(["printed", "declared"]).nullable().optional(),
  template: z.string(),
  items: z.array(
    z.looseObject({
      position: z.number().int(),
      barcode: z.string().nullable(),
      description: z.string(),
      qty: z.string(),
      qty_unit: z.enum(["un", "kg"]),
      unit_price_clp: z.number().int(),
      total_clp: z.number().int(),
      discount_clp: z.number().int(),
      discount_labels: z.array(z.string()),
    })
  ),
  receipt_discounts: z.array(z.looseObject({ label: z.string(), amount_clp: z.number().int() })).optional(),
  payments: z.array(z.looseObject({ method: z.string(), amount_clp: z.number().int() })),
  total_printed_clp: clpOrNull,
  articles_declared: z.number().int().nullable(),
  mi_club_points: z.number().int().nullable(),
  parser_version: z.number().int(),
});

/** Santander's yearly deposit certificates (`term_deposit_certificate.py`; `ingest/src/termDeposits/santanderCertificate.ts`). */
export const parsedTermDepositCertificatesSchema = z.looseObject({
  certificates: z.array(
    z.union([
      z.looseObject({
        source_file: z.string(),
        parse_status: z.literal("ok"),
        /** The name a certificate is filed under. */
        file_name: z.string(),
        year: z.number().int(),
        number: z.string(),
        rows: z.array(
          z.looseObject({
            currency: z.string(),
            document_number: z.string(),
            start_on: z.string(),
            end_on: z.string(),
            principal: z.number().int(),
            payout: z.number().int(),
            interest: z.number().int(),
            real_interest: z.number().int(),
            /** The certificate's own code of what the row is (`03`: a term deposit). */
            origin: z.string(),
          })
        ),
        /** The summary page's totals over every row, positive amounts: as earned, then updated to December. */
        totals: z.looseObject({
          real_positive: z.number().int().nonnegative(),
          real_negative: z.number().int().nonnegative(),
          adjusted_positive: z.number().int().nonnegative(),
          adjusted_negative: z.number().int().nonnegative(),
        }),
      }),
      z.looseObject({ source_file: z.string(), parse_status: z.literal("error"), parse_error: z.string() }),
    ])
  ),
});

export type ParsedTermDepositCertificate = z.infer<typeof parsedTermDepositCertificatesSchema>["certificates"][number];
export type ParsedPayrollRowContract = z.infer<typeof parsedPayrollRowSchema>;
export type ParsedPayrollFailure = z.infer<typeof parsedPayrollIndexSchema>["failures"][number];
export type ParsedCartolaPdfEntry = z.infer<typeof parsedCartolaPdfEntrySchema>;
export type ParsedForeignCartolaPdfEntry = z.infer<typeof parsedForeignCartolaPdfEntrySchema>;
export type ParsedGroceryReceiptContract = z.infer<typeof parsedGroceryReceiptSchema>;

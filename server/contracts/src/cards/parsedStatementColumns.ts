import { z } from "zod";

/**
 * The columns of a card statement parser's output, one row per statement line — the shape the
 * PDF statement parser (`parse-cc-statement-pdfs.py`) writes to `cc-statements-parsed-all.csv`.
 * Every statement-level field rides on each of its lines (`statement_*`, `pdf_total_operaciones`).
 *
 * Ingest reads that CSV and converts it (`parsedStatementRows.ts`) into the canonical statements
 * `card.statement` carries; these columns never travel.
 */
export const CARD_PARSED_STATEMENT_COLUMNS = [
  "card_group",
  "source_pdf",
  "statement_date",
  "period_from",
  "period_to",
  "pay_by",
  "card_last4",
  "origin_card_last4",
  "card_product",
  "parser_layout",
  "raw_line",
  "transaction_date",
  "posting_date",
  "place",
  "merchant",
  "description_merged",
  "amount_clp",
  "monto_total_a_pagar_clp",
  "monto_origen_operacion_clp",
  "installment_flag",
  "nro_cuota_current",
  "nro_cuota_total",
  "valor_cuota_mensual_clp",
  "interest_rate_text",
  "tipo_cuota",
  "foreign_currency",
  "authorization_code",
  "dedupe_key",
  "is_duplicate_across_statements",
  "canonical_row_id",
  "row_id",
  "currency",
  "amount_usd",
  "amount_orig",
  "orig_currency",
  "country",
  "statement_saldo_anterior",
  "statement_monto_facturado_anterior",
  "statement_monto_pagado_anterior",
  "statement_monto_pagado_anterior_date",
  "statement_next_period_from",
  "statement_next_period_to",
  "statement_abono",
  "statement_compras_cargos",
  "statement_deuda_total",
  "statement_monto_facturado",
  "pdf_total_operaciones",
] as const;

export type CardParsedStatementColumn = (typeof CARD_PARSED_STATEMENT_COLUMNS)[number];

/**
 * The parser's rows, columnar: `columns` once, then each line's values in that order. Every column
 * must be there exactly once and every row must have a value for each.
 */
export const cardParsedStatementRowsSchema = z
  .object({
    columns: z.array(z.enum(CARD_PARSED_STATEMENT_COLUMNS)),
    rows: z.array(z.array(z.string())).min(1),
  })
  .strict()
  .superRefine((p, ctx) => {
    const seen = new Set(p.columns);
    const missing = CARD_PARSED_STATEMENT_COLUMNS.filter((c) => !seen.has(c));
    if (seen.size !== p.columns.length || missing.length > 0) {
      ctx.addIssue({ code: "custom", path: ["columns"], message: `every column exactly once (missing: ${missing.join(", ") || "none"})` });
    }
    p.rows.forEach((row, i) => {
      if (row.length !== p.columns.length) {
        ctx.addIssue({ code: "custom", path: ["rows", i], message: `${row.length} values for ${p.columns.length} columns` });
      }
    });
  });

export type CardParsedStatementRows = z.infer<typeof cardParsedStatementRowsSchema>;

/**
 * A card whose statements are partly missing, for every set of missing ones: what the plan infers
 * agrees with the full import on what a statement printed and on each cuota's month, and once the
 * missing ones arrive the ledger is the one a full import writes. Then who hears about a missing one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { db } from "../db.js";
import { buildImportSyncDocumentYears, importSyncColumnEnds } from "../importSyncDocumentCoverage.js";
import { hasImportSyncDocumentForMonth } from "../importSyncDocumentFilePath.js";
import type { ImportSyncDocumentAccount } from "../importSyncDocumentTypes.js";
import { lateDocuments } from "../lateDocuments.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";

const LAST4 = "7751";
const accountId = () => resolveMasterAccountIdForImportCardLast4(LAST4);

function deleteCard(): void {
  const id = accountId();
  if (id != null) deleteTempCardMaster(id);
  clearAggregationCache();
}
afterEach(deleteCard);

const importAll = (statements: readonly CardCanonicalStatement[]) => db.transaction(() => importCardStatements(statements))();
const dmy = (ym: string) => `22/${ym.slice(5)}/${ym.slice(0, 4)}`;

/** The statement of `month`, with a cuota or one purchase. */
function statement(month: string, before: string, amount: number, cuota?: { number: number; count: number; total: number }): CardCanonicalStatement {
  const key = `vitest-statement-gaps|${LAST4}|${month}`;
  return parsedStatements([
    {
      card_group: "A",
      source_pdf: `${month}-22 estado de cuenta tarjeta ${LAST4}.pdf`,
      statement_date: dmy(month),
      period_from: dmy(before),
      period_to: dmy(month),
      card_last4: LAST4,
      card_product: "MASTER",
      parser_layout: "wide_master_simple",
      transaction_date: cuota ? "15/01/2025" : dmy(month),
      // The bank spaces one shop's name differently from one statement to the next.
      merchant: `VITEST${" ".repeat(1 + (Number(month.slice(5)) % 3))}GAPS`,
      dedupe_key: key,
      canonical_row_id: key,
      currency: "clp",
      amount_clp: String(amount),
      ...(cuota
        ? {
            installment_flag: "true",
            nro_cuota_current: String(cuota.number),
            nro_cuota_total: String(cuota.count),
            valor_cuota_mensual_clp: String(amount),
            monto_total_a_pagar_clp: String(cuota.total),
          }
        : {}),
      statement_monto_facturado_anterior: "0",
      statement_monto_facturado: String(amount),
    },
  ])[0]!;
}

const MONTHS = ["2025-01", "2025-02", "2025-03", "2025-04", "2025-05"];
// The bank's last cuota takes the rounding.
const AMOUNTS = [10_000, 10_000, 10_000, 10_000, 10_003];
const ALL = MONTHS.map((m, i) =>
  statement(m, MONTHS[i - 1] ?? "2024-12", AMOUNTS[i]!, { number: i + 1, count: MONTHS.length, total: AMOUNTS.reduce((a, b) => a + b, 0) })
);

type Cuota = { k: number; month: string; amount: number; inferred: number };
const cuotas = () =>
  db
    .prepare(
      `SELECT y.cuota_current AS k, y.statement_period_month AS month, y.amount_minor AS amount, y.parser_row_id LIKE 'synthetic:%' AS inferred
       FROM cc_installment_payments y JOIN cc_installment_purchases p ON p.id = y.purchase_id WHERE p.account_id = ? ORDER BY 1`
    )
    .all(accountId()) as Cuota[];

/** What the import wrote for the card, without row ids. */
function ledger() {
  const id = accountId();
  return {
    plans: db.prepare(`SELECT purchase_date, total_amount_minor, currency, cuotas_totales, merchant, description_merged, canonical_row_id, dedupe_key, source_pdf_sample FROM cc_installment_purchases WHERE account_id = ?`).all(id),
    payments: db
      .prepare(
        `SELECT y.pay_by_date, y.statement_date, y.statement_period_month, y.amount_minor, y.cuota_current, y.cuota_total, y.parser_row_id, y.source_pdf
         FROM cc_installment_payments y JOIN cc_installment_purchases p ON p.id = y.purchase_id WHERE p.account_id = ? ORDER BY y.cuota_current`
      )
      .all(id),
    statements: db.prepare(`SELECT statement_date, card_last4, currency FROM cc_statements WHERE account_id = ? ORDER BY substr(statement_date, 4, 2)`).all(id),
    lines: db
      .prepare(`SELECT l.transaction_date, l.merchant, l.amount_minor FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY substr(s.statement_date, 4, 2)`)
      .all(id),
    anchors: db.prepare(`SELECT as_of_date, currency, amount FROM cc_owed_anchors WHERE account_id = ? ORDER BY 1, 2`).all(id),
    valuations: db.prepare(`SELECT as_of_date, currency, value FROM valuations WHERE account_id = ? ORDER BY 1, 2`).all(id),
  };
}

describe("a plan with any of its statements missing", () => {
  it("infers the cuotas in between in their months, and is the full import's once they arrive", () => {
    importAll(ALL);
    const full = ledger();
    expect(cuotas().every((c) => !c.inferred)).toBe(true);
    deleteCard();
    for (let mask = 1; mask < 2 ** ALL.length - 1; mask += 1) {
      const onFile = ALL.map((_, i) => i).filter((i) => mask & (1 << i));
      importAll(onFile.map((i) => ALL[i]!));
      const name = `on file: ${onFile.map((i) => MONTHS[i]).join(", ")}`;
      // Every cuota up to the last one printed, each in its real month; a printed one is as printed.
      expect(cuotas().map((c) => [c.k, c.month]), name).toEqual(MONTHS.slice(0, onFile.at(-1)! + 1).map((m, i) => [i + 1, m]));
      expect(cuotas().filter((c) => !c.inferred).map((c) => [c.k, c.amount]), name).toEqual(onFile.map((i) => [i + 1, AMOUNTS[i]]));
      importAll(ALL);
      expect(ledger(), name).toEqual(full);
      deleteCard();
    }
  });
});

describe("a statement missing between two on file", () => {
  /** Months of the card reported late, and every month its column marks missing. */
  function missingAsOf(day: string, months: readonly string[]): { late: string[]; missing: string[] } {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${day}T15:00:00Z`) });
    try {
      importAll(months.map((m, i) => statement(m, months[i - 1] ?? "2024-12", 1000 + i)));
      const all = Array.from({ length: Number(day.slice(5, 7)) }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`).reverse();
      const accounts: ImportSyncDocumentAccount[] = [{ account_id: accountId()!, label: "Card", document_kind: "cc_statement" }];
      const raw = all.map((ym) => accounts.map((acc) => ({ imported: hasImportSyncDocumentForMonth(acc, ym), document: null, file_sin_movimientos: false })));
      const { cells } = buildImportSyncDocumentYears(all, importSyncColumnEnds(accounts, day), raw, day.slice(0, 7));
      return {
        late: lateDocuments({ months: all, accounts, cells }, day).map((d) => d.month),
        missing: all.filter((_, row) => cells[row]![0]!.state === "missing"),
      };
    } finally {
      vi.useRealTimers();
    }
  }

  it("raises the late-document condition while it is recent", () => {
    expect(missingAsOf("2025-06-10", ["2025-02", "2025-03", "2025-05"])).toEqual({ late: ["2025-04"], missing: ["2025-04"] });
  });

  it("is only marked in the documents matrix once it is old", () => {
    expect(missingAsOf("2025-09-06", ["2025-02", "2025-04", "2025-05", "2025-06", "2025-07", "2025-08"])).toEqual({ late: [], missing: ["2025-03"] });
  });
});

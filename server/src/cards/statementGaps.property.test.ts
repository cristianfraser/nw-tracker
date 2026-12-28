/**
 * A card whose statements are partly missing, for every set of missing ones: what the plan infers
 * agrees with the full import on what a statement printed and on each cuota's month, and once the
 * missing ones arrive the ledger is the one a full import writes. Then who hears about a missing one.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { liveCreditCardOutstanding } from "../ccInstallmentLedgerDb.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { db } from "../db.js";
import { buildImportSyncDocumentYears, importSyncColumnEnds } from "../importSyncDocumentCoverage.js";
import { hasImportSyncDocumentForMonth } from "../importSyncDocumentFilePath.js";
import type { ImportSyncDocumentAccount } from "../importSyncDocumentTypes.js";
import { historyGapsConditionKey } from "../historyGapCondition.js";
import { lateDocuments } from "../lateDocuments.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";

const LAST4 = "7751";
const NEXT_LAST4 = "7752";
const accountId = () => resolveMasterAccountIdForImportCardLast4(LAST4);

function deleteCard(): void {
  for (const last4 of [LAST4, NEXT_LAST4]) {
    const id = resolveMasterAccountIdForImportCardLast4(last4);
    if (id == null) continue;
    for (const table of ["app_messages", "condition_facts"]) db.prepare(`DELETE FROM ${table} WHERE condition_key = ?`).run(historyGapsConditionKey(id));
    deleteTempCardMaster(id);
  }
  db.prepare(`DELETE FROM app_messages WHERE title = 'Card accounts joined'`).run();
  clearAggregationCache();
}
afterEach(deleteCard);

const importAll = (statements: readonly CardCanonicalStatement[]) => db.transaction(() => importCardStatements(statements))();
const dmy = (ym: string) => `22/${ym.slice(5)}/${ym.slice(0, 4)}`;

/** The statement of `month`, with a cuota or one purchase. */
function statement(month: string, before: string, amount: number, cuota?: { number: number; count: number; total: number }, last4 = LAST4, billedBefore = 0): CardCanonicalStatement {
  const key = `vitest-statement-gaps|${last4}|${month}`;
  return parsedStatements([
    {
      card_group: "A",
      source_pdf: `${month}-22 estado de cuenta tarjeta ${last4}.pdf`,
      statement_date: dmy(month),
      period_from: dmy(before),
      period_to: dmy(month),
      card_last4: last4,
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
      statement_monto_facturado_anterior: String(billedBefore),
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
    metrics: db.prepare(`SELECT billing_month, as_of_date, as_of_kind, metric, currency, amount FROM cc_billing_month_metrics WHERE account_id = ? ORDER BY 1, 2, 3, 4, 5`).all(id),
    account: db.prepare(`SELECT a.name, a.import_key, c.card_last4 FROM accounts a JOIN credit_card_account_config c ON c.account_id = a.id WHERE a.id = ?`).get(id),
    flows: db
      .prepare(
        `SELECT DISTINCT f.kind, f.occurred_on, f.amount_minor, f.description, replace(f.legacy_key, ':' || @id || ':', ':card:') AS key, f.from_account_id = @id AS from_card, f.to_account_id = @id AS to_card
         FROM flows f WHERE f.from_account_id = @id OR f.to_account_id = @id ORDER BY 1, 2, 3, 4, 5`
      )
      .all({ id }),
    valuations: db.prepare(`SELECT as_of_date, currency, value FROM valuations WHERE account_id = ? ORDER BY 1, 2`).all(id),
    gaps: db.prepare(`SELECT currency, from_day, to_day, first_missing_month, last_missing_month, next_month, known_from FROM card_statement_gaps WHERE account_id = ? ORDER BY 1, 2`).all(id),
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

describe("statements that arrive one by one", () => {
  it("leave the same gaps, balances and notice in any order, with any of them missing", () => {
    const notice = () =>
      db.prepare(`SELECT body, read_at IS NOT NULL AS read FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(historyGapsConditionKey(accountId()!)) ?? null;
    const state = () => ({ ...ledger(), notice: notice() });
    const order = fc.uniqueArray(fc.integer({ min: 0, max: ALL.length - 1 }), { minLength: 2, maxLength: ALL.length });
    fc.assert(
      fc.property(order, (arrived) => {
        importAll([...arrived].sort((a, b) => a - b).map((i) => ALL[i]!));
        const atOnce = state();
        deleteCard();
        for (const i of arrived) importAll([ALL[i]!]);
        expect(state(), arrived.map((i) => MONTHS[i]).join(", ")).toEqual(atOnce);
        deleteCard();
      }),
      { numRuns: 12 }
    );
  });
});

describe("a plan whose last cuotas were on missing statements", () => {
  /** What is left of the plan, its last cuota at the plain split until a statement prints it. */
  const owed = () => liveCreditCardOutstanding(accountId()!, "clp");
  const later = (month: string, before: string) => statement(month, before, 700);

  it("owes nothing once a later statement closed after them, and only then", () => {
    importAll(ALL.slice(0, 3));
    expect(owed()).toBe(20_000);
    // June closed after April and May, which are not on file: the bank billed both.
    importAll([...ALL.slice(0, 3), later("2025-06", "2025-05")]);
    expect(owed()).toBe(0);
    // Their arrival leaves it settled.
    importAll([...ALL, later("2025-06", "2025-05")]);
    expect(owed()).toBe(0);
  });

  it("still owes a cuota that the statement of its month, on file, does not print", () => {
    importAll([...ALL.slice(0, 3), later("2025-04", "2025-03"), later("2025-05", "2025-04"), later("2025-06", "2025-05")]);
    expect(owed()).toBe(20_000);
    deleteCard();
    // Nor the one after it, whose statement is missing.
    importAll([...ALL.slice(0, 3), later("2025-04", "2025-03"), later("2025-06", "2025-05")]);
    expect(owed()).toBe(20_000);
  });
});

describe("a card whose plastic was replaced, with any of its statements missing", () => {
  /** The plastic changes after the third bill; the first statement of the new one restates what the third billed. */
  const REPLACED = MONTHS.map((m, i) =>
    statement(
      m,
      MONTHS[i - 1] ?? "2024-12",
      AMOUNTS[i]!,
      // A purchase in cuotas on file links the two plastics by itself: the last one of the first plastic is the last cuota.
      i < 3 ? { number: i + 1, count: 3, total: 30_000 } : undefined,
      i < 3 ? LAST4 : NEXT_LAST4,
      i === 0 ? 0 : AMOUNTS[i - 1]!
    )
  );

  it("is one account, the full import's, once they arrive", () => {
    importAll(REPLACED);
    const full = ledger();
    expect(resolveMasterAccountIdForImportCardLast4(NEXT_LAST4)).toBe(accountId());
    deleteCard();
    let split = 0;
    for (let mask = 1; mask < 2 ** REPLACED.length - 1; mask += 1) {
      const onFile = REPLACED.filter((_, i) => mask & (1 << i));
      importAll(onFile);
      const name = `on file: ${MONTHS.filter((_, i) => mask & (1 << i)).join(", ")}`;
      const [older, newer] = [accountId(), resolveMasterAccountIdForImportCardLast4(NEXT_LAST4)];
      if (older != null && newer != null && older !== newer) split += 1;
      const late = importAll(REPLACED);
      expect(late.split_cards, name).toBeUndefined();
      expect(resolveMasterAccountIdForImportCardLast4(NEXT_LAST4), name).toBe(accountId());
      expect(ledger(), name).toEqual(full);
      expect(importAll(REPLACED).accounts, name).toMatchObject([{ statements_imported: 0 }]);
      deleteCard();
    }
    expect(split).toBeGreaterThan(0);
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

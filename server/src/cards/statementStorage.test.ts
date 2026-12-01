import { describe, expect, it } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import {
  assertStoredCardLineDates,
  cardStatementFingerprint,
  storedLineColumns,
  storedStatementColumns,
  storedStatementFingerprintOfRows,
} from "./statementStorage.js";

const record = (transaction_date: string) => ({
  card_group: "santander",
  source_pdf: "vitest-storage.pdf",
  statement_date: "20/08/2026",
  period_from: "21/07/2026",
  period_to: "20/08/2026",
  parser_layout: "compact",
  installment_flag: "false",
  transaction_date,
  merchant: "VITEST STORAGE",
  amount_clp: "1000",
  row_id: "vitest-storage-1",
  dedupe_key: "vitest-storage-1",
});

describe("card line days as stored", () => {
  it("stores the day padded whatever the document printed, and fingerprints the printed text", () => {
    const [short] = parsedStatements([record("5/8/2026")]);
    const [padded] = parsedStatements([record("05/08/26")]);
    expect(storedLineColumns(short!, short!.lines[0]!).transaction_date).toBe("05/08/2026");
    expect(storedLineColumns(padded!, padded!.lines[0]!).transaction_date).toBe("05/08/2026");
    // The fingerprint keeps hashing the document's own text (the shape stored before migration 370).
    expect(cardStatementFingerprint(short!)).not.toBe(cardStatementFingerprint(padded!));
  });

  it("the write funnel refuses a day in any other shape", () => {
    expect(() => assertStoredCardLineDates({ transaction_date: "05/08/2026", posting_date: null }, "t")).not.toThrow();
    expect(() => assertStoredCardLineDates({ transaction_date: "5/8/2026", posting_date: null }, "t")).toThrow(/transaction_date «5\/8\/2026»/);
    expect(() => assertStoredCardLineDates({ transaction_date: null, posting_date: "05/08/26" }, "t")).toThrow(/posting_date/);
    expect(() => assertStoredCardLineDates({ transaction_date: "32/08/2026", posting_date: null }, "t")).toThrow();
  });

  it("refuses a printed day the parser row cannot read", () => {
    expect(() => parsedStatements([record("13/05/2511001SANTIAG")])).toThrow(/transaction_date «13\/05\/2511001SANTIAG» is not a date/);
  });
});

describe("the fingerprint from stored rows", () => {
  const canonical = (currency: string, lines: CardCanonicalLine[]): CardCanonicalStatement => ({
    document: `vitest-fp-${currency}.pdf`,
    card_group: "VITEST",
    close: "15/08/2026",
    period_from: "16/07/2026",
    period_to: "15/08/2026",
    pay_by: "09/09/2026",
    card_last4: "4410",
    card_product: null,
    currency,
    layout: "compact",
    header: { ...EMPTY_CARD_STATEMENT_HEADER, monto_facturado: 10 },
    lines,
  });
  const line = (currency: string, amount: number, id: string, installment: CardCanonicalLine["installment"]): CardCanonicalLine =>
    ({
      kind: "card_purchase",
      transaction_date: "2026-08-03",
      posting_date: null,
      printed_transaction_date: "03/08/2026",
      printed_posting_date: null,
      merchant: "VITEST FP",
      description: "VITEST FP",
      place: null,
      country: null,
      currency,
      amount,
      origin_amount: null,
      installment,
      origin_card_last4: null,
      cuota_purchase: null,
      document: { line_id: id, dedupe_key: id, section: "compact", raw_text: id, duplicate_across_statements: false, baseline_match: null },
    }) as CardCanonicalLine;
  const cuota = (cuota_amount: number): CardCanonicalLine["installment"] => ({
    number: 1,
    count: 6,
    cuota_amount,
    total_amount: cuota_amount * 6,
    interest_rate_text: null,
    cuota_type: null,
    plan_id: null,
  });

  it.each([
    ["a dollar statement with a cuota line", "usd", [line("usd", 120, "fp-usd-1", cuota(20)), line("usd", 12.5, "fp-usd-2", null)]],
    ["a euro statement with a cuota line", "eur", [line("eur", 300, "fp-eur-1", cuota(50)), line("eur", 9.9, "fp-eur-2", null)]],
    ["a peso statement", "clp", [line("clp", 60_000, "fp-clp-1", cuota(10_000)), line("clp", 1_500, "fp-clp-2", null)]],
  ])("reads %s back into the import's hash", (_label, currency, lines) => {
    const statement = canonical(currency, lines);
    const rows = statement.lines.map((l) => storedLineColumns(statement, l));
    expect(storedStatementFingerprintOfRows(storedStatementColumns(statement), rows)).toBe(cardStatementFingerprint(statement));
  });
});

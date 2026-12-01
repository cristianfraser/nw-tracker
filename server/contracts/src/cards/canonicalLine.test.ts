import { describe, expect, it } from "vitest";
import { readCaseFile } from "../formats/caseFile.js";
import {
  cardStatementLayout,
  documentLayoutFamily,
  fingerprintCardLineDate,
  STORED_CARD_LINE_DATE_PATTERN,
  statementLayoutFamily,
  storedCardLineDate,
  unpaddedCardLineDate,
} from "./canonicalLine.js";
import { canonicalLineFromParsedRow, canonicalStatementsFromParsedRecords } from "./parsedStatementRows.js";

type Cases = {
  parsed_rows: { name: string; statement_currency: "clp" | "usd"; row: Record<string, string>; line: Record<string, unknown> }[];
};
const cases = readCaseFile<Cases>("cardCanonicalLineCases.json");

describe("canonical card line: the parser's rows", () => {
  for (const c of cases.parsed_rows) {
    it(c.name, () => {
      expect(canonicalLineFromParsedRow(c.row, c.statement_currency)).toMatchObject(c.line);
    });
  }

  it("groups rows into statements in first-seen order, header from the rows", () => {
    const row = (over: Record<string, string>) => ({
      card_group: "A",
      source_pdf: "a.pdf",
      statement_date: "20/08/2026",
      period_from: "20/07/2026",
      period_to: "20/08/2026",
      transaction_date: "05/08/2026",
      merchant: "X",
      amount_clp: "1",
      installment_flag: "false",
      statement_monto_facturado: "1.234",
      statement_next_period_to: "1/9/2026",
      parser_layout: "wide_master_simple",
      ...over,
    });
    const [a, b] = canonicalStatementsFromParsedRecords([row({}), row({ source_pdf: "b.pdf" }), row({ merchant: "Y" })]);
    expect(a!.document).toBe("a.pdf");
    expect(a!.lines.map((l) => l.merchant)).toEqual(["X", "Y"]);
    expect(b!.document).toBe("b.pdf");
    // One number style: Chilean («1.234» is a thousand two hundred thirty-four).
    expect(a!.header.monto_facturado).toBe(1234);
    expect(a!.header.next_period_to).toBe("01/09/2026");
  });

  it("refuses rows of one statement that disagree on its fields, and a line with both amounts", () => {
    const base = { card_group: "A", source_pdf: "a.pdf", statement_date: "20/08/2026", merchant: "X", amount_clp: "1" };
    expect(() => canonicalStatementsFromParsedRecords([base, { ...base, period_to: "21/08/2026" }])).toThrow(/disagree/);
    expect(() => canonicalStatementsFromParsedRecords([{ ...base, amount_usd: "1,00" }])).toThrow(/exactly one/);
    expect(() => canonicalStatementsFromParsedRecords([{ ...base, orig_currency: "usd" }])).toThrow(/labeled on import/);
  });

  it("stores a day padded dd/mm/yyyy whatever was printed, and refuses a printed day it cannot read", () => {
    expect(storedCardLineDate("05/08/26", "2026-08-05")).toBe("05/08/2026");
    expect(storedCardLineDate("5/8/2026", "2026-08-05")).toBe("05/08/2026");
    expect(storedCardLineDate(null, "2026-08-05")).toBe("05/08/2026");
    expect(storedCardLineDate(null, null)).toBeNull();
    expect(() => storedCardLineDate("13/05/2511001SANTIAG", null)).toThrow(/not a date/);
    expect(STORED_CARD_LINE_DATE_PATTERN.test(storedCardLineDate(null, "2026-12-31")!)).toBe(true);
  });

  it("fingerprints a day as the document printed it, else unpadded (the shape lines had before migration 370)", () => {
    expect(fingerprintCardLineDate("05/08/26", "2026-08-05")).toBe("05/08/26");
    expect(fingerprintCardLineDate(null, "2026-08-05")).toBe("5/8/2026");
    expect(unpaddedCardLineDate("2026-12-31")).toBe("31/12/2026");
    expect(cardStatementLayout("wide_master_simple")).toBe("wide");
  });

  it("files every statement layout under its document family, and refuses a layout it does not know", () => {
    expect(statementLayoutFamily("compact")).toBe("national");
    expect(statementLayoutFamily("wide")).toBe("national");
    expect(statementLayoutFamily("international_usd")).toBe("international");
    expect(statementLayoutFamily(cardStatementLayout("ocr_compact"))).toBe("national");
    expect(() => statementLayoutFamily("compact_de_simple")).toThrow(/no document family/);
  });
});

type FamilyCase = { name: string; layouts: string[]; family: "national" | "international" | null };

/** The same table is asserted by `ingest/python/cc_statement_reconcile_test.py` (`rows_layout_family`). */
describe("a document's layout family, from its rows (shared case table)", () => {
  it.each(readCaseFile<FamilyCase[]>("ccDocumentLayoutFamilyCases.json"))("$name", (c) => {
    if (c.family == null) expect(() => documentLayoutFamily(c.layouts)).toThrow();
    else expect(documentLayoutFamily(c.layouts)).toBe(c.family);
  });

  it("refuses at import a statement whose rows name two families", () => {
    const row = (layout: string, i: number): Record<string, string> => ({
      card_group: "santander",
      source_pdf: "vitest-family.pdf",
      statement_date: "22/07/2036",
      transaction_date: "05/07/2036",
      merchant: `TIENDA ${i}`,
      amount_clp: "1000",
      installment_flag: "false",
      currency: "clp",
      parser_layout: layout,
    });
    expect(() => canonicalStatementsFromParsedRecords([row("wide_master_simple", 0), row("international_usd", 1)])).toThrow(
      /vitest-family\.pdf.*2 document families/
    );
  });
});

import { parsedStatements } from "./test/parsedStatementRecords.js";
import { describe, expect, it } from "vitest";
import { CARD_PARSED_STATEMENT_COLUMNS } from "nw-tracker-contracts";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { db } from "./db.js";

function record(over: Record<string, string>): Record<string, string> {
  return { ...Object.fromEntries(CARD_PARSED_STATEMENT_COLUMNS.map((c) => [c, ""])), ...over };
}

describe("applyCanonicalCardStatements", () => {
  // An unrestricted import gives a new plastic an account of its own (`cards/newPlastics.ts`); a restricted one does not.
  it("a restricted run creates no card and writes nothing when a line names a card no account takes", () => {
    const counts = () => db.prepare(`SELECT (SELECT COUNT(*) FROM cc_statements) AS statements, (SELECT COUNT(*) FROM accounts) AS accounts`).get();
    const before = counts();
    const details = applyCanonicalCardStatements(
      parsedStatements([record({ card_last4: "9876", source_pdf: "vitest unknown card 9876.pdf", statement_date: "20/09/2030", merchant: "X", amount_clp: "1000", parser_layout: "wide_master_simple" })]),
      { dryRun: false, issuer: "santander" }
    );
    expect(details.applied).toBe(false);
    expect(details.problems[0]).toMatch(/no card account takes any line.*\(unknown: 9876\)/);
    expect(counts()).toEqual(before);
  });
});

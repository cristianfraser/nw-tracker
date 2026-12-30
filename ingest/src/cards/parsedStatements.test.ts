import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CARD_PARSED_STATEMENT_COLUMNS } from "nw-tracker-contracts";
import { canonicalStatementsPayload, checkedParsedRows, heldStatementNotices, readParsedStatementsCsv, splitCardNotices, unverifiedStatementNotices } from "./parsedStatements.js";

function csvFile(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-parsed-statements-"));
  const file = path.join(dir, "parsed.csv");
  fs.writeFileSync(file, text);
  return file;
}

const header = CARD_PARSED_STATEMENT_COLUMNS.join(",");
const line = (merchant: string) => CARD_PARSED_STATEMENT_COLUMNS.map((c) => (c === "merchant" ? merchant : c === "card_last4" ? "0001" : "")).join(",");

describe("readParsedStatementsCsv", () => {
  it("reads quoted fields, CRLF, a BOM header and drops blank rows, as the server's reader did", () => {
    const file = csvFile(`﻿${header}\r\n${line('"TIENDA, ""UNO"""')}\r\n\r\n${line("DOS")}\n`);
    const csv = readParsedStatementsCsv(file)!;
    expect(csv.columns).toEqual([...CARD_PARSED_STATEMENT_COLUMNS]);
    const merchant = csv.columns.indexOf("merchant");
    expect(csv.rows.map((r) => r[merchant])).toEqual(['TIENDA, "UNO"', "DOS"]);
    expect(checkedParsedRows(csv).rows).toHaveLength(2);
  });

  it("pads a short row and refuses a file whose columns are not the parser's", () => {
    const short = csvFile(`${header}\n0001,x\n`);
    expect(readParsedStatementsCsv(short)!.rows[0]).toHaveLength(CARD_PARSED_STATEMENT_COLUMNS.length);
    const missing = csvFile(`${CARD_PARSED_STATEMENT_COLUMNS.slice(1).join(",")}\n${line("X").split(",").slice(1).join(",")}\n`);
    expect(() => checkedParsedRows(readParsedStatementsCsv(missing)!)).toThrow(/missing: card_group/);
  });

  it("is null for a missing or empty file", () => {
    expect(readParsedStatementsCsv(path.join(os.tmpdir(), "no-such-parsed.csv"))).toBeNull();
    expect(readParsedStatementsCsv(csvFile(`${header}\n`))).toBeNull();
  });
});

describe("canonicalStatementsPayload", () => {
  it("sends the parser's rows as canonical statements", () => {
    const row = (merchant: string, amount: string) =>
      CARD_PARSED_STATEMENT_COLUMNS.map((c) =>
        ({ merchant, amount_clp: amount, card_last4: "0001", card_group: "A", source_pdf: "a.pdf", statement_date: "20/08/2026", installment_flag: "false", parser_layout: "compact" })[c as string] ?? ""
      ).join(",");
    const csv = readParsedStatementsCsv(csvFile(`${header}\n${row("UNO", "1.234")}\n${row("PAGO", "-500")}\n`))!;
    const payload = canonicalStatementsPayload(csv);
    expect(payload.format).toBe("canonical");
    expect(payload.statements).toHaveLength(1);
    expect(payload.statements[0]!.lines.map((l) => [l.kind, l.amount])).toEqual([
      ["card_purchase", 1234],
      ["card_payment", -500],
    ]);
  });
});

describe("unverifiedStatementNotices", () => {
  it("keys each standing unverified statement by its card, currency and billing month", () => {
    const account = {
      account_id: 7,
      label: "Vitest card",
      statements_unchanged: 2,
      statements_imported: 0,
      lines_inserted: 0,
      lines_restated: 0,
      lines_skipped_duplicate: 0,
      lines_skipped_installment_overlap: 0,
      purchase_upserts: 0,
      payment_upserts: 0,
      removed_without_pair: [],
      unverified_lines: [],
    };
    const standing = [
      { statement: "a.pdf", card_last4: "0001", currency: "usd", billing_month: "2036-03", reason: "the reading found no printed total" },
      { statement: "b.pdf", card_last4: null, currency: "clp", billing_month: "2036-04", reason: "the reading found no printed total" },
    ];
    const notices = unverifiedStatementNotices({ applied: true, report: [], problems: [], accounts: [{ ...account, unverified_standing: standing }, account] });
    expect(notices.map((n) => n.subject)).toEqual(["0001-usd-203603", "account7-clp-203604"]);
    expect(notices[0]!.text).toBe("Vitest card: a.pdf (USD 2036-03) is not verified — the reading found no printed total");
    // Closed by hand, it stays closed until what the check found changes, or another statement of its month joins it.
    expect(notices[0]!.facts).toEqual(["a.pdf: the reading found no printed total"]);
    const twice = [standing[0]!, { ...standing[0]!, statement: "c.pdf", reason: "it differs" }];
    expect(unverifiedStatementNotices({ applied: true, report: [], problems: [], accounts: [{ ...account, unverified_standing: twice }] })).toEqual([
      {
        subject: "0001-usd-203603",
        text: "Vitest card: a.pdf (USD 2036-03) is not verified — the reading found no printed total\nVitest card: c.pdf (USD 2036-03) is not verified — it differs",
        facts: ["a.pdf: the reading found no printed total", "c.pdf: it differs"],
      },
    ]);
  });
});

describe("heldStatementNotices", () => {
  it("keys each statement left out, and says nothing yet of one whose other half is not late", () => {
    const held = { document: "a.pdf", card_last4: "0001", currency: "usd", close: "2036-03-22", why: "waits" as const, notify: false, reason: "its peso statement" };
    const details = { applied: true, report: [], problems: [], accounts: [], held: [held, { ...held, close: "2036-02-22", notify: true }] };
    expect(heldStatementNotices(details)).toEqual([{ subject: "0001-usd-20360222", text: "a.pdf (USD 2036-02) is not imported — its peso statement" }]);
    expect(heldStatementNotices({ ...details, held: undefined })).toEqual([]);
  });
});

describe("splitCardNotices", () => {
  it("keys a pair of accounts by both plastics, with a fact that changes only when a doubt becomes a proof", () => {
    const pair = { older_account_id: 1, newer_account_id: 2, older_last4: "0001", newer_last4: "0002", proven: false, debt_unknown: true };
    const said = (p: Partial<typeof pair>) => splitCardNotices({ applied: true, report: [], problems: [], accounts: [], split_cards: [{ ...pair, ...p }] })[0]!;
    expect(said({}).subject).toBe("0001-0002");
    expect(said({ debt_unknown: false }).facts).toEqual(said({}).facts);
    expect(said({ proven: true }).facts).not.toEqual(said({}).facts);
    expect(said({ proven: true }).text).toMatch(/one card by their statements.*counts in no total/);
    expect(said({ proven: true, debt_unknown: false }).text).not.toMatch(/total/);
  });
});

import fs from "node:fs";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cardIssuerStatementSchema } from "nw-tracker-contracts";
import { applyBankProductSummary } from "../bankProductSummaryApply.js";
import { applyCardStatement } from "../cardStatementApply.js";
import { db } from "../db.js";
import { rolledBack } from "../ingestReceiver.js";
import { applyListing, balanceRow, listing, listingCard, listingLine } from "../test/cardListingPayloads.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { cardAccountForIssuerNumber } from "./documentAccount.js";

const CONTRACT = "800000006611";
const OTHER_CONTRACT = "800000006622";
const LAST4 = "6611";
const OTHER_LAST4 = "6622";
const UNKNOWN_LAST4 = "6699";
const OBSERVED_AT = "2026-10-02T01:00:00.000Z";

const contract = (number: string) => ({ issuer: "santander", number });
const observed = (...rows: ReturnType<typeof balanceRow>[]) => ({ status: "observed" as const, observed_at: OBSERVED_AT, rows });
const statement = (titular_last4: string | null) =>
  cardIssuerStatementSchema.parse({
    format: "issuer_statement",
    account: contract(CONTRACT),
    statement_number: "023",
    close: "2026-09-24",
    pay_by: null,
    next_close: null,
    titular_last4,
    statements: [{ currency: "clp", document: "vitest-contract.json", billed_total: null, payments_total: null, lines: [] }],
  });

describe("card contracts learned from the bank", () => {
  let accountId = 0;
  let otherId = 0;
  beforeAll(() => {
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: "vitest-contract-a" });
    otherId = createTempCardMaster({ issuer: "santander", last4: OTHER_LAST4, key: "vitest-contract-b" });
  });
  afterAll(() => {
    deleteTempCardMaster(accountId);
    deleteTempCardMaster(otherId);
  });

  it("a listing whose balances state contract and plastic files its cards with nothing declared", () => {
    rolledBack(() => {
      applyListing(
        listing([listingCard(CONTRACT, [listingLine("2026-10-01", "VITEST CONTRACT SHOP", 1_000)])], observed(balanceRow(CONTRACT, LAST4, "clp", 100_000, 1_000))),
        "card-movements-vitest-contract.json"
      );
      expect(cardAccountForIssuerNumber(contract(CONTRACT))).toBe(accountId);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`).get(accountId)).toEqual({ n: 1 });
    });
    expect(() => cardAccountForIssuerNumber(contract(CONTRACT))).toThrow(/on no card yet/);
    expect(() => cardAccountForIssuerNumber(contract(CONTRACT))).toThrow(expect.objectContaining({ code: "undeclared_account" }));
  });

  it("the product summary teaches the contract too", () => {
    rolledBack(() => {
      applyBankProductSummary(
        { issuer: "santander", observed_at: OBSERVED_AT, cards: observed(balanceRow(OTHER_CONTRACT, OTHER_LAST4, "clp", 100_000, 0)), accounts: [] },
        "vitest-contract-summary"
      );
      expect(cardAccountForIssuerNumber(contract(OTHER_CONTRACT))).toBe(otherId);
    });
  });

  it("a statement's header teaches it, and a header without a plastic does not", () => {
    // The card has no earlier statement to continue, so the statement itself is refused — after its contract resolved.
    expect(() => rolledBack(() => applyCardStatement(statement(LAST4)))).not.toThrow(/on no card yet/);
    expect(() => rolledBack(() => applyCardStatement(statement(null)))).toThrow(/on no card yet/);
  });

  it("refuses a plastic no card carries, and a plastic of another card than the contract's", () => {
    const apply = (last4: string) =>
      applyListing(listing([], observed(balanceRow(CONTRACT, last4, "clp", 100_000, 0))), "card-movements-vitest-contract-bad.json");
    expect(() => rolledBack(() => apply(UNKNOWN_LAST4))).toThrow(/No credit-card master account carries the plastic ·6699/);
    expect(() => rolledBack(() => apply(UNKNOWN_LAST4))).toThrow(expect.objectContaining({ code: "undeclared_account" }));
    expect(() =>
      rolledBack(() => {
        apply(LAST4);
        apply(OTHER_LAST4);
      })
    ).toThrow(/routes to card master \d+ but plastic ·6622 to \d+/);
  });
});

it("migration 497 starts with the contracts of the credit lines already recorded", () => {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE cc_bank_cupo_captures (id INTEGER PRIMARY KEY, issuer TEXT);
    CREATE TABLE cc_bank_cupo_snapshots (id INTEGER PRIMARY KEY, capture_id INTEGER, account_id INTEGER, currency TEXT, bank_account TEXT, plastic_last4 TEXT);
    INSERT INTO accounts VALUES (1), (2);
    INSERT INTO cc_bank_cupo_captures VALUES (1, 'santander'), (2, 'santander'), (3, 'bci');
    INSERT INTO cc_bank_cupo_snapshots VALUES
      (1, 1, 1, 'clp', '${CONTRACT}', '6600'), (2, 1, 1, 'usd', '${CONTRACT}', '6600'),
      (3, 2, 1, 'clp', '${CONTRACT}', '${LAST4}'), (4, 3, 2, 'clp', '7711', '7711');
  `);
  dbi.exec(fs.readFileSync(new URL("../../migrations/497_card_contracts.sql", import.meta.url), "utf8"));
  expect(dbi.prepare(`SELECT issuer, contract_number, account_id, card_last4 FROM card_contracts`).all()).toEqual([
    { issuer: "santander", contract_number: CONTRACT, account_id: 1, card_last4: LAST4 },
  ]);
});

import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { keepClearedCategoriesAPersons } from "./migrationHooks/flowCategorySetBy592.js";

describe("who filed a category", () => {
  it("migration 592 takes as the app's own only what it files by itself, with no other sign of a person", () => {
    const dbi = new Database(":memory:");
    dbi.exec(`
      CREATE TABLE cc_expense_categories (id INTEGER PRIMARY KEY, slug TEXT);
      INSERT INTO cc_expense_categories VALUES (1, 'checking_internal_transfer'), (2, 'deposits'), (3, 'groceries');
      CREATE TABLE flow_categories (flow_id INTEGER, category_id INTEGER);
      CREATE TABLE flow_notes (flow_id INTEGER, notes TEXT);
      CREATE TABLE flow_big_groups (flow_id INTEGER);
      CREATE TABLE flow_parts (flow_id INTEGER, kind TEXT);
      CREATE TABLE flow_links (flow_id INTEGER, kind TEXT, link_source TEXT);
      CREATE TABLE flow_cash_withdrawals (flow_id INTEGER);
      INSERT INTO flow_cash_withdrawals VALUES (11);
      CREATE TABLE flow_evidence (flow_id INTEGER, source_table TEXT, stated_description TEXT);
      INSERT INTO flow_categories VALUES (1, NULL), (2, NULL), (3, 1), (4, 1), (5, 2), (6, 2), (7, 3), (8, 1), (9, 1), (10, 1), (11, 1);
      INSERT INTO flow_evidence VALUES (1, 'movements', 'Transf. Internet a otro Bancos'), (2, 'movements', 'Compra Nacional');
      INSERT INTO flow_notes VALUES (4, 'vitest'), (3, '');
      INSERT INTO flow_links VALUES (5, 'funded_deposit', 'auto'), (9, 'funded_deposit', 'manual');
      INSERT INTO flow_parts VALUES (8, 'spending'), (10, 'bank_fee');
    `);
    dbi.exec(readFileSync(new URL("../migrations/592_flow_category_set_by.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, ""));
    expect(dbi.prepare(`SELECT flow_id FROM flow_categories WHERE set_by = 'automatic' ORDER BY flow_id`).pluck().all()).toEqual([1, 3, 5, 10]);
  });

  it("migration 592 takes an empty category as a person's unless the app must have written it", () => {
    const dbi = new Database(":memory:");
    dbi.exec(`
      CREATE TABLE cc_expense_generic_unique_merchants (merchant_key TEXT);
      INSERT INTO cc_expense_generic_unique_merchants VALUES ('GIRO VITEST');
      CREATE TABLE flow_categories (flow_id INTEGER, portion TEXT, piece_seq INTEGER, category_id INTEGER, set_by TEXT);
      CREATE TABLE flow_evidence (flow_id INTEGER, source_table TEXT, stated_description TEXT);
      INSERT INTO flow_categories VALUES (1, 'gastos', -1, NULL, 'automatic'), (2, 'gastos', -1, NULL, 'automatic'),
        (3, 'gastos', -1, NULL, 'automatic'), (3, 'deposit', -1, NULL, 'automatic'),
        (4, 'gastos', -1, 7, 'person'), (4, 'deposit', -1, NULL, 'automatic'), (5, 'gastos', -1, NULL, 'automatic'), (6, 'gastos', -1, 7, 'automatic');
      INSERT INTO flow_evidence VALUES (1, 'movements', 'Transf. Internet a otro Bancos'), (2, 'movements', 'Transf a Vitest Persona'),
        (3, 'movements', 'Transferencia'), (4, 'movements', 'Transferencia a terceros'), (5, 'movements', 'Giro Vitest'), (6, 'movements', 'Compra');
    `);
    keepClearedCategoriesAPersons(dbi);
    // 2 names somebody, 3 is empty on both halves: a person cleared them.
    expect(dbi.prepare(`SELECT DISTINCT flow_id FROM flow_categories WHERE set_by = 'person' ORDER BY flow_id`).pluck().all()).toEqual([2, 3, 4]);
    expect(dbi.prepare(`SELECT set_by FROM flow_categories WHERE flow_id = 4 AND portion = 'deposit'`).pluck().get()).toBe("automatic");
  });

  it("migration 596 drops the deposits the app filed by reading, whatever the bank printed, and makes none a person's", () => {
    const dbi = new Database(":memory:");
    dbi.exec(`
      CREATE TABLE cc_expense_categories (id INTEGER PRIMARY KEY, slug TEXT);
      INSERT INTO cc_expense_categories VALUES (1, 'checking_internal_transfer'), (2, 'deposits');
      CREATE TABLE flow_categories (flow_id INTEGER, category_id INTEGER, set_by TEXT);
      CREATE TABLE flow_links (flow_id INTEGER, kind TEXT, depto_cuota INTEGER);
      CREATE TABLE movements (id INTEGER, flow_id INTEGER, account_id INTEGER, amount_minor INTEGER);
      INSERT INTO flow_categories VALUES (1, 2, 'automatic'), (2, 2, 'automatic'), (3, 2, 'automatic'), (4, 2, 'person'), (5, 2, 'automatic'), (6, NULL, 'automatic'), (7, 1, 'automatic');
      INSERT INTO movements SELECT flow_id, flow_id, 1, -100 FROM flow_categories;
      INSERT INTO flow_links VALUES (5, 'funded_deposit', 3), (1, 'funded_deposit', NULL);
    `);
    dbi.exec(readFileSync(new URL("../migrations/596_deposit_categories_filed_by_reading.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, ""));
    expect(dbi.prepare(`SELECT flow_id, set_by FROM flow_categories ORDER BY flow_id`).raw().all()).toEqual([[4, "person"], [5, "automatic"], [6, "automatic"], [7, "automatic"]]);
  });

  it("the app never writes over a person's category, and a person's takes the place of the app's", () =>
    rolledBack(() => {
      const account = checkingAccountId();
      const [mine, other] = db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id LIMIT 2`).pluck().all() as [number, number];
      const key = checkingGastosMovementPurchaseKey(insertMovement({ accountId: account, amount: -4321, currency: "clp", occurredOn: "2097-05-05", note: "vitest set by", evidence: APP_EVIDENCE }), "gastos");
      expect(putFlowCategory(account, key, other, "replace", "automatic")).toBe(true);
      expect(putFlowCategory(account, key, mine, "replace", "person")).toBe(true);
      for (const mode of ["replace", "keep", "coalesce"] as const) expect(putFlowCategory(account, key, other, mode, "automatic")).toBe(false);
      expect(getFlowCategory(account, key)).toEqual({ category_id: mine, set_by: "person" });
    }));
});

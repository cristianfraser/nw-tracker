import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { accountsWithoutReader, sourcesOnFile, sourceSwitchesOnFile } from "./documentReplaySources.js";

it("names the sources a database holds something of, by what its accounts are found by", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE asset_groups (id INTEGER, slug TEXT);
    CREATE TABLE accounts (id INTEGER, asset_group_id INTEGER, import_key TEXT);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT);
    CREATE TABLE bank_account_numbers (issuer TEXT);
    CREATE TABLE payroll_work_earnings (id INTEGER);
  `);
  expect(sourcesOnFile(db)).toEqual([]);
  db.exec(`
    INSERT INTO asset_groups VALUES (1, 'retirement_afp_afc__afc'), (2, 'retirement_afp_afc__afp');
    INSERT INTO accounts VALUES (1, 1, 'vitest'), (2, 2, 'import:afp|afp=modelo|fund=A'), (3, NULL, 'credit_card_master|santander|0001');
    INSERT INTO payroll_work_earnings VALUES (1);
    INSERT INTO account_roles VALUES (4, 'broker_cash', 'racional|usd'), (5, 'lender_pattern', 'VITEST METLIFE HIPOTE');
  `);
  expect(sourcesOnFile(db).sort()).toEqual(["afc", "buk", "metlife", "racional", "santander"]);
  db.close();
});

it("tells a switch that is off from one never stated", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE source_switches (source TEXT, enabled INTEGER); INSERT INTO source_switches VALUES ('mail', 1), ('lider', 0)");
  expect(sourceSwitchesOnFile(db)).toEqual({ mail: true, lider: false });
  db.close();
});

it("counts by kind the accounts no document makes: entered by hand, or of a bank or a card issuer nothing reads", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE asset_groups (id INTEGER, slug TEXT, parent_id INTEGER);
    CREATE TABLE accounts (id INTEGER, asset_group_id INTEGER, import_key TEXT);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT);
    CREATE TABLE bank_account_numbers (account_id INTEGER, issuer TEXT);
    INSERT INTO asset_groups VALUES (1, 'cash_eqs', NULL), (2, 'cash_eqs__cash_savings', 1), (3, 'cash_eqs__checking_accounts', 1), (4, 'cash_eqs__cuenta_corriente', 3),
      (5, 'credit_cards__credit_card', NULL), (6, 'real_estate__property', NULL), (7, 'liabilities__mortgage', NULL), (8, 'cash_eqs__dap', 2), (9, 'cash_eqs__cash_savings__vitest', 2);
    INSERT INTO accounts VALUES
      (1, 2, 'vitest|savings'), (2, 9, 'vitest|broker cash'), (3, 3, 'vitest|foreign'), (4, 4, 'vitest|checking'), (5, 3, 'vitest|other bank'), (6, 9, 'vitest|wallet'),
      (10, 5, 'credit_card_master|santander|0001'), (11, 5, 'credit_card_master|vitest|0002'), (20, 6, 'vitest|flat'), (21, 7, 'vitest|loan'), (22, 8, 'vitest|deposits');
    INSERT INTO account_roles VALUES (2, 'broker_cash', 'vitest|usd'), (20, 'property', ''), (21, 'loan_of', '20'), (21, 'lender_pattern', 'VITEST');
    INSERT INTO bank_account_numbers VALUES (3, 'santander'), (4, 'santander'), (5, 'vitest');
  `);
  expect(accountsWithoutReader(db)).toEqual({
    entered_by_hand: { liabilities__mortgage: 1, real_estate__property: 1 },
    no_reader: { cash_eqs__cash_savings: 2, cash_eqs__checking_accounts: 1, credit_cards__credit_card: 1 },
  });
  db.close();
});

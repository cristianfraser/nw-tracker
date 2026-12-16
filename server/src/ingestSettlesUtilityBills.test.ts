import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UtilityBill } from "nw-tracker-contracts";
import { db } from "./db.js";
import { settlingUtilityBills, type IngestHandler, type IngestHandlerMap } from "./ingestHandlers.js";
import type { IngestApplyContext } from "./ingestReceiver.js";
import { getVitestSantanderCcMasterAccountId, wipeVitestCcFixtureData } from "./test/vitestDbSeed.js";
import { storeUtilityBills } from "./utilityBillsApply.js";

const PLACE_SLUG = "vitest_ingest_settle_place";
const PATTERN = "COMUNIDAD EDIFICIO VITEST SETTLE";
const PROVIDER = "vitest_settle_comunidad";
const SOURCE = "vitest-ingest-settle.pdf";

let placeId = 0;

function hoaBill(): UtilityBill {
  return {
    provider: PROVIDER,
    service: "hoa",
    service_account: "1203",
    bill_number: `1203-2037-${Math.floor(Math.random() * 1e6)}`,
    issued_on: "2037-03-08",
    amount: 71234,
    due_on: "2037-03-13",
    period_from: "2037-02-01",
    period_to: "2037-02-28",
    next_period: null,
    kwh: null,
    m3: null,
    estimated_reading: null,
    message_id: `<${randomUUID()}@example.test>`,
  };
}

/** The transfer that pays the statement, as a one-shot line on the fixture card. */
function writePayingLine(): void {
  const accountId = getVitestSantanderCcMasterAccountId()!;
  const statementId = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency)
         VALUES (?, 'santander', ?, '31/03/2037', '01/03/2037', '31/03/2037', '0000', 'compact', 'clp')`
      )
      .run(accountId, SOURCE).lastInsertRowid
  );
  const rowId = `vitest-settle-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  db.prepare(
    `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, installment_flag, parser_row_id, dedupe_key)
     VALUES (?, '20/03/2037', ?, 71234, 0, ?, ?)`
  ).run(statementId, `Transf a ${PATTERN}`, rowId, `vitest-settle-dedupe-${rowId}`);
}

/** A handler map holding one kind, wrapped as the real one is. */
function wrapped(apply: () => void) {
  const handler: IngestHandler<unknown> = { apply: () => (apply(), { details: { wrote: true } }) };
  const map = settlingUtilityBills({ "bank_account.movements": handler } as unknown as IngestHandlerMap);
  return (map as unknown as Record<string, IngestHandler<unknown>>)["bank_account.movements"]!.apply;
}

const ctx = {} as IngestApplyContext<unknown>;
const settledAt = (b: UtilityBill) =>
  (db.prepare(`SELECT settled_at FROM utility_bills WHERE provider = ? AND bill_number = ?`).get(PROVIDER, b.bill_number) as { settled_at: string | null })
    .settled_at;

beforeAll(() => {
  if (getVitestSantanderCcMasterAccountId() == null) throw new Error("vitest CC fixture master missing");
  db.prepare(`INSERT OR IGNORE INTO expense_groups (slug, label, sort_order) VALUES ('real_estate', 'Inmuebles', 0)`).run();
  const group = db.prepare(`SELECT id FROM expense_groups WHERE slug = 'real_estate'`).get() as { id: number };
  db.prepare(`INSERT OR IGNORE INTO expense_accounts (group_id, slug, label, sort_order) VALUES (?, ?, ?, 999)`).run(group.id, PLACE_SLUG, PLACE_SLUG);
  placeId = (db.prepare(`SELECT id FROM expense_accounts WHERE group_id = ? AND slug = ?`).get(group.id, PLACE_SLUG) as { id: number }).id;
  db.prepare(`UPDATE expense_accounts SET comunidad_merchant_patterns = ? WHERE id = ?`).run(PATTERN, placeId);
  db.prepare(`INSERT OR REPLACE INTO utility_service_accounts (provider, service_account, expense_account_id) VALUES (?, '1203', ?)`).run(PROVIDER, placeId);
});

afterAll(() => {
  db.prepare(`DELETE FROM utility_bills WHERE provider = ?`).run(PROVIDER);
  db.prepare(`DELETE FROM utility_service_accounts WHERE expense_account_id = ?`).run(placeId);
  db.prepare(`DELETE FROM expense_entries WHERE expense_account_id = ?`).run(placeId);
  db.prepare(`DELETE FROM expense_accounts WHERE id = ?`).run(placeId);
  wipeVitestCcFixtureData();
});

describe("an ingest document that writes a charge settles the bills it pays", () => {
  it("leaves the bills alone when the document wrote no charge, and settles one in the same apply when it did", () => {
    const b = hoaBill();
    storeUtilityBills([b]);

    const quiet = wrapped(() => {})(ctx);
    expect(quiet.details).toEqual({ wrote: true });
    expect(settledAt(b)).toBeNull();

    const paying = wrapped(writePayingLine)(ctx);
    expect(settledAt(b)).not.toBeNull();
    expect(paying.details).toMatchObject({
      wrote: true,
      utility_bills_settled: [{ provider: PROVIDER, bill_number: b.bill_number, outcome: "created", place: PLACE_SLUG, bill_month: "2037-02" }],
    });
  });
});

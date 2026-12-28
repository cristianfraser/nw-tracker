import { expect, it } from "vitest";
import { AFC_CIC_SERIES_KEY } from "../afcCicSeries.js";
import { db } from "../db.js";
import { rolledBack } from "../ingestReceiver.js";
import { insertMovement } from "../movementWrites.js";
import { runUnemploymentFundTrueUps601 } from "./unemploymentFundTrueUps601.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

it("migration 601 records the true-ups and the contributions the notes on file name, once", () => {
  rolledBack(() => {
    const group = db.prepare(`SELECT asset_group_id FROM accounts WHERE asset_group_id IS NOT NULL LIMIT 1`).pluck().get();
    const account = Number(db.prepare(`INSERT INTO accounts (name, asset_group_id, fund_series_key) VALUES ('vitest 601', ?, ?)`).run(group, AFC_CIC_SERIES_KEY).lastInsertRowid);
    const row = (note: string) => insertMovement({ accountId: account, amount: 10, currency: "clp", occurredOn: "1809-02-10", note, evidence: APP_EVIDENCE });
    const paid = row("AFC cotización — período 1809-01 (pago 1809-02-10) · legs 10");
    const trueUp = row("AFC ajuste cartola — saldo 1809-02-10 · saldo $10");
    const typed = row("AFC ajuste a mano");
    const triggers = () => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'unemployment_fund_statement_movements' ORDER BY rowid`).pluck().all() as string[];
    const before = triggers();
    for (const t of before) db.exec(`DROP TRIGGER ${t}`);

    runUnemploymentFundTrueUps601(db);

    const of = (table: string, column: string) => db.prepare(`SELECT movement_id AS id, ${column} AS says FROM ${table} WHERE movement_id IN (?, ?, ?)`).all(paid, trueUp, typed);
    expect(of("unemployment_fund_statement_movements", "part")).toEqual([{ id: trueUp, says: "true_up" }]);
    expect(of("pension_contribution_periods", "period_month")).toEqual([{ id: paid, says: "1809-01" }]);
    expect(triggers()).toEqual(before);
  });
});

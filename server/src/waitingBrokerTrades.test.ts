/** The trades a document replay says still wait. Invented rows, each case rolled back. */
import { expect, it } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import type { FundNameQuestionReason, FundNameTrade } from "nw-tracker-contracts/dto/brokerFundNames";
import { recordBrokerCleanRead } from "./brokerReadCoverage.js";
import { recordUnbookedCash, unbookedCashOfMails, type BrokerUnbookedCash, type UnbookedCashDocument } from "./brokerUnbookedCash.js";
import { db } from "./db.js";
import { GENERATED_EVIDENCE } from "./flows/movementEvidence.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { waitingBrokerTrades } from "./waitingBrokerTrades.js";

function waitingAfter(write: () => void) {
  return rolledBack(() => {
    db.exec("DELETE FROM broker_unbooked_cash; DELETE FROM broker_fund_name_questions; DELETE FROM broker_read_coverage");
    write();
    return waitingBrokerTrades();
  });
}

const trade = (key: string, day: string, kind: "stock_buy" | "stock_sell" | "dividend_payout" = "stock_buy", amount: number | null = 40): BrokerUnbookedCash => ({
  document_key: key,
  flow_kind: kind,
  occurred_on: day,
  currency: "usd",
  direction: kind === "stock_buy" ? "out" : "in",
  amount,
});
const unbooked = (broker: string, kind: UnbookedCashDocument, rows: BrokerUnbookedCash[]) => recordUnbookedCash(broker, kind, new Set(rows.map((r) => r.document_key)), rows);

function question(name: string, reason: FundNameQuestionReason, trades: (Pick<FundNameTrade, "day" | "kind"> & Partial<FundNameTrade>)[]): void {
  db.prepare(
    `INSERT INTO broker_fund_name_questions (broker, name_key, name, currency, reason, candidates_json, trades_json, looked_up_at, final) VALUES ('fintual', ?, ?, 'usd', ?, '[]', ?, '1812-06-01T00:00:00Z', 0)`
  ).run(name, name, reason, JSON.stringify(trades.map((t) => ({ units: null, price: null, ...t }))));
}

it("counts none when nothing waits", () => {
  expect(waitingAfter(() => {})).toEqual({});
});

it("counts each waiting trade once under its own reason and month, and names nothing", () => {
  const waiting = waitingAfter(() => {
    question("zzfake one", "lookup_failed", [{ day: "1812-03-02", kind: "buy" }, { day: "1812-05-02", kind: "sell" }]);
    question("zzfake two", "several_listings", [{ day: "1812-03-02", kind: "sell" }]);
    unbooked("fintual", "mail", [
      trade("m1", "1812-03-02"),
      trade("m2", "1812-05-02", "stock_sell"),
      trade("m3", "1812-03-02", "stock_sell"),
      // Refused though its name has a ticker: no question holds it.
      trade("m4", "1812-05-02"),
      // Cash, and no trade.
      trade("m5", "1812-05-02", "dividend_payout"),
    ]);
  });
  expect(waiting).toEqual({
    "fund_name:lookup_failed": { "1812-03": 1, "1812-05": 1 },
    "fund_name:several_listings": { "1812-03": 1 },
    mail_not_placed: { "1812-05": 1 },
  });
  expect(JSON.stringify(waiting)).not.toMatch(/zzfake|40/);
});

it("does not count a trade a question lists and the ledger already holds", () => {
  const waiting = waitingAfter(() => {
    question("zzfake one", "booked_on_other", [{ day: "1812-03-02", kind: "buy" }, { day: "1812-04-02", kind: "buy" }]);
    unbooked("fintual", "mail", [trade("m1", "1812-04-02")]);
  });
  expect(waiting).toEqual({ "fund_name:booked_on_other": { "1812-04": 1 } });
});

it("gives a trade no reason of a name whose figures are of another trade", () => {
  const waiting = waitingAfter(() => {
    question("zzfake one", "lookup_failed", [{ day: "1812-03-02", kind: "buy", units: "10", price: 4 }, { day: "1812-05-02", kind: "buy", units: "10", price: 4 }]);
    unbooked("fintual", "mail", [trade("m1", "1812-03-02", "stock_buy", 70), trade("m2", "1812-05-02", "stock_buy", 40.2)]);
  });
  expect(waiting).toEqual({ mail_not_placed: { "1812-03": 1 }, "fund_name:lookup_failed": { "1812-05": 1 } });
});

it("gives two names of one day, both waiting, a reason each", () => {
  const waiting = waitingAfter(() => {
    question("zzfake one", "lookup_failed", [{ day: "1812-03-02", kind: "buy", units: "10", price: 4 }]);
    question("zzfake two", "several_listings", [{ day: "1812-03-02", kind: "buy", units: "20", price: 2 }]);
    unbooked("fintual", "mail", [trade("m1", "1812-03-02"), trade("m2", "1812-03-02")]);
  });
  expect(waiting).toEqual({ "fund_name:lookup_failed": { "1812-03": 1 }, "fund_name:several_listings": { "1812-03": 1 } });
});

it("says the reason is unclear when the names of a day and the trades that wait do not pair up", () => {
  const waiting = waitingAfter(() => {
    question("zzfake one", "lookup_failed", [{ day: "1812-03-02", kind: "buy" }, { day: "1812-05-02", kind: "buy" }]);
    question("zzfake two", "several_listings", [{ day: "1812-03-02", kind: "buy" }]);
    unbooked("fintual", "mail", [trade("m1", "1812-03-02"), trade("m2", "1812-05-02"), trade("m3", "1812-05-02")]);
  });
  expect(waiting).toEqual({ mail_reason_unclear: { "1812-03": 1, "1812-05": 2 } });
});

it("says the reason is unclear when the trade a name lists may be the one on file", () => {
  const waiting = waitingAfter(() => {
    const account = (name: string) =>
      Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) SELECT id, ?, 0, datetime('now'), ? FROM asset_groups ORDER BY id LIMIT 1`).run(name, name).lastInsertRowid);
    const [cash, position] = [account("vitest-waiting-cash"), account("vitest-waiting-position")];
    insertMovement({ fromAccountId: cash, toAccountId: position, amount: 40, currency: "usd", occurredOn: "1812-03-03", note: "vitest", unitsDelta: "10", flowKind: "stock_buy", evidence: GENERATED_EVIDENCE });
    question("zzfake one", "booked_on_other", [{ day: "1812-03-02", kind: "buy", units: "10", price: 4 }]);
    unbooked("fintual", "mail", [trade("m1", "1812-03-02")]);
  });
  expect(waiting).toEqual({ mail_reason_unclear: { "1812-03": 1 } });
});

it("counts a trade that waits in a mail and in the broker's list once", () => {
  const waiting = waitingAfter(() => {
    unbooked("racional", "mail", [trade("m1", "1812-03-02", "stock_sell")]);
    unbooked("racional", "list", [trade("l1", "1812-03-01", "stock_sell"), trade("l2", "1812-03-02", "stock_sell")]);
  });
  expect(waiting).toEqual({ list_row_not_booked: { "1812-03": 2 } });
});

it("counts a trade once when its mail states no amount and the list holds it", () => {
  const waiting = waitingAfter(() => {
    unbooked("racional", "mail", [trade("m1", "1812-03-02", "stock_buy", null), trade("m2", "1812-03-02", "stock_buy", null), trade("m3", "1812-03-02", "stock_sell", null)]);
    unbooked("racional", "list", [trade("l1", "1812-03-02")]);
  });
  expect(waiting).toEqual({ list_row_not_booked: { "1812-03": 1 }, mail_without_amount: { "1812-03": 2 } });
});

it("counts a mail with no amount only until the list was read clean after it", () => {
  const waiting = waitingAfter(() => {
    unbooked("racional", "mail", [trade("m1", "1812-03-02", "stock_buy", null), trade("m2", "1812-05-02", "stock_buy", null)]);
    // Read on the second one's day: only the day is kept, so nothing says which came first.
    recordBrokerCleanRead("racional", "1812-05-02T16:00:00Z");
  });
  expect(waiting).toEqual({ mail_without_amount: { "1812-05": 1 } });
});

it("counts a portfolio's purchase as one trade, whatever funds it lists, and a plain transfer as none", () => {
  const planned = (message_id: string, kind: BrokerNotification["kind"], amount: number) => ({
    source: { message_id, kind, funded_from: "broker_balance" } as BrokerNotification,
    occurred_on: "1812-03-02",
    amount,
    currency: "clp",
    counter_amount: null,
    counter_currency: null,
    duplicate_of: null,
    requires_manual: "vitest",
  });
  const waiting = waitingAfter(() =>
    unbooked("racional", "mail", unbookedCashOfMails([planned("m1", "portfolio_buy", 700), planned("m1", "portfolio_buy", 300), planned("m2", "goal_investment", 500)]))
  );
  expect(waiting).toEqual({ portfolio_purchase: { "1812-03": 1 } });
});

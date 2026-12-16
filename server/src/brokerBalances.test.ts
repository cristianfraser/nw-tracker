import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { brokerBalancesKind } from "nw-tracker-contracts";
import { brokerAdapter } from "./brokerAdapter.js";
import {
  applyBrokerBalances,
  BROKER_BALANCE_DIFFERS_TITLE,
  brokerBalanceConditionKey,
  brokerCashLedgerBalance,
  nextMismatchStreak,
} from "./brokerBalances.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";

const REF = "vitest-broker-balances";
const READ_AT = "2097-10-31T12:00:00-03:00";

function read(cash: number) {
  return brokerBalancesKind.payload.parse({
    broker: "fintual",
    read_at: READ_AT,
    balances: [{ currency: "usd", cash, stated: { pending_asset_buys: 0 }, stated_at: null }],
  });
}

function openNotifications(key: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND kind = 'notification' AND resolved_at IS NULL`)
      .get(key) as { n: number }
  ).n;
}

describe("nextMismatchStreak", () => {
  it("counts reads in a row with the same difference, and restarts on another", () => {
    expect(nextMismatchStreak(0, { status: "mismatch", diff: 5, streak: 3 })).toBe(0);
    expect(nextMismatchStreak(5, null)).toBe(1);
    expect(nextMismatchStreak(5, { status: "mismatch", diff: 5, streak: 1 })).toBe(2);
    expect(nextMismatchStreak(5, { status: "mismatch", diff: 4, streak: 1 })).toBe(1);
    expect(nextMismatchStreak(5, { status: "ok", diff: 0, streak: 0 })).toBe(1);
  });
});

describe("applyBrokerBalances", () => {
  let accountId = 0;
  let key = "";

  beforeAll(() => {
    // A synthetic Fintual dollar cash ledger: a leaf of the dollar cash-savings bucket holding the broker's role.
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cash_savings__broker_usd__usd'`).get() as { id: number };
    accountId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
           VALUES (?, 'vitest broker balances USD', 0, datetime('now'), 'vitest:broker-balances|usd')`
        )
        .run(group.id).lastInsertRowid
    );
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(accountId);
    expect(brokerAdapter("fintual").cashAccountId("usd")).toBe(accountId);
    key = brokerBalanceConditionKey(accountId, "usd");
  });

  afterAll(() => {
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
  });

  afterEach(() => {
    db.prepare(`DELETE FROM broker_balance_reads WHERE source_ref = ?`).run(REF);
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
  });

  it("agrees with the ledger: ok, nothing raised", () => {
    const ledger = brokerCashLedgerBalance(accountId, "usd", "2097-10-31");
    const d = applyBrokerBalances(read(ledger), REF);
    expect(d.verdicts).toEqual([
      expect.objectContaining({ account_id: accountId, status: "ok", diff: 0, streak: 0, notified: false, list_compared: true, broker_cash: ledger, ledger_cash: ledger }),
    ]);
    expect(openNotifications(key)).toBe(0);
  });

  it("notifies once a difference stood for two reads, and an agreeing read resolves it", () => {
    const ledger = brokerCashLedgerBalance(accountId, "usd", "2097-10-31");
    const off = Math.round((ledger + 12.34) * 100) / 100;

    const first = applyBrokerBalances(read(off), REF).verdicts[0];
    expect(first).toMatchObject({ status: "mismatch", diff: -12.34, streak: 1, notified: false, list_compared: false });
    expect(openNotifications(key)).toBe(0);

    const second = applyBrokerBalances(read(off), REF).verdicts[0];
    expect(second).toMatchObject({ status: "mismatch", streak: 2, notified: true });
    expect(openNotifications(key)).toBe(1);
    const title = db.prepare(`SELECT title FROM app_messages WHERE condition_key = ?`).get(key) as { title: string };
    expect(title.title).toBe(BROKER_BALANCE_DIFFERS_TITLE);

    // The same difference again does not notify twice.
    expect(applyBrokerBalances(read(off), REF).verdicts[0]).toMatchObject({ streak: 3, notified: false });
    expect(openNotifications(key)).toBe(1);

    const agreed = applyBrokerBalances(read(ledger), REF).verdicts[0];
    expect(agreed).toMatchObject({ status: "ok", resolved: 1 });
    expect(openNotifications(key)).toBe(0);
  });

  it("a difference that keeps changing never notifies", () => {
    const ledger = brokerCashLedgerBalance(accountId, "usd", "2097-10-31");
    applyBrokerBalances(read(ledger + 1), REF);
    const v = applyBrokerBalances(read(ledger + 2), REF).verdicts[0];
    expect(v).toMatchObject({ status: "mismatch", streak: 1, notified: false });
    expect(openNotifications(key)).toBe(0);
  });

  it("names a requested withdrawal whose wire is not booked, in the verdict and the notification", () => {
    db.prepare(
      `INSERT INTO broker_withdrawal_requests (message_id, broker, requested_at, subject, currency, gross_amount, net_amount, destination_account, due_on)
       VALUES ('vitest-broker-balances-wd', 'fintual', '2097-10-30T10:00:00-03:00', 'vitest', 'usd', 50, 49, '000', '2097-11-05')`
    ).run();
    try {
      const ledger = brokerCashLedgerBalance(accountId, "usd", "2097-10-31");
      applyBrokerBalances(read(ledger - 50), REF);
      const v = applyBrokerBalances(read(ledger - 50), REF).verdicts[0];
      expect(v).toMatchObject({ status: "mismatch", diff: 50, notified: true });
      expect(v?.open_withdrawals).toEqual([{ requested_at: "2097-10-30T10:00:00-03:00", gross_amount: 50, due_on: "2097-11-05" }]);
      expect(v?.line).toMatch(/wire not booked yet: USD 50\.00 on 2097-10-30/);
      const body = db.prepare(`SELECT body FROM app_messages WHERE condition_key = ?`).get(key) as { body: string };
      expect(body.body).toMatch(/wire not booked yet/);
    } finally {
      db.prepare(`DELETE FROM broker_withdrawal_requests WHERE message_id = 'vitest-broker-balances-wd'`).run();
    }
  });

  it("a dry run records and raises nothing", () => {
    rolledBack(() => {
      applyBrokerBalances(read(1e6), REF);
      applyBrokerBalances(read(1e6), REF);
    });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM broker_balance_reads WHERE source_ref = ?`).get(REF)).toEqual({ n: 0 });
    expect(openNotifications(key)).toBe(0);
  });
});

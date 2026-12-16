import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { brokerHoldingsKind } from "nw-tracker-contracts";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import {
  applyBrokerHoldings,
  BROKER_HOLDING_DIFFERS_TITLE,
  brokerHoldingConditionKey,
  splitRatioHint,
  stampBrokerListCompared,
} from "./brokerHoldings.js";

const PREFIX = "vitest broker holdings";
const TICKER = "ZZHA";
const UNHELD = "ZZHB";
const READ_AT = "2097-10-31T12:00:00-03:00";

let wallet = 0;
let otherCash = 0;
let stock = 0;

function account(slug: string, name: string, ticker: string | null = null): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number };
  return Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`)
      .run(group.id, `${PREFIX} ${name}`, `vitest:broker-holdings|${name}`, ticker).lastInsertRowid
  );
}

function read(holdings: { symbol: string; shares: string }[], readAt = READ_AT) {
  const payload = brokerHoldingsKind.payload.parse({ broker: "fintual", read_at: readAt, holdings });
  return applyBrokerHoldings(payload, "vitest-broker-holdings");
}

const mine = (d: ReturnType<typeof read>) => d.verdicts.filter((v) => v.symbol === TICKER || v.symbol === UNHELD);

function openMessages(symbol: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`)
      .get(brokerHoldingConditionKey("fintual", symbol)) as { n: number }
  ).n;
}

beforeAll(() => {
  wallet = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  otherCash = account("cash_eqs__cuenta_usd__usd", "other USD");
  stock = account("brokerage_acciones__spy", "stock", TICKER);
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
});

afterEach(() => {
  db.prepare(`DELETE FROM broker_holding_reads WHERE source_ref = 'vitest-broker-holdings'`).run();
  db.prepare(`DELETE FROM broker_balance_reads WHERE account_id = ?`).run(wallet);
  db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?)`).run(
    brokerHoldingConditionKey("fintual", TICKER),
    brokerHoldingConditionKey("fintual", UNHELD)
  );
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (?, ?, ?) OR to_account_id IN (?, ?, ?) OR account_id IN (?, ?, ?)`).run(
    wallet, otherCash, stock, wallet, otherCash, stock, wallet, otherCash, stock
  );
});

afterAll(() => {
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?, ?)`).run(wallet, otherCash, stock);
});

function buy(units: string, day = "2097-10-02", cash = wallet): void {
  insertMovement({ fromAccountId: cash, toAccountId: stock, amount: 60, currency: "usd", occurredOn: day, unitsDelta: units, flowKind: "stock_buy" });
}

describe("applyBrokerHoldings", () => {
  it("agrees when the broker's shares equal the units traded against its cash, to 1e-6", () => {
    buy("1.5");
    buy("0.123456789", "2097-10-03");
    const [v] = mine(read([{ symbol: TICKER, shares: "1.623456789" }]));
    expect(v).toMatchObject({ account_id: stock, status: "ok", diff: 0, streak: 0, list_compared: true, split_ratio: null });
  });

  it("counts only the units traded against this broker's cash, and a trade after the read's day not at all", () => {
    buy("1.5");
    buy("4", "2097-10-04", otherCash);
    buy("1", "2097-11-05");
    const [v] = mine(read([{ symbol: TICKER, shares: "1.5" }]));
    expect(v).toMatchObject({ status: "ok", app_units: 1.5 });
  });

  it("notifies a difference that stood for two reads unchanged, and an agreeing read resolves it", () => {
    buy("1.5");
    const first = mine(read([{ symbol: TICKER, shares: "1.6" }]))[0]!;
    expect(first).toMatchObject({ status: "mismatch", streak: 1, notified: false, list_compared: false });
    expect(first.diff).toBeCloseTo(-0.1, 9);
    expect(first.line).toMatch(/waiting for the next read/);
    const second = mine(read([{ symbol: TICKER, shares: "1.6" }]))[0]!;
    expect(second).toMatchObject({ streak: 2, notified: true });
    expect(openMessages(TICKER)).toBe(1);
    expect(db.prepare(`SELECT title FROM app_messages WHERE condition_key = ?`).get(brokerHoldingConditionKey("fintual", TICKER))).toEqual({
      title: BROKER_HOLDING_DIFFERS_TITLE,
    });
    const third = mine(read([{ symbol: TICKER, shares: "1.6" }]))[0]!;
    expect(third).toMatchObject({ streak: 3, notified: false });
    const ok = mine(read([{ symbol: TICKER, shares: "1.5" }]))[0]!;
    expect(ok).toMatchObject({ status: "ok", resolved: 1 });
    expect(openMessages(TICKER)).toBe(0);
  });

  it("judges a symbol no account holds, a holding the broker no longer lists, and resolves the first once it is gone", () => {
    buy("1.5");
    const d = mine(read([{ symbol: UNHELD, shares: "2" }]));
    expect(d.map((v) => [v.symbol, v.account_id, v.broker_shares, v.app_units, v.status])).toEqual([
      [TICKER, stock, 0, 1.5, "mismatch"],
      [UNHELD, null, 2, 0, "mismatch"],
    ]);
    expect(d[1]!.line).toMatch(/no account at fintual/);
    // The broker stops listing it: judged again from its last mismatching read, now agreeing at 0.
    const gone = mine(read([{ symbol: TICKER, shares: "1.5" }]));
    expect(gone.map((v) => [v.symbol, v.status])).toEqual([
      [TICKER, "ok"],
      [UNHELD, "ok"],
    ]);
  });

  it("names a whole ratio as a split not recorded, never more", () => {
    buy("1.5");
    const [v] = mine(read([{ symbol: TICKER, shares: "3" }]));
    expect(v!.split_ratio).toBe(2);
    expect(v!.line).toMatch(/2:1 split not recorded/);
    expect(splitRatioHint(0.5, 1.5)).toBeCloseTo(1 / 3, 12);
    expect(splitRatioHint(1.6, 1.5)).toBeNull();
    expect(splitRatioHint(0, 1.5)).toBeNull();
  });

  it("carries a compared list along the same difference, and a changed difference needs another", () => {
    buy("1.5");
    read([{ symbol: TICKER, shares: "1.6" }]);
    stampBrokerListCompared("fintual", "2097-10-31T12:05:00-03:00");
    expect(mine(read([{ symbol: TICKER, shares: "1.6" }]))[0]).toMatchObject({ streak: 2, list_compared: true });
    expect(mine(read([{ symbol: TICKER, shares: "1.7" }]))[0]).toMatchObject({ streak: 1, list_compared: false });
  });

  it("refuses a broker with no holdings reader", () => {
    const payload = brokerHoldingsKind.payload.parse({ broker: "racional", read_at: READ_AT, holdings: [] });
    expect(() => applyBrokerHoldings(payload, "vitest-broker-holdings")).toThrow(/no holdings reader/);
  });
});

describe("the broker.holdings contract", () => {
  it("refuses a symbol listed twice, a signed or exponent share count, and a lowercase symbol", () => {
    const parse = (holdings: unknown) => brokerHoldingsKind.payload.parse({ broker: "fintual", read_at: READ_AT, holdings });
    expect(() => parse([{ symbol: TICKER, shares: "1" }, { symbol: TICKER, shares: "2" }])).toThrow();
    expect(() => parse([{ symbol: TICKER, shares: "-1" }])).toThrow();
    expect(() => parse([{ symbol: TICKER, shares: "1e3" }])).toThrow();
    expect(() => parse([{ symbol: "zzha", shares: "1" }])).toThrow();
    expect(parse([{ symbol: "BRK.B", shares: "0.000000001" }]).holdings).toHaveLength(1);
  });
});

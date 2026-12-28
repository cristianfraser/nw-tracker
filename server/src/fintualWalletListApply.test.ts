import { minorAmountSql } from "./moneySql.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { brokerMovementsKind, type BrokerMovement } from "nw-tracker-contracts";
import { db } from "./db.js";
import { loadEquityTaxLotEvents } from "./equityTaxLotEvents.js";
import { insertMovement } from "./movementWrites.js";
import { applyFintualWalletList, roundedFillOf } from "./fintualWalletListApply.js";
import { latestBrokerListCompares } from "./conditionTriage/brokerListCompares.js";
import { markFintualDuplicates } from "./fintualEmailImport.js";
import type { FintualPlannedMovement } from "./fintualPlannedMovement.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const PREFIX = "vitest fintual wallet list";
const TICKER = "ZZWL";
const TICKER_B = "ZZWM";
const READ_AT = "2097-11-30T12:00:00-03:00";

let wallet = 0;
let pesos = 0;
let bank = 0;
let stock = 0;
let stockB = 0;

function account(slug: string, name: string, ticker: string | null = null): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number };
  return Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`)
      .run(group.id, `${PREFIX} ${name}`, `vitest:fintual-wallet-list|${name}`, ticker).lastInsertRowid
  );
}

function mv(kind: BrokerMovement["kind"], day: string, amount: number, extra: Partial<BrokerMovement> = {}): BrokerMovement {
  return {
    movement_id: `vitest-${kind}-${day}-${amount}`,
    kind,
    ticker: kind === "buy" || kind === "sell" || kind === "dividend" ? TICKER : null,
    occurred_on: day,
    occurred_at: `${day}T15:00:00Z`,
    amount,
    currency: "usd",
    units: kind === "buy" || kind === "sell" ? "1.5" : null,
    price: null,
    commission: null,
    order_id: null,
    title: `${kind} ${day}`,
    dividend: null,
    incomplete: null,
    ...(kind === "deposit" ? { counter: { amount: 95000, currency: "clp" } } : {}),
    ...extra,
  };
}

function list(movements: BrokerMovement[], balance: number, holdings?: { symbol: string; shares: string }[]) {
  return brokerMovementsKind.payload.parse({ broker: "fintual", read_at: READ_AT, movements, wallet_balance: balance, ...(holdings ? { holdings } : {}) });
}

function agreeingSharesReadAt(symbol: string, readAt: string): void {
  db.prepare(
    `INSERT INTO broker_holding_reads (broker, source_ref, read_at, symbol, account_id, broker_shares, app_units, diff, status, streak, list_compared_at)
     VALUES ('fintual', 'vitest-fintual-wallet-list', ?, ?, NULL, 0, 0, 0, 'ok', 0, NULL)`
  ).run(readAt, symbol);
}

function agreeingReadAt(readAt: string): void {
  db.prepare(
    `INSERT INTO broker_balance_reads (broker, source_ref, read_at, currency, account_id, broker_cash, stated_json, ledger_cash, diff, status, streak)
     VALUES ('fintual', 'vitest-fintual-wallet-list', ?, 'usd', ?, 0, '{}', 0, 0, 'ok', 0)`
  ).run(readAt, wallet);
}

beforeAll(() => {
  wallet = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  pesos = account("cash_eqs__cash_savings__broker_clp__clp", "CLP");
  bank = account("cash_eqs__cuenta_usd__usd", "bank USD");
  stock = account("brokerage_acciones__spy", "stock", TICKER);
  stockB = account("brokerage_acciones__spy", "stock B", TICKER_B);
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|clp')`).run(pesos);
});

afterEach(() => {
  db.prepare(`DELETE FROM broker_balance_reads WHERE account_id = ?`).run(wallet);
  db.prepare(`DELETE FROM broker_holding_reads WHERE source_ref = 'vitest-fintual-wallet-list'`).run();
  db.prepare(`DELETE FROM movements WHERE from_account_id = ? OR to_account_id = ?`).run(stockB, stockB);
  db.prepare(`DELETE FROM broker_withdrawal_requests WHERE message_id LIKE 'vitest-fintual-wallet-list%'`).run();
  db.prepare(`DELETE FROM broker_list_compares WHERE read_at = ?`).run(READ_AT);
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (?, ?, ?, ?) OR to_account_id IN (?, ?, ?, ?) OR account_id IN (?, ?, ?, ?)`).run(
    wallet, pesos, bank, stock, wallet, pesos, bank, stock, wallet, pesos, bank, stock
  );
});

afterAll(() => {
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?, ?, ?, ?)`).run(wallet, pesos, bank, stock, stockB);
});

/** The ledger shapes the mail importers and the wire booking write. */
function seedLedger(): void {
  insertMovement({ fromAccountId: pesos, toAccountId: wallet, amount: 95000, currency: "clp", counterAmount: 100, counterCurrency: "usd", occurredOn: "2097-10-01", flowKind: "fx_exchange", evidence: APP_EVIDENCE });
  insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 60, currency: "usd", occurredOn: "2097-10-02", unitsDelta: "1.5", flowKind: "stock_buy", evidence: APP_EVIDENCE });
  insertMovement({ fromAccountId: stock, toAccountId: wallet, amount: 2.5, currency: "usd", occurredOn: "2097-10-21", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
  insertMovement({ accountId: wallet, amount: 0.4, currency: "usd", occurredOn: "2097-10-31", flowKind: "savings_earnings", evidence: APP_EVIDENCE });
  insertMovement({ fromAccountId: wallet, toAccountId: bank, amount: 20, currency: "usd", occurredOn: "2097-11-06", flowKind: null, evidence: APP_EVIDENCE });
  insertMovement({ accountId: wallet, amount: 5, currency: "usd", occurredOn: "2097-11-06", flowKind: "cash_fee", evidence: APP_EVIDENCE });
}

function mailRow(over: Partial<FintualPlannedMovement>): FintualPlannedMovement {
  return {
    source: brokerNotification({ kind: "dividend", subject: "vitest", occurred_at: "2097-11-21T12:00:00Z", ticker: TICKER, amount: 1, currency: "usd" }),
    occurred_on: "2097-11-21",
    from_account_id: null,
    to_account_id: null,
    account_id: null,
    amount: 0,
    currency: "usd",
    counter_amount: null,
    counter_currency: null,
    create_account: null,
    units_delta: null,
    flow_kind: null,
    note: "vitest",
    duplicate_of: null,
    requires_manual: null,
    ...over,
  };
}

const SEEDED = [
  mv("deposit", "2097-10-01", 100),
  mv("buy", "2097-10-02", 60),
  mv("dividend", "2097-10-20", 2.5),
  mv("interest", "2097-10-31", 0.4),
  mv("withdrawal", "2097-11-03", 25),
];
const SEEDED_BALANCE = 100 - 60 + 2.5 + 0.4 - 25;

describe("applyFintualWalletList", () => {
  it("pairs every listed movement with the row the mails and wires wrote, and writes nothing", () => {
    seedLedger();
    const d = applyFintualWalletList(list(SEEDED, SEEDED_BALANCE));
    expect(d.movements.map((m) => m.state)).toEqual(["duplicate", "duplicate", "duplicate", "duplicate", "duplicate"]);
    expect(d.movements[2]!.detail).toMatch(/\+1 d/);
    expect(d.movements[4]!.detail).toMatch(/\+ fee/);
    expect(d.inserted).toBe(0);
    expect(d.problems).toEqual([]);
    expect(d.ledger_only).toEqual([]);
  });

  it("books what the ledger lacks after the last agreeing read, in the mail planner's shapes, once", () => {
    seedLedger();
    agreeingReadAt("2097-11-10T12:00:00-03:00");
    const fresh = [mv("dividend", "2097-11-20", 3), mv("buy", "2097-11-21", 3, { units: "0.1" }), mv("deposit", "2097-11-22", 50, { counter: { amount: 47500, currency: "clp" } }), mv("interest", "2097-11-30", 0.2)];
    const payload = list([...SEEDED, ...fresh], SEEDED_BALANCE + 3 - 3 + 50 + 0.2);
    const d = applyFintualWalletList(payload);
    expect(d.inserted).toBe(4);
    expect(d.problems).toEqual([]);
    const written = db
      .prepare(`SELECT from_account_id AS f, to_account_id AS t, account_id AS a, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS ca, units_delta AS u, flow_kind AS k FROM movements WHERE occurred_on >= '2097-11-20' ORDER BY occurred_on`)
      .all();
    expect(written).toEqual([
      { f: stock, t: wallet, a: null, amount: 3, currency: "usd", ca: null, u: null, k: "dividend_payout" },
      { f: wallet, t: stock, a: null, amount: 3, currency: "usd", ca: null, u: 0.1, k: "stock_buy" },
      { f: pesos, t: wallet, a: null, amount: 47500, currency: "clp", ca: 50, u: null, k: "fx_exchange" },
      { f: null, t: null, a: wallet, amount: 0.2, currency: "usd", ca: null, u: null, k: "savings_earnings" },
    ]);
    // The same list again finds every row on file.
    const again = applyFintualWalletList(payload);
    expect(again.inserted).toBe(0);
    expect(again.movements.every((m) => m.state === "duplicate")).toBe(true);
  });

  it("never books a movement older than the last agreeing read, nor anything with no agreeing read on file", () => {
    seedLedger();
    const missing = mv("dividend", "2097-11-05", 1);
    const payload = list([...SEEDED, missing], SEEDED_BALANCE + 1);
    const none = applyFintualWalletList(payload);
    expect(none.inserted).toBe(0);
    expect(none.movements[5]!.state).toBe("manual");
    expect(none.problems[0]).toMatch(/no read of the wallet balance has agreed/);

    agreeingReadAt("2097-11-10T12:00:00-03:00");
    const older = applyFintualWalletList(payload);
    expect(older.inserted).toBe(0);
    expect(older.problems[0]).toMatch(/older than the last read that agreed/);
  });

  it("leaves an unbooked withdrawal to the wire mails while its request is on file, and reports one with none", () => {
    agreeingReadAt("2097-01-01T00:00:00Z");
    const wd = mv("withdrawal", "2097-11-25", 40);
    const d = applyFintualWalletList(list([mv("deposit", "2097-11-20", 100), wd], 60));
    expect(d.movements[1]!.state).toBe("manual");
    expect(d.problems.some((p) => p.includes("withdrawal"))).toBe(true);
    db.prepare(
      `INSERT INTO broker_withdrawal_requests (message_id, broker, requested_at, subject, currency, gross_amount, net_amount, destination_account, due_on)
       VALUES ('vitest-fintual-wallet-list-wd', 'fintual', '2097-11-25T10:00:00-03:00', 'vitest', 'usd', 40, 35, '000', '2097-11-28')`
    ).run();
    const open = applyFintualWalletList(list([mv("deposit", "2097-11-20", 100), wd], 60));
    expect(open.movements[1]!.state).toBe("open");
    expect(open.problems.some((p) => p.includes("withdrawal"))).toBe(false);
  });

  it("reports a wallet row no listed movement stands for", () => {
    seedLedger();
    const extra = insertMovement({ fromAccountId: stock, toAccountId: wallet, amount: 7, currency: "usd", occurredOn: "2097-10-25", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
    const d = applyFintualWalletList(list(SEEDED, SEEDED_BALANCE));
    expect(d.ledger_only).toEqual([{ movement_id: extra, occurred_on: "2097-10-25", amount: 7, flow_kind: "dividend_payout" }]);
    expect(d.problems).toEqual([expect.stringMatching(/in the app but not in Fintual's list/)]);
  });

  it("does not miss in an old list what the wallet did after it was read", () => {
    seedLedger();
    insertMovement({ fromAccountId: stock, toAccountId: wallet, amount: 7, currency: "usd", occurredOn: "2097-12-01", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
    expect(applyFintualWalletList(list(SEEDED, SEEDED_BALANCE)).ledger_only).toEqual([]);
  });

  it("reports a paired buy booked with other shares than Fintual's fill", () => {
    seedLedger();
    const d = applyFintualWalletList(list([...SEEDED.slice(0, 1), mv("buy", "2097-10-02", 60, { units: "1.6" }), ...SEEDED.slice(2)], SEEDED_BALANCE));
    expect(d.movements[1]!.state).toBe("duplicate");
    expect(d.problems).toEqual([expect.stringMatching(/books 1\.5 shares, Fintual's fill states 1\.6/)]);
  });

  describe("a buy a mail booked with its shares rounded to 4 decimals", () => {
    const FILL = "0.123449876";
    const ROUNDED = 0.1234;
    /** A buy as the mail's import leaves it: the row and the mail's stamp on it. */
    function mailBuy(day: string, units: number, stamped = true): number {
      const id = insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 60, currency: "usd", occurredOn: day, unitsDelta: units, flowKind: "stock_buy", evidence: APP_EVIDENCE });
      if (stamped) db.prepare(`INSERT INTO movement_event_times (movement_id, occurred_at, source, message_id) VALUES (?, ?, 'broker_mail', '<vitest-wallet-list-buy>')`).run(id, `${day}T15:00:00.000Z`);
      return id;
    }
    const bought = [mv("deposit", "2097-10-01", 100), mv("buy", "2097-10-02", 60, { units: FILL })];
    const deposit = () =>
      insertMovement({ fromAccountId: pesos, toAccountId: wallet, amount: 95000, currency: "clp", counterAmount: 100, counterCurrency: "usd", occurredOn: "2097-10-01", flowKind: "fx_exchange", evidence: APP_EVIDENCE });
    const buys = () => db.prepare(`SELECT id, occurred_on, units_delta FROM movements WHERE to_account_id = ? AND flow_kind = 'stock_buy' ORDER BY id`).all(stock);

    it("takes the fill's shares in place, and its lot is the same purchase", () => {
      deposit();
      const id = mailBuy("2097-10-02", ROUNDED);
      const before = loadEquityTaxLotEvents(stock).events;
      const d = applyFintualWalletList(list(bought, 40));
      expect(d.movements[1]).toMatchObject({ state: "restated" });
      expect([d.inserted, d.problems]).toEqual([0, []]);
      expect(buys()).toEqual([{ id, occurred_on: "2097-10-02", units_delta: Number(FILL) }]);
      expect(loadEquityTaxLotEvents(stock).events).toEqual(before.map((e) => ({ ...e, units: Number(FILL) })));
      // The same list again finds it exact.
      expect(applyFintualWalletList(list(bought, 40)).movements[1]!.state).toBe("duplicate");
    });

    it("ends the same when the list books the buy first and the mail comes later, which writes nothing back", () => {
      deposit();
      agreeingReadAt("2097-10-01T20:00:00Z");
      expect(applyFintualWalletList(list(bought, 40)).inserted).toBe(1);
      const booked = buys() as { id: number }[];
      expect(booked).toEqual([{ id: expect.any(Number), occurred_on: "2097-10-02", units_delta: Number(FILL) }]);
      const [mail] = markFintualDuplicates([mailRow({ occurred_on: "2097-10-02", from_account_id: wallet, to_account_id: stock, amount: 60, units_delta: String(ROUNDED), flow_kind: "stock_buy" })]);
      expect(mail?.duplicate_of).toBe(booked[0]?.id);
    });

    it("leaves for a person a row no mail booked, and one of two purchases alike", () => {
      deposit();
      const byHand = mailBuy("2097-10-02", ROUNDED, false);
      expect(applyFintualWalletList(list(bought, 40)).problems).toHaveLength(1);
      expect(latestBrokerListCompares("fintual", 1)[0]!.problems).toMatchObject([{ kind: "units_differ", rounding: "not_from_mail" }]);
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(byHand);
      mailBuy("2097-10-02", ROUNDED);
      mailBuy("2097-10-03", ROUNDED);
      const twins = [mv("deposit", "2097-10-01", 200, { counter: { amount: 95000, currency: "clp" } }), bought[1]!, mv("buy", "2097-10-03", 60, { units: "0.123361111" })];
      applyFintualWalletList(list(twins, 80));
      expect((buys() as { units_delta: number }[]).map((b) => b.units_delta)).toEqual([ROUNDED, ROUNDED]);
      const left = latestBrokerListCompares("fintual", 1)[0]!.problems.filter((p) => p.kind === "units_differ");
      expect(left.map((p) => p.rounding)).toEqual(["not_only_pair", "not_only_pair"]);
    });

    it("knows a rounded fill from another count of shares", () => {
      expect(roundedFillOf(0.1234, 0.123449876)).toBe(0.123449876);
      expect(roundedFillOf(1.0318, 1.031750001)).toBe(1.031750001);
      expect(roundedFillOf(0.1234, 0.12345)).toBeNull();
      expect(roundedFillOf(0.12341, 0.123412)).toBeNull();
      expect(roundedFillOf(0.1234, 0.1234)).toBeNull();
    });
  });

  it("keeps each difference as a structured problem of the list's compare row", () => {
    seedLedger();
    const extra = insertMovement({ fromAccountId: stock, toAccountId: wallet, amount: 7, currency: "usd", occurredOn: "2097-10-25", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
    const missing = mv("dividend", "2097-11-05", 1);
    const d = applyFintualWalletList(list([...SEEDED, missing], SEEDED_BALANCE + 1));
    const [row] = latestBrokerListCompares("fintual", 1);
    expect(row).toMatchObject({ read_at: READ_AT, written: 0, clean: false });
    expect(row!.problems.map((p) => p.kind).sort()).toEqual(["ledger_only", "listed_missing"]);
    expect(row!.problems.find((p) => p.kind === "ledger_only")).toMatchObject({ movement_id: extra, listed: null });
    expect(row!.problems.find((p) => p.kind === "listed_missing")).toMatchObject({
      gate: "cash",
      listed: { list_id: missing.movement_id, occurred_on: "2097-11-05", kind: "dividend", ticker: TICKER, amount: 1, currency: "usd" },
    });
    expect(row!.problems).toHaveLength(d.problems.length);
    // json-ok: the test reads back the list it sent
    expect(JSON.parse(row!.list_json!)).toMatchObject({ broker: "fintual", read_at: READ_AT });
  });

  it("records a clean compare with what it wrote, and the units a paired trade books against the fill", () => {
    seedLedger();
    applyFintualWalletList(list([...SEEDED.slice(0, 1), mv("buy", "2097-10-02", 60, { units: "1.6" }), ...SEEDED.slice(2)], SEEDED_BALANCE));
    expect(latestBrokerListCompares("fintual", 1)[0]!.problems).toEqual([
      expect.objectContaining({ kind: "units_differ", booked_units: 1.5, listed: expect.objectContaining({ units: 1.6 }) }),
    ]);
    applyFintualWalletList(list(SEEDED, SEEDED_BALANCE));
    expect(latestBrokerListCompares("fintual", 1)[0]).toMatchObject({ clean: true, written: 0, problems: [] });
  });

  it("stamps the standing dollar difference as compared", () => {
    seedLedger();
    db.prepare(
      `INSERT INTO broker_balance_reads (broker, source_ref, read_at, currency, account_id, broker_cash, stated_json, ledger_cash, diff, status, streak)
       VALUES ('fintual', 'vitest-fintual-wallet-list', ?, 'usd', ?, 1, '{}', 0, -1, 'mismatch', 1)`
    ).run(READ_AT, wallet);
    applyFintualWalletList(list(SEEDED, SEEDED_BALANCE));
    expect(db.prepare(`SELECT list_compared_at FROM broker_balance_reads WHERE account_id = ?`).get(wallet)).toEqual({ list_compared_at: READ_AT });
  });

  it("pairs two same-money dividends with two rows, never one row twice", () => {
    agreeingReadAt("2097-01-01T00:00:00Z");
    insertMovement({ fromAccountId: stock, toAccountId: wallet, amount: 2, currency: "usd", occurredOn: "2097-10-10", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
    const d = applyFintualWalletList(list([mv("dividend", "2097-10-10", 2), mv("dividend", "2097-10-11", 2, { movement_id: "twin" })], 4));
    expect(d.movements.map((m) => m.state).sort()).toEqual(["duplicate", "new"]);
    expect(d.inserted).toBe(1);
  });
});

describe("applyFintualWalletList: the shares gate", () => {
  // Cash agreed at 11-10; the shares of TICKER agreed earlier, at 11-01.
  const CASH_OK = "2097-11-10T12:00:00-03:00";
  const SHARES_OK = "2097-11-01T12:00:00-03:00";
  // A dividend reinvested the same day: zero dollars net, 0.1 more shares.
  const reinvested = [mv("dividend", "2097-11-05", 3), mv("buy", "2097-11-05", 3, { units: "0.1" })];
  const unitsOf = (id: number) =>
    (db.prepare(`SELECT COALESCE(SUM(units_delta), 0) AS u FROM movements WHERE to_account_id = ? AND flow_kind = 'stock_buy'`).get(id) as { u: number }).u;

  it("writes a dividend and its reinvestment the cash gate holds back once the symbol's shares prove them", () => {
    seedLedger();
    agreeingReadAt(CASH_OK);
    agreeingSharesReadAt(TICKER, SHARES_OK);
    const d = applyFintualWalletList(list([...SEEDED, ...reinvested], SEEDED_BALANCE, [{ symbol: TICKER, shares: "1.6" }]));
    expect(d.problems).toEqual([]);
    expect(d.inserted).toBe(2);
    expect(d.movements.slice(5).map((m) => m.state)).toEqual(["new", "new"]);
    expect(unitsOf(stock)).toBeCloseTo(1.6, 9);
  });

  it("rolls the symbol's writes back when its units would not equal Fintual's shares", () => {
    seedLedger();
    agreeingReadAt(CASH_OK);
    agreeingSharesReadAt(TICKER, SHARES_OK);
    const d = applyFintualWalletList(list([...SEEDED, ...reinvested], SEEDED_BALANCE, [{ symbol: TICKER, shares: "1.5" }]));
    expect(d.inserted).toBe(0);
    expect(d.movements.slice(5).map((m) => m.state)).toEqual(["manual", "manual"]);
    expect(d.movements[5]?.detail).toMatch(/the app would hold 1\.6 ZZWL at Fintual, Fintual states 1\.5 — rolled back/);
    expect(d.problems).toHaveLength(2);
    expect(unitsOf(stock)).toBeCloseTo(1.5, 9);
  });

  it("rolls back one symbol alone: another symbol's proven writes and the cash-gated ones stay", () => {
    seedLedger();
    insertMovement({ fromAccountId: wallet, toAccountId: stockB, amount: 10, currency: "usd", occurredOn: "2097-10-03", unitsDelta: "2", flowKind: "stock_buy", evidence: APP_EVIDENCE });
    agreeingReadAt(CASH_OK);
    agreeingSharesReadAt(TICKER, SHARES_OK);
    agreeingSharesReadAt(TICKER_B, SHARES_OK);
    const bMoves = [mv("dividend", "2097-11-06", 2, { ticker: TICKER_B }), mv("buy", "2097-11-06", 2, { ticker: TICKER_B, units: "0.5" })];
    const late = mv("interest", "2097-11-20", 0.3);
    const d = applyFintualWalletList(
      list([...SEEDED, mv("buy", "2097-10-03", 10, { ticker: TICKER_B, units: "2" }), ...reinvested, ...bMoves, late], SEEDED_BALANCE - 10 + 0.3, [
        { symbol: TICKER, shares: "1.6" },
        { symbol: TICKER_B, shares: "9" },
      ])
    );
    expect(d.movements.slice(6).map((m) => m.state)).toEqual(["new", "new", "manual", "manual", "new"]);
    expect(d.inserted).toBe(3);
    expect(unitsOf(stock)).toBeCloseTo(1.6, 9);
    expect(unitsOf(stockB)).toBeCloseTo(2, 9);
  });

  it("proves a sale of every share by the symbol's absence from Fintual's shares", () => {
    seedLedger();
    agreeingReadAt(CASH_OK);
    agreeingSharesReadAt(TICKER, SHARES_OK);
    const sold = mv("sell", "2097-11-05", 70, { units: "1.5" });
    const d = applyFintualWalletList(list([...SEEDED, sold], SEEDED_BALANCE + 70, [{ symbol: TICKER_B, shares: "0" }]));
    expect(d.problems).toEqual([]);
    expect(d.inserted).toBe(1);
    expect(d.movements[5]?.state).toBe("new");
    const units = db
      .prepare(`SELECT COALESCE(SUM(CASE WHEN to_account_id = ? THEN units_delta ELSE -units_delta END), 0) AS u FROM movements WHERE ? IN (from_account_id, to_account_id) AND units_delta IS NOT NULL`)
      .get(stock, stock) as { u: number };
    expect(units.u).toBeCloseTo(0, 9);
  });

  it("keeps the cash gate whole without holdings in the list", () => {
    seedLedger();
    agreeingReadAt(CASH_OK);
    agreeingSharesReadAt(TICKER, SHARES_OK);
    const d = applyFintualWalletList(list([...SEEDED, ...reinvested], SEEDED_BALANCE));
    expect(d.inserted).toBe(0);
    expect(d.movements.slice(5).map((m) => m.state)).toEqual(["manual", "manual"]);
    expect(d.problems[0]).toMatch(/older than the last read that agreed/);
  });

  it("never relaxes a dividend alone, which moves no shares", () => {
    seedLedger();
    agreeingReadAt(CASH_OK);
    agreeingSharesReadAt(TICKER, SHARES_OK);
    const d = applyFintualWalletList(list([...SEEDED, mv("dividend", "2097-11-05", 1)], SEEDED_BALANCE + 1, [{ symbol: TICKER, shares: "1.5" }]));
    expect(d.inserted).toBe(0);
    expect(d.movements[5]?.state).toBe("manual");
    expect(d.movements[5]?.detail).toMatch(/a dividend alone moves no shares/);
  });

  it("refuses holdings on a list without its wallet balance", () => {
    expect(() =>
      brokerMovementsKind.payload.parse({ broker: "fintual", read_at: READ_AT, movements: [], holdings: [{ symbol: TICKER, shares: "1" }] })
    ).toThrow(/holdings ride only on a Fintual wallet list/);
  });
});

describe("a row the list booked, against the mail that comes later", () => {
  it("is the duplicate the mail planner finds for the dividend, the buy and the dollar purchase", () => {
    agreeingReadAt("2097-01-01T00:00:00Z");
    const d = applyFintualWalletList(
      list(
        [
          mv("deposit", "2097-11-20", 100, { counter: { amount: 95000, currency: "clp" } }),
          mv("dividend", "2097-11-20", 3),
          mv("buy", "2097-11-21", 60, { units: "1.5" }),
        ],
        43
      )
    );
    expect(d.inserted).toBe(3);
    const ids = d.movements.map((m) => Number(/movement (\d+)/.exec(m.detail ?? "")?.[1]));
    const mails = markFintualDuplicates([
      mailRow({ from_account_id: pesos, to_account_id: wallet, amount: 95000, currency: "clp", counter_amount: 100, counter_currency: "usd", flow_kind: "fx_exchange", occurred_on: "2097-11-21" }),
      mailRow({ from_account_id: stock, to_account_id: wallet, amount: 3, flow_kind: "dividend_payout", occurred_on: "2097-11-23" }),
      mailRow({ from_account_id: wallet, to_account_id: stock, amount: 60, units_delta: "1.5", flow_kind: "stock_buy" }),
    ]);
    expect(mails.map((m) => m.duplicate_of)).toEqual(ids);
  });
});

describe("the Fintual wallet list contract", () => {
  it("refuses a list that does not add up to the balance, or a purchase without its pesos", () => {
    expect(() => list([mv("deposit", "2097-10-01", 100)], 99.99)).toThrow(/does not add up/);
    expect(() => list([mv("deposit", "2097-10-01", 100, { counter: undefined })], 100)).toThrow(/purchases with their pesos/);
    expect(() =>
      brokerMovementsKind.payload.parse({ broker: "fintual", read_at: READ_AT, movements: [mv("dividend", "2097-10-01", 1)] })
    ).toThrow(/interest movements only/);
  });
});
